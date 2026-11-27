import * as companyRepo from '../repositories/company.repository.js';
import { clearCompanyDecimals } from '../../utils/money.js';

export async function getCompanyProfile(pool, authStaff) {
  const profile = await companyRepo.getCompanyProfile(pool, authStaff.company_id);
  if (!profile) {
    const err = new Error('Company not found');
    err.status = 404;
    throw err;
  }
  const branches = await companyRepo.listBranchesForProfile(pool, authStaff.company_id);
  const decimalPlacesLocked = await companyRepo.hasMoneyTransactions(pool, authStaff.company_id);
  return { ...profile, branches, decimalPlacesLocked };
}

export async function updateCompanyProfile(pool, authStaff, body) {
  if (!isOwnerOrAdmin(authStaff)) {
    const err = new Error('Only admin or owner can update company profile');
    err.status = 403;
    throw err;
  }
  if (body?.vatEnabled === true && !String(body?.vatTrn ?? '').trim()) {
    const err = new Error('VAT TRN is required when VAT registered is on');
    err.status = 400;
    throw err;
  }
  const current = await companyRepo.getCompanyProfile(pool, authStaff.company_id);
  if (!current) {
    const err = new Error('Company not found');
    err.status = 404;
    throw err;
  }
  // Omitted → keep current (the repo would otherwise reset it to 2).
  const decimalPlaces = body?.decimalPlaces ?? current.decimal_places;
  const dp = Number(decimalPlaces);
  if (!Number.isInteger(dp) || dp < 0 || dp > 3) {
    const err = new Error('Decimal places must be 0, 1, 2 or 3');
    err.status = 400;
    throw err;
  }
  if (dp !== Number(current.decimal_places) && await companyRepo.hasMoneyTransactions(pool, authStaff.company_id)) {
    const err = new Error('Decimal places cannot change after sales, purchases or vouchers exist — old and new totals would no longer match');
    err.status = 409;
    throw err;
  }
  const updated = await companyRepo.updateCompanyProfile(pool, authStaff.company_id, { ...body, decimalPlaces: dp });
  if (!updated) {
    const err = new Error('Company not found');
    err.status = 404;
    throw err;
  }
  clearCompanyDecimals(authStaff.company_id);
  return updated;
}

function isOwnerOrAdmin(authStaff) {
  const role = String(authStaff.role_name || authStaff.roleName || '').toLowerCase();
  return role === 'owner' || role === 'admin' || authStaff.is_owner === true;
}
