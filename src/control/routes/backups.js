'use strict';

const fs = require('node:fs');
const express = require('express');

const { NotFoundError } = require('../../shared/errors');
const { assertId } = require('../../shared/validation');
const { recordAudit } = require('../../db/repositories/audit');
const { clientIp, requireCsrf, asyncHandler } = require('../middleware');

function audit(db, req, action, target, detail = null) {
  recordAudit(db, {
    actorType: 'admin',
    actorId: String(req.admin.id),
    action,
    target,
    detail,
    ip: clientIp(req),
  });
}

function unavailable(res) {
  res
    .status(503)
    .json({ error: 'E_UNAVAILABLE', message: 'backup service unavailable' });
}

function createBackupsRouter({ db, backupManager }) {
  const router = express.Router();

  router.get('/backups', (req, res) => {
    if (!backupManager) {
      unavailable(res);
      return;
    }
    res.json({
      ...backupManager.info(),
      backups: backupManager.list({ limit: req.query.limit }),
    });
  });

  router.post(
    '/backups',
    requireCsrf,
    asyncHandler(async (req, res) => {
      if (!backupManager) {
        unavailable(res);
        return;
      }
      const backup = await backupManager.create({ reason: 'manual' });
      audit(db, req, 'backup.create', backup.filename, { sizeBytes: backup.sizeBytes });
      res.status(201).json({ backup });
    })
  );

  router.get('/backups/:id/download', (req, res, next) => {
    if (!backupManager) {
      unavailable(res);
      return;
    }

    try {
      const backup = backupManager.get(assertId(req.params.id));
      if (!backup) throw new NotFoundError('backup not found');
      const filePath = backupManager.filePath(backup);
      if (!filePath || !fs.existsSync(filePath)) throw new NotFoundError('backup file not found');

      res.download(filePath, backup.filename, (err) => {
        if (err) next(err);
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/backups/:id', requireCsrf, (req, res, next) => {
    if (!backupManager) {
      unavailable(res);
      return;
    }

    try {
      const backup = backupManager.get(assertId(req.params.id));
      if (!backup) throw new NotFoundError('backup not found');
      if (!backupManager.delete(backup.id)) throw new NotFoundError('backup not found');
      audit(db, req, 'backup.delete', backup.filename);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createBackupsRouter };
