'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { ROOT, CONFIG_DIR, DATA_DIR, RUN_DIR } = require('../shared/constants');
const { ConfigError } = require('../shared/errors');
const { validateConfig, deepMerge, deepFreeze } = require('../shared/config-schema');

const DEFAULT_CONFIG_FILE = path.join(CONFIG_DIR, 'default.json');

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new ConfigError(`cannot read config file ${file}: ${err.message}`, { cause: err });
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`invalid JSON in ${file}: ${err.message}`, { cause: err });
  }
}

function envBool(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new ConfigError(`${name} must be a boolean (true/false)`);
}

function envInt(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new ConfigError(`${name} must be a non-negative integer`);
  return Number(raw);
}

function envList(env, name) {
  const raw = env[name];
  if (raw === undefined) return undefined;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function envPortList(env, name) {
  const list = envList(env, name);
  if (list === undefined) return undefined;
  return list.map((entry) => {
    if (!/^\d+$/.test(entry)) throw new ConfigError(`${name} must be a comma-separated port list`);
    return Number(entry);
  });
}

function setPath(target, keys, value) {
  if (value === undefined) return;
  let node = target;
  for (let i = 0; i < keys.length - 1; i += 1) {
    node[keys[i]] = node[keys[i]] || {};
    node = node[keys[i]];
  }
  node[keys[keys.length - 1]] = value;
}

/** Build a config override object from environment variables. */
function overridesFromEnv(env) {
  const overrides = {};

  setPath(overrides, ['instanceName'], env.INSTANCE_NAME || undefined);

  // Legacy variables keep `node server.js` working unchanged.
  setPath(overrides, ['proxy', 'http', 'port'], envInt(env, 'PORT'));
  setPath(overrides, ['proxy', 'http', 'bindHost'], env.HOST || undefined);
  setPath(overrides, ['proxy', 'http', 'legacyAuth'], env.PROXY_AUTH);

  setPath(overrides, ['proxy', 'http', 'enabled'], envBool(env, 'PROXY_HTTP_ENABLED'));
  setPath(overrides, ['proxy', 'http', 'port'], envInt(env, 'PROXY_HTTP_PORT'));
  setPath(overrides, ['proxy', 'http', 'bindHost'], env.PROXY_HTTP_HOST || undefined);
  setPath(overrides, ['proxy', 'http', 'idleTimeoutMs'], envInt(env, 'PROXY_HTTP_IDLE_TIMEOUT_MS'));
  setPath(overrides, ['proxy', 'http', 'connectTimeoutMs'], envInt(env, 'PROXY_HTTP_CONNECT_TIMEOUT_MS'));

  setPath(overrides, ['proxy', 'socks5', 'enabled'], envBool(env, 'SOCKS5_ENABLED'));
  setPath(overrides, ['proxy', 'socks5', 'port'], envInt(env, 'SOCKS5_PORT'));
  setPath(overrides, ['proxy', 'socks5', 'bindHost'], env.SOCKS5_HOST || undefined);
  setPath(overrides, ['proxy', 'socks5', 'idleTimeoutMs'], envInt(env, 'SOCKS5_IDLE_TIMEOUT_MS'));
  setPath(
    overrides,
    ['proxy', 'socks5', 'connectTimeoutMs'],
    envInt(env, 'SOCKS5_CONNECT_TIMEOUT_MS')
  );
  setPath(
    overrides,
    ['proxy', 'socks5', 'handshakeTimeoutMs'],
    envInt(env, 'SOCKS5_HANDSHAKE_TIMEOUT_MS')
  );

  setPath(overrides, ['control', 'port'], envInt(env, 'CONTROL_PORT'));
  setPath(overrides, ['control', 'bindHost'], env.CONTROL_HOST || undefined);
  setPath(overrides, ['control', 'trustProxy'], envBool(env, 'CONTROL_TRUST_PROXY'));
  setPath(overrides, ['control', 'tls', 'enabled'], envBool(env, 'CONTROL_TLS_ENABLED'));
  setPath(overrides, ['control', 'tls', 'certFile'], env.CONTROL_TLS_CERT);
  setPath(overrides, ['control', 'tls', 'keyFile'], env.CONTROL_TLS_KEY);

  setPath(overrides, ['database', 'path'], env.DB_PATH || undefined);

  setPath(overrides, ['logging', 'level'], env.LOG_LEVEL || undefined);
  setPath(overrides, ['logging', 'file'], env.LOG_FILE);

  setPath(overrides, ['history', 'enabled'], envBool(env, 'HISTORY_ENABLED'));
  setPath(overrides, ['history', 'sampleIntervalMs'], envInt(env, 'HISTORY_SAMPLE_INTERVAL_MS'));
  setPath(overrides, ['history', 'retentionDays'], envInt(env, 'HISTORY_RETENTION_DAYS'));
  setPath(overrides, ['retention', 'auditDays'], envInt(env, 'AUDIT_RETENTION_DAYS'));
  setPath(overrides, ['backups', 'enabled'], envBool(env, 'BACKUPS_ENABLED'));
  setPath(overrides, ['backups', 'directory'], env.BACKUP_DIR || undefined);
  setPath(overrides, ['backups', 'intervalMs'], envInt(env, 'BACKUP_INTERVAL_MS'));
  setPath(overrides, ['backups', 'retentionDays'], envInt(env, 'BACKUP_RETENTION_DAYS'));

  setPath(overrides, ['security', 'allowLan'], envBool(env, 'ALLOW_LAN'));
  setPath(overrides, ['security', 'allowOpenProxy'], envBool(env, 'ALLOW_OPEN_PROXY'));
  setPath(
    overrides,
    ['security', 'allowRemoteControl'],
    envBool(env, 'ALLOW_REMOTE_CONTROL')
  );
  setPath(
    overrides,
    ['security', 'remoteControlAllowedCidrs'],
    envList(env, 'CONTROL_ALLOWED_CIDRS')
  );

  setPath(overrides, ['policy', 'allowPrivate'], envBool(env, 'ALLOW_PRIVATE_DESTINATIONS'));
  setPath(overrides, ['policy', 'allowLoopback'], envBool(env, 'ALLOW_LOOPBACK_DESTINATIONS'));
  setPath(overrides, ['policy', 'allowLinkLocal'], envBool(env, 'ALLOW_LINK_LOCAL_DESTINATIONS'));
  setPath(overrides, ['policy', 'allowedHosts'], envList(env, 'POLICY_ALLOWED_HOSTS'));
  setPath(overrides, ['policy', 'blockedHosts'], envList(env, 'POLICY_BLOCKED_HOSTS'));
  setPath(overrides, ['policy', 'allowedCidrs'], envList(env, 'POLICY_ALLOWED_CIDRS'));
  setPath(overrides, ['policy', 'blockedCidrs'], envList(env, 'POLICY_BLOCKED_CIDRS'));
  setPath(overrides, ['policy', 'allowedPorts'], envPortList(env, 'POLICY_ALLOWED_PORTS'));
  setPath(overrides, ['policy', 'blockedPorts'], envPortList(env, 'POLICY_BLOCKED_PORTS'));
  setPath(overrides, ['policy', 'dnsTimeoutMs'], envInt(env, 'POLICY_DNS_TIMEOUT_MS'));

  setPath(overrides, ['limits', 'maxConnections'], envInt(env, 'MAX_CONNECTIONS'));
  setPath(overrides, ['limits', 'maxConnectionsPerUser'], envInt(env, 'MAX_CONNECTIONS_PER_USER'));
  setPath(overrides, ['limits', 'maxConnectionsPerIp'], envInt(env, 'MAX_CONNECTIONS_PER_IP'));
  setPath(
    overrides,
    ['limits', 'maxRequestsPerMinutePerUser'],
    envInt(env, 'MAX_REQUESTS_PER_MINUTE_PER_USER')
  );
  setPath(
    overrides,
    ['limits', 'maxRequestsPerMinutePerIp'],
    envInt(env, 'MAX_REQUESTS_PER_MINUTE_PER_IP')
  );
  setPath(overrides, ['limits', 'violationThreshold'], envInt(env, 'BAN_AFTER_VIOLATIONS'));
  setPath(overrides, ['limits', 'violationWindowMs'], envInt(env, 'BAN_WINDOW_MS'));
  setPath(overrides, ['limits', 'banDurationMs'], envInt(env, 'BAN_DURATION_MS'));

  return overrides;
}

function resolvePath(value) {
  return path.isAbsolute(value) ? value : path.resolve(ROOT, value);
}

function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
}

