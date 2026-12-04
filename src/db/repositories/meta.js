'use strict';

const crypto = require('node:crypto');

function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setMeta(db, key, value) {
  db.prepare(
    `INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, String(value), Date.now());
}

/** Stable identity for this installation, used to namespace future exports. */
function ensureInstanceId(db) {
  let id = getMeta(db, 'instance_id');
  if (!id) {
    id = crypto.randomUUID();
    setMeta(db, 'instance_id', id);
  }
  return id;
}

function deleteMeta(db, key) {
  db.prepare('DELETE FROM app_meta WHERE key = ?').run(key);
}

function recordAudit(db, { actorType = 'system', actorId = null, action, target = null, detail = null, ip = null }) {
  db.prepare(
    'INSERT INTO audit_log (ts, actor_type, actor_id, action, target, detail_json, ip) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(Date.now(), actorType, actorId, action, target, detail ? JSON.stringify(detail) : null, ip);
}

module.exports = { getMeta, setMeta, deleteMeta, ensureInstanceId, recordAudit };
