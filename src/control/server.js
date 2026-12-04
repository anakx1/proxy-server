'use strict';

const http = require('node:http');
const express = require('express');
const helmet = require('helmet');

const { VERSION, DASHBOARD_DIR } = require('../shared/constants');

/**
 * Control-plane HTTP server. Phase 1 exposes only health/status and a
 * placeholder dashboard; admin authentication and management APIs arrive in
 * later phases. It binds to loopback by default (enforced by config).
 */
function createControlServer({ config, logger, db, ipc, staticDir = DASHBOARD_DIR }) {
  const app = express();
  const startedAt = Date.now();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '64kb' }));

  app.get('/healthz', (req, res) => {
    res.json({ status: 'ok', uptimeSec: Math.round((Date.now() - startedAt) / 1000) });
  });

  app.get('/api/status', (req, res) => {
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
      phase: 1,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      time: new Date().toISOString(),
      db: { ok: dbOk },
      proxy: {
        connected: proxy.connected,
        fresh: proxy.fresh,
        pid: proxy.pid,
        connectedAt: proxy.connectedAt,
        connections: snapshot.registry?.count ?? 0,
        byProtocol: snapshot.registry?.byProtocol ?? {},
        totalSeen: snapshot.registry?.totalSeen ?? 0,
        health: snapshot.health ?? null,
      },
    });
  });

  app.use(express.static(staticDir, { index: 'index.html', maxAge: '1h' }));

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(404).type('text/plain').send('Not found');
  });

  app.use((err, req, res, next) => {
    logger?.error({ err, path: req.path }, 'control request failed');
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(500).json({ error: 'internal_error' });
  });

  const server = http.createServer(app);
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
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      if (typeof timer.unref === 'function') timer.unref();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { app, server, start, stop, address: () => server.address() };
}

module.exports = { createControlServer };
