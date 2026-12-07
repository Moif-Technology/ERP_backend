/**
 * Back-office sales: quotation / DO refs (029) + receipt ledger (031).
 */
import { saleOnlyFilter } from './salesReturnEntry.repository.js';
import { VD_RECEIVABLE_OS_EXPR } from '../../accounts/lib/voucherOutstanding.js';

export async function getSaleMaster(pool, companyId, salesId) {
  const { rows } = await pool.query(
    `SELECT sm.*
     FROM ops.sales_master sm
     WHERE sm.company_id = $1 AND sm.sales_id = $2
       AND ${saleOnlyFilter('sm')}
     LIMIT 1`,
    [companyId, salesId],
  );
  return rows[0] || null;
}

export async function updateSalesMasterForEdit(client, companyId, salesId, row) {
  await client.query(
    `UPDATE ops.sales_master SET
       customer_id = $3,
       counter_no = $4,
       payment_mode = $5,
       credit_card_no = $6,
       amount = $7,
       cash_amount = $8,
       credit_amount = $9,
       credit_card_amount = $10,
       paid_amount = $11,
       balance_paid = $12,
       discount_amount = $13,
       subtotal_amount = $14,
       taxable_amount = $15,
       tax_1_amount = $16,
       tax_1_rate = $17,
       round_off_adjustment = $18,
       remarks = $19,
       modified_by = $20,
       modified_at = NOW()
     WHERE company_id = $1 AND sales_id = $2`,
    [
      companyId,
      salesId,
      row.customerId,
      row.counterNo,
      row.paymentMode,
      row.creditCardNo,
      row.amount,
      row.cashAmount,
      row.creditAmount,
      row.creditCardAmount,
      row.paidAmount,
      row.balancePaid,
      row.discountAmount,
      row.subtotalAmount,
      row.taxableAmount,
      row.tax1Amount,
      row.tax1Rate,
      row.roundOffAdj,
      row.remarks,
      row.modifiedBy,
    ],
  );
}

export async function deleteSalesPaymentSplits(client, companyId, salesId) {
  await client.query(
    `DELETE FROM ops.sales_payment_split
     WHERE company_id = $1 AND sales_id = $2`,
    [companyId, salesId],
  );
}

