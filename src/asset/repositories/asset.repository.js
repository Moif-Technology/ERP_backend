/** Data access for schema `asset` (company scoped, soft delete via record_status). */

const n = (v) => (v == null ? null : Number(v));

// ── Categories ───────────────────────────────────────────────────────────────

export async function listCategories(db, companyId) {
  const { rows } = await db.query(
    `SELECT c.id, c.category_name,
            (SELECT COUNT(*) FROM asset.asset_master a
              WHERE a.category_id = c.id AND a.record_status <> 'DELETED') AS asset_count
       FROM asset.category_master c
      WHERE c.company_id = $1 AND c.record_status <> 'DELETED'
      ORDER BY c.category_name`,
    [companyId]
  );
  return rows.map((r) => ({ id: n(r.id), categoryName: r.category_name, assetCount: n(r.asset_count) }));
}

export async function categoryExists(db, companyId, id) {
  const { rows } = await db.query(
    `SELECT 1 FROM asset.category_master WHERE company_id = $1 AND id = $2 AND record_status <> 'DELETED'`,
    [companyId, id]
  );
  return rows.length > 0;
}

export async function insertCategory(db, { companyId, categoryName, actor }) {
  const { rows } = await db.query(
    `INSERT INTO asset.category_master (company_id, category_name, created_by, modified_by)
     VALUES ($1, $2, $3, $3) RETURNING id, category_name`,
    [companyId, categoryName, actor]
  );
  return { id: n(rows[0].id), categoryName: rows[0].category_name };
}

export async function updateCategory(db, { companyId, id, categoryName, actor }) {
  const { rowCount } = await db.query(
    `UPDATE asset.category_master SET category_name = $3, modified_by = $4, modified_at = NOW()
      WHERE company_id = $1 AND id = $2 AND record_status <> 'DELETED'`,
    [companyId, id, categoryName, actor]
  );
  return rowCount > 0;
}

export async function categoryHasAssets(db, companyId, id) {
  const { rows } = await db.query(
    `SELECT 1 FROM asset.asset_master
      WHERE company_id = $1 AND category_id = $2 AND record_status <> 'DELETED' LIMIT 1`,
    [companyId, id]
  );
  return rows.length > 0;
}

export async function softDeleteCategory(db, { companyId, id, actor }) {
  const { rowCount } = await db.query(
    `UPDATE asset.category_master SET record_status = 'DELETED', modified_by = $3, modified_at = NOW()
      WHERE company_id = $1 AND id = $2 AND record_status <> 'DELETED'`,
    [companyId, id, actor]
  );
  return rowCount > 0;
}

// ── Reasons ──────────────────────────────────────────────────────────────────

export async function listReasons(db, companyId, type) {
  const { rows } = await db.query(
    `SELECT id, reason_type, reason_name FROM asset.reason_master
      WHERE company_id = $1 AND record_status <> 'DELETED' AND ($2::text IS NULL OR reason_type = $2)
      ORDER BY reason_type, reason_name`,
    [companyId, type ?? null]
  );
  return rows.map((r) => ({ id: n(r.id), reasonType: r.reason_type, reasonName: r.reason_name }));
}

export async function reasonMatches(db, companyId, id, type) {
  const { rows } = await db.query(
    `SELECT 1 FROM asset.reason_master
      WHERE company_id = $1 AND id = $2 AND reason_type = $3 AND record_status <> 'DELETED'`,
    [companyId, id, type]
  );
  return rows.length > 0;
}

export async function insertReason(db, { companyId, reasonType, reasonName, actor }) {
  const { rows } = await db.query(
    `INSERT INTO asset.reason_master (company_id, reason_type, reason_name, created_by, modified_by)
     VALUES ($1, $2, $3, $4, $4) RETURNING id, reason_type, reason_name`,
    [companyId, reasonType, reasonName, actor]
  );
  return { id: n(rows[0].id), reasonType: rows[0].reason_type, reasonName: rows[0].reason_name };
}

export async function updateReason(db, { companyId, id, reasonName, actor }) {
  const { rowCount } = await db.query(
    `UPDATE asset.reason_master SET reason_name = $3, modified_by = $4, modified_at = NOW()
      WHERE company_id = $1 AND id = $2 AND record_status <> 'DELETED'`,
    [companyId, id, reasonName, actor]
  );
  return rowCount > 0;
}

