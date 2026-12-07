import { pool, withTransaction } from '../../../config/db.js';
import * as repo from '../repositories/counter.repository.js';
import { updateModuleParameters } from '../../../core/services/systemParameter.service.js';
import { pickReceiptSettings } from '../../../backoffice/services/appParameter.service.js';

function parseBoolFlag(v) {
  if (v === true || v === 1) return true;
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'y' || s === 'admin';
}

function parseContext(authStaff, query = {}) {
  // Counter-POS sales write sales_master.staff_id = business staff_id.
  // Salon settle writes staff PK (authStaff.id) — salon routes set counterStaffKey='pk'.
  const staffPk = Number(authStaff.id ?? authStaff.staff_pk ?? authStaff.staffPk);
  const staffBiz = Number(authStaff.staff_id);
  const usePk = authStaff.counterStaffKey === 'pk' && Number.isFinite(staffPk) && staffPk > 0;
  return {
    companyId: Number(authStaff.company_id),
    branchId:  Number(authStaff.branch_id),
    stationId: Number(authStaff.station_id ?? authStaff.branch_id),
    staffId:   usePk || !(staffBiz > 0) ? staffPk : staffBiz,
    counterNo: Number(query.counterNo ?? 1),
    // Admin counter close: all cashiers' pending on this counter
    allStaff:  parseBoolFlag(query.allStaff ?? query.admin),
  };
}

/**
 * Build the full summary object from DB.
 * Used by both X Report (read-only) and Z Report (before closing).
 */
async function buildSummary(ctx) {
  const [sales, cashFlow, receipts, staffRows, voids] = await Promise.all([
    repo.getPendingSummary(pool, ctx),
    repo.getCashInOutTotals(pool, ctx),
    repo.getCreditReceiptTotals(pool, ctx),
    repo.getPendingStaffBreakdown(pool, ctx),
    repo.getPendingVoidTotals(pool, ctx),
  ]);

  const totalCash    = Number(sales.total_cash);
  const totalCredit  = Number(sales.total_credit);
  const totalCard    = Number(sales.total_card);
  const totalOnline  = Number(sales.total_online ?? 0);
  const totalVoucher = Number(sales.total_voucher ?? 0);
  const totalDiscount = Number(sales.total_discount);
  const itemDiscountTotal = Number(sales.item_discount_total ?? 0);
  const totalRefund  = Number(sales.total_refund);
  const totalRoundOff = Number(sales.total_round_off);
  const totalTax     = Number(sales.total_tax);
  const totalRefundTax = Number(sales.total_refund_tax ?? 0);
  const grossAmount  = Number(sales.gross_amount);
  const totalTip     = Number(sales.total_tip ?? 0);
  const totalCashTip = Number(sales.total_cash_tip ?? 0);
  const totalCardTip = Number(sales.total_card_tip ?? 0);
  const cashSales    = Number(sales.cash_sales ?? 0);
  const cashRefund   = Number(sales.cash_refund ?? 0);
  const cashIn       = Number(cashFlow.cash_in);
  const cashOut      = Number(cashFlow.cash_out);
  const openingFloat = Number(cashFlow.opening_float ?? 0);
  const pettyCashIn  = Number(cashFlow.petty_cash_in ?? 0);
  const pettyCashOut = Number(cashFlow.petty_cash_out ?? 0);
  const creditReceiptCash = Number(receipts.receipt_cash);
  const creditReceiptCard = Number(receipts.receipt_card);

  // Physical cash in drawer = opening float + cash sales - cash refunds + cash tips
  // + credit receipts (cash) + cash in - cash out (petty cash included in in/out).
  // totalCash is already net of cash refunds (RETURN bills are subtracted in SQL),
  // so totalRefund (all refund modes) must NOT be subtracted again here.
  // Card tips do not enter the cash drawer.
  const cashToBeCollected =
    openingFloat + totalCash + totalCashTip + creditReceiptCash
    + cashIn + pettyCashIn - cashOut - pettyCashOut;

  return {
    totalCash,
    cashSales,
    cashRefund,
    openingFloat,
    pettyCashIn,
    pettyCashOut,
    billCancelledCount:  Number(voids.bill_cancelled_count ?? 0),
    billCancelledAmount: Number(voids.bill_cancelled_amount ?? 0),
    itemCancelledCount:  Number(voids.item_cancelled_count ?? 0),
    itemCancelledAmount: Number(voids.item_cancelled_amount ?? 0),
    totalCredit,
    totalCard,
    totalOnline,
    totalVoucher,
    totalDiscount,
    itemDiscountTotal,
    totalRefund,
    totalRoundOff,
    totalTax,
    totalRefundTax,
    totalTip,
    totalCashTip,
    totalCardTip,
    grossAmount,
    cashIn,
    cashOut,
    creditReceiptCash,
    creditReceiptCard,
    creditReceiptCount: Number(receipts.receipt_count),
    cashToBeCollected,
    billCount:       Number(sales.bill_count),
    cashBillCount:   Number(sales.cash_bill_count),
    creditBillCount: Number(sales.credit_bill_count),
    cardBillCount:   Number(sales.card_bill_count),
    multiBillCount:  Number(sales.multi_bill_count),
    complimentBillCount: Number(sales.compliment_bill_count ?? 0),
    startBillNo:  sales.start_bill_no ? Number(sales.start_bill_no) : null,
    endBillNo:    sales.end_bill_no   ? Number(sales.end_bill_no)   : null,
    staffSales: mapStaffSalesRows(staffRows),
  };
}

function mapStaffSalesRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => ({
    staffId:      r.staff_id != null ? Number(r.staff_id) : null,
    staffName:    r.staff_name != null ? String(r.staff_name) : 'Unknown',
    billCount:    Number(r.bill_count ?? 0),
    saleAmount:   Number(r.sale_amount ?? 0),
    tipAmount:    Number(r.tip_amount ?? 0),
    refundAmount: Number(r.refund_amount ?? 0),
    cashAmount:   Number(r.cash_amount ?? 0),
    cardAmount:   Number(r.card_amount ?? 0),
    creditAmount: Number(r.credit_amount ?? 0),
  }));
}

function mapCashInOutRow(r) {
  return {
    id:              Number(r.id),
    transactionType: r.transaction_type,
    category:        r.category ?? 'GENERAL',
    amount:          Number(r.amount),
    remarks:         r.remarks ?? null,
    // null = amount typed without counting notes (or saved before migration 158)
    cashDenoms:      Array.isArray(r.cash_denoms) ? r.cash_denoms.map((d) => ({ value: Number(d.value), count: Number(d.count) })) : null,
    createdAt:       r.created_at,
  };
}

/**
 * GET /counter/summary
 * Returns live pending totals. No DB writes (X Report data source).
 */
export async function getSummary(authStaff, query) {
  const ctx = parseContext(authStaff, query);
  const summary = await buildSummary(ctx);
  const cashInOutList = await repo.getCashInOutList(pool, ctx);
  return { ...summary, cashInOutList: cashInOutList.map(mapCashInOutRow) };
}

/**
 * Notes counted at close → [{ value, count }] (counted notes only, biggest first), or null when nothing counted.
 * Optional: a cashier may type the collected amount instead, so it is not checked against collectedCash.
 */
export function parseCashDenoms(raw) {
  if (raw == null) return null;
  const bad = (msg) => { const e = new Error(`cashDenoms: ${msg}`); e.status = 400; return e; };
  if (!Array.isArray(raw) || raw.length > 30) throw bad('expected a list of up to 30 notes');
  const list = raw.map((d) => {
    const value = Math.round(Number(d?.value) * 1000) / 1000;
    const count = Number(d?.count);
    if (!(value > 0 && value <= 100000)) throw bad(`invalid note value ${d?.value}`);
    if (!Number.isInteger(count) || count < 0 || count > 999999) throw bad(`invalid count for ${value}`);
    return { value, count };
  }).filter((d) => d.count > 0).sort((a, b) => b.value - a.value);
  return list.length ? list : null;
}

