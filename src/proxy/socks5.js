'use strict';

/**
 * SOCKS5 TCP CONNECT server (RFC 1928) with username/password auth
 * (RFC 1929).
 *
 * The platform uses the same per-user `ppp_...` tokens as the HTTP proxy; the
 * no-auth method is deliberately not offered. BIND and UDP ASSOCIATE are not
 * implemented. Destination policy, DNS pinning, connection limits and bans are
 * shared with the HTTP engine.
 */

const net = require('node:net');

const { DestinationPolicy } = require('./policy');
const { ProxyLimits } = require('./limits');
const { connectToAddresses } = require('./net-utils');
const { normalizeHost } = require('../shared/ip');

const VERSION = 0x05;
const AUTH_VERSION = 0x01;
const METHOD_NO_AUTH = 0x00;
const METHOD_USERPASS = 0x02;
const METHOD_NO_ACCEPTABLE = 0xff;
const CMD_CONNECT = 0x01;
const ATYP_IPV4 = 0x01;
const ATYP_DOMAIN = 0x03;
const ATYP_IPV6 = 0x04;

const REP_SUCCESS = 0x00;
const REP_GENERAL_FAILURE = 0x01;
const REP_NOT_ALLOWED = 0x02;
const REP_NETWORK_UNREACHABLE = 0x03;
const REP_HOST_UNREACHABLE = 0x04;
const REP_CONNECTION_REFUSED = 0x05;
const REP_COMMAND_NOT_SUPPORTED = 0x07;
const REP_ADDRESS_NOT_SUPPORTED = 0x08;

const NOOP_LOGGER = { info() {}, warn() {}, error() {}, debug() {} };
const MAX_HANDSHAKE_BUFFER = 64 * 1024;

class SocketReader {
  constructor(socket, { maxBuffer = MAX_HANDSHAKE_BUFFER } = {}) {
    this.socket = socket;
    this.maxBuffer = maxBuffer;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.error = null;
    this.closed = false;
    this.detached = false;

    this.onData = (chunk) => {
      if (this.closed) return;
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      if (this.buffer.length > this.maxBuffer) {
        this.fail(new Error('SOCKS5 handshake buffer too large'));
        socket.destroy();
        return;
      }
      this.pump();
    };
    this.onClose = () => {
      this.closed = true;
      this.flush(new Error('client closed during SOCKS5 handshake'));
    };
    this.onError = (err) => {
      this.error = err;
      this.closed = true;
      this.flush(err);
    };

    socket.on('data', this.onData);
    socket.once('close', this.onClose);
    socket.once('error', this.onError);
  }

  read(n) {
    if (!Number.isInteger(n) || n <= 0) return Promise.reject(new Error('invalid read size'));
    if (this.error) return Promise.reject(this.error);
    if (this.closed) return Promise.reject(new Error('client closed during SOCKS5 handshake'));
    if (this.buffer.length >= n) {
      const out = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return Promise.resolve(out);
    }
    return new Promise((resolve, reject) => this.waiters.push({ n, resolve, reject }));
  }

  pump() {
    while (this.waiters.length) {
      const waiter = this.waiters[0];
      if (this.buffer.length < waiter.n) break;
      this.waiters.shift();
      const out = this.buffer.subarray(0, waiter.n);
      this.buffer = this.buffer.subarray(waiter.n);
      waiter.resolve(out);
    }
  }

  flush(err) {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.reject(err);
  }

  fail(err) {
    this.error = err;
    this.closed = true;
    this.flush(err);
  }

  /** Stop parsing and return bytes already buffered for the tunnel. */
  detach() {
    if (this.detached) return this.buffer;
    this.detached = true;
    this.closed = true;
    this.socket.pause();
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('close', this.onClose);
    this.socket.removeListener('error', this.onError);
    this.flush(new Error('SOCKS5 reader detached'));
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rest;
  }
}

