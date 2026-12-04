'use strict';

const { AUTH } = require('../shared/constants');
const { getMeta, setMeta, deleteMeta } = require('../db/repositories/meta');
const { generateProxyToken, hashToken, timingSafeEqualHex } = require('./tokens');

function countAdmins(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM admin_users').get().count;
}

function clearSetupToken(db) {
  deleteMeta(db, AUTH.SETUP_TOKEN_KEY);
  deleteMeta(db, AUTH.SETUP_EXPIRES_KEY);
}

/**
 * Create a one-time bootstrap token when no admin exists. The plaintext is
 * returned once so it can be printed to the local console; only the hash is
 * stored. Restarting before setup generates a new token and invalidates the old.
 */
function ensureSetupToken(db, { ttlMs = AUTH.SETUP_TOKEN_TTL_MS, now = Date.now() } = {}) {
  if (countAdmins(db) > 0) {
    clearSetupToken(db);
    return null;
  }

  const token = generateProxyToken();
  const expiresAt = now + ttlMs;
  setMeta(db, AUTH.SETUP_TOKEN_KEY, hashToken(token));
  setMeta(db, AUTH.SETUP_EXPIRES_KEY, String(expiresAt));
  return { token, expiresAt };
}

function verifySetupToken(db, token, { now = Date.now() } = {}) {
  const stored = getMeta(db, AUTH.SETUP_TOKEN_KEY);
  const expiresAt = Number(getMeta(db, AUTH.SETUP_EXPIRES_KEY) || 0);
  if (!stored || !expiresAt || now > expiresAt) return false;
  return timingSafeEqualHex(stored, hashToken(token));
}

module.exports = { countAdmins, ensureSetupToken, verifySetupToken, clearSetupToken };