export async function nextBillNo(client, companyId, branchId) {
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(bill_no), 0) + 1 AS n
     FROM ops.sales_master
     WHERE company_id = $1 AND branch_id = $2`,
    [companyId, branchId],
  );
  return Number(rows[0].n);
}

export async function insertSalesMaster(client, row) {
  const {
    companyId, salesId, branchId, kotMasterId, counterNo, billNo,
    customerId, paymentMode, creditCardNo,
    amount, cashAmount, creditAmount, creditCardAmount, paidAmount, balancePaid, discountAmount,
    subtotalAmount, taxableAmount,
    tax1Amount, tax2Amount, tax3Amount,
    tax1Rate, tax2Rate, tax3Rate,
    roundOffAdj,
    waiterId, tableId, areaId, noOfCustomers, staffId, remarks,
    entrySource = 'ERP',
    createdBy, modifiedBy,
  } = row;
  await client.query(
    `INSERT INTO ops.sales_master (
        company_id, sales_id, branch_id, kot_master_id, counter_no, bill_no,
        bill_date, bill_time, customer_id, payment_mode, credit_card_no,
        amount, cash_amount, credit_amount, credit_card_amount, paid_amount, balance_paid, discount_amount,
        subtotal_amount, taxable_amount,
        tax_1_amount, tax_2_amount, tax_3_amount,
        tax_1_rate, tax_2_rate, tax_3_rate,
        round_off_adjustment,
        waiter_id, table_id, area_id, no_of_customers, staff_id, remarks,
        entry_source, created_by, modified_by
      ) VALUES (
        $1,$2,$3,$4,$5,$6, NOW(), NOW(), $7,$8,$9,
        $10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,
        $32,$33,$34
      )`,
    [
      companyId, salesId, branchId, kotMasterId, counterNo, billNo,
      customerId, paymentMode, creditCardNo,
      amount, cashAmount, creditAmount, creditCardAmount, paidAmount, balancePaid, discountAmount,
      subtotalAmount, taxableAmount,
      tax1Amount, tax2Amount, tax3Amount,
      tax1Rate, tax2Rate, tax3Rate,
      roundOffAdj,
      waiterId, tableId, areaId, noOfCustomers, staffId, remarks,
      entrySource, createdBy, modifiedBy,
    ]
  );
}

export async function updateSalesMasterErpFields(client, companyId, salesId, fields) {
  const qid =
    fields.quotationId != null && Number.isFinite(Number(fields.quotationId)) && Number(fields.quotationId) >= 1
      ? Math.trunc(Number(fields.quotationId))
      : null;
  const did =
    fields.deliveryOrderId != null &&
    Number.isFinite(Number(fields.deliveryOrderId)) &&
    Number(fields.deliveryOrderId) >= 1
      ? Math.trunc(Number(fields.deliveryOrderId))
      : null;
  const lid =
    fields.receiptLedgerId != null &&
    Number.isFinite(Number(fields.receiptLedgerId)) &&
    Number(fields.receiptLedgerId) >= 1
      ? Math.trunc(Number(fields.receiptLedgerId))
      : null;
  await client.query(
    `UPDATE ops.sales_master
     SET quotation_id = $3,
         delivery_order_id = $4,
         receipt_ledger_id = $5
     WHERE company_id = $1 AND sales_id = $2`,
    [companyId, salesId, qid, did, lid]
  );
}

/**
 * Manual (paper) bill no given while the till was down, bill entered online later (migration 154).
 * Kept apart from offline_bill_no so the OFFLINE badge stays for real offline bills. Allowed on posted bills:
 * it touches no amounts or vouchers. Returns false when the sale is not in this branch.
 */
export async function updateSaleLocalBillNo(db, companyId, branchId, salesId, localBillNo, modifiedBy) {
  const { rowCount } = await db.query(
    `UPDATE ops.sales_master
     SET local_bill_no = $4, modified_by = $5, modified_at = NOW()
     WHERE company_id = $1 AND branch_id = $2 AND sales_id = $3`,
    [companyId, branchId, salesId, localBillNo, modifiedBy],
  );
  return rowCount > 0;
}

export async function getSaleCustomerId(db, companyId, branchId, salesId) {
  const { rows } = await db.query(
    `SELECT customer_id FROM ops.sales_master
     WHERE company_id = $1 AND branch_id = $2 AND sales_id = $3`,
    [companyId, branchId, salesId],
  );
  if (!rows.length) return undefined;
  return rows[0].customer_id != null ? Number(rows[0].customer_id) : null;
}

export async function updateSaleCustomerId(db, companyId, branchId, salesId, customerId, modifiedBy) {
  await db.query(
    `UPDATE ops.sales_master
     SET customer_id = $4, modified_by = $5, modified_at = NOW()
     WHERE company_id = $1 AND branch_id = $2 AND sales_id = $3`,
    [companyId, branchId, salesId, customerId, modifiedBy],
  );
}

/**
 * Moves this bill's sale + receipt voucher lines from the old customer's receivable ledger
 * (account_no = customer_code) to the new ledger, so outstanding follows the bill.
 */
const SALE_CUSTOMER_LINES_WHERE = `
     vm.company_id = $1 AND vm.branch_id = $2 AND vm.voucher_posted_id = $3
       AND UPPER(TRIM(COALESCE(vm.creation_mode, ''))) IN ('INVENTORYACCOUNTS', 'COUNTER-POS', 'SALON-POS')
       AND vd.company_id = vm.company_id AND vd.voucher_master_id = vm.voucher_master_id
       AND ah.company_id = vd.company_id AND ah.account_id = vd.account_id
       AND cm.company_id = vd.company_id AND cm.customer_id = $4
       AND ah.account_no = cm.customer_code`;

export async function moveSaleVoucherCustomerLines(db, companyId, branchId, salesId, oldCustomerId, newLedgerId) {
  const { rowCount } = await db.query(
    `UPDATE accounts.voucher_detail vd
     SET account_id = $5
     FROM accounts.voucher_master vm, accounts.account_head_master ah, biz.customer_master cm
     WHERE ${SALE_CUSTOMER_LINES_WHERE}`,
    [companyId, branchId, salesId, oldCustomerId, newLedgerId],
  );
  return rowCount;
}

/** How many of this bill's voucher lines sit on the customer's receivable ledger. */
export async function countSaleVoucherCustomerLines(db, companyId, branchId, salesId, customerId) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n
     FROM accounts.voucher_detail vd, accounts.voucher_master vm, accounts.account_head_master ah, biz.customer_master cm
     WHERE ${SALE_CUSTOMER_LINES_WHERE}
       AND (vd.record_status IS NULL OR TRIM(UPPER(vd.record_status)) = 'ACTIVE')`,
    [companyId, branchId, salesId, customerId],
  );
  return rows[0]?.n ?? 0;
}

