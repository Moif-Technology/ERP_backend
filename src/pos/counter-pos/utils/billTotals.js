import { roundTo } from '../../../utils/money.js';

/**
 * Header totals of a till bill for a given bill discount (before VAT). Same math as the till's
 * recalc (Counter-pos posStore.js): VAT shrinks with the taxable amount, auto round-off goes up
 * to the next 0.25. lines = saved sales_child rows (already net of line discount).
 * Keep in step with ERP_frontend/src/modules/backoffice/lib/tillBillTotals.js.
 */
export function tillBillTotals(lines, billDiscount, { dp = 2, autoRoundOff = false } = {}) {
  const r = (v) => roundTo(v, dp);
  const sum = (key) => r(lines.reduce((a, l) => a + (Number(l[key]) || 0), 0));
  const subTotal = sum('subtotal_amount');
  const lineDiscount = sum('discount_amount');
  const taxable = r(subTotal - billDiscount);
  const tax = r(sum('tax_1_amount') * (subTotal !== 0 ? taxable / subTotal : 1));
  const gross = r(taxable + tax);
  const net = autoRoundOff ? (Math.ceil(Math.round(gross * 1000) / 250) * 250) / 1000 : gross;
  return { subTotal, discount: r(lineDiscount + billDiscount), taxable, tax, roundOff: r(net - gross), net: r(net) };
}
