import {
  PM,
  isCreditCardBillMode,
} from '../utils/paymentModes.js';

/** Next hold_no per company */
export async function getNextHoldNo(client, companyId) {
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(CASE WHEN hold_no ~ '^[0-9]+$' THEN hold_no::bigint ELSE 0 END), 0) + 1 AS next_hold
     FROM ops.sales_master
     WHERE company_id = $1`,
    [companyId],
  );
  return Number(rows[0].next_hold);
}

/** Next sequential sales_id (= bill_no) per company — call inside a transaction with FOR UPDATE */
export async function getNextSalesId(client, companyId) {
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(sales_id), 0) + 1 AS next_id
     FROM ops.sales_master
     WHERE company_id = $1`,
    [companyId],
  );
  return Number(rows[0].next_id);
}

/** Next N sequential sales_child_ids per company */
export async function getNextSalesChildIdBase(client, companyId, count) {
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(sales_child_id), 0) + 1 AS base
     FROM ops.sales_child
     WHERE company_id = $1`,
    [companyId],
  );
  return Number(rows[0].base);
}

/** Outstanding on sales_master — only CREDIT (or multipay credit portion); cash/card = 0. */
export function resolveSalesOutstandingBalance(m) {
  const mode = String(m.paymentMode ?? '').trim().toUpperCase().replace(/\s+/g, '');
  const net = Number(m.netAmount ?? 0);
  if (mode === 'CREDIT') return net > 0 ? net : 0;
  if (mode === 'MULTIPAYMENT' || mode === 'MULTIPAY') {
    const credit = m.creditAmount != null ? Number(m.creditAmount) : 0;
    return credit > 0 ? credit : 0;
  }
  return 0;
}

export async function insertSalesMaster(client, m) {
  const txType = m.transactionType ?? 'SALE';
  const paid = Number(m.paidAmount ?? 0);
  const net = Number(m.netAmount ?? 0);
  // Tendered cash above the bill is change handed back, not takings: record the bill amount.
  const settled = Math.min(paid, net);
  const cashAmt   = m.cashAmount   != null ? Number(m.cashAmount)   : (m.paymentMode === 'CASH'   ? settled : 0);
  const creditAmt = m.creditAmount != null ? Number(m.creditAmount) : (m.paymentMode === 'CREDIT' ? net : 0);
  const cardAmt   = m.cardAmount   != null ? Number(m.cardAmount)   : (isCreditCardBillMode(m.paymentMode) ? settled : 0);
  const osBal = resolveSalesOutstandingBalance(m);
  const stationId = m.stationId ?? m.branchId;
  try {
    await client.query(
      `INSERT INTO ops.sales_master (
         company_id, sales_id, branch_id, counter_no, bill_no, bill_date, bill_time,
         customer_id, payment_mode,
         subtotal_amount, discount_amount, taxable_amount,
         tax_1_amount, tax_1_rate,
         round_off_adjustment, amount,
         paid_amount, balance_paid,
         cash_amount, credit_amount, credit_card_amount,
         outstanding_balance,
         staff_id, post_status, transaction_type, entry_source,
         prefix, created_by, counter_close_status, remarks, station_id
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,
         $8,$9,
         $10,$11,$12,
         $13,$14,
         $15,$16,
         $17,$18,
         $19,$20,$21,
         $22,
         $23,'POSTED',$24,'COUNTER-POS',
         $25,$26,'PENDING',$27,$28
       )`,
      [
        m.companyId, m.salesId, m.branchId, m.counterNo, m.salesId, m.billDate, m.billDate,
        m.customerId ?? null, m.paymentMode,
        m.subTotal, m.discountAmt, m.taxableAmt,
        m.taxAmt, m.taxRate,
        m.roundOff, net,
        paid, Number(m.balanceAmount ?? paid - net),
        cashAmt,
        creditAmt,
        cardAmt,
        osBal,
        m.staffId, txType, m.prefix ?? 'B-', String(m.staffId), m.remarks ?? null, stationId,
      ],
    );
  } catch (e) {
    if (e.code !== '42703') throw e;
    await client.query(
      `INSERT INTO ops.sales_master (
         company_id, sales_id, branch_id, counter_no, bill_no, bill_date, bill_time,
         customer_id, payment_mode,
         subtotal_amount, discount_amount, taxable_amount,
         tax_1_amount, tax_1_rate,
         round_off_adjustment, amount,
         paid_amount, balance_paid,
         cash_amount, credit_amount, credit_card_amount,
         staff_id, post_status, transaction_type, entry_source,
         prefix, created_by, counter_close_status
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,
         $8,$9,
         $10,$11,$12,
         $13,$14,
         $15,$16,
         $17,$18,
         $19,$20,$21,
         $22,'POSTED',$23,'COUNTER-POS',
         $24,$25,'PENDING'
       )`,
      [
        m.companyId, m.salesId, m.branchId, m.counterNo, m.salesId, m.billDate, m.billDate,
        m.customerId ?? null, m.paymentMode,
        m.subTotal, m.discountAmt, m.taxableAmt,
        m.taxAmt, m.taxRate,
        m.roundOff, net,
        paid, Number(m.balanceAmount ?? paid - net),
        cashAmt,
        creditAmt,
        cardAmt,
        m.staffId, txType, m.prefix ?? 'B-', String(m.staffId),
      ],
    );
  }
}

/** Resolve a product_master id for a sale line (direct product or group-only POS line). */
async function resolveSalesChildProductId(client, companyId, { productId, groupId }, groupCache) {
  if (productId != null) {
    const { rows } = await client.query(
      `SELECT product_id
         FROM core.product_master
        WHERE company_id = $1 AND product_id = $2
        LIMIT 1`,
      [companyId, productId],
    );
    if (rows[0]) return Number(rows[0].product_id);

    const e = new Error(`Product #${productId} is not in product master — remove the line and scan again`);
    e.status = 400;
    throw e;
  }

  if (groupId == null) {
    const e = new Error('Sale lines require a product');
    e.status = 400;
    throw e;
  }

  if (groupCache.has(groupId)) {
    const cached = groupCache.get(groupId);
    if (cached) return cached;
    const e = new Error(`Group #${groupId} has no active products — add a product to the group or pick an item from search`);
    e.status = 400;
    throw e;
  }

  const { rows } = await client.query(
    `SELECT product_id
       FROM core.product_master
      WHERE company_id = $1
        AND group_id = $2
        AND (record_status IS NULL OR UPPER(TRIM(record_status)) = 'ACTIVE')
      ORDER BY product_id
      LIMIT 1`,
    [companyId, groupId],
  );
  const resolved = rows[0] ? Number(rows[0].product_id) : null;
  groupCache.set(groupId, resolved);
  if (resolved) return resolved;

  const e = new Error(`Group #${groupId} has no active products — add a product to the group or pick an item from search`);
  e.status = 400;
  throw e;
}

