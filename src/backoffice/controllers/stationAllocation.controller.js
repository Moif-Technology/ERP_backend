import * as service from '../services/stationAllocation.service.js';

function handleErr(res, err, fallback) {
  if (err.status) return res.status(err.status).json({ message: err.message });
  if (err.code === '42P01' || err.code === '42703') {
    return res.status(503).json({ message: 'Station allocation tables not installed — run migration 139.' });
  }
  console.error(err);
  return res.status(500).json({ message: fallback });
}

export async function getForProduct(req, res) {
  try {
    return res.json(await service.getForProduct(req.query, req.authStaff));
  } catch (err) {
    return handleErr(res, err, 'Could not load station allocation');
  }
}

export async function saveForProduct(req, res) {
  try {
    return res.json(await service.saveForProduct(req.body, req.authStaff));
  } catch (err) {
    return handleErr(res, err, 'Could not save station allocation');
  }
}

export async function listRequests(req, res) {
  try {
    return res.json({ requests: await service.listRequests(req.query, req.authStaff) });
  } catch (err) {
    return handleErr(res, err, 'Could not load counter requests');
  }
}

export async function resolveRequest(req, res) {
  try {
    return res.json(await service.resolveRequest(req.params.id, req.body, req.authStaff));
  } catch (err) {
    return handleErr(res, err, 'Could not update counter request');
  }
}
