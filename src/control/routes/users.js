'use strict';

const express = require('express');

const { ConflictError, ValidationError, NotFoundError } = require('../../shared/errors');
const { assertUsername, assertNote, assertId } = require('../../shared/validation');
const { generateProxyToken, hashToken } = require('../../auth/tokens');
const {
  listUsers,
  getUser,
  findUserByUsername,
  createUser,
  updateUser,
  rotateToken,
  deleteUser,
} = require('../../db/repositories/users');
const { recordAudit } = require('../../db/repositories/audit');
const { clientIp, requireCsrf } = require('../middleware');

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

function createUsersRouter({ db, ipc }) {
  const router = express.Router();

  router.get('/users', (req, res) => {
    res.json({ users: listUsers(db) });
  });

  router.post('/users', requireCsrf, (req, res) => {
    const username = assertUsername(req.body?.username);
    const note = assertNote(req.body?.note);

    if (findUserByUsername(db, username)) throw new ConflictError('username already exists');

    const token = generateProxyToken();
    const user = createUser(db, { username, tokenHash: hashToken(token), note });

    ipc.broadcastAuthState();
    audit(db, req, 'user.create', username);
    res.status(201).json({ user, token });
  });

  router.patch('/users/:id', requireCsrf, (req, res) => {
    const id = assertId(req.params.id);
    const existing = getUser(db, id);
    if (!existing) throw new NotFoundError('user not found');

    let enabled;
    if (req.body?.enabled !== undefined) {
      if (typeof req.body.enabled !== 'boolean') throw new ValidationError('enabled must be a boolean');
      enabled = req.body.enabled;
    }
    const note = req.body?.note !== undefined ? assertNote(req.body.note) : undefined;

    const user = updateUser(db, id, { enabled, note });
    ipc.broadcastAuthState();
    audit(db, req, 'user.update', existing.username, { enabled, note });
    res.json({ user });
  });

  router.post('/users/:id/rotate-token', requireCsrf, (req, res) => {
    const id = assertId(req.params.id);
    const existing = getUser(db, id);
    if (!existing) throw new NotFoundError('user not found');

    const token = generateProxyToken();
    const user = rotateToken(db, id, hashToken(token));

    ipc.broadcastAuthState();
    audit(db, req, 'user.rotate_token', existing.username);
    res.json({ user, token });
  });

  router.delete('/users/:id', requireCsrf, (req, res) => {
    const id = assertId(req.params.id);
    const existing = getUser(db, id);
    if (!existing) throw new NotFoundError('user not found');

    deleteUser(db, id);
    ipc.broadcastAuthState();
    audit(db, req, 'user.delete', existing.username);
    res.status(204).end();
  });

  return router;
}

module.exports = { createUsersRouter };
