'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const { createHttpProxyServer } = require('../../src/proxy/http-legacy');
const { ConnectionRegistry } = require('../../src/proxy/registry');
const {
  testConfig,
  listen,
  closeServer,
  httpThroughProxy,
  openTunnel,
  waitFor,
} = require('../helpers');

function startOrigin() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`origin:${req.url}`);
  });
  return server;
}

test('forwards plain HTTP requests and tracks registry totals', async (t) => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const registry = new ConnectionRegistry();
  const proxy = createHttpProxyServer({ config: testConfig(), registry });
  const address = await proxy.start();
  t.after(() => proxy.stop());

  const response = await httpThroughProxy({
    proxyPort: address.port,
    url: `http://127.0.0.1:${originPort}/hello?x=1`,
  });

  assert.equal(response.status, 200);
  assert.equal(response.body, 'origin:/hello?x=1');

  const snapshot = await waitFor(() => {
    const current = registry.snapshot();
    return current.totals.bytesDown > 0 ? current : null;
  });
  assert.equal(snapshot.totalSeen, 1);
  assert.equal(snapshot.count, 0);
  assert.ok(snapshot.totals.bytesDown > 0);
});

test('requires credentials when legacy auth is configured', async (t) => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const proxy = createHttpProxyServer({ config: testConfig({ http: { legacyAuth: 'user:secret' } }) });
  const address = await proxy.start();
  t.after(() => proxy.stop());

  const url = `http://127.0.0.1:${originPort}/auth`;
  const anonymous = await httpThroughProxy({ proxyPort: address.port, url });
  assert.equal(anonymous.status, 407);

  const wrong = await httpThroughProxy({
    proxyPort: address.port,
    url,
    headers: { 'proxy-authorization': `Basic ${Buffer.from('user:nope').toString('base64')}` },
  });
  assert.equal(wrong.status, 407);

  const valid = await httpThroughProxy({
    proxyPort: address.port,
    url,
    headers: { 'proxy-authorization': `Basic ${Buffer.from('user:secret').toString('base64')}` },
  });
  assert.equal(valid.status, 200);
  assert.equal(valid.body, 'origin:/auth');
});

test('opens a CONNECT tunnel to a raw TCP server', async (t) => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);
  t.after(() => closeServer(echo));

  const proxy = createHttpProxyServer({ config: testConfig() });
  const address = await proxy.start();
  t.after(() => proxy.stop());

  const { socket, status } = await openTunnel({
    proxyPort: address.port,
    authority: `127.0.0.1:${echoPort}`,
  });
  t.after(() => socket.destroy());

  assert.equal(status, 200);

  const received = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('echo timeout')), 2000);
    socket.once('data', (chunk) => {
      clearTimeout(timer);
      resolve(chunk.toString('utf8'));
    });
    socket.write('ping-through-tunnel');
  });

  assert.equal(received, 'ping-through-tunnel');
  socket.destroy();
});

test('rejects an invalid CONNECT port without crashing', async (t) => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const proxy = createHttpProxyServer({ config: testConfig() });
  const address = await proxy.start();
  t.after(() => proxy.stop());

  for (const authority of ['127.0.0.1:99999', '127.0.0.1:0', '[::1', 'host:abc']) {
    const { socket, status } = await openTunnel({ proxyPort: address.port, authority });
    socket.destroy();
    assert.equal(status, 400, `expected 400 for ${authority}`);
  }

  // The proxy must still be alive after the malformed requests.
  const response = await httpThroughProxy({
    proxyPort: address.port,
    url: `http://127.0.0.1:${originPort}/still-alive`,
  });
  assert.equal(response.status, 200);
  assert.equal(response.body, 'origin:/still-alive');
});

test('returns 400 for non-proxy (origin-form) requests', async (t) => {
  const proxy = createHttpProxyServer({ config: testConfig() });
  const address = await proxy.start();
  t.after(() => proxy.stop());

  const response = await new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: address.port, path: '/not-absolute', method: 'GET' },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      }
    );
    request.on('error', reject);
    request.end();
  });

  assert.equal(response.status, 400);
});
