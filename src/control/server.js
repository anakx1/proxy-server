'use strict';

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');

const { VERSION, PHASE, DASHBOARD_DIR, isLoopbackHost } = require('../shared/constants');
const { AppError } = require('../shared/errors');
const { createAuthRouter } = require('./routes/auth');
const { createUsersRouter } = require('./routes/users');
const { createAnalyticsRouter } = require('./routes/analytics');
const { createBackupsRouter } = require('./routes/backups');
const {
  clientIp,
  remoteControlGuard,
  requireAdmin,
  sameOrigin,
  sessionTokenFrom,
} = require('./middleware');
const { loadTlsOptions } = require('./tls');
const { LoginThrottle } = require('../auth/throttle');
const { findSession } = require('../auth/sessions');
const { countAdmins } = require('../auth/setup');
const { countEnabledUsers } = require('../db/repositories/users');
const { listAudit } = require('../db/repositories/audit');

function monitorPayload(proxy) {
  const snapshot = proxy.snapshot || {};
  const registry = snapshot.registry || {};

  return {
    connected: proxy.connected,
    fresh: proxy.fresh,
    pid: proxy.pid,
    connectedAt: proxy.connectedAt,
    snapshotAt: snapshot.ts || null,
    time: new Date().toISOString(),
    connections: registry.count ?? 0,
    byProtocol: registry.byProtocol ?? {},
    protocols: registry.protocols ?? {},
    byUser: registry.byUser ?? {},
    totalSeen: registry.totalSeen ?? 0,
    peakConnections: registry.peakConnections ?? 0,
    startedAt: registry.startedAt ?? null,
    totals: registry.totals ?? null,
    bandwidth: registry.bandwidth ?? null,
    history: Array.isArray(registry.history) ? registry.history : [],
    entries: Array.isArray(registry.entries) ? registry.entries : [],
    services: snapshot.services ?? {},
    limits: snapshot.limits ?? null,
    health: snapshot.health ?? null,
  };
}

/**
 * Control-plane HTTP/HTTPS server. The dashboard and management API are
 * admin-only; /healthz and the setup/login endpoints are public. The listener
 * is loopback-bound unless TLS + explicit remote-control opt-in are configured.
 */
