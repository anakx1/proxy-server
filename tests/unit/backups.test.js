'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { openDatabase, closeDatabase, migrate } = require('../../src/db/connection');
const { BackupManager } = require('../../src/control/backups');
const { MIGRATIONS_DIR } = require('../../src/shared/constants');
const { tmpDir, rmrf } = require('../helpers');

test('backup manager creates, lists and deletes online backups', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });

  const manager = new BackupManager({
    db,
    directory: path.join(dir, 'backups'),
    retentionDays: 30,
  });

  const backup = await manager.create({ reason: 'manual' });
  assert.equal(backup.reason, 'manual');
  assert.match(backup.filename, /^proxy-.*\.db$/);
  assert.ok(backup.sizeBytes > 0);
  assert.match(backup.sha256, /^[0-9a-f]{64}$/);

  const filePath = manager.filePath(backup);
  assert.ok(fs.existsSync(filePath));
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(filePath)).mode & 0o777, 0o700);
  assert.equal(manager.list()[0].id, backup.id);
  assert.equal(manager.info().count, 1);

  assert.equal(manager.delete(backup.id), true);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(manager.list().length, 0);
  assert.equal(manager.delete(backup.id), false);
});

test('scheduled backups respect the configured interval', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });

  let now = Date.now();
  const manager = new BackupManager({
    db,
    directory: path.join(dir, 'backups'),
    enabled: true,
    intervalMs: 60 * 60 * 1000,
    now: () => now,
  });

  const first = await manager.maybeCreateScheduled();
  assert.equal(first.reason, 'scheduled');
  assert.equal(await manager.maybeCreateScheduled(), null);

  now += 60 * 60 * 1000 + 5_000;
  const second = await manager.maybeCreateScheduled();
  assert.equal(second.reason, 'scheduled');
  assert.equal(manager.list().length, 2);
});

test('backup retention removes expired metadata and files', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });

  let now = Date.now();
  const manager = new BackupManager({
    db,
    directory: path.join(dir, 'backups'),
    retentionDays: 30,
    now: () => now,
  });

  const backup = await manager.create();
  const filePath = manager.filePath(backup);
  assert.ok(fs.existsSync(filePath));

  now += 31 * 24 * 60 * 60 * 1000;
  assert.deepEqual(manager.prune(), { deleted: 1 });
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(manager.list().length, 0);
});
