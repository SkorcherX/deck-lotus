import test from 'node:test';
import assert from 'node:assert/strict';
import { comparePrices, retailPrices } from '../src/shared/priceCompare.js';
import { pricesFromRow } from '../src/services/manaPoolPrices.js';
import { rankMovers, summarisePriceCheck } from '../src/services/analyticsMath.js';

test('Near Mint is the comparison, and market only stands in for it', () => {
  // Foil Glimpse of Nature: Mana Pool's market figure was $0.15.
  assert.equal(comparePrices(54.62, { nm: 50, market: 0.15 }).disagree, false);
  assert.equal(comparePrices(54.62, { nm: null, market: 0.15 }).basis, 'market');
  assert.equal(comparePrices(148.99, { nm: 540.08, market: 49.85 }).disagree, true);
});

test('a missing side is no comparison, and pennies are not a disagreement', () => {
  assert.equal(comparePrices(null, { nm: 5 }), null);
  assert.equal(comparePrices(5, {}), null);
  assert.equal(comparePrices(0.05, { nm: 0.15 }).disagree, false);
});

test('etched answers for foil only where there is no foil price', () => {
  assert.deepEqual(retailPrices({ etched: { '2026-12-24': 7 } }), { normal: null, foil: 7 });
  assert.deepEqual(retailPrices({ normal: 1, foil: { '2026-12-23': 2, '2026-12-24': 3 }, etched: 7 }), { normal: 1, foil: 3 });
  assert.deepEqual(retailPrices(undefined), { normal: null, foil: null });
});

test('feed rows are cents, and never stored as a bare normal or foil', () => {
  const out = Object.fromEntries(pricesFromRow({
    price_cents: 100, price_cents_nm: 364, price_cents_lp_plus: 274, price_market: 243,
    price_cents_nm_foil: null, price_cents_nm_etched: 900,
  }));
  assert.deepEqual(out, { nm_normal: 3.64, lp_normal: 2.74, market_normal: 2.43, nm_foil: 9 });
});

test('price check ranks by the gap across copies held', () => {
  const row = (name, quantity, tcg, mpNm) => ({ name, quantity, tcg, mpNm });
  const out = summarisePriceCheck([row('A', 1, 10, 30), row('B', 4, 20, 10), row('C', 1, 10, 11), row('D', 1, 10, null)]);
  assert.equal(out.compared, 3);
  assert.deepEqual(out.rows.map((r) => [r.name, r.totalGap]), [['B', -40], ['A', 20]]);
});

test('a mover the other site does not back is marked', () => {
  const m = rankMovers([
    { name: 'Spike', quantity: 1, then: 10, now: 40, mpNm: 11 },
    { name: 'Real', quantity: 1, then: 10, now: 20, mpNm: 19 },
    { name: 'New etched price', quantity: 1, then: null, now: 50 },
  ]);
  assert.deepEqual(m.gainers.map((g) => [g.name, g.doubtful]), [['Spike', true], ['Real', false]]);
});
