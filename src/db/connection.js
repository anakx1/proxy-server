'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const { DbError } = require('../shared/errors');

const MIGRATION_TABLE = 'schema_migrations';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Open the SQLite database and apply the pragmas the platform relies on.
 * `node:sqlite` is synchronous by design; it must only be used by the control
 * process (never in the proxy hot path).
 */
function openDatabase(dbPath, { logger } = {}) {
  if (!dbPath || typeof dbPath !== 'string') throw new DbError('database path is required');

  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

  let db;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    throw new DbError(`cannot open database: ${err.message}`, { cause: err });
  }

  try {
    const mode = db.prepare('PRAGMA journal_mode = WAL').get();
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA temp_store = MEMORY');
    db.exec('PRAGMA cache_size = -8000');
    logger?.debug({ dbPath, journalMode: mode?.journal_mode }, 'database opened');
  } catch (err) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw new DbError(`cannot configure database: ${err.message}`, { cause: err });
  }

  return db;
}

function withTransaction(db, fn, { mode = 'IMMEDIATE' } = {}) {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore rollback failure, original error is more useful */
    }
    throw err;
  }
}

function listMigrationFiles(migrationsDir) {
  let entries;
  try {
    entries = fs.readdirSync(migrationsDir);
  } catch (err) {
    throw new DbError(`cannot read migrations directory ${migrationsDir}: ${err.message}`, { cause: err });
  }
  return entries.filter((name) => name.endsWith('.sql')).sort();
}

/**
 * Apply pending migrations in filename order. Applied migrations are checksum
 * verified, so editing a shipped migration is detected instead of silently
 * diverging between machines.
 */
function migrate(db, { migrationsDir, logger } = {}) {
  if (!migrationsDir) throw new DbError('migrationsDir is required');

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
      version    TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      checksum   TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `);

  const applied = new Map(
    db.prepare(`SELECT version, checksum FROM ${MIGRATION_TABLE}`).all().map((row) => [row.version, row.checksum])
  );

  const result = { applied: [], skipped: [] };

  for (const file of listMigrationFiles(migrationsDir)) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const checksum = sha256(sql);
    const existing = applied.get(file);

    if (existing !== undefined) {
      if (existing !== checksum) {
        throw new DbError(
          `migration checksum mismatch for ${file}: the file changed after it was applied. ` +
            'Add a new migration instead of editing an applied one.'
        );
      }
      result.skipped.push(file);
      continue;
    }

    withTransaction(db, () => {
      db.exec(sql);
      db.prepare(
        `INSERT INTO ${MIGRATION_TABLE} (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)`
      ).run(file, file, checksum, Date.now());
    });

    logger?.info({ migration: file }, 'migration applied');
    result.applied.push(file);
  }

  return result;
}

function closeDatabase(db) {
  if (!db) return;
  try {
    db.close();
  } catch (err) {
    throw new DbError(`cannot close database: ${err.message}`, { cause: err });
  }
}

function databaseInfo(db) {
  const journal = db.prepare('PRAGMA journal_mode').get();
  const pages = db.prepare('PRAGMA page_count').get();
  const pageSize = db.prepare('PRAGMA page_size').get();
  return {
    journalMode: journal?.journal_mode,
    pageCount: pages?.page_count,
    pageSize: pageSize?.page_size,
    sizeBytes: (pages?.page_count || 0) * (pageSize?.page_size || 0),
  };
}

module.exports = {
  openDatabase,
  closeDatabase,
  migrate,
  withTransaction,
  databaseInfo,
  sha256,
  MIGRATION_TABLE,
};
