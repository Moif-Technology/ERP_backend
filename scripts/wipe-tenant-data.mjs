// Reset ONE tenant to a fresh-demo state: delete its business data (products, stock, sales,
// purchases, suppliers, customers, counter closes, vouchers, CRM/HR/garage records, doc numbering)
// and KEEP its setup (company, branches, stations + enrolled tills, staff logins, roles/permissions,
// features/limits, subscription, units, chart of accounts, VAT/voucher types, settings, audit logs).
//
//   node scripts/wipe-tenant-data.mjs --company 11                 # dry run (rolls back)
//   node scripts/wipe-tenant-data.mjs --company 11 --execute       # deletes + commits
//   node scripts/wipe-tenant-data.mjs --company 10 --tables ops.sales_master,core.product_master  # only these
//
// Every deleted row is first saved as JSON to --backup-dir (default ../_backups/company<N>_<date>).
// Uses DATABASE_URL from api/.env — that is PRODUCTION when it points at localhost:5433.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const CO = Number(arg('--company'));
const EXECUTE = process.argv.includes('--execute');
if (!(CO > 0)) { console.error('usage: --company <id> [--execute] [--backup-dir <dir>]'); process.exit(1); }
const BACKUP_DIR = arg('--backup-dir')
  ?? path.resolve(import.meta.dirname, '..', '..', '_backups', `company${CO}_${new Date().toISOString().slice(0, 10)}`);

// Business data, children before parents where known (FK leftovers are retried in later passes).
const WIPE = [
  // sales / counter
  'ops.sales_payment_split', 'ops.sales_child', 'ops.sales_void_log', 'ops.item_cancel', 'ops.item_clear',
  'ops.recipe_transaction', 'ops.sales_master', 'ops.cash_in_out', 'ops.counter_close',
  'ops.daily_counter_transaction', 'ops.discount_entry', 'ops.gift_voucher',
  'ops.kot_child', 'ops.kot_child_temp', 'ops.kot_master', 'ops.kot_master_temp',
  // purchasing / documents
  'ops.purchase_child', 'ops.purchase_master', 'ops.quotation_child', 'ops.quotation_master',
  'ops.lpo_child', 'ops.lpo_master', 'ops.lpo_order_form_child', 'ops.lpo_order_form_master',
  'ops.material_request_child', 'ops.material_request_master',
  'ops.delivery_order_child', 'ops.delivery_order_master', 'ops.party_order_detail', 'ops.party_order_master',
  'ops.receipt_child', 'ops.receipt_master', 'ops.appointment_service', 'ops.appointment_master',
  // stock
  'ops.stock_adjustment', 'ops.stock_balance_entry', 'ops.stock_entry_detail', 'ops.stock_entry_master',
  'ops.transfer_detail', 'ops.transfer_master', 'ops.product_log_entry', 'ops.product_movement_register',
  'ops.offer_packet_line', 'ops.offer_packet', 'ops.offer_packing_entry', 'ops.offer_unpacking_entry',
  'ops.van_sale_settlement_master', 'biz.grn_child', 'biz.grn_master', 'biz.fast_move_reg',
  // accounts entries (chart of accounts / voucher types are kept)
  'accounts.voucher_detail', 'accounts.voucher_master', 'accounts.transaction_expense_detail',
  'accounts.cash_transaction_child', 'accounts.cash_transaction_master',
  // garage
  'garage.job_card_status_history', 'garage.job_code_punching', 'garage.job_card_follow_up',
  'garage.job_card_line', 'garage.job_card_child', 'garage.part_request', 'garage.invoice_line', 'garage.invoice',
  'garage.gate_pass', 'garage.sublet_lpo', 'garage.sublet_job', 'garage.estimation_line', 'garage.estimation_child',
  'garage.estimation', 'garage.estimation_master', 'garage.consumable_usage', 'garage.lubricant_usage',
  'garage.time_punching_detail', 'garage.time_punching_master', 'garage.delivery_master',
  'garage.job_card', 'garage.job_card_master', 'garage.pre_job_card', 'garage.pre_job_card_master',
  'garage.vehicle_master',
  // CRM / loyalty
  'biz.customer_followup', 'biz.customer_interaction_log', 'biz.customer_note', 'biz.opportunity_master',
  'biz.lead_master', 'biz.customer_advance_payment', 'biz.loyalty_movement_register', 'biz.loyalty_details',
  'biz.loyalty_voucher_master', 'biz.customer_address', 'biz.customer_contact',
  // HR records (employees' setup is kept)
  'hr.attendance_log', 'hr.attendance_pair', 'hr.attendance_daily', 'hr.attendance_monthly', 'hr.leave_request',
  'hr.payroll_detail', 'hr.payroll_master', 'hr.loan_transaction', 'hr.loan_master', 'hr.shift_assignment',
  // masters: products, groups, suppliers, customers
  'core.product_supplier', 'core.product_inventory', 'core.product_master',
  'biz.sub_sub_group_master', 'biz.sub_group_master', 'biz.group_master',
  'biz.supplier_master', 'biz.customer_master',
  // numbering restarts from 1 (rows auto-provision on next use)
  'core.document_sequence',
];

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const q = async (sql, p) => (await client.query(sql, p)).rows;

