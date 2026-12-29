// node --import tsx --test scripts/test-showtime-options.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimatedTotal } from '../lib/showtime-options.ts';
import { dayFacets } from '../lib/showtime-facets.ts';
import { editionOf, extractFormats, formatVersionLabel, formatVersionText, normalizeTitle, stripEnglishTitleNoise } from '../lib/versions.ts';
import { zhLanguages, zhSubtitles } from '../lib/lang-zh.ts';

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
