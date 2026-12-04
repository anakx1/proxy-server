'use strict';

/**
 * A small HTTP/HTTPS forward proxy.
 *
 *  - Plain HTTP requests are forwarded as absolute-URL requests (GET http://host/path).
 *  - HTTPS and any other TCP traffic arrives as a CONNECT tunnel and is piped raw.
 *
 * Config (environment variables):
 *   PORT         port to listen on            (default 8080)
 *   HOST         interface to bind            (default 127.0.0.1)
 *   PROXY_AUTH   "user:pass" to require Basic auth (default: no auth)
 */

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const AUTH = process.env.PROXY_AUTH || '';

// Headers that apply to a single hop and must not be forwarded (RFC 7230 §6.1).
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

function stripHopByHop(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorized(req) {
  if (!AUTH) return true;

  const [scheme, encoded] = String(req.headers['proxy-authorization'] || '').split(' ');
  if (!/^Basic$/i.test(scheme) || !encoded) return false;

  let decoded;
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return false;
  }
  return safeEqual(decoded, AUTH);
}

/** Split "host:port" / "[::1]:443" / "example.com" into parts. */
function splitHostPort(authority, fallbackPort) {
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    const host = authority.slice(1, end);
    const port = authority.slice(end + 1).replace(/^:/, '');
    return { host, port: Number(port) || fallbackPort };
  }
  const idx = authority.lastIndexOf(':');
  if (idx === -1) return { host: authority, port: fallbackPort };
  return { host: authority.slice(0, idx), port: Number(authority.slice(idx + 1)) || fallbackPort };
}

function log(line) {
  console.log(`${new Date().toISOString()} ${line}`);
}

const server = http.createServer((req, res) => {
  const started = Date.now();

  if (!isAuthorized(req)) {
    res.writeHead(407, {
      'Proxy-Authenticate': 'Basic realm="proxy"',
      'Content-Type': 'text/plain',
    });
    res.end('Proxy authentication required\n');
    log(`407 ${req.method} ${req.url}`);
    return;
  }

  let target;
  try {
    target = new URL(req.url);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request: this is a forward proxy, send absolute URLs like http://example.com/\n');
    log(`400 ${req.method} ${req.url}`);
    return;
  }

  if (target.protocol !== 'http:') {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end(`Unsupported protocol for plain requests: ${target.protocol} (use CONNECT for TLS)\n`);
    log(`400 ${req.method} ${req.url}`);
    return;
  }

  const headers = stripHopByHop(req.headers);
  headers.host = target.host;

  const upstream = http.request({
    protocol: 'http:',
    hostname: target.hostname,
    port: target.port || 80,
    method: req.method,
    path: target.pathname + target.search,
    headers,
    timeout: 30_000,
  });

  upstream.on('response', (upRes) => {
    res.writeHead(upRes.statusCode, upRes.statusMessage, stripHopByHop(upRes.headers));
    upRes.pipe(res);
  });

  upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));

  upstream.on('error', (err) => {
    if (res.headersSent) {
      res.destroy(err);
      return;
    }
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end(`Bad gateway: ${err.message}\n`);
    log(`502 ${req.method} ${req.url} (${err.message})`);
  });

  // If the client goes away, stop the upstream request too.
  res.on('close', () => upstream.destroy());

  req.pipe(upstream);

  res.on('close', () => {
    log(`${res.statusCode} ${req.method} ${target.href} ${Date.now() - started}ms`);
  });
});

// HTTPS and anything else that asks for a raw tunnel.
server.on('connect', (req, clientSocket, head) => {
  const started = Date.now();

  if (!isAuthorized(req)) {
    clientSocket.end(
      'HTTP/1.1 407 Proxy Authentication Required\r\n' +
        'Proxy-Authenticate: Basic realm="proxy"\r\n' +
        'Content-Length: 0\r\n\r\n'
    );
    log(`407 CONNECT ${req.url}`);
    return;
  }

  const { host, port } = splitHostPort(req.url, 443);

  const upstream = net.connect(port, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  upstream.setTimeout(30_000, () => upstream.destroy(new Error('tunnel idle timeout')));

  upstream.on('error', (err) => {
    clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    log(`502 CONNECT ${host}:${port} (${err.message})`);
  });

  clientSocket.on('error', () => upstream.destroy());

  clientSocket.on('close', () => {
    upstream.destroy();
    log(`CONNECT ${host}:${port} ${Date.now() - started}ms`);
  });
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.listen(PORT, HOST, () => {
  log(`proxy listening on http://${HOST}:${PORT}${AUTH ? ' (auth required)' : ''}`);
  if (HOST === '0.0.0.0' && !AUTH) {
    log('WARNING: listening on all interfaces with no authentication. Set PROXY_AUTH=user:pass');
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log('shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  });
}
