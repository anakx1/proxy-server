'use strict';

const crypto = require('node:crypto');

const { AUTH } = require('../shared/constants');
const { generateSessionToken, hashToken } = require('./tokens');

function createSession(db, { adminId, ip = null, userAgent = null, ttlMs = AUTH.SESSION_TTL_MS, now = Date.now() }) {
  const id = crypto.randomUUID();
  const token = generateSessionToken();
  const expiresAt = now + ttlMs;

  db.prepare(
    `INSERT INTO sessions (id, admin_id, token_hash, created_at, last_seen_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, adminId, hashToken(token), now, now, expiresAt, ip, userAgent);

  return { id, token, createdAt: now, expiresAt };
}

function findSession(db, token, { now = Date.now(), idleMs = AUTH.SESSION_IDLE_MS } = {}) {
  if (!token) return null;

  const row = db
    .prepare(
      `SELECT s.*, a.username, a.enabled AS admin_enabled
       FROM sessions s
       JOIN admin_users a ON a.id = s.admin_id
       WHERE s.token_hash = ?`
    )
    .get(hashToken(token));

  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.expires_at <= now) return null;
  if (row.admin_enabled !== 1) return null;

  if (now - row.last_seen_at > idleMs) {
    revokeSession(db, row.id, now);
    return null;
  }

  return row;
}

function touchSession(db, session, { now = Date.now(), minIntervalMs = AUTH.SESSION_TOUCH_MS } = {}) {
  if (now - session.last_seen_at < minIntervalMs) return;
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now, session.id);
  session.last_seen_at = now;
}

function revokeSession(db, id, now = Date.now()) {
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id);
}

function revokeAllForAdmin(db, adminId, now = Date.now()) {
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE admin_id = ? AND revoked_at IS NULL').run(now, adminId);
}

function purgeExpiredSessions(db, now = Date.now()) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
}

module.exports = {
  createSession,
  findSession,
  touchSession,
  revokeSession,
  revokeAllForAdmin,
  purgeExpiredSessions,
};