export async function softDeleteReason(db, { companyId, id, actor }) {
  const { rowCount } = await db.query(
    `UPDATE asset.reason_master SET record_status = 'DELETED', modified_by = $3, modified_at = NOW()
      WHERE company_id = $1 AND id = $2 AND record_status <> 'DELETED'`,
    [companyId, id, actor]
  );
  return rowCount > 0;
}

// ── People / places used by the module ──────────────────────────────────────

export async function listEmployees(db, companyId, search) {
  const { rows } = await db.query(
    `SELECT id, employee_code, employee_name, department, designation
       FROM hr.employee_master
      WHERE company_id = $1 AND COALESCE(is_deleted, FALSE) = FALSE AND COALESCE(is_active, TRUE) = TRUE
        AND ($2::text IS NULL OR employee_name ILIKE $2 OR employee_code ILIKE $2)
      ORDER BY employee_name
      LIMIT 300`,
    [companyId, search ? `%${search}%` : null]
  );
  return rows.map((r) => ({
    id: n(r.id), employeeCode: r.employee_code, employeeName: r.employee_name,
    department: r.department, designation: r.designation,
  }));
}

export async function employeeExists(db, companyId, id) {
  const { rows } = await db.query(
    `SELECT 1 FROM hr.employee_master WHERE company_id = $1 AND id = $2 AND COALESCE(is_deleted, FALSE) = FALSE`,
    [companyId, id]
  );
  return rows.length > 0;
}

export async function customerExists(db, companyId, customerId) {
  const { rows } = await db.query(
    `SELECT 1 FROM biz.customer_master
      WHERE company_id = $1 AND customer_id = $2 AND COALESCE(is_deleted, FALSE) = FALSE LIMIT 1`,
    [companyId, customerId]
  );
  return rows.length > 0;
}

export async function branchExists(db, companyId, branchId) {
  const { rows } = await db.query(
    `SELECT 1 FROM core.branch_master WHERE company_id = $1 AND branch_id = $2`,
    [companyId, branchId]
  );
  return rows.length > 0;
}

/** Asset codes / doc numbers are company-wide, so they are always issued on the first branch. */
export async function firstBranchId(db, companyId) {
  const { rows } = await db.query(
    `SELECT MIN(branch_id) AS b FROM core.branch_master WHERE company_id = $1`,
    [companyId]
  );
  return n(rows[0]?.b);
}

// ── Assets ───────────────────────────────────────────────────────────────────

// LATERAL + LIMIT 1: customer_master can hold duplicate (company_id, customer_id) rows.
const ASSET_SELECT = `
  SELECT a.*, c.category_name, b.branch_name,
         cu.customer_name, cu.customer_code, cu.mobile_no AS customer_mobile,
         e.employee_name, e.employee_code,
         CASE WHEN a.status = 'OUT' THEN CEIL(EXTRACT(EPOCH FROM (NOW() - a.out_at)) / 86400) END AS days_out
    FROM asset.asset_master a
    JOIN asset.category_master c ON c.id = a.category_id
    LEFT JOIN core.branch_master b ON b.company_id = a.company_id AND b.branch_id = a.branch_id
    LEFT JOIN LATERAL (
      SELECT customer_name, customer_code, mobile_no FROM biz.customer_master
       WHERE company_id = a.company_id AND customer_id = a.customer_id LIMIT 1
    ) cu ON a.customer_id IS NOT NULL
    LEFT JOIN hr.employee_master e ON e.id = a.employee_id AND e.company_id = a.company_id`;

function mapAsset(r) {
  if (!r) return null;
  return {
    id: n(r.id),
    branchId: n(r.branch_id),
    branchName: r.branch_name,
    assetCode: r.asset_code,
    tagNo: r.tag_no,
    assetName: r.asset_name,
    categoryId: n(r.category_id),
    categoryName: r.category_name,
    brand: r.brand,
    model: r.model,
    serialNo: r.serial_no,
    location: r.location,
    purchaseDate: r.purchase_date,
    purchaseCost: r.purchase_cost == null ? null : Number(r.purchase_cost),
    supplierName: r.supplier_name,
    invoiceRef: r.invoice_ref,
    warrantyEnd: r.warranty_end,
    status: r.status,
    holderType: r.holder_type,
    customerId: n(r.customer_id),
    customerName: r.customer_name ?? null,
    customerCode: r.customer_code ?? null,
    customerMobile: r.customer_mobile ?? null,
    employeeId: n(r.employee_id),
    employeeName: r.employee_name ?? null,
    employeeCode: r.employee_code ?? null,
    holderName: r.holder_type === 'CUSTOMER' ? r.customer_name : r.holder_type === 'EMPLOYEE' ? r.employee_name : null,
    outMovementId: n(r.out_movement_id),
    outAt: r.out_at,
    expectedReturn: r.expected_return,
    daysOut: n(r.days_out),
    notes: r.notes,
    createdAt: r.created_at,
  };
}

