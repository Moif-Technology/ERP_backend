import { pool } from '../../config/db.js';
import * as svc from '../services/asset.service.js';

function handleError(res, err, fallback) {
  if (err.status) return res.status(err.status).json({ message: err.message });
  if (err.code === '23505') {
    const what = /tag/.test(err.constraint || '') ? 'Tag no' : /code/.test(err.constraint || '') ? 'Asset code' : 'Name';
    return res.status(409).json({ message: `${what} already exists`, constraint: err.constraint });
  }
  if (err.code === '42P01') return res.status(503).json({ message: 'Asset tables not installed. Run migration 151_asset_management.sql.' });
  console.error(err);
  return res.status(500).json({ message: fallback });
}

// (req) => Promise<result>; status 201 for creates
const wrap = (fn, fallback, status = 200) => async (req, res) => {
  try { return res.status(status).json(await fn(req)); }
  catch (err) { return handleError(res, err, fallback); }
};

const a = (req) => req.authStaff;

export const listCategories  = wrap(async (req) => ({ items: await svc.listCategories(pool, a(req)) }), 'Could not load categories');
export const createCategory  = wrap((req) => svc.createCategory(pool, req.body, a(req)), 'Could not save category', 201);
export const updateCategory  = wrap((req) => svc.updateCategory(pool, req.params.id, req.body, a(req)), 'Could not save category');
export const deleteCategory  = wrap((req) => svc.deleteCategory(pool, req.params.id, a(req)), 'Could not delete category');

export const listReasons     = wrap(async (req) => ({ items: await svc.listReasons(pool, req.query, a(req)) }), 'Could not load reasons');
export const createReason    = wrap((req) => svc.createReason(pool, req.body, a(req)), 'Could not save reason', 201);
export const updateReason    = wrap((req) => svc.updateReason(pool, req.params.id, req.body, a(req)), 'Could not save reason');
export const deleteReason    = wrap((req) => svc.deleteReason(pool, req.params.id, a(req)), 'Could not delete reason');

export const listEmployees   = wrap(async (req) => ({ items: await svc.listEmployees(pool, req.query, a(req)) }), 'Could not load employees');

export const listAssets      = wrap(async (req) => ({ items: await svc.listAssets(pool, req.query, a(req)) }), 'Could not load assets');
export const summary         = wrap((req) => svc.summary(pool, req.query, a(req)), 'Could not load summary');
export const scan            = wrap((req) => svc.scan(pool, req.params.code, a(req)), 'Could not look up barcode');
export const getAsset        = wrap((req) => svc.getAsset(pool, req.params.id, a(req)), 'Could not load asset');
export const createAsset     = wrap(async (req) => ({ items: await svc.createAsset(pool, req.body, a(req)) }), 'Could not save asset', 201);
export const updateAsset     = wrap((req) => svc.updateAsset(pool, req.params.id, req.body, a(req)), 'Could not save asset');
export const deleteAsset     = wrap((req) => svc.deleteAsset(pool, req.params.id, a(req)), 'Could not delete asset');
export const changeStatus    = wrap((req) => svc.changeStatus(pool, req.params.id, req.body, a(req)), 'Could not change status');
export const transfer        = wrap((req) => svc.transfer(pool, req.params.id, req.body, a(req)), 'Could not transfer asset');

export const scanOut         = wrap((req) => svc.scanOut(pool, req.body, a(req)), 'Could not save scan out', 201);
export const scanIn          = wrap((req) => svc.scanIn(pool, req.body, a(req)), 'Could not save scan in', 201);

export const movementReport  = wrap(async (req) => ({ items: await svc.movementReport(pool, req.query, a(req)) }), 'Could not load report');
