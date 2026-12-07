// Make a LIVE company as a setup copy of a demo company (no products, stock, sales, customers, suppliers).
// One transaction: rename the demo, register the new company (same as super-admin "create tenant"),
// then copy profile, branches, counters, roles + permissions, staff (new logins, same password/PIN),
// features, limits, subscription, company settings (POS / receipt), report designs.
//
//   node scripts/clone-live-tenant.mjs            # dry run (rolls back)
//   node scripts/clone-live-tenant.mjs --commit   # writes
//
// Uses DATABASE_URL from api/.env — PRODUCTION when it points at localhost:5433.
import 'dotenv/config';
import pg from 'pg';
import { registerCompanyInTransaction } from '../src/core/services/registration.service.js';
import { ensureBranchIntegrationDefaults } from '../src/accounts/repositories/accountsParameter.repository.js';
import { seedDefaultDesignations } from '../src/core/repositories/designation.repository.js';

// ponytail: one-off job for Evolution; values inline, edit for the next tenant.
const SRC = 11;
const DEMO_NEW_NAME = 'S H F HOLDING - L.L.C - O.P.C 1';
const ADMIN_EMAIL = 'hello@evolutionservices.com';
const ADMIN_PASSWORD = process.env.CLONE_ADMIN_PASSWORD; // passed on the command line, never stored
const PERIOD_END = '2027-11-30';
const STAFF_LOGINS = { // src staff_id -> live login (names, roles, counters, password, PIN copied)
  2: 'donnah@evolutionservices.com',
  3: 'sai@evolutionservices.com',
  4: 'amandeep@evolutionservices.com',
  5: 'imran@evolutionservices.com',
};
const COMMIT = process.argv.includes('--commit');
if (!ADMIN_PASSWORD) { console.error('set CLONE_ADMIN_PASSWORD'); process.exit(1); }

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const q = async (sql, p) => (await client.query(sql, p)).rows;

const colCache = {};
/** Copyable columns: skips serial/identity ids and uuid (DB fills them). */
async function cols(table) {
  if (colCache[table]) return colCache[table];
  const [s, t] = table.split('.');
  const rows = await q(
    `SELECT column_name, column_default, is_identity FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`, [s, t]);
  colCache[table] = rows
    .filter((r) => !(r.column_default || '').startsWith('nextval') && r.is_identity !== 'YES' && r.column_name !== 'uuid')
    .map((r) => r.column_name);
  return colCache[table];
}

/** INSERT … SELECT from the src company; overrides = { column: SQL expression } ($1 = dst company). */
async function copyRows(table, dst, extraWhere = '', overrides = {}) {
  const c = await cols(table);
  const list = c.map((x) => `"${x}"`).join(', ');
  const sel = c.map((x) => (x === 'company_id' ? '$1' : overrides[x] ?? `s."${x}"`)).join(', ');
  const res = await client.query(
    `INSERT INTO ${table} (${list}) SELECT ${sel} FROM ${table} s WHERE s.company_id = $2 ${extraWhere}`, [dst, SRC]);
  return res.rowCount;
}

/** UPDATE dst row from the matching src row, skipping key/identity columns. */
async function copyOver(table, dst, keyWhere, skip) {
  const c = (await cols(table)).filter((x) => !skip.includes(x) && x !== 'company_id');
  const set = c.map((x) => `"${x}" = s."${x}"`).join(', ');
  const res = await client.query(
    `UPDATE ${table} d SET ${set} FROM ${table} s WHERE d.company_id = $1 AND s.company_id = $2 AND ${keyWhere}`, [dst, SRC]);
  return res.rowCount;
}

