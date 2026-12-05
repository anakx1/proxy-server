'use strict';

/**
 * HTTP/HTTPS forward proxy engine.
 *
 * `node server.js` still works through the legacy authenticator. The platform
 * injects a per-user token authenticator plus a destination policy and
 * connection/request limiter. Policy resolution is pinned to the validated
 * addresses so DNS rebinding cannot swap in a private destination after the
 * check.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const { splitHostPort } = require('./parse');
const { DestinationPolicy } = require('./policy');
const { ProxyLimits } = require('./limits');
const { createPinnedLookup, connectToAddresses } = require('./net-utils');
const { normalizeHost } = require('../shared/ip');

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

function sendPlain(res, statusCode, message, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    ...headers,
  });
  res.end(`${message}\n`);
}

function endSocket(socket, statusLine, message = '', headers = {}) {
  if (!socket.writable) {
    socket.destroy();
    return;
  }

  const body = message ? `${message}\n` : '';
  const lines = [
    statusLine,
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
  ];
  socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`);
}

function retryHeaders(retryAfterMs) {
  if (!retryAfterMs || retryAfterMs <= 0) return {};
  return { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) };
}

function limitResponse(lease) {
  if (lease.reason === 'rate') {
    return {
      status: 429,
      message: 'Too many requests; slow down and retry',
      headers: retryHeaders(lease.retryAfterMs),
    };
  }
  if (lease.reason === 'capacity') {
    return { status: 503, message: 'Proxy is at capacity; retry shortly', headers: {} };
  }
  return {
    status: 403,
    message: 'Temporarily banned for repeated policy or rate-limit violations',
    headers: retryHeaders(lease.retryAfterMs),
  };
}

function policyResponse(decision) {
  if (decision.status === 502) {
    return {
      status: 502,
      message: 'Bad gateway: destination could not be resolved',
      headers: {},
    };
  }
  return {
    status: decision.status || 403,
    message: `Destination blocked by policy (${decision.reason})`,
    headers: retryHeaders(decision.retryAfterMs),
  };
}

function statusReason(status) {
  switch (status) {
    case 400:
      return 'Bad Request';
    case 403:
      return 'Forbidden';
    case 429:
      return 'Too Many Requests';
    case 502:
      return 'Bad Gateway';
    case 503:
      return 'Service Unavailable';
    default:
      return 'Error';
  }
}

function safeUrl(target) {
  // Do not log URL userinfo; proxy credentials must never reach logs.
  return `${target.protocol}//${target.host}${target.pathname}${target.search}`;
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

function createHttpProxyServer({
  config,
  logger = NOOP_LOGGER,
  registry,
  authenticator,
  policy,
  limits,
} = {}) {
  if (!config?.proxy?.http) throw new Error('createHttpProxyServer requires config.proxy.http');

  const httpConfig = config.proxy.http;
  const log = logger.child ? logger.child({ component: 'http-proxy' }) : logger;
  const auth = authenticator || createLegacyAuthenticator(httpConfig.legacyAuth);
  const policyEngine =
    policy || new DestinationPolicy({ policy: config.policy || {}, logger: log });
  const limiter = limits || new ProxyLimits({ config: config.limits || {}, logger: log });
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log.error({ err }, 'unhandled HTTP proxy error');
      if (!res.headersSent) sendPlain(res, 500, 'Internal proxy error');
      else res.destroy(err);
    });
  });

  async function handleRequest(req, res) {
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

    const username = authResult.user?.username || null;
    const lease = limiter.begin({ ip: clientIp, user: username });
    if (!lease.ok) {
      limiter.noteRejection(lease.reason, { ip: clientIp, user: username });
      const response = limitResponse(lease);
      sendPlain(res, response.status, response.message, response.headers);
      log.warn(
        { clientIp, user: username, reason: lease.reason },
        'proxy request rejected by limiter'
      );
      return;
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lease.release();
    };

    let target;
    try {
      target = new URL(req.url);
    } catch {
      release();
      sendPlain(
        res,
        400,
        'Bad request: this is a forward proxy, send absolute URLs like http://example.com/'
      );
      log.warn({ clientIp, method: req.method }, 'malformed proxy request');
      return;
    }

    if (target.protocol !== 'http:') {
      release();
      sendPlain(
        res,
        400,
        `Unsupported protocol for plain requests: ${target.protocol} (use CONNECT for TLS)`
      );
      return;
    }

    const host = normalizeHost(target.hostname);
    const port = target.port === '' ? 80 : Number(target.port);
    const url = safeUrl(target);

    let upstream = null;
    let entryId = null;
    let logged = false;

    const finish = (status) => {
      if (logged) return;
      logged = true;
      if (entryId) registry?.remove(entryId);
      release();
      log.info(
        {
          clientIp,
          user: username,
          method: req.method,
          url,
          status,
          durationMs: Date.now() - started,
        },
        'http request'
      );
    };

    res.on('close', () => {
      if (upstream) upstream.destroy();
      finish(res.statusCode || 499);
    });

    let decision;
    try {
      decision = await policyEngine.check(host, port);
    } catch (err) {
      finish(500);
      throw err;
    }
    if (!decision.ok) {
      limiter.noteRejection(decision.status === 502 ? 'dns' : 'policy', {
        ip: clientIp,
        user: username,
      });
      const response = policyResponse(decision);
      sendPlain(res, response.status, response.message, response.headers);
      log.warn(
        {
          clientIp,
          user: username,
          url,
          reason: decision.reason,
          status: decision.status,
        },
        'destination rejected by policy'
      );
      finish(decision.status);
      return;
    }

    if (res.destroyed) {
      finish(499);
      return;
    }

    const headers = stripHopByHop(req.headers);
    headers.host = target.host;
    headers.via = headers.via ? `${headers.via}, 1.1 personal-proxy` : '1.1 personal-proxy';

    try {
      upstream = http.request({
        protocol: 'http:',
        hostname: host,
        port,
        method: req.method,
        path: target.pathname + target.search,
        headers,
        timeout: httpConfig.idleTimeoutMs,
        lookup: createPinnedLookup(decision.addresses),
      });
    } catch (err) {
      sendPlain(res, 502, 'Bad gateway');
      log.error({ err, clientIp, user: username, url }, 'failed to create upstream request');
      finish(502);
      return;
    }

    entryId = registry?.add({
      protocol: 'http',
      user: username,
      clientIp,
      destHost: host,
      destPort: port,
      clientSocket: req.socket,
    });

    upstream.on('response', (upstreamRes) => {
      if (res.destroyed) {
        upstreamRes.destroy();
        finish(499);
        return;
      }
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
      log.warn({ clientIp, user: username, url, err }, 'upstream request failed');
      finish(502);
    });

    req.pipe(upstream);
  }

  server.on('connect', (req, clientSocket, head) => {
    handleConnect(req, clientSocket, head).catch((err) => {
      log.error({ err }, 'unhandled CONNECT proxy error');
      endSocket(clientSocket, 'HTTP/1.1 500 Internal Server Error', 'Internal proxy error');
    });
  });

  async function handleConnect(req, clientSocket, head) {
    const started = Date.now();
    const clientIp = clientSocket.remoteAddress || null;
    const authResult = auth.authorize(req);

    if (!authResult.ok) {
      endSocket(
        clientSocket,
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy"',
        'Proxy authentication required'
      );
      log.warn({ clientIp, reason: authResult.reason }, 'CONNECT authentication failed');
      return;
    }

    const username = authResult.user?.username || null;
    const lease = limiter.begin({ ip: clientIp, user: username });
    if (!lease.ok) {
      limiter.noteRejection(lease.reason, { ip: clientIp, user: username });
      const response = limitResponse(lease);
      endSocket(
        clientSocket,
        `HTTP/1.1 ${response.status} ${statusReason(response.status)}`,
        response.message,
        response.headers
      );
      log.warn({ clientIp, user: username, reason: lease.reason }, 'CONNECT rejected by limiter');
      return;
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lease.release();
    };

    const parsed = splitHostPort(req.url, 443);
    if (!parsed) {
      release();
      endSocket(clientSocket, 'HTTP/1.1 400 Bad Request', 'Invalid CONNECT authority');
      log.warn({ clientIp }, 'invalid CONNECT authority');
      return;
    }

    const host = normalizeHost(parsed.host);
    const { port } = parsed;
    let upstream = null;
    let entryId = null;
    let logged = false;
    let responded = false;
    let clientClosed = false;

    const finish = (status) => {
      if (logged) return;
      logged = true;
      if (entryId) registry?.remove(entryId);
      release();
      log.info(
        {
          clientIp,
          user: username,
          destHost: host,
          destPort: port,
          status,
          durationMs: Date.now() - started,
        },
        'connect tunnel'
      );
    };

    clientSocket.once('close', () => {
      clientClosed = true;
      if (upstream) upstream.destroy();
      finish(responded ? 200 : 499);
    });
    clientSocket.once('error', () => {
      if (upstream) upstream.destroy();
      else finish(499);
    });

    let decision;
    try {
      decision = await policyEngine.check(host, port);
    } catch (err) {
      release();
      throw err;
    }
    if (!decision.ok) {
      limiter.noteRejection(decision.status === 502 ? 'dns' : 'policy', {
        ip: clientIp,
        user: username,
      });
      const response = policyResponse(decision);
      endSocket(
        clientSocket,
        `HTTP/1.1 ${response.status} ${statusReason(response.status)}`,
        response.message,
        response.headers
      );
      log.warn(
        { clientIp, user: username, host, port, reason: decision.reason, status: decision.status },
        'CONNECT destination rejected by policy'
      );
      finish(decision.status);
      return;
    }

    if (clientClosed || clientSocket.destroyed) {
      finish(499);
      return;
    }

    try {
      upstream = await connectToAddresses({
        addresses: decision.addresses,
        port,
        timeoutMs: httpConfig.connectTimeoutMs,
      });
    } catch (err) {
      endSocket(clientSocket, 'HTTP/1.1 502 Bad Gateway', 'Tunnel connection failed');
      log.warn({ clientIp, user: username, host, port, err }, 'tunnel connection failed');
      finish(502);
      return;
    }

    if (clientClosed || clientSocket.destroyed) {
      upstream.destroy();
      finish(499);
      return;
    }

    entryId = registry?.add({
      protocol: 'connect',
      user: username,
      clientIp,
      destHost: host,
      destPort: port,
      clientSocket,
    });

    responded = true;
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);

    upstream.setTimeout(httpConfig.idleTimeoutMs, () => {
      upstream.destroy(new Error('tunnel idle timeout'));
    });

    upstream.on('error', (err) => {
      if (!responded) {
        endSocket(clientSocket, 'HTTP/1.1 502 Bad Gateway', 'Tunnel connection failed');
        log.warn({ clientIp, user: username, host, port, err }, 'tunnel connection failed');
      } else {
        clientSocket.destroy();
      }
      finish(502);
    });

    upstream.on('close', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  }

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
    limits: () => limiter.snapshot(),
  };
}

module.exports = { createHttpProxyServer, createLegacyAuthenticator, stripHopByHop, safeEqual };