export async function insertSalesChildren(client, companyId, salesId, branchId, items, childIdBase, staffId, stationId = null) {
  const groupProductCache = new Map();
  const stnId = stationId ?? branchId;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const childId = childIdBase + i;
    const qty = Number(it.qty);
    const unitPrice = Number(it.unitPrice);
    const vatAmt = Number(it.vatAmt ?? 0);
    const lineTotal = Number(it.lineTotal ?? qty * unitPrice + vatAmt);
    const lineSub = Number.isFinite(lineTotal - vatAmt) ? lineTotal - vatAmt : qty * unitPrice;
    const lineDiscount = Number(it.discountAmt ?? it.discount_amount ?? 0);
    const rawProductId = it.productId ?? it.product_id;
    const productId = rawProductId != null && Number(rawProductId) > 0
      ? Number(rawProductId)
      : null;
    const rawGroupId = it.groupId ?? it.group_id;
    const groupId = rawGroupId != null && Number(rawGroupId) > 0
      ? Number(rawGroupId)
      : null;

    if (productId == null && groupId == null) {
      const e = new Error('Return/sale lines require a product');
      e.status = 400;
      throw e;
    }

    const effectiveProductId = await resolveSalesChildProductId(
      client, companyId, { productId, groupId }, groupProductCache,
    );
    const desc = String(
      it.description ?? it.short_description ?? it.shortDescription ?? 'Item',
    ).slice(0, 50);
    const productCode = it.productCode ?? it.product_code ?? null;

    await client.query(
      `INSERT INTO ops.sales_child (
         company_id, sales_child_id, sales_id, branch_id, station_id,
         product_id, product_code, short_description, group_id,
         qty, unit_price, unit_cost, discount_amount,
         subtotal_amount, tax_1_amount, tax_1_rate, line_total,
         post_status, created_by
       ) VALUES (
         $1,$2,$3,$4,$5,
         $6,$7,$8,$9,
         $10,$11,$12,$13,
         $14,$15,$16,$17,
         'POSTED',$18
       )`,
      [
        companyId, childId, salesId, branchId, stnId,
        effectiveProductId, productCode, desc, groupId,
        qty, unitPrice, unitPrice, lineDiscount,
        lineSub,
        vatAmt, it.vatPer ?? it.tax_1_rate ?? 0,
        lineTotal,
        String(staffId),
      ],
    );
  }
}

/** Insert a pending bill (hold or delivery) — post_status HOLD until settled/saved. */
export async function insertPendingMaster(client, m) {
  const txType = m.transactionType ?? 'SALE';
  const holdStatus = String(m.holdStatus ?? 'HOLD').toUpperCase();
  const net = Number(m.netAmount ?? 0);
  const deliveryTime = m.deliveryTime ? new Date(m.deliveryTime) : null;
  const stationId = m.stationId ?? m.branchId;
  const baseParams = [
    m.companyId, m.salesId, m.branchId, m.counterNo, m.salesId, m.billDate, m.billDate,
    m.customerId ?? null, m.paymentMode ?? (holdStatus === 'DELIVERY' ? 'PENDING' : 'CASH'),
    m.subTotal ?? 0, m.discountAmt ?? 0, m.taxableAmt ?? 0,
    m.taxAmt ?? 0, m.taxRate ?? 0,
    m.roundOff ?? 0, net,
    0, 0,
    0, 0, 0,
    m.staffId, String(m.holdNo), txType, m.prefix ?? 'B-', String(m.staffId), stationId,
  ];
  const remarks = m.remarks ?? null;

  const tryInsert = async (withDeliveryTime, withRemarks) => {
    const cols = [
      'company_id', 'sales_id', 'branch_id', 'counter_no', 'bill_no', 'bill_date', 'bill_time',
      'customer_id', 'payment_mode',
      'subtotal_amount', 'discount_amount', 'taxable_amount',
      'tax_1_amount', 'tax_1_rate',
      'round_off_adjustment', 'amount',
      'paid_amount', 'balance_paid',
      'cash_amount', 'credit_amount', 'credit_card_amount',
      'staff_id', 'post_status', 'hold_status', 'hold_no',
      'transaction_type', 'entry_source', 'prefix', 'created_by', 'station_id',
    ];
    const vals = [
      '$1,$2,$3,$4,$5,$6,$7',
      '$8,$9',
      '$10,$11,$12',
      '$13,$14',
      '$15,$16',
      '$17,$18',
      '$19,$20,$21',
      `$22,'HOLD','${holdStatus}',$23`,
      `$24,'COUNTER-POS',$25,$26,$27`,
    ];
    const params = [...baseParams];
    if (withRemarks) {
      cols.push('remarks');
      vals.push(`$${params.length + 1}`);
      params.push(remarks);
    }
    if (withDeliveryTime) {
      cols.push('delivery_time');
      vals.push(`$${params.length + 1}`);
      params.push(deliveryTime);
    }
    await client.query(
      `INSERT INTO ops.sales_master (${cols.join(', ')}) VALUES (${vals.join(', ')})`,
      params,
    );
  };

  try {
    await tryInsert(true, true);
  } catch (e) {
    if (e.code !== '42703') throw e;
    try {
      await tryInsert(false, true);
    } catch (e2) {
      if (e2.code !== '42703') throw e2;
      await tryInsert(false, false);
    }
  }
}

