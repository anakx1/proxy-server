'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { openDatabase, closeDatabase, migrate } = require('../../src/db/connection');
const { ensureSetupToken, verifySetupToken, countAdmins, clearSetupToken } = require('../../src/auth/setup');
const { createAdmin } = require('../../src/db/repositories/admins');
const { hashPassword } = require('../../src/auth/passwords');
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

test('setup token is single-use and verified by hash', async (t) => {
  const db = freshDb(t);

  assert.equal(countAdmins(db), 0);
  const setup = ensureSetupToken(db, { now: 1000, ttlMs: 60_000 });
  assert.ok(setup.token.startsWith('ppp_'));

  assert.equal(verifySetupToken(db, setup.token, { now: 2000 }), true);
  assert.equal(verifySetupToken(db, 'wrong-token', { now: 2000 }), false);
  assert.equal(verifySetupToken(db, setup.token, { now: 61_001 }), false);

  createAdmin(db, { username: 'admin', passwordHash: await hashPassword('password-1234') });
  assert.equal(countAdmins(db), 1);
  assert.equal(ensureSetupToken(db), null);
  assert.equal(verifySetupToken(db, setup.token, { now: 2000 }), false);

  clearSetupToken(db);
  assert.equal(verifySetupToken(db, setup.token, { now: 2000 }), false);
});
