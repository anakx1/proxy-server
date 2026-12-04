#!/usr/bin/env node
'use strict';

/**
 * Process entrypoint.
 *
 *   node src/index.js proxyd      HTTP/CONNECT proxy engine
 *   node src/index.js controld    dashboard + control API + database owner
 *   node src/index.js supervisor  run both with restart policy
 *   node src/index.js migrate     apply database migrations
 *   node src/index.js status      print control-plane status
 */

const path = require('node:path');

const { ROOT, VERSION, MIGRATIONS_DIR, FILES } = require('./shared/constants');
const { loadConfig } = require('./config/loader');
const { createLogger } = require('./logging/logger');
const { openDatabase, closeDatabase, migrate } = require('./db/connection');
const { ensureInstanceId } = require('./db/repositories/meta');
const { ConnectionRegistry } = require('./proxy/registry');
const { createHttpProxyServer } = require('./proxy/http-legacy');
const { ControlIpcServer, ProxyIpcClient } = require('./control/ipc');
const { createControlServer } = require('./control/server');

function installShutdown(handler) {
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    try {
      await handler(signal);
    } catch (err) {
      console.error(`shutdown failed: ${err.message}`);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function runProxyd() {
  const config = loadConfig();
  const logger = createLogger(config);

  logger.info({ version: VERSION, phase: 1, pid: process.pid }, 'starting proxyd');

  const registry = new ConnectionRegistry();
  const proxy = createHttpProxyServer({ config, logger, registry });
  const address = await proxy.start();
  logger.info(
    { host: address.address, port: address.port, auth: Boolean(config.proxy.http.legacyAuth) },
    'http proxy listening'
  );

  if (config.proxy.socks5.enabled) {
    logger.warn('SOCKS5 is configured but its engine arrives in Phase 4; no SOCKS5 listener started');
  }

  const ipc = new ProxyIpcClient({
    socketPath: FILES.controlSocket,
    tokenPath: FILES.controlToken,
    logger,
    getSnapshot: () => ({
      registry: registry.snapshot({ limit: 100 }),
      health: {
        pid: process.pid,
        rssBytes: process.memoryUsage().rss,
        uptimeSec: Math.round(process.uptime()),
      },
    }),
    onCommand: async (message) => {
      if (message.cmd === 'reload') {
        return { reloaded: false, reason: 'runtime config reload arrives in Phase 2' };
      }
      throw new Error(`unsupported command: ${message.cmd}`);
    },
  });
  ipc.start();

  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception in proxyd');
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    logger.fatal({ err }, 'unhandled rejection in proxyd');
    process.exit(1);
  });

  installShutdown(async (signal) => {
    logger.info({ signal }, 'stopping proxyd');
    ipc.stop();
    await proxy.stop();
  });
}

async function runControld() {
  const config = loadConfig();
  const logger = createLogger(config);

  logger.info({ version: VERSION, phase: 1, pid: process.pid }, 'starting controld');

  const db = openDatabase(config.database.path, { logger });
  let ipc;
  let control;

  try {
    const result = migrate(db, { migrationsDir: MIGRATIONS_DIR, logger });
    ensureInstanceId(db);
    logger.info(
      { applied: result.applied.length, skipped: result.skipped.length },
      'database ready'
    );

    ipc = new ControlIpcServer({
      socketPath: FILES.controlSocket,
      tokenPath: FILES.controlToken,
      logger,
    });
    await ipc.start();

    control = createControlServer({ config, logger, db, ipc });
    const address = await control.start();
    logger.info({ host: address.address, port: address.port }, 'control plane listening');
  } catch (err) {
    logger.fatal({ err }, 'controld failed to start');
    try {
      closeDatabase(db);
    } catch {
      /* ignore */
    }
    throw err;
  }

  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception in controld');
    process.exit(1);
  });

  installShutdown(async (signal) => {
    logger.info({ signal }, 'stopping controld');
    if (control) await control.stop();
    if (ipc) await ipc.stop();
    closeDatabase(db);
  });
}

async function runMigrate() {
  const config = loadConfig();
  const logger = createLogger(config);
  const db = openDatabase(config.database.path, { logger });
  try {
    const result = migrate(db, { migrationsDir: MIGRATIONS_DIR, logger });
    ensureInstanceId(db);
    console.log(JSON.stringify({ database: config.database.path, ...result }, null, 2));
  } finally {
    closeDatabase(db);
  }
}

async function runStatus() {
  const config = loadConfig({ ensureDirs: false });
  let host = config.control.bindHost;
  if (host === '0.0.0.0') host = '127.0.0.1';
  if (host === '::') host = '::1';
  const hostForUrl = host.includes(':') ? `[${host}]` : host;
  const url = `http://${hostForUrl}:${config.control.port}/api/status`;

  const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`control plane returned HTTP ${response.status}`);
  console.log(JSON.stringify(await response.json(), null, 2));
}

function runSupervisor() {
  const supervisor = require(path.join(ROOT, 'scripts', 'supervisor.js'));
  supervisor.run();
}

async function main() {
  const role = process.argv[2];

  switch (role) {
    case 'proxyd':
      await runProxyd();
      return;
    case 'controld':
      await runControld();
      return;
    case 'supervisor':
      runSupervisor();
      return;
    case 'migrate':
      await runMigrate();
      return;
    case 'status':
      await runStatus();
      return;
    default:
      console.error('usage: node src/index.js <proxyd|controld|supervisor|migrate|status>');
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(`fatal: ${err.stack || err.message}`);
  process.exit(1);
});
