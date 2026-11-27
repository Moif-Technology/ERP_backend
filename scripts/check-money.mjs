// Self-check for src/utils/money.js — run: node scripts/check-money.mjs
import assert from 'node:assert/strict';
import { roundTo, trimNumeric, clampDecimals } from '../src/utils/money.js';

assert.equal(roundTo(1.005, 2), 1.01);
assert.equal(roundTo(-1.005, 2), -1.01);
assert.equal(roundTo(2.5, 0), 3);
assert.equal(roundTo(1.2345, 3), 1.235);
assert.equal(roundTo('29.215', 2), 29.22);
assert.equal(roundTo(1e-7, 2), 0);
assert.equal(roundTo('abc', 2), 0);
// gross → net at 4 dp → gross again always lands back on the typed price
for (let g = 1; g <= 100000; g++) {
  const gross = g / 100;
  const net = roundTo(gross / 1.05, 4);
  assert.equal(roundTo(net * 1.05, 2), gross, `5% round-trip failed for ${gross}`);
}

assert.equal(trimNumeric('29.2100'), '29.21');
assert.equal(trimNumeric('0.0000'), '0.00');
assert.equal(trimNumeric('1.2340'), '1.234');
assert.equal(trimNumeric('1.2345'), '1.2345');
assert.equal(trimNumeric('-1.5000'), '-1.50');
assert.equal(trimNumeric('2.0'), '2.0');
assert.equal(trimNumeric('15'), '15');
assert.equal(trimNumeric('NaN'), 'NaN');

assert.equal(clampDecimals('3'), 3);
assert.equal(clampDecimals(null), 2);
assert.equal(clampDecimals(7), 2);
console.log('money ok');
