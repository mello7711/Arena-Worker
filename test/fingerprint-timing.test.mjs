import test from 'node:test';
import assert from 'node:assert/strict';
import { probeDelay, cardDelay } from '../src/fingerprint/timing.mjs';

test('configured interval of 0 means zero wait (no forced 3s)', () => {
  assert.equal(probeDelay(0), 0);
  assert.equal(probeDelay(0, () => 0.99), 0);
  assert.equal(cardDelay(0), 0);
});
test('legacy default cadence is preserved at base 3000 (3~7s)', () => {
  assert.equal(probeDelay(3000, () => 0), 3000);
  assert.equal(probeDelay(3000, () => 0.9999), 6999);
  assert.ok(probeDelay(3000) >= 3000 && probeDelay(3000) < 7000);
});
test('configured base plus humanized jitter, clamped to 60s', () => {
  assert.equal(probeDelay(500, () => 0.5), 2500);
  assert.equal(cardDelay(500, () => 0.5), 2500);
  assert.ok(probeDelay(999999) <= 64000);
});
