import { pool } from '../../config/db.js';
import * as appParameterRepo from '../repositories/appParameter.repository.js';
import { getModuleParameters } from '../../core/services/systemParameter.service.js';

/** POS receipt keys the till reads and its Control Panel writes: header/footer lines + layout toggles + copies. */
const RECEIPT_KEY = /^(heading[1-7]_counter|receipt_.+)$/;

export function pickReceiptSettings(params) {
  return Object.fromEntries(Object.entries(params ?? {}).filter(([k]) => RECEIPT_KEY.test(k)));
}

function parseBranchId(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return null;
  return n;
}

/** Public gvtax — government VAT % for product pricing (from parameter table / company settings). */
export async function getGvTax(authStaff, query = {}) {
  const companyId = Number(authStaff.company_id);
  const branchId = parseBranchId(query.branchId) ?? parseBranchId(authStaff.branch_id);
  const gvtax = await appParameterRepo.resolveGvTaxRate(pool, companyId, branchId);
  const currencyPrecision = await appParameterRepo.resolveCurrencyPrecision(pool, companyId, branchId);
  const autoRoundOff = await appParameterRepo.resolveAutoRoundOff(pool, companyId, branchId);
  const receiptHeader = await appParameterRepo.resolveReceiptCompanyHeader(pool, companyId, branchId);
  // Cashier tokens lack core.settings.view (GET /parameters/POS), so receipt layout rides along here.
  const pos = await getModuleParameters(pool, companyId, 'POS');
  const receiptSettings = pickReceiptSettings(pos);
  return { gvtax, currencyPrecision, autoRoundOff, receiptHeader, receiptSettings };
}
