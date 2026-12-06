'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { createBackup } = require('../db/backup');
const {
  insertBackup,
  getBackup,
  listBackups,
  listBackupsBefore,
  latestBackup,
  deleteBackup,
  countBackups,
} = require('../db/repositories/backups');

const DAY_MS = 24 * 60 * 60 * 1000;

function backupFilename(now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  return `proxy-${stamp}-${crypto.randomUUID().slice(0, 8)}.db`;
}

/**
 * Create, list, prune and delete SQLite online backups. `controld` owns the
 * database handle, so backups are consistent under WAL without stopping the
 * proxy or the dashboard.
 */
class BackupManager {
  constructor({
    db,
    directory,
    enabled = true,
    intervalMs = DAY_MS,
    retentionDays = 30,
    logger,
    now = Date.now,
    createBackupFn = createBackup,
  } = {}) {
    if (!db) throw new Error('database handle is required for backups');
    if (!directory) throw new Error('backup directory is required');

    this.db = db;
    this.directory = path.resolve(directory);
    this.enabled = enabled;
    this.intervalMs = Math.max(60 * 60 * 1000, Number(intervalMs) || DAY_MS);
    this.retentionDays = Math.max(1, Number(retentionDays) || 30);
    this.logger = logger;
    this.now = now;
    this.createBackupFn = createBackupFn;
    this.timer = null;
    this.initialTimer = null;
    this.pending = null;
  }

  start() {
    if (!this.enabled || this.timer) return false;
    this.timer = setInterval(() => {
      this.runScheduled();
    }, this.intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();

    // Give the process time to settle, then catch up if no recent backup exists.
    this.initialTimer = setTimeout(() => {
      this.maybeCreateScheduled().catch((err) => {
        this.logger?.warn({ err }, 'scheduled backup check failed');
      });
    }, 60_000);
    if (typeof this.initialTimer.unref === 'function') this.initialTimer.unref();
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.timer = null;
    this.initialTimer = null;
  }

  info() {
    const latest = latestBackup(this.db);
    return {
      enabled: this.enabled,
      intervalMs: this.intervalMs,
      retentionDays: this.retentionDays,
      count: countBackups(this.db),
      latest: latest || null,
    };
  }

  list({ limit = 50 } = {}) {
    return listBackups(this.db, { limit });
  }

  get(id) {
    return getBackup(this.db, id);
  }

  filePath(backupOrId) {
    const backup = typeof backupOrId === 'object' ? backupOrId : getBackup(this.db, backupOrId);
    if (!backup) return null;
    const candidate = path.resolve(this.directory, backup.filename);
    if (path.dirname(candidate) !== this.directory) {
      throw new Error('invalid backup filename');
    }
    return candidate;
  }

  async create({ reason = 'manual' } = {}) {
    if (this.pending) return this.pending;
    this.pending = this.#create(reason).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  async #create(reason) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const now = this.now();
    const filename = backupFilename(now);
    const destination = path.join(this.directory, filename);
    const info = await this.createBackupFn(this.db, destination);
    fs.chmodSync(destination, 0o600);

    let backup;
    try {
      backup = insertBackup(this.db, {
        filename,
        sizeBytes: info.sizeBytes,
        sha256: info.sha256,
        createdAt: info.createdAt || now,
        reason,
      });
    } catch (err) {
      fs.rmSync(destination, { force: true });
      throw err;
    }

    try {
      this.prune();
    } catch (err) {
      this.logger?.warn({ err }, 'backup retention sweep failed');
    }
    return backup;
  }

  prune() {
    const cutoff = this.now() - this.retentionDays * DAY_MS;
    const expired = listBackupsBefore(this.db, cutoff);
    let deleted = 0;

    for (const backup of expired) {
      try {
        fs.rmSync(this.filePath(backup), { force: true });
        if (deleteBackup(this.db, backup.id)) deleted += 1;
      } catch (err) {
        this.logger?.warn({ err, backup: backup.filename }, 'could not prune backup file');
      }
    }

    return { deleted };
  }

  async maybeCreateScheduled() {
    if (!this.enabled) return null;
    const latest = latestBackup(this.db);
    if (latest && this.now() - latest.createdAt < this.intervalMs) return null;
    return this.runScheduled();
  }

  async runScheduled() {
    try {
      return await this.create({ reason: 'scheduled' });
    } catch (err) {
      this.logger?.warn({ err }, 'scheduled backup failed');
      return null;
    }
  }

  delete(id) {
    const backup = getBackup(this.db, id);
    if (!backup) return false;
    fs.rmSync(this.filePath(backup), { force: true });
    return deleteBackup(this.db, id);
  }
}

module.exports = { BackupManager, backupFilename, DAY_MS };
