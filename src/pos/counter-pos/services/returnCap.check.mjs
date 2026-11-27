// Run: node src/pos/counter-pos/services/returnCap.check.mjs  (from api/) — fake DB client, touches no database.
import assert from 'node:assert/strict';
import { checkReturnAgainstBill } from './sales.service.js';

const fakeClient = ({ bill = { prefix: 'B-', transaction_type: 'SALE', post_status: 'POSTED' }, sold = [], returned = [] }) => ({
  query: async (sql) => {
    if (/return_sales_id = \$2/.test(sql)) return { rows: returned };
    if (/FROM ops\.sales_child\s+WHERE/.test(sql)) return { rows: sold };
    if (/FROM ops\.sales_master WHERE/.test(sql)) return { rows: bill ? [bill] : [] };
    throw new Error(`unexpected sql: ${sql}`);
  },
});
const p1 = (qty) => ({ product_id: 1, group_id: 9, qty });
const line = (qty, extra = {}) => ({ productId: 1, groupId: 9, qty: -qty, description: 'Milk', returnOfSalesId: 32, ...extra });
const run = (client, lines, offline = null) => checkReturnAgainstBill(client, { companyId: 12, lines, offline });
const rejects = (p, status, re) => assert.rejects(p, (e) => e.status === status && re.test(e.message));

assert.equal(await run(fakeClient({}), [{ productId: 1, qty: -1 }]), null);                       // plain return, no bill
assert.equal(await run(fakeClient({ sold: [p1(2)] }), [line(1)]), 32);                            // within sold
assert.equal(await run(fakeClient({ sold: [p1(2)], returned: [p1(1)] }), [line(1)]), 32);         // exactly what's left
await rejects(run(fakeClient({ sold: [p1(2)], returned: [p1(1)] }), [line(2)]), 409, /only 1 left/);
await rejects(run(fakeClient({ sold: [p1(2)], returned: [p1(2)] }), [line(1)]), 409, /already fully returned/);
await rejects(run(fakeClient({ sold: [p1(2)] }), [line(1), line(2)]), 409, /only 2 left/);        // split lines add up
await rejects(run(fakeClient({ sold: [p1(2)] }), [line(1), { productId: 7, qty: -1, description: 'Bread' }]), 409, /Bread is not on bill B-32/);
await rejects(run(fakeClient({ sold: [p1(2)] }), [line(1), line(1, { returnOfSalesId: 33 })]), 400, /one bill/);
await rejects(run(fakeClient({ bill: { prefix: 'R-', transaction_type: 'RETURN' } }), [line(1)]), 400, /return bill/);
await rejects(run(fakeClient({ bill: { prefix: 'B-', transaction_type: 'SALE', post_status: 'CANCELLED' } }), [line(1)]), 400, /cancelled/);
await rejects(run(fakeClient({ bill: null }), [line(1)]), 404, /not found/);
assert.equal(await run(fakeClient({ sold: [{ product_id: null, group_id: 5, qty: 1 }] }), [{ productId: null, groupId: 5, qty: -1, returnOfSalesId: 32 }]), 32); // open-price group line
assert.equal(await run(fakeClient({ sold: [p1(1)], returned: [p1(1)] }), [line(1)], { offlineBillNo: 'OFF-1' }), 32); // offline: link, no reject

console.log('return cap checks OK');
process.exit(0);
