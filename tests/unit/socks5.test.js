'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { encodeReply, ipv6ToBuffer } = require('../../src/proxy/socks5');

test('encodes SOCKS5 IPv4 replies', () => {
  assert.deepEqual(
    [...encodeReply(0, '127.0.0.1', 8080)],
    [5, 0, 0, 1, 127, 0, 0, 1, 0x1f, 0x90]
  );
  assert.deepEqual(
    [...encodeReply(2, '0.0.0.0', 0)],
    [5, 2, 0, 1, 0, 0, 0, 0, 0, 0]
  );
});

test('encodes SOCKS5 IPv6 replies and IPv4-mapped addresses', () => {
  const reply = encodeReply(0, '::1', 1080);
  assert.equal(reply.length, 22);
  assert.equal(reply[3], 4);
  assert.deepEqual([...reply.subarray(4, 20)], [...Buffer.from('00000000000000000000000000000001', 'hex')]);
  assert.equal(reply.readUInt16BE(20), 1080);

  assert.deepEqual(
    [...ipv6ToBuffer('::ffff:127.0.0.1')],
    [...Buffer.from('00000000000000000000ffff7f000001', 'hex')]
  );
  assert.throws(() => ipv6ToBuffer('not-an-address'));
});