/**
 * Load configuration with this precedence:
 *   built-in defaults  <  config/default.json  <  environment variables
 * Relative paths are resolved against the project root.
 */
function loadConfig({ env = process.env, ensureDirs = true, platform = false } = {}) {
  const fileConfig = readJsonFile(DEFAULT_CONFIG_FILE);
  const merged = deepMerge(fileConfig, overridesFromEnv(env));
  const config = validateConfig(merged, { platform });

  const resolved = {
    ...config,
    database: { ...config.database, path: resolvePath(config.database.path) },
    logging: {
      ...config.logging,
      file: config.logging.file ? resolvePath(config.logging.file) : '',
    },
    backups: {
      ...config.backups,
      directory: resolvePath(config.backups.directory),
    },
    control: {
      ...config.control,
      tls: {
        ...config.control.tls,
        certFile: config.control.tls.certFile ? resolvePath(config.control.tls.certFile) : '',
        keyFile: config.control.tls.keyFile ? resolvePath(config.control.tls.keyFile) : '',
      },
    },
  };

  if (ensureDirs) {
    ensureDir(DATA_DIR);
    ensureDir(RUN_DIR);
    ensureDir(path.dirname(resolved.database.path));
    if (resolved.logging.file) ensureDir(path.dirname(resolved.logging.file));
    if (resolved.backups.enabled) ensureDir(resolved.backups.directory);
  }

  return deepFreeze(resolved);
}

module.exports = { loadConfig, overridesFromEnv, readJsonFile };
