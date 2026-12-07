import bcrypt from 'bcryptjs';
import { pool } from '../../../config/db.js';
import * as repo from '../repositories/sales.repository.js';
import * as customerRepo from '../repositories/customer.repository.js';
import * as staffRepo from '../repositories/staff.repository.js';
import * as appParameterRepo from '../../../backoffice/repositories/appParameter.repository.js';
import * as voucherRepo from '../../../accounts/repositories/voucher.repository.js';
import * as accountsParamRepo from '../../../accounts/repositories/accountsParameter.repository.js';
import { ensureCustomerLedgerForId } from '../../../backoffice/services/partyLedger.service.js';
import * as stockRepo from '../../../shared/repositories/stock.repository.js';
import * as productRepo from '../repositories/product.repository.js';
import * as allocRepo from '../../../shared/repositories/stationAllocation.repository.js';
import { getCompanyDecimals, moneyRounder } from '../../../utils/money.js';
import { insertAudit } from '../../../tools/repositories/tools.repository.js';
import { tillBillTotals } from '../utils/billTotals.js';
import {
  PM,
  normalizeBillPaymentMode,
  normalizeSplitPayMode,
  SPLIT_PAY_MODES,
  isMultiPaymentBillMode,
} from '../utils/paymentModes.js';

function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function up(v) {
  return String(v ?? '').trim().toUpperCase();
}

function buildPaymentSplits(body, paymentMode, netAmount) {
  const mode = normalizeBillPaymentMode(paymentMode || PM.CASH);
  const net = num(netAmount, 0);

  if (!isMultiPaymentBillMode(mode)) {
    // Plain card bill: one split row carries the bank receipt / approval ref.
    if (mode === PM.CREDITCARD && net > 0) {
      return [{
        payMode: PM.CREDITCARD,
        amount: net,
        tip: 0,
        refNo: String(body?.cardRefNo ?? body?.refNo ?? '').trim().slice(0, 50),
        creditCardTypeId: body?.creditCardTypeId != null ? Number(body.creditCardTypeId) : null,
      }];
    }
    return [];
  }

  const raw = Array.isArray(body?.paymentSplits) ? body.paymentSplits : [];
  const norm = raw
    .map(s => ({
      payMode: normalizeSplitPayMode(s?.payMode),
      amount: num(s?.amount, 0),
      tip: num(s?.tip, 0),
      refNo: String(s?.refNo ?? '').trim(),
      creditCardTypeId: s?.creditCardTypeId != null ? Number(s.creditCardTypeId) : null,
    }))
    .filter(s => SPLIT_PAY_MODES.has(s.payMode) && s.amount > 0);

  if (!norm.length) {
    const e = new Error('MULTIPAYMENT requires paymentSplits');
    e.status = 400;
    throw e;
  }

  const sum = norm.reduce((a, s) => a + num(s.amount, 0), 0);
  const tol = 0.02;
  if (Math.abs(sum - net) > tol) {
    const e = new Error(`Split total (${sum.toFixed(3)}) must equal netAmount (${net.toFixed(3)})`);
    e.status = 400;
    throw e;
  }
  return norm;
}

/** True when this bill is a sales return (refund). */
function detectSalesReturn(body, cartItems) {
  if (body?.isReturn === true) return true;
  if (num(body?.netAmount) < 0) return true;
  if (Array.isArray(cartItems) && cartItems.length > 0) {
    return cartItems.every(it => num(it.qty) < 0);
  }
  return false;
}

function splitMixedCart(cartItems) {
  const saleLines = [];
  const returnLines = [];
  for (const it of (cartItems ?? [])) {
    if (num(it.qty) < 0) returnLines.push(it);
    else saleLines.push(it);
  }
  return { saleLines, returnLines };
}

function isSchemaMismatch(err) {
  return err?.code === '42P01' || err?.code === '42703';
}

/**
 * Stock out (sale) or back in (return) for cart lines.
 * Only lines with a real productId move stock: group-only lines are stored under a
 * stand-in product and must not touch it. NON INVENTORY products are skipped.
 * Negative stock is allowed (migration 119), so a sale never fails for shortage.
 */
async function moveCartStock(client, { companyId, branchId, stationId, salesId, items, transactionType, createdBy, transactionDate }) {
  const direction = transactionType === 'SALES_RETURN' ? 1 : -1;
  const lines = (items ?? [])
    .map((it) => ({ productId: Number(it.productId ?? it.product_id), qty: Math.abs(num(it.qty)), unitPrice: num(it.unitPrice) }))
    .filter((L) => L.productId > 0 && L.qty > 0);
  if (!lines.length) return;

  const { rows } = await client.query(
    `SELECT m.product_id, COALESCE(m.stock_type, '') AS stock_type, COALESCE(i.average_cost, 0) AS average_cost,
            i.product_id IS NOT NULL AS has_row
       FROM core.product_master m
       LEFT JOIN core.product_inventory i
         ON i.company_id = m.company_id AND i.branch_id = $2 AND i.product_id = m.product_id
      WHERE m.company_id = $1 AND m.product_id = ANY($3::bigint[])`,
    [companyId, branchId, [...new Set(lines.map((L) => L.productId))]],
  );
  const kinds = new Map(rows.map((r) => [Number(r.product_id), r]));

  for (const L of lines) {
    const kind = kinds.get(L.productId);
    if (kind && up(kind.stock_type).replace(/-/g, ' ') === 'NON INVENTORY') continue;
    // Whole-catalog selling: first sale of a product this branch never stocked.
    // Best effort — without the row the movement is still logged, qty just isn't.
    if (kind && !kind.has_row) {
      try {
        await client.query('SAVEPOINT counter_inv_row');
        const cost = await productRepo.ensureBranchInventoryRow(client, companyId, branchId, L.productId, createdBy);
        await client.query('RELEASE SAVEPOINT counter_inv_row');
        if (cost != null) kind.average_cost = cost;
        kind.has_row = true;
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT counter_inv_row').catch(() => {});
        console.warn('[counter-pos] branch inventory row not created', L.productId, err.message);
      }
    }
    try {
      await client.query('SAVEPOINT counter_stock');
      await stockRepo.applyStockMovement(client, {
        companyId, branchId, productId: L.productId,
        transactionType, transactionId: salesId,
        qty: direction * L.qty,
        unitCost: num(kind?.average_cost), unitPrice: L.unitPrice,
        createdBy, transactionDate,
      });
      await client.query('RELEASE SAVEPOINT counter_stock');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT counter_stock').catch(() => {});
      if (!isSchemaMismatch(err)) throw err;
      console.warn('[counter-pos] stock log schema mismatch — skipped', L.productId);
    }
    await adjustStationRemaining(client, { companyId, stationId, productId: L.productId, delta: direction * L.qty });
  }
}

/** Move a station's selling limit (migration 139). Skipped when the table is not installed. */
async function adjustStationRemaining(client, { companyId, stationId, productId, delta }) {
  if (!(stationId > 0)) return;
  try {
    await client.query('SAVEPOINT station_alloc');
    await allocRepo.adjustRemaining(client, { companyId, stationId, productId, delta });
    await client.query('RELEASE SAVEPOINT station_alloc');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT station_alloc').catch(() => {});
    if (!isSchemaMismatch(err)) throw err;
  }
}

/** Station that made a bill, for giving its selling limit back on cancel / void. */
async function billStationId(client, companyId, salesId) {
  const { rows } = await client.query(
    `SELECT station_id FROM ops.sales_master WHERE company_id = $1 AND sales_id = $2 LIMIT 1`,
    [companyId, salesId],
  );
  return rows.length ? Number(rows[0].station_id) : null;
}

/**
 * Station selling limit for sale lines. Over the limit: 409 STATION_LIMIT with the
 * shortages, unless a supervisor approves (logged-in supervisor, or code + PIN in
 * body.limitOverride). Offline bills already happened, so they are not blocked, but
 * offlineBillNo is client-sent and cannot be trusted: an over-limit one is logged as
 * OFFLINE against the bill and opens a PENDING stock request, so a supervisor must
 * top the counter up or dismiss it (backoffice station-requests bell).
 */
async function checkStationLimit(client, authStaff, { companyId, branchId, stationId, salesId, items, override, offline }) {
  if (!(stationId > 0)) return;
  const want = new Map();
  for (const it of items ?? []) {
    const pid = Number(it.productId ?? it.product_id);
    const qty = num(it.qty);
    if (pid > 0 && qty > 0) want.set(pid, (want.get(pid) ?? 0) + qty);
  }
  let remaining;
  try {
    await client.query('SAVEPOINT station_alloc_read');
    remaining = await allocRepo.getRemainingMap(client, companyId, stationId, [...want.keys()]);
    await client.query('RELEASE SAVEPOINT station_alloc_read');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT station_alloc_read').catch(() => {});
    if (isSchemaMismatch(err)) return;
    throw err;
  }
  const shortages = [];
  for (const [productId, qty] of want) {
    if (remaining.has(productId) && qty > remaining.get(productId) + 1e-9) {
      shortages.push({ productId, requested: qty, remaining: Math.max(0, remaining.get(productId)) });
    }
  }
  if (!shortages.length) return;

  if (offline) {
    for (const s of shortages) {
      await allocRepo.insertLog(client, {
        companyId, stationId, productId: s.productId, action: 'OFFLINE',
        oldQty: s.remaining, newQty: s.remaining - s.requested, salesId, by: String(authStaff.staff_id),
      });
      await allocRepo.insertRequest(client, {
        companyId, branchId, stationId, productId: s.productId,
        qty: s.requested - s.remaining, by: String(authStaff.staff_id),
      });
    }
    return;
  }

  if (!override) {
    const { rows } = await client.query(
      `SELECT product_id, product_name FROM core.product_master
        WHERE company_id = $1 AND product_id = ANY($2::bigint[])`,
      [companyId, shortages.map((s) => s.productId)],
    );
    const names = new Map(rows.map((r) => [Number(r.product_id), r.product_name]));
    for (const s of shortages) s.productName = names.get(s.productId) ?? `#${s.productId}`;
    const e = new Error(`Counter limit reached: ${shortages.map((s) => `${s.productName} (left ${s.remaining})`).join(', ')}`);
    e.status = 409;
    e.code = 'STATION_LIMIT';
    e.shortages = shortages;
    throw e;
  }
  // ponytail: same supervisor permission as bill cancel; add a dedicated one if roles need to differ
  const approver = await resolveVoidApprover(authStaff, override);
  for (const s of shortages) {
    await allocRepo.insertLog(client, {
      companyId, stationId, productId: s.productId, action: 'OVERRIDE',
      oldQty: s.remaining, newQty: s.remaining - s.requested, by: String(approver.staffId),
    });
  }
}

