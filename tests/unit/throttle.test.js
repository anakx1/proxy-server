'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { LoginThrottle } = require('../../src/auth/throttle');

test('locks an IP after repeated failures and unlocks after the window', () => {
  let now = 1_000_000;
  const throttle = new LoginThrottle({ maxIpFailures: 3, maxUserFailures: 99, lockoutMs: 60_000, now: () => now });

  for (let i = 0; i < 3; i += 1) {
    assert.equal(throttle.check('1.2.3.4', 'admin').allowed, true);
    const failure = throttle.fail('1.2.3.4', 'admin');
    assert.equal(failure.locked, i === 2);
    if (i === 2) assert.ok(failure.retryAfterMs > 0);
  }

  const locked = throttle.check('1.2.3.4', 'admin');
  assert.equal(locked.allowed, false);
  assert.ok(locked.retryAfterMs > 0);

  now += 61_000;
  assert.equal(throttle.check('1.2.3.4', 'admin').allowed, true);
});

test('a successful login clears the counters', () => {
  let now = 0;
  const throttle = new LoginThrottle({ maxIpFailures: 2, maxUserFailures: 99, now: () => now });

  throttle.fail('ip', 'user');
  throttle.success('ip', 'user');
  throttle.fail('ip', 'user');

  assert.equal(throttle.check('ip', 'user').allowed, true);
});

test('usernames have an independent lockout budget', () => {
  const throttle = new LoginThrottle({ maxIpFailures: 999, maxUserFailures: 2, now: () => 0 });
  throttle.fail('ip-a', 'admin');
  throttle.fail('ip-b', 'admin');

  assert.equal(throttle.check('ip-c', 'admin').allowed, false);
  assert.equal(throttle.check('ip-c', 'other').allowed, true);
});
