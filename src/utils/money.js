/**
 * Money precision. One setting per company: Company Profile → Decimal Places
 * (core.company_master.decimal_places, 0–3). Money columns are numeric(p,4), so every
 * setting fits the same schema; round to the company setting when a value is written.
 */

/** Scale of money columns after migration 144. Product net price / cost keep this many. */
export const STORAGE_DECIMALS = 4;

export function clampDecimals(v) {
  if (v == null || v === '') return 2;
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 3 ? n : 2;
}

/** Round half away from zero; exponent shift avoids 1.005 * 100 = 100.4999… float error. */
export function roundTo(value, dp = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const abs = Math.abs(n);
  const r = String(abs).includes('e')
    ? Math.round(abs * 10 ** dp) / 10 ** dp
    : Number(`${Math.round(Number(`${abs}e${dp}`))}e-${dp}`);
  return n < 0 ? -r : r;
}

// ponytail: per-process 60s cache. Setting is locked once transactions exist, so staleness
// across pm2 workers only matters in the first minute after a change on a fresh company.
const TTL_MS = 60_000;
const cache = new Map();

/** Company decimal places (cached). `db` = pool or transaction client. */
export async function getCompanyDecimals(db, companyId) {
  const key = Number(companyId);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.dp;
  const { rows } = await db.query(
    'SELECT decimal_places FROM core.company_master WHERE company_id = $1',
    [key],
  );
  const dp = clampDecimals(rows[0]?.decimal_places);
  cache.set(key, { dp, at: Date.now() });
  return dp;
}

export function clearCompanyDecimals(companyId) {
  cache.delete(Number(companyId));
}

/** `const round = await moneyRounder(db, companyId); round(x)` — rounds to the company setting. */
export async function moneyRounder(db, companyId) {
  const dp = await getCompanyDecimals(db, companyId);
  return (v) => roundTo(v, dp);
}

/**
 * pg NUMERIC text → same text without trailing zeros past 2 decimals ("29.2100" → "29.21",
 * "1.2340" → "1.234"). Keeps API output identical for 2-decimal companies after the columns
 * widened to scale 4. Stays a string, so no client sees a type change.
 */
export function trimNumeric(val) {
  const dot = val.indexOf('.');
  if (dot === -1) return val;
  const keep = Math.min(2, val.length - dot - 1);
  let end = val.length;
  while (end > dot + 1 + keep && val[end - 1] === '0') end--;
  return val.slice(0, end);
}
