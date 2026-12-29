import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  DARK_TILE_BG,
  DARK_TILE_FILTER,
  DARK_TILE_TINT,
  HEDGE_AFTER_MS,
  TILE_TIMEOUT_MS,
  createMapTile,
  mapTileUrl,
} from '../lib/map-tiles.ts';

const coords = { x: 53562, y: 28599, z: 16 };
const originalDocument = globalThis.document;
afterEach(() => { globalThis.document = originalDocument; });

function fakeDocument() {
  const images = [];
  globalThis.document = {
    createElement(tag) {
      const element = {
        style: {}, children: [], onload: null, onerror: null,
        setAttribute() {},
        removeAttribute(name) { delete this[name]; },
        replaceChildren(...children) { this.children = children; },
        appendChild(child) { this.children.push(child); return child; },
      };
      if (tag === 'img') images.push(element);
      return element;
    },
  };
  return images;
}

const hostOf = (url) => new URL(url).hostname;
const searchOf = (url) => new URL(url).search;

test('AMap street tiles preserve XYZ and Chinese labels', () => {
  const first = mapTileUrl(coords, 0);
  const parsed = new URL(first);
  assert.equal(hostOf(first), 'wprd01.is.autonavi.com');
  assert.equal(parsed.pathname, '/appmaptile');
  assert.deepEqual(Object.fromEntries(parsed.searchParams), {
    x: '53562', y: '28599', z: '16', lang: 'zh_cn', size: '1', scl: '1', style: '8',
  });
});

test('retries switch AMap nodes without changing the tile', () => {
  const urls = [mapTileUrl(coords, 0), mapTileUrl(coords, 1), mapTileUrl(coords, 2)];
  assert.equal(new Set(urls.map(hostOf)).size, 3);
  // 參數必須一致，否則重試拿到的是另一張瓦片
  assert.equal(new Set(urls.map(searchOf)).size, 1);
  assert.equal(new Set(urls.map((u) => new URL(u).pathname)).size, 1);
});

test('success completes exactly once and inserts the tile image', () => {
  const images = fakeDocument();
  const results = [];
  const { tile, cancel } = createMapTile(coords, (...result) => results.push(result));
  const onload = images[0].onload;
  onload(); onload();
  assert.deepEqual(results, [[null, tile]]);
  assert.deepEqual(tile.children, [images[0]]);
  assert.ok(images[0].src);
  cancel();
  assert.ok(images[0].src);
});

test('an error retries before notifying Leaflet; late events are ignored', () => {
  const images = fakeDocument();
  const results = [];
  const { cancel } = createMapTile(coords, (...result) => results.push(result));
  const oldLoad = images[0].onload;
  const firstUrl = images[0].src;
  images[0].onerror();
  assert.equal(results.length, 0);
  assert.equal(images.length, 2);
  // 重試換節點，瓦片座標必須完全相同 —— 否則拿到的是另一張瓦片
  assert.notEqual(hostOf(images[1].src), hostOf(firstUrl));
  assert.equal(new URL(images[1].src).pathname, new URL(firstUrl).pathname);
  assert.equal(images[1].src, mapTileUrl(coords, 1));
  oldLoad();
  assert.equal(results.length, 0);
  images[1].onload();
  assert.equal(results.length, 1);
  assert.equal(results[0][0], null);
  cancel();
});

test('a hanging attempt is not aborted; a parallel attempt is hedged in', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const images = fakeDocument();
  const results = [];
  createMapTile(coords, (...result) => results.push(result));
  t.mock.timers.tick(HEDGE_AFTER_MS);
  assert.equal(images.length, 2);
  // 對沖的第二條請求同樣只換節點（見上方節點選擇的註釋）
  assert.equal(images[1].src, mapTileUrl(coords, 1));
  assert.ok(images[0].src);
  t.mock.timers.tick(HEDGE_AFTER_MS);
  assert.equal(images.length, 3);
});

test('a slow-but-alive attempt still wins if it finishes first', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const images = fakeDocument();
  const results = [];
  const { tile, cancel } = createMapTile(coords, (...result) => results.push(result));
  t.mock.timers.tick(HEDGE_AFTER_MS);
  assert.equal(images.length, 2);
  const hedgedLoad = images[1].onload;
  images[0].onload();
  assert.deepEqual(results, [[null, tile]]);
  assert.deepEqual(tile.children, [images[0]]);
  assert.ok(images[0].src);
  hedgedLoad();
  assert.equal(results.length, 1);
  assert.deepEqual(tile.children, [images[0]]);
  cancel();
});

test('retries are bounded and only exhausted attempts report an error', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const images = fakeDocument();
  const results = [];
  createMapTile(coords, (...result) => results.push(result));
  t.mock.timers.tick(HEDGE_AFTER_MS);
  t.mock.timers.tick(HEDGE_AFTER_MS);
  assert.equal(images.length, 3);
  t.mock.timers.tick(TILE_TIMEOUT_MS - HEDGE_AFTER_MS);
  assert.equal(images.length, 3);
  assert.equal(results.length, 0);
  t.mock.timers.tick(TILE_TIMEOUT_MS);
  assert.equal(images.length, 3);
  assert.equal(results.length, 1);
  assert.ok(results[0][0] instanceof Error);
});

test('unloading cancels pending work and does not notify Leaflet', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const images = fakeDocument();
  const results = [];
  const { cancel } = createMapTile(coords, (...result) => results.push(result));
  const oldLoad = images[0].onload;
  cancel(); oldLoad();
  t.mock.timers.tick(TILE_TIMEOUT_MS * 4);
  assert.equal(images.length, 1);
  assert.deepEqual(results, []);
});

// 深色濾鏡不能影響定位點：三層結構（div 底色 → img 濾鏡 → tint 染色）要釘住。
test('dark tiles filter the image and add a blue tint layer; street tiles stay untouched', () => {
  fakeDocument();
  const street = createMapTile(coords, () => {}, 'street');
  assert.equal(street.tile.style.filter, undefined);
  street.cancel();

  const images = fakeDocument();
  const dark = createMapTile(coords, () => {}, 'dark');
  // 濾鏡不在瓦片 div 上，否則同層的 SVG 標記會一起被反色
  assert.equal(dark.tile.style.filter, undefined);
  assert.equal(dark.tile.style.backgroundColor, DARK_TILE_BG);
  images[0].onload();
  const image = dark.tile.children.find((child) => child === images[0]);
  assert.ok(image, 'image should be inserted into the tile');
  assert.equal(image.style.filter, DARK_TILE_FILTER);
  const tint = dark.tile.children.find((child) => child !== images[0]);
  assert.ok(tint, 'tint layer should be present');
  assert.equal(tint.style.backgroundColor, DARK_TILE_TINT);
  assert.equal(tint.style.mixBlendMode, 'color');
  assert.equal(dark.tile.children[dark.tile.children.length - 1], tint);
  dark.cancel();
});

test('dark tiles still request the same tile and keep the retry behaviour', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const images = fakeDocument();
  const results = [];
  createMapTile(coords, (...result) => results.push(result), 'dark');
  // 深色不換服務：拿到的仍是同一張高德瓦片
  assert.equal(images[0].src, mapTileUrl(coords));
  images[0].onerror();
  assert.equal(images.length, 2);
  assert.equal(images[1].src, mapTileUrl(coords, 1));
  images[1].onload();
  assert.equal(results.length, 1);
});
