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

/** Minimal buffered reader used by the SOCKS5 test client. */
function socketReader(socket) {
  let buffer = Buffer.alloc(0);
  const waiters = [];
  let failure = null;
  let ended = false;

  const settle = (err) => {
    if (!failure) failure = err;
    ended = true;
    while (waiters.length) waiters.shift().reject(failure);
  };
  const pump = () => {
    while (waiters.length) {
      const waiter = waiters[0];
      if (buffer.length < waiter.n) break;
      waiters.shift();
      const out = buffer.subarray(0, waiter.n);
      buffer = buffer.subarray(waiter.n);
      waiter.resolve(out);
    }
  };

  const onData = (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    pump();
  };
  const onClose = () => settle(new Error('socket closed'));
  const onError = (err) => settle(err);

  socket.on('data', onData);
  socket.once('close', onClose);
  socket.once('error', onError);

  return {
    read(n) {
      if (failure) return Promise.reject(failure);
      if (buffer.length >= n) {
        const out = buffer.subarray(0, n);
        buffer = buffer.subarray(n);
        return Promise.resolve(out);
      }
      if (ended) return Promise.reject(new Error('socket closed'));
      return new Promise((resolve, reject) => waiters.push({ n, resolve, reject }));
    },
    detach() {
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      socket.removeListener('error', onError);
      const rest = buffer;
      buffer = Buffer.alloc(0);
      return rest;
    },
  };
}

function encodeSocks5Address(host) {
  const family = net.isIP(host);
  if (family === 4) {
    return Buffer.from([1, ...String(host).split('.').map((part) => Number(part))]);
  }
  if (family === 6) {
    const { ipv6ToBuffer } = require('../../src/proxy/socks5');
    return Buffer.concat([Buffer.from([4]), ipv6ToBuffer(host)]);
  }
  const bytes = Buffer.from(String(host), 'utf8');
  if (!bytes.length || bytes.length > 255) throw new Error('invalid SOCKS5 test host');
  return Buffer.concat([Buffer.from([3, bytes.length]), bytes]);
}

/**
 * Perform a complete SOCKS5 username/password handshake and CONNECT request.
 * Returns the live socket, negotiated method, auth status and reply code.
 */
async function socks5Connect({
  proxyPort,
  host = '127.0.0.1',
  port,
  username = '',
  password = '',
  method = 2,
  command = 1,
  timeoutMs = 3000,
} = {}) {
  const socket = net.connect(proxyPort, '127.0.0.1');
  socket.setNoDelay(true);
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SOCKS5 test timeout')));
  const reader = socketReader(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  socket.write(Buffer.from([5, 1, method]));
  const greeting = await reader.read(2);
  const negotiated = greeting[1];
  if (negotiated !== 2) return { socket, reader, greeting, method: negotiated, authStatus: null, rep: null };

  const user = Buffer.from(String(username), 'utf8');
  const pass = Buffer.from(String(password), 'utf8');
  socket.write(
    Buffer.concat([
      Buffer.from([1, user.length]),
      user,
      Buffer.from([pass.length]),
      pass,
    ])
  );
  const auth = await reader.read(2);
  if (auth[1] !== 0) {
    return { socket, reader, greeting, method: negotiated, authStatus: auth[1], rep: null };
  }

  const portBytes = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
  socket.write(
    Buffer.concat([Buffer.from([5, command, 0]), encodeSocks5Address(host), portBytes])
  );

  const head = await reader.read(4);
  let boundAddress;
  if (head[3] === 1) {
    boundAddress = [...(await reader.read(4))].join('.');
  } else if (head[3] === 4) {
    const bytes = await reader.read(16);
    const groups = [];
    for (let index = 0; index < 8; index += 1) groups.push(bytes.readUInt16BE(index * 2).toString(16));
    boundAddress = groups.join(':');
  } else if (head[3] === 3) {
    const length = (await reader.read(1))[0];
    boundAddress = (await reader.read(length)).toString('utf8');
  } else {
    throw new Error(`unexpected SOCKS5 reply address type ${head[3]}`);
  }
  const boundPort = (await reader.read(2)).readUInt16BE(0);

  return {
    socket,
    reader,
    greeting,
    method: negotiated,
    authStatus: auth[1],
    rep: head[1],
    boundAddress,
    boundPort,
  };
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
  socks5Connect,
};
