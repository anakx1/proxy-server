'use strict';

function countAdmins(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM admin_users').get().count;
}

function createAdmin(db, { username, passwordHash, now = Date.now() }) {
  const result = db
    .prepare(
      `INSERT INTO admin_users (username, password_hash, enabled, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?)`
    )
    .run(username, passwordHash, now, now);
  return findAdminById(db, result.lastInsertRowid);
}

function findAdminById(db, id) {
  const row = db
    .prepare('SELECT id, username, enabled, created_at, updated_at, last_login_at FROM admin_users WHERE id = ?')
    .get(id);
  if (!row) return null;
  return { ...row, enabled: row.enabled === 1 };
}

function findAdminByUsername(db, username) {
  return db
    .prepare('SELECT * FROM admin_users WHERE username = ?')
    .get(String(username).toLowerCase());
}

function updateLastLogin(db, id, now = Date.now()) {
  db.prepare('UPDATE admin_users SET last_login_at = ? WHERE id = ?').run(now, id);
}

module.exports = { countAdmins, createAdmin, findAdminById, findAdminByUsername, updateLastLogin };