export async function insertHoldMaster(client, m) {
  return insertPendingMaster(client, { ...m, holdStatus: 'HOLD' });
}

export async function insertDeliveryMaster(client, m) {
  return insertPendingMaster(client, { ...m, holdStatus: 'DELIVERY', paymentMode: m.paymentMode ?? 'PENDING' });
}

/** List all active held bills for company */
export async function getHeldBills(pool, companyId, stationId) {
  const { rows } = await pool.query(
    `SELECT sm.sales_id, sm.hold_no, sm.bill_date, sm.customer_id,
            sm.amount, sm.payment_mode, sm.staff_id, sm.remarks,
            cm.customer_code, cm.customer_name,
            cm.payment_mode AS customer_payment_mode,
            cm.credit_balance,
            st.staff_name, st.staff_code,
            COUNT(sc.id) AS item_count
     FROM ops.sales_master sm
     LEFT JOIN ops.sales_child  sc ON sc.sales_id  = sm.sales_id  AND sc.company_id = sm.company_id
     LEFT JOIN biz.customer_master cm ON cm.customer_id = sm.customer_id AND cm.company_id = sm.company_id
     LEFT JOIN core.staff_master   st ON st.staff_id    = sm.staff_id    AND st.company_id = sm.company_id
     WHERE sm.company_id = $1 AND sm.station_id = $2
       AND sm.hold_status = 'HOLD' AND COALESCE(sm.record_status,'') <> 'CANCELLED'
     GROUP BY sm.sales_id, sm.hold_no, sm.bill_date, sm.customer_id,
              sm.amount, sm.payment_mode, sm.staff_id, sm.remarks,
              cm.customer_code, cm.customer_name, cm.payment_mode, cm.credit_balance,
              st.staff_name, st.staff_code
     ORDER BY sm.hold_no::bigint`,
    [companyId, stationId],
  );
  return rows;
}

/** Get line items for a single held bill */
export async function getHeldBillItems(pool, companyId, salesId) {
  const { rows } = await pool.query(
    `SELECT sc.sales_child_id, sc.product_id, sc.product_code, sc.group_id,
            sc.short_description, sc.qty, sc.unit_price, sc.discount_amount,
            sc.subtotal_amount, sc.tax_1_amount, sc.tax_1_rate, sc.line_total,
            sc.modifier, COALESCE(pm.description_arabic, gm.group_description_arabic) AS description_arabic
     FROM ops.sales_child sc
     JOIN ops.sales_master sm ON sm.sales_id = sc.sales_id AND sm.company_id = sc.company_id
     LEFT JOIN core.product_master pm
       ON pm.company_id = sc.company_id AND pm.product_id = sc.product_id
     LEFT JOIN biz.group_master gm
       ON gm.company_id = sc.company_id AND gm.group_id = sc.group_id
     WHERE sc.company_id = $1 AND sc.sales_id = $2
       AND sm.hold_status = 'HOLD'`,
    [companyId, salesId],
  );
  return rows;
}

/** Cancel a held bill (soft delete) */
export async function cancelHoldBill(pool, companyId, salesId) {
  const { rowCount } = await pool.query(
    `UPDATE ops.sales_master
     SET hold_status = 'CANCELLED', record_status = 'CANCELLED', modified_at = NOW()
     WHERE company_id = $1 AND sales_id = $2 AND hold_status = 'HOLD'`,
    [companyId, salesId],
  );
  return rowCount;
}

/** Hard-delete pending master + children when bill is finalized */
export async function deleteHoldBill(client, companyId, salesId) {
  await client.query(
    `DELETE FROM ops.sales_child WHERE company_id = $1 AND sales_id = $2`,
    [companyId, salesId],
  );
  await client.query(
    `DELETE FROM ops.sales_master
     WHERE company_id = $1 AND sales_id = $2
       AND UPPER(COALESCE(hold_status, '')) IN ('HOLD', 'DELIVERY')`,
    [companyId, salesId],
  );
}