try {
  const [srv] = await q(`SELECT inet_server_addr()::text AS addr, current_database() AS db`);
  const [co] = await q(`SELECT company_id, company_name FROM core.company_master WHERE company_id = $1`, [CO]);
  if (!co) throw new Error(`company ${CO} not found`);
  console.log(`server ${srv.addr} db ${srv.db} — company ${CO} "${co.company_name}" — ${EXECUTE ? 'EXECUTE' : 'DRY RUN (rollback)'}`);

  // Only tables that exist and are scoped by company_id.
  const scoped = new Set((await q(`
    SELECT c.table_schema || '.' || c.table_name AS t FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.column_name = 'company_id' AND t.table_type = 'BASE TABLE'`)).map((r) => r.t));
  // --tables a.b,c.d narrows the wipe to just those tables (e.g. only sales + menu).
  const only = arg('--tables')?.split(',').map((t) => t.trim()).filter(Boolean);
  const unknown = (only ?? []).filter((t) => !scoped.has(t));
  if (unknown.length) throw new Error(`not company-scoped tables: ${unknown.join(', ')}`);
  const tables = (only ?? WIPE).filter((t) => scoped.has(t));

  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');

  // Other tenants' row counts, to prove they are untouched.
  const others = async () => {
    const counts = {};
    for (const t of tables) counts[t] = Number((await q(`SELECT count(*) AS n FROM ${t} WHERE company_id <> $1`, [CO]))[0].n);
    return counts;
  };
  const othersBefore = await others();

  // Backup every row that is about to go.
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  let backedUp = 0;
  for (const t of tables) {
    const rows = await q(`SELECT * FROM ${t} WHERE company_id = $1`, [CO]);
    if (!rows.length) continue;
    fs.writeFileSync(path.join(BACKUP_DIR, `${t}.json`), JSON.stringify(rows));
    backedUp += rows.length;
  }
  console.log(`backup: ${backedUp} rows -> ${BACKUP_DIR}`);

  // Delete; FK order problems are retried in later passes.
  let pending = tables;
  const deleted = {};
  for (let pass = 1; pending.length && pass <= 6; pass++) {
    const retry = [];
    for (const t of pending) {
      await client.query('SAVEPOINT sp');
      try {
        const r = await client.query(`DELETE FROM ${t} WHERE company_id = $1`, [CO]);
        await client.query('RELEASE SAVEPOINT sp');
        if (r.rowCount) deleted[t] = (deleted[t] ?? 0) + r.rowCount;
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT sp');
        if (pass === 6) throw new Error(`${t}: ${e.message}`);
        retry.push(t);
      }
    }
    pending = retry;
  }
  const total = Object.values(deleted).reduce((a, b) => a + b, 0);
  for (const [t, n] of Object.entries(deleted)) console.log(`  ${t.padEnd(34)} ${n}`);
  console.log(`deleted ${total} rows`);
  if (total !== backedUp) throw new Error(`deleted ${total} != backed up ${backedUp}`);

  // Verify: company empty in these tables, every other tenant unchanged.
  for (const t of tables) {
    const [{ n }] = await q(`SELECT count(*)::int AS n FROM ${t} WHERE company_id = $1`, [CO]);
    if (n) throw new Error(`${t} still has ${n} rows for company ${CO}`);
  }
  const othersAfter = await others();
  const changed = tables.filter((t) => othersBefore[t] !== othersAfter[t]);
  if (changed.length) throw new Error(`other tenants changed in: ${changed.join(', ')}`);
  console.log('verified: company empty in wiped tables, other tenants unchanged');

  await client.query(EXECUTE ? 'COMMIT' : 'ROLLBACK');
  console.log(EXECUTE ? 'COMMITTED' : 'DRY RUN rolled back — nothing changed. Re-run with --execute.');
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('ABORTED, nothing changed:', e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
