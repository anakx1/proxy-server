'use strict';

const express = require('express');

const { AUTH } = require('../../shared/constants');
const { AuthError, ConflictError, RateLimitError } = require('../../shared/errors');
const { assertPassword, hashPassword, verifyPassword, needsRehash, getDummyHash } = require('../../auth/passwords');
const { assertUsername, normalizeUsername } = require('../../shared/validation');
const { countAdmins, verifySetupToken, clearSetupToken } = require('../../auth/setup');
const { createAdmin, findAdminByUsername, updateLastLogin } = require('../../db/repositories/admins');
const { createSession, revokeSession } = require('../../auth/sessions');
const { csrfTokenFor } = require('../../auth/csrf');
const { recordAudit } = require('../../db/repositories/audit');
const { withTransaction } = require('../../db/connection');
const { clientIp, requireAdmin, requireCsrf, asyncHandler } = require('../middleware');

function setSessionCookie(res, token, expiresAt, secure) {
  res.cookie(AUTH.SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path: '/',
    maxAge: Math.max(0, expiresAt - Date.now()),
  });
}

function clearSessionCookie(res, secure = false) {
  res.clearCookie(AUTH.SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path: '/',
  });
}

function createAuthRouter({ db, logger, throttle, csrfSecret }) {
  const router = express.Router();
  const adminOnly = requireAdmin(db, { csrfSecret });

  router.get('/setup/status', (req, res) => {
    res.json({ required: countAdmins(db) === 0 });
  });

  router.post(
    '/setup',
    asyncHandler(async (req, res) => {
      if (countAdmins(db) > 0) throw new ConflictError('setup has already been completed');

      const token = String(req.body?.token || '');
      if (!verifySetupToken(db, token)) throw new AuthError('invalid or expired setup token');

      const username = assertUsername(req.body?.username);
      const password = assertPassword(req.body?.password);
      const passwordHash = await hashPassword(password);
      const ip = clientIp(req);

      let admin;
      withTransaction(db, () => {
        // Re-check inside the transaction to close the setup race.
        if (countAdmins(db) > 0) throw new ConflictError('setup has already been completed');
        admin = createAdmin(db, { username, passwordHash });
        clearSetupToken(db);
      });

      const session = createSession(db, {
        adminId: admin.id,
        ip,
        userAgent: req.get('user-agent') || null,
      });
      setSessionCookie(res, session.token, session.expiresAt, req.secure);
      recordAudit(db, {
        actorType: 'admin',
        actorId: String(admin.id),
        action: 'admin.setup',
        target: admin.username,
        ip,
      });

      logger?.info({ username: admin.username, ip }, 'first admin account created');
      res.status(201).json({
        user: { id: admin.id, username: admin.username },
        csrfToken: csrfTokenFor(csrfSecret, session.token),
      });
    })
  );

  router.post(
    '/auth/login',
    asyncHandler(async (req, res) => {
      const username = normalizeUsername(req.body?.username);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const ip = clientIp(req);

      const gate = throttle.check(ip, username);
      if (!gate.allowed) {
        res.set('Retry-After', String(Math.ceil(gate.retryAfterMs / 1000)));
        throw new RateLimitError('too many login attempts, try again later', {
          retryAfterMs: gate.retryAfterMs,
        });
      }

      const admin = username ? findAdminByUsername(db, username) : null;
      // Always run a scrypt verification so unknown usernames are not cheap.
      const storedHash = admin?.password_hash || (await getDummyHash());
      const passwordOk =
        password.length > 0 && password.length <= 200
          ? await verifyPassword(password, storedHash)
          : false;

      if (!admin || !passwordOk || admin.enabled !== 1) {
        const failure = throttle.fail(ip, username);
        recordAudit(db, {
          actorType: 'admin',
          actorId: admin ? String(admin.id) : null,
          action: 'login_failed',
          target: username || null,
          ip,
        });
        if (failure.locked) {
          recordAudit(db, {
            actorType: 'system',
            action: 'login_locked',
            target: username || null,
            ip,
            detail: {
              retryAfterMs: failure.retryAfterMs,
              reason: username
                ? 'ip or username failure threshold reached'
                : 'ip failure threshold reached',
            },
          });
          logger?.warn(
            { ip, username: username || null, retryAfterMs: failure.retryAfterMs },
            'login lockout activated'
          );
        }
        throw new AuthError('invalid username or password');
      }

      throttle.success(ip, username);
      if (needsRehash(admin.password_hash)) {
        const upgraded = await hashPassword(password);
        db.prepare('UPDATE admin_users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
          upgraded,
          Date.now(),
          admin.id
        );
      }
      updateLastLogin(db, admin.id);

      const session = createSession(db, {
        adminId: admin.id,
        ip,
        userAgent: req.get('user-agent') || null,
      });
      setSessionCookie(res, session.token, session.expiresAt, req.secure);
      recordAudit(db, {
        actorType: 'admin',
        actorId: String(admin.id),
        action: 'login_success',
        target: admin.username,
        ip,
      });

      res.json({
        user: { id: admin.id, username: admin.username },
        csrfToken: csrfTokenFor(csrfSecret, session.token),
      });
    })
  );

  router.get('/auth/session', adminOnly, (req, res) => {
    res.json({
      authenticated: true,
      user: req.admin,
      csrfToken: req.csrfToken,
      expiresAt: req.session.expires_at,
    });
  });

  router.post('/auth/logout', adminOnly, requireCsrf, (req, res) => {
    revokeSession(db, req.session.id);
    clearSessionCookie(res, req.secure);
    recordAudit(db, {
      actorType: 'admin',
      actorId: String(req.admin.id),
      action: 'logout',
      target: req.admin.username,
      ip: clientIp(req),
    });
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createAuthRouter, setSessionCookie, clearSessionCookie };
