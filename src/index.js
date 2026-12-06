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
const https = require('node:https');

const {
  ROOT,
  VERSION,
  PHASE,
  MIGRATIONS_DIR,
  FILES,
  isLoopbackHost,
} = require('./shared/constants');
const { loadConfig } = require('./config/loader');
const { createLogger } = require('./logging/logger');
const { openDatabase, closeDatabase, migrate } = require('./db/connection');
const { ensureInstanceId } = require('./db/repositories/meta');
const { ConnectionRegistry } = require('./proxy/registry');
const { createHttpProxyServer } = require('./proxy/http-legacy');
const { createSocks5Server } = require('./proxy/socks5');
const { DestinationPolicy } = require('./proxy/policy');
const { ProxyLimits } = require('./proxy/limits');
const { ControlIpcServer, ProxyIpcClient } = require('./control/ipc');
const { createControlServer } = require('./control/server');
const { TrafficHistory } = require('./control/history');
const { BackupManager } = require('./control/backups');
const { pruneHistoricalData } = require('./control/maintenance');
const { ProxyAuthState } = require('./auth/proxy-auth');
const { buildAuthState } = require('./auth/state');
const { getCsrfSecret } = require('./auth/csrf');
const { ensureSetupToken, countAdmins } = require('./auth/setup');
const { purgeExpiredSessions } = require('./auth/sessions');
const { LoginThrottle } = require('./auth/throttle');
const { countEnabledUsers } = require('./db/repositories/users');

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
  const config = loadConfig({ platform: true });
  const logger = createLogger(config);

  logger.info({ version: VERSION, phase: PHASE, pid: process.pid }, 'starting proxyd');

  const registry = new ConnectionRegistry();
  const auth = new ProxyAuthState({ logger });
  const policy = new DestinationPolicy({ policy: config.policy, logger });
  const limits = new ProxyLimits({ config: config.limits, logger });
  const engines = [];
  const services = {
    http: { enabled: false },
    socks5: { enabled: false },
  };

  if (config.proxy.http.enabled) {
    const proxy = createHttpProxyServer({
      config,
      logger,
      registry,
      authenticator: auth,
      policy,
      limits,
    });
    const address = await proxy.start();
    engines.push(proxy);
    services.http = {
      enabled: true,
      host: address.address,
      port: address.port,
      auth: 'per-user tokens',
    };
    logger.info(
      { host: address.address, port: address.port, auth: 'per-user tokens' },
      'http proxy listening'
    );
  } else {
    logger.info('http proxy disabled by configuration');
  }

  if (config.proxy.socks5.enabled) {
    const socks5 = createSocks5Server({
      config,
      logger,
      registry,
      authenticator: auth,
      policy,
      limits,
    });
    const address = await socks5.start();
    engines.push(socks5);
    services.socks5 = {
      enabled: true,
      host: address.address,
      port: address.port,
      auth: 'username/password',
    };
    logger.info(
      { host: address.address, port: address.port, auth: 'username/password tokens' },
      'socks5 proxy listening'
    );
  } else {
    logger.info('socks5 proxy disabled by configuration');
  }

  if (engines.length === 0) {
    logger.warn('all proxy engines are disabled; proxyd is running the control IPC only');
  }

  logger.info(
    {
      allowPrivate: config.policy.allowPrivate,
      allowLoopback: config.policy.allowLoopback,
      allowLinkLocal: config.policy.allowLinkLocal,
      blockedPorts: config.policy.blockedPorts,
      maxConnections: config.limits.maxConnections,
      maxConnectionsPerUser: config.limits.maxConnectionsPerUser,
      maxConnectionsPerIp: config.limits.maxConnectionsPerIp,
    },
    'destination policy and limits active'
  );
  logger.info('waiting for auth state from controld; requests are denied until users are loaded');

  if (config.proxy.http.legacyAuth) {
    logger.warn('PROXY_AUTH is ignored by proxyd; it only applies to the legacy server.js entrypoint');
  }

  const ipc = new ProxyIpcClient({
    socketPath: FILES.controlSocket,
    tokenPath: FILES.controlToken,
    logger,
    getSnapshot: () => ({
      registry: registry.snapshot({ limit: 100 }),
      limits: limits.snapshot(),
      services,
      health: {
        pid: process.pid,
        rssBytes: process.memoryUsage().rss,
        uptimeSec: Math.round(process.uptime()),
      },
    }),
    onAuthState: (state) => {
      const applied = auth.apply(state);
      logger.info(
        { revision: state.revision, users: auth.userCount, applied },
        'proxy auth state updated'
      );
    },
    onCommand: async (message) => {
      if (message.cmd === 'reload') {
        return { reloaded: false, reason: 'runtime config reload is not implemented yet' };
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
    await Promise.allSettled(engines.map((engine) => engine.stop()));
  });
}

async function runControld() {
  const config = loadConfig({ platform: true });
  const logger = createLogger(config);

  logger.info({ version: VERSION, phase: PHASE, pid: process.pid }, 'starting controld');

  const db = openDatabase(config.database.path, { logger });
  let ipc;
  let control;
  let history;
  let backups;
  let maintenance;

  try {
    const result = migrate(db, { migrationsDir: MIGRATIONS_DIR, logger });
    ensureInstanceId(db);
    logger.info(
      { applied: result.applied.length, skipped: result.skipped.length },
      'database ready'
    );

    try {
      const cleaned = pruneHistoricalData(db, {
        trafficRetentionDays: config.history.retentionDays,
        auditRetentionDays: config.retention.auditDays,
      });
      logger.info(cleaned, 'retention sweep complete');
    } catch (err) {
      logger.warn({ err }, 'startup retention sweep failed');
    }

    const csrfSecret = getCsrfSecret(db);
    const throttle = new LoginThrottle();
    const setup = ensureSetupToken(db);

    ipc = new ControlIpcServer({
      socketPath: FILES.controlSocket,
      tokenPath: FILES.controlToken,
      logger,
      getAuthState: () => buildAuthState(db),
    });
    await ipc.start();

    history = new TrafficHistory({
      db,
      ipc,
      logger,
      enabled: config.history.enabled,
      sampleIntervalMs: config.history.sampleIntervalMs,
      retentionDays: config.history.retentionDays,
    });
    history.start();

    backups = new BackupManager({
      db,
      logger,
      enabled: config.backups.enabled,
      directory: config.backups.directory,
      intervalMs: config.backups.intervalMs,
      retentionDays: config.backups.retentionDays,
    });
    backups.prune();
    backups.start();

    control = createControlServer({
      config,
      logger,
      db,
      ipc,
      csrfSecret,
      throttle,
      backupManager: backups,
    });
    const address = await control.start();
    logger.info(
      {
        host: address.address,
        port: address.port,
        tls: config.control.tls.enabled,
        remote: !isLoopbackHost(config.control.bindHost),
      },
      'control plane listening'
    );

    if (setup) {
      const scheme = config.control.tls.enabled ? 'https' : 'http';
      let displayHost = address.address;
      if (displayHost === '0.0.0.0') displayHost = '127.0.0.1';
      if (displayHost === '::') displayHost = '::1';
      const hostForUrl = displayHost.includes(':') ? `[${displayHost}]` : displayHost;
      const expires = new Date(setup.expiresAt).toISOString();
      logger.warn({ expiresAt: expires }, 'no admin account exists: first-run setup required');
      console.log(
        `\n  First-run setup required.\n` +
          `  Open:  ${scheme}://${hostForUrl}:${address.port}/setup\n` +
          `  Token: ${setup.token}\n` +
          `  Expires: ${expires}\n`
      );
      if (!isLoopbackHost(config.control.bindHost)) {
        console.log(
          '  The dashboard is bound to a remote interface; open it from an allowed client.\n'
        );
      }
    } else {
      logger.info({ admins: countAdmins(db), users: countEnabledUsers(db) }, 'auth ready');
    }

    maintenance = setInterval(() => {
      try {
        purgeExpiredSessions(db);
        throttle.prune();
        const cleaned = pruneHistoricalData(db, {
          trafficRetentionDays: config.history.retentionDays,
          auditRetentionDays: config.retention.auditDays,
        });
        const prunedBackups = backups.prune();
        logger.debug({ cleaned, prunedBackups }, 'maintenance complete');
      } catch (err) {
        logger.warn({ err }, 'maintenance task failed');
      }
    }, 15 * 60 * 1000);
    if (typeof maintenance.unref === 'function') maintenance.unref();
  } catch (err) {
    logger.fatal({ err }, 'controld failed to start');
    if (history) history.stop();
    if (backups) backups.stop();
    await Promise.allSettled([control?.stop?.(), ipc?.stop?.()].filter(Boolean));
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
    if (maintenance) clearInterval(maintenance);
    if (history) history.stop();
    if (backups) backups.stop();
    if (control) await control.stop();
    if (ipc) await ipc.stop();
    closeDatabase(db);
  });
}