/**
 * POST /counter/close  { counterNo, collectedCash, collectedCard?, cashDenoms?, reportType? }
 * X Report: saves a snapshot record, no sales update.
 * Z Report: saves record + marks all pending sales/cash-in-out as closed.
 */
export async function closeCounter(authStaff, body) {
  const ctx = parseContext(authStaff, body);
  const reportType   = (body.reportType ?? 'Z').toUpperCase();
  const collectedCash = Number(body.collectedCash ?? 0);

  if (reportType !== 'X' && reportType !== 'Z') {
    const e = new Error('reportType must be X or Z'); e.status = 400; throw e;
  }
  const cashDenoms = parseCashDenoms(body.cashDenoms);

  // Always re-fetch totals from DB — never trust frontend numbers
  const summary = await buildSummary(ctx);
  const cashDifference = collectedCash - summary.cashToBeCollected;
  // Card machine batch total = card sales + card tips + credit received by card
  const collectedCard = Number(body.collectedCard ?? 0);
  const cardToBeCollected = summary.totalCard + summary.totalCardTip + summary.creditReceiptCard;
  const cardDifference = collectedCard - cardToBeCollected;
  const card = { cardToBeCollected, collectedCard, cardDifference };

  const closeData = {
    ...ctx,
    reportType,
    ...summary,
    collectedCash,
    cashDifference,
  };

  if (reportType === 'X') {
    // X Report — read-only snapshot, nothing saved to DB
    return { reportType: 'X', ...summary, collectedCash, cashDifference, ...card };
  }

  // Z Report — full close inside a transaction
  const { closeId, closeNo, billsClosed } = await withTransaction(async (client) => {
    const seq = await repo.getNextCloseSeq(client, ctx.companyId);
    const closeNo = `Z-C${ctx.counterNo}-${String(seq).padStart(4, '0')}`;
    const { id } = await repo.insertCounterClose(client, { ...closeData, closeNo });
    await repo.saveCloseCard(client, { companyId: ctx.companyId, closeId: id, ...card });
    await repo.saveCloseRefundTax(client, { companyId: ctx.companyId, closeId: id, totalRefundTax: summary.totalRefundTax });
    if (cashDenoms) await repo.saveCloseDenoms(client, { companyId: ctx.companyId, closeId: id, cashDenoms });
    const billsClosed = await repo.markSalesAsClosed(client, { ...ctx, closeId: id });
    await repo.markCashInOutAsClosed(client, { ...ctx, closeId: id });
    await repo.markCreditReceiptsAsClosed(client, { ...ctx, closeId: id });
    await repo.markVoidLogAsClosed(client, { ...ctx, closeId: id });
    return { closeId: id, closeNo, billsClosed };
  });

  return {
    closeId, closeNo, reportType: 'Z', billsClosed,
    ...summary, collectedCash, cashDifference, ...card,
  };
}

/**
 * POST /counter/cash-in-out  { counterNo, transactionType, amount, remarks }
 * Add a cash in or cash out entry for the current session.
 */
const CASH_CATEGORIES = new Set(['GENERAL', 'OPENING_FLOAT', 'PETTY_CASH', 'EXPENSE']);

