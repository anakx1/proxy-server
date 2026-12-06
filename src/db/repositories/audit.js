'use strict';

const { recordAudit } = require('./meta');

function listAudit(db, { limit = 50 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return db
    .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
    .all(size)
    .map((row) => ({
      id: row.id,
      ts: row.ts,
      actorType: row.actor_type,
      actorId: row.actor_id,
      action: row.action,
      target: row.target,
      detail: row.detail_json ? safeParse(row.detail_json) : null,
      ip: row.ip,
    }));
}

function safeParse(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function pruneAudit(db, cutoff) {
  const result = db.prepare('DELETE FROM audit_log WHERE ts < ?').run(Number(cutoff));
  return Number(result.changes || 0);
}

module.exports = { recordAudit, listAudit, pruneAudit };