/** POST /stock-requests { productId, qty } — cashier asks backoffice for more of a product. */
export async function requestStationStock(authStaff, body) {
  const productId = Number(body?.productId);
  const qty = Math.max(0, num(body?.qty));
  if (!(productId > 0)) {
    const e = new Error('productId is required'); e.status = 400; throw e;
  }
  const id = await allocRepo.insertRequest(pool, {
    companyId: Number(authStaff.company_id),
    branchId: Number(authStaff.branch_id),
    stationId: Number(authStaff.station_id ?? authStaff.branch_id),
    productId, qty, by: String(authStaff.staff_id),
  });
  return { id, message: 'Request sent to back office' };
}

/**
 * Put back whatever a pending delivery bill took out (read from its own stock log),
 * before the bill is cancelled or replaced. Idempotent: nets SALES against SALES_CANCEL,
 * so a hold bill (never moved stock) or a second call is a no-op.
 */
async function releasePendingStock(client, { companyId, salesId, createdBy }) {
  const { rowCount: pending } = await client.query(
    `SELECT 1 FROM ops.sales_master
      WHERE company_id = $1 AND sales_id = $2 AND UPPER(COALESCE(hold_status, '')) = 'DELIVERY'`,
    [companyId, salesId],
  );
  if (!pending) return; // posted / already cancelled: its stock stays as is
  let rows;
  try {
    ({ rows } = await client.query(
      `SELECT branch_id, product_id, SUM(qty) AS net_qty, MAX(unit_cost) AS unit_cost
         FROM ops.product_log_entry
        WHERE company_id = $1 AND transaction_id = $2
          AND transaction_type IN ('SALES', 'SALES_CANCEL')
        GROUP BY branch_id, product_id
       HAVING SUM(qty) <> 0`,
      [companyId, salesId],
    ));
  } catch (err) {
    if (isSchemaMismatch(err)) return;
    throw err;
  }
  const stationId = rows.length ? await billStationId(client, companyId, salesId) : null;
  for (const r of rows) {
    await stockRepo.applyStockMovement(client, {
      companyId, branchId: Number(r.branch_id), productId: Number(r.product_id),
      transactionType: 'SALES_CANCEL', transactionId: salesId,
      qty: -Number(r.net_qty),
      unitCost: num(r.unit_cost), unitPrice: 0,
      createdBy,
    });
    await adjustStationRemaining(client, { companyId, stationId, productId: Number(r.product_id), delta: -Number(r.net_qty) });
  }
}

/**
 * Returns must satisfy DB constraints (ck_sales_master_amount) which reject
 * negative header amounts. So we store returns as POSITIVE amounts/qty and mark
 * transaction_type='RETURN'. (Counter summary treats RETURN as refund.)
 */
function normalizeReturnPayload(body) {
  const cartItems = (body.cartItems ?? []).map((it) => {
    const qty = Math.abs(num(it.qty, 0));
    const unitPrice = Math.abs(num(it.unitPrice, 0));
    const vatPer = Math.abs(num(it.vatPer, 0));
    const lineSub = qty * unitPrice;
    const vatAmt = Math.abs(num(it.vatAmt, lineSub * (vatPer / 100)));
    const lineTotal = Math.abs(num(it.lineTotal, lineSub + vatAmt));
    return {
      ...it,
      qty,
      vatAmt,
      lineTotal,
      discount: num(it.discount, 0),
    }
  })

  const abs = (v) => Math.abs(num(v, 0));
  return {
    ...body,
    cartItems,
    subTotal: abs(body.subTotal),
    discountAmt: abs(body.discountAmt),
    taxableAmt: abs(body.taxableAmt),
    taxAmt: abs(body.taxAmt),
    roundOff: abs(body.roundOff),
    netAmount: abs(body.netAmount),
    paidAmount: abs(body.paidAmount ?? body.netAmount),
  }
}

/**
 * Resolve the CR-side "Sales" ledger for a credit-sale voucher. Lookup order:
 *  1. BOSalesCRLedgerCredit parameter (matches legacy ERP convention)
 *  2. DEFAULT_SALES_LEDGER parameter
 *  3. First INCOME-type account with "Sales" in the head
 *  4. DEFAULT_CASH_LEDGER parameter (last-resort offset)
 */
async function resolveSalesCrLedger(client, companyId, branchId) {
  let id = await accountsParamRepo.getParameterAccountId(client, companyId, branchId, 'BOSalesCRLedgerCredit');
  if (id) return id;
  id = await accountsParamRepo.getParameterAccountId(client, companyId, branchId, 'DEFAULT_SALES_LEDGER');
  if (id) return id;
  const { rows } = await client.query(
    `SELECT account_id
       FROM accounts.account_head_master
      WHERE company_id = $1
        AND (UPPER(COALESCE(account_type, '')) = 'INCOME' OR account_head ILIKE '%sales%')
        AND (record_status IS NULL OR TRIM(UPPER(record_status)) = 'ACTIVE')
      ORDER BY account_id ASC
      LIMIT 1`,
    [companyId],
  );
  if (rows[0]) return Number(rows[0].account_id);
  return accountsParamRepo.getParameterAccountId(
    client, companyId, branchId, accountsParamRepo.PARAM_DEFAULT_CASH_LEDGER,
  );
}

/**
 * Post a Sales Voucher for a credit bill (Tally-style two-line journal):
 *   DR Customer ledger  netAmount       (raises outstanding)
 *   CR Sales ledger     netAmount       (income ΓåÆ voucher balanced)
 *
 * Uses the common voucher / account-head / accounts-parameter repositories
 * so it stays in sync with the ERP back-office. The customer's ledger is
 * auto-provisioned on first credit sale (see ensureCustomerLedger).
 *
 * Returns the new voucher_master_id (or null when the chart of accounts is
 * unusable ΓÇö e.g. no Sales ledger exists at all).
 */
async function postCreditSaleVoucher(client, args) {
  const { companyId, branchId, salesId, customerId, netAmount, staffId, voucherDate } = args;

  const custAccountId = await ensureCustomerLedgerForId(client, companyId, branchId, customerId);
  if (!custAccountId) {
    console.warn(`[counter-pos] Cannot resolve customer ${customerId} ledger ΓÇö credit voucher skipped`);
    return null;
  }

  const salesLedgerId = await resolveSalesCrLedger(client, companyId, branchId);
  if (!salesLedgerId) {
    console.warn('[counter-pos] No Sales / Cash CR ledger configured ΓÇö credit voucher skipped');
    return null;
  }

  const voucherTypeId =
    (await voucherRepo.getVoucherTypeId(client, companyId, 'SalesEntryVoucherName', branchId)) ?? 1;
  const voucherPrefix =
    (await voucherRepo.getVoucherPrefix(client, companyId, voucherTypeId)) || 'SVT';

  const voucherMasterId = await voucherRepo.nextVoucherMasterId(client, companyId, branchId);
  const auditBy         = String(staffId ?? 'COUNTER-POS').slice(0, 50);
  // Counter-POS: sales_id === bill_no ΓÇö voucher numbers match the sales bill (Tally-style).
  const billNo          = Number(salesId);
  const billRef         = String(billNo);

  await voucherRepo.insertVoucherMaster(client, {
    companyId, branchId,
    voucherMasterId, voucherTypeId,
    autoVoucherNo: billNo,
    manualVoucherNo: billRef,
    voucherPrefix,
    voucherDate: voucherDate ?? new Date(),
    referenceNo: billRef,
    voucherAmount: netAmount,
    remarks: `Credit Sale ${billRef}`,
    postStatus: 'POSTED',
    creationMode: 'COUNTER-POS',
    voucherPostedId: salesId,
    counterCloseNo: 'PENDING',
    recordStatus: 'ACTIVE',
    createdBy: auditBy,
  });

  let detailSeq = await voucherRepo.nextVoucherDetailId(client, companyId, branchId);

  // DR customer ΓÇö net debit grows their outstanding (Tally semantics).
  await voucherRepo.insertVoucherDetail(client, {
    companyId, branchId,
    voucherDetailId: detailSeq++,
    voucherMasterId,
    accountId: custAccountId,
    debitAmount: netAmount,
    creditAmount: 0,
    outstandingBalance: netAmount,
    narration: `Credit Sale ${billRef}`,
    postStatus: 'POSTED',
    recordStatus: 'ACTIVE',
    createdBy: auditBy,
  });

  // CR sales ledger ΓÇö keeps the journal balanced.
  await voucherRepo.insertVoucherDetail(client, {
    companyId, branchId,
    voucherDetailId: detailSeq++,
    voucherMasterId,
    accountId: salesLedgerId,
    debitAmount: 0,
    creditAmount: netAmount,
    outstandingBalance: 0,
    narration: `Credit Sale ${billRef}`,
    postStatus: 'POSTED',
    recordStatus: 'ACTIVE',
    createdBy: auditBy,
  });

  return voucherMasterId;
}

/**
 * Save current cart as a held bill.
 * body = { cartItems, paymentMode, subTotal, discountAmt, taxableAmt, taxAmt,
 *          roundOff, netAmount, customerId, counterNo }
 */
