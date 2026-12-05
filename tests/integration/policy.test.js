'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createHttpProxyServer } = require('../../src/proxy/http-legacy');
const { testConfig, listen, closeServer, httpThroughProxy, openTunnel } = require('../helpers');

function startOrigin() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('origin ok');
  });
  return server;
}

async function startProxy(config) {
  const proxy = createHttpProxyServer({ config });
  const address = await proxy.start();
  return { proxy, port: address.port };
}

test('default policy rejects loopback and private destinations', async (t) => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const { proxy, port } = await startProxy(
    testConfig({ policy: { allowLoopback: false, allowPrivate: false } })
  );
  t.after(() => proxy.stop());

  const response = await httpThroughProxy({
    proxyPort: port,
    url: `http://127.0.0.1:${originPort}/`,
  });
  assert.equal(response.status, 403);
  assert.match(response.body, /loopback_address/);
});

test('loopback can be enabled explicitly', async (t) => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const { proxy, port } = await startProxy(
    testConfig({ policy: { allowLoopback: true, allowPrivate: false } })
  );
  t.after(() => proxy.stop());

  const response = await httpThroughProxy({
    proxyPort: port,
    url: `http://127.0.0.1:${originPort}/`,
  });
  assert.equal(response.status, 200);
  assert.equal(response.body, 'origin ok');
});

test('blocked destination ports and hosts are rejected before connecting', async (t) => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const { proxy, port } = await startProxy(
    testConfig({
      policy: {
        allowLoopback: true,
        blockedPorts: [originPort],
      },
    })
  );
  t.after(() => proxy.stop());

  const byPort = await httpThroughProxy({
    proxyPort: port,
    url: `http://127.0.0.1:${originPort}/`,
  });
  assert.equal(byPort.status, 403);
  assert.match(byPort.body, /blocked_port/);

  const { proxy: hostProxy, port: hostProxyPort } = await startProxy(
    testConfig({ policy: { allowLoopback: true, blockedHosts: ['127.0.0.1'] } })
  );
  t.after(() => hostProxy.stop());

  const byHost = await httpThroughProxy({
    proxyPort: hostProxyPort,
    url: `http://127.0.0.1:${originPort}/`,
  });
  assert.equal(byHost.status, 403);
  assert.match(byHost.body, /blocked_host/);
});

test('rate limits return 429 and count toward temporary bans', async (t) => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const { proxy, port } = await startProxy(
    testConfig({
      policy: { allowLoopback: true },
      limits: {
        maxRequestsPerMinutePerIp: 1,
        maxRequestsPerMinutePerUser: 1,
        violationThreshold: 100,
      },
    })
  );
  t.after(() => proxy.stop());

  const first = await httpThroughProxy({
    proxyPort: port,
    url: `http://127.0.0.1:${originPort}/`,
  });
  assert.equal(first.status, 200);

  const second = await httpThroughProxy({
    proxyPort: port,
    url: `http://127.0.0.1:${originPort}/`,
  });
  assert.equal(second.status, 429);
  assert.ok(second.headers['retry-after']);
});

test('a policy violation can trigger an immediate temporary ban', async (t) => {
  const { proxy, port } = await startProxy(
    testConfig({
      policy: { allowLoopback: true, blockedHosts: ['127.0.0.1'] },
      limits: { violationThreshold: 1, banDurationMs: 60_000 },
    })
  );
  t.after(() => proxy.stop());

  const first = await httpThroughProxy({
    proxyPort: port,
    url: 'http://127.0.0.1:9/',
  });
  assert.equal(first.status, 403);
  assert.match(first.body, /blocked_host/);

  const second = await httpThroughProxy({
    proxyPort: port,
    url: 'http://127.0.0.1:9/',
  });
  assert.equal(second.status, 403);
  assert.match(second.body, /Temporarily banned/);
});

test('CONNECT enforces the destination policy', async (t) => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  t.after(() => closeServer(origin));

  const { proxy, port } = await startProxy(
    testConfig({ policy: { allowLoopback: false, allowPrivate: false } })
  );
  t.after(() => proxy.stop());

  const tunnel = await openTunnel({
    proxyPort: port,
    authority: `127.0.0.1:${originPort}`,
  });
  t.after(() => tunnel.socket.destroy());
  assert.equal(tunnel.status, 403);
});
