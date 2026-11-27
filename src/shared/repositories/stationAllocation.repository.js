// Station stock allocation (migration 139): per-station selling limit on top of branch stock.
// No row for (station, product) = no limit.

/** Map productId -> remaining_qty for products that have a limit at this station. */
export async function getRemainingMap(conn, companyId, stationId, productIds) {
  if (!productIds.length) return new Map();
  const { rows } = await conn.query(
    `SELECT product_id, remaining_qty FROM ops.station_stock_allocation
      WHERE company_id = $1 AND station_id = $2 AND product_id = ANY($3::bigint[])`,
    [companyId, stationId, productIds],
  );
  return new Map(rows.map((r) => [Number(r.product_id), Number(r.remaining_qty)]));
}

/** Sale (-) / return or void (+). No-op when the product has no limit at this station. */
export async function adjustRemaining(conn, { companyId, stationId, productId, delta }) {
  await conn.query(
    `UPDATE ops.station_stock_allocation
        SET remaining_qty = remaining_qty + $4, modified_at = CURRENT_TIMESTAMP
      WHERE company_id = $1 AND station_id = $2 AND product_id = $3`,
    [companyId, stationId, productId, delta],
  );
}

/** Admin sets the limit; qty null removes it. Logged. */
export async function setRemaining(conn, { companyId, branchId, stationId, productId, qty, by }) {
  const { rows: old } = await conn.query(
    `SELECT remaining_qty FROM ops.station_stock_allocation
      WHERE company_id = $1 AND station_id = $2 AND product_id = $3`,
    [companyId, stationId, productId],
  );
  const oldQty = old.length ? Number(old[0].remaining_qty) : null;
  if (qty == null) {
    await conn.query(
      `DELETE FROM ops.station_stock_allocation
        WHERE company_id = $1 AND station_id = $2 AND product_id = $3`,
      [companyId, stationId, productId],
    );
  } else {
    await conn.query(
      `INSERT INTO ops.station_stock_allocation
         (company_id, branch_id, station_id, product_id, remaining_qty, modified_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (company_id, station_id, product_id)
       DO UPDATE SET remaining_qty = EXCLUDED.remaining_qty, branch_id = EXCLUDED.branch_id,
                     modified_at = CURRENT_TIMESTAMP, modified_by = EXCLUDED.modified_by`,
      [companyId, branchId, stationId, productId, qty, by],
    );
  }
  if (oldQty !== qty) {
    await insertLog(conn, { companyId, stationId, productId, action: 'SET', oldQty, newQty: qty, by });
  }
}

export async function insertLog(conn, { companyId, stationId, productId, action, oldQty = null, newQty = null, salesId = null, by }) {
  await conn.query(
    `INSERT INTO ops.station_stock_allocation_log
       (company_id, station_id, product_id, action, old_qty, new_qty, sales_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [companyId, stationId, productId, action, oldQty, newQty, salesId, by],
  );
}

/** Counter POS stations of a branch with this product's limit (null = no limit). */
export async function listForProduct(conn, companyId, branchId, productId) {
  const { rows } = await conn.query(
    `SELECT s.station_id, s.station_name, s.counter_no, a.remaining_qty, a.modified_at, a.modified_by
       FROM core.station_master s
       LEFT JOIN ops.station_stock_allocation a
         ON a.company_id = s.company_id AND a.station_id = s.station_id AND a.product_id = $3
      WHERE s.company_id = $1 AND s.branch_id = $2 AND s.is_deleted = FALSE
        AND s.station_type = 'COUNTER_POS'
      ORDER BY s.counter_no, s.station_id`,
    [companyId, branchId, productId],
  );
  return rows;
}

export async function insertRequest(conn, { companyId, branchId, stationId, productId, qty, by }) {
  const { rows } = await conn.query(
    `INSERT INTO ops.station_stock_request
       (company_id, branch_id, station_id, product_id, requested_qty, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [companyId, branchId, stationId, productId, qty, by],
  );
  return Number(rows[0].id);
}

export async function listRequests(conn, companyId, status) {
  const { rows } = await conn.query(
    `SELECT r.id, r.branch_id, r.station_id, r.product_id, r.requested_qty, r.status,
            r.requested_by, r.created_at, s.station_name, p.product_name, b.branch_name,
            st.staff_name AS requested_by_name, a.remaining_qty
       FROM ops.station_stock_request r
       LEFT JOIN core.station_master s ON s.company_id = r.company_id AND s.station_id = r.station_id
       LEFT JOIN core.product_master p ON p.company_id = r.company_id AND p.product_id = r.product_id
       LEFT JOIN core.branch_master b ON b.company_id = r.company_id AND b.branch_id = r.branch_id
       LEFT JOIN core.staff_master st ON st.company_id = r.company_id AND st.staff_id::text = r.requested_by
       LEFT JOIN ops.station_stock_allocation a
         ON a.company_id = r.company_id AND a.station_id = r.station_id AND a.product_id = r.product_id
      WHERE r.company_id = $1 AND r.status = $2
      ORDER BY r.created_at DESC
      LIMIT 50`,
    [companyId, status],
  );
  return rows;
}

export async function getRequest(conn, companyId, id) {
  const { rows } = await conn.query(
    `SELECT * FROM ops.station_stock_request WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [companyId, id],
  );
  return rows[0] ?? null;
}

export async function resolveRequest(conn, { companyId, id, status, by }) {
  await conn.query(
    `UPDATE ops.station_stock_request
        SET status = $3, resolved_by = $4, resolved_at = CURRENT_TIMESTAMP
      WHERE company_id = $1 AND id = $2`,
    [companyId, id, status, by],
  );
}
