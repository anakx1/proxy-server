'use strict';

const crypto = require('node:crypto');

const { hashToken } = require('./tokens');

// Comparing against a fixed digest keeps unknown usernames roughly as expensive
// as known ones.
const DUMMY_HASH = hashToken('dummy-token-that-is-never-valid');

function parseBasic(header) {
  const [scheme, encoded] = String(header || '').split(' ');
  if (!/^Basic$/i.test(scheme) || !encoded) return null;
  try {
    return Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Authenticator used by the platform proxy. The control plane pushes a small,
 * revisioned snapshot of enabled users (username + SHA-256 token hash) over
 * IPC; verification is a fast hash comparison with no database access.
 */
class ProxyAuthState {
  constructor({ logger } = {}) {
    this.logger = logger;
    this.users = new Map();
    this.revision = -1;
    this.required = true;
  }

  get userCount() {
    return this.users.size;
  }

  /** Returns false when the snapshot is stale or malformed. */
  apply(state) {
    if (!state || !Number.isInteger(state.revision)) return false;
    if (state.revision < this.revision) return false;

    const users = new Map();
    for (const entry of state.users || []) {
      if (!entry || entry.enabled === false) continue;
      if (typeof entry.username !== 'string' || typeof entry.tokenHash !== 'string') continue;
      if (!/^[0-9a-f]{64}$/.test(entry.tokenHash)) continue;
      users.set(entry.username.toLowerCase(), {
        id: entry.id,
        username: entry.username,
        tokenHash: entry.tokenHash,
      });
    }

    this.users = users;
    this.revision = state.revision;
    this.required = state.required !== false;
    return true;
  }

  /** Verify a username/token pair shared by HTTP Basic and SOCKS5 auth. */
  verify(username, token) {
    const normalized = String(username ?? '').trim().toLowerCase();
    const user = this.users.get(normalized);
    const provided = Buffer.from(hashToken(String(token ?? '')), 'hex');
    const expected = Buffer.from(user ? user.tokenHash : DUMMY_HASH, 'hex');

    const matches = provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
    if (!user || !matches) return { ok: false, reason: 'invalid credentials' };

    return { ok: true, user: { id: user.id, username: user.username } };
  }

  authorize(req) {
    if (!this.required) return { ok: true, user: null };

    const credentials = parseBasic(req.headers['proxy-authorization']);
    if (!credentials) return { ok: false, reason: 'missing credentials' };

    const separator = credentials.indexOf(':');
    if (separator === -1) return { ok: false, reason: 'malformed credentials' };

    return this.verify(credentials.slice(0, separator), credentials.slice(separator + 1));
  }
}

module.exports = { ProxyAuthState, parseBasic, DUMMY_HASH };
