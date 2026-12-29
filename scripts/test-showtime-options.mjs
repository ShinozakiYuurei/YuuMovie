// node --import tsx --test scripts/test-showtime-options.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareShows, DEFAULT_TIME, estimatedTotal, matchesTime } from '../lib/showtime-options.ts';
import { dayFacets } from '../lib/showtime-facets.ts';
import { editionOf, extractFormats, formatVersionLabel, formatVersionText, normalizeTitle, stripEnglishTitleNoise } from '../lib/versions.ts';
import { zhLanguages, zhSubtitles } from '../lib/lang-zh.ts';

test('every minute belongs to exactly one preset, including midnight', () => {
  const periods = ['morning', 'afternoon', 'evening', 'late'];
  for (let i = 0; i < 1440; i++) {
    const time = new Date(i * 60000).toISOString().slice(11, 16);
    const matches = periods.filter(period => matchesTime({ time }, { ...DEFAULT_TIME, period }));
    assert.deepEqual(matches, [i < 360 || i >= 1320 ? 'late' : i < 720 ? 'morning' : i < 1080 ? 'afternoon' : 'evening']);
  }
  const custom = { period: 'custom', from: '22:00', to: '01:00' };
  assert.deepEqual(['00:59', '01:00', '01:01', '21:59', '22:00'].map(time => matchesTime({ time }, custom)),
    [true, true, false, false, true]);
});

test('known seats only, sold out overrides the percentage', () => {
  const filter = { ...DEFAULT_TIME, seatsOnly: true };
  assert.deepEqual([null, 0, 0.01].map(remainRate => matchesTime({ remainRate }, filter)), [false, false, true]);
  assert.equal(matchesTime({ soldOut: true, remainRate: 1 }, filter), false);
});

test('price takes priority over time, unknown prices always last', () => {
  const rows = [125, 120, null].map((price, i) => ({ price, startAt: '10:0' + i }));
  for (const dir of ['asc', 'desc']) {
    rows.sort((a, b) => compareShows(a, b, { key: 'price', dir }));
    assert.deepEqual(rows.map(r => r.price), dir === 'asc' ? [120, 125, null] : [125, 120, null]);
  }
});

test('per-ticket totals include a known fee once, never infer a free ticket', () => {
  const total = (price, cinemaFee, cinemaFeeIncluded = false) => estimatedTotal({ price, cinemaFee, cinemaFeeIncluded });
  assert.deepEqual([total(125, 10), total(125, 8, true), total(125, 0)], [135, 125, 125]);
  assert.deepEqual([total(0, 10), total(null, 10), total(125, -1), total(125, -2)], [null, null, null, null]);
});

test('day counts retain selected zero options and exclude unverified payments', () => {
  const options = { sources: [{value:'a'}, {value:'b'}], payments: [{value:'visa'}], districts: [{value:'d'}] };
  const day = [{source:'a', cinemaPayments:['visa'], cinemaPaymentsVerified:false, region:'r', district:'d'}];
  const counts = dayFacets(day, options, {sources:['b'], payments:[], regions:['x'], districts:[]});
  assert.deepEqual(counts.sources.map(o => o.count), [1, 0]);
  assert.deepEqual(counts.payments, []);
  assert.deepEqual(counts.districts, []);
});

test('format is grouped, special events only linked, spoken and subtitle names differ', () => {
  assert.equal(normalizeTitle('CINITY LED 測試'), normalizeTitle('測試'));
  assert.deepEqual(extractFormats('CINITY LED 測試'), ['CINITY LED']);
  assert.equal(stripEnglishTitleNoise('CINITY LED Example'), 'Example');
  assert.notEqual(normalizeTitle('LED Example'), normalizeTitle('Example'));
  for (const label of ['DOOM MODE', '末日博士A3文件夾', '熱映感謝場']) {
    assert.notEqual(normalizeTitle('測試 ' + label), normalizeTitle('測試'));
    assert.deepEqual(editionOf('測試 ' + label), {base:'測試', label});
  }
  assert.deepEqual(zhLanguages('英文 / English、日文'), ['英語', '日語']);
  assert.deepEqual(zhSubtitles('English'), ['英文']);
});

test('CINNITY is a display alias only for the paired format', () => {
  const formats = ['CINITY LED', '全景聲'];
  assert.equal(formatVersionLabel(formats), 'CINNITY');
  assert.equal(formatVersionText(formats, '英語'), 'CINNITY');
  assert.equal(formatVersionLabel(['Cinity', '全景聲']), 'CINNITY');
  assert.deepEqual(formats, ['CINITY LED', '全景聲']);
  assert.equal(formatVersionText(['全景聲'], '英語'), '全景聲·英語');
});
