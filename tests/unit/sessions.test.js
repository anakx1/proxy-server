'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { openDatabase, closeDatabase, migrate } = require('../../src/db/connection');
const { createAdmin } = require('../../src/db/repositories/admins');
const {
  createSession,
  findSession,
  revokeSession,
  purgeExpiredSessions,
} = require('../../src/auth/sessions');
const { getCsrfSecret, csrfTokenFor, verifyCsrf } = require('../../src/auth/csrf');
const { MIGRATIONS_DIR } = require('../../src/shared/constants');
const { tmpDir, rmrf } = require('../helpers');

function freshDb(t) {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });
  return db;
}

test('sessions honour absolute and idle expiry', (t) => {
  const db = freshDb(t);
  const admin = createAdmin(db, { username: 'admin', passwordHash: 'unused' });

  const now = 1_000_000;
  const absolute = createSession(db, { adminId: admin.id, now, ttlMs: 60_000 });
  assert.ok(findSession(db, absolute.token, { now: now + 1_000, idleMs: 60_000 }));

  const idle = createSession(db, { adminId: admin.id, now, ttlMs: 3_600_000 });
  assert.equal(findSession(db, idle.token, { now: now + 120_001, idleMs: 120_000 }), null);
  const revoked = db.prepare('SELECT revoked_at FROM sessions WHERE id = ?').get(idle.id);
  assert.ok(revoked.revoked_at);

  assert.equal(findSession(db, absolute.token, { now: now + 61_000, idleMs: 120_000 }), null);
  assert.equal(findSession(db, 'not-a-session', { now }), null);
});

test('sessions can be revoked and expired rows purged', (t) => {
  const db = freshDb(t);
  const admin = createAdmin(db, { username: 'admin', passwordHash: 'unused' });

  const now = 5_000;
  const session = createSession(db, { adminId: admin.id, now, ttlMs: 60_000 });
  revokeSession(db, session.id, now + 1);
  assert.equal(findSession(db, session.token, { now: now + 2, idleMs: 60_000 }), null);

  const expired = createSession(db, { adminId: admin.id, now, ttlMs: 1 });
  purgeExpiredSessions(db, now + 10_000);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE id = ?').get(expired.id).c, 0);
});

test('CSRF tokens are deterministic per session and reject mismatches', (t) => {
  const db = freshDb(t);
  const secret = getCsrfSecret(db);
  assert.equal(secret, getCsrfSecret(db));

  const token = 'session-token-value';
  const csrf = csrfTokenFor(secret, token);
  assert.equal(csrf, csrfTokenFor(secret, token));
  assert.equal(verifyCsrf(secret, token, csrf), true);
  assert.equal(verifyCsrf(secret, token, 'wrong'), false);
  assert.equal(verifyCsrf(secret, 'other-session', csrf), false);
});
