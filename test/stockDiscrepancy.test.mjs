import test from 'node:test';
import assert from 'node:assert/strict';
import { stockDiscrepancy } from '../src/backoffice/services/report.service.js';

// Client sheet "Shop Discrepancy Matrix" + "Final Stock Discrepancy Closing Report".
const shop = (shopId, received, sold, ret, returned, returnedLines = returned > 0 ? 1 : 0) => (
  { shopId, received, sold, ret, returned, returnedLines });
const SHEET = [
  { product_id: 1, code: 'P-NB-07', cost_price: 30, store_qty: 32, shops: [shop(1, 20, 3, 1, 17)] },
  { product_id: 2, code: 'P-NB-04', cost_price: 35, store_qty: 28, shops: [shop(1, 10, 2, 0, 8), shop(3, 10, 0, 0, 10)] },
  { product_id: 3, code: 'P-NB-01', cost_price: 25, store_qty: 34, shops: [shop(2, 28, 4, 0, 22)] },
  { product_id: 4, code: 'K-CR-04', cost_price: 30, store_qty: 30, shops: [shop(4, 20, 5, 1, 15)] },
  { product_id: 5, code: 'K-CR-05', cost_price: 35, store_qty: 29, shops: [shop(3, 20, 1, 0, 19)] },
  { product_id: 6, code: 'P-NB-02', cost_price: 25, store_qty: 40, shops: [shop(1, 20, 0, 0, 20)] },
];

const run = async (rows) => stockDiscrepancy(
  { query: async () => ({ rows }) },
  { company_id: 1 },
  { fromDate: '2026-11-11', toDate: '2026-11-11' },
);

test('stock discrepancy reproduces the client sheet', async () => {
  const out = await run(SHEET);
  const sum = (k) => out.reduce((s, r) => s + r[k], 0);
  assert.deepEqual(
    ['openQty', 'transferOutQty', 'soldQty', 'returnQty', 'transferInQty', 'requiredQty', 'currentQty', 'discrepancy', 'discrepancyValue']
      .map(sum),
    [210, 128, 15, 2, 111, 197, 193, -4, -110],
  );
  assert.equal(sum('shopDiscrepancy'), -4);
  assert.equal(sum('shopDiscrepancyValue'), -110);
  assert.deepEqual(out[0], {
    ...out[0], openQty: 35, requiredQty: 33, currentQty: 32, discrepancy: -1, discrepancyValue: -30, byShop: { 1: -1 },
  });
  assert.deepEqual(out[2].byShop, { 2: -2 });
});

test('a shop that has not returned stock keeps the product pending', async () => {
  const [r] = await run([{ product_id: 9, cost_price: 10, store_qty: 0, shops: [shop(1, 5, 0, 0, 0), shop(2, 3, 1, 0, 2)] }]);
  assert.deepEqual(r.byShop, { 1: null, 2: 0 });
  assert.equal(r.discrepancy, null);
  assert.equal(r.discrepancyValue, null);
  assert.equal(r.shopDiscrepancy, 0);
});

test('a 0-qty return line closes the count and shows the shortage', async () => {
  // Shop got 10, sold 5, should hold 5, has none: end-of-day transfer line with qty 0.
  const [r] = await run([{ product_id: 9, cost_price: 10, store_qty: 0, shops: [shop(1, 10, 5, 0, 0, 1)] }]);
  assert.deepEqual(r.byShop, { 1: -5 });
  assert.equal(r.discrepancy, -5);
  assert.equal(r.discrepancyValue, -50);
});
