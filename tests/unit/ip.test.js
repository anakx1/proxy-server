'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeIp,
  normalizeHost,
  parseCidr,
  isValidCidr,
  cidrContains,
  classifyAddress,
} = require('../../src/shared/ip');

test('normalizes IPv4-mapped IPv6 addresses', () => {
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('::ffff:7f00:1'), '127.0.0.1');
  assert.equal(normalizeIp('[::1]'), '::1');
  assert.equal(normalizeIp('fe80::1%eth0'), 'fe80::1');
});

test('normalizes hostnames without changing IP literals', () => {
  assert.equal(normalizeHost('Example.COM.'), 'example.com');
  assert.equal(normalizeHost('[::1]'), '::1');
  assert.equal(normalizeHost('127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeHost('::ffff:127.0.0.1'), '127.0.0.1');
});

test('parses and validates IPv4 and IPv6 CIDRs', () => {
  assert.deepEqual(parseCidr('10.0.0.0/8'), { ip: '10.0.0.0', family: 4, prefix: 8 });
  assert.deepEqual(parseCidr('2001:db8::/32'), {
    ip: '2001:db8::',
    family: 6,
    prefix: 32,
  });
  assert.equal(isValidCidr('192.168.1.0/24'), true);
  assert.equal(isValidCidr('192.168.1.0/33'), false);
  assert.equal(isValidCidr('not-a-cidr'), false);
  assert.equal(isValidCidr('10.0.0.0/nope'), false);
});

test('matches addresses against CIDRs', () => {
  assert.equal(cidrContains('10.0.0.0/8', '10.2.3.4'), true);
  assert.equal(cidrContains('10.0.0.0/8', '11.2.3.4'), false);
  assert.equal(cidrContains('2001:db8::/32', '2001:db8::1'), true);
  assert.equal(cidrContains('2001:db8::/32', '2001:db9::1'), false);
  assert.equal(cidrContains('10.0.0.0/8', '::ffff:10.1.2.3'), true);
});

test('classifies private, loopback, link-local, metadata and public ranges', () => {
  assert.deepEqual(classifyAddress('127.0.0.1'), ['loopback']);
  assert.deepEqual(classifyAddress('10.1.2.3'), ['private']);
  assert.deepEqual(classifyAddress('172.16.1.1'), ['private']);
  assert.deepEqual(classifyAddress('192.168.1.1'), ['private']);
  assert.deepEqual(classifyAddress('100.64.0.1'), ['private']);
  assert.deepEqual(classifyAddress('169.254.1.1'), ['link_local']);
  assert.deepEqual(classifyAddress('169.254.169.254'), ['link_local', 'metadata']);
  assert.deepEqual(classifyAddress('100.100.100.200'), ['private', 'metadata']);
  assert.deepEqual(classifyAddress('93.184.216.34'), ['public']);
  assert.deepEqual(classifyAddress('::1'), ['loopback']);
  assert.deepEqual(classifyAddress('fc00::1'), ['private']);
  assert.deepEqual(classifyAddress('fe80::1'), ['link_local']);
  assert.deepEqual(classifyAddress('fd00:ec2::254'), ['private', 'metadata']);
  assert.deepEqual(classifyAddress('2001:4860:4860::8888'), ['public']);
  assert.deepEqual(classifyAddress('0.0.0.0'), ['unspecified']);
  assert.deepEqual(classifyAddress('224.0.0.1'), ['multicast']);
  assert.deepEqual(classifyAddress('not-an-ip'), ['invalid']);
});
