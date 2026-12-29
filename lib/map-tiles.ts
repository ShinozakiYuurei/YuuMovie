export interface TileCoords {
  x: number;
  y: number;
  z: number;
}

export type TileDone = (error: Error | null, tile: HTMLElement) => void;

export const TILE_TIMEOUT_MS = 6000;
export const HEDGE_AFTER_MS = 2500;

const MAX_ATTEMPTS = 3;

export type MapTileStyle = 'street' | 'dark';

/** 高德街道底圖；首次請求與預連線同源，重試與對沖改用其他節點。 */
export const AMAP_ORIGINS = [1, 2, 3].map((n) => 'https://wprd0' + n + '.is.autonavi.com');

export function mapTileUrl({ x, y, z }: TileCoords, attempt = 0): string {
  return AMAP_ORIGINS[attempt % AMAP_ORIGINS.length]
    + '/appmaptile?x=' + x + '&y=' + y + '&z=' + z + '&lang=zh_cn&size=1&scl=1&style=8';
}

/** 部分反相保留灰階下限，避免街區與細路一起被裁成純黑。只處理底圖，保留定位點原色。 */
export const DARK_TILE_FILTER =
  'invert(84%) hue-rotate(180deg) saturate(0.55) brightness(1.12)';

/** 與地圖容器一致，載入時不閃白。 */
export const DARK_TILE_BG = '#292e36';

/** 低飽和藍灰，保留路網亮度。 */
export const DARK_TILE_TINT = '#424954';

export function createMapTile(coords: TileCoords, done: TileDone, style: MapTileStyle = 'street'): {
  tile: HTMLDivElement;
  cancel: () => void;
} {
  const tile = document.createElement('div');
  tile.style.backgroundColor = style === 'dark' ? DARK_TILE_BG : 'transparent';
  /*
   * 濾鏡掛在 <img> 上、染色層掛在瓦片 div 上，是為了分開處理：
   *   濾鏡只作用於底圖像素，不會連帶影響同層的標記與控件；
   *   染色層用 mix-blend-mode: color 與 <img> 混合，兩者都不碰 SVG 標記。
   *   （早先把 filter 掛在 div 上，會把品牌色 circleMarker 一起反成黃綠。）
   */
  const tint = style === 'dark' ? document.createElement('div') : null;
  if (tint) {
    tint.style.position = 'absolute';
    tint.style.inset = '0';
    tint.style.backgroundColor = DARK_TILE_TINT;
    tint.style.mixBlendMode = 'color';
    tint.style.pointerEvents = 'none';
    tile.appendChild(tint);
  }
  let settled = false;
  let started = 0;
  const inFlight = new Set<{ abort: () => void }>();

  const finish = (error: Error | null, image?: HTMLImageElement) => {
    if (settled) return;
    settled = true;
    for (const attempt of [...inFlight]) attempt.abort();
    inFlight.clear();
    if (image) {
      if (style === 'dark') image.style.filter = DARK_TILE_FILTER;
      tile.replaceChildren(image);
      if (tint) tile.appendChild(tint);
    }
    done(error, tile);
  };

  const failIfExhausted = () => {
    if (!settled && started >= MAX_ATTEMPTS && inFlight.size === 0) {
      finish(new Error('AMap map tile failed to load'));
    }
  };

  const spawn = () => {
    if (settled || started >= MAX_ATTEMPTS) return;
    const index = started++;
    const image = document.createElement('img');
    image.alt = '';
    image.setAttribute('role', 'presentation');
    image.draggable = false;
    image.style.width = '100%';
    image.style.height = '100%';
    image.style.maxWidth = 'none';

    let live = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let hedge: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      live = false;
      if (timeout !== undefined) clearTimeout(timeout);
      if (hedge !== undefined) clearTimeout(hedge);
      image.onload = null;
      image.onerror = null;
      inFlight.delete(attempt);
    };
    const abort = () => {
      settle();
      image.removeAttribute('src');
    };
    const attempt = { abort };

    timeout = setTimeout(() => {
      if (!live) return;
      abort();
      spawn();
      failIfExhausted();
    }, TILE_TIMEOUT_MS);

    image.onload = () => {
      if (!live || settled) return;
      settle();
      finish(null, image);
    };
    image.onerror = () => {
      if (!live || settled) return;
      abort();
      spawn();
      failIfExhausted();
    };

    inFlight.add(attempt);
    image.src = mapTileUrl(coords, index);

    hedge = setTimeout(() => {
      if (live) spawn();
    }, HEDGE_AFTER_MS);
  };

  spawn();

  return {
    tile,
    cancel: () => {
      settled = true;
      for (const attempt of [...inFlight]) attempt.abort();
      inFlight.clear();
    },
  };
}
