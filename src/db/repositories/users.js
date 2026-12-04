'use strict';

const { bumpAuthRevision } = require('../../auth/state');

function mapUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    enabled: row.enabled === 1,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
  };
}

function listUsers(db) {
  return db
    .prepare(
      'SELECT id, username, enabled, note, created_at, updated_at, revoked_at FROM users ORDER BY username'
    )
    .all()
    .map(mapUser);
}

function getUser(db, id) {
  return mapUser(
    db
      .prepare('SELECT id, username, enabled, note, created_at, updated_at, revoked_at FROM users WHERE id = ?')
      .get(id)
  );
}

function findUserByUsername(db, username) {
  return db
    .prepare('SELECT * FROM users WHERE username = ?')
    .get(String(username).toLowerCase());
}

function createUser(db, { username, tokenHash, note = null, now = Date.now() }) {
  const result = db
    .prepare(
      `INSERT INTO users (username, token_hash, enabled, note, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?)`
    )
    .run(username, tokenHash, note, now, now);
  bumpAuthRevision(db);
  return getUser(db, result.lastInsertRowid);
}

function updateUser(db, id, { enabled, note, now = Date.now() }) {
  const fields = [];
  const values = [];

  if (enabled !== undefined) {
    fields.push('enabled = ?');
    values.push(enabled ? 1 : 0);
    fields.push('revoked_at = ?');
    values.push(enabled ? null : now);
  }
  if (note !== undefined) {
    fields.push('note = ?');
    values.push(note);
  }

  fields.push('updated_at = ?');
  values.push(now);
  values.push(id);

  db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  bumpAuthRevision(db);
  return getUser(db, id);
}

function rotateToken(db, id, tokenHash, now = Date.now()) {
  db.prepare('UPDATE users SET token_hash = ?, updated_at = ?, revoked_at = NULL WHERE id = ?').run(
    tokenHash,
    now,
    id
  );
  bumpAuthRevision(db);
  return getUser(db, id);
}

function deleteUser(db, id) {
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  bumpAuthRevision(db);
}

function countEnabledUsers(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM users WHERE enabled = 1').get().count;
}

module.exports = {
  mapUser,
  listUsers,
  getUser,
  findUserByUsername,
  createUser,
  updateUser,
  rotateToken,
  deleteUser,
  countEnabledUsers,
};