async function runMigrate() {
  const config = loadConfig({ platform: true });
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

function fetchTlsHealth(url) {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      {
        // The CLI commonly talks to a self-signed local certificate. It never
        // sends credentials; it only reads the unauthenticated health probe.
        rejectUnauthorized: false,
        timeout: 3000,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`health endpoint returned HTTP ${response.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(new Error(`invalid health response: ${err.message}`));
          }
        });
      }
    );
    request.on('timeout', () => request.destroy(new Error('health request timed out')));
    request.on('error', reject);
  });
}

async function runStatus() {
  const config = loadConfig({ ensureDirs: false, platform: true });
  let host = config.control.bindHost;
  if (host === '0.0.0.0') host = '127.0.0.1';
  if (host === '::') host = '::1';
  const hostForUrl = host.includes(':') ? `[${host}]` : host;
  const scheme = config.control.tls.enabled ? 'https' : 'http';
  const url = `${scheme}://${hostForUrl}:${config.control.port}/healthz`;

  const health = config.control.tls.enabled
    ? await fetchTlsHealth(url)
    : await fetch(url, { signal: AbortSignal.timeout(3000) }).then((res) => res.json());

  // The management API requires a session, so the CLI reads local counts
  // directly from the database and reports liveness separately.
  let database;
  try {
    const db = openDatabase(config.database.path);
    try {
      const admins = countAdmins(db);
      database = {
        path: config.database.path,
        admins,
        enabledUsers: countEnabledUsers(db),
        setupRequired: admins === 0,
      };
    } finally {
      closeDatabase(db);
    }
  } catch (err) {
    database = { path: config.database.path, initialized: false, error: err.message };
  }

  console.log(
    JSON.stringify(
      {
        health,
        database,
        note: 'live proxy connections are available in the dashboard after login',
      },
      null,
      2
    )
  );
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
