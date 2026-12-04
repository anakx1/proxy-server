'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const { createHttpProxyServer } = require('../../src/proxy/http-legacy');
const { ProxyAuthState } = require('../../src/auth/proxy-auth');
const { generateProxyToken, hashToken } = require('../../src/auth/tokens');
const { testConfig, listen, closeServer, httpThroughProxy, openTunnel } = require('../helpers');

function basic(username, token) {
  return `Basic ${Buffer.from(`${username}:${token}`).toString('base64')}`;
}

test('platform proxy enforces per-user tokens and reacts to revocation', async (t) => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const token = generateProxyToken();
  const auth = new ProxyAuthState();
  auth.apply({
    revision: 1,
    required: true,
    users: [{ id: 1, username: 'alice', tokenHash: hashToken(token), enabled: true }],
  });

  const proxy = createHttpProxyServer({ config: testConfig(), authenticator: auth });
  const address = await proxy.start();
  t.after(() => proxy.stop());

  const url = `http://127.0.0.1:${originPort}/`;

  assert.equal((await httpThroughProxy({ proxyPort: address.port, url })).status, 407);
  assert.equal(
    (await httpThroughProxy({ proxyPort: address.port, url, headers: { 'proxy-authorization': basic('alice', 'wrong') } })).status,
    407
  );

  const ok = await httpThroughProxy({
    proxyPort: address.port,
    url,
    headers: { 'proxy-authorization': basic('alice', token) },
  });
  assert.equal(ok.status, 200);

  // Revoke the user: the next revision removes them from the proxy snapshot.
  auth.apply({ revision: 2, required: true, users: [] });
  assert.equal(
    (await httpThroughProxy({ proxyPort: address.port, url, headers: { 'proxy-authorization': basic('alice', token) } })).status,
    407
  );
});

test('CONNECT uses the same per-user credentials', async (t) => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);
  t.after(() => closeServer(echo));

  const token = generateProxyToken();
  const auth = new ProxyAuthState();
  auth.apply({
    revision: 1,
    required: true,
    users: [{ id: 7, username: 'bob', tokenHash: hashToken(token), enabled: true }],
  });

  const proxy = createHttpProxyServer({ config: testConfig(), authenticator: auth });
  const address = await proxy.start();
  t.after(() => proxy.stop());

  const denied = await openTunnel({ proxyPort: address.port, authority: `127.0.0.1:${echoPort}` });
  assert.equal(denied.status, 407);
  denied.socket.destroy();

  const net_ = require('node:net');
  const socket = net_.connect(address.port, '127.0.0.1');
  t.after(() => socket.destroy());

  const head = await new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      if (buffer.includes('\r\n\r\n')) {
        socket.removeListener('data', onData);
        resolve(buffer.split('\r\n')[0]);
      }
    };
    socket.on('data', onData);
    socket.on('error', reject);
    socket.write(
      `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1\r\nProxy-Authorization: ${basic('bob', token)}\r\n\r\n`
    );
  });

  assert.match(head, /200/);
  socket.destroy();
});
