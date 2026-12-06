'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ForbiddenError } = require('../../src/shared/errors');
const {
  isAllowedRemoteControlAddress,
  remoteControlGuard,
} = require('../../src/control/middleware');
const { testConfig } = require('../helpers');

function runGuard(guard, req) {
  let result;
  guard(req, {}, (err) => {
    result = err;
  });
  return result;
}

test('remote-control allowlists permit loopback and matching CIDRs', () => {
  assert.equal(isAllowedRemoteControlAddress('127.0.0.1', []), true);
  assert.equal(isAllowedRemoteControlAddress('::1', []), true);
  assert.equal(isAllowedRemoteControlAddress('::ffff:192.168.1.10', ['192.168.1.0/24']), true);
  assert.equal(isAllowedRemoteControlAddress('192.168.2.10', ['192.168.1.0/24']), false);
  assert.equal(isAllowedRemoteControlAddress('not-an-ip', ['192.168.1.0/24']), false);
  assert.equal(isAllowedRemoteControlAddress('not-an-ip', []), false);
  assert.equal(isAllowedRemoteControlAddress(null, []), false);
  assert.equal(isAllowedRemoteControlAddress('203.0.113.9', []), true);
});

test('remote dashboard guard enforces the configured CIDR allowlist', () => {
  const config = testConfig({
    control: {
      bindHost: '0.0.0.0',
      tls: { enabled: true, certFile: '/tmp/server.crt', keyFile: '/tmp/server.key' },
    },
    security: {
      allowRemoteControl: true,
      remoteControlAllowedCidrs: ['192.168.1.0/24'],
    },
  });
  const guard = remoteControlGuard(config);

  assert.equal(runGuard(guard, { ip: '192.168.1.44' }), undefined);
  assert.equal(runGuard(guard, { ip: '10.0.0.5' }) instanceof ForbiddenError, true);
  assert.equal(runGuard(guard, { ip: '127.0.0.1' }), undefined);
});

test('remote guard is a no-op when the dashboard is loopback-bound', () => {
  const config = testConfig({ security: { remoteControlAllowedCidrs: ['192.168.1.0/24'] } });
  const guard = remoteControlGuard(config);
  assert.equal(runGuard(guard, { ip: '203.0.113.9' }), undefined);
});