function ipv6ToBuffer(address) {
  let value = String(address).trim().toLowerCase();
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);

  // Convert a dotted IPv4 suffix (e.g. ::ffff:127.0.0.1) to two hex groups.
  if (value.includes('.')) {
    const index = value.lastIndexOf(':');
    const octets = value
      .slice(index + 1)
      .split('.')
      .map((part) => Number(part));
    if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      throw new Error('invalid IPv6 address');
    }
    value = `${value.slice(0, index + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }

  const hasCompression = value.includes('::');
  const [head, tail = ''] = value.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const groups = hasCompression
    ? [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups]
    : headGroups;

  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) {
    throw new Error('invalid IPv6 address');
  }

  const out = Buffer.alloc(16);
  groups.forEach((group, index) => out.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  return out;
}

function encodeReply(rep, address = '0.0.0.0', port = 0) {
  const safePort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0;
  const family = net.isIP(String(address || ''));

  if (family === 6) {
    let bytes;
    try {
      bytes = ipv6ToBuffer(address);
    } catch {
      bytes = Buffer.alloc(16);
    }
    const out = Buffer.alloc(22);
    out[0] = VERSION;
    out[1] = rep;
    out[2] = 0;
    out[3] = ATYP_IPV6;
    bytes.copy(out, 4);
    out.writeUInt16BE(safePort, 20);
    return out;
  }

  const out = Buffer.alloc(10);
  out[0] = VERSION;
  out[1] = rep;
  out[2] = 0;
  out[3] = ATYP_IPV4;
  if (family === 4) {
    const octets = String(address).split('.').map((part) => Number(part));
    if (octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
      octets.forEach((part, index) => {
        out[4 + index] = part;
      });
    }
  }
  out.writeUInt16BE(safePort, 8);
  return out;
}

async function readGreeting(reader) {
  const head = await reader.read(2);
  if (head[0] !== VERSION) return { ok: false, reason: 'unsupported version' };
  const count = head[1];
  if (count === 0) return { ok: false, reason: 'no auth methods offered' };
  const methods = await reader.read(count);
  return { ok: true, methods };
}

async function readAuth(reader) {
  const head = await reader.read(2);
  if (head[0] !== AUTH_VERSION) return { ok: false, reason: 'unsupported auth version' };
  const usernameLength = head[1];
  if (usernameLength === 0) return { ok: false, reason: 'empty username' };
  const username = await reader.read(usernameLength);
  const passwordLength = await reader.read(1);
  if (passwordLength[0] === 0) return { ok: false, reason: 'empty password' };
  const password = await reader.read(passwordLength[0]);
  return {
    ok: true,
    username: username.toString('utf8'),
    password: password.toString('utf8'),
  };
}

async function readRequest(reader) {
  const head = await reader.read(4);
  if (head[0] !== VERSION) return { ok: false, reason: 'unsupported version' };
  if (head[2] !== 0) return { ok: false, reason: 'invalid reserved byte' };

  const cmd = head[1];
  const atyp = head[3];

  if (cmd !== CMD_CONNECT) {
    return { ok: true, cmd, atyp, host: null, port: null };
  }

  let host;
  if (atyp === ATYP_IPV4) {
    const bytes = await reader.read(4);
    host = [...bytes].join('.');
  } else if (atyp === ATYP_IPV6) {
    const bytes = await reader.read(16);
    const groups = [];
    for (let index = 0; index < 8; index += 1) {
      groups.push(bytes.readUInt16BE(index * 2).toString(16));
    }
    host = groups.join(':');
  } else if (atyp === ATYP_DOMAIN) {
    const length = await reader.read(1);
    if (length[0] === 0) return { ok: false, reason: 'empty domain' };
    host = (await reader.read(length[0])).toString('utf8');
  } else {
    return { ok: true, cmd, atyp, host: null, port: null };
  }

  const portBytes = await reader.read(2);
  return { ok: true, cmd, atyp, host, port: portBytes.readUInt16BE(0) };
}

function replyForLimit(lease) {
  return lease.reason === 'capacity' ? REP_GENERAL_FAILURE : REP_NOT_ALLOWED;
}

function replyForPolicy(decision) {
  if (decision.status === 502) return REP_HOST_UNREACHABLE;
  if (decision.reason === 'invalid_host' || decision.reason === 'invalid_address') {
    return REP_ADDRESS_NOT_SUPPORTED;
  }
  return REP_NOT_ALLOWED;
}

function replyForError(err) {
  switch (err?.code) {
    case 'ECONNREFUSED':
      return REP_CONNECTION_REFUSED;
    case 'ENETUNREACH':
      return REP_NETWORK_UNREACHABLE;
    case 'EHOSTUNREACH':
    case 'ETIMEDOUT':
      return REP_HOST_UNREACHABLE;
    default:
      return /timed out/i.test(String(err?.message || ''))
        ? REP_HOST_UNREACHABLE
        : REP_GENERAL_FAILURE;
  }
}

function createSocks5Server({
  config,
  logger = NOOP_LOGGER,
  registry,
  authenticator,
  policy,
  limits,
} = {}) {
  if (!config?.proxy?.socks5) throw new Error('createSocks5Server requires config.proxy.socks5');
  if (!authenticator || typeof authenticator.verify !== 'function') {
    throw new Error('createSocks5Server requires an authenticator with verify(username, token)');
  }

  const socksConfig = config.proxy.socks5;
  const log = logger.child ? logger.child({ component: 'socks5-proxy' }) : logger;
  const auth = authenticator;
  const policyEngine = policy || new DestinationPolicy({ policy: config.policy || {}, logger: log });
  const limiter = limits || new ProxyLimits({ config: config.limits || {}, logger: log });
  const sockets = new Set();

  const server = net.createServer((clientSocket) => {
    sockets.add(clientSocket);
    clientSocket.on('close', () => sockets.delete(clientSocket));
    handleClient(clientSocket).catch((err) => {
      log.warn({ err, clientIp: clientSocket.remoteAddress || null }, 'SOCKS5 client error');
      clientSocket.destroy();
    });
  });

  async function handleClient(clientSocket) {
    const started = Date.now();
    const clientIp = clientSocket.remoteAddress || null;
    let reader = null;
    let lease = null;
    let upstream = null;
    let entryId = null;
    let logged = false;
    let responded = false;
    let clientClosed = false;
    let username = null;
    let host = null;
    let port = null;

    const release = () => {
      if (lease) {
        lease.release();
        lease = null;
      }
    };

    const finish = (status) => {
      if (logged) return;
      logged = true;
      if (entryId) {
        registry?.remove(entryId);
        entryId = null;
      }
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
        'socks5 tunnel'
      );
    };

    const endWithReply = (rep) => {
      if (!clientSocket.destroyed && clientSocket.writable) clientSocket.end(encodeReply(rep));
    };

    try {
      clientSocket.setNoDelay(true);
      clientSocket.setTimeout(socksConfig.handshakeTimeoutMs);
      clientSocket.on('timeout', () => clientSocket.destroy());

      reader = new SocketReader(clientSocket);

      const greeting = await readGreeting(reader);
      if (!greeting.ok || !greeting.methods.includes(METHOD_USERPASS)) {
        clientSocket.end(Buffer.from([VERSION, METHOD_NO_ACCEPTABLE]));
        log.warn({ clientIp, reason: greeting.reason || 'username/password not offered' }, 'SOCKS5 greeting rejected');
        return;
      }
      if (greeting.methods.includes(METHOD_NO_AUTH)) {
        log.debug({ clientIp }, 'SOCKS5 client offered no-auth; requiring username/password');
      }
      clientSocket.write(Buffer.from([VERSION, METHOD_USERPASS]));

      const credentials = await readAuth(reader);
      if (!credentials.ok) {
        clientSocket.end(Buffer.from([AUTH_VERSION, 0x01]));
        log.warn({ clientIp, reason: credentials.reason }, 'SOCKS5 authentication rejected');
        return;
      }

      const verified = auth.verify(credentials.username, credentials.password);
      if (!verified.ok) {
        clientSocket.end(Buffer.from([AUTH_VERSION, 0x01]));
        log.warn({ clientIp, reason: verified.reason }, 'SOCKS5 authentication failed');
        return;
      }
      username = verified.user?.username || null;
      clientSocket.write(Buffer.from([AUTH_VERSION, 0x00]));

      lease = limiter.begin({ ip: clientIp, user: username });
      if (!lease.ok) {
        limiter.noteRejection(lease.reason, { ip: clientIp, user: username });
        endWithReply(replyForLimit(lease));
        log.warn({ clientIp, user: username, reason: lease.reason }, 'SOCKS5 connection rejected by limiter');
        return;
      }

      const request = await readRequest(reader);
      clientSocket.once('close', () => {
        clientClosed = true;
        if (upstream) upstream.destroy();
        finish(responded ? 200 : 499);
      });
      clientSocket.once('error', () => {
        if (upstream) upstream.destroy();
        else finish(499);
      });

      if (!request.ok) {
        endWithReply(REP_GENERAL_FAILURE);
        log.warn({ clientIp, user: username, reason: request.reason }, 'SOCKS5 request rejected');
        finish(400);
        return;
      }
      if (request.cmd !== CMD_CONNECT) {
        endWithReply(REP_COMMAND_NOT_SUPPORTED);
        log.warn({ clientIp, user: username, cmd: request.cmd }, 'SOCKS5 command not supported');
        finish(400);
        return;
      }
      if (!request.host) {
        endWithReply(REP_ADDRESS_NOT_SUPPORTED);
        log.warn({ clientIp, user: username, atyp: request.atyp }, 'SOCKS5 address type not supported');
        finish(400);
        return;
      }

      host = normalizeHost(request.host);
      port = request.port;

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
        endWithReply(replyForPolicy(decision));
        log.warn(
          { clientIp, user: username, host, port, reason: decision.reason, status: decision.status },
          'SOCKS5 destination rejected by policy'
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
          timeoutMs: socksConfig.connectTimeoutMs,
        });
      } catch (err) {
        endWithReply(replyForError(err));
        log.warn({ clientIp, user: username, host, port, err }, 'SOCKS5 tunnel connection failed');
        finish(502);
        return;
      }

      if (clientClosed || clientSocket.destroyed) {
        upstream.destroy();
        finish(499);
        return;
      }

      entryId = registry?.add({
        protocol: 'socks5',
        user: username,
        clientIp,
        destHost: host,
        destPort: port,
        clientSocket,
      });

      const leftover = reader.detach();
      reader = null;
      clientSocket.setTimeout(socksConfig.idleTimeoutMs);

      upstream.setTimeout(socksConfig.idleTimeoutMs, () => {
        upstream.destroy(new Error('SOCKS5 tunnel idle timeout'));
      });
      upstream.on('error', (err) => {
        if (!responded) endWithReply(REP_GENERAL_FAILURE);
        else clientSocket.destroy();
        log.warn({ clientIp, user: username, host, port, err }, 'SOCKS5 tunnel error');
        finish(502);
      });

      responded = true;
      clientSocket.write(encodeReply(REP_SUCCESS, upstream.localAddress, upstream.localPort));
      if (leftover.length) clientSocket.unshift(leftover);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    } catch (err) {
      release();
      if (entryId) {
        registry?.remove(entryId);
        entryId = null;
      }
      if (!clientSocket.destroyed) clientSocket.destroy();
      log.warn({ err, clientIp, user: username }, 'SOCKS5 connection failed');
    } finally {
      if (reader) reader.detach();
    }
  }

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
      server.listen(socksConfig.port, socksConfig.bindHost);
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
    limits: () => limiter.snapshot(),
  };
}

module.exports = {
  createSocks5Server,
  encodeReply,
  ipv6ToBuffer,
  readGreeting,
  readAuth,
  readRequest,
  REP_SUCCESS,
  REP_GENERAL_FAILURE,
  REP_NOT_ALLOWED,
  REP_NETWORK_UNREACHABLE,
  REP_HOST_UNREACHABLE,
  REP_CONNECTION_REFUSED,
  REP_COMMAND_NOT_SUPPORTED,
  REP_ADDRESS_NOT_SUPPORTED,
  METHOD_NO_AUTH,
  METHOD_USERPASS,
  METHOD_NO_ACCEPTABLE,
};