/** List active delivery bills */
export async function getDeliveryBills(pool, companyId, stationId) {
  const { rows } = await pool.query(
    `SELECT sm.sales_id, sm.hold_no, sm.bill_date, sm.delivery_time, sm.customer_id,
            sm.amount, sm.payment_mode, sm.staff_id, sm.remarks,
            cm.customer_code, cm.customer_name, cm.mobile_no,
            cm.payment_mode AS customer_payment_mode,
            cm.credit_balance,
            st.staff_name, st.staff_code,
            COUNT(sc.id) AS item_count
     FROM ops.sales_master sm
     LEFT JOIN ops.sales_child sc ON sc.sales_id = sm.sales_id AND sc.company_id = sm.company_id
     LEFT JOIN biz.customer_master cm ON cm.customer_id = sm.customer_id AND cm.company_id = sm.company_id
     LEFT JOIN core.staff_master st ON st.staff_id = sm.staff_id AND st.company_id = sm.company_id
     WHERE sm.company_id = $1 AND sm.station_id = $2
       AND sm.hold_status = 'DELIVERY' AND COALESCE(sm.record_status, '') <> 'CANCELLED'
     GROUP BY sm.sales_id, sm.hold_no, sm.bill_date, sm.delivery_time, sm.customer_id,
              sm.amount, sm.payment_mode, sm.staff_id, sm.remarks,
              cm.customer_code, cm.customer_name, cm.mobile_no, cm.payment_mode, cm.credit_balance,
              st.staff_name, st.staff_code
     ORDER BY sm.delivery_time NULLS LAST, sm.hold_no::bigint`,
    [companyId, stationId],
  );
  return rows;
}

/** Line items for a delivery bill */
export async function getDeliveryBillItems(db, companyId, salesId) {
  const { rows } = await db.query(
    `SELECT sc.sales_child_id, sc.product_id, sc.product_code, sc.group_id,
            sc.short_description, sc.qty, sc.unit_price, sc.discount_amount,
            sc.subtotal_amount, sc.tax_1_amount, sc.tax_1_rate, sc.line_total,
            sc.modifier, COALESCE(pm.description_arabic, gm.group_description_arabic) AS description_arabic
     FROM ops.sales_child sc
     JOIN ops.sales_master sm ON sm.sales_id = sc.sales_id AND sm.company_id = sc.company_id
     LEFT JOIN core.product_master pm
       ON pm.company_id = sc.company_id AND pm.product_id = sc.product_id
     LEFT JOIN biz.group_master gm
       ON gm.company_id = sc.company_id AND gm.group_id = sc.group_id
     WHERE sc.company_id = $1 AND sc.sales_id = $2
       AND sm.hold_status = 'DELIVERY'`,
    [companyId, salesId],
  );
  return rows;
}

/** Cancel a delivery bill */
export async function cancelDeliveryBill(pool, companyId, salesId) {
  const { rowCount } = await pool.query(
    `UPDATE ops.sales_master
     SET hold_status = 'CANCELLED', record_status = 'CANCELLED', modified_at = NOW()
     WHERE company_id = $1 AND sales_id = $2 AND hold_status = 'DELIVERY'`,
    [companyId, salesId],
  );
  return rowCount;
}

/** Post a delivery bill after payment collection — becomes a posted invoice */
export async function settleDeliveryMaster(client, m) {
  const net = Number(m.netAmount ?? 0);
  const paid = Number(m.paidAmount ?? net);
  const balance = Number(m.balanceAmount ?? paid - net);
  const mode = String(m.paymentMode ?? PM.CREDITCARD).toUpperCase();
  const cashAmt = m.cashAmount != null ? Number(m.cashAmount) : (mode === 'CASH' ? paid : 0);
  const cardAmt = m.cardAmount != null
    ? Number(m.cardAmount)
    : (isCreditCardBillMode(mode) ? paid : 0);
  const creditAmt = m.creditAmount != null ? Number(m.creditAmount) : (mode === 'CREDIT' ? net : 0);
  const osBal = resolveSalesOutstandingBalance({
    paymentMode: mode,
    netAmount: net,
    creditAmount: creditAmt,
  });

  const runUpdate = (sql) => client.query(sql, [
    m.companyId, m.salesId, mode, paid, balance, cashAmt, cardAmt, creditAmt, osBal,
  ]);

  const baseSet = `
     SET post_status = 'POSTED',
         hold_status = 'SETTLED',
         bill_date = NOW(),
         bill_time = NOW(),
         payment_mode = $3,
         paid_amount = $4,
         balance_paid = $5,
         cash_amount = $6,
         credit_card_amount = $7,
         credit_amount = $8,
         outstanding_balance = $9`;

  try {
    const { rowCount } = await runUpdate(
      `UPDATE ops.sales_master${baseSet}, modified_at = NOW()
       WHERE company_id = $1 AND sales_id = $2 AND hold_status = 'DELIVERY'`,
    );
    return rowCount;
  } catch (e) {
    if (e.code !== '42703') throw e;
    const { rowCount } = await runUpdate(
      `UPDATE ops.sales_master${baseSet}
       WHERE company_id = $1 AND sales_id = $2 AND hold_status = 'DELIVERY'`,
    );
    return rowCount;
  }
}

