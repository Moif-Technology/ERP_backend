import { withTransaction } from '../../config/db.js';
import { nextDocNo } from '../../shared/services/docSequence.service.js';
import * as repo from '../repositories/asset.repository.js';
import { requiredStr, trimOrNull, toIntOrNull, toNumberOrNull, requireCompanyId, actorStaffId } from '../../utils/crmHelpers.js';

const STATUSES = ['AVAILABLE', 'OUT', 'DAMAGED', 'REPAIR', 'LOST', 'DISPOSED'];
const REASON_TYPES = ['DAMAGE', 'OUT', 'STATUS'];
const MAX_SCAN = 500;

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function dateOrNull(v, label) {
  const s = trimOrNull(v);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw fail(400, `${label} must be a date (YYYY-MM-DD)`);
  return s;
}

function idList(v, label) {
  const ids = [...new Set((Array.isArray(v) ? v : []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  if (!ids.length) throw fail(400, `${label} is required`);
  if (ids.length > MAX_SCAN) throw fail(400, `At most ${MAX_SCAN} assets per scan`);
  return ids;
}

async function seqBranch(client, companyId) {
  const b = await repo.firstBranchId(client, companyId);
  if (b == null) throw fail(400, 'Set up a branch for this company first');
  return b;
}

// ── Categories ───────────────────────────────────────────────────────────────

export const listCategories = (pool, authStaff) => repo.listCategories(pool, requireCompanyId(authStaff));

export async function createCategory(pool, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const categoryName = requiredStr(body.categoryName, 'Category name', 150);
  return repo.insertCategory(pool, { companyId, categoryName, actor: actorStaffId(authStaff) });
}

export async function updateCategory(pool, id, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const categoryName = requiredStr(body.categoryName, 'Category name', 150);
  if (!(await repo.updateCategory(pool, { companyId, id: Number(id), categoryName, actor: actorStaffId(authStaff) }))) {
    throw fail(404, 'Category not found');
  }
  return { ok: true };
}

export async function deleteCategory(pool, id, authStaff) {
  const companyId = requireCompanyId(authStaff);
  if (await repo.categoryHasAssets(pool, companyId, Number(id))) throw fail(409, 'Category has assets. Move them first.');
  if (!(await repo.softDeleteCategory(pool, { companyId, id: Number(id), actor: actorStaffId(authStaff) }))) {
    throw fail(404, 'Category not found');
  }
  return { ok: true };
}

// ── Reasons ──────────────────────────────────────────────────────────────────

export async function listReasons(pool, query, authStaff) {
  const type = trimOrNull(query.type)?.toUpperCase() ?? null;
  if (type && !REASON_TYPES.includes(type)) throw fail(400, 'type must be DAMAGE, OUT or STATUS');
  return repo.listReasons(pool, requireCompanyId(authStaff), type);
}

export async function createReason(pool, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const reasonType = String(body.reasonType || '').toUpperCase();
  if (!REASON_TYPES.includes(reasonType)) throw fail(400, 'Reason type must be DAMAGE, OUT or STATUS');
  const reasonName = requiredStr(body.reasonName, 'Reason', 150);
  return repo.insertReason(pool, { companyId, reasonType, reasonName, actor: actorStaffId(authStaff) });
}

export async function updateReason(pool, id, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const reasonName = requiredStr(body.reasonName, 'Reason', 150);
  if (!(await repo.updateReason(pool, { companyId, id: Number(id), reasonName, actor: actorStaffId(authStaff) }))) {
    throw fail(404, 'Reason not found');
  }
  return { ok: true };
}

export async function deleteReason(pool, id, authStaff) {
  const companyId = requireCompanyId(authStaff);
  if (!(await repo.softDeleteReason(pool, { companyId, id: Number(id), actor: actorStaffId(authStaff) }))) {
    throw fail(404, 'Reason not found');
  }
  return { ok: true };
}

export const listEmployees = (pool, query, authStaff) =>
  repo.listEmployees(pool, requireCompanyId(authStaff), trimOrNull(query.search, 100));

// ── Assets ───────────────────────────────────────────────────────────────────

function assetPayload(body) {
  const cost = toNumberOrNull(body.purchaseCost);
  if (cost != null && cost < 0) throw fail(400, 'Purchase cost cannot be negative');
  const categoryId = toIntOrNull(body.categoryId);
  if (!categoryId) throw fail(400, 'Category is required');
  return {
    assetName: requiredStr(body.assetName, 'Asset name', 200),
    categoryId,
    tagNo: trimOrNull(body.tagNo, 60),
    brand: trimOrNull(body.brand, 100),
    model: trimOrNull(body.model, 100),
    serialNo: trimOrNull(body.serialNo, 100),
    location: trimOrNull(body.location, 150),
    purchaseDate: dateOrNull(body.purchaseDate, 'Purchase date'),
    purchaseCost: cost,
    supplierName: trimOrNull(body.supplierName, 200),
    invoiceRef: trimOrNull(body.invoiceRef, 60),
    warrantyEnd: dateOrNull(body.warrantyEnd, 'Warranty end'),
    notes: trimOrNull(body.notes, 2000),
  };
}

export async function listAssets(pool, q, authStaff) {
  const status = trimOrNull(q.status)?.toUpperCase();
  if (status && !STATUSES.includes(status)) throw fail(400, 'Unknown status');
  return repo.listAssets(pool, requireCompanyId(authStaff), {
    status,
    categoryId: toIntOrNull(q.categoryId),
    branchId: toIntOrNull(q.branchId),
    holderType: trimOrNull(q.holderType)?.toUpperCase(),
    customerId: toIntOrNull(q.customerId),
    employeeId: toIntOrNull(q.employeeId),
    overdue: q.overdue === '1' || q.overdue === 'true',
    search: trimOrNull(q.search, 100),
  });
}

// branchId comes from the ERP header's active branch (httpClient stamps it on every call)
export const summary = (pool, q, authStaff) => repo.statusSummary(pool, requireCompanyId(authStaff), toIntOrNull(q.branchId));

export async function getAsset(pool, id, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const asset = await repo.findAssetById(pool, companyId, Number(id));
  if (!asset) throw fail(404, 'Asset not found');
  asset.movements = await repo.listMovementsForAsset(pool, companyId, asset.id);
  return asset;
}

export async function scan(pool, code, authStaff) {
  const c = trimOrNull(code, 100);
  if (!c) throw fail(400, 'Scan a barcode');
  const asset = await repo.findAssetByCode(pool, requireCompanyId(authStaff), c);
  if (!asset) throw fail(404, `No asset with barcode "${c}"`);
  return asset;
}

export async function createAsset(pool, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const actor = actorStaffId(authStaff);
  const p = assetPayload(body);
  const copies = toIntOrNull(body.copies) ?? 1;
  if (copies < 1 || copies > 100) throw fail(400, 'Copies must be 1–100');
  if (copies > 1 && (p.tagNo || p.serialNo)) throw fail(400, 'Tag no and serial no must be empty when creating copies');
  const branchId = toIntOrNull(body.branchId) ?? toIntOrNull(authStaff.branch_id);
  if (branchId == null || !(await repo.branchExists(pool, companyId, branchId))) throw fail(400, 'Pick a branch');
  if (!(await repo.categoryExists(pool, companyId, p.categoryId))) throw fail(400, 'Category not found');

  const ids = await withTransaction(async (client) => {
    const seqBranchId = await seqBranch(client, companyId);
    const out = [];
    for (let i = 0; i < copies; i++) {
      const assetCode = await nextDocNo(client, { companyId, branchId: seqBranchId, sequenceCode: 'ASSET' });
      out.push(await repo.insertAsset(client, { ...p, companyId, branchId, assetCode, actor }));
    }
    return out;
  });
  return Promise.all(ids.map((id) => repo.findAssetById(pool, companyId, id)));
}

export async function updateAsset(pool, id, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const p = assetPayload(body);
  if (!(await repo.categoryExists(pool, companyId, p.categoryId))) throw fail(400, 'Category not found');
  if (!(await repo.updateAsset(pool, companyId, Number(id), p, actorStaffId(authStaff)))) throw fail(404, 'Asset not found');
  return repo.findAssetById(pool, companyId, Number(id));
}

export async function deleteAsset(pool, id, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const asset = await repo.findAssetById(pool, companyId, Number(id));
  if (!asset) throw fail(404, 'Asset not found');
  if (asset.status === 'OUT') throw fail(409, 'Asset is out. Scan it back in first.');
  await repo.softDeleteAsset(pool, companyId, asset.id, actorStaffId(authStaff));
  return { ok: true };
}

// ── Scan out / scan in ───────────────────────────────────────────────────────

function notReady(rows, ids, wantStatus) {
  const found = new Map(rows.map((r) => [Number(r.id), r]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) return 'Some assets no longer exist. Refresh and scan again.';
  const bad = rows.filter((r) => r.status !== wantStatus);
  if (!bad.length) return null;
  return `Not ${wantStatus === 'OUT' ? 'out' : 'available'}: ${bad.map((r) => `${r.asset_code} (${r.status})`).join(', ')}`;
}

export async function scanOut(pool, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const actor = actorStaffId(authStaff);
  const holderType = String(body.holderType || '').toUpperCase();
  if (!['CUSTOMER', 'EMPLOYEE'].includes(holderType)) throw fail(400, 'Pick customer or employee');
  const customerId = holderType === 'CUSTOMER' ? toIntOrNull(body.customerId) : null;
  const employeeId = holderType === 'EMPLOYEE' ? toIntOrNull(body.employeeId) : null;
  if (holderType === 'CUSTOMER' && !(customerId && (await repo.customerExists(pool, companyId, customerId)))) {
    throw fail(400, 'Pick a customer');
  }
  if (holderType === 'EMPLOYEE' && !(employeeId && (await repo.employeeExists(pool, companyId, employeeId)))) {
    throw fail(400, 'Pick an employee');
  }
  const reasonId = toIntOrNull(body.reasonId);
  if (reasonId && !(await repo.reasonMatches(pool, companyId, reasonId, 'OUT'))) throw fail(400, 'Purpose not found');
  const expectedReturn = dateOrNull(body.expectedReturn, 'Expected return');
  const remarks = trimOrNull(body.remarks, 500);
  const ids = idList(body.assetIds, 'Scan at least one asset');

  return withTransaction(async (client) => {
    const rows = await repo.lockAssets(client, companyId, ids);
    const err = notReady(rows, ids, 'AVAILABLE');
    if (err) throw fail(409, err);
    const docNo = await nextDocNo(client, {
      companyId, branchId: await seqBranch(client, companyId), sequenceCode: 'ASSET_OUT', fiscalYear: new Date().getFullYear(),
    });
    let movedAt = null;
    for (const r of rows) {
      const mv = await repo.insertMovement(client, {
        companyId, branchId: Number(r.branch_id), docNo, movementType: 'OUT', assetId: Number(r.id),
        holderType, customerId, employeeId, reasonId, fromStatus: 'AVAILABLE', toStatus: 'OUT',
        expectedReturn, remarks, actor,
      });
      movedAt = mv.movedAt;
      await repo.setAssetState(client, companyId, Number(r.id), {
        status: 'OUT', holderType, customerId, employeeId, outMovementId: mv.id, outAt: mv.movedAt, expectedReturn,
      }, actor);
    }
    return { docNo, count: rows.length, movedAt };
  });
}

export async function scanIn(pool, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const actor = actorStaffId(authStaff);
  const raw = Array.isArray(body.items) ? body.items : [];
  const items = new Map();
  for (const it of raw) {
    const assetId = toIntOrNull(it.assetId);
    if (!assetId) continue;
    const condition = String(it.condition || 'GOOD').toUpperCase();
    if (!['GOOD', 'DAMAGED'].includes(condition)) throw fail(400, 'Condition must be GOOD or DAMAGED');
    const damageReasonId = condition === 'DAMAGED' ? toIntOrNull(it.damageReasonId) : null;
    if (condition === 'DAMAGED' && !damageReasonId) throw fail(400, 'Pick a damage reason for every damaged asset');
    const damageCharge = condition === 'DAMAGED' ? toNumberOrNull(it.damageCharge) : null;
    if (damageCharge != null && damageCharge < 0) throw fail(400, 'Damage charge cannot be negative');
    items.set(assetId, { condition, damageReasonId, damageCharge, remarks: trimOrNull(it.remarks, 500) });
  }
  const ids = idList([...items.keys()], 'Scan at least one asset');
  for (const rid of new Set([...items.values()].map((i) => i.damageReasonId).filter(Boolean))) {
    if (!(await repo.reasonMatches(pool, companyId, rid, 'DAMAGE'))) throw fail(400, 'Damage reason not found');
  }

  return withTransaction(async (client) => {
    const rows = await repo.lockAssets(client, companyId, ids);
    const err = notReady(rows, ids, 'OUT');
    if (err) throw fail(409, err);
    const docNo = await nextDocNo(client, {
      companyId, branchId: await seqBranch(client, companyId), sequenceCode: 'ASSET_IN', fiscalYear: new Date().getFullYear(),
    });
    let damaged = 0;
    for (const r of rows) {
      const it = items.get(Number(r.id));
      const toStatus = it.condition === 'DAMAGED' ? 'DAMAGED' : 'AVAILABLE';
      if (toStatus === 'DAMAGED') damaged++;
      await repo.insertMovement(client, {
        companyId, branchId: Number(r.branch_id), docNo, movementType: 'IN', assetId: Number(r.id),
        holderType: r.holder_type, customerId: r.customer_id, employeeId: r.employee_id,
        reasonId: it.damageReasonId, fromStatus: 'OUT', toStatus, condition: it.condition,
        damageCharge: it.damageCharge, outMovementId: r.out_movement_id, remarks: it.remarks, actor,
      });
      await repo.setAssetState(client, companyId, Number(r.id), { status: toStatus }, actor);
    }
    return { docNo, count: rows.length, damaged };
  });
}

// ── Status change / transfer (single asset) ─────────────────────────────────

// from → allowed targets. OUT can only become LOST here (normal return = scan in).
const STATUS_FLOW = {
  AVAILABLE: ['DAMAGED', 'REPAIR', 'LOST', 'DISPOSED'],
  DAMAGED: ['AVAILABLE', 'REPAIR', 'LOST', 'DISPOSED'],
  REPAIR: ['AVAILABLE', 'DAMAGED', 'DISPOSED'],
  LOST: ['AVAILABLE', 'DISPOSED'],
  OUT: ['LOST'],
  DISPOSED: [],
};

export async function changeStatus(pool, id, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const actor = actorStaffId(authStaff);
  const toStatus = String(body.toStatus || '').toUpperCase();
  const reasonId = toIntOrNull(body.reasonId);
  if (reasonId && !(await repo.reasonMatches(pool, companyId, reasonId, 'STATUS'))) throw fail(400, 'Reason not found');
  const remarks = trimOrNull(body.remarks, 500);

  await withTransaction(async (client) => {
    const [r] = await repo.lockAssets(client, companyId, [Number(id)]);
    if (!r) throw fail(404, 'Asset not found');
    if (!(STATUS_FLOW[r.status] || []).includes(toStatus)) {
      throw fail(409, `Cannot change ${r.status} to ${toStatus || '—'}`);
    }
    await repo.insertMovement(client, {
      companyId, branchId: Number(r.branch_id), movementType: 'STATUS', assetId: Number(r.id),
      holderType: r.holder_type, customerId: r.customer_id, employeeId: r.employee_id,
      reasonId, fromStatus: r.status, toStatus, outMovementId: r.out_movement_id, remarks, actor,
    });
    await repo.setAssetState(client, companyId, Number(r.id), { status: toStatus }, actor);
  });
  return repo.findAssetById(pool, companyId, Number(id));
}

export async function transfer(pool, id, body, authStaff) {
  const companyId = requireCompanyId(authStaff);
  const actor = actorStaffId(authStaff);
  const toBranchId = toIntOrNull(body.toBranchId);
  if (toBranchId == null || !(await repo.branchExists(pool, companyId, toBranchId))) throw fail(400, 'Pick a branch');
  const location = trimOrNull(body.location, 150);
  const remarks = trimOrNull(body.remarks, 500);

  await withTransaction(async (client) => {
    const [r] = await repo.lockAssets(client, companyId, [Number(id)]);
    if (!r) throw fail(404, 'Asset not found');
    if (r.status === 'OUT') throw fail(409, 'Asset is out. Scan it back in first.');
    if (r.status === 'DISPOSED') throw fail(409, 'Asset is disposed');
    await repo.insertMovement(client, {
      companyId, branchId: toBranchId, movementType: 'TRANSFER', assetId: Number(r.id),
      fromStatus: r.status, toStatus: r.status, fromBranchId: Number(r.branch_id), toBranchId, remarks, actor,
    });
    await repo.setAssetState(client, companyId, Number(r.id), { status: r.status, branchId: toBranchId, location }, actor);
  });
  return repo.findAssetById(pool, companyId, Number(id));
}

// ── Reports ──────────────────────────────────────────────────────────────────

export async function movementReport(pool, q, authStaff) {
  const type = trimOrNull(q.type)?.toUpperCase();
  if (type && !['OUT', 'IN', 'STATUS', 'TRANSFER'].includes(type)) throw fail(400, 'Unknown movement type');
  const condition = trimOrNull(q.condition)?.toUpperCase();
  if (condition && !['GOOD', 'DAMAGED'].includes(condition)) throw fail(400, 'Unknown condition');
  return repo.reportMovements(pool, requireCompanyId(authStaff), {
    from: dateOrNull(q.from, 'From'),
    to: dateOrNull(q.to, 'To'),
    type,
    condition,
    customerId: toIntOrNull(q.customerId),
    employeeId: toIntOrNull(q.employeeId),
    categoryId: toIntOrNull(q.categoryId),
    assetId: toIntOrNull(q.assetId),
    docNo: trimOrNull(q.docNo, 30),
    search: trimOrNull(q.search, 100),
    branchId: toIntOrNull(q.branchId),
  });
}
