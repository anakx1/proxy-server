'use strict';

/**
 * HTTP/HTTPS forward proxy engine.
 *
 * This is the Phase 0 proxy, extracted into a module and parameterized. Its
 * observable behavior is intentionally unchanged (`node server.js` still works)
 * except for two safety fixes:
 *   - invalid CONNECT ports return 400 instead of throwing and killing the process
 *   - logging is structured and credentials are never logged
 *
 * The platform injects a per-user token authenticator; destination policy and
 * rate limiting arrive in Phase 3.
 */

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const { splitHostPort } = require('./parse');

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
]);

const NOOP_LOGGER = { info() {}, warn() {}, error() {}, debug() {} };

function connectionTokens(headers) {
  const raw = headers?.connection;
  if (!raw) return new Set();
  return new Set(
    String(raw)
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean)
  );
}

function stripHopByHop(headers) {
  const extra = connectionTokens(headers);
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || extra.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

/** Constant-time comparison that does not leak the secret length. */
function safeEqual(a, b) {
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function basicCredentials(header) {
  const [scheme, encoded] = String(header || '').split(' ');
  if (!/^Basic$/i.test(scheme) || !encoded) return null;
  try {
    return Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function sendPlain(res, statusCode, message) {
  res.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`${message}\n`);
}

function endSocket(socket, statusLine) {
  if (socket.writable) socket.end(`${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  else socket.destroy();
}

/**
 * Legacy shared-secret authenticator used by the standalone `server.js`
 * entrypoint. The platform proxy uses ProxyAuthState (per-user tokens) instead.
 */
function createLegacyAuthenticator(secret) {
  const expected = secret || '';
  return {
    required: Boolean(expected),
    authorize(req) {
      if (!expected) return { ok: true, user: null };

      const provided = basicCredentials(req.headers['proxy-authorization']);
      if (provided === null || !safeEqual(provided, expected)) {
        return { ok: false, reason: 'invalid credentials' };
      }

      const separator = provided.indexOf(':');
      const username = separator === -1 ? null : provided.slice(0, separator);
      return { ok: true, user: username ? { id: null, username } : null };
    },
  };
}

function createHttpProxyServer({ config, logger = NOOP_LOGGER, registry, authenticator } = {}) {
  if (!config?.proxy?.http) throw new Error('createHttpProxyServer requires config.proxy.http');

  const httpConfig = config.proxy.http;
  const log = logger.child ? logger.child({ component: 'http-proxy' }) : logger;
  const auth = authenticator || createLegacyAuthenticator(httpConfig.legacyAuth);

  const server = http.createServer((req, res) => handleRequest(req, res));
  const sockets = new Set();

  function handleRequest(req, res) {
    const started = Date.now();
    const clientIp = req.socket?.remoteAddress || null;
    const authResult = auth.authorize(req);

    if (!authResult.ok) {
      res.writeHead(407, {
        'Proxy-Authenticate': 'Basic realm="proxy"',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Proxy authentication required\n');
      log.warn({ clientIp, method: req.method, reason: authResult.reason }, 'proxy authentication failed');
      return;
    }

    let target;
    try {
      target = new URL(req.url);
    } catch {
      sendPlain(res, 400, 'Bad request: this is a forward proxy, send absolute URLs like http://example.com/');
      log.warn({ clientIp, url: req.url }, 'malformed proxy request');
      return;
    }

    if (target.protocol !== 'http:') {
      sendPlain(res, 400, `Unsupported protocol for plain requests: ${target.protocol} (use CONNECT for TLS)`);
      return;
    }

    const headers = stripHopByHop(req.headers);
    headers.host = target.host;
    headers.via = headers.via ? `${headers.via}, 1.1 personal-proxy` : '1.1 personal-proxy';

    let upstream;
    try {
      upstream = http.request({
        protocol: 'http:',
        hostname: target.hostname,
        port: target.port || 80,
        method: req.method,
        path: target.pathname + target.search,
        headers,
        timeout: httpConfig.idleTimeoutMs,
      });
    } catch (err) {
      sendPlain(res, 502, 'Bad gateway');
      log.error({ err, clientIp }, 'failed to create upstream request');
      return;
    }

    const entryId = registry?.add({
      protocol: 'http',
      user: authResult.user?.username || null,
      clientIp,
      destHost: target.hostname,
      destPort: Number(target.port) || 80,
      clientSocket: req.socket,
    });

    let logged = false;
    const finish = (status) => {
      if (logged) return;
      logged = true;
      if (entryId) registry.remove(entryId);
      log.info(
        {
          clientIp,
          user: authResult.user?.username || null,
          method: req.method,
          url: target.href,
          status,
          durationMs: Date.now() - started,
        },
        'http request'
      );
    };

    upstream.on('response', (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode, upstreamRes.statusMessage, stripHopByHop(upstreamRes.headers));
      upstreamRes.pipe(res);
      upstreamRes.on('end', () => finish(upstreamRes.statusCode));
    });

    upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));

    upstream.on('error', (err) => {
      if (res.headersSent) {
        res.destroy(err);
        finish(res.statusCode || 502);
        return;
      }
      sendPlain(res, 502, 'Bad gateway');
      log.warn({ clientIp, url: target.href, err }, 'upstream request failed');
      finish(502);
    });

    res.on('close', () => {
      upstream.destroy();
      finish(res.statusCode);
    });

    req.pipe(upstream);
  }

  server.on('connect', (req, clientSocket, head) => {
    const started = Date.now();
    const clientIp = clientSocket.remoteAddress || null;
    const authResult = auth.authorize(req);

    if (!authResult.ok) {
      endSocket(
        clientSocket,
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy"'
      );
      log.warn({ clientIp, reason: authResult.reason }, 'CONNECT authentication failed');
      return;
    }

    const parsed = splitHostPort(req.url, 443);
    if (!parsed) {
      endSocket(clientSocket, 'HTTP/1.1 400 Bad Request');
      log.warn({ clientIp, authority: req.url }, 'invalid CONNECT authority');
      return;
    }

    const { host, port } = parsed;
    let upstream;
    try {
      upstream = net.connect({ host, port });
    } catch (err) {
      endSocket(clientSocket, 'HTTP/1.1 400 Bad Request');
      log.warn({ clientIp, host, port, err }, 'cannot open tunnel');
      return;
    }

    const entryId = registry?.add({
      protocol: 'connect',
      user: authResult.user?.username || null,
      clientIp,
      destHost: host,
      destPort: port,
      clientSocket,
    });

    let responded = false;
    let logged = false;

    const connectTimer = setTimeout(() => {
      upstream.destroy(new Error('connect timeout'));
    }, httpConfig.connectTimeoutMs);
    if (typeof connectTimer.unref === 'function') connectTimer.unref();

    const finish = (status) => {
      if (logged) return;
      logged = true;
      if (entryId) registry.remove(entryId);
      log.info(
        {
          clientIp,
          user: authResult.user?.username || null,
          destHost: host,
          destPort: port,
          status,
          durationMs: Date.now() - started,
        },
        'connect tunnel'
      );
    };

    upstream.on('connect', () => {
      clearTimeout(connectTimer);
      responded = true;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.setTimeout(httpConfig.idleTimeoutMs, () => {
      upstream.destroy(new Error('tunnel idle timeout'));
    });

    upstream.on('error', (err) => {
      clearTimeout(connectTimer);
      if (!responded) {
        endSocket(clientSocket, 'HTTP/1.1 502 Bad Gateway');
        log.warn({ clientIp, host, port, err }, 'tunnel connection failed');
      } else {
        clientSocket.destroy();
      }
      finish(502);
    });

    upstream.on('close', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });

    clientSocket.on('error', () => upstream.destroy());

    clientSocket.on('close', () => {
      clearTimeout(connectTimer);
      upstream.destroy();
      finish(200);
    });
  });

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server.address());
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(httpConfig.port, httpConfig.bindHost);
    });
  }

  async function stop() {
    if (!server.listening) return;
    const closed = new Promise((resolve) => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000).unref?.())]);
  }

  return {
    server,
    start,
    stop,
    address: () => server.address(),
    authorize: (req) => auth.authorize(req),
  };
}

module.exports = { createHttpProxyServer, createLegacyAuthenticator, stripHopByHop, safeEqual };
