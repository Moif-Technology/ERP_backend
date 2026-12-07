import test from 'node:test';
import assert from 'node:assert/strict';
import { tillBillTotals } from '../src/pos/counter-pos/utils/billTotals.js';

const line = (sub, tax, disc = 0) => ({ subtotal_amount: String(sub), tax_1_amount: String(tax), discount_amount: String(disc) });

test('matches a real till bill: 121.54 less 6.08, mixed VAT', () => {
  const t = tillBillTotals([line('92.2500', 0), line('29.2900', '1.4600')], 6.08);
  assert.deepEqual(t, { subTotal: 121.54, discount: 6.08, taxable: 115.46, tax: 1.39, roundOff: 0, net: 116.85 });
});

test('no bill discount keeps the shelf price; line discount stays in the header discount', () => {
  const t = tillBillTotals([line(438.1, 21.9, 10)], 0);
  assert.equal(t.net, 460);
  assert.equal(t.discount, 10);
});

test('auto round-off goes up to the next 0.25', () => {
  const t = tillBillTotals([line(100, 5)], 10, { autoRoundOff: true });
  assert.equal(t.net, 94.5);
  const u = tillBillTotals([line(100, 5)], 10.1, { autoRoundOff: true });
  assert.deepEqual([u.taxable, u.tax, u.roundOff, u.net], [89.9, 4.5, 0.1, 94.5]);
});
