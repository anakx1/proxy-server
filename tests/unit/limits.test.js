'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ProxyLimits } = require('../../src/proxy/limits');

function makeLimits(overrides = {}) {
  let now = 1_000;
  const limits = new ProxyLimits({
    config: {
      maxConnections: 10,
      maxConnectionsPerUser: 10,
      maxConnectionsPerIp: 10,
      maxRequestsPerMinutePerUser: 10,
      maxRequestsPerMinutePerIp: 10,
      violationThreshold: 3,
      violationWindowMs: 1000,
      banDurationMs: 5000,
      ...overrides,
    },
    now: () => now,
  });
  return {
    limits,
    advance(ms) {
      now += ms;
    },
    now() {
      return now;
    },
  };
}

test('enforces per-IP and per-user request rates', () => {
  const { limits, advance } = makeLimits({
    maxRequestsPerMinutePerUser: 2,
    maxRequestsPerMinutePerIp: 2,
  });

  const first = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(first.ok, true);
  first.release();

  const second = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(second.ok, true);
  second.release();

  const third = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'rate');
  assert.ok(third.retryAfterMs > 0);

  advance(60_001);
  const afterWindow = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(afterWindow.ok, true);
  afterWindow.release();
});

test('enforces global, per-user and per-IP connection capacity', () => {
  const { limits } = makeLimits({
    maxConnections: 1,
    maxConnectionsPerUser: 1,
    maxConnectionsPerIp: 1,
    maxRequestsPerMinutePerUser: 0,
    maxRequestsPerMinutePerIp: 0,
  });

  const first = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(first.ok, true);

  const second = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'capacity');

  first.release();
  const third = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(third.ok, true);
  third.release();
});

test('release is idempotent and updates counters', () => {
  const { limits } = makeLimits();
  const lease = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(limits.snapshot().active, 1);
  lease.release();
  lease.release();
  assert.equal(limits.snapshot().active, 0);
});

test('temporarily bans an IP and user after repeated policy violations', () => {
  const { limits, advance } = makeLimits({
    maxRequestsPerMinutePerUser: 0,
    maxRequestsPerMinutePerIp: 0,
    violationThreshold: 2,
    violationWindowMs: 1000,
    banDurationMs: 5000,
  });

  limits.noteRejection('policy', { ip: '198.51.100.1', user: 'alice' });
  assert.equal(limits.begin({ ip: '198.51.100.1', user: 'alice' }).ok, true);

  limits.noteRejection('policy', { ip: '198.51.100.1', user: 'alice' });
  const banned = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(banned.ok, false);
  assert.equal(banned.reason, 'ban');
  assert.ok(banned.retryAfterMs > 0);
  assert.equal(limits.snapshot().banned, 2);

  advance(5001);
  const afterBan = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  assert.equal(afterBan.ok, true);
  afterBan.release();
});

test('rate-limit rejections count toward bans, DNS failures do not', () => {
  const { limits } = makeLimits({
    maxRequestsPerMinutePerUser: 0,
    maxRequestsPerMinutePerIp: 0,
    violationThreshold: 2,
  });

  limits.noteRejection('dns', { ip: '198.51.100.2', user: 'alice' });
  limits.noteRejection('dns', { ip: '198.51.100.2', user: 'alice' });
  assert.equal(limits.begin({ ip: '198.51.100.2', user: 'alice' }).ok, true);

  limits.noteRejection('rate', { ip: '198.51.100.2', user: 'alice' });
  limits.noteRejection('rate', { ip: '198.51.100.2', user: 'alice' });
  assert.equal(limits.begin({ ip: '198.51.100.2', user: 'alice' }).reason, 'ban');
});

test('snapshot reports active counts, bans and rejection metrics', () => {
  const { limits } = makeLimits();
  const lease = limits.begin({ ip: '198.51.100.1', user: 'alice' });
  limits.noteRejection('policy', { ip: '198.51.100.1', user: 'alice' });
  limits.noteRejection('capacity', { ip: '198.51.100.1', user: 'alice' });
  limits.noteRejection('dns', { ip: '198.51.100.1', user: 'alice' });

  const snapshot = limits.snapshot();
  assert.equal(snapshot.active, 1);
  assert.equal(snapshot.max.global, 10);
  assert.equal(snapshot.rejections.policy, 1);
  assert.equal(snapshot.rejections.capacity, 1);
  assert.equal(snapshot.rejections.dns, 1);
  lease.release();
});