export async function getSaleById(pool, companyId, branchId, salesId) {
  const { rows } = await pool.query(
    `SELECT
       to_jsonb(sm)->>'local_bill_no' AS local_bill_no,
       sm.sales_id, sm.branch_id, sm.bill_no, sm.invoice_no,
       sm.bill_date, sm.bill_time, sm.counter_no, sm.payment_mode,
       sm.customer_id, cm.customer_name, cm.customer_code,
       sm.subtotal_amount, sm.discount_amount,
       COALESCE(sm.tax_1_amount,0)+COALESCE(sm.tax_2_amount,0)+COALESCE(sm.tax_3_amount,0) AS tax_amount,
       sm.round_off_adjustment, sm.amount, sm.remarks,
       sm.quotation_id, sm.delivery_order_id, sm.post_status,
       -- Status labels on the sale detail screens (Return / Cancelled / Offline / Van)
       sm.entry_source, sm.transaction_type,
       to_jsonb(sm)->>'offline_bill_no' AS offline_bill_no,
       to_jsonb(sm)->>'void_reason' AS void_reason,
       ((to_jsonb(sm)->>'void_at')::timestamp AT TIME ZONE current_setting('TimeZone')) AS void_at,
       COALESCE(vst.staff_name, to_jsonb(sm)->>'void_by') AS void_by_name,
       COALESCE(
         json_agg(
           json_build_object(
             'salesChildId', sc.sales_child_id,
             'productId',    sc.product_id,
             'shortDescription', sc.short_description,
             'qty',          sc.qty,
             'unitPrice',    sc.unit_price,
             'unitCost',     sc.unit_cost,
             'packQty',      sc.pack_qty,
             'discountAmount', sc.discount_amount,
             'subtotalAmount', sc.subtotal_amount,
             'tax1Rate',     sc.tax_1_rate,
             'tax1Amount',   sc.tax_1_amount,
             'lineTotal',    sc.line_total,
             'quotationId',  sc.quotation_id,
             'doId',         sc.do_id,
             'barcode',      pm.barcode,
             'ownRefNo',     pm.own_ref_no
           ) ORDER BY sc.sales_child_id
         ) FILTER (WHERE sc.sales_child_id IS NOT NULL),
         '[]'::json
       ) AS lines
     FROM ops.sales_master sm
     LEFT JOIN biz.customer_master cm
       ON cm.company_id = sm.company_id AND cm.customer_id = sm.customer_id
     LEFT JOIN ops.sales_child sc
       ON sc.company_id = sm.company_id AND sc.sales_id = sm.sales_id
     LEFT JOIN core.product_master pm
       ON pm.company_id = sm.company_id AND pm.product_id = sc.product_id
     LEFT JOIN core.staff_master vst
       ON vst.company_id = sm.company_id AND vst.staff_id::text = to_jsonb(sm)->>'void_by'
     WHERE sm.company_id = $1 AND sm.branch_id = $2 AND sm.sales_id = $3
     GROUP BY
       sm.sales_id, sm.branch_id, sm.bill_no, sm.invoice_no,
       sm.bill_date, sm.bill_time, sm.counter_no, sm.payment_mode,
       sm.customer_id, cm.customer_name, cm.customer_code,
       sm.subtotal_amount, sm.discount_amount,
       sm.tax_1_amount, sm.tax_2_amount, sm.tax_3_amount,
       sm.round_off_adjustment, sm.amount, sm.remarks,
       sm.quotation_id, sm.delivery_order_id, sm.post_status,
       sm.entry_source, sm.transaction_type, vst.staff_name,
       to_jsonb(sm)->>'local_bill_no', to_jsonb(sm)->>'offline_bill_no',
       to_jsonb(sm)->>'void_reason', to_jsonb(sm)->>'void_at', to_jsonb(sm)->>'void_by'`,
    [companyId, branchId, salesId],
  );
  return rows[0] || null;
}

