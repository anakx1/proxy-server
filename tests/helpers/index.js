'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');

const { validateConfig } = require('../../src/shared/config-schema');

function tmpDir(prefix = 'ppp-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, host);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

async function waitFor(check, { timeout = 4000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw lastError || new Error('waitFor timed out');
}

function testConfig({
  http: httpOverrides,
  socks5,
  control,
  security,
  logging,
  policy,
  limits,
} = {}) {
  const input = {
    instanceName: 'test-instance',
    proxy: {
      http: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: 0,
        legacyAuth: '',
        idleTimeoutMs: 5000,
        connectTimeoutMs: 2000,
        ...httpOverrides,
      },
      socks5: { enabled: false, bindHost: '127.0.0.1', port: 0, ...socks5 },
    },
    control: { bindHost: '127.0.0.1', port: 0, ...control },
    database: { path: ':memory:' },
    logging: { level: 'silent', file: '', ...logging },
    security: { allowLan: false, allowOpenProxy: false, ...security },
    // Tests use loopback origins and ephemeral ports; production defaults are
    // deliberately stricter. Policy-specific tests override these values.
    policy: {
      allowPrivate: true,
      allowLoopback: true,
      allowLinkLocal: true,
      ...policy,
    },
  };
  if (limits !== undefined) input.limits = limits;
  return validateConfig(input);
}

/** Send a request to the proxy using absolute-form request-target. */
function httpThroughProxy({ proxyPort, url, method = 'GET', headers = {}, body } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method,
        path: url,
        headers: { host: target.host, ...headers },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

/** Open a CONNECT tunnel and resolve once the proxy responds. */
function openTunnel({ proxyPort, authority, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('tunnel response timeout'));
    }, timeoutMs);

    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      const head = buffer.slice(0, end);
      const rest = buffer.slice(end + 4);
      const status = Number(head.split(' ')[1]);
      resolve({ socket, status, rest, head });
    };

    socket.on('data', onData);
    socket.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });
}

module.exports = {
  tmpDir,
  rmrf,
  listen,
  closeServer,
  waitFor,
  testConfig,
  httpThroughProxy,
  openTunnel,
};
