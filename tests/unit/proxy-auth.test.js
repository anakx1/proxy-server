'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ProxyAuthState } = require('../../src/auth/proxy-auth');
const { hashToken, generateProxyToken } = require('../../src/auth/tokens');

function basic(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

function request(header) {
  return { headers: header ? { 'proxy-authorization': header } : {} };
}

test('authorizes a known user with the correct token', () => {
  const token = generateProxyToken();
  const state = new ProxyAuthState();
  assert.equal(
    state.apply({
      revision: 1,
      required: true,
      users: [{ id: 1, username: 'alice', tokenHash: hashToken(token), enabled: true }],
    }),
    true
  );

  const result = state.authorize(request(basic('alice', token)));
  assert.equal(result.ok, true);
  assert.equal(result.user.username, 'alice');
});

test('usernames are case-insensitive but tokens are not', () => {
  const token = generateProxyToken();
  const state = new ProxyAuthState();
  state.apply({
    revision: 1,
    required: true,
    users: [{ id: 1, username: 'alice', tokenHash: hashToken(token), enabled: true }],
  });

  assert.equal(state.authorize(request(basic('ALICE', token))).ok, true);
  assert.equal(state.authorize(request(basic('alice', token.toUpperCase()))).ok, false);
});

test('rejects missing, malformed, unknown and wrong credentials', () => {
  const token = generateProxyToken();
  const state = new ProxyAuthState();
  state.apply({
    revision: 1,
    required: true,
    users: [{ id: 1, username: 'alice', tokenHash: hashToken(token), enabled: true }],
  });

  assert.equal(state.authorize(request()).ok, false);
  assert.equal(state.authorize(request('Basic')).ok, false);
  assert.equal(state.authorize(request('Bearer abc')).ok, false);
  assert.equal(state.authorize(request(basic('bob', token))).ok, false);
  assert.equal(state.authorize(request(basic('alice', 'wrong'))).ok, false);
});

test('exposes credential verification for SOCKS5 without changing HTTP auth', () => {
  const token = generateProxyToken();
  const state = new ProxyAuthState();
  state.apply({
    revision: 1,
    required: true,
    users: [{ id: 1, username: 'alice', tokenHash: hashToken(token), enabled: true }],
  });

  assert.equal(state.verify('ALICE', token).ok, true);
  assert.equal(state.verify('alice', 'wrong').ok, false);
  assert.equal(state.verify('bob', token).ok, false);
});

test('ignores stale revisions and malformed snapshots', () => {
  const token = generateProxyToken();
  const state = new ProxyAuthState();
  state.apply({
    revision: 5,
    required: true,
    users: [{ id: 1, username: 'alice', tokenHash: hashToken(token), enabled: true }],
  });

  assert.equal(state.apply({ revision: 4, required: true, users: [] }), false);
  assert.equal(state.userCount, 1);

  assert.equal(state.apply({ revision: 6, required: true, users: [{ username: 'x', tokenHash: 'bad' }] }), true);
  assert.equal(state.userCount, 0);
  assert.equal(state.authorize(request(basic('alice', token))).ok, false);
});

test('denies everything when required but no users are loaded', () => {
  const state = new ProxyAuthState();
  assert.equal(state.authorize(request(basic('alice', 'anything'))).ok, false);
});