/**
 * Real payment / who / where of a saved bill for the sale detail screen (ERP-typed and till bills).
 * Card ref = sales_payment_split.ref_no. created_by holds a staff id (till) or a name (ERP / salon).
 */
export async function getSalePayment(pool, companyId, salesId) {
  const { rows } = await pool.query(
    `SELECT sm.counter_close_status, sm.hold_status, sm.cash_amount, sm.credit_card_amount, sm.credit_amount,
            sm.paid_amount, sm.balance_paid, sm.credit_card_no, sm.bill_date, sm.bill_time, sm.taxable_amount,
            to_jsonb(sm)->>'receipt_ledger_id' AS receipt_ledger_id,
            COALESCE(st.staff_name, sp.staff_name) AS cashier_name,
            COALESCE(cb.staff_name, NULLIF(TRIM(sm.created_by), '')) AS entered_by_name,
            COALESCE(stn.station_name, bm.branch_name) AS station_name,
            bm.branch_name,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'payMode', sps.pay_mode, 'amount', sps.bill_amount, 'refNo', COALESCE(sps.ref_no, ''))
                     ORDER BY sps.payer_no)
                FROM ops.sales_payment_split sps
               WHERE sps.company_id = sm.company_id AND sps.sales_id = sm.sales_id
                 AND COALESCE(sps.is_cancelled, false) = false
            ), '[]'::json) AS splits
       FROM ops.sales_master sm
       LEFT JOIN core.staff_master st
         ON st.company_id = sm.company_id AND st.staff_id = sm.staff_id
       -- Salon bills store the staff row id (PK) in staff_id.
       LEFT JOIN core.staff_master sp
         ON sp.company_id = sm.company_id AND sp.id = sm.staff_id AND UPPER(COALESCE(sm.entry_source, '')) = 'SALON-POS'
       LEFT JOIN core.staff_master cb
         ON cb.company_id = sm.company_id AND TRIM(sm.created_by) ~ '^[0-9]+$' AND cb.staff_id::text = TRIM(sm.created_by)
       LEFT JOIN core.branch_master bm
         ON bm.company_id = sm.company_id AND bm.branch_id = sm.branch_id
       LEFT JOIN LATERAL (
         SELECT s.station_name FROM core.station_master s
          WHERE s.company_id = sm.company_id AND s.station_id = sm.station_id
          LIMIT 1
       ) stn ON true
      WHERE sm.company_id = $1 AND sm.sales_id = $2`,
    [companyId, salesId],
  );
  return rows[0] || null;
}

export async function updateSalesPostStatus(client, companyId, salesId, branchId, postStatus) {
  await client.query(
    `UPDATE ops.sales_master
     SET post_status = $4, modified_at = NOW()
     WHERE company_id = $1 AND sales_id = $2 AND branch_id = $3`,
    [companyId, salesId, branchId, postStatus],
  );
}

export async function syncSalesPostStatusFromPostedVouchers(pool, companyId, branchId) {
  await pool.query(
    `UPDATE ops.sales_master sm
     SET post_status = 'POSTED', modified_at = NOW()
     FROM accounts.voucher_master vm
     WHERE sm.company_id = $1
       AND ($2::bigint IS NULL OR sm.branch_id = $2) -- null = every branch
       AND vm.company_id = sm.company_id
       AND vm.branch_id = sm.branch_id
       AND vm.voucher_posted_id = sm.sales_id
       AND UPPER(TRIM(COALESCE(vm.creation_mode, ''))) IN (
             'INVENTORYACCOUNTS', 'COUNTER-POS', 'SALON-POS'
           )
       AND UPPER(COALESCE(vm.post_status, 'PENDING')) = 'POSTED'
       AND UPPER(COALESCE(sm.post_status, 'DRAFT')) NOT IN ('POSTED', 'CANCELLED')`,
    [companyId, branchId],
  );
}

// Pay-mode names as stored by every POS / ERP screen (see report.repository BILL_MODE).
const BILL_MODE_SQL = `UPPER(REPLACE(COALESCE(sm.payment_mode, ''), ' ', ''))`;
const SPLIT_MODE_SQL = `UPPER(REPLACE(COALESCE(sps.pay_mode, ''), ' ', ''))`;
const CARD_MODES = `'CARD', 'CREDITCARD', 'CC'`;
const MULTI_MODES = `'MULTI', 'MULTIPAY', 'MULTIPAYMENT', 'SPLIT', 'SPLITPAY'`;

