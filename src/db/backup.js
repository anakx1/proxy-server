'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { backup: sqliteBackup } = require('node:sqlite');

const { DbError } = require('../shared/errors');

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Consistent online backup using SQLite's backup API (WAL safe).
 * Returns metadata suitable for the `backups` table in Phase 7.
 */
async function createBackup(db, destPath) {
  if (!db) throw new DbError('database handle is required');
  if (!destPath) throw new DbError('backup destination is required');

  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(destPath)) fs.rmSync(destPath);

  try {
    await sqliteBackup(db, destPath);
  } catch (err) {
    throw new DbError(`database backup failed: ${err.message}`, { cause: err });
  }

  const stat = fs.statSync(destPath);
  return {
    path: destPath,
    sizeBytes: stat.size,
    sha256: await hashFile(destPath),
    createdAt: Date.now(),
  };
}

module.exports = { createBackup, hashFile };
