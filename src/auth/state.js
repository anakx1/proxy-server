'use strict';

const { AUTH } = require('../shared/constants');
const { getMeta, setMeta } = require('../db/repositories/meta');

function getAuthRevision(db) {
  return Number(getMeta(db, AUTH.AUTH_REVISION_KEY) || 0);
}

function bumpAuthRevision(db) {
  const next = getAuthRevision(db) + 1;
  setMeta(db, AUTH.AUTH_REVISION_KEY, String(next));
  return next;
}

/**
 * Snapshot pushed to proxyd over IPC. Only enabled users and their token
 * hashes are included; plaintext tokens never leave the control plane.
 */
function buildAuthState(db) {
  const users = db
    .prepare('SELECT id, username, token_hash FROM users WHERE enabled = 1 ORDER BY username')
    .all()
    .map((row) => ({ id: row.id, username: row.username, tokenHash: row.token_hash, enabled: true }));

  return { revision: getAuthRevision(db), required: true, users };
}

module.exports = { getAuthRevision, bumpAuthRevision, buildAuthState };
