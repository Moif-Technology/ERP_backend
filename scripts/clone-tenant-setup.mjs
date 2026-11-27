// Copy a tenant's setup (masters only, no transactions, no staff, no stations) into a freshly
// created tenant. Copies: units, groups, sub-groups, products + inventory (qty 0), feature
// overrides, GROUP/SUB_GROUP code sequences. Everything lands on the target's HQ branch.
//
//   node scripts/clone-tenant-setup.mjs --src 11 --dst 12            # dry run (rolls back)
//   node scripts/clone-tenant-setup.mjs --src 11 --dst 12 --commit   # writes
//
// Uses DATABASE_URL from api/.env — that is PRODUCTION when it points at localhost:5433.
import 'dotenv/config';
import pg from 'pg';

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const SRC = Number(arg('--src'));
const DST = Number(arg('--dst'));
const COMMIT = process.argv.includes('--commit');
if (!(SRC > 0) || !(DST > 0) || SRC === DST) {
  console.error('usage: --src <companyId> --dst <companyId> [--commit]');
  process.exit(1);
}

// table, extra WHERE, per-column overrides (SQL expressions; $1 = dst company, :branch = dst branch id)
const TABLES = [
  ['core.unit_master', '', {}],
  ['biz.group_master', '', { branch_id: ':branch' }],
  ['biz.sub_group_master', '', { branch_id: ':branch' }],
  ['core.product_master', '', { last_supplier_id: 'NULL' }],
  ['core.product_inventory', '', { branch_id: ':branch', qty_on_hand: '0' }],
  ['core.tenant_feature_override', '', {}],
  ['core.document_sequence', `AND s.sequence_code IN ('GROUP','SUB_GROUP')
     AND NOT EXISTS (SELECT 1 FROM core.document_sequence d
                      WHERE d.company_id = $1 AND d.branch_id = :branch AND d.sequence_code = s.sequence_code)`,
   { branch_id: ':branch' }],
];
const COMMON = { company_id: '$1', created_at: 'now()', created_by_staff_id: 'NULL' };

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const q = async (sql, p) => (await client.query(sql, p)).rows;

try {
  const [srv] = await q(`SELECT inet_server_addr()::text AS addr, current_database() AS db`);
  console.log(`server ${srv.addr} db ${srv.db} — ${COMMIT ? 'COMMIT' : 'DRY RUN (rollback)'}`);

  const cos = await q(`SELECT company_id, company_name FROM core.company_master WHERE company_id = ANY($1)`, [[SRC, DST]]);
  const name = (id) => cos.find((c) => Number(c.company_id) === id)?.company_name;
  if (!name(SRC) || !name(DST)) throw new Error(`company not found: src ${name(SRC)} dst ${name(DST)}`);
  console.log(`src ${SRC} "${name(SRC)}" -> dst ${DST} "${name(DST)}"`);

  // Guard: only into a fresh tenant.
  const [{ n }] = await q(`SELECT count(*)::int AS n FROM core.product_master WHERE company_id = $1`, [DST]);
  if (n > 0) throw new Error(`dst ${DST} already has ${n} products — refusing (not a fresh tenant)`);

  const [hq] = await q(`SELECT branch_id FROM core.branch_master WHERE company_id = $1 ORDER BY branch_id LIMIT 1`, [DST]);
  if (!hq) throw new Error(`dst ${DST} has no branch`);
  const dstBranch = Number(hq.branch_id);

  await client.query('BEGIN');
  for (const [table, where, over] of TABLES) {
    const [schema, tbl] = table.split('.');
    const cols = (await q(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2
          AND is_identity = 'NO' AND COALESCE(column_default, '') NOT LIKE 'nextval%'
          AND column_name NOT IN ('id', 'uuid')
          AND is_generated = 'NEVER'
        ORDER BY ordinal_position`, [schema, tbl])).map((r) => r.column_name);
    const hasDeleted = cols.includes('is_deleted');
    const exprs = cols.map((c) => ({ ...COMMON, ...over })[c] ?? `s."${c}"`);
    const sql = `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')})
                 SELECT ${exprs.join(', ')} FROM ${table} s
                  WHERE s.company_id = $2 ${hasDeleted ? 'AND s.is_deleted = FALSE' : ''} ${where}
                 ON CONFLICT DO NOTHING`.replaceAll(':branch', String(dstBranch)); // integer from DB
    const src = (await q(`SELECT count(*)::int AS n FROM ${table} s WHERE s.company_id = $1 ${hasDeleted ? 'AND s.is_deleted = FALSE' : ''}`, [SRC]))[0].n;
    const res = await client.query(sql, [DST, SRC]);
    console.log(`${table.padEnd(30)} src ${String(src).padStart(4)}  inserted ${String(res.rowCount).padStart(4)}`);
  }
  // The app may have created GROUP/SUB_GROUP counters at 0 on first login: raise them past the copied codes.
  await client.query(
    `UPDATE core.document_sequence d SET current_value = GREATEST(d.current_value, s.current_value), modified_at = now()
       FROM core.document_sequence s
      WHERE s.company_id = $2 AND s.sequence_code = d.sequence_code
        AND d.company_id = $1 AND d.branch_id = ${dstBranch} AND d.sequence_code IN ('GROUP','SUB_GROUP')`,
    [DST, SRC]);
  await client.query(COMMIT ? 'COMMIT' : 'ROLLBACK');
  console.log(COMMIT ? 'committed' : 'rolled back — rerun with --commit to write');
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('FAILED:', e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
