'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { DestinationPolicy, matchHostPattern } = require('../../src/proxy/policy');

function policy(overrides = {}, lookup = async () => [{ address: '93.184.216.34', family: 4 }]) {
  return new DestinationPolicy({
    policy: {
      allowPrivate: false,
      allowLoopback: false,
      allowLinkLocal: false,
      allowedHosts: [],
      blockedHosts: [],
      allowedCidrs: [],
      blockedCidrs: [],
      allowedPorts: [],
      blockedPorts: [22],
      dnsTimeoutMs: 1000,
      ...overrides,
    },
    lookup,
  });
}

test('host patterns match exact, wildcard and domain-suffix forms', () => {
  assert.equal(matchHostPattern('example.com', 'example.com'), true);
  assert.equal(matchHostPattern('example.com', 'www.example.com'), false);
  assert.equal(matchHostPattern('*.example.com', 'www.example.com'), true);
  assert.equal(matchHostPattern('*.example.com', 'a.b.example.com'), true);
  assert.equal(matchHostPattern('*.example.com', 'example.com'), false);
  assert.equal(matchHostPattern('.example.com', 'example.com'), true);
  assert.equal(matchHostPattern('.example.com', 'www.example.com'), true);
  assert.equal(matchHostPattern('*', 'anything.example'), true);
});

test('blocks configured ports and requires allow-listed ports when present', async () => {
  const blocked = policy();
  assert.deepEqual(await blocked.check('example.com', 22), {
    ok: false,
    reason: 'blocked_port',
    status: 403,
  });

  const allowed = policy({ allowedPorts: [80, 443] });
  assert.equal((await allowed.check('example.com', 8080)).reason, 'port_not_allowed');
  assert.equal((await allowed.check('example.com', 443)).ok, true);
});

test('blocks and allow-lists hostnames before resolving', async () => {
  const blocked = policy({ blockedHosts: ['*.blocked.example'] });
  assert.equal((await blocked.check('a.blocked.example', 80)).reason, 'blocked_host');

  const allowed = policy({ allowedHosts: ['*.example.com'] });
  assert.equal((await allowed.check('other.example', 80)).reason, 'host_not_allowed');
  assert.equal((await allowed.check('a.example.com', 80)).ok, true);

  const mapped = policy({ blockedHosts: ['127.0.0.1'], allowLoopback: true });
  assert.equal((await mapped.check('::ffff:127.0.0.1', 80)).reason, 'blocked_host');
});

test('denies private, loopback, link-local, metadata and reserved addresses by default', async () => {
  const cases = [
    ['10.0.0.1', 'private_address'],
    ['172.16.0.1', 'private_address'],
    ['192.168.1.1', 'private_address'],
    ['127.0.0.1', 'loopback_address'],
    ['::1', 'loopback_address'],
    ['169.254.1.1', 'link_local_address'],
    ['169.254.169.254', 'metadata_address'],
    ['100.100.100.200', 'metadata_address'],
    ['fd00:ec2::254', 'metadata_address'],
    ['224.0.0.1', 'multicast_address'],
    ['0.0.0.0', 'unspecified_address'],
    ['198.51.100.10', 'reserved_address'],
  ];

  for (const [address, reason] of cases) {
    const engine = policy({}, async () => [{ address, family: address.includes(':') ? 6 : 4 }]);
    const result = await engine.check('example.com', 80);
    assert.equal(result.ok, false, address);
    assert.equal(result.reason, reason, address);
  }
});

test('allows private/loopback/link-local only when explicitly enabled', async () => {
  const privateAllowed = policy(
    { allowPrivate: true },
    async () => [{ address: '10.0.0.1', family: 4 }]
  );
  assert.equal((await privateAllowed.check('example.com', 80)).ok, true);

  const loopbackAllowed = policy(
    { allowLoopback: true },
    async () => [{ address: '127.0.0.1', family: 4 }]
  );
  assert.equal((await loopbackAllowed.check('example.com', 80)).ok, true);

  const linkLocalAllowed = policy(
    { allowLinkLocal: true },
    async () => [{ address: '169.254.1.1', family: 4 }]
  );
  assert.equal((await linkLocalAllowed.check('example.com', 80)).ok, true);
});

test('metadata endpoints stay blocked even when private/link-local access is enabled', async () => {
  const engine = policy(
    { allowPrivate: true, allowLoopback: true, allowLinkLocal: true },
    async () => [{ address: '169.254.169.254', family: 4 }]
  );
  assert.equal((await engine.check('metadata.example', 80)).reason, 'metadata_address');
});

test('rejects a hostname if any resolved address is disallowed (DNS rebinding)', async () => {
  const engine = policy(
    {},
    async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]
  );
  const result = await engine.check('rebind.example', 80);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'loopback_address');
});

test('applies blocked and allowed CIDR lists after resolution', async () => {
  const blocked = policy(
    { blockedCidrs: ['203.0.113.0/24'] },
    async () => [{ address: '203.0.113.7', family: 4 }]
  );
  assert.equal((await blocked.check('example.com', 80)).reason, 'blocked_cidr');

  const allowed = policy(
    { allowedCidrs: ['93.184.216.0/24'] },
    async (host) => [
      { address: host === 'other.example' ? '93.184.217.1' : '93.184.216.34', family: 4 },
    ]
  );
  assert.equal((await allowed.check('example.com', 80)).ok, true);
  assert.equal((await allowed.check('other.example', 80)).reason, 'cidr_not_allowed');
});

test('accepts literal IPs without DNS and rejects malformed hosts', async () => {
  let called = false;
  const engine = policy({ allowLoopback: true }, async () => {
    called = true;
    return [];
  });

  const result = await engine.check('[::1]', 80);
  assert.equal(result.ok, true);
  assert.equal(result.addresses[0].address, '::1');
  assert.equal(called, false);

  assert.equal((await engine.check('bad/host', 80)).reason, 'invalid_host');
  assert.equal((await engine.check('example.com', 0)).reason, 'invalid_port');
});

test('returns 502 for DNS failures and empty results', async () => {
  const failed = policy({}, async () => {
    throw new Error('lookup failed');
  });
  const failure = await failed.check('example.com', 80);
  assert.equal(failure.status, 502);
  assert.equal(failure.reason, 'dns_error');

  const empty = policy({}, async () => []);
  const emptyResult = await empty.check('example.com', 80);
  assert.equal(emptyResult.status, 502);
  assert.equal(emptyResult.reason, 'dns_empty');
});
