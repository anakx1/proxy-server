'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { createSocks5Server } = require('../../src/proxy/socks5');
const { ProxyAuthState } = require('../../src/auth/proxy-auth');
const { generateProxyToken, hashToken } = require('../../src/auth/tokens');
const { ConnectionRegistry } = require('../../src/proxy/registry');
const { testConfig, listen, closeServer, waitFor, socks5Connect } = require('../helpers');

function startEcho(t) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.pipe(socket);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await closeServer(server);
  });
  return { server, sockets };
}

async function startProxy({
  token = generateProxyToken(),
  socks5 = {},
  policy = {},
  limits,
  registry,
} = {}) {
  const config = testConfig({
    socks5: {
      enabled: true,
      handshakeTimeoutMs: 1500,
      idleTimeoutMs: 5000,
      connectTimeoutMs: 1500,
      ...socks5,
    },
    policy: { allowLoopback: true, ...policy },
    limits,
  });
  const auth = new ProxyAuthState();
  auth.apply({
    revision: 1,
    required: true,
    users: [{ id: 1, username: 'alice', tokenHash: hashToken(token), enabled: true }],
  });
  const proxy = createSocks5Server({ config, authenticator: auth, registry });
  const address = await proxy.start();
  return { proxy, port: address.port, auth, token, config };
}

test('SOCKS5 authenticates and tunnels TCP to IPv4 and domain destinations', async (t) => {
  const echo = startEcho(t);
  const echoPort = await listen(echo.server);
  const registry = new ConnectionRegistry();

  const { proxy, port, token } = await startProxy({ registry });
  t.after(() => proxy.stop());

  const first = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: token,
  });
  t.after(() => first.socket.destroy());
  assert.equal(first.method, 2);
  assert.equal(first.authStatus, 0);
  assert.equal(first.rep, 0);

  first.socket.write('ping');
  assert.equal((await first.reader.read(4)).toString(), 'ping');
  await waitFor(() => registry.snapshot().byProtocol.socks5 === 1);

  first.socket.destroy();
  await waitFor(() => registry.snapshot().count === 0);

  const second = await socks5Connect({
    proxyPort: port,
    host: 'localhost',
    port: echoPort,
    username: 'ALICE',
    password: token,
  });
  t.after(() => second.socket.destroy());
  assert.equal(second.rep, 0);

  second.socket.write('domain');
  assert.equal((await second.reader.read(6)).toString(), 'domain');
});

test('SOCKS5 requires username/password and reacts to revocation', async (t) => {
  const echo = startEcho(t);
  const echoPort = await listen(echo.server);
  const { proxy, port, auth, token } = await startProxy();
  t.after(() => proxy.stop());

  const noAuth = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: echoPort,
    method: 0,
  });
  t.after(() => noAuth.socket.destroy());
  assert.equal(noAuth.method, 0xff);

  const wrong = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: 'not-the-token',
  });
  t.after(() => wrong.socket.destroy());
  assert.equal(wrong.authStatus, 1);

  const valid = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: token,
  });
  t.after(() => valid.socket.destroy());
  assert.equal(valid.authStatus, 0);
  assert.equal(valid.rep, 0);

  auth.apply({ revision: 2, required: true, users: [] });

  const revoked = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: token,
  });
  t.after(() => revoked.socket.destroy());
  assert.equal(revoked.authStatus, 1);
});

test('SOCKS5 preserves upstream data when the destination closes normally', async (t) => {
  const origin = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.end('bye');
  });
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const { proxy, port, token } = await startProxy();
  t.after(() => proxy.stop());

  const result = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: originPort,
    username: 'alice',
    password: token,
  });
  t.after(() => result.socket.destroy());
  assert.equal(result.rep, 0);
  assert.equal((await result.reader.read(3)).toString(), 'bye');
});

test('SOCKS5 maps connection refused to reply code 0x05', async (t) => {
  const closed = net.createServer();
  const closedPort = await listen(closed);
  await closeServer(closed);

  const { proxy, port, token } = await startProxy();
  t.after(() => proxy.stop());

  const result = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: closedPort,
    username: 'alice',
    password: token,
  });
  t.after(() => result.socket.destroy());
  assert.equal(result.rep, 5);
});

test('SOCKS5 rejects commands other than CONNECT', async (t) => {
  const echo = startEcho(t);
  const echoPort = await listen(echo.server);
  const { proxy, port, token } = await startProxy();
  t.after(() => proxy.stop());

  const result = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: token,
    command: 2,
  });
  t.after(() => result.socket.destroy());
  assert.equal(result.authStatus, 0);
  assert.equal(result.rep, 7);
});

test('SOCKS5 enforces destination policy and blocked ports', async (t) => {
  const echo = startEcho(t);
  const echoPort = await listen(echo.server);

  const denied = await startProxy({
    policy: { allowLoopback: false, allowPrivate: false },
  });
  t.after(() => denied.proxy.stop());
  const deniedResult = await socks5Connect({
    proxyPort: denied.port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: denied.token,
  });
  t.after(() => deniedResult.socket.destroy());
  assert.equal(deniedResult.rep, 2);

  const blocked = await startProxy({
    policy: { allowLoopback: true, blockedPorts: [echoPort] },
  });
  t.after(() => blocked.proxy.stop());
  const blockedResult = await socks5Connect({
    proxyPort: blocked.port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: blocked.token,
  });
  t.after(() => blockedResult.socket.destroy());
  assert.equal(blockedResult.rep, 2);
});

test('SOCKS5 shares rate limits and temporary bans with the HTTP engine', async (t) => {
  const echo = startEcho(t);
  const echoPort = await listen(echo.server);
  const { proxy, port, token } = await startProxy({
    limits: {
      maxRequestsPerMinutePerIp: 1,
      maxRequestsPerMinutePerUser: 1,
      violationThreshold: 100,
    },
  });
  t.after(() => proxy.stop());

  const first = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: token,
  });
  t.after(() => first.socket.destroy());
  assert.equal(first.rep, 0);
  first.socket.destroy();

  const second = await socks5Connect({
    proxyPort: port,
    host: '127.0.0.1',
    port: echoPort,
    username: 'alice',
    password: token,
  });
  t.after(() => second.socket.destroy());
  assert.equal(second.rep, 2);
  assert.ok(proxy.limits().rejections.rate >= 1);
});