export async function addCashInOut(authStaff, body) {
  const ctx = parseContext(authStaff, body);
  const { transactionType, amount, remarks } = body;
  const category = String(body.category ?? 'GENERAL').trim().toUpperCase() || 'GENERAL';

  if (!['CASH_IN', 'CASH_OUT'].includes(transactionType)) {
    const e = new Error('transactionType must be CASH_IN or CASH_OUT'); e.status = 400; throw e;
  }
  if (!CASH_CATEGORIES.has(category)) {
    const e = new Error(`category must be one of ${[...CASH_CATEGORIES].join(', ')}`); e.status = 400; throw e;
  }
  if (category === 'OPENING_FLOAT') {
    if (transactionType !== 'CASH_IN') {
      const e = new Error('Opening float must be a CASH_IN'); e.status = 400; throw e;
    }
    if (await repo.hasPendingOpeningFloat(pool, ctx)) {
      const e = new Error('Opening float already entered for this shift'); e.status = 409; throw e;
    }
  }
  const amt = Number(amount);
  if (!amt || amt <= 0) {
    const e = new Error('amount must be a positive number'); e.status = 400; throw e;
  }

  // Notes counted on the till must add up to the amount (same shape/validation as the Z cash count).
  const cashDenoms = parseCashDenoms(body.cashDenoms);
  if (cashDenoms) {
    const notesTotal = Math.round(cashDenoms.reduce((s, d) => s + d.value * d.count, 0) * 1000) / 1000;
    if (Math.abs(notesTotal - Math.round(amt * 1000) / 1000) > 0.0005) {
      const e = new Error(`cashDenoms total ${notesTotal} does not match amount ${amt}`); e.status = 400; throw e;
    }
  }

  const row = await repo.insertCashInOut(pool, { ...ctx, transactionType, amount: amt, remarks, category, cashDenoms });
  return mapCashInOutRow(row);
}

/**
 * GET /counter/cash-in-out?counterNo=1
 * List pending cash in/out entries for the current session.
 */
export async function getCashInOutList(authStaff, query) {
  const ctx = parseContext(authStaff, query);
  const rows = await repo.getCashInOutList(pool, ctx);
  return rows.map(mapCashInOutRow);
}

/**
 * GET /counter/cash-in-out/report?dateFrom&dateTo&counterNo&closeNo&limit
 */
