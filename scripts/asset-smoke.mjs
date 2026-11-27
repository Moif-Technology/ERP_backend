/**
 * End-to-end smoke test for the Asset module (migration 151) against a RUNNING api.
 * Creates real rows — point it at a local/test database only.
 *
 *   API_URL=http://localhost:5011 ASSET_USER=asset.test ASSET_PASS=Asset@123 node scripts/asset-smoke.mjs
 *
 * Flow: category + reasons → 2 assets → scan → out to customer → double-out blocked →
 * in (one good, one damaged; damaged without reason blocked) → repair → transfer →
 * out to employee → lost → reports.
 */
import assert from 'node:assert/strict';

const API = process.env.API_URL || 'http://localhost:5011';
let token = '';

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function ok(method, path, body) {
  const r = await call(method, path, body);
  assert.ok(r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}
async function getOrCreate(listPath, match, createPath, body) {
  const found = (await ok('GET', listPath)).items.find(match);
  return found || ok('POST', createPath, body);
}

const login = await ok('POST', '/api/auth/login', { username: process.env.ASSET_USER || 'asset.test', password: process.env.ASSET_PASS || 'Asset@123' });
token = login.accessToken;
const branchId = login.session?.branch?.branchId ?? login.session?.staff?.branchId ?? 1;

const cat = await getOrCreate('/api/asset/categories', (c) => c.categoryName === 'Smoke Laptop', '/api/asset/categories', { categoryName: 'Smoke Laptop' });
const dmg = await getOrCreate('/api/asset/reasons?type=DAMAGE', (r) => r.reasonName === 'Screen broken', '/api/asset/reasons', { reasonType: 'DAMAGE', reasonName: 'Screen broken' });
const purpose = await getOrCreate('/api/asset/reasons?type=OUT', (r) => r.reasonName === 'Rental', '/api/asset/reasons', { reasonType: 'OUT', reasonName: 'Rental' });
const stReason = await getOrCreate('/api/asset/reasons?type=STATUS', (r) => r.reasonName === 'Sent for repair', '/api/asset/reasons', { reasonType: 'STATUS', reasonName: 'Sent for repair' });

// Customer (shared core master)
let { data: custList } = await call('GET', '/api/customers', null);
let customers = Array.isArray(custList) ? custList : custList?.customers ?? [];
let customer = customers.find((c) => c.customerName === 'Smoke Rental Customer');
if (!customer) {
  customer = await ok('POST', '/api/customers', { customerName: 'Smoke Rental Customer', customerCode: 'SMOKE-RC', mobileNo: '0500000000' });
  customer = customer.customer ?? customer;
}
const customerId = customer.customerId;
assert.ok(customerId, 'customer id');

// Validation: missing name / bad copies
assert.equal((await call('POST', '/api/asset/assets', { categoryId: cat.id, branchId })).status, 400);
assert.equal((await call('POST', '/api/asset/assets', { assetName: 'x', categoryId: cat.id, branchId, copies: 101 })).status, 400);

// 2 copies → 2 codes
const created = (await ok('POST', '/api/asset/assets', {
  assetName: 'Dell Latitude 5440', categoryId: cat.id, branchId, brand: 'Dell', purchaseCost: 3200, copies: 2,
})).items;
assert.equal(created.length, 2);
assert.match(created[0].assetCode, /^AST-\d{5}$/);
assert.notEqual(created[0].assetCode, created[1].assetCode);
const [a1, a2] = created;

// Scan lookup (case-insensitive)
assert.equal((await ok('GET', `/api/asset/assets/scan/${a1.assetCode.toLowerCase()}`)).id, a1.id);
assert.equal((await call('GET', '/api/asset/assets/scan/NOPE-404')).status, 404);

// OUT to customer
assert.equal((await call('POST', '/api/asset/movements/out', { holderType: 'CUSTOMER', assetIds: [a1.id] })).status, 400, 'customer required');
const out1 = await ok('POST', '/api/asset/movements/out', {
  holderType: 'CUSTOMER', customerId, reasonId: purpose.id, expectedReturn: '2026-01-01', remarks: 'smoke', assetIds: [a1.id, a2.id],
});
assert.match(out1.docNo, /^AOUT-\d{4}$/);
assert.equal(out1.count, 2);
const blocked = await call('POST', '/api/asset/movements/out', { holderType: 'CUSTOMER', customerId, assetIds: [a1.id] });
assert.equal(blocked.status, 409, 'double out must be blocked');

const outNow = (await ok('GET', `/api/asset/assets?status=OUT&customerId=${customerId}`)).items.filter((x) => [a1.id, a2.id].includes(x.id));
assert.equal(outNow.length, 2);
assert.equal(outNow[0].holderName, 'Smoke Rental Customer');
assert.ok(outNow[0].daysOut >= 0);
assert.ok((await ok('GET', '/api/asset/assets?overdue=1')).items.some((x) => x.id === a1.id), 'past expected return → overdue');

// IN: damaged needs a reason
assert.equal((await call('POST', '/api/asset/movements/in', { items: [{ assetId: a2.id, condition: 'DAMAGED' }] })).status, 400);
const in1 = await ok('POST', '/api/asset/movements/in', { items: [
  { assetId: a1.id, condition: 'GOOD' },
  { assetId: a2.id, condition: 'DAMAGED', damageReasonId: dmg.id, damageCharge: 150, remarks: 'cracked' },
] });
assert.match(in1.docNo, /^AIN-\d{4}$/);
assert.equal(in1.damaged, 1);
assert.equal((await ok('GET', `/api/asset/assets/${a1.id}`)).status, 'AVAILABLE');
const d2 = await ok('GET', `/api/asset/assets/${a2.id}`);
assert.equal(d2.status, 'DAMAGED');
assert.equal(d2.holderType, null);
assert.equal(d2.movements[0].reasonName, 'Screen broken');
assert.equal(d2.movements[0].holderName, 'Smoke Rental Customer');

// IN again → blocked (not out)
assert.equal((await call('POST', '/api/asset/movements/in', { items: [{ assetId: a1.id }] })).status, 409);

// Status flow: DAMAGED → REPAIR → AVAILABLE; DISPOSED is terminal
await ok('POST', `/api/asset/assets/${a2.id}/status`, { toStatus: 'REPAIR', reasonId: stReason.id });
await ok('POST', `/api/asset/assets/${a2.id}/status`, { toStatus: 'AVAILABLE' });
assert.equal((await call('POST', `/api/asset/assets/${a2.id}/status`, { toStatus: 'OUT' })).status, 409);

// Transfer
const tr = await ok('POST', `/api/asset/assets/${a2.id}/transfer`, { toBranchId: branchId, location: 'Store room' });
assert.equal(tr.location, 'Store room');

// OUT to employee → LOST
const emps = (await ok('GET', '/api/asset/employees')).items;
if (emps.length) {
  await ok('POST', '/api/asset/movements/out', { holderType: 'EMPLOYEE', employeeId: emps[0].id, assetIds: [a2.id] });
  assert.equal((await ok('GET', `/api/asset/assets/${a2.id}`)).holderName, emps[0].employeeName);
  await ok('POST', `/api/asset/assets/${a2.id}/status`, { toStatus: 'LOST', remarks: 'employee lost it' });
  assert.equal((await ok('GET', `/api/asset/assets/${a2.id}`)).status, 'LOST');
}

// Reports
const today = new Date().toISOString().slice(0, 10);
const damage = (await ok('GET', `/api/asset/reports/movements?type=IN&condition=DAMAGED&from=${today}&to=${today}`)).items;
const myDamage = damage.find((m) => m.assetId === a2.id);
assert.ok(myDamage, 'damage report row');
assert.equal(myDamage.damageCharge, 150);
assert.equal(myDamage.reasonName, 'Screen broken');
assert.ok(myDamage.daysOut >= 0);
const byDoc = (await ok('GET', `/api/asset/reports/movements?docNo=${out1.docNo}`)).items;
assert.equal(byDoc.length, 2);
const summary = await ok('GET', '/api/asset/assets/summary');
assert.ok(summary.total >= 2);

// Edit + delete rules
const edited = await ok('PUT', `/api/asset/assets/${a1.id}`, { ...a1, assetName: 'Dell Latitude 5440 (edited)', tagNo: `TAG-${a1.id}` });
assert.equal(edited.tagNo, `TAG-${a1.id}`);
assert.equal((await ok('GET', `/api/asset/assets/scan/TAG-${a1.id}`)).id, a1.id, 'scan by tag no');
assert.equal((await call('DELETE', `/api/asset/categories/${cat.id}`)).status, 409, 'category in use');

console.log(`asset smoke OK — ${a1.assetCode}, ${a2.assetCode}, ${out1.docNo}, ${in1.docNo}`);
