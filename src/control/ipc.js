'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const { IpcError } = require('../shared/errors');

const PROTOCOL_VERSION = 1;
const MAX_LINE_BYTES = 1024 * 1024;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

/**
 * Read or create the shared IPC token. The file is created atomically with
 * mode 0600; both processes run as the same Termux UID.
 */
function loadOrCreateToken(tokenPath) {
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (err) {
    if (err.code !== 'ENOENT') throw new IpcError(`cannot read IPC token: ${err.message}`, { cause: err });
  }

  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('hex');

  try {
    fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600, flag: 'wx' });
    return token;
  } catch (err) {
    if (err.code === 'EEXIST') return fs.readFileSync(tokenPath, 'utf8').trim();
    throw new IpcError(`cannot create IPC token: ${err.message}`, { cause: err });
  }
}

function writeJson(socket, message) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  socket.write(`${JSON.stringify({ v: PROTOCOL_VERSION, ...message })}\n`);
  return true;
}

/** Newline-delimited JSON reader with a hard line-size cap. */
function attachLineReader(socket, { onLine, onError }) {
  let buffer = '';
  socket.setEncoding('utf8');

  socket.on('data', (chunk) => {
    buffer += chunk;

    if (buffer.length > MAX_LINE_BYTES && !buffer.includes('\n')) {
      onError(new IpcError('IPC line too long'));
      socket.destroy();
      return;
    }

    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);

      if (line) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          onError(new IpcError('invalid IPC JSON'));
          socket.destroy();
          return;
        }
        onLine(message);
      }

      newline = buffer.indexOf('\n');
    }
  });
}

/**
 * Control-side IPC server. Accepts exactly one proxy client at a time and
 * exposes live snapshots plus request/response commands.
 */
class ControlIpcServer {
  constructor({ socketPath, tokenPath, logger, snapshotTtlMs = 5000, getAuthState } = {}) {
    this.socketPath = socketPath;
    this.tokenPath = tokenPath;
    this.logger = logger;
    this.snapshotTtlMs = snapshotTtlMs;
    this.getAuthState = getAuthState;
    this.server = null;
    this.socket = null;
    this.hello = null;
    this.snapshot = null;
    this.lastSnapshotAt = 0;
    this.connectedAt = 0;
    this.pending = new Map();
    this.token = null;
  }

  async start() {
    this.token = loadOrCreateToken(this.tokenPath);
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });

    try {
      fs.unlinkSync(this.socketPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw new IpcError(`cannot remove stale socket: ${err.message}`, { cause: err });
    }

    this.server = net.createServer((socket) => this.#onConnection(socket));

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        this.server.removeListener('listening', onListening);
        reject(new IpcError(`cannot listen on control socket: ${err.message}`, { cause: err }));
      };
      const onListening = () => {
        this.server.removeListener('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.socketPath);
    });

    try {
      fs.chmodSync(this.socketPath, 0o600);
    } catch (err) {
      this.logger?.warn({ err }, 'could not tighten control socket permissions');
    }

    this.server.on('error', (err) => this.logger?.error({ err }, 'control socket error'));
    this.logger?.info({ socketPath: this.socketPath }, 'control IPC listening');
  }

  #onConnection(socket) {
    socket.setNoDelay(true);
    const authTimer = setTimeout(() => socket.destroy(), 3_000);
    if (typeof authTimer.unref === 'function') authTimer.unref();

    let authenticated = false;

    attachLineReader(socket, {
      onLine: (message) => {
        if (!authenticated) {
          if (message.type !== 'auth' || !safeEqual(message.token || '', this.token)) {
            this.logger?.warn('rejected IPC client: bad token');
            socket.destroy();
            return;
          }
          authenticated = true;
          clearTimeout(authTimer);
          this.socket = socket;
          this.connectedAt = Date.now();
          writeJson(socket, { type: 'welcome', pid: process.pid });
          this.logger?.info('proxy IPC client connected');
          return;
        }

        this.#onMessage(socket, message);
      },
      onError: (err) => {
        this.logger?.warn({ err }, 'IPC protocol error');
        socket.destroy();
      },
    });

    socket.on('close', () => {
      clearTimeout(authTimer);
      if (this.socket === socket) {
        this.socket = null;
        this.hello = null;
        this.snapshot = null;
        this.lastSnapshotAt = 0;
      }
      for (const pending of this.pending.values()) pending.reject(new IpcError('proxy disconnected'));
      this.pending.clear();
      this.logger?.info('proxy IPC client disconnected');
    });
  }

  #onMessage(socket, message) {
    switch (message.type) {
      case 'hello':
        this.hello = { pid: message.pid, startedAt: message.startedAt, receivedAt: Date.now() };
        this.#sendAuthState(socket);
        return;
      case 'snapshot':
        this.snapshot = message;
        this.lastSnapshotAt = Date.now();
        return;
      case 'auth-state-ack':
        this.logger?.debug({ revision: message.revision }, 'proxy acknowledged auth state');
        return;
      case 'result': {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.ok) pending.resolve(message);
        else pending.reject(new IpcError(message.error || 'command failed'));
        return;
      }
      default:
        this.logger?.debug({ type: message.type }, 'ignoring unknown IPC message');
    }
  }

  #sendAuthState(socket) {
    if (!this.getAuthState) return false;
    try {
      const state = this.getAuthState();
      return state ? writeJson(socket, { type: 'auth-state', ...state }) : false;
    } catch (err) {
      this.logger?.error({ err }, 'failed to build auth state');
      return false;
    }
  }

  /** Push a fresh auth snapshot after a user/token change. */
  broadcastAuthState() {
    if (!this.socket) return false;
    return this.#sendAuthState(this.socket);
  }

  getStatus() {
    const connected = Boolean(this.socket);
    const fresh = connected && Date.now() - this.lastSnapshotAt < this.snapshotTtlMs;
    return {
      connected,
      fresh,
      pid: this.hello?.pid || null,
      connectedAt: this.connectedAt || null,
      snapshot: fresh ? this.snapshot : null,
    };
  }

  async command(cmd, payload = {}, { timeoutMs = 3000 } = {}) {
    if (!this.socket) throw new IpcError('proxy is not connected');
    const id = crypto.randomUUID();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new IpcError(`command "${cmd}" timed out`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      if (!writeJson(this.socket, { type: 'command', id, cmd, ...payload })) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new IpcError('proxy connection is not writable'));
      }
    });
  }

  async stop() {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise((resolve) => server.close(() => resolve()));
    }
    try {
      fs.unlinkSync(this.socketPath);
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger?.warn({ err }, 'could not remove control socket');
    }
  }
}