export async function listAssets(db, companyId, f = {}) {
  const where = [`a.company_id = $1`, `a.record_status <> 'DELETED'`];
  const params = [companyId];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.status) add(`a.status = ?`, f.status);
  if (f.categoryId) add(`a.category_id = ?`, f.categoryId);
  if (f.branchId != null) add(`a.branch_id = ?`, f.branchId);
  if (f.holderType) add(`a.holder_type = ?`, f.holderType);
  if (f.customerId) add(`a.customer_id = ?`, f.customerId);
  if (f.employeeId) add(`a.employee_id = ?`, f.employeeId);
  if (f.overdue) where.push(`a.status = 'OUT' AND a.expected_return < CURRENT_DATE`);
  if (f.search) {
    params.push(`%${f.search}%`);
    const p = `$${params.length}`;
    where.push(`(a.asset_code ILIKE ${p} OR a.asset_name ILIKE ${p} OR a.tag_no ILIKE ${p}
                 OR a.serial_no ILIKE ${p} OR a.brand ILIKE ${p} OR a.model ILIKE ${p})`);
  }
  // ponytail: hard cap 2000 rows, add paging when a tenant passes that
  const { rows } = await db.query(
    `${ASSET_SELECT} WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT 2000`,
    params
  );
  return rows.map(mapAsset);
}

export async function statusSummary(db, companyId, branchId) {
  const { rows } = await db.query(
    `SELECT status, COUNT(*) AS cnt,
            COUNT(*) FILTER (WHERE status = 'OUT' AND expected_return < CURRENT_DATE) AS overdue
       FROM asset.asset_master
      WHERE company_id = $1 AND record_status <> 'DELETED' AND ($2::bigint IS NULL OR branch_id = $2)
      GROUP BY status`,
    [companyId, branchId ?? null]
  );
  const out = { AVAILABLE: 0, OUT: 0, DAMAGED: 0, REPAIR: 0, LOST: 0, DISPOSED: 0, overdue: 0, total: 0 };
  for (const r of rows) {
    out[r.status] = Number(r.cnt);
    out.total += Number(r.cnt);
    out.overdue += Number(r.overdue);
  }
  return out;
}

export async function findAssetById(db, companyId, id) {
  const { rows } = await db.query(
    `${ASSET_SELECT} WHERE a.company_id = $1 AND a.id = $2 AND a.record_status <> 'DELETED'`,
    [companyId, id]
  );
  return mapAsset(rows[0]);
}

/** Barcode / tag / serial lookup. Exact asset code wins over tag, tag over serial. */
export async function findAssetByCode(db, companyId, code) {
  const { rows } = await db.query(
    `${ASSET_SELECT}
      WHERE a.company_id = $1 AND a.record_status <> 'DELETED'
        AND (UPPER(a.asset_code) = UPPER($2) OR UPPER(a.tag_no) = UPPER($2) OR UPPER(a.serial_no) = UPPER($2))
      ORDER BY (UPPER(a.asset_code) = UPPER($2)) DESC, (UPPER(a.tag_no) = UPPER($2)) DESC, a.id
      LIMIT 1`,
    [companyId, code]
  );
  return mapAsset(rows[0]);
}

/** Row-locks the assets for a scan session. Returns raw rows (id, asset_code, status, holder…). */
export async function lockAssets(client, companyId, ids) {
  const { rows } = await client.query(
    `SELECT id, branch_id, asset_code, asset_name, status, holder_type, customer_id, employee_id, out_movement_id
       FROM asset.asset_master
      WHERE company_id = $1 AND id = ANY($2::bigint[]) AND record_status <> 'DELETED'
      ORDER BY id
      FOR UPDATE`,
    [companyId, ids]
  );
  return rows;
}