/** Staff-wise sales totals for a counter with optional date range */
export async function getStaffWiseSales(pool, { companyId, stationId, counterNo, dateFrom, dateTo }) {
  const { rows } = await pool.query(
    `SELECT
       sm.staff_id,
       s.staff_name,
       COUNT(*)  FILTER (WHERE sm.amount > 0 AND NOT sm.is_return)::INT                  AS bill_count,
       COUNT(*)  FILTER (WHERE sm.amount > 0 AND sm.is_return)::INT                      AS return_count,
       -- gross = before bill discount / round off; amount is the net bill total
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND NOT sm.is_return THEN sm.amount + sm.discount_amount - sm.round_off_adjustment ELSE 0 END), 0) AS gross_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND NOT sm.is_return THEN sm.discount_amount     ELSE 0 END), 0)  AS total_discount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND NOT sm.is_return THEN sm.round_off_adjustment ELSE 0 END), 0) AS total_round_off,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND NOT sm.is_return THEN sm.amount ELSE 0 END), 0) AS sales_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND sm.is_return THEN sm.amount ELSE 0 END), 0)     AS return_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 THEN sm.sign * sm.amount ELSE 0 END), 0)             AS net_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 THEN sm.sign * sm.cash_amt   ELSE 0 END), 0) AS total_cash,
       COALESCE(SUM(CASE WHEN sm.amount > 0 THEN sm.sign * sm.card_amt   ELSE 0 END), 0) AS total_card,
       COALESCE(SUM(CASE WHEN sm.amount > 0 THEN sm.sign * sm.credit_amt ELSE 0 END), 0) AS total_credit
     FROM (
       SELECT x.*,
              (COALESCE(x.transaction_type, '') = 'RETURN') AS is_return,
              CASE WHEN COALESCE(x.transaction_type, '') = 'RETURN' THEN -1 ELSE 1 END AS sign,
              CASE WHEN UPPER(COALESCE(x.payment_mode, '')) = 'CASH' THEN x.amount
                   WHEN UPPER(COALESCE(x.payment_mode, '')) IN ('MULTIPAYMENT', 'MULTI') THEN COALESCE(x.cash_amount, 0)
                   ELSE 0 END AS cash_amt,
              CASE WHEN UPPER(COALESCE(x.payment_mode, '')) IN ('CARD', 'CREDITCARD', 'CREDIT CARD') THEN x.amount
                   WHEN UPPER(COALESCE(x.payment_mode, '')) IN ('MULTIPAYMENT', 'MULTI') THEN COALESCE(x.credit_card_amount, 0)
                   ELSE 0 END AS card_amt,
              CASE WHEN UPPER(COALESCE(x.payment_mode, '')) = 'CREDIT' THEN x.amount
                   WHEN UPPER(COALESCE(x.payment_mode, '')) IN ('MULTIPAYMENT', 'MULTI') THEN COALESCE(x.credit_amount, 0)
                   ELSE 0 END AS credit_amt
         FROM ops.sales_master x
     ) sm
     LEFT JOIN core.staff_master s ON s.staff_id = sm.staff_id AND s.company_id = sm.company_id
     WHERE sm.company_id  = $1
       AND sm.station_id  = $2
       AND sm.counter_no  = $3
       AND sm.post_status = 'POSTED'
       AND COALESCE(sm.hold_status, '') NOT IN ('HOLD', 'DELIVERY', 'CANCELLED')
       AND sm.bill_date::date >= $4::date
       AND sm.bill_date::date <= $5::date
     GROUP BY sm.staff_id, s.staff_name
     ORDER BY net_amount DESC`,
    [companyId, stationId, counterNo, dateFrom, dateTo],
  );
  return rows;
}