export async function holdBill(authStaff, body) {
  const companyId = Number(authStaff.company_id);
  const branchId  = Number(authStaff.branch_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  const staffId   = Number(authStaff.staff_id);
  const counterNo = Number(body.counterNo ?? 1);
  const { cartItems, recalledHoldSalesId } = body;

  if (!cartItems?.length) {
    const e = new Error('Cart is empty'); e.status = 400; throw e;
  }

  const isReturn = detectSalesReturn(body, cartItems);
  const payload = isReturn ? normalizeReturnPayload(body) : body;
  const lines = payload.cartItems;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [companyId]);

    const salesId     = await repo.getNextSalesId(client, companyId);
    const holdNo      = await repo.getNextHoldNo(client, companyId);
    const childIdBase = await repo.getNextSalesChildIdBase(client, companyId, lines.length);
    const now         = new Date();
    const taxRate     = lines[0]?.vatPer ?? 0;

    // If re-holding a recalled bill, delete the old hold first
    if (recalledHoldSalesId) {
      await repo.deleteHoldBill(client, companyId, Number(recalledHoldSalesId));
    }

    await repo.insertHoldMaster(client, {
      companyId, salesId, branchId, stationId, counterNo,
      billDate: now,
      customerId: payload.customerId ?? null,
      paymentMode: normalizeBillPaymentMode(payload.paymentMode ?? PM.CASH),
      subTotal: payload.subTotal ?? 0,
      discountAmt: payload.discountAmt ?? 0,
      taxableAmt: payload.taxableAmt ?? 0,
      taxAmt: payload.taxAmt ?? 0,
      taxRate,
      roundOff: payload.roundOff ?? 0,
      netAmount: payload.netAmount ?? 0,
      staffId, holdNo,
      prefix: isReturn ? 'R-' : 'B-',
      transactionType: isReturn ? 'RETURN' : 'SALE',
      remarks: body.remarks?.trim() || null,
    });

    await repo.insertSalesChildren(
      client, companyId, salesId, branchId, lines, childIdBase, staffId, stationId,
    );

    await client.query('COMMIT');
    return { salesId, holdNo, isReturn, message: `Bill held as H-${holdNo}` };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function buildDeliveryRemarks(body, baseRemark) {
  const parts = [];
  const base = String(baseRemark ?? body.remarks ?? '').trim();
  if (base) parts.push(base);
  if (body.deliveryAddress) parts.push(`Addr: ${String(body.deliveryAddress).trim()}`);
  if (body.deliveryPhone) parts.push(`Tel: ${String(body.deliveryPhone).trim()}`);
  return parts.length ? parts.join(' | ') : null;
}

/**
 * Save current cart as a delivery bill (pending until settlement).
 */
export async function saveDeliveryBill(authStaff, body) {
  const companyId = Number(authStaff.company_id);
  const branchId  = Number(authStaff.branch_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  const staffId   = Number(authStaff.staff_id);
  const counterNo = Number(body.counterNo ?? 1);
  const { cartItems, recalledDeliverySalesId } = body;

  if (!cartItems?.length) {
    const e = new Error('Cart is empty'); e.status = 400; throw e;
  }
  if (!body.customerId) {
    const e = new Error('Customer is required for delivery'); e.status = 400; throw e;
  }
  if (!body.deliveryTime) {
    const e = new Error('Delivery time is required'); e.status = 400; throw e;
  }

  const isReturn = detectSalesReturn(body, cartItems);
  if (isReturn) {
    const e = new Error('Returns cannot be saved as delivery'); e.status = 400; throw e;
  }
  const payload = body;
  const lines = payload.cartItems;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [companyId]);

    const salesId     = await repo.getNextSalesId(client, companyId);
    const holdNo      = await repo.getNextHoldNo(client, companyId);
    const childIdBase = await repo.getNextSalesChildIdBase(client, companyId, lines.length);
    const now         = new Date();
    const taxRate     = lines[0]?.vatPer ?? 0;

    if (recalledDeliverySalesId) {
      await releasePendingStock(client, { companyId, salesId: Number(recalledDeliverySalesId), createdBy: String(staffId) });
      await repo.deleteHoldBill(client, companyId, Number(recalledDeliverySalesId));
    }

    await repo.insertDeliveryMaster(client, {
      companyId, salesId, branchId, stationId, counterNo,
      billDate: now,
      customerId: payload.customerId,
      paymentMode: 'PENDING',
      subTotal: payload.subTotal ?? 0,
      discountAmt: payload.discountAmt ?? 0,
      taxableAmt: payload.taxableAmt ?? 0,
      taxAmt: payload.taxAmt ?? 0,
      taxRate,
      roundOff: payload.roundOff ?? 0,
      netAmount: payload.netAmount ?? 0,
      staffId, holdNo,
      prefix: 'B-',
      transactionType: 'SALE',
      deliveryTime: body.deliveryTime,
      remarks: buildDeliveryRemarks(body, body.remarks),
    });

    await repo.insertSalesChildren(
      client, companyId, salesId, branchId, lines, childIdBase, staffId, stationId,
    );
    await checkStationLimit(client, authStaff, { companyId, stationId, items: lines, override: body.limitOverride });
    // Goods leave with the driver: stock out now; cancel / re-save puts it back.
    await moveCartStock(client, {
      companyId, branchId, stationId, salesId, items: lines, transactionType: 'SALES', createdBy: String(staffId),
    });

    await client.query('COMMIT');
    return { salesId, holdNo, message: `Delivery saved as D-${holdNo}` };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getDeliveryBills(authStaff) {
  const companyId = Number(authStaff.company_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  return repo.getDeliveryBills(pool, companyId, stationId);
}

export async function recallDeliveryBill(authStaff, salesId) {
  const companyId = Number(authStaff.company_id);
  const items = await repo.getDeliveryBillItems(pool, companyId, Number(salesId));
  if (!items.length) {
    const e = new Error('Delivery bill not found'); e.status = 404; throw e;
  }
  return items;
}

export async function cancelDelivery(authStaff, salesId) {
  const companyId = Number(authStaff.company_id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await releasePendingStock(client, { companyId, salesId: Number(salesId), createdBy: String(authStaff.staff_id) });
    const count = await repo.cancelDeliveryBill(client, companyId, Number(salesId));
    if (!count) {
      const e = new Error('Delivery bill not found or already cancelled'); e.status = 404; throw e;
    }
    await client.query('COMMIT');
    return { message: 'Delivery bill cancelled' };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Settle one pending delivery ΓåÆ posted invoice */
async function settleOneDelivery(client, authStaff, salesId, body, counterNo) {
  const companyId = Number(authStaff.company_id);
  const branchId  = Number(authStaff.branch_id);
  const staffId   = Number(authStaff.staff_id);
  const sid = Number(salesId);

  const items = await repo.getDeliveryBillItems(client, companyId, sid);
  if (!items.length) {
    const e = new Error(`Delivery D-${sid} not found`); e.status = 404; throw e;
  }

  const { rows } = await client.query(
    `SELECT amount, customer_id
     FROM ops.sales_master
     WHERE company_id = $1 AND sales_id = $2 AND hold_status = 'DELIVERY'`,
    [companyId, sid],
  );
  if (!rows.length) {
    const e = new Error(`Delivery D-${sid} not found`); e.status = 404; throw e;
  }

  const net = Number(rows[0].amount ?? 0);
  const customerId = rows[0].customer_id;
  let paymentMode = normalizeBillPaymentMode(body.paymentMode ?? PM.CREDITCARD);

  const paid = Number(body.paidAmount ?? net);
  const balance = Number(body.balanceAmount ?? paid - net);

  if (paymentMode === 'CASH' && paid < net - 0.02) {
    const e = new Error(`Delivery D-${body.holdNo ?? sid}: paid must be at least ${net.toFixed(await getCompanyDecimals(client, companyId))}`);
    e.status = 400;
    throw e;
  }
  if (paymentMode === 'CREDIT' && !customerId) {
    const e = new Error(`Delivery D-${body.holdNo ?? sid}: customer required for credit`);
    e.status = 400;
    throw e;
  }

  const splits = buildPaymentSplits(body, paymentMode, net);
  if (isMultiPaymentBillMode(paymentMode) && !splits.length) {
    const e = new Error(`Delivery D-${body.holdNo ?? sid}: add split payment rows`);
    e.status = 400;
    throw e;
  }
  if (isMultiPaymentBillMode(paymentMode)) {
    const billTotal = splits.reduce((a, s) => a + num(s.amount, 0), 0);
    if (Math.abs(billTotal - net) > 0.02) {
      const e = new Error(`Delivery D-${body.holdNo ?? sid}: split total must match ${net.toFixed(await getCompanyDecimals(client, companyId))}`);
      e.status = 400;
      throw e;
    }
  }

  const cashSplit = splits.filter(s => s.payMode === 'CASH').reduce((a, s) => a + num(s.amount, 0), 0);
  const cardSplit = splits.filter(s => s.payMode === PM.CREDITCARD).reduce((a, s) => a + num(s.amount, 0), 0);
  const onlineSplit = splits.filter(s => s.payMode === 'ONLINE').reduce((a, s) => a + num(s.amount, 0), 0);
  const creditSplit = splits.filter(s => s.payMode === 'CREDIT').reduce((a, s) => a + num(s.amount, 0), 0);

  const settlePaid = isMultiPaymentBillMode(paymentMode) ? net : paid;
  const settleBalance = isMultiPaymentBillMode(paymentMode) ? 0 : balance;

  const updated = await repo.settleDeliveryMaster(client, {
    companyId,
    salesId: sid,
    paymentMode,
    paidAmount: settlePaid,
    balanceAmount: settleBalance,
    netAmount: net,
    cashAmount: isMultiPaymentBillMode(paymentMode) ? cashSplit : undefined,
    cardAmount: isMultiPaymentBillMode(paymentMode) ? (cardSplit + onlineSplit) : undefined,
    creditAmount: isMultiPaymentBillMode(paymentMode) ? creditSplit : undefined,
  });
  if (!updated) {
    const e = new Error(`Delivery D-${body.holdNo ?? sid} not found`); e.status = 404; throw e;
  }

  if (splits.length > 0) {
    await repo.insertPaymentSplits(client, {
      companyId, salesId: sid, branchId, counterNo, staffId, billDate: new Date(),
      splits,
    });
  }

  const creditOs = paymentMode === PM.CREDIT
    ? net
    : (isMultiPaymentBillMode(paymentMode) ? creditSplit : 0);
  if (creditOs > 0.005 && customerId) {
    try {
      await client.query('SAVEPOINT delivery_credit_voucher');
      await postCreditSaleVoucher(client, {
        companyId, branchId, salesId: sid,
        customerId: Number(customerId),
        netAmount: creditOs,
        staffId,
      });
      await client.query('RELEASE SAVEPOINT delivery_credit_voucher');
    } catch (vErr) {
      await client.query('ROLLBACK TO SAVEPOINT delivery_credit_voucher').catch(() => {});
      if (vErr.code !== '42P01' && vErr.code !== '42703') throw vErr;
    }
  }

  return {
    salesId: sid,
    holdNo: body.holdNo ?? null,
    billNoDisplay: `B-${sid}`,
    netAmount: net,
    paidAmount: settlePaid,
    balanceAmount: settleBalance,
  };
}

/** Collect payment and post a pending delivery bill */
export async function settleDeliveryBill(authStaff, salesId, body) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await settleOneDelivery(
      client, authStaff, salesId, body, Number(body.counterNo ?? 1),
    );
    await client.query('COMMIT');
    return { ...result, message: `Invoice ${result.billNoDisplay} posted` };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Bulk settle ΓÇö each selected delivery becomes a posted invoice */
export async function settleDeliveryBulk(authStaff, body) {
  const items = body.items ?? [];
  if (!items.length) {
    const e = new Error('Select at least one delivery'); e.status = 400; throw e;
  }

  const counterNo = Number(body.counterNo ?? 1);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [Number(authStaff.company_id)]);

    const results = [];
    for (const item of items) {
      const r = await settleOneDelivery(client, authStaff, item.salesId, item, counterNo);
      results.push(r);
    }

    await client.query('COMMIT');
    return {
      results,
      count: results.length,
      message: `${results.length} delivery invoice(s) posted`,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** List all active held bills for this station */
export async function getHeldBills(authStaff) {
  const companyId = Number(authStaff.company_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  return repo.getHeldBills(pool, companyId, stationId);
}

/** Get master + items for one held bill */
export async function recallBill(authStaff, salesId) {
  const companyId = Number(authStaff.company_id);
  const items = await repo.getHeldBillItems(pool, companyId, Number(salesId));
  if (!items.length) {
    const e = new Error('Hold bill not found'); e.status = 404; throw e;
  }
  return items;
}

/** Cancel a held bill */
export async function cancelHold(authStaff, salesId) {
  const companyId = Number(authStaff.company_id);
  const count = await repo.cancelHoldBill(pool, companyId, Number(salesId));
  if (!count) {
    const e = new Error('Hold bill not found or already cancelled'); e.status = 404; throw e;
  }
  return { message: 'Hold bill cancelled' };
}

function formatBillNoDisplay(prefix, salesId) {
  const p = prefix ?? 'B-';
  return `${p}${salesId}`;
}

function resolveCounterCloseNo(row) {
  if (row.counter_close_no != null) return String(row.counter_close_no);
  const st = String(row.counter_close_status ?? '').trim();
  if (!st || st === 'PENDING') return 'PENDING';
  return st;
}

/** Sales viewer — posted bills for counter with date/customer filters */
export async function listSalesViewer(authStaff, query) {
  const companyId = Number(authStaff.company_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  const counterNo = Number(query.counterNo ?? 1);
  const today     = new Date().toISOString().slice(0, 10);
  const dateFrom  = query.dateFrom || today;
  const dateTo    = query.dateTo   || today;
  const customerId = query.customerId != null && query.customerId !== ''
    ? Number(query.customerId)
    : null;

  const rows = await repo.listPostedSales(pool, {
    companyId,
    stationId,
    counterNo,
    dateFrom,
    dateTo,
    customerId,
    limit: query.limit,
  });

  return rows.map(r => ({
    salesId:         Number(r.sales_id),
    billNo:          Number(r.bill_no),
    billNoDisplay:   formatBillNoDisplay(r.prefix, r.sales_id),
    billDate:        r.bill_date,
    billTime:        r.bill_time ?? r.bill_date,
    transactionType: up(r.transaction_type) === 'RETURN' ? 'RETURN' : 'SALE',
    isVoid:          up(r.post_status) === 'CANCELLED',
    ...billPaySplit(r),
    paymentMode:     normalizeBillPaymentMode(r.payment_mode ?? PM.CASH),
    customerId:      r.customer_id != null ? Number(r.customer_id) : null,
    customerCode:    r.customer_code ?? null,
    customerName:    r.customer_name ?? 'Walk-in',
    amount:          Number(r.amount),
    remarks:         r.remarks?.trim() || null,
    counterCloseNo:  resolveCounterCloseNo(r),
  }));
}

/** Cash / card / credit share of a bill (cash_amount may hold tendered cash on old rows). */
function billPaySplit(r) {
  const amt = num(r.amount);
  const mode = normalizeBillPaymentMode(r.payment_mode ?? PM.CASH);
  if (mode === PM.CASH) return { cashAmount: amt, cardAmount: 0, creditAmount: 0 };
  if (mode === PM.CREDITCARD) return { cashAmount: 0, cardAmount: amt, creditAmount: 0 };
  if (mode === PM.CREDIT) return { cashAmount: 0, cardAmount: 0, creditAmount: amt };
  return {
    cashAmount: num(r.cash_amount),
    cardAmount: num(r.credit_card_amount),
    creditAmount: num(r.credit_amount),
  };
}

/** Sales viewer — single bill with line items. anyCounter: look across every counter of the company (reprint). */
export async function getSalesViewerBill(authStaff, salesId, { anyCounter = false } = {}) {
  const companyId = Number(authStaff.company_id);
  const stationId = anyCounter ? null : Number(authStaff.station_id ?? authStaff.branch_id);
  const detail = await repo.getPostedBillDetail(pool, companyId, stationId, Number(salesId));
  if (!detail) {
    const e = new Error('Bill not found');
    e.status = 404;
    throw e;
  }

  const m = detail.master;
  const paymentMode = normalizeBillPaymentMode(m.payment_mode ?? PM.CASH);
  const customerId = m.customer_id != null ? Number(m.customer_id) : null;

  let customerOsBalance = 0;
  if (customerId && paymentMode === PM.CREDIT) {
    customerOsBalance = await customerRepo.getCustomerOsBalance(pool, companyId, customerId);
  }

  // Bill's own branch — a reprint from another counter keeps that counter's TRN.
  const branchId = Number(m.branch_id ?? authStaff.branch_id);
  const taxRegistrationNo = await appParameterRepo.resolveTaxRegistrationNo(pool, companyId, branchId);

  return {
    salesId:        Number(m.sales_id),
    billNo:         Number(m.bill_no),
    billNoDisplay:  formatBillNoDisplay(m.prefix, m.sales_id),
    billDate:       m.bill_date,
    billTime:       m.bill_time ?? m.bill_date,
    paymentMode,
    counterNo:      Number(m.counter_no),
    stationId:      m.station_id != null ? Number(m.station_id) : null,
    stationName:    m.station_name ?? null,
    company: {
      companyName:    m.company_name ?? null,
      companyAddress: m.company_address ?? null,
      companyPhone:   m.company_phone ?? null,
      branchName:     m.branch_name ?? null,
      taxRegistrationNo: taxRegistrationNo ?? null,
    },
    customer: {
      customerId,
      customerCode: m.customer_code ?? null,
      customerName: m.customer_name ?? 'Walk-in',
      address:      m.customer_address ?? null,
      taxRegNo:     m.customer_tax_reg_no ?? null,
      mobileNo:     m.customer_mobile ?? null,
      telephone:    m.customer_telephone ?? null,
    },
    customerOsBalance,
    staffName:      m.staff_name ?? null,
    subTotal:       Number(m.subtotal_amount),
    discountAmt:    Number(m.discount_amount),
    taxableAmt:     Number(m.taxable_amount),
    taxAmt:         Number(m.tax_1_amount),
    taxRate:        Number(m.tax_1_rate),
    roundOff:       Number(m.round_off_adjustment),
    amount:         Number(m.amount),
    paidAmount:     Number(m.paid_amount),
    balanceAmount:  Number(m.balance_paid),
    cashAmount:     Number(m.cash_amount),
    creditAmount:   Number(m.credit_amount),
    cardAmount:     Number(m.credit_card_amount),
    outstandingBalance: Number(m.outstanding_balance),
    remarks:        m.remarks ?? null,
    transactionType: m.transaction_type ?? 'SALE',
    counterCloseNo: resolveCounterCloseNo(m),
    isVoid:         up(m.post_status) === 'CANCELLED',
    voidBy:         m.void_by ?? null,
    voidAt:         m.void_at ?? null,
    voidReason:     m.void_reason ?? null,
    cardRefNo:      (detail.splits.find(s => normalizeSplitPayMode(s.pay_mode) === PM.CREDITCARD && s.ref_no)?.ref_no) ?? null,
    items: detail.items.map(it => ({
      salesChildId:  Number(it.sales_child_id),
      productId:     it.product_id != null ? Number(it.product_id) : null,
      productCode:   it.product_code ?? '',
      groupId:       it.group_id != null ? Number(it.group_id) : null,
      description:   it.short_description ?? '',
      descriptionArabic: it.description_arabic ?? null,
      qty:           Number(it.qty),
      unitPrice:     Number(it.unit_price),
      discount:      Number(it.discount_amount),
      subTotal:      Number(it.subtotal_amount),
      vatAmt:        Number(it.tax_1_amount),
      vatPer:        Number(it.tax_1_rate),
      lineTotal:     Number(it.line_total),
    })),
    paymentSplits: detail.splits.map(s => ({
      payerNo:  Number(s.payer_no),
      payMode:  s.pay_mode,
      amount:   Number(s.bill_amount),
      tip:      Number(s.tip_amount ?? 0),
      refNo:    s.ref_no ?? '',
    })),
  };
}

/**
 * Return keypad LoadSalesData — posted SALE bill by printed number ("B-123" or "123").
 * Printed bill no is prefix + sales_id, so the digits are the sales_id.
 */
export async function getBillForReturn(authStaff, billNoRaw) {
  const salesId = Number(String(billNoRaw ?? '').replace(/^[A-Za-z]+-?/, '').trim());
  if (!Number.isInteger(salesId) || salesId < 1) {
    const e = new Error('Invalid bill number'); e.status = 400; throw e;
  }
  const bill = await getSalesViewerBill(authStaff, salesId);
  if (up(bill.transactionType) === 'RETURN') {
    const e = new Error(`Bill ${bill.billNoDisplay} is a return bill`); e.status = 400; throw e;
  }
  if (bill.isVoid) {
    const e = new Error(`Bill ${bill.billNoDisplay} was cancelled`); e.status = 400; throw e;
  }
  const left = qtyMap(await repo.getReturnedQtyForSale(pool, Number(authStaff.company_id), bill.salesId));
  // Spread what was already returned over the bill's lines (same product twice = first line first).
  const items = bill.items.map((it) => {
    const key = lineKey(it.productId, it.groupId);
    const sold = Math.abs(it.qty);
    const returnedQty = Math.min(sold, left.get(key) ?? 0);
    left.set(key, (left.get(key) ?? 0) - returnedQty);
    return { ...it, returnedQty: q3(returnedQty), returnableQty: q3(sold - returnedQty) };
  });
  if (!items.some(it => it.returnableQty > 0)) {
    const e = new Error(`Bill ${bill.billNoDisplay} is already fully returned`); e.status = 409; throw e;
  }
  return { ...bill, items };
}

/* ── Returns against a bill: no double refund, never more than sold ───── */

const lineKey = (productId, groupId) => (Number(productId) > 0 ? `p${Number(productId)}` : `g${Number(groupId) || 0}`);
const qtyMap = (rows) => new Map(rows.map(r => [lineKey(r.product_id, r.group_id), Number(r.qty) || 0]));
const q3 = (n) => Math.round(n * 1000) / 1000;

/**
 * Return lines loaded from a bill carry returnOfSalesId. If any line has it, every return line
 * in the cart counts against that bill: each product is capped at sold − already returned.
 * Returns the bill's sales_id to link, or null for a plain return (no bill loaded).
 */
export async function checkReturnAgainstBill(client, { companyId, lines, offline }) {
  const ids = [...new Set(lines.map(it => Number(it.returnOfSalesId)).filter(n => n > 0))];
  if (!ids.length) return null;
  const fail = (status, msg) => { const e = new Error(msg); e.status = status; throw e; };
  if (ids.length > 1) fail(400, 'One return can only take items from one bill. Save each bill\'s return separately.');
  const saleId = ids[0];
  const { rows } = await client.query(
    `SELECT prefix, transaction_type, post_status FROM ops.sales_master WHERE company_id = $1 AND sales_id = $2`,
    [companyId, saleId],
  );
  const bill = rows[0];
  if (!bill) fail(404, 'Returned bill not found');
  const label = formatBillNoDisplay(bill.prefix, saleId);
  if (up(bill.transaction_type) === 'RETURN') fail(400, `Bill ${label} is a return bill`);
  if (up(bill.post_status) === 'CANCELLED') fail(400, `Bill ${label} was cancelled`);
  // shortcut: a return made offline already paid the refund out — keep the link, never reject the sync.
  if (offline?.offlineBillNo) return saleId;

  const sold = qtyMap(await repo.getSaleLineQty(client, companyId, saleId));
  const returned = qtyMap(await repo.getReturnedQtyForSale(client, companyId, saleId));
  const wanted = new Map();
  const names = new Map();
  for (const it of lines) {
    const k = lineKey(it.productId, it.groupId);
    wanted.set(k, (wanted.get(k) ?? 0) + Math.abs(num(it.qty, 0)));
    names.set(k, it.description || it.productCode || 'Item');
  }
  for (const [k, qty] of wanted) {
    const left = q3((sold.get(k) ?? 0) - (returned.get(k) ?? 0));
    if (qty > left + 0.0005) {
      fail(409, !sold.has(k) ? `${names.get(k)} is not on bill ${label}`
        : left > 0 ? `${names.get(k)}: only ${left} left to return on bill ${label}`
          : `${names.get(k)} is already fully returned on bill ${label}`);
    }
  }
  return saleId;
}

/** Staff-wise sales report for the current pending counter session */
export async function getStaffWiseReport(authStaff, query) {
  const companyId = Number(authStaff.company_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  const counterNo = Number(query.counterNo ?? 1);
  const today = new Date().toISOString().slice(0, 10);
  const dateFrom = query.dateFrom || today;
  const dateTo = query.dateTo || today;
  const rows = await repo.getStaffWiseSales(pool, { companyId, stationId, counterNo, dateFrom, dateTo });
  return rows.map(r => ({
    staffId:      r.staff_id,
    staffName:    r.staff_name ?? `Staff #${r.staff_id}`,
    billCount:    Number(r.bill_count),
    returnCount:  Number(r.return_count ?? 0),
    grossAmount:  Number(r.gross_amount),
    totalDiscount:Number(r.total_discount),
    totalRoundOff:Number(r.total_round_off),
    salesAmount:  Number(r.sales_amount ?? 0),
    returnAmount: Number(r.return_amount ?? 0),
    netAmount:    Number(r.net_amount),
    totalCash:    Number(r.total_cash),
    totalCard:    Number(r.total_card),
    totalCredit:  Number(r.total_credit),
  }));
}

export async function getNextBillNo(authStaff) {
  const companyId = Number(authStaff.company_id);
  const { rows } = await pool.query(
    `SELECT COALESCE(MAX(bill_no), 0) + 1 AS next_bill
     FROM ops.sales_master
     WHERE company_id = $1`,
    [companyId],
  );
  return Number(rows[0].next_bill);
}

/* ── Offline bills: client_uuid idempotency (migration 138) ───────────── */

let offlineColsReady = false;
let offlineColsCheckedAt = 0;
/** True once ops.sales_master has client_uuid/offline_bill_no; re-checked every 5 min until it does. */
async function hasOfflineSyncColumns() {
  if (offlineColsReady) return true;
  if (Date.now() - offlineColsCheckedAt < 300000) return false;
  offlineColsCheckedAt = Date.now();
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM information_schema.columns
     WHERE table_schema = 'ops' AND table_name = 'sales_master'
       AND column_name IN ('client_uuid', 'offline_bill_no')`,
  );
  offlineColsReady = rows[0].n === 2;
  return offlineColsReady;
}

/** clientUuid / offlineBillNo / offlineCreatedAt from the terminal; null when absent or malformed. */
function readOfflineMeta(body) {
  const clientUuid = String(body.clientUuid ?? '').trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(clientUuid)) return null;
  const offlineBillNo = String(body.offlineBillNo ?? '').trim().slice(0, 40) || null;
  // Bill date = time the bill was made on the offline till (bounded: last 30 days, never future).
  let billDate = null;
  const t = offlineBillNo && body.offlineCreatedAt ? new Date(body.offlineCreatedAt).getTime() : NaN;
  if (Number.isFinite(t) && t >= Date.now() - 30 * 86400000) billDate = new Date(Math.min(t, Date.now()));
  return { clientUuid, offlineBillNo, billDate };
}

/**
 * Bill date picked on the till (top bar Date); null = today. Last 365 days, never future.
 * A till clock slightly ahead of the server is pulled back to now.
 */
export function readBillDate(raw, now = Date.now()) {
  if (raw == null || raw === '') return null;
  const t = new Date(raw).getTime();
  if (!Number.isFinite(t) || t > now + 86400000 || t < now - 366 * 86400000) {
    const e = new Error('Bill date must be within the last 365 days and not in the future'); e.status = 400; throw e;
  }
  return new Date(Math.min(t, now));
}

/**
 * Save a POS bill inside a single DB transaction.
 * body = {
 *   cartItems: [{ productId, productCode, description, qty, unitPrice, vatPer, vatAmt, lineTotal, discount }],
 *   paymentMode: 'CASH'|'CREDITCARD'|'CREDIT'|'MULTIPAYMENT',
 *   subTotal, discountAmt, taxableAmt, taxAmt, roundOff, netAmount,
 *   paidAmount, balanceAmount,
 *   customerId: null | number,
 * }
 */
export async function saveBill(authStaff, body) {
  const companyId = Number(authStaff.company_id);
  const branchId  = Number(authStaff.branch_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  let   staffId   = Number(authStaff.staff_id);
  const counterNo = Number(body.counterNo ?? 1);

  const pickedDate = readBillDate(body.billDate);
  const offline = readOfflineMeta(body);
  const trackOffline = offline != null && await hasOfflineSyncColumns();
  // Offline bill synced later (maybe under another cashier's login): keep the cashier who made it.
  if (trackOffline && offline.offlineBillNo && Number(body.offlineStaffId) > 0
      && Number(body.offlineStaffId) !== staffId) {
    const { rows: st } = await pool.query(
      `SELECT 1 FROM core.staff_master
       WHERE company_id = $1 AND staff_id = $2 AND record_status = 'ACTIVE' LIMIT 1`,
      [companyId, Number(body.offlineStaffId)],
    );
    if (st.length) staffId = Number(body.offlineStaffId);
  }

  const {
    cartItems, paymentMode,
    subTotal, discountAmt, taxableAmt, taxAmt, roundOff, netAmount,
    paidAmount, balanceAmount, customerId,
    recalledHoldSalesId,   // pass this if finalising a recalled hold
    recalledDeliverySalesId,
    remarks,
  } = body;

  if (!cartItems?.length) {
    const e = new Error('Cart is empty'); e.status = 400; throw e;
  }

  const { saleLines, returnLines } = splitMixedCart(cartItems);
  const isMixed = saleLines.length > 0 && returnLines.length > 0;
  const isReturn = !isMixed && detectSalesReturn(body, cartItems);

  if (isMixed && String(paymentMode || '').toUpperCase() === 'CREDIT') {
    const e = new Error('Cannot mix Return + Sale in CREDIT mode. Use CASH/CREDITCARD.');
    e.status = 400;
    throw e;
  }

  const payload = isReturn ? normalizeReturnPayload(body) : body;
  const lines = payload.cartItems;
  const net = num(payload.netAmount);
  const paid = num(payload.paidAmount, net);
  const billPaymentMode = normalizeBillPaymentMode(paymentMode);
  const splits = buildPaymentSplits(payload, billPaymentMode, net);
  const cashSplit = splits.filter(s => s.payMode === 'CASH').reduce((a, s) => a + num(s.amount, 0), 0);
  const cardSplit = splits.filter(s => s.payMode === PM.CREDITCARD).reduce((a, s) => a + num(s.amount, 0), 0);
  const onlineSplit = splits.filter(s => s.payMode === 'ONLINE').reduce((a, s) => a + num(s.amount, 0), 0);
  const creditSplit = splits.filter(s => s.payMode === 'CREDIT').reduce((a, s) => a + num(s.amount, 0), 0);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock to serialise concurrent bill inserts for same company
    await client.query(
      `SELECT pg_advisory_xact_lock($1)`,
      [companyId],
    );

    // Same bill uploaded again (retry after a lost response, or offline sync): return it, no duplicate.
    if (trackOffline) {
      const { rows: dup } = await client.query(
        `SELECT sales_id, transaction_type FROM ops.sales_master
         WHERE company_id = $1 AND client_uuid = $2 LIMIT 1`,
        [companyId, offline.clientUuid],
      );
      if (dup.length) {
        await client.query('COMMIT');
        const id = Number(dup[0].sales_id);
        const ret = up(dup[0].transaction_type) === 'RETURN';
        return { salesId: id, billNo: id, billNoDisplay: `${ret ? 'R' : 'B'}-${id}`, isReturn: ret, duplicate: true };
      }
    }

    const now = pickedDate ?? offline?.billDate ?? new Date();

    // Inside the company lock, so two tills can't refund the same bill at once.
    const returnOfSalesId = await checkReturnAgainstBill(client, {
      companyId, offline, lines: isMixed ? returnLines : (isReturn ? cartItems : []),
    });

    // Delivery already took its stock (and station limit) out; give it back before this
    // bill takes it again, so the limit check sees the delivery's qty as free.
    if (recalledDeliverySalesId) {
      await releasePendingStock(client, { companyId, salesId: Number(recalledDeliverySalesId), createdBy: String(staffId) });
    }

    const saveOne = async ({ transactionType, prefix, items, header }) => {
      const salesId = await repo.getNextSalesId(client, companyId);
      const childIdBase = await repo.getNextSalesChildIdBase(client, companyId, items.length);
      const taxRate = items[0]?.vatPer ?? 0;

      await repo.insertSalesMaster(client, {
        companyId, salesId, branchId, stationId, counterNo,
        billDate: now,
        customerId: customerId ?? null,
        paymentMode: billPaymentMode,
        subTotal: num(header.subTotal),
        discountAmt: num(header.discountAmt),
        taxableAmt: num(header.taxableAmt),
        taxAmt: num(header.taxAmt),
        taxRate,
        roundOff: num(header.roundOff),
        netAmount: num(header.netAmount),
        paidAmount: num(header.paidAmount),
        balanceAmount: num(header.paidAmount) - num(header.netAmount),
        cashAmount: isMultiPaymentBillMode(billPaymentMode) ? cashSplit : undefined,
        cardAmount: isMultiPaymentBillMode(billPaymentMode) ? (cardSplit + onlineSplit) : undefined,
        creditAmount: isMultiPaymentBillMode(billPaymentMode) ? creditSplit : undefined,
        staffId,
        prefix,
        transactionType,
        remarks: remarks?.trim() || null,
      });

      await repo.insertSalesChildren(
        client, companyId, salesId, branchId,
        items, childIdBase, staffId, stationId,
      );
      if (transactionType !== 'RETURN') {
        await checkStationLimit(client, authStaff, {
          companyId, branchId, stationId, salesId, items, override: body.limitOverride,
          offline: Boolean(offline?.offlineBillNo),
        });
      }
      await moveCartStock(client, {
        companyId, branchId, stationId, salesId, items,
        transactionType: transactionType === 'RETURN' ? 'SALES_RETURN' : 'SALES',
        createdBy: String(staffId), transactionDate: pickedDate,
      });

      // Card split of a mixed sale+return cart would carry the combined net — skip it there.
      if (splits.length > 0 && (isMultiPaymentBillMode(billPaymentMode) || !isMixed)) {
        await repo.insertPaymentSplits(client, {
          companyId, salesId, branchId, counterNo, staffId, billDate: now, splits,
        });
      }

      return salesId;
    };

    let saleSalesId = null;
    let returnSalesId = null;

    if (isMixed) {
      // SALE part (positive header, positive qty lines)
      const saleNet = saleLines.reduce((s, it) => s + Math.abs(num(it.lineTotal, num(it.qty) * num(it.unitPrice))), 0);
      const saleTax = saleLines.reduce((s, it) => s + Math.abs(num(it.vatAmt, 0)), 0);
      const saleSub = saleLines.reduce((s, it) => s + Math.abs(num(it.qty) * num(it.unitPrice)), 0);

      // RETURN part (stored positive, tx=RETURN)
      const returnPayload = normalizeReturnPayload({ ...body, cartItems: returnLines });
      const returnNet = num(returnPayload.netAmount, returnLines.length ? Math.abs(num(body.netAmount)) : 0);

      saleSalesId = await saveOne({
        transactionType: 'SALE',
        prefix: 'B-',
        items: saleLines.map(it => ({ ...it, qty: Math.abs(num(it.qty, 0)), vatAmt: Math.abs(num(it.vatAmt, 0)), lineTotal: Math.abs(num(it.lineTotal, 0)) })),
        header: {
          subTotal: saleSub,
          discountAmt: 0,
          taxableAmt: saleSub,
          taxAmt: saleTax,
          roundOff: 0,
          netAmount: saleNet || (saleSub + saleTax),
          paidAmount: saleNet || (saleSub + saleTax),
        },
      });

      returnSalesId = await saveOne({
        transactionType: 'RETURN',
        prefix: 'R-',
        items: returnPayload.cartItems,
        header: {
          subTotal: num(returnPayload.subTotal),
          discountAmt: num(returnPayload.discountAmt),
          taxableAmt: num(returnPayload.taxableAmt),
          taxAmt: num(returnPayload.taxAmt),
          roundOff: num(returnPayload.roundOff),
          netAmount: num(returnPayload.netAmount),
          paidAmount: num(returnPayload.paidAmount, num(returnPayload.netAmount)),
        },
      });
    } else {
      const salesId = await saveOne({
        transactionType: isReturn ? 'RETURN' : 'SALE',
        prefix: isReturn ? 'R-' : 'B-',
        items: lines,
        header: {
          subTotal: num(payload.subTotal),
          discountAmt: num(payload.discountAmt),
          taxableAmt: num(payload.taxableAmt),
          taxAmt: num(payload.taxAmt),
          roundOff: num(payload.roundOff),
          netAmount: net,
          paidAmount: paid,
        },
      });
      saleSalesId = salesId;
    }

    if (returnOfSalesId) {
      await repo.setReturnOfSalesId(client, companyId, isMixed ? returnSalesId : saleSalesId, returnOfSalesId);
    }

    if (trackOffline) {
      await client.query(
        `UPDATE ops.sales_master SET client_uuid = $3, offline_bill_no = $4
         WHERE company_id = $1 AND sales_id = $2`,
        [companyId, saleSalesId, offline.clientUuid, offline.offlineBillNo],
      );
    }

    // If this bill was recalled from hold/delivery, remove the pending record
    if (recalledHoldSalesId) {
      await repo.deleteHoldBill(client, companyId, Number(recalledHoldSalesId));
    }
    if (recalledDeliverySalesId) {
      await repo.deleteHoldBill(client, companyId, Number(recalledDeliverySalesId));
    }

    // Credit-sale accounting voucher (DR customer / CR sales-ledger).
    const creditOs = billPaymentMode === PM.CREDIT
      ? net
      : (isMultiPaymentBillMode(billPaymentMode) ? creditSplit : 0);
    let creditVoucherId = null;
    if (!isMixed && !isReturn && creditOs > 0.005 && customerId != null) {
      try {
        await client.query('SAVEPOINT credit_voucher');
        creditVoucherId = await postCreditSaleVoucher(client, {
          companyId, branchId, salesId: saleSalesId,
          customerId: Number(customerId),
          netAmount: creditOs,
          staffId,
          voucherDate: pickedDate,
        });
        await client.query('RELEASE SAVEPOINT credit_voucher');
      } catch (vErr) {
        await client.query('ROLLBACK TO SAVEPOINT credit_voucher').catch(() => {});
        if (vErr.code === '42P01' || vErr.code === '42703') {
          console.warn('[counter-pos] Voucher tables missing ΓÇö credit OS not posted');
        } else {
          console.error('[counter-pos] Credit voucher post failed:', vErr.message);
        }
      }
    }

    await client.query('COMMIT');

    if (isMixed) {
      return {
        isMixed: true,
        sale:   { salesId: saleSalesId,   billNo: saleSalesId,   billNoDisplay: `B-${saleSalesId}` },
        return: { salesId: returnSalesId, billNo: returnSalesId, billNoDisplay: `R-${returnSalesId}` },
      };
    }

    return {
      salesId: saleSalesId,
      billNo: saleSalesId,
      billNoDisplay: `${isReturn ? 'R' : 'B'}-${saleSalesId}`,
      isReturn,
      creditVoucherId,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/* ── Bill cancellation (void) ─────────────────────────────────────────── */

/** POS permissions are on/off per feature in ERP → Handle Permissions: any of its actions = on. */
const VOID_FEATURE = 'pos.void_bill';
const ADMIN_ROLE_ID = 1;
const featureCodes = (feature) => ['view', 'create', 'edit', 'delete'].map((a) => `${feature}.${a}`);

function voidError(message, status = 400) {
  const e = new Error(message); e.status = status; return e;
}

function requireVoidReason(body) {
  const reason = String(body?.reason ?? '').trim();
  if (reason.length < 3) throw voidError('Cancellation reason is required');
  return reason.slice(0, 200);
}

/** Cap bcrypt work for a PIN-only approval (same idea as the PIN-login scan cap). */
const APPROVER_SCAN_CAP = 50;

/**
 * Who approves a guarded till action. The logged-in staff when their role has `feature` switched
 * on (or is Admin); otherwise an approver's PIN: "Admin or supervisor PIN" — matched against
 * Admin-role staff and staff whose role has `feature` on (no staff code needed). Older tills
 * still send staff code + PIN; that path checks just that staff. `what` finishes "… allowed to …".
 * Routes using this sit behind authLimiter / apiLimiter.
 */
async function resolveApprover(authStaff, body, feature, what) {
  const companyId = Number(authStaff.company_id);
  const codes = featureCodes(feature);
  if (codes.some((c) => authStaff.permissionSet?.has(c)) || Number(authStaff.role_id) === ADMIN_ROLE_ID) {
    return { staffId: Number(authStaff.staff_id), name: authStaff.staff_name ?? null, self: true };
  }
  const code = String(body?.supervisorCode ?? '').trim();
  const pin = String(body?.supervisorPin ?? '').trim();
  if (!/^\d{4,6}$/.test(pin)) {
    throw voidError('Approval required: enter the admin or supervisor PIN', 403);
  }
  if (!code) {
    const candidates = await staffRepo.findApproverCandidates(pool, companyId, codes, APPROVER_SCAN_CAP);
    for (const row of candidates) {
      if (await bcrypt.compare(pin, row.staff_pin)) {
        return { staffId: Number(row.staff_id), name: row.staff_name ?? null, self: false };
      }
    }
    throw voidError(`PIN not accepted. Use an admin PIN, or the PIN of staff allowed to ${what}.`, 403);
  }
  const sup = await staffRepo.findStaffByCodeForCompany(pool, companyId, code);
  const pinOk = sup?.staff_pin ? await bcrypt.compare(pin, sup.staff_pin) : false;
  if (!pinOk) throw voidError('Invalid supervisor code or PIN', 403);
  if (Number(sup.role_id) !== ADMIN_ROLE_ID) {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM core.role_permission
        WHERE company_id = $1 AND role_id = $2 AND permission_code = ANY($3::text[]) AND is_allowed = TRUE`,
      [companyId, sup.role_id, codes],
    );
    if (!rowCount) throw voidError(`${sup.staff_name ?? 'This staff'} is not allowed to ${what}`, 403);
  }
  return { staffId: Number(sup.staff_id), name: sup.staff_name ?? null, self: false };
}

const resolveVoidApprover = (authStaff, body) => resolveApprover(authStaff, body, VOID_FEATURE, 'cancel bills');

/**
 * Till actions a cashier needs the POS feature switched on for (ERP → Handle Permissions), else an
 * admin / supervisor PIN. ponytail: approval is checked when the till opens the action; the bill
 * save does not re-check (no original price on the line). Server-side save check = next step if needed.
 */
const GUARDED_ACTIONS = {
  discount:     { feature: 'pos.discount',     what: 'give discounts' },
  price_change: { feature: 'pos.price_change', what: 'change prices' },
};

/** POST /counter-pos/supervisor/approve — { action, supervisorCode?, supervisorPin? } */
export async function approveAction(authStaff, body) {
  const rule = GUARDED_ACTIONS[String(body?.action ?? '')];
  if (!rule) throw voidError('Unknown action');
  const approver = await resolveApprover(authStaff, body, rule.feature, rule.what);
  return { approved: true, action: body.action, approverName: approver.name, self: approver.self };
}

/** Header must be a posted counter sale that no counter close has taken yet. */
function assertVoidable(bill, salesId) {
  if (!bill) throw voidError(`Bill ${salesId} not found`, 404);
  if (up(bill.post_status) === 'CANCELLED') throw voidError(`Bill ${salesId} is already cancelled`, 409);
  if (up(bill.post_status) !== 'POSTED' || ['HOLD', 'DELIVERY'].includes(up(bill.hold_status))) {
    throw voidError(`Bill ${salesId} is not a posted bill`);
  }
  if (up(bill.transaction_type) === 'RETURN') throw voidError('Return bills cannot be cancelled');
  const closeStatus = String(bill.counter_close_status ?? '').trim();
  if (closeStatus && up(closeStatus) !== 'PENDING') {
    throw voidError(`Bill ${salesId} is already in a counter close and cannot be cancelled`, 409);
  }
}

/**
 * Put back stock a posted bill took out, read from its own stock log (SALES net of
 * earlier SALES_CANCEL), so only real inventory movements are reversed.
 * productId + maxQty limit it to one cancelled line.
 */
async function reverseBillStock(client, { companyId, salesId, createdBy, productId = null, maxQty = null }) {
  let rows;
  try {
    await client.query('SAVEPOINT void_stock_read');
    const params = [companyId, salesId];
    let productClause = '';
    if (productId != null) {
      params.push(productId);
      productClause = 'AND product_id = $3';
    }
    ({ rows } = await client.query(
      `SELECT branch_id, product_id, SUM(qty) AS net_qty, MAX(unit_cost) AS unit_cost
         FROM ops.product_log_entry
        WHERE company_id = $1 AND transaction_id = $2
          AND transaction_type IN ('SALES', 'SALES_CANCEL')
          ${productClause}
        GROUP BY branch_id, product_id
       HAVING SUM(qty) < 0`,
      params,
    ));
    await client.query('RELEASE SAVEPOINT void_stock_read');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT void_stock_read').catch(() => {});
    if (isSchemaMismatch(err)) return;
    throw err;
  }
  const stationId = rows.length ? await billStationId(client, companyId, salesId) : null;
  for (const r of rows) {
    let back = -Number(r.net_qty);
    if (maxQty != null) back = Math.min(back, Math.abs(num(maxQty)));
    if (!(back > 0)) continue;
    await stockRepo.applyStockMovement(client, {
      companyId, branchId: Number(r.branch_id), productId: Number(r.product_id),
      transactionType: 'SALES_CANCEL', transactionId: salesId,
      qty: back,
      unitCost: num(r.unit_cost), unitPrice: 0,
      createdBy,
    });
    await adjustStationRemaining(client, { companyId, stationId, productId: Number(r.product_id), delta: back });
  }
}

/** Credit sale voucher (DR customer / CR sales) is removed with the bill. */
async function cancelCreditSaleVouchers(client, { companyId, branchId, salesId }) {
  try {
    await client.query('SAVEPOINT void_voucher');
    const vouchers = await voucherRepo.listVouchersByPostedId(client, companyId, branchId, salesId, 'COUNTER-POS');
    for (const v of vouchers ?? []) {
      const id = Number(v.master?.voucher_master_id);
      if (id) await voucherRepo.softDeleteVoucher(client, companyId, branchId, id);
    }
    await client.query('RELEASE SAVEPOINT void_voucher');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT void_voucher').catch(() => {});
    if (!isSchemaMismatch(err)) throw err;
  }
}

/** Cash / card / credit share of a bill for a payment mode (same split as saveBill). */
function paymentShares(mode, net, splits) {
  if (mode === PM.CASH) return { cash: net, card: 0, credit: 0 };
  if (mode === PM.CREDITCARD) return { cash: 0, card: net, credit: 0 };
  if (mode === PM.CREDIT) return { cash: 0, card: 0, credit: net };
  const sum = (m) => splits.filter((s) => m.includes(s.payMode)).reduce((a, s) => a + num(s.amount), 0);
  return { cash: sum(['CASH']), card: sum([PM.CREDITCARD, 'ONLINE']), credit: 0 };
}

/** Why a till bill cannot be edited from the ERP (null = it can). Counter must still be open. */
export function tillBillEditBlock(bill) {
  if (!bill) return 'Bill not found';
  if (up(bill.entry_source) !== 'COUNTER-POS') return 'Not a counter bill';
  if (up(bill.post_status) === 'CANCELLED') return 'This bill is cancelled';
  if (up(bill.post_status) !== 'POSTED' || ['HOLD', 'DELIVERY'].includes(up(bill.hold_status))) return 'This bill is not completed';
  if (up(bill.transaction_type) === 'RETURN') return 'Return bills cannot be edited';
  const closeStatus = String(bill.counter_close_status ?? '').trim();
  if (closeStatus && up(closeStatus) !== 'PENDING') {
    return 'This counter is already closed (Z done) — the bill can no longer be changed';
  }
  return null;
}

/** Recalculated header when the ERP edit changes the bill discount; null = discount unchanged. */
async function newTotalsForDiscount(client, { companyId, bill, body, money }) {
  if (body?.billDiscount == null) return null;
  const raw = Number(body.billDiscount);
  if (body.billDiscount === '' || !Number.isFinite(raw) || raw < 0) throw voidError('Invalid discount');
  const billDiscount = money(raw);
  const oldBillDiscount = money(num(bill.subtotal_amount) - num(bill.taxable_amount));
  if (billDiscount === oldBillDiscount) return null;

  const sid = Number(bill.sales_id);
  if ((await repo.getReturnedQtyForSale(client, companyId, sid)).length) {
    throw voidError('Items of this bill were already returned — the discount can no longer be changed', 409);
  }
  const lines = await repo.getBillLinesForVoid(client, companyId, sid);
  const totals = tillBillTotals(lines, billDiscount, {
    dp: await getCompanyDecimals(client, companyId),
    autoRoundOff: await appParameterRepo.resolveAutoRoundOff(client, companyId, Number(bill.branch_id)) === 1,
  });
  if (!(totals.taxable > 0)) throw voidError('Discount must be less than the bill total — cancel the bill at the counter instead');
  if (!(Math.abs(Number(body.netAmount) - totals.net) <= 0.005)) {
    throw voidError(`The new total is ${totals.net}, not what the screen showed — reopen the bill and try again`, 409);
  }
  return { ...totals, billDiscount, oldBillDiscount };
}

/**
 * PATCH /api/sales/:salesId/till-payment (ERP, after Unpost) — save the edited payment / card ref /
 * customer of a till bill while its counter is still open, so X / Z pick up the corrected cash / card /
 * credit. Rewrites the bill's amounts + payment rows and swaps the credit-sale voucher. The bill stays
 * POSTED (X / Z count only posted bills); lines and stock are untouched.
 * body = { paymentMode, cardRefNo?, paymentSplits?: [{ payMode, amount, refNo }], customerId?,
 *          billDiscount?, netAmount? } — billDiscount is before VAT and excludes line discounts;
 * omitted = keep. netAmount is the total the user saw, so a stale screen cannot save a wrong one.
 */
export async function changeBillPayment(authStaff, salesId, body) {
  const companyId = Number(authStaff.company_id);
  const sid = Math.trunc(Number(salesId));
  if (!(sid > 0)) throw voidError('Invalid salesId');
  const mode = normalizeBillPaymentMode(body?.paymentMode);
  if (!body?.paymentMode || mode === 'PENDING') throw voidError('Choose a payment mode');
  const by = String(authStaff.staff_name || authStaff.staff_id || '').slice(0, 50) || null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Returns against this bill are saved under this lock, so none can slip in during a discount change.
    if (body?.billDiscount != null) await client.query('SELECT pg_advisory_xact_lock($1)', [companyId]);
    const bill = await repo.lockBillForPaymentChange(client, companyId, sid);
    const block = tillBillEditBlock(bill);
    if (block) throw voidError(block, bill ? 409 : 404);
    // Same branch rule as the other ERP sale edits (PUT /sales, local-bill-no).
    const branchId = Number(body?.branchId);
    if (!(branchId > 0) || branchId !== Number(bill.branch_id)) throw voidError('Sale belongs to a different branch');

    const money = await moneyRounder(client, companyId);
    const oldNet = money(num(bill.amount));
    const totals = await newTotalsForDiscount(client, { companyId, bill, body, money });
    const net = totals ? totals.net : oldNet;
    const oldMode = normalizeBillPaymentMode(bill.payment_mode);
    const oldCredit = oldMode === PM.CREDIT ? oldNet : num(bill.credit_amount);
    const oldCustomer = bill.customer_id != null ? Number(bill.customer_id) : null;
    const customerId = body?.customerId != null && body.customerId !== '' ? Number(body.customerId) : null;
    if (customerId != null) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM biz.customer_master WHERE company_id = $1 AND customer_id = $2',
        [companyId, customerId],
      );
      if (!rowCount) throw voidError('Invalid customer');
    }
    // A receipt already settled part of the credit: changing it would orphan that receipt.
    if (oldCredit > 0.005 && num(bill.outstanding_balance) < oldCredit - 0.005
      && (mode !== oldMode || customerId !== oldCustomer || totals)) {
      throw voidError('The customer already paid part of this credit bill — reverse that receipt first', 409);
    }

    const splits = buildPaymentSplits(body, mode, net);
    const share = paymentShares(mode, net, splits);
    if (share.credit > 0 && !(customerId > 0)) throw voidError('Credit needs a customer — select the customer first');

    // Totals first: updateBillPayment works out balance_paid from the stored amount.
    if (totals) {
      await repo.updateBillTotals(client, { companyId, salesId: sid, ...totals });
      await insertAudit(client, {
        companyId, branchId, actor: by, action: 'BILL_DISCOUNT', entityType: 'COUNTER_BILL', entityId: String(sid),
        summary: `Bill ${sid}: discount ${totals.oldBillDiscount} -> ${totals.billDiscount}, net ${oldNet} -> ${net}`,
        metadata: { oldBillDiscount: totals.oldBillDiscount, billDiscount: totals.billDiscount, oldNet, net },
      });
    }
    await repo.updateBillPayment(client, {
      companyId, salesId: sid, paymentMode: mode,
      cashAmount: money(share.cash), cardAmount: money(share.card), creditAmount: money(share.credit),
      outstanding: money(share.credit), paidAmount: mode === PM.CREDIT ? 0 : net,
      customerId, modifiedBy: by,
    });
    await repo.deletePaymentSplits(client, companyId, sid);
    if (splits.length) {
      await repo.insertPaymentSplits(client, {
        companyId, salesId: sid, branchId: Number(bill.branch_id), counterNo: Number(bill.counter_no),
        staffId: bill.staff_id != null ? Number(bill.staff_id) : null, billDate: bill.bill_date, splits,
      });
    }

    if (oldCredit > 0.005) await cancelCreditSaleVouchers(client, { companyId, branchId, salesId: sid });
    if (share.credit > 0.005) {
      await repo.releaseDeletedVoucherNo(client, { companyId, branchId, salesId: sid });
      const vId = await postCreditSaleVoucher(client, {
        companyId, branchId, salesId: sid, customerId, netAmount: money(share.credit), staffId: bill.staff_id,
        voucherDate: bill.bill_date,
      });
      if (!vId) throw voidError('Could not post the credit to the customer account — check the customer ledger and Sales ledger setup');
    }

    await client.query('COMMIT');
    return { salesId: sid, paymentMode: mode, oldPaymentMode: oldMode, message: `Bill ${sid} saved` };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function rethrowVoidSchema(err) {
  if (isSchemaMismatch(err)) {
    throw voidError('Bill cancellation needs database migration 136', 500);
  }
  throw err;
}

/**
 * POST /sales/:salesId/void  { reason, supervisorCode?, supervisorPin? }
 * Cancels a whole posted bill: stock back in, its takings drop out of the pending
 * counter totals (post_status CANCELLED), credit sale voucher removed.
 */
export async function voidBill(authStaff, salesId, body) {
  const companyId = Number(authStaff.company_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  const sid = Number(salesId);
  const reason = requireVoidReason(body);
  const approver = await resolveVoidApprover(authStaff, body);
  const voidBy = String(approver.staffId);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const money = await moneyRounder(client, companyId);
    const bill = await repo.lockPostedBillForVoid(client, companyId, stationId, sid);
    assertVoidable(bill, sid);
    const branchId = Number(bill.branch_id);

    await reverseBillStock(client, { companyId, salesId: sid, createdBy: voidBy });
    const mode = normalizeBillPaymentMode(bill.payment_mode);
    if (mode === PM.CREDIT || (isMultiPaymentBillMode(mode) && num(bill.credit_amount) > 0)) {
      await cancelCreditSaleVouchers(client, { companyId, branchId, salesId: sid });
    }
    await repo.markBillVoided(client, { companyId, salesId: sid, voidBy, reason });
    await repo.cancelPaymentSplits(client, companyId, sid);
    await repo.insertVoidLog(client, {
      companyId, branchId, stationId, counterNo: Number(bill.counter_no),
      salesId: sid, billStaffId: bill.staff_id != null ? Number(bill.staff_id) : null,
      voidType: 'BILL', amount: money(bill.amount), paymentMode: mode,
      reason, voidBy, voidByStaffId: approver.staffId,
    });

    await client.query('COMMIT');
    return {
      salesId: sid, voidType: 'BILL', amount: money(bill.amount),
      approvedBy: approver.name, message: `Bill ${sid} cancelled`,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    return rethrowVoidSchema(err);
  } finally {
    client.release();
  }
}

/**
 * POST /sales/:salesId/items/:salesChildId/void  { reason, supervisorCode?, supervisorPin? }
 * Cancels one line of a posted CASH / CREDITCARD bill. Header totals shrink by the
 * line's share (bill discount / round off spread proportionally); stock goes back in.
 * Credit and split-payment bills must be cancelled whole.
 */
export async function voidBillItem(authStaff, salesId, salesChildId, body) {
  const companyId = Number(authStaff.company_id);
  const stationId = Number(authStaff.station_id ?? authStaff.branch_id);
  const sid = Number(salesId);
  const childId = Number(salesChildId);
  const reason = requireVoidReason(body);
  const approver = await resolveVoidApprover(authStaff, body);
  const voidBy = String(approver.staffId);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const money = await moneyRounder(client, companyId);
    const bill = await repo.lockPostedBillForVoid(client, companyId, stationId, sid);
    assertVoidable(bill, sid);
    const mode = normalizeBillPaymentMode(bill.payment_mode);
    if (mode !== PM.CASH && mode !== PM.CREDITCARD) {
      throw voidError('Only cash or card bills can cancel a single item — cancel the whole bill instead');
    }
    const lines = await repo.getBillLinesForVoid(client, companyId, sid);
    const line = lines.find(l => Number(l.sales_child_id) === childId);
    if (!line) throw voidError('Item not found on this bill', 404);
    if (lines.length < 2) throw voidError('This is the only item — cancel the whole bill instead');

    const sumLines = lines.reduce((a, l) => a + Math.abs(num(l.line_total)), 0);
    const share = sumLines > 0 ? Math.abs(num(line.line_total)) / sumLines : 0;
    const keep = 1 - share;
    const oldAmount = num(bill.amount);
    const newAmount = money(oldAmount * keep);
    const voidAmount = money(oldAmount - newAmount);
    const header = {
      amount:   newAmount,
      subtotal: money(num(bill.subtotal_amount) * keep),
      discount: money(num(bill.discount_amount) * keep),
      taxable:  money(num(bill.taxable_amount) * keep),
      tax:      money(num(bill.tax_1_amount) * keep),
      roundOff: money(num(bill.round_off_adjustment) * keep),
      paid:     money(Math.max(0, num(bill.paid_amount) - voidAmount)),
      cash:     mode === PM.CASH ? newAmount : 0,
      card:     mode === PM.CREDITCARD ? newAmount : 0,
    };

    // Group-priced lines sit on a stand-in product and never moved stock.
    if (line.group_id == null) {
      await reverseBillStock(client, {
        companyId, salesId: sid, createdBy: voidBy,
        productId: Number(line.product_id), maxQty: line.qty,
      });
    }
    await repo.applyItemVoid(client, { companyId, salesId: sid, salesChildId: childId, header, voidBy, reason });
    if (mode === PM.CREDITCARD) {
      await repo.reduceCardSplit(client, { companyId, salesId: sid, newAmount });
    }
    await repo.insertVoidLog(client, {
      companyId, branchId: Number(bill.branch_id), stationId, counterNo: Number(bill.counter_no),
      salesId: sid, billStaffId: bill.staff_id != null ? Number(bill.staff_id) : null,
      voidType: 'ITEM', salesChildId: childId,
      productId: line.product_id != null ? Number(line.product_id) : null,
      productCode: line.product_code ?? null, description: line.short_description ?? null,
      qty: num(line.qty), unitPrice: num(line.unit_price), lineTotal: num(line.line_total),
      amount: voidAmount, paymentMode: mode,
      reason, voidBy, voidByStaffId: approver.staffId,
    });

    await client.query('COMMIT');
    return {
      salesId: sid, salesChildId: childId, voidType: 'ITEM', amount: voidAmount, newBillAmount: newAmount,
      approvedBy: approver.name, message: `Item cancelled from bill ${sid}`,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    return rethrowVoidSchema(err);
  } finally {
    client.release();
  }
}

/** Counter stations of the company — reprint counter picker. */
export async function listCounterStations(authStaff) {
  const rows = await repo.listCounterStations(pool, Number(authStaff.company_id));
  return rows.map(r => ({
    stationId:   Number(r.station_id),
    stationName: r.station_name ?? null,
    counterNo:   r.counter_no != null ? Number(r.counter_no) : null,
    branchName:  r.branch_name ?? null,
  }));
}