/**
 * @param {object} [opts]
 * @param {boolean} [opts.includeReturns] also list RETURN bills (Sales List shows Sale + Return)
 * @param {string|null} [opts.dateFrom] YYYY-MM-DD, validated by the service
 * @param {string|null} [opts.dateTo]   YYYY-MM-DD, validated by the service
 */
export async function listSales(pool, companyId, branchId, limit, offset, opts = {}) {
  const { includeReturns = false, dateFrom = null, dateTo = null } = opts;
  // ponytail: a dated query may fetch up to 1000 bills so period totals add up; paginate server-side if stores outgrow it
  const maxLim = dateFrom || dateTo ? 1000 : 200;
  const lim = Math.min(Math.max(Number(limit) || 50, 1), maxLim);
  const off = Math.max(Number(offset) || 0, 0);
  const params = [companyId, branchId];
  // branchId null = every branch of the company (Sales List "All branches").
  const where = ['sm.company_id = $1', '($2::bigint IS NULL OR sm.branch_id = $2)'];
  if (!includeReturns) where.push(saleOnlyFilter('sm'));
  if (dateFrom) { params.push(dateFrom); where.push(`sm.bill_date::date >= $${params.length}::date`); }
  if (dateTo) { params.push(dateTo); where.push(`sm.bill_date::date <= $${params.length}::date`); }
  params.push(lim, off);
  await syncSalesPostStatusFromPostedVouchers(pool, companyId, branchId);
  const { rows } = await pool.query(
    `SELECT sm.sales_id,
            sm.branch_id,
            sm.counter_no,
            sm.bill_no,
            sm.invoice_no,
            sm.entry_source,
            to_jsonb(sm)->>'offline_bill_no' AS offline_bill_no, -- column from migration 138; NULL before it
            to_jsonb(sm)->>'local_bill_no' AS local_bill_no, -- manual paper bill no (migration 154)
            sm.bill_date,
            sm.bill_time,
            sm.payment_mode,
            sm.post_status AS sale_post_status,
            sm.record_status,
            sm.transaction_type,
            sm.customer_id,
            cm.customer_code,
            cm.customer_name,
            cm.customer_tax_reg_no,
            st.staff_name,
            sm.subtotal_amount,
            sm.discount_amount,
            COALESCE(sm.tax_1_amount, 0) + COALESCE(sm.tax_2_amount, 0) + COALESCE(sm.tax_3_amount, 0) AS tax_amount,
            sm.round_off_adjustment,
            sm.amount,
            sm.remarks,
            -- Till cancel audit (migration 136; NULL before it). void_by holds the approver's staff_id.
            to_jsonb(sm)->>'void_reason' AS void_reason,
            -- void_at is a naive NOW() in the DB zone (UTC); tag the zone so the browser shows local time.
            ((to_jsonb(sm)->>'void_at')::timestamp AT TIME ZONE current_setting('TimeZone')) AS void_at,
            COALESCE(vst.staff_name, to_jsonb(sm)->>'void_by') AS void_by_name,
            sm.quotation_id,
            sm.delivery_order_id,
            sv.voucher_post_status,
            sv.voucher_master_id,
            COALESCE(osb.outstanding_balance, 0)::numeric AS outstanding_balance,
            -- Counter/salon bills store the close id in counter_close_status; restaurant bills store the close no.
            CASE
              WHEN cc.id IS NOT NULL THEN COALESCE(cc.close_no, 'Z-' || cc.id::text)
              WHEN UPPER(COALESCE(NULLIF(TRIM(sm.counter_close_status), ''), 'PENDING')) = 'PENDING' THEN NULL
              ELSE TRIM(sm.counter_close_status)
            END AS counter_close_no,
            NULLIF(TRIM(sm.counter_close_status), '') AS counter_close_status,
            cref.card_ref_no,
            stn.station_name,
            -- Cash / Card per bill, same rule as the Sales Summary report: split rows win, else the bill's own mode.
            CASE WHEN cref.split_rows > 0 THEN ABS(COALESCE(cref.sp_cash, 0))
                 WHEN ${BILL_MODE_SQL} IN ('', 'CASH') THEN ABS(COALESCE(sm.amount, 0))
                 WHEN ${BILL_MODE_SQL} IN (${MULTI_MODES}) THEN ABS(COALESCE(sm.cash_amount, 0))
                 ELSE 0 END AS cash_amt,
            CASE WHEN cref.split_rows > 0 THEN ABS(COALESCE(cref.sp_card, 0))
                 WHEN ${BILL_MODE_SQL} IN (${CARD_MODES}) THEN ABS(COALESCE(sm.amount, 0))
                 WHEN ${BILL_MODE_SQL} IN (${MULTI_MODES}) THEN ABS(COALESCE(sm.credit_card_amount, 0))
                 ELSE 0 END AS card_amt
     FROM ops.sales_master sm
     LEFT JOIN ops.counter_close cc
       ON cc.company_id = sm.company_id
      AND cc.id::text = TRIM(sm.counter_close_status)
     LEFT JOIN LATERAL (
       -- ref_no comes from the root migration tree; read via jsonb so older schemas don't break the list.
       -- Card ref = refs on card splits only (a split bill's voucher no is not a card ref).
       SELECT string_agg(DISTINCT NULLIF(TRIM(to_jsonb(sps)->>'ref_no'), ''), ', ')
                FILTER (WHERE ${SPLIT_MODE_SQL} IN (${CARD_MODES})) AS card_ref_no,
              COUNT(*)::int AS split_rows,
              SUM(sps.bill_amount) FILTER (WHERE ${SPLIT_MODE_SQL} = 'CASH') AS sp_cash,
              SUM(sps.bill_amount) FILTER (WHERE ${SPLIT_MODE_SQL} IN (${CARD_MODES})) AS sp_card
       FROM ops.sales_payment_split sps
       WHERE sps.company_id = sm.company_id
         AND sps.sales_id = sm.sales_id
         AND COALESCE((to_jsonb(sps)->>'is_cancelled')::boolean, false) = false
     ) cref ON true
     LEFT JOIN biz.customer_master cm
       ON cm.company_id = sm.company_id
      AND cm.customer_id = sm.customer_id
     LEFT JOIN core.staff_master st
       ON st.company_id = sm.company_id
      AND st.staff_id = sm.staff_id
     LEFT JOIN core.staff_master vst
       ON vst.company_id = sm.company_id
      AND vst.staff_id::text = to_jsonb(sm)->>'void_by'
     LEFT JOIN LATERAL (
       -- POS station the bill was rung on: its name is the counter (counter_no is 1 on unnumbered stations).
       SELECT s.station_name FROM core.station_master s
        WHERE s.company_id = sm.company_id AND s.station_id = sm.station_id
        LIMIT 1
     ) stn ON true
     LEFT JOIN LATERAL (
       SELECT vm.voucher_master_id,
              UPPER(COALESCE(vm.post_status, 'PENDING')) AS voucher_post_status
       FROM accounts.voucher_master vm
       WHERE vm.company_id = sm.company_id
         AND vm.branch_id = sm.branch_id
         AND vm.voucher_posted_id = sm.sales_id
         AND UPPER(TRIM(COALESCE(vm.creation_mode, ''))) IN (
               'INVENTORYACCOUNTS', 'COUNTER-POS', 'SALON-POS'
             )
         AND (vm.record_status IS NULL OR TRIM(UPPER(vm.record_status)) = 'ACTIVE')
       ORDER BY
         CASE UPPER(TRIM(COALESCE(vm.creation_mode, '')))
           WHEN 'INVENTORYACCOUNTS' THEN 0
           WHEN 'COUNTER-POS' THEN 1
           WHEN 'SALON-POS' THEN 1
           ELSE 2
         END,
         vm.voucher_master_id ASC
       LIMIT 1
     ) sv ON true
     LEFT JOIN LATERAL (
       SELECT COALESCE(
                (
                  SELECT SUM(${VD_RECEIVABLE_OS_EXPR})
                  FROM accounts.voucher_master vm
                  INNER JOIN accounts.voucher_detail vd
                    ON vd.company_id = vm.company_id
                   AND vd.voucher_master_id = vm.voucher_master_id
                  INNER JOIN accounts.account_head_master ah
                    ON ah.company_id = vd.company_id
                   AND ah.account_id = vd.account_id
                   AND ah.account_no = cm.customer_code
                   AND (ah.record_status IS NULL OR TRIM(UPPER(ah.record_status)) = 'ACTIVE')
                  WHERE vm.company_id = sm.company_id
                    AND vm.branch_id = sm.branch_id
                    AND vm.voucher_posted_id = sm.sales_id
                    AND UPPER(TRIM(COALESCE(vm.creation_mode, ''))) IN (
                          'INVENTORYACCOUNTS', 'COUNTER-POS', 'SALON-POS'
                        )
                    AND UPPER(COALESCE(vm.post_status, 'PENDING')) = 'POSTED'
                    AND (vd.record_status IS NULL OR TRIM(UPPER(vd.record_status)) = 'ACTIVE')
                    AND vd.debit_amount > 0
                ),
                NULLIF(sm.outstanding_balance::numeric, 0),
                NULLIF(sm.credit_amount::numeric, 0),
                CASE
                  WHEN UPPER(TRIM(COALESCE(sm.payment_mode, ''))) = 'CREDIT'
                  THEN sm.amount::numeric
                  ELSE 0
                END,
                0
              )::numeric AS outstanding_balance
     ) osb ON true
     WHERE ${where.join('\n       AND ')}
     ORDER BY sm.bill_date DESC, sm.sales_id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return rows;
}

/** Last unit price this product was sold to the customer (most recent sale line). */
export async function getLastCustomerSalePrice(
  pool,
  companyId,
  branchId,
  customerId,
  productId,
  excludeSalesId = null,
) {
  const params = [companyId, branchId, customerId, productId];
  let excludeClause = '';
  if (excludeSalesId != null && Number.isFinite(Number(excludeSalesId)) && Number(excludeSalesId) >= 1) {
    params.push(Math.trunc(Number(excludeSalesId)));
    excludeClause = ` AND sm.sales_id <> $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT sc.unit_price,
            sm.bill_date,
            sm.bill_no,
            sm.sales_id
     FROM ops.sales_child sc
     INNER JOIN ops.sales_master sm
       ON sm.company_id = sc.company_id AND sm.sales_id = sc.sales_id
     WHERE sm.company_id = $1
       AND sm.branch_id = $2
       AND sm.customer_id = $3
       AND sc.product_id = $4
       AND ${saleOnlyFilter('sm')}
       AND COALESCE(sm.record_status, 'ACTIVE') NOT IN ('CANCELLED', 'DELETED')
       ${excludeClause}
     ORDER BY sm.bill_date DESC NULLS LAST,
              sm.bill_time DESC NULLS LAST,
              sm.sales_id DESC,
              sc.sales_child_id DESC
     LIMIT 1`,
    params,
  );
  return rows[0] || null;
}

/** Sale lines of one product, newest first. branchId null = every branch (counters are branches). */
export async function listProductSaleLines(pool, companyId, productId, branchId, limit) {
  const params = [companyId, productId, limit];
  let branchClause = '';
  if (branchId != null) {
    params.push(branchId);
    branchClause = ` AND sm.branch_id = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT sm.sales_id,
            sm.bill_no,
            sm.bill_date,
            sm.branch_id,
            bm.branch_name,
            sm.entry_source,
            cm.customer_name,
            sc.qty,
            sc.unit_price,
            sc.line_total
     FROM ops.sales_child sc
     INNER JOIN ops.sales_master sm
       ON sm.company_id = sc.company_id AND sm.sales_id = sc.sales_id
     LEFT JOIN core.branch_master bm
       ON bm.company_id = sm.company_id AND bm.branch_id = sm.branch_id
     LEFT JOIN biz.customer_master cm
       ON cm.company_id = sm.company_id AND cm.customer_id = sm.customer_id
     WHERE sm.company_id = $1
       AND sc.product_id = $2
       AND ${saleOnlyFilter('sm')}
       AND COALESCE(sm.record_status, 'ACTIVE') NOT IN ('CANCELLED', 'DELETED')${branchClause}
     ORDER BY sm.bill_date DESC NULLS LAST,
              sm.bill_time DESC NULLS LAST,
              sm.sales_id DESC,
              sc.sales_child_id DESC
     LIMIT $3`,
    params,
  );
  return rows;
}