const EDITABLE = [
  ['asset_name', 'assetName'], ['category_id', 'categoryId'], ['tag_no', 'tagNo'],
  ['brand', 'brand'], ['model', 'model'], ['serial_no', 'serialNo'], ['location', 'location'],
  ['purchase_date', 'purchaseDate'], ['purchase_cost', 'purchaseCost'], ['supplier_name', 'supplierName'],
  ['invoice_ref', 'invoiceRef'], ['warranty_end', 'warrantyEnd'], ['notes', 'notes'],
];

export async function insertAsset(client, p) {
  const cols = ['company_id', 'branch_id', 'asset_code', ...EDITABLE.map(([c]) => c), 'created_by', 'modified_by'];
  const vals = [p.companyId, p.branchId, p.assetCode, ...EDITABLE.map(([, k]) => p[k] ?? null), p.actor, p.actor];
  const { rows } = await client.query(
    `INSERT INTO asset.asset_master (${cols.join(', ')})
     VALUES (${vals.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    vals
  );
  return n(rows[0].id);
}

export async function updateAsset(db, companyId, id, p, actor) {
  const sets = EDITABLE.map(([c], i) => `${c} = $${i + 3}`);
  const { rowCount } = await db.query(
    `UPDATE asset.asset_master SET ${sets.join(', ')}, modified_by = $${EDITABLE.length + 3}, modified_at = NOW()
      WHERE company_id = $1 AND id = $2 AND record_status <> 'DELETED'`,
    [companyId, id, ...EDITABLE.map(([, k]) => p[k] ?? null), actor]
  );
  return rowCount > 0;
}

export async function softDeleteAsset(db, companyId, id, actor) {
  const { rowCount } = await db.query(
    `UPDATE asset.asset_master SET record_status = 'DELETED', modified_by = $3, modified_at = NOW()
      WHERE company_id = $1 AND id = $2 AND record_status <> 'DELETED'`,
    [companyId, id, actor]
  );
  return rowCount > 0;
}

/** Sets status + current holder in one go. Pass holder fields as null to clear them. */
export async function setAssetState(client, companyId, id, s, actor) {
  await client.query(
    `UPDATE asset.asset_master SET
        status = $3, holder_type = $4, customer_id = $5, employee_id = $6,
        out_movement_id = $7, out_at = $8, expected_return = $9,
        branch_id = COALESCE($10, branch_id), location = CASE WHEN $11::boolean THEN $12 ELSE location END,
        modified_by = $13, modified_at = NOW()
      WHERE company_id = $1 AND id = $2`,
    [companyId, id, s.status, s.holderType ?? null, s.customerId ?? null, s.employeeId ?? null,
      s.outMovementId ?? null, s.outAt ?? null, s.expectedReturn ?? null,
      s.branchId ?? null, s.location !== undefined, s.location ?? null, actor]
  );
}

// ── Movements ────────────────────────────────────────────────────────────────

export async function insertMovement(client, m) {
  const { rows } = await client.query(
    `INSERT INTO asset.movement
       (company_id, branch_id, doc_no, movement_type, asset_id, holder_type, customer_id, employee_id,
        reason_id, from_status, to_status, condition, damage_charge, expected_return, out_movement_id,
        from_branch_id, to_branch_id, remarks, moved_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     RETURNING id, moved_at`,
    [m.companyId, m.branchId, m.docNo ?? null, m.movementType, m.assetId, m.holderType ?? null,
      m.customerId ?? null, m.employeeId ?? null, m.reasonId ?? null, m.fromStatus ?? null, m.toStatus,
      m.condition ?? null, m.damageCharge ?? null, m.expectedReturn ?? null, m.outMovementId ?? null,
      m.fromBranchId ?? null, m.toBranchId ?? null, m.remarks ?? null, m.actor ?? null]
  );
  return { id: n(rows[0].id), movedAt: rows[0].moved_at };
}

const MOVEMENT_SELECT = `
  SELECT m.*, a.asset_code, a.asset_name, a.tag_no, c.category_name,
         cu.customer_name, cu.customer_code, e.employee_name, e.employee_code,
         r.reason_name, s.staff_name AS moved_by_name,
         fb.branch_name AS from_branch_name, tb.branch_name AS to_branch_name,
         o.moved_at AS out_at,
         CASE WHEN m.movement_type = 'IN' AND o.moved_at IS NOT NULL
              THEN CEIL(EXTRACT(EPOCH FROM (m.moved_at - o.moved_at)) / 86400) END AS days_out
    FROM asset.movement m
    JOIN asset.asset_master a ON a.id = m.asset_id
    JOIN asset.category_master c ON c.id = a.category_id
    LEFT JOIN LATERAL (
      SELECT customer_name, customer_code FROM biz.customer_master
       WHERE company_id = m.company_id AND customer_id = m.customer_id LIMIT 1
    ) cu ON m.customer_id IS NOT NULL
    LEFT JOIN hr.employee_master e ON e.id = m.employee_id AND e.company_id = m.company_id
    LEFT JOIN asset.reason_master r ON r.id = m.reason_id
    LEFT JOIN core.staff_master s ON s.id = m.moved_by
    LEFT JOIN core.branch_master fb ON fb.company_id = m.company_id AND fb.branch_id = m.from_branch_id
    LEFT JOIN core.branch_master tb ON tb.company_id = m.company_id AND tb.branch_id = m.to_branch_id
    LEFT JOIN asset.movement o ON o.id = m.out_movement_id`;

function mapMovement(r) {
  return {
    id: n(r.id),
    docNo: r.doc_no,
    movementType: r.movement_type,
    assetId: n(r.asset_id),
    assetCode: r.asset_code,
    assetName: r.asset_name,
    tagNo: r.tag_no,
    categoryName: r.category_name,
    holderType: r.holder_type,
    customerId: n(r.customer_id),
    customerName: r.customer_name ?? null,
    employeeId: n(r.employee_id),
    employeeName: r.employee_name ?? null,
    holderName: r.holder_type === 'CUSTOMER' ? r.customer_name : r.holder_type === 'EMPLOYEE' ? r.employee_name : null,
    reasonId: n(r.reason_id),
    reasonName: r.reason_name,
    fromStatus: r.from_status,
    toStatus: r.to_status,
    condition: r.condition,
    damageCharge: r.damage_charge == null ? null : Number(r.damage_charge),
    expectedReturn: r.expected_return,
    fromBranchName: r.from_branch_name,
    toBranchName: r.to_branch_name,
    outAt: r.out_at,
    daysOut: n(r.days_out),
    remarks: r.remarks,
    movedAt: r.moved_at,
    movedByName: r.moved_by_name,
  };
}

export async function listMovementsForAsset(db, companyId, assetId) {
  const { rows } = await db.query(
    `${MOVEMENT_SELECT} WHERE m.company_id = $1 AND m.asset_id = $2 ORDER BY m.moved_at DESC, m.id DESC LIMIT 500`,
    [companyId, assetId]
  );
  return rows.map(mapMovement);
}

export async function reportMovements(db, companyId, f = {}) {
  const where = [`m.company_id = $1`];
  const params = [companyId];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.from) add(`m.moved_at >= ?::date`, f.from);
  if (f.to) add(`m.moved_at < (?::date + 1)`, f.to);
  if (f.type) add(`m.movement_type = ?`, f.type);
  if (f.condition) add(`m.condition = ?`, f.condition);
  if (f.customerId) add(`m.customer_id = ?`, f.customerId);
  if (f.employeeId) add(`m.employee_id = ?`, f.employeeId);
  if (f.categoryId) add(`a.category_id = ?`, f.categoryId);
  if (f.assetId) add(`m.asset_id = ?`, f.assetId);
  if (f.docNo) add(`m.doc_no = ?`, f.docNo);
  if (f.branchId != null) add(`m.branch_id = ?`, f.branchId);
  if (f.search) {
    params.push(`%${f.search}%`);
    const p = `$${params.length}`;
    where.push(`(a.asset_code ILIKE ${p} OR a.asset_name ILIKE ${p} OR m.doc_no ILIKE ${p})`);
  }
  // ponytail: hard cap 5000 rows per report; narrow the date range beyond that
  const { rows } = await db.query(
    `${MOVEMENT_SELECT} WHERE ${where.join(' AND ')} ORDER BY m.moved_at DESC, m.id DESC LIMIT 5000`,
    params
  );
  return rows.map(mapMovement);
}