export async function getCashInOutReport(authStaff, query) {
  const companyId = Number(authStaff.company_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  const today     = new Date().toISOString().slice(0, 10);
  const counterNo = query.counterNo != null && query.counterNo !== ''
    ? Number(query.counterNo)
    : null;

  const { rows, summary } = await repo.listCashInOutReport(pool, {
    companyId,
    stationId,
    counterNo,
    dateFrom: query.dateFrom || today,
    dateTo:   query.dateTo   || today,
    closeNo:  query.closeNo ?? query.counterCloseNo ?? null,
    limit:    query.limit,
  });

  const totalCashIn  = Number(summary.total_cash_in ?? 0);
  const totalCashOut = Number(summary.total_cash_out ?? 0);

  return {
    transactions: rows.map(r => ({
      id:              Number(r.id),
      transactionType: r.transaction_type,
      category:        r.category ?? 'GENERAL',
      amount:          Number(r.amount),
      remarks:         r.remarks ?? null,
      createdAt:       r.created_at,
      counterNo:       Number(r.counter_no),
      closeStatus:     r.close_status ?? null,
      counterCloseNo:  r.counter_close_no ?? 'PENDING',
      counterCloseId:  r.counter_close_id != null ? Number(r.counter_close_id) : null,
      staffName:       r.staff_name ?? null,
    })),
    summary: {
      totalCashIn,
      totalCashOut,
      netCash:       totalCashIn - totalCashOut,
      entryCount:    Number(summary.entry_count ?? 0),
      cashInCount:   Number(summary.cash_in_count ?? 0),
      cashOutCount:  Number(summary.cash_out_count ?? 0),
    },
  };
}

function resolveCreditReceipts(r) {
  const linkedCash  = Number(r.linked_receipt_cash ?? 0);
  const linkedCard  = Number(r.linked_receipt_card ?? 0);
  const linkedCount = Number(r.linked_receipt_count ?? 0);
  const storedCash  = Number(r.credit_receipt_cash ?? 0);
  const storedCard  = Number(r.credit_receipt_card ?? 0);
  const storedCount = Number(r.credit_receipt_count ?? 0);
  if (linkedCount > 0 || linkedCash > 0 || linkedCard > 0) {
    return { creditReceiptCash: linkedCash, creditReceiptCard: linkedCard, creditReceiptCount: linkedCount };
  }
  return { creditReceiptCash: storedCash, creditReceiptCard: storedCard, creditReceiptCount: storedCount };
}

function mapCloseRow(r) {
  const receipts = resolveCreditReceipts(r);
  // NULL = closed before migration 141 (card not counted).
  const cardDifference = r.card_difference != null ? Number(r.card_difference) : null;
  return {
    closeId:           Number(r.id),
    closeNo:           r.close_no ?? null,
    reportType:        r.report_type ?? 'Z',
    closeDate:         r.close_date,
    counterNo:         Number(r.counter_no),
    staffName:         r.staff_name ?? null,
    totalCash:         Number(r.total_cash),
    totalCredit:       Number(r.total_credit),
    totalCard:         Number(r.total_card),
    totalDiscount:     Number(r.total_discount ?? 0),
    totalRefund:       Number(r.total_refund ?? 0),
    totalRoundOff:     Number(r.total_round_off ?? 0),
    totalTax:          Number(r.total_tax ?? 0),
    totalRefundTax:    Number(r.total_refund_tax ?? 0),
    grossAmount:       Number(r.gross_amount),
    cashIn:            Number(r.cash_in ?? 0),
    cashOut:           Number(r.cash_out ?? 0),
    cashToBeCollected: Number(r.cash_to_be_collected),
    collectedCash:     Number(r.collected_cash),
    cashDifference:    Number(r.cash_difference),
    cardToBeCollected: r.card_to_be_collected != null ? Number(r.card_to_be_collected) : null,
    collectedCard:     r.collected_card != null ? Number(r.collected_card) : null,
    cardDifference,
    netDifference:     Number(r.cash_difference) + (cardDifference ?? 0),
    billCount:         Number(r.bill_count),
    startBillNo:       r.start_bill_no != null ? Number(r.start_bill_no) : null,
    endBillNo:         r.end_bill_no != null ? Number(r.end_bill_no) : null,
    openingFloat:      Number(r.opening_float ?? 0),
    pettyCashIn:       Number(r.petty_cash_in ?? 0),
    pettyCashOut:      Number(r.petty_cash_out ?? 0),
    billCancelledCount:  Number(r.bill_cancelled_count ?? 0),
    billCancelledAmount: Number(r.bill_cancelled_amount ?? 0),
    itemCancelledCount:  Number(r.item_cancelled_count ?? 0),
    itemCancelledAmount: Number(r.item_cancelled_amount ?? 0),
    ...receipts,
  };
}

/**
 * GET /counter/history?counterNo=1&dateFrom=&dateTo=&limit=
 */
export async function getHistory(authStaff, query) {
  const ctx = parseContext(authStaff, query);
  const today = new Date().toISOString().slice(0, 10);
  // Viewer / admin: allStaff=true lists every cashier on the counter.
  // Default stays staff-scoped unless the client asks for all.
  const rows = await repo.getCloseHistory(pool, {
    ...ctx,
    dateFrom: query.dateFrom || today,
    dateTo:   query.dateTo   || today,
    limit:    query.limit,
    allStaff: ctx.allStaff,
  });
  return rows.map(mapCloseRow);
}

/**
 * GET /counter/history/:closeId
 */
export async function getCloseDetail(authStaff, closeId) {
  const companyId = Number(authStaff.company_id);
  const cid = Number(closeId);
  const record = await repo.getCloseById(pool, { companyId, closeId: cid });
  if (!record) {
    const e = new Error('Counter close record not found'); e.status = 404; throw e;
  }
  const receipts = await repo.getCreditReceiptTotalsForClose(pool, companyId, cid);
  const cashInOutRows = await repo.getCashInOutByCloseId(pool, { companyId, closeId: cid });
  const staffRows = await repo.getStaffBreakdownForClose(pool, {
    companyId,
    closeId: cid,
  });
  return {
    ...mapCloseRow({
      ...record,
      linked_receipt_cash:  receipts.receipt_cash,
      linked_receipt_card:  receipts.receipt_card,
      linked_receipt_count: receipts.receipt_count,
    }),
    staffSales: mapStaffSalesRows(staffRows),
    cashInOutList: cashInOutRows.map(mapCashInOutRow),
  };
}

function optNum(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * ERP admin — GET /api/counter-closes?dateFrom&dateTo&stationId&counterNo&staffId&billNo&limit
 * billNo ("B-123" or "123") finds the close containing that bill; date filters are ignored then.
 */
export async function listCounterClosesAdmin(authStaff, query = {}) {
  const companyId = Number(authStaff.company_id);
  const today = new Date().toISOString().slice(0, 10);
  const billRaw = String(query.billNo ?? '').replace(/^[A-Za-z]+-?/, '').trim();
  const billNo = billRaw ? optNum(billRaw) : null;
  if (billRaw && !(billNo > 0)) {
    const e = new Error('Invalid bill number'); e.status = 400; throw e;
  }
  const rows = await repo.listClosesAdmin(pool, {
    companyId,
    branchId:  optNum(query.branchId),
    stationId: optNum(query.stationId),
    counterNo: optNum(query.counterNo),
    staffId:   optNum(query.staffId),
    dateFrom:  query.dateFrom || today,
    dateTo:    query.dateTo   || today,
    billNo,
    reportType: query.reportType ? String(query.reportType).toUpperCase().slice(0, 1) : null,
    limit: query.limit,
  });
  const tenders = groupTenders(await repo.getTenderTotalsForCloses(pool, { companyId, closes: rows }));
  return rows.map((r) => mapAdminCloseRow(r, tenders.get(String(r.id))));
}

/** ERP admin — GET /api/counter-closes/:closeId */
export async function getCounterCloseAdmin(authStaff, closeId) {
  const companyId = Number(authStaff.company_id);
  const cid = Number(closeId);
  if (!Number.isInteger(cid) || cid < 1) {
    const e = new Error('Invalid counter close id'); e.status = 400; throw e;
  }
  const record = await repo.getCloseByIdWithStaff(pool, { companyId, closeId: cid });
  if (!record) {
    const e = new Error('Counter close record not found'); e.status = 404; throw e;
  }
  const [receipts, cashInOutRows, staffRows, tenderRows] = await Promise.all([
    repo.getCreditReceiptTotalsForClose(pool, companyId, cid),
    repo.getCashInOutByCloseId(pool, { companyId, closeId: cid }),
    repo.getStaffBreakdownForClose(pool, { companyId, closeId: cid }),
    repo.getTenderTotalsForCloses(pool, { companyId, closes: [record] }),
  ]);
  return {
    ...mapAdminCloseRow({
      ...record,
      linked_receipt_cash:  receipts.receipt_cash,
      linked_receipt_card:  receipts.receipt_card,
      linked_receipt_count: receipts.receipt_count,
    }, groupTenders(tenderRows).get(String(cid))),
    staffSales: mapStaffSalesRows(staffRows),
    cashInOutList: cashInOutRows.map(mapCashInOutRow),
  };
}

/** close_id → [{ payMode, billCount, amount, returnBills }] (returnBills is per close, same on every row) */
function groupTenders(rows) {
  const map = new Map();
  for (const r of rows ?? []) {
    const key = String(r.close_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({
      payMode: r.pay_mode, billCount: Number(r.bill_count), amount: Number(r.amount), returnBills: Number(r.return_bills ?? 0),
    });
  }
  return map;
}

const NON_OTHER_MODES = new Set(['CASH', 'CARD', 'CREDIT', 'ONLINE', 'COMPLIMENT']);

/** Close row in the shape the ERP Counter Close List / Edit pages read. */
function mapAdminCloseRow(r, tenders = []) {
  const base = mapCloseRow(r);
  const sumOf = (list) => list.reduce((n, t) => n + t.amount, 0);
  const otherPayments = tenders.filter((t) => !NON_OTHER_MODES.has(t.payMode));
  return {
    ...base,
    // Counter/salon closes stored online inside total_card; split it out when the bills are found.
    totalCard:     tenders.length ? sumOf(tenders.filter((t) => t.payMode === 'CARD')) : base.totalCard,
    totalOnline:   sumOf(tenders.filter((t) => t.payMode === 'ONLINE')),
    totalOther:    sumOf(otherPayments),
    otherPayments,
    tenders,
    stationId:     r.station_id != null ? Number(r.station_id) : null,
    branchId:      r.branch_id != null ? Number(r.branch_id) : null,
    // Counter = the POS station's name; counter_no is 1 on every station without a number set.
    counterName:   r.station_name || `Counter ${r.counter_no}`,
    locationBranchId: r.location_branch_id != null ? Number(r.location_branch_id) : null,
    locationName:  r.location_name ?? null,
    receiptAmount: base.creditReceiptCash + base.creditReceiptCard,
    // null = notes not counted at close (typed amount, restaurant close, or before migration 145)
    cashDenoms:    Array.isArray(r.cash_denoms) ? r.cash_denoms.map((d) => ({ value: Number(d.value), count: Number(d.count) })) : null,
    returnBillCount: tenders[0]?.returnBills ?? 0,
    remarks:       r.remarks ?? null,
    postStatus:    r.post_status ?? 'NOT POSTED',
    // Edit / post / unpost to accounts are not implemented server-side yet.
    canSave: false,
    canPost: false,
    canUnpost: false,
  };
}

// Header / footer lines + images (Counter-pos src/lib/receiptBlocks.js), drawn by the till at print time.
// Image blocks end up on a print canvas / Android bitmap decoder: PNG/JPEG data URLs only.
const RECEIPT_IMAGE_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/;
const RECEIPT_IMAGE_MAX = 250000;  // one uploaded image inside the blocks (≈ 180 KB)
const RECEIPT_BLOCKS_MAX = 600000; // whole blocks JSON for one section

const isReceiptImage = (s, max) => typeof s === 'string' && s.length <= max && RECEIPT_IMAGE_RE.test(s);

function validBlock(b) {
  if (b?.type === 'text') return typeof b.text === 'string' && b.text.length <= 80;
  return b?.type === 'image' && isReceiptImage(b.src, RECEIPT_IMAGE_MAX);
}

/** Error message for a bad receipt value, or null. */
function receiptValueError(key, value) {
  const s = String(value ?? '');
  if (key.startsWith('heading')) return s.length > 60 ? 'Header / footer lines are limited to 60 characters' : null;
  if (!s) return null;
  if (key === 'receipt_bill_layout') {
    // Shape / ranges are enforced by the till when it reads this (posSettings.parseBillLayout).
    let v;
    try { v = JSON.parse(s); } catch { return 'Bill layout is not valid'; }
    return s.length <= 4000 && v && typeof v === 'object' && !Array.isArray(v) ? null : 'Bill layout is not valid';
  }
  if (key.endsWith('_blocks')) {
    if (s.length > RECEIPT_BLOCKS_MAX) return 'Header / footer has too many large images';
    let list;
    try { list = JSON.parse(s); } catch { return 'Header / footer blocks are not valid'; }
    return Array.isArray(list) && list.length <= 10 && list.every(validBlock) ? null : 'Header / footer blocks are not valid';
  }
  return null;
}

/**
 * Control Panel → bill receipt layout (POS parameters, company-wide).
 * Only receipt keys are written; anything else in the body is dropped.
 */
export async function saveReceiptSettings(authStaff, body) {
  const patch = pickReceiptSettings(body);
  if (!Object.keys(patch).length) {
    const err = new Error('No receipt settings to save');
    err.status = 400;
    throw err;
  }
  const copies = Number(patch.receipt_copies ?? 1);
  if (!Number.isInteger(copies) || copies < 1 || copies > 10) {
    const err = new Error('Bill print copies must be between 1 and 10');
    err.status = 400;
    throw err;
  }
  for (const [k, v] of Object.entries(patch)) {
    const message = receiptValueError(k, v);
    if (message) {
      const err = new Error(message);
      err.status = 400;
      throw err;
    }
  }
  const result = await updateModuleParameters(
    pool, Number(authStaff.company_id), 'POS', patch, String(authStaff.staff_id ?? 'pos'),
  );
  return { receiptSettings: pickReceiptSettings(result.parameters), ignored: result.ignored };
}
