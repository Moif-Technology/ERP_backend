/**
 * Counter close persistence: counter_close + cash_in_out + sales_master updates
 */

/**
 * Aggregate PENDING sales totals for a counter session.
 * allStaff=true (admin close): every cashier on this counter — no staff_id filter.
 */
export async function getPendingSummary(pool, { companyId, stationId, counterNo, staffId, allStaff = false }) {
  const params = [companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND staff_id = $${params.length}`;
  }
  const { rows } = await pool.query(
    `WITH sm AS (
       SELECT
         company_id, sales_id, branch_id, station_id, counter_no, staff_id,
         bill_no, amount, payment_mode,
         discount_amount, round_off_adjustment, tax_1_amount,
         transaction_type, cash_amount, credit_card_amount, credit_amount
       FROM ops.sales_master
       WHERE company_id            = $1
         AND station_id            = $2
         AND counter_no            = $3
         ${staffClause}
         AND COALESCE(NULLIF(TRIM(counter_close_status), ''), 'PENDING') = 'PENDING'
         AND post_status           = 'POSTED'
         AND UPPER(COALESCE(hold_status, '')) NOT IN ('HOLD', 'DELIVERY')
     ),
     bill_pay AS (
       SELECT
         sm.sales_id,
         sm.transaction_type,
         CASE
           WHEN COALESCE(split.split_rows, 0) > 0 THEN COALESCE(split.cash_amt, 0)
           WHEN UPPER(COALESCE(sm.payment_mode, '')) = 'CASH' THEN sm.amount
           ELSE COALESCE(sm.cash_amount, 0)
         END AS cash_amt,
         CASE
           WHEN COALESCE(split.split_rows, 0) > 0
             THEN COALESCE(split.card_amt, 0) + COALESCE(split.online_amt, 0)
           WHEN UPPER(COALESCE(sm.payment_mode, '')) IN ('CARD', 'CREDITCARD', 'CREDIT CARD')
             THEN sm.amount
           ELSE COALESCE(sm.credit_card_amount, 0)
         END AS card_amt,
         CASE
           WHEN COALESCE(split.split_rows, 0) > 0 THEN COALESCE(split.credit_amt, 0)
           WHEN UPPER(COALESCE(sm.payment_mode, '')) = 'CREDIT' THEN sm.amount
           ELSE COALESCE(sm.credit_amount, 0)
         END AS credit_amt,
         CASE
           WHEN COALESCE(split.split_rows, 0) > 0 THEN COALESCE(split.online_amt, 0)
           ELSE 0
         END AS online_amt,
         CASE
           WHEN COALESCE(split.split_rows, 0) > 0 THEN COALESCE(split.voucher_amt, 0)
           WHEN UPPER(COALESCE(sm.payment_mode, '')) = 'VOUCHER' THEN sm.amount
           ELSE 0
         END AS voucher_amt,
         COALESCE(split.tip_amt, 0) AS tip_amt,
         COALESCE(split.cash_tip_amt, 0) AS cash_tip_amt,
         COALESCE(split.card_tip_amt, 0) AS card_tip_amt
       FROM sm
       LEFT JOIN LATERAL (
         SELECT
           COUNT(*)::INT AS split_rows,
           COALESCE(SUM(sps.bill_amount) FILTER (
             WHERE UPPER(TRIM(COALESCE(sps.pay_mode, ''))) = 'CASH'
           ), 0) AS cash_amt,
           COALESCE(SUM(sps.bill_amount) FILTER (
             WHERE UPPER(TRIM(COALESCE(sps.pay_mode, ''))) IN ('CARD', 'CREDITCARD', 'CREDIT CARD')
           ), 0) AS card_amt,
           COALESCE(SUM(sps.bill_amount) FILTER (
             WHERE UPPER(TRIM(COALESCE(sps.pay_mode, ''))) = 'ONLINE'
           ), 0) AS online_amt,
           COALESCE(SUM(sps.bill_amount) FILTER (
             WHERE UPPER(TRIM(COALESCE(sps.pay_mode, ''))) = 'VOUCHER'
           ), 0) AS voucher_amt,
           COALESCE(SUM(sps.bill_amount) FILTER (
             WHERE UPPER(TRIM(COALESCE(sps.pay_mode, ''))) = 'CREDIT'
           ), 0) AS credit_amt,
           COALESCE(SUM(COALESCE(sps.tip_amount, 0)), 0) AS tip_amt,
           COALESCE(SUM(COALESCE(sps.tip_amount, 0)) FILTER (
             WHERE UPPER(TRIM(COALESCE(sps.pay_mode, ''))) = 'CASH'
           ), 0) AS cash_tip_amt,
           COALESCE(SUM(COALESCE(sps.tip_amount, 0)) FILTER (
             WHERE UPPER(TRIM(COALESCE(sps.pay_mode, ''))) IN ('CARD', 'CREDITCARD', 'CREDIT CARD')
           ), 0) AS card_tip_amt
         FROM ops.sales_payment_split sps
         WHERE sps.company_id = sm.company_id
           AND sps.sales_id = sm.sales_id
       ) split ON true
     )
     SELECT
       COALESCE((
         SELECT SUM(CASE WHEN transaction_type = 'RETURN' THEN -cash_amt ELSE cash_amt END)
         FROM bill_pay
       ), 0) AS total_cash,
       COALESCE((
         SELECT SUM(cash_amt) FROM bill_pay WHERE COALESCE(transaction_type, '') <> 'RETURN'
       ), 0) AS cash_sales,
       COALESCE((
         SELECT SUM(cash_amt) FROM bill_pay WHERE transaction_type = 'RETURN'
       ), 0) AS cash_refund,
       COALESCE((
         SELECT SUM(CASE WHEN transaction_type = 'RETURN' THEN -credit_amt ELSE credit_amt END)
         FROM bill_pay
       ), 0) AS total_credit,
       COALESCE((
         SELECT SUM(CASE WHEN transaction_type = 'RETURN' THEN -card_amt ELSE card_amt END)
         FROM bill_pay
       ), 0) AS total_card,
       COALESCE((
         SELECT SUM(CASE WHEN transaction_type = 'RETURN' THEN -online_amt ELSE online_amt END)
         FROM bill_pay
       ), 0) AS total_online,
       COALESCE((
         SELECT SUM(CASE WHEN transaction_type = 'RETURN' THEN -voucher_amt ELSE voucher_amt END)
         FROM bill_pay
       ), 0) AS total_voucher,
       COALESCE((
         SELECT SUM(sc.discount_amount)
         FROM ops.sales_child sc
         INNER JOIN sm ON sm.sales_id = sc.sales_id AND sm.company_id = sc.company_id
         WHERE sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN'
       ), 0) AS item_discount_total,
       COALESCE(SUM(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' THEN discount_amount     ELSE 0 END), 0)  AS total_discount,
       COALESCE(SUM(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' THEN round_off_adjustment ELSE 0 END), 0) AS total_round_off,
       COALESCE(SUM(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' THEN tax_1_amount        ELSE 0 END), 0)  AS total_tax,
       COALESCE(SUM(CASE
         WHEN transaction_type = 'RETURN' AND amount > 0 THEN ABS(tax_1_amount)
         WHEN amount < 0 THEN ABS(tax_1_amount)
         ELSE 0
       END), 0) AS total_refund_tax,
       COALESCE(SUM(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' THEN amount              ELSE 0 END), 0)  AS gross_amount,
       COALESCE((
         SELECT SUM(CASE WHEN transaction_type = 'RETURN' THEN 0 ELSE tip_amt END)
         FROM bill_pay
       ), 0) AS total_tip,
       COALESCE((
         SELECT SUM(CASE WHEN transaction_type = 'RETURN' THEN 0 ELSE cash_tip_amt END)
         FROM bill_pay
       ), 0) AS total_cash_tip,
       COALESCE((
         SELECT SUM(CASE WHEN transaction_type = 'RETURN' THEN 0 ELSE card_tip_amt END)
         FROM bill_pay
       ), 0) AS total_card_tip,
       COALESCE(SUM(CASE
         WHEN transaction_type = 'RETURN' AND amount > 0 THEN amount
         WHEN amount < 0 THEN ABS(amount)
         ELSE 0
       END), 0) AS total_refund,
       COUNT(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' THEN 1 END)::INT                                          AS bill_count,
       COUNT(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' AND payment_mode = 'CASH'   THEN 1 END)::INT              AS cash_bill_count,
       COUNT(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' AND payment_mode = 'CREDIT' THEN 1 END)::INT              AS credit_bill_count,
       COUNT(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' AND UPPER(COALESCE(payment_mode, '')) IN ('CARD', 'CREDITCARD', 'CREDIT CARD') THEN 1 END)::INT              AS card_bill_count,
       COUNT(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' AND UPPER(COALESCE(payment_mode, '')) IN ('MULTI', 'MULTIPAYMENT') THEN 1 END)::INT              AS multi_bill_count,
       COUNT(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' AND UPPER(COALESCE(payment_mode, '')) IN ('COMPLIMENT', 'COMPLIMENTARY') THEN 1 END)::INT     AS compliment_bill_count,
       MIN(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' THEN bill_no END)                                           AS start_bill_no,
       MAX(CASE WHEN amount > 0 AND COALESCE(transaction_type, '') <> 'RETURN' THEN bill_no END)                                           AS end_bill_no
     FROM sm`,
    params,
  );
  return rows[0] ?? {
    total_cash: 0, cash_sales: 0, cash_refund: 0, total_credit: 0, total_card: 0, total_online: 0, total_voucher: 0,
    total_discount: 0, item_discount_total: 0, total_round_off: 0, total_tax: 0, total_refund_tax: 0, gross_amount: 0,
    total_tip: 0, total_cash_tip: 0, total_card_tip: 0,
    total_refund: 0, bill_count: 0, cash_bill_count: 0, credit_bill_count: 0,
    card_bill_count: 0, multi_bill_count: 0, compliment_bill_count: 0,
    start_bill_no: null, end_bill_no: null,
  };
}

/**
 * Pending sales broken down by cashier/staff for counter close UI + X/Z print.
 * Returns: staff_id, staff_name, bill_count, sale_amount, tip_amount.
 */
export async function getPendingStaffBreakdown(pool, {
  companyId, stationId, counterNo, staffId, allStaff = false,
}) {
  const params = [companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND sm.staff_id = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT
       sm.staff_id,
       COALESCE(NULLIF(TRIM(st.staff_name), ''), 'Staff #' || sm.staff_id::text) AS staff_name,
       COUNT(*) FILTER (WHERE sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN')::INT AS bill_count,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN sm.amount ELSE 0 END), 0) AS sale_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN COALESCE(tip.tip_amt, 0) ELSE 0 END), 0) AS tip_amount,
       COALESCE(SUM(CASE
         WHEN sm.transaction_type = 'RETURN' AND sm.amount > 0 THEN sm.amount
         WHEN sm.amount < 0 THEN ABS(sm.amount)
         ELSE 0
       END), 0) AS refund_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN COALESCE(sm.cash_amount, 0) ELSE 0 END), 0) AS cash_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN COALESCE(sm.credit_card_amount, 0) ELSE 0 END), 0) AS card_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN COALESCE(sm.credit_amount, 0) ELSE 0 END), 0) AS credit_amount
     FROM ops.sales_master sm
     LEFT JOIN LATERAL (
       SELECT s.staff_name
         FROM core.staff_master s
        WHERE s.company_id = sm.company_id
          AND (s.id = sm.staff_id OR s.staff_id = sm.staff_id)
        ORDER BY CASE WHEN s.id = sm.staff_id THEN 0 ELSE 1 END
        LIMIT 1
     ) st ON TRUE
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(COALESCE(sps.tip_amount, 0)), 0) AS tip_amt
         FROM ops.sales_payment_split sps
        WHERE sps.company_id = sm.company_id
          AND sps.sales_id = sm.sales_id
     ) tip ON TRUE
     WHERE sm.company_id = $1
       AND sm.station_id = $2
       AND sm.counter_no = $3
       ${staffClause}
       AND COALESCE(NULLIF(TRIM(sm.counter_close_status), ''), 'PENDING') = 'PENDING'
       AND sm.post_status = 'POSTED'
       AND UPPER(COALESCE(sm.hold_status, '')) NOT IN ('HOLD', 'DELIVERY')
     GROUP BY sm.staff_id, st.staff_name
     HAVING COUNT(*) FILTER (WHERE sm.amount > 0) > 0
         OR COALESCE(SUM(CASE WHEN sm.amount > 0 THEN sm.amount ELSE 0 END), 0) <> 0
     ORDER BY staff_name ASC NULLS LAST, sm.staff_id ASC`,
    params,
  );
  return rows;
}

/**
 * Staff breakdown for a completed Z-close (sales linked via counter_close_status = closeId).
 */
export async function getStaffBreakdownForClose(pool, { companyId, closeId }) {
  const { rows } = await pool.query(
    `SELECT
       sm.staff_id,
       COALESCE(NULLIF(TRIM(st.staff_name), ''), 'Staff #' || sm.staff_id::text) AS staff_name,
       COUNT(*) FILTER (WHERE sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN')::INT AS bill_count,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN sm.amount ELSE 0 END), 0) AS sale_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN COALESCE(tip.tip_amt, 0) ELSE 0 END), 0) AS tip_amount,
       COALESCE(SUM(CASE
         WHEN sm.transaction_type = 'RETURN' AND sm.amount > 0 THEN sm.amount
         WHEN sm.amount < 0 THEN ABS(sm.amount)
         ELSE 0
       END), 0) AS refund_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN COALESCE(sm.cash_amount, 0) ELSE 0 END), 0) AS cash_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN COALESCE(sm.credit_card_amount, 0) ELSE 0 END), 0) AS card_amount,
       COALESCE(SUM(CASE WHEN sm.amount > 0 AND COALESCE(sm.transaction_type, '') <> 'RETURN' THEN COALESCE(sm.credit_amount, 0) ELSE 0 END), 0) AS credit_amount
     FROM ops.sales_master sm
     LEFT JOIN LATERAL (
       SELECT s.staff_name
         FROM core.staff_master s
        WHERE s.company_id = sm.company_id
          AND (s.id = sm.staff_id OR s.staff_id = sm.staff_id)
        ORDER BY CASE WHEN s.id = sm.staff_id THEN 0 ELSE 1 END
        LIMIT 1
     ) st ON TRUE
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(COALESCE(sps.tip_amount, 0)), 0) AS tip_amt
         FROM ops.sales_payment_split sps
        WHERE sps.company_id = sm.company_id
          AND sps.sales_id = sm.sales_id
     ) tip ON TRUE
     WHERE sm.company_id = $1
       AND TRIM(COALESCE(sm.counter_close_status, '')) = TRIM($2::text)
       AND sm.post_status = 'POSTED'
     GROUP BY sm.staff_id, st.staff_name
     HAVING COUNT(*) FILTER (WHERE sm.amount > 0) > 0
         OR COALESCE(SUM(CASE WHEN sm.amount > 0 THEN sm.amount ELSE 0 END), 0) <> 0
     ORDER BY staff_name ASC NULLS LAST, sm.staff_id ASC`,
    [companyId, String(closeId)],
  );
  return rows;
}

/** Credit settlement receipts (customer receipt) still pending counter close. */
export async function getCreditReceiptTotals(pool, { companyId, stationId, counterNo, staffId, allStaff = false }) {
  try {
    const params = [companyId, stationId, counterNo];
    let staffClause = '';
    if (!allStaff) {
      params.push(String(staffId));
      staffClause = 'AND created_by::text = TRIM($4::text)';
    }
    const { rows } = await pool.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (
           WHERE UPPER(TRIM(COALESCE(payment_mode, ''))) = 'CASH'
         ), 0) AS receipt_cash,
         COALESCE(SUM(amount) FILTER (
           WHERE UPPER(TRIM(COALESCE(payment_mode, ''))) IN ('CARD', 'CREDITCARD')
         ), 0) AS receipt_card,
         COUNT(*)::INT AS receipt_count
       FROM accounts.cash_transaction_master
       WHERE company_id = $1
         AND branch_id  = $2
         AND counter_no = $3
         ${staffClause}
         AND UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE'
         AND UPPER(COALESCE(transaction_type, '')) IN (
           'CUSTOMER RECEIPT', 'CUSTOMER_RECEIPT', 'RECEIPT'
         )
         AND COALESCE(NULLIF(TRIM(counter_close_status), ''), 'PENDING') = 'PENDING'`,
      params,
    );
    return rows[0] ?? { receipt_cash: 0, receipt_card: 0, receipt_count: 0 };
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') {
      return { receipt_cash: 0, receipt_card: 0, receipt_count: 0 };
    }
    throw e;
  }
}

/** Mark pending credit receipts as closed after Z Report. */
export async function markCreditReceiptsAsClosed(client, { companyId, stationId, counterNo, staffId, closeId, allStaff = false }) {
  try {
    const params = [String(closeId), companyId, stationId, counterNo];
    let staffClause = '';
    if (!allStaff) {
      params.push(String(staffId));
      staffClause = 'AND created_by::text = TRIM($5::text)';
    }
    await client.query(
      `UPDATE accounts.cash_transaction_master
       SET counter_close_status = $1, modified_on = NOW()
       WHERE company_id = $2
         AND branch_id  = $3
         AND counter_no = $4
         ${staffClause}
         AND UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE'
         AND UPPER(COALESCE(transaction_type, '')) IN (
           'CUSTOMER RECEIPT', 'CUSTOMER_RECEIPT', 'RECEIPT'
         )
         AND COALESCE(NULLIF(TRIM(counter_close_status), ''), 'PENDING') = 'PENDING'`,
      params,
    );
  } catch (e) {
    if (e.code !== '42P01' && e.code !== '42703') throw e;
  }
}

/** Credit receipts linked to a completed counter close (by close id). */
export async function getCreditReceiptTotalsForClose(pool, companyId, closeId) {
  try {
    const { rows } = await pool.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (
           WHERE UPPER(TRIM(COALESCE(payment_mode, ''))) = 'CASH'
         ), 0) AS receipt_cash,
         COALESCE(SUM(amount) FILTER (
           WHERE UPPER(TRIM(COALESCE(payment_mode, ''))) IN ('CARD', 'CREDITCARD')
         ), 0) AS receipt_card,
         COUNT(*)::INT AS receipt_count
       FROM accounts.cash_transaction_master
       WHERE company_id = $1
         AND TRIM(COALESCE(counter_close_status, '')) = TRIM($2::text)
         AND UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE'
         AND UPPER(COALESCE(transaction_type, '')) IN (
           'CUSTOMER RECEIPT', 'CUSTOMER_RECEIPT', 'RECEIPT'
         )`,
      [companyId, String(closeId)],
    );
    return rows[0] ?? { receipt_cash: 0, receipt_card: 0, receipt_count: 0 };
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') {
      return { receipt_cash: 0, receipt_card: 0, receipt_count: 0 };
    }
    throw e;
  }
}

/** SUM of cash in / cash out for this session (PENDING only) */
export async function getCashInOutTotals(pool, { companyId, stationId, counterNo, staffId, allStaff = false }) {
  const params = [companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND staff_id = $${params.length}`;
  }
  const where = `
     FROM ops.cash_in_out
     WHERE company_id  = $1
       AND station_id  = $2
       AND counter_no  = $3
       ${staffClause}
       AND close_status = 'PENDING'`;
  // cash_in / cash_out exclude the opening float and petty cash (reported on their own lines).
  try {
    const { rows } = await pool.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'CASH_IN'
           AND COALESCE(category, 'GENERAL') NOT IN ('OPENING_FLOAT', 'PETTY_CASH')), 0) AS cash_in,
         COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'CASH_OUT'
           AND COALESCE(category, 'GENERAL') <> 'PETTY_CASH'), 0) AS cash_out,
         COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'CASH_IN'
           AND category = 'OPENING_FLOAT'), 0) AS opening_float,
         COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'CASH_IN'
           AND category = 'PETTY_CASH'), 0) AS petty_cash_in,
         COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'CASH_OUT'
           AND category = 'PETTY_CASH'), 0) AS petty_cash_out
       ${where}`,
      params,
    );
    return rows[0];
  } catch (e) {
    if (e.code !== '42703') throw e;
    // Migration 137 not applied: no category column — everything is general cash in/out.
    const { rows } = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN transaction_type = 'CASH_IN'  THEN amount ELSE 0 END), 0) AS cash_in,
         COALESCE(SUM(CASE WHEN transaction_type = 'CASH_OUT' THEN amount ELSE 0 END), 0) AS cash_out,
         0 AS opening_float, 0 AS petty_cash_in, 0 AS petty_cash_out
       ${where}`,
      params,
    );
    return rows[0];
  }
}

/** True when this session already has a pending opening float entry. */
export async function hasPendingOpeningFloat(pool, { companyId, stationId, counterNo, staffId, allStaff = false }) {
  const params = [companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND staff_id = $${params.length}`;
  }
  try {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM ops.cash_in_out
        WHERE company_id = $1 AND station_id = $2 AND counter_no = $3
          ${staffClause}
          AND close_status = 'PENDING' AND category = 'OPENING_FLOAT'
        LIMIT 1`,
      params,
    );
    return rowCount > 0;
  } catch (e) {
    if (e.code === '42703') return false;
    throw e;
  }
}

/**
 * Run a cash_in_out SELECT with the category + cash_denoms columns; on a missing column retry
 * without cash_denoms (before migration 158), then without category too (before 137).
 */
async function queryCashInOut(pool, sql, params) {
  const variants = [
    sql,
    sql.replace(/,\s*(cio\.)?cash_denoms/g, ''),
    sql.replace(/,\s*(cio\.)?(cash_denoms|category)/g, ''),
  ];
  for (let i = 0; ; i++) {
    try {
      const { rows } = await pool.query(variants[i], params);
      return rows;
    } catch (e) {
      if (e.code !== '42703' || i === variants.length - 1) throw e;
    }
  }
}

/**
 * Bill / item cancellations (ops.sales_void_log) still pending counter close.
 * Staff scope follows the bill's cashier, same as the sales totals.
 */
export async function getPendingVoidTotals(pool, { companyId, stationId, counterNo, staffId, allStaff = false }) {
  const params = [companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND bill_staff_id = $${params.length}`;
  }
  try {
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE void_type = 'BILL')::INT AS bill_cancelled_count,
         COALESCE(SUM(amount) FILTER (WHERE void_type = 'BILL'), 0) AS bill_cancelled_amount,
         COUNT(*) FILTER (WHERE void_type = 'ITEM')::INT AS item_cancelled_count,
         COALESCE(SUM(amount) FILTER (WHERE void_type = 'ITEM'), 0) AS item_cancelled_amount
       FROM ops.sales_void_log
       WHERE company_id = $1 AND station_id = $2 AND counter_no = $3
         ${staffClause}
         AND counter_close_status = 'PENDING'`,
      params,
    );
    return rows[0];
  } catch (e) {
    if (e.code !== '42P01' && e.code !== '42703') throw e;
    return { bill_cancelled_count: 0, bill_cancelled_amount: 0, item_cancelled_count: 0, item_cancelled_amount: 0 };
  }
}

/** Link pending void log rows to a Z close. */
export async function markVoidLogAsClosed(client, { companyId, stationId, counterNo, staffId, closeId, allStaff = false }) {
  const params = [String(closeId), companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND bill_staff_id = $${params.length}`;
  }
  try {
    await client.query('SAVEPOINT void_log_close');
    await client.query(
      `UPDATE ops.sales_void_log
          SET counter_close_status = $1
        WHERE company_id = $2 AND station_id = $3 AND counter_no = $4
          ${staffClause}
          AND counter_close_status = 'PENDING'`,
      params,
    );
    await client.query('RELEASE SAVEPOINT void_log_close');
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT void_log_close').catch(() => {});
    if (e.code !== '42P01' && e.code !== '42703') throw e;
  }
}

/**
 * Get next Z Report sequence number for this company.
 * Parses existing close_no values like "Z-C1-0003" to find max seq.
 */
export async function getNextCloseSeq(client, companyId) {
  await client.query(
    `SELECT id FROM ops.counter_close WHERE company_id = $1 FOR UPDATE`,
    [companyId],
  ).catch((e) => {
    if (e.code !== '42P01') throw e;
  });
  const { rows } = await client.query(
    `SELECT COALESCE(
       MAX(
         CASE
           WHEN close_no ~ '^Z-C[0-9]+-[0-9]+$'
           THEN CAST(SPLIT_PART(close_no, '-', 3) AS INTEGER)
           ELSE NULL
         END
       ),
       0
     ) + 1 AS next_seq
     FROM ops.counter_close
     WHERE company_id = $1`,
    [companyId],
  );
  return Number(rows[0].next_seq);
}

/** Insert a counter close record. Returns the new row id and close_no. */
export async function insertCounterClose(client, data) {
  const baseParams = [
    data.companyId, data.branchId, data.stationId ?? data.branchId, data.counterNo, data.staffId, data.reportType,
    data.totalCash, data.totalCredit, data.totalCard, data.totalDiscount,
    data.totalRefund, data.totalRoundOff, data.totalTax, data.grossAmount,
    data.cashIn, data.cashOut,
    data.cashToBeCollected, data.collectedCash, data.cashDifference,
    data.billCount, data.startBillNo ?? null, data.endBillNo ?? null,
    data.closeNo ?? null,
  ];
  const receiptParams = [
    data.creditReceiptCash ?? 0,
    data.creditReceiptCard ?? 0,
    data.creditReceiptCount ?? 0,
  ];
  const extraParams = [
    data.openingFloat ?? 0, data.pettyCashIn ?? 0, data.pettyCashOut ?? 0,
    data.billCancelledCount ?? 0, data.billCancelledAmount ?? 0,
    data.itemCancelledCount ?? 0, data.itemCancelledAmount ?? 0,
  ];
  // Migrations 136/137 columns first; fall back to the older column sets below.
  try {
    await client.query('SAVEPOINT counter_close_insert_ext');
    const { rows } = await client.query(
      `INSERT INTO ops.counter_close (
         company_id, branch_id, station_id, counter_no, staff_id, report_type, close_date,
         total_cash, total_credit, total_card, total_discount,
         total_refund, total_round_off, total_tax, gross_amount,
         cash_in, cash_out,
         cash_to_be_collected, collected_cash, cash_difference,
         bill_count, start_bill_no, end_bill_no, close_no,
         credit_receipt_cash, credit_receipt_card, credit_receipt_count,
         opening_float, petty_cash_in, petty_cash_out,
         bill_cancelled_count, bill_cancelled_amount, item_cancelled_count, item_cancelled_amount
       ) VALUES (
         $1,$2,$3,$4,$5,$6,NOW(),
         $7,$8,$9,$10,
         $11,$12,$13,$14,
         $15,$16,
         $17,$18,$19,
         $20,$21,$22,$23,
         $24,$25,$26,
         $27,$28,$29,
         $30,$31,$32,$33
       ) RETURNING id, close_no`,
      [...baseParams, ...receiptParams, ...extraParams],
    );
    await client.query('RELEASE SAVEPOINT counter_close_insert_ext');
    return { id: rows[0].id, closeNo: rows[0].close_no };
  } catch (e) {
    if (e.code !== '42703') throw e;
    await client.query('ROLLBACK TO SAVEPOINT counter_close_insert_ext');
  }
  try {
    await client.query('SAVEPOINT counter_close_insert');
    const { rows } = await client.query(
      `INSERT INTO ops.counter_close (
         company_id, branch_id, station_id, counter_no, staff_id, report_type, close_date,
         total_cash, total_credit, total_card, total_discount,
         total_refund, total_round_off, total_tax, gross_amount,
         cash_in, cash_out,
         cash_to_be_collected, collected_cash, cash_difference,
         bill_count, start_bill_no, end_bill_no, close_no,
         credit_receipt_cash, credit_receipt_card, credit_receipt_count
       ) VALUES (
         $1,$2,$3,$4,$5,$6,NOW(),
         $7,$8,$9,$10,
         $11,$12,$13,$14,
         $15,$16,
         $17,$18,$19,
         $20,$21,$22,$23,
         $24,$25,$26
       ) RETURNING id, close_no`,
      [...baseParams, ...receiptParams],
    );
    await client.query('RELEASE SAVEPOINT counter_close_insert');
    return { id: rows[0].id, closeNo: rows[0].close_no };
  } catch (e) {
    if (e.code !== '42703') throw e;
    await client.query('ROLLBACK TO SAVEPOINT counter_close_insert');
    const { rows } = await client.query(
      `INSERT INTO ops.counter_close (
         company_id, branch_id, station_id, counter_no, staff_id, report_type, close_date,
         total_cash, total_credit, total_card, total_discount,
         total_refund, total_round_off, total_tax, gross_amount,
         cash_in, cash_out,
         cash_to_be_collected, collected_cash, cash_difference,
         bill_count, start_bill_no, end_bill_no, close_no
       ) VALUES (
         $1,$2,$3,$4,$5,$6,NOW(),
         $7,$8,$9,$10,
         $11,$12,$13,$14,
         $15,$16,
         $17,$18,$19,
         $20,$21,$22,$23
       ) RETURNING id, close_no`,
      baseParams,
    );
    return { id: rows[0].id, closeNo: rows[0].close_no ?? data.closeNo ?? null };
  }
}

/** Card counted at close (migration 141). Skipped if the columns are not there yet. */
export async function saveCloseCard(client, { companyId, closeId, cardToBeCollected, collectedCard, cardDifference }) {
  try {
    await client.query('SAVEPOINT counter_close_card');
    await client.query(
      `UPDATE ops.counter_close
          SET card_to_be_collected = $3, collected_card = $4, card_difference = $5
        WHERE company_id = $1 AND id = $2`,
      [companyId, closeId, cardToBeCollected, collectedCard, cardDifference],
    );
    await client.query('RELEASE SAVEPOINT counter_close_card');
  } catch (e) {
    if (e.code !== '42703') throw e;
    await client.query('ROLLBACK TO SAVEPOINT counter_close_card');
  }
}

/** Tax on return bills at close (migration 150). Skipped if the column is not there yet. */
export async function saveCloseRefundTax(client, { companyId, closeId, totalRefundTax }) {
  try {
    await client.query('SAVEPOINT counter_close_refund_tax');
    await client.query(
      `UPDATE ops.counter_close SET total_refund_tax = $3
        WHERE company_id = $1 AND id = $2`,
      [companyId, closeId, totalRefundTax],
    );
    await client.query('RELEASE SAVEPOINT counter_close_refund_tax');
  } catch (e) {
    if (e.code !== '42703') throw e;
    await client.query('ROLLBACK TO SAVEPOINT counter_close_refund_tax');
  }
}

/** Cash counted by note at close (migration 145). Skipped, with a warning, if the column is not there yet. */
export async function saveCloseDenoms(client, { companyId, closeId, cashDenoms }) {
  try {
    await client.query('SAVEPOINT counter_close_denoms');
    await client.query(
      `UPDATE ops.counter_close SET cash_denoms = $3::jsonb
        WHERE company_id = $1 AND id = $2`,
      [companyId, closeId, JSON.stringify(cashDenoms)],
    );
    await client.query('RELEASE SAVEPOINT counter_close_denoms');
  } catch (e) {
    if (e.code !== '42703') throw e;
    await client.query('ROLLBACK TO SAVEPOINT counter_close_denoms');
    console.warn('[counter-close] cash_denoms column missing — run migration 145; denominations not saved');
  }
}

/** Mark all PENDING sales for this session as closed with the close record id */
export async function markSalesAsClosed(client, { companyId, stationId, counterNo, staffId, closeId, allStaff = false }) {
  const params = [String(closeId), companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND staff_id = $${params.length}`;
  }
  const sql = `
    UPDATE ops.sales_master
    SET counter_close_status = $1, modified_at = NOW()
    WHERE company_id           = $2
      AND station_id           = $3
      AND counter_no           = $4
      ${staffClause}
      AND COALESCE(NULLIF(TRIM(counter_close_status), ''), 'PENDING') = 'PENDING'
      AND post_status          IN ('POSTED', 'CANCELLED')
       AND UPPER(COALESCE(hold_status, '')) NOT IN ('HOLD', 'DELIVERY')`;
  try {
    await client.query('SAVEPOINT sales_close_update');
    const { rowCount } = await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT sales_close_update');
    return rowCount;
  } catch (e) {
    if (e.code !== '42703') throw e;
    await client.query('ROLLBACK TO SAVEPOINT sales_close_update');
    const { rowCount } = await client.query(
      sql.replace('modified_at', 'modified_on'),
      params,
    );
    return rowCount;
  }
}

/** Mark all PENDING cash in/out entries as closed */
export async function markCashInOutAsClosed(client, { companyId, stationId, counterNo, staffId, closeId, allStaff = false }) {
  const params = [closeId, companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND staff_id = $${params.length}`;
  }
  await client.query(
    `UPDATE ops.cash_in_out
     SET close_status = 'CLOSED', counter_close_id = $1
     WHERE company_id  = $2
       AND station_id  = $3
       AND counter_no  = $4
       ${staffClause}
       AND close_status = 'PENDING'`,
    params,
  );
}

/** Insert a cash in or cash out entry */
export async function insertCashInOut(pool, { companyId, branchId, stationId, counterNo, staffId, transactionType, amount, remarks, category = 'GENERAL', cashDenoms = null }) {
  const base = [companyId, branchId, stationId ?? branchId, counterNo, staffId, transactionType, amount, remarks ?? null];
  if (cashDenoms) {
    try {
      const { rows } = await pool.query(
        `INSERT INTO ops.cash_in_out (
           company_id, branch_id, station_id, counter_no, staff_id,
           transaction_type, amount, remarks, category, cash_denoms
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
         RETURNING id, transaction_type, amount, remarks, category, cash_denoms, created_at`,
        [...base, category, JSON.stringify(cashDenoms)],
      );
      return rows[0];
    } catch (e) {
      if (e.code !== '42703') throw e;
      // Counts still survive as text in remarks.
      console.warn('[cash-in-out] cash_denoms column missing — run migration 158; note counts not saved');
    }
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO ops.cash_in_out (
         company_id, branch_id, station_id, counter_no, staff_id,
         transaction_type, amount, remarks, category
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id, transaction_type, amount, remarks, category, created_at`,
      [...base, category],
    );
    return rows[0];
  } catch (e) {
    if (e.code !== '42703') throw e;
    // Before migration 137 the category only survives in the remarks text.
    if (category === 'OPENING_FLOAT') {
      const err = new Error('Opening float needs database migration 137'); err.status = 409; throw err;
    }
    const { rows } = await pool.query(
      `INSERT INTO ops.cash_in_out (
         company_id, branch_id, station_id, counter_no, staff_id,
         transaction_type, amount, remarks
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id, transaction_type, amount, remarks, created_at`,
      base,
    );
    return rows[0];
  }
}

/** List cash in/out linked to a completed counter close */
export async function getCashInOutByCloseId(pool, { companyId, closeId }) {
  try {
    return await queryCashInOut(
      pool,
      `SELECT id, transaction_type, amount, remarks, created_at, category, cash_denoms
       FROM ops.cash_in_out
       WHERE company_id = $1 AND counter_close_id = $2
       ORDER BY created_at`,
      [companyId, closeId],
    );
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return [];
    throw e;
  }
}

/** List cash in/out for current session */
export async function getCashInOutList(pool, { companyId, stationId, counterNo, staffId, allStaff = false }) {
  const params = [companyId, stationId, counterNo];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND staff_id = $${params.length}`;
  }
  return queryCashInOut(
    pool,
    `SELECT id, transaction_type, amount, remarks, created_at, category, cash_denoms
     FROM ops.cash_in_out
     WHERE company_id  = $1
       AND station_id  = $2
       AND counter_no  = $3
       ${staffClause}
       AND close_status = 'PENDING'
     ORDER BY created_at`,
    params,
  );
}

/**
 * Cash in/out report with filters (date range, counter, close no).
 * Returns rows + summary totals for the same filter set.
 */
export async function listCashInOutReport(pool, {
  companyId, stationId, counterNo, dateFrom, dateTo, closeNo, limit,
}) {
  const lim = Math.min(Math.max(Number(limit) || 500, 1), 1000);
  const today = new Date().toISOString().slice(0, 10);
  const from = dateFrom || today;
  const to = dateTo || today;
  const params = [companyId, stationId, from, to];
  let counterClause = '';
  let closeClause = '';

  if (counterNo != null && counterNo !== '' && Number.isFinite(Number(counterNo))) {
    params.push(Number(counterNo));
    counterClause = ` AND cio.counter_no = $${params.length}`;
  }

  const closeTrim = String(closeNo ?? '').trim();
  if (closeTrim) {
    params.push(closeTrim.toUpperCase() === 'PENDING' ? 'PENDING' : `%${closeTrim}%`);
    if (closeTrim.toUpperCase() === 'PENDING') {
      closeClause = ` AND cio.close_status = 'PENDING'`;
    } else {
      closeClause = ` AND COALESCE(cc.close_no, '') ILIKE $${params.length}`;
    }
  }

  params.push(lim);
  const limitParam = `$${params.length}`;

  const baseFrom = `
    FROM ops.cash_in_out cio
    LEFT JOIN ops.counter_close cc
      ON cc.company_id = cio.company_id AND cc.id = cio.counter_close_id
    LEFT JOIN core.staff_master st
      ON st.company_id = cio.company_id AND st.staff_id = cio.staff_id
    WHERE cio.company_id = $1
      AND cio.station_id = $2
      AND cio.created_at::date >= $3::date
      AND cio.created_at::date <= $4::date
      ${counterClause}
      ${closeClause}`;

  try {
    const rows = await queryCashInOut(
      pool,
      `SELECT
         cio.id,
         cio.transaction_type,
         cio.amount,
         cio.remarks,
         cio.created_at, cio.category,
         cio.counter_no,
         cio.close_status,
         CASE
           WHEN cio.close_status = 'PENDING' THEN 'PENDING'
           ELSE COALESCE(cc.close_no, CAST(cio.counter_close_id AS TEXT))
         END AS counter_close_no,
         cio.counter_close_id,
         st.staff_name
       ${baseFrom}
       ORDER BY cio.created_at DESC, cio.id DESC
       LIMIT ${limitParam}`,
      params,
    );

    const { rows: sumRows } = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN cio.transaction_type = 'CASH_IN'  THEN cio.amount ELSE 0 END), 0) AS total_cash_in,
         COALESCE(SUM(CASE WHEN cio.transaction_type = 'CASH_OUT' THEN cio.amount ELSE 0 END), 0) AS total_cash_out,
         COUNT(*)::INT AS entry_count,
         COALESCE(SUM(CASE WHEN cio.transaction_type = 'CASH_IN'  THEN 1 ELSE 0 END), 0)::INT AS cash_in_count,
         COALESCE(SUM(CASE WHEN cio.transaction_type = 'CASH_OUT' THEN 1 ELSE 0 END), 0)::INT AS cash_out_count
       ${baseFrom}`,
      params.slice(0, -1),
    );

    return { rows, summary: sumRows[0] ?? {} };
  } catch (e) {
    if (e.code === '42P01') {
      return {
        rows: [],
        summary: {
          total_cash_in: 0, total_cash_out: 0, entry_count: 0,
          cash_in_count: 0, cash_out_count: 0,
        },
      };
    }
    throw e;
  }
}

const RECEIPT_LATERAL_JOIN = `
     LEFT JOIN LATERAL (
       SELECT
         COALESCE(SUM(ctm.amount) FILTER (
           WHERE UPPER(TRIM(COALESCE(ctm.payment_mode, ''))) = 'CASH'
         ), 0) AS receipt_cash,
         COALESCE(SUM(ctm.amount) FILTER (
           WHERE UPPER(TRIM(COALESCE(ctm.payment_mode, ''))) IN ('CARD', 'CREDITCARD')
         ), 0) AS receipt_card,
         COUNT(*)::INT AS receipt_count
       FROM accounts.cash_transaction_master ctm
       WHERE ctm.company_id = cc.company_id
         AND TRIM(COALESCE(ctm.counter_close_status, '')) = TRIM(cc.id::text)
         AND UPPER(COALESCE(ctm.status, 'ACTIVE')) = 'ACTIVE'
         AND UPPER(COALESCE(ctm.transaction_type, '')) IN (
           'CUSTOMER RECEIPT', 'CUSTOMER_RECEIPT', 'RECEIPT'
         )
     ) rc ON true`;

/** List past counter closes (history) with optional date range. */
export async function getCloseHistory(pool, {
  companyId, stationId, counterNo, staffId, dateFrom, dateTo, limit,
  allStaff = false,
}) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const today = new Date().toISOString().slice(0, 10);
  const from = dateFrom || today;
  const to = dateTo || today;
  const params = [companyId, stationId, counterNo, from, to];
  let staffClause = '';
  if (!allStaff) {
    params.push(staffId);
    staffClause = `AND cc.staff_id = $${params.length}`;
  }
  params.push(lim);
  const where = `
     WHERE cc.company_id = $1
       AND cc.station_id = $2
       AND cc.counter_no = $3
       AND cc.close_date::date >= $4::date
       AND cc.close_date::date <= $5::date
       ${staffClause}
     ORDER BY cc.close_date DESC, cc.id DESC
     LIMIT $${params.length}`;

  const fullSql = `
    SELECT cc.id, cc.close_no, cc.report_type, cc.close_date, cc.counter_no,
           cc.total_cash, cc.total_credit, cc.total_card, cc.gross_amount, cc.total_refund,
           cc.cash_to_be_collected, cc.collected_cash, cc.cash_difference,
           cc.card_to_be_collected, cc.collected_card, cc.card_difference,
           cc.bill_count, cc.start_bill_no, cc.end_bill_no,
           cc.credit_receipt_cash, cc.credit_receipt_card, cc.credit_receipt_count,
           st.staff_name,
           COALESCE(rc.receipt_cash, 0)  AS linked_receipt_cash,
           COALESCE(rc.receipt_card, 0)  AS linked_receipt_card,
           COALESCE(rc.receipt_count, 0) AS linked_receipt_count
    FROM ops.counter_close cc
    LEFT JOIN core.staff_master st
      ON st.company_id = cc.company_id AND st.staff_id = cc.staff_id
    ${RECEIPT_LATERAL_JOIN}
    ${where}`;

  try {
    const { rows } = await pool.query(fullSql, params);
    return rows;
  } catch (e) {
    if (e.code !== '42703') throw e;
    const { rows } = await pool.query(
      `SELECT cc.id, cc.close_no, cc.report_type, cc.close_date, cc.counter_no,
              cc.total_cash, cc.total_credit, cc.total_card, cc.gross_amount, cc.total_refund,
              cc.cash_to_be_collected, cc.collected_cash, cc.cash_difference,
              cc.bill_count, cc.start_bill_no, cc.end_bill_no,
              st.staff_name,
              COALESCE(rc.receipt_cash, 0)  AS linked_receipt_cash,
              COALESCE(rc.receipt_card, 0)  AS linked_receipt_card,
              COALESCE(rc.receipt_count, 0) AS linked_receipt_count
       FROM ops.counter_close cc
       LEFT JOIN core.staff_master st
         ON st.company_id = cc.company_id AND st.staff_id = cc.staff_id
       ${RECEIPT_LATERAL_JOIN}
       ${where}`,
      params,
    );
    return rows;
  }
}

/** Single close record detail */
export async function getCloseById(pool, { companyId, closeId }) {
  const { rows } = await pool.query(
    `SELECT * FROM ops.counter_close
     WHERE company_id = $1 AND id = $2`,
    [companyId, closeId],
  );
  return rows[0] ?? null;
}

/**
 * The POS station a close was taken on (its name is the counter people know) and that
 * station's branch. station_id comes from the terminal's enrolment, so it is reliable;
 * cc.branch_id on older closes came from the cashier's branch and can be wrong.
 */
const CLOSE_STATION_JOIN = `
       LEFT JOIN LATERAL (
         SELECT s.station_name, s.branch_id
           FROM core.station_master s
          WHERE s.company_id = cc.company_id AND s.station_id = cc.station_id
          LIMIT 1
       ) stn ON TRUE
       LEFT JOIN core.branch_master loc
         ON loc.company_id = cc.company_id AND loc.branch_id = COALESCE(stn.branch_id, cc.branch_id)`;
const CLOSE_STATION_COLS = `stn.station_name,
            COALESCE(stn.branch_id, cc.branch_id) AS location_branch_id,
            loc.branch_name AS location_name`;

/**
 * ERP admin: counter closes across stations / counters / cashiers.
 * branchId filters on the close's station branch (see CLOSE_STATION_JOIN).
 * billNo: only the close that contains that bill (sales_id = printed bill digits).
 */
export async function listClosesAdmin(pool, {
  companyId, branchId = null, stationId = null, counterNo = null, staffId = null,
  dateFrom = null, dateTo = null, billNo = null, reportType = null, limit,
}) {
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const params = [companyId];
  const where = ['cc.company_id = $1'];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };

  if (branchId != null) add('COALESCE(stn.branch_id, cc.branch_id) = ?', branchId);
  if (stationId != null) add('cc.station_id = ?', stationId);
  if (counterNo != null) add('cc.counter_no = ?', counterNo);
  if (staffId != null) add('cc.staff_id = ?', staffId);
  if (reportType) add('cc.report_type = ?', reportType);
  if (billNo != null) {
    add(`cc.id::text = (
           SELECT TRIM(sm.counter_close_status) FROM ops.sales_master sm
            WHERE sm.company_id = cc.company_id AND sm.sales_id = ?
            LIMIT 1)`, billNo);
  } else {
    if (dateFrom) add('cc.close_date::date >= ?::date', dateFrom);
    if (dateTo) add('cc.close_date::date <= ?::date', dateTo);
  }
  params.push(lim);

  const { rows } = await pool.query(
    `SELECT cc.*,
            st.staff_name,
            ${CLOSE_STATION_COLS},
            COALESCE(rc.receipt_cash, 0)  AS linked_receipt_cash,
            COALESCE(rc.receipt_card, 0)  AS linked_receipt_card,
            COALESCE(rc.receipt_count, 0) AS linked_receipt_count
       FROM ops.counter_close cc
       LEFT JOIN core.staff_master st
         ON st.company_id = cc.company_id AND st.staff_id = cc.staff_id
       ${CLOSE_STATION_JOIN}
       ${RECEIPT_LATERAL_JOIN}
      WHERE ${where.join(' AND ')}
      ORDER BY cc.close_date DESC, cc.id DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

/** Single close with cashier name (ERP admin detail). */
export async function getCloseByIdWithStaff(pool, { companyId, closeId }) {
  const { rows } = await pool.query(
    `SELECT cc.*, st.staff_name, ${CLOSE_STATION_COLS}
       FROM ops.counter_close cc
       LEFT JOIN core.staff_master st
         ON st.company_id = cc.company_id AND st.staff_id = cc.staff_id
       ${CLOSE_STATION_JOIN}
      WHERE cc.company_id = $1 AND cc.id = $2`,
    [companyId, closeId],
  );
  return rows[0] ?? null;
}

/**
 * ERP admin: tender breakdown per close, from the bills it closed.
 * Counter/salon bills carry the close id in counter_close_status; restaurant bills carry close_no.
 * Split rows win; MULTI bills without splits fall back to cash/card/credit columns.
 * Returns are netted. Rows: close_id, pay_mode, bill_count, amount,
 * return_bills (return bills in the whole close, repeated on each of its rows).
 */
export async function getTenderTotalsForCloses(pool, { companyId, closes }) {
  if (!closes?.length) return [];
  const { rows } = await pool.query(
    `WITH keys AS (
       SELECT t.close_id, t.close_id::text AS link, NULL::bigint AS station_id
         FROM unnest($2::bigint[]) AS t(close_id)
       UNION ALL
       SELECT t.close_id, TRIM(t.close_no), t.station_id
         FROM unnest($2::bigint[], $3::text[], $4::bigint[]) AS t(close_id, close_no, station_id)
        WHERE TRIM(COALESCE(t.close_no, '')) <> ''
     ),
     bills AS (
       SELECT k.close_id, sm.sales_id, sm.payment_mode, sm.amount,
              sm.cash_amount, sm.credit_card_amount, sm.credit_amount,
              (UPPER(COALESCE(sm.transaction_type, '')) IN ('RETURN', 'R') OR sm.amount < 0) AS is_return
         FROM keys k
         JOIN ops.sales_master sm
           ON sm.company_id = $1
          AND TRIM(sm.counter_close_status) = k.link
          AND (k.station_id IS NULL OR sm.station_id = k.station_id)
        WHERE COALESCE(sm.post_status, '') <> 'CANCELLED'
     ),
     splits AS (
       SELECT b.close_id, b.sales_id, b.is_return, sps.pay_mode AS mode, sps.bill_amount AS amt
         FROM bills b
         JOIN ops.sales_payment_split sps
           ON sps.company_id = $1 AND sps.sales_id = b.sales_id
          AND COALESCE(sps.is_cancelled, FALSE) = FALSE
     ),
     tenders AS (
       SELECT * FROM splits
       UNION ALL
       SELECT b.close_id, b.sales_id, b.is_return, v.mode, v.amt
         FROM bills b
         CROSS JOIN LATERAL (
           SELECT * FROM (VALUES
             ('CASH', b.cash_amount), ('CARD', b.credit_card_amount), ('CREDIT', b.credit_amount)
           ) m(mode, amt)
            WHERE UPPER(REGEXP_REPLACE(COALESCE(b.payment_mode, ''), '[\s_-]+', '', 'g'))
                  IN ('MULTI', 'MULTIPAYMENT', 'SPLIT', 'SPLITPAY')
           UNION ALL
           SELECT b.payment_mode, b.amount
            WHERE UPPER(REGEXP_REPLACE(COALESCE(b.payment_mode, ''), '[\s_-]+', '', 'g'))
                  NOT IN ('MULTI', 'MULTIPAYMENT', 'SPLIT', 'SPLITPAY')
         ) v
        WHERE NOT EXISTS (SELECT 1 FROM splits s WHERE s.sales_id = b.sales_id)
     ),
     norm AS (
       SELECT close_id, sales_id,
              CASE WHEN is_return THEN -ABS(COALESCE(amt, 0)) ELSE COALESCE(amt, 0) END AS amt,
              UPPER(REGEXP_REPLACE(COALESCE(mode, ''), '[\s_-]+', '', 'g')) AS key,
              UPPER(TRIM(COALESCE(mode, ''))) AS label
         FROM tenders
     )
     SELECT close_id,
            CASE
              WHEN key IN ('CARD', 'CREDITCARD') THEN 'CARD'
              WHEN key IN ('COMPLIMENT', 'COMPLIMENTARY') THEN 'COMPLIMENT'
              WHEN key = '' THEN 'OTHER'
              ELSE label
            END AS pay_mode,
            COUNT(DISTINCT sales_id)::INT AS bill_count,
            SUM(amt) AS amount,
            (SELECT COUNT(*) FROM bills b WHERE b.close_id = norm.close_id AND b.is_return)::INT AS return_bills
       FROM norm
      WHERE amt <> 0
      GROUP BY 1, 2
      ORDER BY 1, 2`,
    [companyId, closes.map((c) => c.id), closes.map((c) => c.close_no ?? ''), closes.map((c) => c.station_id ?? null)],
  );
  return rows;
}