/**
 * Proxy-side IPC client. Reconnects with capped exponential backoff and sends
 * a snapshot on a fixed interval. Snapshots are not queued while disconnected:
 * live data is more useful than stale data, and memory stays bounded.
 */
class ProxyIpcClient {
  constructor({ socketPath, tokenPath, logger, getSnapshot, onCommand, onAuthState, intervalMs = 1000 }) {
    this.socketPath = socketPath;
    this.tokenPath = tokenPath;
    this.logger = logger;
    this.getSnapshot = getSnapshot;
    this.onCommand = onCommand;
    this.onAuthState = onAuthState;
    this.intervalMs = intervalMs;
    this.socket = null;
    this.timer = null;
    this.retryTimer = null;
    this.attempts = 0;
    this.stopped = false;
    this.startedAt = Date.now();
  }

  start() {
    this.stopped = false;
    this.#connect();
  }

  #connect() {
    if (this.stopped) return;

    const socket = net.connect(this.socketPath);
    this.socket = socket;
    socket.setNoDelay(true);

    let authenticated = false;

    attachLineReader(socket, {
      onLine: (message) => {
        if (!authenticated) {
          if (message.type !== 'welcome') return;
          authenticated = true;
          this.attempts = 0;
          writeJson(socket, { type: 'hello', pid: process.pid, startedAt: this.startedAt });
          this.#sendSnapshot();
          this.timer = setInterval(() => this.#sendSnapshot(), this.intervalMs);
          if (typeof this.timer.unref === 'function') this.timer.unref();
          this.logger?.info('connected to control IPC');
          return;
        }

        if (message.type === 'auth-state') {
          try {
            this.onAuthState?.(message);
          } catch (err) {
            this.logger?.error({ err }, 'failed to apply auth state');
          }
          writeJson(socket, { type: 'auth-state-ack', revision: message.revision });
          return;
        }

        if (message.type === 'command') this.#handleCommand(message);
      },
      onError: (err) => {
        this.logger?.warn({ err }, 'IPC protocol error');
        socket.destroy();
      },
    });

    socket.on('connect', () => {
      try {
        writeJson(socket, { type: 'auth', token: loadOrCreateToken(this.tokenPath) });
      } catch (err) {
        this.logger?.error({ err }, 'cannot load IPC token');
        socket.destroy();
      }
    });

    socket.on('error', () => {
      /* close handler schedules the retry */
    });

    socket.on('close', () => {
      if (this.socket === socket) this.socket = null;
      clearInterval(this.timer);
      this.timer = null;
      if (!this.stopped) this.#scheduleReconnect();
    });
  }

  #scheduleReconnect() {
    if (this.retryTimer) return;
    const delay = Math.min(10_000, 500 * 2 ** Math.min(this.attempts, 5));
    this.attempts += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.#connect();
    }, delay);
    if (typeof this.retryTimer.unref === 'function') this.retryTimer.unref();
  }

  #sendSnapshot() {
    try {
      const snapshot = this.getSnapshot ? this.getSnapshot() : {};
      writeJson(this.socket, { type: 'snapshot', ts: Date.now(), ...snapshot });
    } catch (err) {
      this.logger?.warn({ err }, 'failed to build IPC snapshot');
    }
  }

  #handleCommand(message) {
    if (message.cmd === 'ping') {
      writeJson(this.socket, { type: 'result', id: message.id, ok: true, ts: Date.now() });
      return;
    }

    if (!this.onCommand) {
      writeJson(this.socket, { type: 'result', id: message.id, ok: false, error: 'unsupported command' });
      return;
    }

    Promise.resolve(this.onCommand(message))
      .then((result) => writeJson(this.socket, { type: 'result', id: message.id, ok: true, ...result }))
      .catch((err) => writeJson(this.socket, { type: 'result', id: message.id, ok: false, error: err.message }));
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}

module.exports = { ControlIpcServer, ProxyIpcClient, loadOrCreateToken, PROTOCOL_VERSION };
