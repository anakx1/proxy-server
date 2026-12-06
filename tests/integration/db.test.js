'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { openDatabase, closeDatabase, migrate, databaseInfo } = require('../../src/db/connection');
const { createBackup } = require('../../src/db/backup');
const { ensureInstanceId, getMeta } = require('../../src/db/repositories/meta');
const { MIGRATIONS_DIR } = require('../../src/shared/constants');
const { tmpDir, rmrf } = require('../helpers');

test('migrations apply once, are idempotent and enable WAL', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));

  const first = migrate(db, { migrationsDir: MIGRATIONS_DIR });
  assert.ok(first.applied.includes('001-init.sql'));

  const second = migrate(db, { migrationsDir: MIGRATIONS_DIR });
  assert.deepEqual(second.applied, []);
  assert.ok(second.skipped.includes('001-init.sql'));

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const table of [
    'app_meta',
    'audit_log',
    'backups',
    'config',
    'schema_migrations',
    'traffic_samples',
  ]) {
    assert.ok(tables.includes(table), `missing table ${table}`);
  }

  assert.equal(databaseInfo(db).journalMode, 'wal');

  const id = ensureInstanceId(db);
  assert.equal(getMeta(db, 'instance_id'), id);
});

test('detects checksum drift in applied migrations', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));

  const migrationsDir = path.join(dir, 'migrations');
  fs.mkdirSync(migrationsDir, { recursive: true });
  const migrationFile = path.join(migrationsDir, '001-init.sql');
  fs.copyFileSync(path.join(MIGRATIONS_DIR, '001-init.sql'), migrationFile);

  const db = openDatabase(path.join(dir, 'drift.db'));
  t.after(() => closeDatabase(db));

  migrate(db, { migrationsDir });
  fs.appendFileSync(migrationFile, '\n-- edited after apply\n');

  assert.throws(() => migrate(db, { migrationsDir }), /checksum mismatch/);
});

test('online backup produces a readable copy', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));

  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });
  ensureInstanceId(db);

  const backupPath = path.join(dir, 'backups', 'snapshot.db');
  const info = await createBackup(db, backupPath);

  assert.equal(info.path, backupPath);
  assert.ok(info.sizeBytes > 0);
  assert.match(info.sha256, /^[0-9a-f]{64}$/);

  const restored = openDatabase(backupPath);
  try {
    assert.equal(getMeta(restored, 'instance_id'), getMeta(db, 'instance_id'));
  } finally {
    closeDatabase(restored);
  }
});
