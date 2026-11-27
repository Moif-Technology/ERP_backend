/** Header discount on subtotal; tax recalculated on discounted subtotal (proportional per line). */
import { roundTo } from '../../utils/money.js';

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function num(value, fallback = 0) {
  const parsed = parseFloat(String(value ?? '').replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function lineSubAndRate(line, dp) {
  return {
    sub: roundTo(num(line.subtotalAmount ?? line.subTotal ?? line.subtotal_amount, 0), dp),
    rate: round2(num(line.inputTax1Rate ?? line.vatPct ?? line.taxPercent ?? line.input_tax_1_rate, 0)),
  };
}

/** `dp` = company money decimals (default 2). */
export function computeHeaderDiscount(subSum, headerDiscAmt, headerDiscPct, dp = 2) {
  const base = roundTo(subSum, dp);
  return roundTo(num(headerDiscAmt, 0) + base * (num(headerDiscPct, 0) / 100), dp);
}

/**
 * @param {Array<{ subtotalAmount?, subTotal?, vatPct?, inputTax1Rate? }>} lines
 */
export function computePurchaseAmounts(lines, { headerDiscAmt = 0, headerDiscPct = 0, roundOff = 0, dp = 2 } = {}) {
  const round = (v) => roundTo(v, dp);
  const items = (lines || []).map((line) => lineSubAndRate(line, dp));
  const baseSub = round(items.reduce((s, x) => s + x.sub, 0));
  const absBase = Math.abs(baseSub);
  const headerDiscUnsigned = computeHeaderDiscount(absBase, headerDiscAmt, headerDiscPct, dp);
  const headerDisc = baseSub < 0 ? -headerDiscUnsigned : headerDiscUnsigned;

  let subAfterDisc;
  if (baseSub >= 0) {
    subAfterDisc = round(Math.max(0, baseSub - headerDisc));
  } else {
    subAfterDisc = round(-Math.max(0, absBase - Math.abs(headerDisc)));
  }

  const ratio = absBase > 0.0001 ? Math.abs(subAfterDisc) / absBase : 0;

  let sumTax = 0;
  let taxableSubAfter = 0;
  let exemptSubAfter = 0;
  for (const item of items) {
    const adjSub = round(item.sub * ratio);
    const tax = round(adjSub * (item.rate / 100));
    sumTax += tax;
    if (item.rate > 0.001) taxableSubAfter += adjSub;
    else exemptSubAfter += adjSub;
  }
  sumTax = round(sumTax);
  taxableSubAfter = round(taxableSubAfter);
  exemptSubAfter = round(exemptSubAfter);
  const totalAmount = subAfterDisc;
  const net = round(subAfterDisc + sumTax + num(roundOff, 0));

  return {
    baseSub,
    subAfterDisc,
    headerDisc,
    sumTax,
    taxableSubAfter,
    exemptSubAfter,
    totalAmount,
    totalBeforeRound: round(subAfterDisc + sumTax),
    net,
    ratio,
  };
}

export function resolveHeaderDiscountFromBody(body, subSum, dp = 2) {
  const headerDiscAmt = roundTo(num(body.headerDiscAmt, 0), dp);
  const headerDiscPct = round2(num(body.headerDiscPct ?? body.discountPercentage ?? body.discPct, 0));
  if (body.headerDiscAmt != null || body.headerDiscPct != null) {
    return { headerDiscAmt, headerDiscPct, headerDisc: computeHeaderDiscount(subSum, headerDiscAmt, headerDiscPct, dp) };
  }
  return {
    headerDiscAmt: roundTo(num(body.discountAmount, 0), dp),
    headerDiscPct: 0,
    headerDisc: roundTo(num(body.discountAmount, 0), dp),
  };
}