try {
  await client.query('BEGIN');
  const [src] = await q(`SELECT c.*, st.software_code FROM core.company_master c
                           LEFT JOIN core.software_type_master st ON st.software_type_id = c.software_type_id
                          WHERE c.company_id = $1`, [SRC]);
  if (!src) throw new Error(`company ${SRC} not found`);
  const [plan] = await q(`SELECT plan_code FROM core.tenant_subscription WHERE company_id = $1`, [SRC]);
  const [srcAdmin] = await q(`SELECT * FROM core.staff_master WHERE company_id = $1 AND staff_id = 1`, [SRC]);
  const liveName = src.company_name === DEMO_NEW_NAME ? null : src.company_name;
  if (!liveName) throw new Error('demo already renamed — refusing to run twice');
  for (const login of [ADMIN_EMAIL, ...Object.values(STAFF_LOGINS)]) {
    const hit = await q(`SELECT company_id FROM core.staff_master WHERE LOWER(login_name) = LOWER($1) OR LOWER(email) = LOWER($1)`, [login]);
    if (hit.length) throw new Error(`login ${login} already used by company ${hit[0].company_id}`);
  }

  // 1. Demo gets the "1" name, live takes the real name.
  await q(`UPDATE core.company_master SET company_name = $2, updated_at = NOW() WHERE company_id = $1`, [SRC, DEMO_NEW_NAME]);

  // 2. Register exactly like the super-admin "create tenant" (company, HQ branch 1, roles, accounts, admin, trial).
  const reg = await registerCompanyInTransaction(client, {
    companyName: liveName, businessType: 'Retail', firstName: 'Evolution', lastName: 'Admin',
    email: ADMIN_EMAIL, password: ADMIN_PASSWORD, phone: srcAdmin.mobile_no || null, country: 'UAE',
    branches: null, selectedPlan: plan.plan_code, softwareTypeCode: src.software_code || 'ERP',
    setupBlueprint: null, trialDays: 14, emailVerified: true,
  });
  const DST = reg.companyId;
  console.log(`new company_id ${DST}`);

  // 3. Company profile (TRN/address, currency, decimals, VAT, variant, logo …) — not ids/code/name.
  await copyOver('core.company_master', DST, 'TRUE',
    ['company_id', 'company_code', 'company_name', 'created_at', 'updated_at', 'status', 'is_deleted', 'contact_person', 'phone']);

  // 4. Branches: HQ 1 takes the demo's branch 1, then 2..n with the same ids/codes/names.
  await copyOver('core.branch_master', DST, 'd.branch_id = 1 AND s.branch_id = 1', ['branch_id', 'created_at']);
  const nb = await copyRows('core.branch_master', DST, 'AND s.branch_id <> 1', { created_at: 'NOW()', updated_at: 'NOW()' });
  for (const { branch_id: b } of await q(`SELECT branch_id FROM core.branch_master WHERE company_id = $1 AND branch_id <> 1`, [DST])) {
    await ensureBranchIntegrationDefaults(client, DST, b); // same as creating a branch in ERP
    await seedDefaultDesignations(client, DST, b);
  }

  // 5. Counters (stations) — same ids, codes, names, counter numbers, branch links.
  const ns = await copyRows('core.station_master', DST, '', { created_at: 'NOW()', modified_at: 'NULL' });

  // 6. Roles + permissions: demo's set replaces the registration defaults (role ids kept).
  await q(`DELETE FROM core.role_permission WHERE company_id = $1`, [DST]);
  await q(`UPDATE core.role_master SET role_name = role_name || ' __old' WHERE company_id = $1`, [DST]);
  await copyOver('core.role_master', DST, 'd.role_id = s.role_id', ['role_id', 'created_at']);
  const nr = await copyRows('core.role_master', DST,
    `AND NOT EXISTS (SELECT 1 FROM core.role_master d WHERE d.company_id = $1 AND d.role_id = s.role_id)`);
  await q(`DELETE FROM core.role_master WHERE company_id = $1 AND role_name LIKE '% __old'`, [DST]);
  const np = await copyRows('core.role_permission', DST);

  // 7. Staff: admin keeps the new login/password, takes code/mobile/PIN; cashiers copied with new logins.
  await q(`UPDATE core.staff_master d SET staff_code = s.staff_code, mobile_no = s.mobile_no, staff_pin = s.staff_pin
             FROM core.staff_master s WHERE d.company_id = $1 AND d.staff_id = 1 AND s.company_id = $2 AND s.staff_id = 1`, [DST, SRC]);
  let nst = 0;
  for (const [sid, login] of Object.entries(STAFF_LOGINS)) {
    nst += await copyRows('core.staff_master', DST, `AND s.staff_id = ${Number(sid)}`, {
      login_name: `'${login}'`, email: `'${login}'`, created_at: 'NOW()', created_by: `'clone-live-tenant'`,
      modified_at: 'NULL', modified_by: 'NULL', failed_login_count: '0', email_verify_token: 'NULL', email_verify_expires: 'NULL',
    });
  }

  // 8. Features, limits, settings (POS / receipt Control Panel), report designs, locations.
  for (const t of ['core.tenant_feature_override', 'core.tenant_limit_override', 'core.company_parameter_value', 'core.report_designs', 'core.location_master']) {
    await q(`DELETE FROM ${t} WHERE company_id = $1`, [DST]);
  }
  const nf = await copyRows('core.tenant_feature_override', DST);
  const nl = await copyRows('core.tenant_limit_override', DST);
  const npv = await copyRows('core.company_parameter_value', DST);
  const nrd = await copyRows('core.report_designs', DST);
  const nloc = await copyRows('core.location_master', DST);

  // 9. Subscription: active, same plan, 1 year.
  await q(`UPDATE core.tenant_subscription SET status = 'active', subscription_started_at = NOW(),
             current_period_starts_at = NOW(), current_period_ends_at = $2, trial_ends_at = $2, updated_at = NOW()
           WHERE company_id = $1`, [DST, PERIOD_END]);

  const sum = async (t) => (await q(`SELECT count(*)::int n FROM ${t} WHERE company_id = $1`, [DST]))[0].n;
  console.log({ branchesAdded: nb, stations: ns, rolesAdded: nr, permissions: np, staffAdded: nst, features: nf, limits: nl, settings: npv, reportDesigns: nrd, locations: nloc });
  console.log('dst totals', {
    branches: await sum('core.branch_master'), stations: await sum('core.station_master'), roles: await sum('core.role_master'),
    permissions: await sum('core.role_permission'), staff: await sum('core.staff_master'), products: await sum('core.product_master'),
    sales: await sum('ops.sales_master'),
  });
  console.log('company', (await q(`SELECT company_id, company_code, company_name, software_type_id, business_variant, decimal_places, vat_enabled FROM core.company_master WHERE company_id IN ($1,$2) ORDER BY 1`, [SRC, DST])));
  console.log('branches', await q(`SELECT branch_id, branch_code, branch_name, branch_type, status FROM core.branch_master WHERE company_id = $1 ORDER BY 1`, [DST]));
  console.log('stations', await q(`SELECT station_id, branch_id, station_code, station_name FROM core.station_master WHERE company_id = $1 ORDER BY 1`, [DST]));
  console.log('staff', await q(`SELECT staff_id, staff_code, staff_name, login_name, role_id, branch_id, password_hash IS NOT NULL pw, staff_pin IS NOT NULL pin FROM core.staff_master WHERE company_id = $1 ORDER BY 1`, [DST]));
  console.log('subscription', await q(`SELECT plan_code, status, current_period_ends_at FROM core.tenant_subscription WHERE company_id = $1`, [DST]));

  await client.query(COMMIT ? 'COMMIT' : 'ROLLBACK');
  console.log(COMMIT ? 'COMMITTED' : 'DRY RUN — rolled back');
} catch (e) {
  await client.query('ROLLBACK');
  console.error('FAILED, rolled back:', e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
