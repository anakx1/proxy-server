'use strict';

function mapBackup(row) {
  if (!row) return null;
  return {
    id: row.id,
    filename: row.filename,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    createdAt: row.created_at,
    reason: row.reason,
  };
}

function insertBackup(db, { filename, sizeBytes, sha256, createdAt = Date.now(), reason = 'manual' }) {
  const result = db
    .prepare(
      'INSERT INTO backups (filename, size_bytes, sha256, created_at, reason) VALUES (?, ?, ?, ?, ?)'
    )
    .run(filename, Number(sizeBytes), sha256, Number(createdAt), reason);
  return getBackup(db, Number(result.lastInsertRowid));
}

function getBackup(db, id) {
  return mapBackup(db.prepare('SELECT * FROM backups WHERE id = ?').get(Number(id)));
}

function listBackups(db, { limit = 50 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return db
    .prepare('SELECT * FROM backups ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(size)
    .map(mapBackup);
}

function listBackupsBefore(db, cutoff) {
  return db
    .prepare('SELECT * FROM backups WHERE created_at < ? ORDER BY created_at ASC')
    .all(Number(cutoff))
    .map(mapBackup);
}

function latestBackup(db) {
  return mapBackup(db.prepare('SELECT * FROM backups ORDER BY created_at DESC, id DESC LIMIT 1').get());
}

function deleteBackup(db, id) {
  const result = db.prepare('DELETE FROM backups WHERE id = ?').run(Number(id));
  return Number(result.changes || 0) > 0;
}

function countBackups(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM backups').get().count;
}

module.exports = {
  insertBackup,
  getBackup,
  listBackups,
  listBackupsBefore,
  latestBackup,
  deleteBackup,
  countBackups,
};