function createControlServer({
  config,
  logger,
  db,
  ipc,
  csrfSecret,
  throttle = new LoginThrottle(),
  staticDir = DASHBOARD_DIR,
  backupManager = null,
}) {
  const app = express();
  const startedAt = Date.now();
  const tlsOptions = config.control.tls?.enabled
    ? loadTlsOptions(config.control.tls, { logger })
    : null;
  const secure = Boolean(tlsOptions);
  const remote = !isLoopbackHost(config.control.bindHost);

  app.disable('x-powered-by');
  // Trust forwarded headers only when the immediate peer is a loopback reverse
  // proxy. Trusting every direct peer would let remote clients spoof their IP.
  if (config.control.trustProxy) app.set('trust proxy', 'loopback');

  const helmetOptions = {
    // CSP's upgrade directive would break plain-HTTP loopback assets.
    contentSecurityPolicy: secure
      ? true
      : { directives: { 'upgrade-insecure-requests': null } },
    referrerPolicy: { policy: 'no-referrer' },
    strictTransportSecurity: secure
      ? { maxAge: 15_552_000, includeSubDomains: false, preload: false }
      : false,
  };
  app.use(helmet(helmetOptions));
  app.use((req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });
  app.use(remoteControlGuard(config));
  app.use(express.json({ limit: '64kb' }));
  app.use(sameOrigin);
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.locals.csrfSecret = csrfSecret;

  const adminOnly = requireAdmin(db, { csrfSecret });

  app.get('/healthz', (req, res) => {
    res.json({ status: 'ok', uptimeSec: Math.round((Date.now() - startedAt) / 1000) });
  });

  // Public auth endpoints (setup status, setup, login) plus session/logout.
  app.use('/api', createAuthRouter({ db, logger, throttle, csrfSecret }));

  app.get('/api/status', adminOnly, (req, res) => {
    let dbOk = false;
    try {
      db.prepare('SELECT 1 AS ok').get();
      dbOk = true;
    } catch (err) {
      logger?.error({ err }, 'database health check failed');
    }

    const proxy = ipc.getStatus();
    const snapshot = proxy.snapshot || {};

    res.json({
      name: config.instanceName,
      version: VERSION,
      phase: PHASE,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      time: new Date().toISOString(),
      admin: { username: req.admin.username },
      db: { ok: dbOk },
      auth: {
        admins: countAdmins(db),
        users: countEnabledUsers(db),
        setupRequired: countAdmins(db) === 0,
      },
      control: {
        bindHost: config.control.bindHost,
        port: config.control.port,
        trustProxy: config.control.trustProxy,
        remote,
      },
      security: {
        tls: { enabled: secure, remote },
        client: { ip: clientIp(req), secure: Boolean(req.secure) },
        remoteAllowedCidrs: config.security.remoteControlAllowedCidrs,
      },
      proxy: {
        connected: proxy.connected,
        fresh: proxy.fresh,
        pid: proxy.pid,
        connectedAt: proxy.connectedAt,
        connections: snapshot.registry?.count ?? 0,
        byProtocol: snapshot.registry?.byProtocol ?? {},
        totalSeen: snapshot.registry?.totalSeen ?? 0,
        peakConnections: snapshot.registry?.peakConnections ?? 0,
        totals: snapshot.registry?.totals ?? null,
        bandwidth: snapshot.registry?.bandwidth ?? null,
        services: snapshot.services ?? {},
        limits: snapshot.limits ?? null,
        health: snapshot.health ?? null,
      },
    });
  });

  app.get('/api/monitor', adminOnly, (req, res) => {
    res.json(monitorPayload(ipc.getStatus()));
  });

  app.get('/api/audit', adminOnly, (req, res) => {
    res.json({ entries: listAudit(db, { limit: req.query.limit }) });
  });

  app.use('/api', adminOnly, createAnalyticsRouter({ db, config }));
  app.use('/api', adminOnly, createBackupsRouter({ db, backupManager }));

  // Everything else under /api requires an admin session.
  app.use('/api', adminOnly, createUsersRouter({ db, ipc }));

  // --- Dashboard pages (cookie-gated) --------------------------------------
  function sendPage(res, file) {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(staticDir, file));
  }

  app.get('/', (req, res) => {
    if (countAdmins(db) === 0) {
      res.redirect('/setup');
      return;
    }
    if (!findSession(db, sessionTokenFrom(req))) {
      res.redirect('/login');
      return;
    }
    sendPage(res, 'index.html');
  });

  app.get('/login', (req, res) => {
    if (countAdmins(db) > 0 && findSession(db, sessionTokenFrom(req))) {
      res.redirect('/');
      return;
    }
    sendPage(res, 'login.html');
  });

  app.get('/setup', (req, res) => {
    if (countAdmins(db) > 0) {
      res.redirect('/login');
      return;
    }
    sendPage(res, 'setup.html');
  });

  app.use(express.static(staticDir, { index: false, maxAge: '1h' }));

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(404).type('text/plain').send('Not found');
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const status = err instanceof AppError ? err.statusCode : 500;
    if (status >= 500) logger?.error({ err, path: req.path, ip: clientIp(req) }, 'control request failed');

    if (req.path.startsWith('/api/')) {
      const body = {
        error: err instanceof AppError ? err.code : 'E_INTERNAL',
        message: status >= 500 ? 'internal server error' : err.message,
      };
      if (err.details?.retryAfterMs) body.retryAfterMs = err.details.retryAfterMs;
      res.status(status).json(body);
      return;
    }

    res.status(status).type('text/plain').send(status === 401 ? 'Unauthorized' : 'Error');
  });

  const server = secure ? https.createServer(tlsOptions, app) : http.createServer(app);
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server.address());
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(config.control.port, config.control.bindHost);
    });
  }

  async function stop() {
    if (!server.listening) return;
    server.closeIdleConnections?.();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        resolve();
      }, 2_000);
      if (typeof timer.unref === 'function') timer.unref();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return {
    app,
    server,
    start,
    stop,
    secure,
    address: () => server.address(),
  };
}

module.exports = { createControlServer };