export async function insertPaymentSplit(client, m) {
  const tip = Number(m.tipAmount ?? 0);
  const ref = m.refNo != null ? String(m.refNo).trim() : '';
  const cardTypeId = m.creditCardTypeId != null && Number.isFinite(Number(m.creditCardTypeId))
    ? Number(m.creditCardTypeId)
    : null;
  try {
    await client.query(
      `INSERT INTO ops.sales_payment_split (
         company_id, sales_id, branch_id, counter_id,
         payer_no, pay_mode, bill_amount, tip_amount, ref_no,
         staff_id, pay_date, is_cancelled, credit_card_type_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,false,$12)`,
      [
        m.companyId, m.salesId, m.branchId, m.counterNo,
        m.payerNo ?? 1,
        m.payMode ?? m.paymentMode,
        m.billAmount ?? m.netAmount,
        tip,
        ref || null,
        m.staffId, m.billDate,
        cardTypeId,
      ],
    );
  } catch (e) {
    if (e.code !== '42703') throw e;
    await client.query(
      `INSERT INTO ops.sales_payment_split (
         company_id, sales_id, branch_id, counter_id,
         payer_no, pay_mode, bill_amount, staff_id, pay_date
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        m.companyId, m.salesId, m.branchId, m.counterNo,
        m.payerNo ?? 1,
        m.payMode ?? m.paymentMode,
        m.billAmount ?? m.netAmount,
        m.staffId, m.billDate,
      ],
    );
  }
}

export async function insertPaymentSplits(client, args) {
  const { companyId, salesId, branchId, counterNo, staffId, billDate, splits } = args;
  for (let i = 0; i < (splits ?? []).length; i++) {
    const s = splits[i];
    await insertPaymentSplit(client, {
      companyId,
      salesId,
      branchId,
      counterNo,
      staffId,
      billDate,
      payerNo: i + 1,
      payMode: s.payMode,
      billAmount: s.amount,
      tipAmount: s.tip ?? 0,
      refNo: s.refNo ?? null,
      creditCardTypeId: s.creditCardTypeId ?? null,
    });
  }
}

/** Posted sales list for counter sales viewer (date + optional customer filter). */
export async function listPostedSales(pool, {
  companyId, stationId, counterNo, dateFrom, dateTo, customerId, limit,
}) {
  const lim = Math.min(Math.max(Number(limit) || 300, 1), 500);
  const params = [companyId, stationId, counterNo, dateFrom, dateTo];
  let customerClause = '';
  if (customerId != null && Number.isFinite(Number(customerId))) {
    params.push(Number(customerId));
    customerClause = ` AND sm.customer_id = $${params.length}`;
  }
  params.push(lim);

  const { rows } = await pool.query(
    `SELECT
       sm.sales_id,
       sm.bill_no,
       sm.bill_date,
       sm.bill_time,
       sm.payment_mode,
       sm.amount,
       sm.prefix,
       sm.remarks,
       sm.counter_close_status,
       sm.transaction_type,
       sm.post_status,
       sm.cash_amount,
       sm.credit_card_amount,
       sm.credit_amount,
       cm.customer_id,
       cm.customer_code,
       cm.customer_name,
       cc.close_no AS counter_close_no
     FROM ops.sales_master sm
     LEFT JOIN biz.customer_master cm
       ON cm.company_id = sm.company_id AND cm.customer_id = sm.customer_id
     LEFT JOIN ops.counter_close cc
       ON cc.company_id = sm.company_id
      AND cc.id = CASE
            WHEN sm.counter_close_status ~ '^[0-9]+$' THEN sm.counter_close_status::bigint
            ELSE NULL
          END
     WHERE sm.company_id = $1
       AND sm.station_id = $2
       AND sm.counter_no = $3
       AND sm.post_status IN ('POSTED', 'CANCELLED')
       AND COALESCE(sm.hold_status, '') NOT IN ('HOLD', 'DELIVERY', 'CANCELLED')
       AND sm.bill_date::date >= $4::date
       AND sm.bill_date::date <= $5::date
       ${customerClause}
     ORDER BY sm.bill_date DESC, sm.sales_id DESC
     LIMIT $${params.length}`,
    params,
  );
  return rows;
}

/** Single posted bill header + line items for sales viewer detail. stationId null = any counter. */
export async function getPostedBillDetail(pool, companyId, stationId, salesId) {
  const { rows: masters } = await pool.query(
    `SELECT
       sm.sales_id,
       sm.bill_no,
       sm.bill_date,
       sm.bill_time,
       sm.payment_mode,
       sm.counter_no,
       sm.subtotal_amount,
       sm.discount_amount,
       sm.taxable_amount,
       sm.tax_1_amount,
       sm.tax_1_rate,
       sm.round_off_adjustment,
       sm.amount,
       sm.paid_amount,
       sm.balance_paid,
       sm.cash_amount,
       sm.credit_amount,
       sm.credit_card_amount,
       sm.outstanding_balance,
       sm.prefix,
       sm.remarks,
       sm.transaction_type,
       sm.counter_close_status,
       sm.post_status,
       sm.staff_id AS bill_staff_id,
       sm.station_id,
       sm.branch_id,
       cm.customer_id,
       cm.customer_code,
       cm.customer_name,
       cm.address AS customer_address,
       cm.customer_tax_reg_no,
       cm.mobile_no AS customer_mobile,
       cm.telephone AS customer_telephone,
       st.staff_name,
       co.company_name,
       co.company_address,
       co.phone AS company_phone,
       br.branch_name,
       stn.station_name,
       cc.close_no AS counter_close_no
     FROM ops.sales_master sm
     LEFT JOIN biz.customer_master cm
       ON cm.company_id = sm.company_id AND cm.customer_id = sm.customer_id
     LEFT JOIN core.station_master stn
       ON stn.company_id = sm.company_id AND stn.station_id = sm.station_id
     LEFT JOIN core.staff_master st
       ON st.company_id = sm.company_id AND st.staff_id = sm.staff_id
     LEFT JOIN core.company_master co
       ON co.company_id = sm.company_id
     LEFT JOIN core.branch_master br
       ON br.company_id = sm.company_id AND br.branch_id = sm.branch_id
     LEFT JOIN ops.counter_close cc
       ON cc.company_id = sm.company_id
      AND cc.id = CASE
            WHEN sm.counter_close_status ~ '^[0-9]+$' THEN sm.counter_close_status::bigint
            ELSE NULL
          END
     WHERE sm.company_id = $1
       AND ($2::bigint IS NULL OR sm.station_id = $2)
       AND sm.sales_id   = $3
       AND sm.post_status IN ('POSTED', 'CANCELLED')
       AND COALESCE(sm.hold_status, '') NOT IN ('HOLD', 'DELIVERY', 'CANCELLED')`,
    [companyId, stationId, salesId],
  );
  if (!masters[0]) return null;

  // Void audit (migration 136) — optional so older databases still load bills.
  try {
    const { rows: v } = await pool.query(
      `SELECT void_by, void_at, void_reason FROM ops.sales_master WHERE company_id = $1 AND sales_id = $2`,
      [companyId, salesId],
    );
    Object.assign(masters[0], v[0] ?? {});
  } catch (e) {
    if (e.code !== '42703') throw e;
  }

  const { rows: items } = await pool.query(
    `SELECT sc.sales_child_id, sc.product_id, sc.product_code, sc.group_id,
            sc.short_description, sc.qty, sc.unit_price, sc.discount_amount,
            sc.subtotal_amount, sc.tax_1_amount, sc.tax_1_rate, sc.line_total,
            COALESCE(pm.description_arabic, gm.group_description_arabic) AS description_arabic
     FROM ops.sales_child sc
     LEFT JOIN core.product_master pm
       ON pm.company_id = sc.company_id AND pm.product_id = sc.product_id
     LEFT JOIN biz.group_master gm
       ON gm.company_id = sc.company_id AND gm.group_id = sc.group_id
     WHERE sc.company_id = $1 AND sc.sales_id = $2
     ORDER BY sc.sales_child_id`,
    [companyId, salesId],
  );

  const splitSql = `SELECT payer_no, pay_mode, bill_amount, tip_amount, ref_no
     FROM ops.sales_payment_split
     WHERE company_id = $1 AND sales_id = $2
       AND COALESCE(is_cancelled, false) = false
     ORDER BY payer_no`;
  let splits;
  try {
    ({ rows: splits } = await pool.query(splitSql, [companyId, salesId]));
  } catch (e) {
    if (e.code !== '42703') throw e;
    ({ rows: splits } = await pool.query(
      splitSql.replace('AND COALESCE(is_cancelled, false) = false', ''),
      [companyId, salesId],
    ));
  }

  return { master: masters[0], items, splits };
}

/* ── Bill / item cancellation (void) ─────────────────────────────────── */

/** Lock a posted counter bill for void. Returns the header row or null. */
export async function lockPostedBillForVoid(client, companyId, stationId, salesId) {
  const { rows } = await client.query(
    `SELECT sales_id, branch_id, station_id, counter_no, staff_id, payment_mode, transaction_type,
            amount, subtotal_amount, discount_amount, taxable_amount, tax_1_amount,
            round_off_adjustment, paid_amount, balance_paid,
            cash_amount, credit_card_amount, credit_amount, outstanding_balance,
            customer_id, post_status, hold_status, counter_close_status
       FROM ops.sales_master
      WHERE company_id = $1 AND station_id = $2 AND sales_id = $3
      FOR UPDATE`,
    [companyId, stationId, salesId],
  );
  return rows[0] ?? null;
}

/** Bill row for an ERP edit of a till bill (any station; the caller checks it is still open). */
export async function lockBillForPaymentChange(client, companyId, salesId) {
  const { rows } = await client.query(
    `SELECT sales_id, branch_id, counter_no, staff_id, bill_date, payment_mode, transaction_type,
            entry_source, amount, subtotal_amount, taxable_amount,
            cash_amount, credit_card_amount, credit_amount,
            outstanding_balance, customer_id, post_status, hold_status, counter_close_status
       FROM ops.sales_master
      WHERE company_id = $1 AND sales_id = $2
      FOR UPDATE`,
    [companyId, salesId],
  );
  return rows[0] ?? null;
}

/** Header totals after a bill discount change in the ERP. */
export async function updateBillTotals(client, p) {
  await client.query(
    `UPDATE ops.sales_master
        SET subtotal_amount = $3, discount_amount = $4, taxable_amount = $5,
            tax_1_amount = $6, round_off_adjustment = $7, amount = $8
      WHERE company_id = $1 AND sales_id = $2`,
    [p.companyId, p.salesId, p.subTotal, p.discount, p.taxable, p.tax, p.roundOff, p.net],
  );
}

export async function updateBillPayment(client, p) {
  await client.query(
    `UPDATE ops.sales_master
        SET payment_mode = $3, cash_amount = $4, credit_card_amount = $5, credit_amount = $6,
            outstanding_balance = $7, paid_amount = $8, balance_paid = $8 - amount,
            customer_id = $9, modified_by = $10, modified_at = NOW()
      WHERE company_id = $1 AND sales_id = $2`,
    [p.companyId, p.salesId, p.paymentMode, p.cashAmount, p.cardAmount, p.creditAmount,
      p.outstanding, p.paidAmount, p.customerId, p.modifiedBy],
  );
}

/**
 * A credit bill's voucher carries the bill no, and the unique keys count DELETED vouchers too: the
 * removed one gives its number up (reference_no still shows the bill) so a new one can be posted.
 */
export async function releaseDeletedVoucherNo(client, { companyId, branchId, salesId }) {
  await client.query(
    `UPDATE accounts.voucher_master
        SET auto_voucher_no = -voucher_master_id, manual_voucher_no = NULL
      WHERE company_id = $1 AND branch_id = $2 AND voucher_posted_id = $3
        AND UPPER(TRIM(COALESCE(creation_mode, ''))) = 'COUNTER-POS' AND record_status = 'DELETED'`,
    [companyId, branchId, salesId],
  );
}

/** Payment rows are rebuilt when a till bill's payment is edited (they carry no stock or accounts). */
export async function deletePaymentSplits(client, companyId, salesId) {
  await client.query(
    'DELETE FROM ops.sales_payment_split WHERE company_id = $1 AND sales_id = $2',
    [companyId, salesId],
  );
}

export async function getBillLinesForVoid(client, companyId, salesId) {
  const { rows } = await client.query(
    `SELECT sales_child_id, product_id, product_code, short_description, group_id,
            qty, unit_price, subtotal_amount, tax_1_amount, discount_amount, line_total
       FROM ops.sales_child
      WHERE company_id = $1 AND sales_id = $2
      ORDER BY sales_child_id`,
    [companyId, salesId],
  );
  return rows;
}

/** Full void: keep the row for audit, drop it from every POSTED-only total. */
export async function markBillVoided(client, { companyId, salesId, voidBy, reason }) {
  await client.query(
    `UPDATE ops.sales_master
        SET post_status = 'CANCELLED', record_status = 'CANCELLED',
            outstanding_balance = 0,
            void_by = $3, void_at = NOW(), void_reason = $4,
            modified_at = NOW(), modified_by = $3
      WHERE company_id = $1 AND sales_id = $2`,
    [companyId, salesId, voidBy, reason],
  );
  await client.query(
    `UPDATE ops.sales_child SET post_status = 'CANCELLED'
      WHERE company_id = $1 AND sales_id = $2`,
    [companyId, salesId],
  );
}

/** Remove one line from a posted bill and write the reduced header totals. */
export async function applyItemVoid(client, { companyId, salesId, salesChildId, header, voidBy, reason }) {
  await client.query(
    `DELETE FROM ops.sales_child WHERE company_id = $1 AND sales_id = $2 AND sales_child_id = $3`,
    [companyId, salesId, salesChildId],
  );
  await client.query(
    `UPDATE ops.sales_master
        SET amount = $3, subtotal_amount = $4, discount_amount = $5, taxable_amount = $6,
            tax_1_amount = $7, round_off_adjustment = $8, paid_amount = $9,
            cash_amount = $10, credit_card_amount = $11,
            void_by = $12, void_at = NOW(), void_reason = $13,
            modified_at = NOW(), modified_by = $12
      WHERE company_id = $1 AND sales_id = $2`,
    [
      companyId, salesId,
      header.amount, header.subtotal, header.discount, header.taxable,
      header.tax, header.roundOff, header.paid,
      header.cash, header.card,
      voidBy, reason,
    ],
  );
}

/** Card split row follows the reduced bill amount after an item void. */
export async function reduceCardSplit(client, { companyId, salesId, newAmount }) {
  await client.query(
    `UPDATE ops.sales_payment_split SET bill_amount = $3
      WHERE company_id = $1 AND sales_id = $2`,
    [companyId, salesId, newAmount],
  );
}

/** Cancel split rows of a voided bill (is_cancelled may predate this DB → delete instead). */
export async function cancelPaymentSplits(client, companyId, salesId) {
  try {
    await client.query('SAVEPOINT void_splits');
    await client.query(
      `UPDATE ops.sales_payment_split SET is_cancelled = true WHERE company_id = $1 AND sales_id = $2`,
      [companyId, salesId],
    );
    await client.query('RELEASE SAVEPOINT void_splits');
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT void_splits').catch(() => {});
    if (e.code !== '42703') throw e;
    await client.query(
      `DELETE FROM ops.sales_payment_split WHERE company_id = $1 AND sales_id = $2`,
      [companyId, salesId],
    );
  }
}

export async function insertVoidLog(client, v) {
  await client.query(
    `INSERT INTO ops.sales_void_log (
       company_id, branch_id, station_id, counter_no, sales_id, bill_staff_id,
       void_type, sales_child_id, product_id, product_code, description,
       qty, unit_price, line_total, amount, payment_mode,
       void_reason, void_by, void_by_staff_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [
      v.companyId, v.branchId, v.stationId, v.counterNo, v.salesId, v.billStaffId,
      v.voidType, v.salesChildId ?? null, v.productId ?? null, v.productCode ?? null,
      v.description != null ? String(v.description).slice(0, 100) : null,
      v.qty ?? null, v.unitPrice ?? null, v.lineTotal ?? null, v.amount, v.paymentMode ?? null,
      v.reason, v.voidBy, v.voidByStaffId ?? null,
    ],
  );
}

/* ── Returns against a sale bill (ops.sales_master.return_sales_id) ───── */

/** Qty per product/group on a bill. RETURN bills linked to it are counted the same way. */
export async function getSaleLineQty(db, companyId, salesId) {
  const { rows } = await db.query(
    `SELECT product_id, group_id, SUM(ABS(qty)) AS qty
       FROM ops.sales_child
      WHERE company_id = $1 AND sales_id = $2
      GROUP BY product_id, group_id`,
    [companyId, salesId],
  );
  return rows;
}

/** Qty already returned against a sale bill (every RETURN bill pointing at it), per product/group. */
export async function getReturnedQtyForSale(db, companyId, salesId) {
  const { rows } = await db.query(
    `SELECT c.product_id, c.group_id, SUM(ABS(c.qty)) AS qty
       FROM ops.sales_master m
       JOIN ops.sales_child c ON c.company_id = m.company_id AND c.sales_id = m.sales_id
      WHERE m.company_id = $1 AND m.return_sales_id = $2
        AND UPPER(COALESCE(TRIM(m.transaction_type), '')) = 'RETURN'
        AND UPPER(COALESCE(m.post_status, '')) <> 'CANCELLED'
      GROUP BY c.product_id, c.group_id`,
    [companyId, salesId],
  );
  return rows;
}

export async function setReturnOfSalesId(client, companyId, salesId, returnOfSalesId) {
  await client.query(
    `UPDATE ops.sales_master SET return_sales_id = $3 WHERE company_id = $1 AND sales_id = $2`,
    [companyId, salesId, returnOfSalesId],
  );
}

/** Active counter stations of the company — reprint counter picker. */
export async function listCounterStations(pool, companyId) {
  const { rows } = await pool.query(
    `SELECT sm.station_id, sm.station_name, sm.counter_no, bm.branch_name
     FROM core.station_master sm
     LEFT JOIN core.branch_master bm ON bm.company_id = sm.company_id AND bm.branch_id = sm.branch_id
     WHERE sm.company_id = $1 AND sm.station_type = 'COUNTER_POS' AND sm.is_deleted = FALSE
     ORDER BY sm.counter_no NULLS LAST, sm.station_name`,
    [companyId],
  );
  return rows;
}
