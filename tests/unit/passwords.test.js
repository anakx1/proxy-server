'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  hashPassword,
  verifyPassword,
  needsRehash,
  parseStored,
  assertPassword,
  DEFAULT_PARAMS,
} = require('../../src/auth/passwords');

test('hashes and verifies passwords with scrypt', async () => {
  const hash = await hashPassword('correct horse battery');
  assert.match(hash, /^scrypt\$32768\$8\$1\$[^$]+\$[^$]+$/);

  assert.equal(await verifyPassword('correct horse battery', hash), true);
  assert.equal(await verifyPassword('wrong password', hash), false);
});

test('hashes are salted (same password, different hash)', async () => {
  const a = await hashPassword('same-password-123');
  const b = await hashPassword('same-password-123');
  assert.notEqual(a, b);
  assert.equal(await verifyPassword('same-password-123', a), true);
  assert.equal(await verifyPassword('same-password-123', b), true);
});

test('rejects malformed stored hashes', async () => {
  assert.equal(await verifyPassword('x', 'not-a-hash'), false);
  assert.equal(await verifyPassword('x', 'scrypt$1$2$3$bad'), false);
  assert.equal(parseStored('bcrypt$whatever'), null);
});

test('detects parameters that need rehashing', async () => {
  const hash = await hashPassword('password-1234');
  assert.equal(needsRehash(hash), false);
  assert.equal(needsRehash(hash, { ...DEFAULT_PARAMS, N: 16384 }), true);
  assert.equal(needsRehash('garbage'), true);
});

test('enforces the password policy', () => {
  assert.equal(assertPassword('1234567890'), '1234567890');
  assert.throws(() => assertPassword('short'), /at least 10/);
  assert.throws(() => assertPassword(123), /must be a string/);
  assert.throws(() => assertPassword('x'.repeat(201)), /at most 200/);
});
