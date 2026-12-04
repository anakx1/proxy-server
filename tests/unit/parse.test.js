'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { splitHostPort } = require('../../src/proxy/parse');

test('parses host:port authorities', () => {
  assert.deepEqual(splitHostPort('example.com:443'), { host: 'example.com', port: 443 });
  assert.deepEqual(splitHostPort('example.com:8080'), { host: 'example.com', port: 8080 });
  assert.deepEqual(splitHostPort('example.com'), { host: 'example.com', port: 443 });
  assert.deepEqual(splitHostPort('example.com', 80), { host: 'example.com', port: 80 });
});

test('parses bracketed IPv6 authorities', () => {
  assert.deepEqual(splitHostPort('[::1]:443'), { host: '::1', port: 443 });
  assert.deepEqual(splitHostPort('[2001:db8::1]:8443'), { host: '2001:db8::1', port: 8443 });
  assert.deepEqual(splitHostPort('[::1]'), { host: '::1', port: 443 });
});

test('rejects malformed authorities', () => {
  const invalid = [
    '',
    ':443',
    'example.com:',
    'example.com:0',
    'example.com:65536',
    'example.com:99999',
    'example.com:-1',
    'example.com:abc',
    'example.com: 443',
    '[::1',
    '[]:443',
    'a:b:c',
    'example.com:443:',
  ];
  for (const value of invalid) {
    assert.equal(splitHostPort(value), null, `should reject: ${value}`);
  }
});

test('rejects the historical crash vector', () => {
  assert.equal(splitHostPort('127.0.0.1:99999'), null);
  assert.equal(splitHostPort('127.0.0.1:65536'), null);
});

test('accepts boundary ports', () => {
  assert.deepEqual(splitHostPort('host:1'), { host: 'host', port: 1 });
  assert.deepEqual(splitHostPort('host:65535'), { host: 'host', port: 65535 });
});
