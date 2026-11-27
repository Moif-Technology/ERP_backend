import { pool, withTransaction } from '../../config/db.js';
import * as allocRepo from '../../shared/repositories/stationAllocation.repository.js';
import * as stockRepo from '../../shared/repositories/stock.repository.js';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function posInt(v) {
  const n = Math.trunc(Number(v));
  return n > 0 ? n : null;
}

function mapStation(r) {
  return {
    stationId: Number(r.station_id),
    stationName: r.station_name,
    counterNo: r.counter_no != null ? Number(r.counter_no) : null,
    remainingQty: r.remaining_qty != null ? Number(r.remaining_qty) : null,
    modifiedAt: r.modified_at ?? null,
  };
}

/** GET ?branchId&productId — branch stock + each counter station's remaining limit (null = no limit). */
export async function getForProduct(query, authStaff) {
  const companyId = Number(authStaff.company_id);
  const branchId = posInt(query.branchId);
  const productId = posInt(query.productId);
  if (!branchId || !productId) throw httpError(400, 'branchId and productId are required');
  const [qtyOnHand, rows] = await Promise.all([
    stockRepo.getStockQty(pool, companyId, branchId, productId),
    allocRepo.listForProduct(pool, companyId, branchId, productId),
  ]);
  return { branchId, productId, qtyOnHand, stations: rows.map(mapStation) };
}

/**
 * PUT { branchId, productId, allocations: [{ stationId, qty }] } — qty null/'' removes the limit.
 * Total allocated may not exceed branch stock.
 */
export async function saveForProduct(body, authStaff) {
  const companyId = Number(authStaff.company_id);
  const branchId = posInt(body?.branchId);
  const productId = posInt(body?.productId);
  if (!branchId || !productId) throw httpError(400, 'branchId and productId are required');
  const by = String(authStaff.staff_id ?? '');

  const wanted = (Array.isArray(body?.allocations) ? body.allocations : []).map((a) => {
    const raw = a?.qty;
    const qty = raw == null || raw === '' ? null : Number(raw);
    if (qty != null && (!Number.isFinite(qty) || qty < 0)) throw httpError(400, 'Allocation qty must be 0 or more');
    return { stationId: posInt(a?.stationId), qty };
  });

  return withTransaction(async (client) => {
    // Same lock counter-pos bill save takes: no sale slips between read and write.
    await client.query('SELECT pg_advisory_xact_lock($1)', [companyId]);
    const stations = await allocRepo.listForProduct(client, companyId, branchId, productId);
    const valid = new Set(stations.map((s) => Number(s.station_id)));
    for (const a of wanted) {
      if (!valid.has(a.stationId)) throw httpError(400, `Station ${a.stationId} is not a counter in this branch`);
    }
    const qtyOnHand = await stockRepo.getStockQty(client, companyId, branchId, productId);
    const total = wanted.reduce((s, a) => s + (a.qty ?? 0), 0);
    if (total > qtyOnHand + 1e-9) {
      throw httpError(400, `Total allocated (${total}) is more than branch stock (${qtyOnHand})`);
    }
    for (const a of wanted) {
      await allocRepo.setRemaining(client, { companyId, branchId, stationId: a.stationId, productId, qty: a.qty, by });
    }
    const rows = await allocRepo.listForProduct(client, companyId, branchId, productId);
    return { branchId, productId, qtyOnHand, stations: rows.map(mapStation) };
  });
}

/** GET /requests?status=PENDING — counter requests for the notification bell. */
export async function listRequests(query, authStaff) {
  const status = ['PENDING', 'DONE', 'DISMISSED'].includes(String(query.status).toUpperCase())
    ? String(query.status).toUpperCase() : 'PENDING';
  const rows = await allocRepo.listRequests(pool, Number(authStaff.company_id), status);
  return rows.map((r) => ({
    id: Number(r.id),
    branchId: Number(r.branch_id),
    branchName: r.branch_name,
    stationId: Number(r.station_id),
    stationName: r.station_name,
    productId: Number(r.product_id),
    productName: r.product_name,
    requestedQty: Number(r.requested_qty),
    remainingQty: r.remaining_qty != null ? Number(r.remaining_qty) : null,
    requestedBy: r.requested_by_name ?? r.requested_by,
    createdAt: r.created_at,
    status: r.status,
  }));
}

/** POST /requests/:id/resolve { addQty? } — addQty > 0 tops the station up, else dismiss. */
export async function resolveRequest(id, body, authStaff) {
  const companyId = Number(authStaff.company_id);
  const by = String(authStaff.staff_id ?? '');
  const addQty = Number(body?.addQty ?? 0);
  if (!Number.isFinite(addQty) || addQty < 0) throw httpError(400, 'addQty must be 0 or more');

  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [companyId]);
    const reqRow = await allocRepo.getRequest(client, companyId, posInt(id));
    if (!reqRow) throw httpError(404, 'Request not found');
    if (reqRow.status !== 'PENDING') throw httpError(409, 'Request already handled');
    const stationId = Number(reqRow.station_id);
    const productId = Number(reqRow.product_id);
    if (addQty > 0) {
      const map = await allocRepo.getRemainingMap(client, companyId, stationId, [productId]);
      const current = map.get(productId) ?? 0;
      await allocRepo.setRemaining(client, {
        companyId, branchId: Number(reqRow.branch_id), stationId, productId, qty: current + addQty, by,
      });
    }
    await allocRepo.resolveRequest(client, { companyId, id: Number(reqRow.id), status: addQty > 0 ? 'DONE' : 'DISMISSED', by });
    return { message: addQty > 0 ? `Added ${addQty} to the counter` : 'Request dismissed' };
  });
}
