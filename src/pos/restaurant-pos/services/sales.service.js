import { withTransaction } from '../../../config/db.js';
import * as salesRepo from '../repositories/sales.repository.js';
import * as kotRepo from '../repositories/kot.repository.js';
import * as stockRepo from '../../../shared/repositories/stock.repository.js';
import * as recipeConsumptionRepo from '../repositories/recipeConsumption.repository.js';
import { auditStaffId } from '../lib/staffAudit.js';
import { getCompanyDecimals, moneyRounder, roundTo } from '../../../utils/money.js';
import * as counterSalesService from '../../counter-pos/services/sales.service.js';

function num(v, d = 0) {
  if (v == null || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function nullableLong(v) {
  const n = num(v, 0);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.trunc(n);
}

function str(v, max = 200) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.slice(0, max);
}

/** Flutter / legacy payloads use `items` or `Items`. */
function lineItemsFromBody(body) {
  const raw = body.items ?? body.Items;
  return Array.isArray(raw) ? raw : [];
}

function lineProductId(it) {
  return num(it.productId ?? it.ProductID ?? it.product_id, 0);
}

function lineQty(it) {
  return num(it.qty ?? it.Qty, 0);
}

function lineUnitPrice(it) {
  return num(it.unitPrice ?? it.UnitPrice, 0);
}

function lineUnitCost(it) {
  return num(it.unitCost ?? it.UnitCost, 0);
}

function linePackQty(it) {
  return num(it.packQty ?? it.PackQty, 1) || 1;
}

function lineDiscount(it) {
  return num(it.discount ?? it.Discount ?? it.itemDisc ?? it.ItemDisc, 0);
}

function lineSubTotalC(it) {
  return num(
    it.subTotalC ?? it.SubTotalC ?? it.subTotal ?? it.SubTotal,
    0
  );
}

function lineTax1AmountC(it) {
  return num(it.tax1AmountC ?? it.Tax1AmountC ?? it.tax1Amount ?? it.Tax1Amount, 0);
}

function lineTax2AmountC(it) {
  return num(it.tax2AmountC ?? it.Tax2AmountC, 0);
}

function lineTax3AmountC(it) {
  return num(it.tax3AmountC ?? it.Tax3AmountC, 0);
}

function lineTax1RateC(it) {
  return num(it.tax1RateC ?? it.Tax1RateC ?? it.taxPerc ?? it.TaxPerc, 0);
}

function lineTax2RateC(it) {
  return num(it.tax2RateC ?? it.Tax2RateC, 0);
}

function lineTax3RateC(it) {
  return num(it.tax3RateC ?? it.Tax3RateC, 0);
}

function lineTotal(it) {
  return num(it.lineTotal ?? it.LineTotal, 0);
}

function lineShortDescription(it) {
  const v =
    it.shortDescription ??
    it.ShortDescription ??
    it.itemName ??
    it.ItemName ??
    '';
  return str(v, 200);
}

function lineGroupId(it) {
  return nullableLong(it.groupId ?? it.GroupID ?? it.dgvGrpID);
}

function lineKotChildId(it) {
  return num(it.kotChildID ?? it.kotChildId ?? it.KotChildID, 0);
}

function isNonInventory(stockType) {
  return String(stockType || '')
    .replace(/-/g, ' ')
    .trim()
    .toUpperCase() === 'NON INVENTORY';
}

function roundRecipeQty(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}

/**
 * Product type and unique id for the settled lines.
 * VB skips the recipe when UniqueProductID is 0 (an open item).
 * A catalog product with no unique id stored still breaks down: the product id stands in.
 */
async function loadSettledProductKinds(client, companyId, branchId, productIds) {
  const fullSql = `SELECT m.product_id,
            UPPER(TRIM(COALESCE(m.product_type, ''))) AS product_type,
            COALESCE(NULLIF(m.unique_multi_product_id, 0), NULLIF(i.unique_multi_product_id, 0), m.product_id) AS unique_id,
            COALESCE(m.stock_type, '') AS stock_type
       FROM core.product_master m
       LEFT JOIN core.product_inventory i
         ON i.company_id = m.company_id
        AND i.branch_id = $2
        AND i.product_id = m.product_id
      WHERE m.company_id = $1
        AND m.product_id = ANY($3::bigint[])`;
  try {
    const { rows } = await client.query(fullSql, [companyId, branchId, productIds]);
    return rows;
  } catch (err) {
    if (err.code !== '42703') throw err;
    const { rows } = await client.query(
      `SELECT product_id,
              UPPER(TRIM(COALESCE(product_type, ''))) AS product_type,
              product_id AS unique_id,
              COALESCE(stock_type, '') AS stock_type
         FROM core.product_master
        WHERE company_id = $1
          AND product_id = ANY($2::bigint[])`,
      [companyId, productIds],
    );
    return rows;
  }
}

/**
 * One recipe per finished product. The station branch wins.
 * If that branch has no lines, use the recipe saved on another branch
 * (VB RecipieDetails is not filtered by station).
 */
function recipeLinesByProduct(rows, branchId) {
  const grouped = new Map();
  for (const row of rows) {
    const productId = Number(row.finished_product_id);
    if (!grouped.has(productId)) grouped.set(productId, []);
    grouped.get(productId).push(row);
  }
  const picked = new Map();
  for (const [productId, lines] of grouped) {
    const onBranch = lines.filter((line) => Number(line.branch_id) === branchId);
    const source = onBranch.length ? onBranch : lines;
    const sourceBranch = Number(source[0].branch_id);
    picked.set(
      productId,
      source.filter((line) => Number(line.branch_id) === sourceBranch),
    );
  }
  return picked;
}

function stockShortage(name, productId) {
  const err = new Error(`Insufficient stock for "${name || productId}"`);
  err.status = 400;
  return err;
}

async function moveSaleStock(client, row) {
  try {
    await client.query('SAVEPOINT pos_stock_out');
    await stockRepo.applyStockMovement(client, row);
    await client.query('RELEASE SAVEPOINT pos_stock_out');
    return true;
  } catch (stockErr) {
    try {
      await client.query('ROLLBACK TO SAVEPOINT pos_stock_out');
    } catch {
      /* savepoint already gone */
    }
    if (stockErr.code === '42P01' || stockErr.code === '42703') {
      console.warn('[pos settlement] stock log schema mismatch — skipped', row.productId);
      return false;
    }
    if (stockErr.code === '23514') throw stockShortage(row.shortDescription, row.productId);
    throw stockErr;
  }
}

/**
 * SettlementScreen recipe breakdown, for every RECIPE ITEM on the bill.
 * Stored recipe qty is already in base units (GM/ML divided by 1000).
 * Each RecipieDetails row: RecipeQty = stored qty × sale qty, pack qty 1.
 * A return (negative sale qty) puts that raw quantity back.
 * Any failure throws, and the settlement transaction rolls the whole bill back.
 * Nothing is skipped and left for later.
 */
async function consumeRecipeMaterials(client, {
  companyId,
  branchId,
  salesId,
  createdBy,
  staffId,
  line,
  uniqueId,
  materials,
}) {
  if (!line.salesChildId) {
    const err = new Error(`Recipe consumption for "${line.shortDescription || line.productId}" has no sales line`);
    err.status = 500;
    throw err;
  }
  let moved = 0;
  let nextId = await recipeConsumptionRepo.nextRecipeTransactionId(client, companyId);
  for (const raw of materials) {
    const storedQty = Number(raw.recipe_qty) || 0;
    const signedQty = roundRecipeQty(storedQty * line.qty);
    const recipeQty = Math.abs(signedQty);
    if (recipeQty === 0) continue;
    const rawId = Number(raw.raw_material_id);
    const rawName = raw.raw_name || rawId;
    if (!rawId) {
      const err = new Error(`Recipe for "${line.shortDescription || line.productId}" has a line with no raw material`);
      err.status = 400;
      throw err;
    }
    try {
      await stockRepo.applyStockMovement(client, {
        companyId,
        branchId,
        productId: rawId,
        transactionType: 'RECIPE',
        transactionId: salesId,
        qty: -signedQty,
        unitCost: Number(raw.average_cost) || 0,
        unitPrice: 0,
        createdBy,
        requireInventoryRow: true,
      });
    } catch (stockErr) {
      if (stockErr.code === 'NO_INVENTORY_ROW') {
        const err = new Error(`No stock record for "${rawName}" at this branch`);
        err.status = 400;
        throw err;
      }
      if (stockErr.code === '23514') throw stockShortage(rawName, rawId);
      throw stockErr;
    }
    const rawUnique = Number(raw.raw_material_unique_id);
    await recipeConsumptionRepo.insertRecipeTransaction(client, {
      companyId,
      recipeTransactionId: nextId,
      branchId,
      salesId,
      salesChildId: line.salesChildId,
      finishedProductId: line.productId,
      finishedUniqueId: uniqueId > 0 ? uniqueId : null,
      recipeProductId: rawId,
      recipeUniqueId: rawUnique > 0 ? rawUnique : null,
      recipeQty,
      staffId,
    });
    nextId += 1;
    moved += 1;
  }
  return moved;
}

/**
 * Deduct on-hand for each settled line (ops.product_log_entry + qty_on_hand).
 * Every RECIPE ITEM that has a recipe consumes those raw materials.
 * The finished dish is left as it is. A line that is not a recipe item
 * deducts itself. NON INVENTORY finished items are skipped.
 * A recipe line that cannot post rolls the whole settlement back.
 */
async function applyRestaurantSaleStockOut(client, {
  companyId,
  branchId,
  salesId,
  lines,
  createdBy,
  staffId,
}) {
  const productIds = [
    ...new Set(lines.map((L) => L.productId).filter((id) => Number.isFinite(id) && id > 0)),
  ];
  if (!productIds.length || branchId < 1) return 0;

  const kinds = new Map();
  const kindRows = await loadSettledProductKinds(client, companyId, branchId, productIds);
  for (const row of kindRows) kinds.set(Number(row.product_id), row);

  const recipeProductIds = productIds.filter((id) => {
    const kind = kinds.get(id);
    return kind
      && kind.product_type === 'RECIPE ITEM'
      && Number(kind.unique_id) !== 0;
  });

  const recipes = recipeProductIds.length
    ? recipeLinesByProduct(
      await recipeConsumptionRepo.listRecipeLinesForSale(
        client,
        companyId,
        branchId,
        recipeProductIds,
      ),
      branchId,
    )
    : new Map();

  let moved = 0;
  for (const L of lines) {
    if (L.qty === 0) continue;
    const kind = kinds.get(L.productId);
    const materials = recipes.get(L.productId);
    if (kind?.product_type === 'RECIPE ITEM' && materials?.length) {
      const consumed = await consumeRecipeMaterials(client, {
        companyId,
        branchId,
        salesId,
        createdBy,
        staffId,
        line: L,
        uniqueId: Number(kind.unique_id) || 0,
        materials,
      });
      if (consumed > 0) {
        moved += consumed;
        continue;
      }
    }
    if (kind && isNonInventory(kind.stock_type)) continue;
    const didMove = await moveSaleStock(client, {
      companyId,
      branchId,
      productId: L.productId,
      transactionType: 'SALES',
      transactionId: salesId,
      qty: -L.qty,
      unitCost: L.unitCost,
      unitPrice: L.unitPrice,
      createdBy,
      shortDescription: L.shortDescription,
    });
    if (didMove) moved += 1;
  }
  return moved;
}

/** SettlementScreen.vb PaymentMode. CARD is the till name for CREDITCARD.
 *  Anything else is an Other Payment (btnOtherPayments_Click) and keeps its name. */
function normalizePayMode(raw) {
  const m = String(raw || 'CASH').trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (!m || m === 'CASH') return 'CASH';
  if (m === 'CARD' || m === 'CREDITCARD') return 'CREDITCARD';
  if (m === 'CREDIT') return 'CREDIT';
  if (m === 'ONLINE') return 'ONLINE';
  if (m === 'SPLIT' || m === 'SPLITPAY') return 'SPLITPAY';
  if (m === 'MULTI' || m === 'MULTIPAYMENT' || m === 'MPAY') return 'MULTIPAYMENT';
  if (m === 'COMPLIMENT' || m === 'COMPLIMENTARY') return 'COMPLIMENT';
  if (m === 'VOUCHER') return 'VOUCHER';
  return String(raw).trim().toUpperCase().slice(0, 30);
}

/** Cash() in SettlementScreen.vb — one bucket per mode, or the split rows. */
function tendersFromBody(body, paymentMode, net, paid, round) {
  const raw = body.splits ?? body.Splits;
  const rows = (Array.isArray(raw) ? raw : [])
    .map((s) => {
      const payMode = normalizePayMode(s.payMode ?? s.PayMode ?? s.paymentMode);
      const amount = round(num(s.amount ?? s.BillAmount ?? s.billAmount, 0));
      const ref = str(
        s.refNo ?? s.RefNo ?? (payMode === 'ONLINE' ? body.paymentRefNo ?? body.onlineSource : null),
        100,
      );
      const typeId = num(s.creditCardTypeId ?? s.CreditCardTypeID ?? body.creditCardTypeId ?? body.CreditCardTypeID, 0);
      return {
        payMode,
        amount,
        ref,
        tip: 0,
        creditCardTypeId: payMode === 'CREDITCARD' && typeId > 0 ? typeId : null,
      };
    })
    .filter((s) => s.amount > 0.0001);

  const tip = round(num(body.tipAmount ?? body.TipAmount, 0));
  if (rows.length) {
    const tipOn = rows.find((r) => r.payMode === 'CREDITCARD') ?? rows[0];
    if (tip > 0) tipOn.tip = tip;
    return rows;
  }

  const single = paymentMode === 'CASH' ? paid : net;
  const ref = paymentMode === 'ONLINE'
    ? str(body.paymentRefNo ?? body.onlineSource, 100)
    : paymentMode === 'CREDITCARD'
      ? str(body.creditCardNo, 100)
      : null;
  const typeId = num(body.creditCardTypeId ?? body.CreditCardTypeID, 0);
  return [{
    payMode: paymentMode,
    amount: round(single),
    ref,
    tip,
    creditCardTypeId: paymentMode === 'CREDITCARD' && typeId > 0 ? typeId : null,
  }];
}

function tenderBuckets(paymentMode, tenders, net, paid, round) {
  let cash = 0;
  let credit = 0;
  let card = 0;
  if (paymentMode === 'SPLITPAY' || paymentMode === 'MULTIPAYMENT') {
    for (const t of tenders) {
      if (t.payMode === 'CASH') cash += t.amount;
      else if (t.payMode === 'CREDITCARD') card += t.amount;
      else if (t.payMode === 'CREDIT') credit += t.amount;
    }
  } else if (paymentMode === 'CREDIT') credit = net;
  else if (paymentMode === 'CREDITCARD') card = paid;
  else if (paymentMode === 'CASH') cash = paid;
  return {
    cashAmount: round(cash),
    creditAmount: round(credit),
    creditCardAmount: round(card),
  };
}

function absN(v, d = 0) {
  return Math.abs(num(v, d));
}

/** True when this settlement is a sales return (refund). */
function detectSalesReturn(body, items) {
  if (body?.isReturn === true) return true;
  if (num(body.netAmount, 0) < 0) return true;
  const signed = items.map(lineQty).filter((q) => q !== 0);
  return signed.length > 0 && signed.every((q) => q < 0);
}

function splitSaleReturnItems(items) {
  const saleItems = [];
  const returnItems = [];
  for (const it of items) {
    const q = lineQty(it);
    if (q < 0) returnItems.push(it);
    else if (q > 0) saleItems.push(it);
  }
  return { saleItems, returnItems };
}

function headerFromItems(items, paidFallback, round) {
  let sub = 0;
  let disc = 0;
  let tax = 0;
  let net = 0;
  for (const it of items) {
    const qty = absN(lineQty(it));
    const unitPrice = absN(lineUnitPrice(it));
    const d = absN(lineDiscount(it));
    const subL = absN(lineSubTotalC(it) || qty * unitPrice - d);
    const t1 = absN(lineTax1AmountC(it));
    const t2 = absN(lineTax2AmountC(it));
    const t3 = absN(lineTax3AmountC(it));
    const lt = absN(lineTotal(it) || subL + t1 + t2 + t3);
    sub += subL;
    disc += d;
    tax += t1 + t2 + t3;
    net += lt;
  }
  const paid = paidFallback != null ? absN(paidFallback) : net;
  return {
    subTotal: round(sub),
    discountAmount: round(disc),
    taxableAmount: round(sub),
    tax1: round(tax),
    tax2: 0,
    tax3: 0,
    net: round(net),
    paid: round(paid),
  };
}

async function markSalesReturn(client, companyId, salesId) {
  try {
    await client.query(
      `UPDATE ops.sales_master
          SET transaction_type = 'RETURN'
        WHERE company_id = $1 AND sales_id = $2`,
      [companyId, salesId],
    );
  } catch (err) {
    if (err.code !== '42703') throw err;
  }
}

/* ── Offline till sync: client_uuid idempotency (columns from migration 138) ── */

let offlineColsReady = false;
let offlineColsCheckedAt = 0;
/** True once ops.sales_master has client_uuid/offline_bill_no; re-checked every 5 min until it does. */
async function hasOfflineSyncColumns(pool) {
  if (offlineColsReady) return true;
  if (Date.now() - offlineColsCheckedAt < 300000) return false;
  offlineColsCheckedAt = Date.now();
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'ops' AND table_name = 'sales_master'
        AND column_name IN ('client_uuid', 'offline_bill_no')`
  );
  offlineColsReady = rows[0].n === 2;
  return offlineColsReady;
}

/** clientUuid / offlineBillNo from the till; null when absent or malformed. */
function readOfflineMeta(body) {
  const clientUuid = String(body.clientUuid ?? '').trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(clientUuid)) return null;
  const offlineBillNo = String(body.offlineBillNo ?? '').trim().slice(0, 40) || null;
  return { clientUuid, offlineBillNo };
}

async function persistRestaurantBill(client, ctx) {
  const {
    companyId,
    branchId,
    stationId,
    stockBranchId,
    kotMasterId,
    counterNo,
    paymentMode,
    customerId,
    waiterId,
    tableId,
    areaId,
    noOfCustomers,
    staffPk,
    auditBy,
    remarks,
    creditCardNo,
    creditCardTypeId,
    paymentRefNo,
    tenders,
    cashAmount,
    creditAmount,
    creditCardAmount,
    items,
    header,
    isReturn,
  } = ctx;

  const salesId = await salesRepo.nextSalesId(client, companyId);
  const billNo = await salesRepo.nextBillNo(client, companyId, branchId);
  const net = absN(header.net);
  const paid = absN(header.paid, net);
  const payRows = Array.isArray(tenders) && tenders.length
    ? tenders
    : [{
        payMode: paymentMode === 'CREDITCARD' ? 'CREDITCARD' : 'CASH',
        amount: paid,
        ref: paymentRefNo,
        tip: 0,
      }];

  await salesRepo.insertSalesMaster(client, {
    companyId,
    salesId,
    branchId,
    stationId,
    kotMasterId,
    counterNo,
    billNo,
    customerId,
    paymentMode,
    creditCardNo,
    creditCardTypeId,
    amount: net,
    cashAmount,
    creditAmount: creditAmount ?? 0,
    creditCardAmount: creditCardAmount ?? 0,
    paidAmount: paid,
    balancePaid: Math.max(0, paid - net),
    discountAmount: absN(header.discountAmount),
    subtotalAmount: absN(header.subTotal),
    taxableAmount: absN(header.taxableAmount, header.subTotal),
    tax1Amount: absN(header.tax1),
    tax2Amount: absN(header.tax2),
    tax3Amount: absN(header.tax3),
    tax1Rate: absN(header.tax1Rate),
    tax2Rate: absN(header.tax2Rate),
    tax3Rate: absN(header.tax3Rate),
    roundOffAdj: header.roundOffAdj ?? 0,
    waiterId,
    tableId,
    areaId,
    noOfCustomers,
    staffId: staffPk,
    remarks,
    createdBy: auditBy,
    modifiedBy: auditBy,
  });

  if (isReturn) await markSalesReturn(client, companyId, salesId);

  let lineNo = 0;
  const stockLines = [];
  for (const it of items) {
    const productId = lineProductId(it);
    if (productId < 1) continue;
    const signedQty = lineQty(it);
    if (signedQty === 0) continue;
    lineNo += 1;

    const qty = absN(signedQty);
    const unitPrice = absN(lineUnitPrice(it));
    const unitCost = absN(lineUnitCost(it));
    const packQty = absN(linePackQty(it), 1) || 1;
    const disc = absN(lineDiscount(it));
    const subL = absN(lineSubTotalC(it) || qty * unitPrice - disc);
    const t1 = absN(lineTax1AmountC(it));
    const t2 = absN(lineTax2AmountC(it));
    const t3 = absN(lineTax3AmountC(it));
    const r1 = absN(lineTax1RateC(it));
    const r2 = absN(lineTax2RateC(it));
    const r3 = absN(lineTax3RateC(it));
    const lt = absN(lineTotal(it) || subL + t1 + t2 + t3);
    const kotChildIdRaw = lineKotChildId(it);
    const kotChildId = kotChildIdRaw > 0 ? Math.trunc(kotChildIdRaw) : null;
    const salesChildId = await salesRepo.nextSalesChildId(client, companyId);
    const desc = lineShortDescription(it) || 'Item';
    const groupId = lineGroupId(it);
    const modRaw = it.modifier ?? it.Modifier ?? it.Modifir;
    const modifier = modRaw != null ? String(modRaw).slice(0, 2000) : null;

    await salesRepo.insertSalesChild(client, {
      companyId,
      salesChildId,
      salesId,
      branchId,
      stationId,
      kotChildId,
      productId: Math.trunc(productId),
      shortDescription: desc,
      groupId,
      qty,
      unitPrice,
      unitCost,
      packQty,
      discountAmount: disc,
      lineTotal: lt,
      tax1Amount: t1,
      tax2Amount: t2,
      tax3Amount: t3,
      tax1Rate: r1,
      tax2Rate: r2,
      tax3Rate: r3,
      subtotalAmount: subL,
      modifier,
      createdBy: auditBy,
      modifiedBy: auditBy,
    });
    stockLines.push({
      productId: Math.trunc(productId),
      salesChildId,
      qty: signedQty,
      unitCost,
      unitPrice,
      shortDescription: desc,
    });
  }

  if (lineNo < 1) {
    const err = new Error('No valid line items (productId required)');
    err.status = 400;
    throw err;
  }

  const stockMoved = await applyRestaurantSaleStockOut(client, {
    companyId,
    branchId: stockBranchId,
    salesId,
    lines: stockLines,
    createdBy: auditBy,
    staffId: staffPk,
  });

  let payerNo = 0;
  for (const t of payRows) {
    payerNo += 1;
    await salesRepo.insertSalesPaymentSplit(client, {
      companyId,
      salesId,
      payerNo,
      payMode: t.payMode,
      billAmount: t.amount,
      tipAmount: t.tip || 0,
      branchId,
      counterId: counterNo,
      staffId: staffPk,
      refNo: t.ref || null,
      creditCardTypeId: t.creditCardTypeId ?? null,
    });
  }

  return { salesId, billNo, lineNo, stockMoved, paid, net };
}

/**
 * POS settlement: persist ops.sales_master + sales_child + sales_payment_split;
 * mark ops.kot_master SETTLED and bill_id = sales_id (INDEXES).
 *
 * Body (Flutter orderData + paidAmount + paymentMode):
 * kotId, stationId, customerId, waiterId, tableId, areaId, noOfCustomer,
 * subTotal, discountAmount, taxableAmount, tax1Amount, tax2Amount, tax3Amount,
 * tax1RateM, tax2RateM, tax3RateM, roundOffAdj, netAmount,
 * paidAmount, paymentMode (CASH | CREDITCARD), counterNo,
 * items[{ productId, qty, unitPrice, unitCost, packQty, discount, subTotalC,
 *   tax1RateC, tax1AmountC, tax2AmountC, tax3AmountC, tax2RateC, tax3RateC,
 *   shortDescription, groupId, kotChildID?, modifier? }]
 */
export async function settleSale(pool, body, authStaff) {
  const companyId = Number(authStaff.company_id);
  const stationId = num(
    String(body.stationId ?? body.StationID ?? authStaff.station_id ?? authStaff.branch_id ?? '').trim(),
    0
  );
  if (stationId < 1) {
    const err = new Error('stationId / branch is required');
    err.status = 400;
    throw err;
  }
  const { rows: stnRows } = await pool.query(
    `SELECT branch_id
       FROM core.station_master
      WHERE company_id = $1 AND station_id = $2 AND is_deleted = FALSE
      LIMIT 1`,
    [companyId, stationId]
  );
  if (!stnRows.length) {
    const err = new Error('Invalid station for this company');
    err.status = 400;
    throw err;
  }
  const branchId = Number(authStaff.branch_id);
  const stockBranchId = num(stnRows[0].branch_id, 0) || num(branchId, 0);

  const kotMasterId = num(body.kotId ?? body.kotMasterId ?? body.KotMasterID, 0);
  if (kotMasterId < 1) {
    const err = new Error('kotId is required');
    err.status = 400;
    throw err;
  }

  const items = lineItemsFromBody(body);
  if (!items.length) {
    const err = new Error('items array is required (send items or Items)');
    err.status = 400;
    throw err;
  }

  const { saleItems, returnItems } = splitSaleReturnItems(items);
  if (!saleItems.length && !returnItems.length) {
    const err = new Error('No valid line items (productId required)');
    err.status = 400;
    throw err;
  }

  const isReturnOnly = detectSalesReturn(body, items) && saleItems.length === 0;
  const rawNet = num(body.netAmount, 0);
  const rawPaid = num(body.paidAmount, 0);
  const paymentMode = normalizePayMode(str(body.paymentMode ?? body.PaymentMode, 50) || 'CASH');
  const netAbs = absN(rawNet);
  const paidAbs = absN(rawPaid, rawNet);
  const tol = 0.02;
  if (rawNet === 0 && !returnItems.length) {
    const err = new Error('netAmount must not be 0');
    err.status = 400;
    throw err;
  }
  // VB: credit and compliment do not require a cash tender. Every other mode must cover the net.
  if (rawNet > 0 && paymentMode !== 'CREDIT' && paymentMode !== 'COMPLIMENT' && rawPaid + tol < rawNet) {
    const err = new Error('paidAmount must be >= netAmount');
    err.status = 400;
    throw err;
  }
  const round = await moneyRounder(pool, companyId);
  const tenders = tendersFromBody(body, paymentMode, netAbs, paidAbs, round);
  const buckets = tenderBuckets(paymentMode, tenders, netAbs, paidAbs, round);

  const auditBy = auditStaffId(authStaff);
  const staffPk = nullableLong(authStaff.staff_id) ?? nullableLong(authStaff.id);
  const offline = readOfflineMeta(body);
  const trackOffline = offline != null && (await hasOfflineSyncColumns(pool));

  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [
      `ops.sales_settle:${companyId}`,
    ]);

    // Same bill uploaded again (lost response / offline sync): return it. Runs before the
    // KOT status check, which would otherwise answer 409 "already settled".
    if (trackOffline) {
      const { rows: dup } = await client.query(
        `SELECT sales_id, bill_no, paid_amount, amount FROM ops.sales_master
          WHERE company_id = $1 AND client_uuid = $2 LIMIT 1`,
        [companyId, offline.clientUuid]
      );
      if (dup.length) {
        return {
          ok: true,
          duplicate: true,
          salesId: String(dup[0].sales_id),
          billNo: String(dup[0].bill_no),
          balancePaid: String(Math.max(0, num(dup[0].paid_amount) - num(dup[0].amount))),
          message: 'Settlement already saved.',
        };
      }
    }

    const kot = await kotRepo.findKotMasterSettlement(client, companyId, kotMasterId);
    if (!kot) {
      const err = new Error('KOT not found');
      err.status = 404;
      throw err;
    }
    if (Number(kot.station_id ?? kot.branch_id) !== stationId) {
      const err = new Error('KOT belongs to a different branch');
      err.status = 400;
      throw err;
    }
    const st = String(kot.kot_status ?? '').toUpperCase();
    if (st === 'SETTLED') {
      const err = new Error('KOT already settled');
      err.status = 409;
      throw err;
    }
    if (kot.bill_id != null && Number(kot.bill_id) > 0) {
      const err = new Error('KOT already linked to a bill');
      err.status = 409;
      throw err;
    }

    const counterNo = num(body.counterNo, 1);
    const customerId = nullableLong(body.customerId);
    const waiterId = nullableLong(body.waiterId);
    const tableId = nullableLong(body.tableId);
    const areaId = nullableLong(body.areaId);
    const noOfCustomers = Math.max(0, Math.trunc(num(body.noOfCustomer ?? body.noOfCustomers, 0)));
    const remarks = str(body.comments ?? body.remarks, 200);
    const creditCardNo = paymentMode === 'CREDITCARD' ? str(body.creditCardNo, 50) : null;
    const cardTender = tenders.find((t) => t.payMode === 'CREDITCARD' && t.creditCardTypeId);
    const creditCardTypeId = cardTender?.creditCardTypeId ?? null;
    const paymentRefNo = str(body.paymentRefNo, 100);
    const shared = {
      companyId,
      branchId,
      stationId,
      stockBranchId,
      kotMasterId,
      counterNo,
      paymentMode,
      customerId,
      waiterId,
      tableId,
      areaId,
      noOfCustomers,
      staffPk,
      auditBy,
      remarks,
      creditCardNo,
      creditCardTypeId,
      paymentRefNo,
      tenders,
      cashAmount: buckets.cashAmount,
      creditAmount: buckets.creditAmount,
      creditCardAmount: buckets.creditCardAmount,
    };

    const bodyHeader = {
      subTotal: absN(body.subTotal ?? body.subTotalM),
      discountAmount: absN(body.discountAmount),
      taxableAmount: absN(body.taxableAmount, body.subTotal ?? body.subTotalM),
      tax1: absN(body.tax1Amount ?? body.tax1AmountM),
      tax2: absN(body.tax2AmountM),
      tax3: absN(body.tax3AmountM),
      tax1Rate: absN(body.tax1RateM),
      tax2Rate: absN(body.tax2RateM),
      tax3Rate: absN(body.tax3RateM),
      roundOffAdj: body.roundOffAdj ?? 0,
      net: absN(body.netAmount),
      paid: absN(body.paidAmount, body.netAmount),
    };

    let saleOut = null;
    let returnOut = null;

    if (saleItems.length && returnItems.length) {
      saleOut = await persistRestaurantBill(client, {
        ...shared,
        items: saleItems,
        header: headerFromItems(saleItems, null, round),
        isReturn: false,
      });
      returnOut = await persistRestaurantBill(client, {
        ...shared,
        items: returnItems,
        header: headerFromItems(returnItems, null, round),
        isReturn: true,
      });
    } else if (returnItems.length || isReturnOnly) {
      returnOut = await persistRestaurantBill(client, {
        ...shared,
        items: returnItems.length ? returnItems : items,
        header: bodyHeader,
        isReturn: true,
      });
    } else {
      saleOut = await persistRestaurantBill(client, {
        ...shared,
        items: saleItems.length ? saleItems : items,
        header: bodyHeader,
        isReturn: false,
      });
    }

    const primary = saleOut || returnOut;
    await kotRepo.updateKotMasterSettled(client, companyId, kotMasterId, primary.salesId, auditBy);
    if (trackOffline) {
      await client.query(
        `UPDATE ops.sales_master SET client_uuid = $3, offline_bill_no = $4
          WHERE company_id = $1 AND sales_id = $2`,
        [companyId, primary.salesId, offline.clientUuid, offline.offlineBillNo]
      );
    }

    console.log('[pos settlement] saved', {
      companyId,
      branchId,
      stockBranchId,
      salesId: primary.salesId,
      billNo: primary.billNo,
      kotMasterId,
      lines: (saleOut?.lineNo || 0) + (returnOut?.lineNo || 0),
      stockMoved: (saleOut?.stockMoved || 0) + (returnOut?.stockMoved || 0),
      isReturn: Boolean(returnOut),
    });

    return {
      ok: true,
      salesId: String(primary.salesId),
      billNo: String(primary.billNo),
      balancePaid: String(Math.max(0, primary.paid - primary.net)),
      message: 'Settlement saved.',
    };
  });
}

/** Open delivery KOTs for one boy. Night settle loads this list. */
export async function listDeliveryBoyOrders(pool, authStaff, query = {}) {
  const companyId = Number(authStaff.company_id);
  const deliveryBoyId = num(query.deliveryBoyId ?? query.delivery_boy_id, 0);
  if (deliveryBoyId < 1) {
    const err = new Error('Select a delivery boy');
    err.status = 400;
    throw err;
  }
  let stationId = num(query.stationId ?? authStaff.station_id, 0);
  if (stationId < 1) {
    const { rows } = await pool.query(
      `SELECT station_id
         FROM ops.kot_master
        WHERE company_id = $1
          AND delivery_boy_id = $2
          AND kot_status NOT IN ('CANCELLED','COMPLETED','SUBMIT','SETTLED')
        ORDER BY kot_master_id DESC
        LIMIT 1`,
      [companyId, deliveryBoyId],
    );
    stationId = num(rows[0]?.station_id, 0);
  }
  if (stationId < 1) return { ok: true, data: [], total: 0 };
  const rows = await kotRepo.listOpenKotsForDeliveryBoy(pool, companyId, stationId, deliveryBoyId);
  const round = await moneyRounder(pool, companyId);
  const data = rows.map((r) => ({
    kotMasterId: Number(r.kot_master_id),
    kotId: Number(r.kot_master_id),
    kotNo: `${r.kot_prefix ?? ''}${r.kot_number ?? ''}`,
    customerName: r.customer_name ?? '',
    amount: round(num(r.amount, 0)),
  }));
  return {
    ok: true,
    data,
    total: round(data.reduce((n, r) => n + r.amount, 0)),
  };
}

/**
 * Night settle: each assigned delivery KOT becomes its own bill.
 * Payment mode per order is CASH or CREDITCARD, same as SettlementScreen.Cash().
 */
export async function settleDeliveryBoyNight(pool, authStaff, body = {}) {
  const orders = Array.isArray(body.orders) ? body.orders : [];
  if (!orders.length) {
    const err = new Error('No orders to settle');
    err.status = 400;
    throw err;
  }
  const companyId = Number(authStaff.company_id);
  const stationId = num(body.stationId ?? authStaff.station_id, 0);
  const counterNo = num(body.counterNo, 1);
  const dp = await getCompanyDecimals(pool, companyId);
  const settled = [];
  const failed = [];
  let total = 0;
  for (const order of orders) {
    const kotId = num(order.kotMasterId ?? order.kotId, 0);
    const paymentMode = normalizePayMode(order.paymentMode ?? 'CASH');
    try {
      if (kotId < 1) throw Object.assign(new Error('KOT not found'), { status: 400 });
      const lines = await kotRepo.listKotDetailRows(pool, companyId, kotId);
      if (!lines.length) throw Object.assign(new Error('KOT has no items'), { status: 400 });
      const head = lines[0];
      const net = roundTo(num(head.amount, 0), dp);
      const out = await settleSale(pool, {
        kotId,
        stationId: stationId || num(head.station_id, 0),
        counterNo,
        customerId: head.customer_id,
        waiterId: head.waiter_id,
        tableId: head.table_id,
        areaId: head.area_id,
        noOfCustomer: head.nof_customer,
        subTotal: num(head.sub_total_m, 0),
        discountAmount: num(head.bill_discount, 0),
        tax1Amount: num(head.tax1_amount_m, 0),
        roundOffAdj: num(head.round_off_adj, 0),
        netAmount: net,
        paidAmount: net,
        paymentMode,
        remarks: head.remarks,
        items: lines,
      }, authStaff);
      total += net;
      settled.push({
        kotMasterId: kotId,
        kotNo: `${head.kot_prefix ?? ''}${head.kot_number ?? ''}`,
        billNo: out.billNo,
        customerName: head.customer_name ?? '',
        paymentMode,
        amount: net,
      });
    } catch (err) {
      failed.push({ kotMasterId: kotId, message: err.message || 'Could not settle' });
    }
  }
  const settledTotal = roundTo(total, dp);
  const message = failed.length
    ? `Settled ${settled.length} of ${orders.length}`
    : `Settled ${settledTotal.toFixed(dp)}`;
  return { ok: failed.length === 0, message, settled, failed, total: settledTotal };
}

function mapSaleChild(row, i = 0) {
  return {
    salesChildId: Number(row.sales_child_id),
    slNo: i + 1,
    productId: Number(row.product_id ?? 0),
    ProductID: Number(row.product_id ?? 0),
    qty: Number(row.qty ?? 0),
    Qty: Number(row.qty ?? 0),
    unitPrice: Number(row.unit_price ?? 0),
    UnitPrice: Number(row.unit_price ?? 0),
    discount: Number(row.discount_amount ?? 0),
    Discount: Number(row.discount_amount ?? 0),
    itemDisc: Number(row.discount_amount ?? 0),
    ItemDisc: Number(row.discount_amount ?? 0),
    subTotalC: Number(row.subtotal_amount ?? 0),
    SubTotalC: Number(row.subtotal_amount ?? 0),
    tax1AmountC: Number(row.tax_1_amount ?? 0),
    Tax1AmountC: Number(row.tax_1_amount ?? 0),
    tax1RateC: Number(row.tax_1_rate ?? 0),
    Tax1RateC: Number(row.tax_1_rate ?? 0),
    lineTotal: Number(row.line_total ?? 0),
    LineTotal: Number(row.line_total ?? 0),
    shortDescription: row.short_description ?? '',
    ShortDescription: row.short_description ?? '',
    groupId: Number(row.group_id ?? 0),
    GroupID: Number(row.group_id ?? 0),
    modifier: row.modifier ?? '',
    Modifier: row.modifier ?? '',
    barcode: row.barcode ?? row.bar_code ?? '',
    BarCode: row.barcode ?? row.bar_code ?? '',
  };
}

async function loadSaleChildren(pool, companyId, salesId) {
  const { rows } = await pool.query(
    `SELECT sales_child_id, product_id, short_description, group_id, qty, unit_price,
            discount_amount, subtotal_amount, tax_1_amount, tax_1_rate, line_total, modifier
       FROM ops.sales_child
      WHERE company_id = $1 AND sales_id = $2
      ORDER BY sales_child_id`,
    [companyId, salesId],
  );
  return rows.map((row, i) => mapSaleChild(row, i));
}

/** GET /api/pos/sales/by-bill/:billNo — Return keypad LoadSalesData. */
export async function getSaleByBillNo(pool, billNoRaw, query, authStaff) {
  const companyId = Number(authStaff.company_id);
  const billNo = Number(billNoRaw);
  if (!Number.isFinite(companyId) || companyId < 1) {
    const err = new Error('company_id required');
    err.status = 400;
    throw err;
  }
  if (!Number.isFinite(billNo) || billNo < 1) {
    return { ok: true, items: [] };
  }
  const stationId = num(authStaff.station_id ?? authStaff.branch_id ?? query.stationId, 0);
  const params = [companyId, billNo];
  let stationSql = '';
  if (stationId > 0) {
    stationSql = ' AND sm.station_id = $3';
    params.push(stationId);
  }
  let masters;
  try {
    const out = await pool.query(
      `SELECT sm.sales_id, sm.bill_no, sm.station_id, sm.payment_mode, sm.customer_id,
              sm.amount, sm.subtotal_amount, sm.discount_amount, sm.tax_1_amount, sm.paid_amount
         FROM ops.sales_master sm
        WHERE sm.company_id = $1
          AND sm.bill_no = $2
          AND COALESCE(UPPER(TRIM(sm.transaction_type)), '') NOT IN ('RETURN', 'SALES RETURN')
          ${stationSql}
        ORDER BY sm.sales_id DESC
        LIMIT 1`,
      params,
    );
    masters = out.rows;
  } catch (err) {
    if (err.code !== '42703') throw err;
    const out = await pool.query(
      `SELECT sm.sales_id, sm.bill_no, sm.station_id, sm.payment_mode, sm.customer_id,
              sm.amount, sm.subtotal_amount, sm.discount_amount, sm.tax_1_amount, sm.paid_amount
         FROM ops.sales_master sm
        WHERE sm.company_id = $1
          AND sm.bill_no = $2
          ${stationSql}
        ORDER BY sm.sales_id DESC
        LIMIT 1`,
      params,
    );
    masters = out.rows;
  }
  if (!masters.length) return { ok: true, items: [] };
  const m = masters[0];
  const items = await loadSaleChildren(pool, companyId, m.sales_id);
  return {
    ok: true,
    salesId: String(m.sales_id),
    billNo: String(m.bill_no),
    paymentMode: m.payment_mode ?? 'CASH',
    amount: Number(m.amount ?? 0),
    items,
  };
}

function isoDate(raw, fallback) {
  const s = String(raw ?? '').trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : fallback;
}

/** GET /api/pos/sales/reports/:kind — area, payment mode, or customer. */
export async function groupedSalesReport(pool, kind, query, authStaff) {
  const companyId = Number(authStaff.company_id);
  if (!Number.isFinite(companyId) || companyId < 1) {
    const err = new Error('company_id required');
    err.status = 400;
    throw err;
  }
  if (!['area', 'payment', 'customer'].includes(kind)) {
    const err = new Error('Unknown report');
    err.status = 400;
    throw err;
  }
  const today = new Date().toISOString().slice(0, 10);
  const dateFrom = isoDate(query.dateFrom ?? query.fromDate, today);
  const dateTo = isoDate(query.dateTo ?? query.toDate, today);
  const stationId = num(query.stationId ?? authStaff.station_id, 0);
  const areaId = num(query.areaId, 0);
  const closeNo = str(query.closeNo, 40);

  const nameExpr =
    kind === 'area'
      ? `COALESCE(NULLIF(TRIM(ar.area_name), ''), 'NO AREA')`
      : kind === 'payment'
        ? `COALESCE(NULLIF(UPPER(TRIM(sm.payment_mode)), ''), 'CASH')`
        : `COALESCE(NULLIF(TRIM(cu.customer_name), ''), 'CASH CUSTOMER')`;

  const params = [companyId];
  const where = ['sm.company_id = $1'];
  if (closeNo) {
    params.push(closeNo);
    where.push(`(
      TRIM(COALESCE(sm.counter_close_status, '')) = $${params.length}
      OR SPLIT_PART(TRIM(COALESCE(sm.counter_close_status, '')), '-', 2) = $${params.length}
    )`);
  } else {
    params.push(dateFrom, dateTo);
    where.push(`sm.bill_date::date BETWEEN $${params.length - 1}::date AND $${params.length}::date`);
  }
  if (stationId > 0) {
    params.push(stationId);
    where.push(`sm.station_id = $${params.length}`);
  }
  if (kind === 'area' && areaId > 0) {
    params.push(areaId);
    where.push(`sm.area_id = $${params.length}`);
  }

  const sign = `CASE WHEN UPPER(COALESCE(TRIM(sm.transaction_type), '')) IN ('RETURN', 'SALES RETURN', 'R') THEN -1 ELSE 1 END`;
  const sql = `
    SELECT ${nameExpr} AS name,
           COUNT(*)::int AS bill_count,
           COALESCE(SUM(COALESCE(sm.no_of_customers, 0) * (${sign})), 0) AS covers,
           COALESCE(SUM(COALESCE(sm.subtotal_amount, 0) * (${sign})), 0) AS subtotal,
           COALESCE(SUM(COALESCE(sm.discount_amount, 0) * (${sign})), 0) AS discount,
           COALESCE(SUM(COALESCE(sm.tax_1_amount, 0) * (${sign})), 0) AS tax,
           COALESCE(SUM(COALESCE(sm.amount, 0) * (${sign})), 0) AS net
      FROM ops.sales_master sm
      LEFT JOIN LATERAL (
        SELECT a.area_name
          FROM core.area_master a
         WHERE a.company_id = sm.company_id
           AND a.area_id = sm.area_id
         ORDER BY CASE WHEN a.branch_id = sm.branch_id THEN 0 ELSE 1 END
         LIMIT 1
      ) ar ON TRUE
      LEFT JOIN biz.customer_master cu
        ON cu.company_id = sm.company_id AND cu.customer_id = sm.customer_id
     WHERE ${where.join('\n       AND ')}
     GROUP BY 1
     ORDER BY net DESC, 1`;

  let rows;
  try {
    ({ rows } = await pool.query(sql, params));
  } catch (e) {
    if (e.code !== '42703') throw e;
    ({ rows } = await pool.query(sql.split(sign).join('1'), params));
  }

  return {
    rows: rows.map((r) => {
      const name = String(r.name ?? '');
      return {
        name,
        areaName: name,
        billCount: Number(r.bill_count) || 0,
        covers: Number(r.covers) || 0,
        subtotal: Number(r.subtotal) || 0,
        discount: Number(r.discount) || 0,
        tax: Number(r.tax) || 0,
        net: Number(r.net) || 0,
      };
    }),
  };
}

/** GET /api/pos/sales/viewer */
export async function listSalesViewer(pool, query, authStaff) {
  const companyId = Number(authStaff.company_id);
  if (!Number.isFinite(companyId) || companyId < 1) {
    const err = new Error('company_id required');
    err.status = 400;
    throw err;
  }
  const today = new Date().toISOString().slice(0, 10);
  const dateFrom = isoDate(query.dateFrom ?? query.fromDate, today);
  const dateTo = isoDate(query.dateTo ?? query.toDate, today);
  const stationId = num(authStaff.station_id ?? authStaff.branch_id ?? query.stationId, 0);
  const billNo = num(query.billNo, 0);
  const counterNo = num(query.counterNo, 1);
  const customerId = num(query.customerId, 0);
  const areaId = num(query.areaId, 0);
  const paymentMode = str(query.paymentMode, 50);

  const params = [companyId, dateFrom, dateTo];
  const extra = [];
  if (stationId > 0) {
    params.push(stationId);
    extra.push(`sm.station_id = $${params.length}`);
  }
  if (billNo > 0) {
    params.push(billNo);
    extra.push(`sm.bill_no = $${params.length}`);
  }
  if (counterNo > 0) {
    params.push(counterNo);
    extra.push(`sm.counter_no = $${params.length}`);
  }
  if (customerId > 0) {
    params.push(customerId);
    extra.push(`sm.customer_id = $${params.length}`);
  }
  if (areaId > 0) {
    params.push(areaId);
    extra.push(`sm.area_id = $${params.length}`);
  }
  if (paymentMode) {
    params.push(paymentMode);
    extra.push(`UPPER(COALESCE(sm.payment_mode, '')) = UPPER($${params.length})`);
  }
  const limit = Math.trunc(Math.min(Math.max(num(query.limit, 500), 1), 500));
  params.push(limit);
  const extraSql = extra.length ? ` AND ${extra.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT sm.sales_id, sm.bill_no, sm.counter_no, sm.bill_date, sm.bill_time,
            sm.payment_mode, sm.amount, sm.discount_amount, sm.taxable_amount,
            sm.customer_id, cu.customer_code, sm.prefix, sm.remarks, sm.post_status,
            sm.counter_close_status, cc.close_no AS counter_close_no,
            sm.tax_1_amount, sm.subtotal_amount, sm.created_by, sm.area_id,
            COALESCE(cu.customer_name, 'Walk-in') AS customer_name,
            COALESCE(wt.staff_name, '') AS waiter_name
       FROM ops.sales_master sm
       LEFT JOIN biz.customer_master cu
         ON cu.company_id = sm.company_id AND cu.customer_id = sm.customer_id
       LEFT JOIN ops.counter_close cc
         ON cc.company_id = sm.company_id
        AND cc.id = CASE WHEN sm.counter_close_status ~ '^[0-9]+$'
                         THEN sm.counter_close_status::bigint ELSE NULL END
       LEFT JOIN LATERAL (
         SELECT s.staff_name
           FROM core.staff_master s
          WHERE s.company_id = sm.company_id
            AND (s.id = sm.waiter_id OR s.staff_id = sm.waiter_id)
          ORDER BY CASE WHEN s.staff_id = sm.waiter_id THEN 0 ELSE 1 END
          LIMIT 1
       ) wt ON TRUE
      WHERE sm.company_id = $1
        AND sm.bill_date::date BETWEEN $2::date AND $3::date
        ${extraSql}
      ORDER BY sm.bill_date DESC, sm.sales_id DESC
      LIMIT $${params.length}`,
    params,
  );
  return {
    bills: rows.map((r) => ({
      salesId: String(r.sales_id),
      SalesID: String(r.sales_id),
      billNo: String(r.bill_no ?? ''),
      BillNo: String(r.bill_no ?? ''),
      counterNo: String(r.counter_no ?? ''),
      CounterNo: String(r.counter_no ?? ''),
      customerName: r.customer_name ?? 'Walk-in',
      CustomerName: r.customer_name ?? 'Walk-in',
      billDate: r.bill_date,
      BillDate: r.bill_date,
      billTime: r.bill_time ?? r.bill_date,
      BillTime: r.bill_time ?? r.bill_date,
      paymentMode: r.payment_mode ?? 'CASH',
      PaymentMode: r.payment_mode ?? 'CASH',
      deliveryBoy: r.waiter_name ?? '',
      amount: Number(r.amount ?? 0),
      billNoDisplay: String(r.bill_no ?? ''),
      customerId: r.customer_id != null ? Number(r.customer_id) : null,
      customerCode: r.customer_code ?? null,
      remarks: r.remarks?.trim() || null,
      counterCloseNo: r.counter_close_no ?? r.counter_close_status ?? 'PENDING',
      Amount: Number(r.subtotal_amount ?? r.amount ?? 0),
      discount: Number(r.discount_amount ?? 0),
      Discount: Number(r.discount_amount ?? 0),
      taxableAmount: Number(r.taxable_amount ?? 0),
      TaxableAmount: Number(r.taxable_amount ?? 0),
      tax1AmountM: Number(r.tax_1_amount ?? 0),
      Tax1AmountM: Number(r.tax_1_amount ?? 0),
      total: Number(r.amount ?? 0),
      Total: Number(r.amount ?? 0),
      cashierName: r.created_by ?? '',
      CashierName: r.created_by ?? '',
      postStatus: r.post_status ?? '',
      counterCloseStatus: r.counter_close_status ?? '',
    })),
  };
}

/** GET /api/pos/sales/viewer/:salesId */
export async function getSalesViewerBill(pool, salesIdRaw, query, authStaff) {
  const companyId = Number(authStaff.company_id);
  const salesId = Number(salesIdRaw);
  if (!Number.isFinite(companyId) || companyId < 1 || !Number.isFinite(salesId) || salesId < 1) {
    const err = new Error('salesId required');
    err.status = 400;
    throw err;
  }
  const receipt = await counterSalesService.getSalesViewerBill(authStaff, salesId);
  const { rows } = await pool.query(
    `SELECT sm.sales_id, sm.bill_no, sm.bill_date, sm.bill_time, sm.payment_mode,
            sm.counter_no, sm.credit_card_no, sm.amount, sm.paid_amount, sm.balance_paid,
            sm.discount_amount, sm.subtotal_amount, sm.tax_1_amount, sm.created_by, sm.table_id,
            COALESCE(cu.customer_name, 'Walk-in') AS customer_name,
            COALESCE(wt.staff_name, '') AS waiter_name
       FROM ops.sales_master sm
       LEFT JOIN biz.customer_master cu
         ON cu.company_id = sm.company_id AND cu.customer_id = sm.customer_id
       LEFT JOIN LATERAL (
         SELECT s.staff_name
           FROM core.staff_master s
          WHERE s.company_id = sm.company_id
            AND (s.id = sm.waiter_id OR s.staff_id = sm.waiter_id)
          ORDER BY CASE WHEN s.staff_id = sm.waiter_id THEN 0 ELSE 1 END
          LIMIT 1
       ) wt ON TRUE
      WHERE sm.company_id = $1 AND sm.sales_id = $2
      LIMIT 1`,
    [companyId, salesId],
  );
  if (!rows.length) {
    const err = new Error('Bill not found');
    err.status = 404;
    throw err;
  }
  const m = rows[0];
  const items = await loadSaleChildren(pool, companyId, m.sales_id);
  const receiptItems = new Map(receipt.items.map((item) => [Number(item.salesChildId), item]));
  return {
    ...receipt,
    salesId: String(m.sales_id),
    billNo: String(m.bill_no ?? ''),
    billDate: m.bill_date,
    billTime: m.bill_time ?? m.bill_date,
    paymentMode: m.payment_mode ?? 'CASH',
    customerName: m.customer_name ?? 'Walk-in',
    cashierName: m.created_by ?? '',
    waiterName: m.waiter_name ?? '',
    counterNo: String(m.counter_no ?? ''),
    creditCardNo: m.credit_card_no ?? '',
    tableName: m.table_id != null ? String(m.table_id) : '',
    subTotal: Number(m.subtotal_amount ?? 0),
    discountAmount: Number(m.discount_amount ?? 0),
    tax1Amount: Number(m.tax_1_amount ?? 0),
    amount: Number(m.amount ?? 0),
    paidAmount: Number(m.paid_amount ?? 0),
    balancePaid: Number(m.balance_paid ?? 0),
    items: items.map((item) => {
      const receiptItem = receiptItems.get(item.salesChildId);
      return {
        ...item, ...receiptItem,
        BarCode: item.BarCode || receiptItem?.productCode || '',
        barcode: item.barcode || receiptItem?.productCode || '',
      };
    }),
  };
}

/**
 * GET /api/pos/sales/reports/area-wise — RptAreaWise. One row per dining area
 * for this station's restaurant bills, by date range or one counter close no.
 * Returns are excluded, same as the sales viewer.
 */
export async function areaWiseReport(pool, query, authStaff) {
  const companyId = Number(authStaff.company_id);
  if (!Number.isFinite(companyId) || companyId < 1) {
    const err = new Error('company_id required');
    err.status = 400;
    throw err;
  }
  const today = new Date().toISOString().slice(0, 10);
  const stationId = num(authStaff.station_id ?? authStaff.branch_id ?? query.stationId, 0);
  // Close no is stored as "S<station>-<n>"; the till types just <n>.
  const rawClose = str(query.closeNo, 30);
  const closeNo = /^\d+$/.test(rawClose) && stationId > 0 ? `S${stationId}-${Number(rawClose)}` : rawClose;
  const areaId = num(query.areaId, 0);

  const params = [companyId];
  const extra = [];
  if (closeNo) {
    params.push(closeNo);
    extra.push(`sm.counter_close_status = $${params.length}`);
  } else {
    params.push(isoDate(query.dateFrom, today), isoDate(query.dateTo, today));
    extra.push(`sm.bill_date::date BETWEEN $${params.length - 1}::date AND $${params.length}::date`);
  }
  if (stationId > 0) {
    params.push(stationId);
    extra.push(`sm.station_id = $${params.length}`);
  }
  if (areaId > 0) {
    params.push(areaId);
    extra.push(`sm.area_id = $${params.length}`);
  }

  const { rows } = await pool.query(
    `SELECT sm.area_id,
            COALESCE(NULLIF(TRIM(am.area_name), ''), 'NO AREA') AS area_name,
            COUNT(*)::int AS bill_count,
            COALESCE(SUM(sm.no_of_customers), 0)::int AS covers,
            COALESCE(SUM(sm.subtotal_amount), 0)::float8 AS subtotal,
            COALESCE(SUM(sm.discount_amount), 0)::float8 AS discount,
            COALESCE(SUM(COALESCE(sm.tax_1_amount, 0) + COALESCE(sm.tax_2_amount, 0) + COALESCE(sm.tax_3_amount, 0)), 0)::float8 AS tax,
            COALESCE(SUM(sm.amount), 0)::float8 AS net
       FROM ops.sales_master sm
       LEFT JOIN LATERAL (
         SELECT a.area_name FROM core.area_master a
          WHERE a.company_id = sm.company_id AND a.area_id = sm.area_id
          ORDER BY (a.branch_id = sm.station_id) DESC
          LIMIT 1
       ) am ON TRUE
      WHERE sm.company_id = $1
        AND sm.entry_source = 'RESTAURANT-POS'
        AND COALESCE(UPPER(TRIM(sm.transaction_type)), '') NOT IN ('RETURN', 'R', 'SALES RETURN')
        AND ${extra.join(' AND ')}
      GROUP BY sm.area_id, am.area_name
      ORDER BY net DESC, area_name`,
    params,
  );
  const r3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;
  return {
    ok: true,
    rows: rows.map((r) => ({
      areaId: r.area_id != null ? Number(r.area_id) : null,
      areaName: r.area_name,
      billCount: r.bill_count,
      covers: r.covers,
      subtotal: r3(r.subtotal),
      discount: r3(r.discount),
      tax: r3(r.tax),
      net: r3(r.net),
    })),
  };
}
