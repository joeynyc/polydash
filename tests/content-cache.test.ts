import assert from 'node:assert/strict';
import test from 'node:test';
import { matchModelPricingProfile, type PricingRateOverrides } from '../shared/pricing.ts';
import { createContentKeeper, createDerivedList } from '../web/src/lib/contentCache.ts';
import { DASH, fmtCompactTokens, fmtMiB, fmtNum } from '../web/src/lib/format.ts';

test('fmtNum matches toLocaleString for every digit count and edge value', () => {
  const values = [0, -0, 0.5, 1.005, 2.5, -2.5, 999.995, 1234567.891, -1234567.891, 5e-324, 1e21, 2 ** 53, Number.MAX_VALUE, -Number.MAX_VALUE];
  for (let digits = 0; digits <= 20; digits++) {
    for (const v of values) {
      const expected = v.toLocaleString('en-US', {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      });
      assert.equal(fmtNum(v, digits), expected, `${v} with ${digits} digits`);
    }
  }
  for (const v of [null, undefined, Number.NaN, Infinity, -Infinity]) assert.equal(fmtNum(v), DASH);
  for (const v of [0, -0, -0.4, 12.5, 999, -1234.5, -1e21]) {
    assert.equal(fmtCompactTokens(v), Math.round(v).toLocaleString('en-US'));
    assert.equal(fmtMiB(v), `${Math.round(v).toLocaleString('en-US')} MiB`);
  }
});

test('createContentKeeper ignores fresh copies and passes real changes through', () => {
  type Prices = Record<string, { price: number; note?: string }> | undefined;
  const keep = createContentKeeper<Prices>();
  assert.equal(keep(undefined), undefined);
  const first = { a: { price: 1 } };
  assert.equal(keep(first), first);
  assert.equal(keep(structuredClone(first)), first);

  const changes: Prices[] = [
    { a: { price: 2 } },
    { b: { price: 2 } },
    { b: { price: 2, note: 'x' } },
    {},
    undefined,
  ];
  for (const changed of changes) assert.equal(keep(changed), changed);
});

test('createDerivedList re-derives only changed items and always reflects the latest input', () => {
  const derived: string[] = [];
  const list = createDerivedList(
    (item: { key: string; n: number }) => item.key,
    (item, rate: { usd: number }) => {
      derived.push(item.key);
      return { usd: item.n * rate.usd };
    },
  );
  const rate = { usd: 2 };
  const items = [{ key: 'a', n: 1 }, { key: 'b', n: 2 }, { key: 'c', n: 3 }];
  const first = list(items, rate);
  assert.equal(list(structuredClone(items), rate), first);

  derived.length = 0;
  const corrected = list([{ key: 'a', n: 10 }, items[1], items[2]], rate);
  assert.deepEqual(corrected.map((r) => r.usd), [20, 4, 6]);
  assert.equal(corrected[1], first[1]);
  assert.deepEqual(derived, ['a']);

  assert.deepEqual(list([items[2], items[1]], rate).map((r) => r.usd), [6, 4]);
  derived.length = 0;
  assert.deepEqual(list(items, rate).map((r) => r.usd), [2, 4, 6]);
  assert.deepEqual(derived, ['a'], 'an item that left the list must not be retained');
  assert.deepEqual(list(items, { usd: 3 }).map((r) => r.usd), [3, 6, 9]);
  assert.deepEqual(list([], rate), []);
});

test('model price matches follow the rates object and stay correct past the cache bound', () => {
  const rates = (inputPer1M: number): PricingRateOverrides => ({
    'acme/custom-model': {
      inputPer1M,
      cachedInputPer1M: inputPer1M / 10,
      outputPer1M: inputPer1M * 4,
      hasCacheDiscount: true,
      sourceId: 'acme/custom-model',
    },
  });
  const before = rates(1);
  const after = rates(7);
  assert.equal(matchModelPricingProfile('acme/custom-model', before).inputPer1M, 1);
  assert.equal(matchModelPricingProfile('acme/custom-model', after).inputPer1M, 7);
  assert.equal(matchModelPricingProfile('acme/custom-model', before).inputPer1M, 1);
  const builtIn = matchModelPricingProfile('acme/custom-model');
  assert.notEqual(builtIn.provider, 'OpenRouter');
  assert.equal(matchModelPricingProfile('acme/custom-model', null), builtIn);

  for (let i = 0; i < 5000; i++) matchModelPricingProfile(`filler-${i}-8b`, after);
  assert.equal(matchModelPricingProfile('acme/custom-model', after).inputPer1M, 7);
  assert.equal(matchModelPricingProfile('filler-0-8b', after).id, 'tier-small');
});
