import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seedDefaultTenantRoles } from '../src/core/repositories/role.repository.js';
import { requirePermission } from '../src/middleware/entitlementMiddleware.js';

test('default cashiers can hold and recall without gaining hold deletion', async () => {
  const grants = new Map();
  const db = { async query(sql, params) {
    if (sql.includes('pm.permission_code = ANY') && Array.isArray(params[2])) {
      grants.set(params[1], new Set(params[2]));
    }
    return { rows: [] };
  } };
  await seedDefaultTenantRoles(db, 42);
  for (const roleId of [3, 8]) {
    const req = { authStaff: { permissionSet: grants.get(roleId) } };
    for (const permission of ['pos.order_list.view', 'pos.order_list.create']) {
      let allowed = false;
      requirePermission(permission)(req, {}, () => { allowed = true; });
      assert.equal(allowed, true);
    }
    let status;
    const res = { status(code) { status = code; return this; }, json() {} };
    requirePermission('pos.order_list.delete')(req, res, () => assert.fail('Deletion must remain restricted'));
    assert.equal(status, 403);
  }
});

test('hold remains forbidden when a role has no hold permission', () => {
  let status;
  const res = { status(code) { status = code; return this; }, json() {} };
  requirePermission('pos.order_list.create')(
    { authStaff: { permissionSet: new Set(['pos.billing.create']) } },
    res, () => assert.fail('Billing alone must not bypass hold permissions'),
  );
  assert.equal(status, 403);
});
