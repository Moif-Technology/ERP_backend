import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCashDenoms } from '../src/pos/counter-pos/services/counter.service.js';

test('counted notes kept, zero counts dropped, biggest note first', () => {
  assert.deepEqual(
    parseCashDenoms([{ value: 0.5, count: 4 }, { value: 100, count: 0 }, { value: 500, count: 3 }]),
    [{ value: 500, count: 3 }, { value: 0.5, count: 4 }],
  );
});

test('nothing counted = null (cashier typed the amount)', () => {
  assert.equal(parseCashDenoms(undefined), null);
  assert.equal(parseCashDenoms([]), null);
  assert.equal(parseCashDenoms([{ value: 50, count: 0 }]), null);
});

test('bad input rejected with 400', () => {
  for (const bad of ['500x3', [{ value: -5, count: 1 }], [{ value: 'abc', count: 1 }],
    [{ value: 10, count: 1.5 }], [{ value: 10, count: -1 }], Array(31).fill({ value: 1, count: 1 })]) {
    assert.throws(() => parseCashDenoms(bad), (e) => e.status === 400);
  }
});
