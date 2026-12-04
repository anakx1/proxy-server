'use strict';

const { ConfigError } = require('./errors');
const { isLoopbackHost } = require('./constants');

const LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

const DEFAULTS = Object.freeze({
  instanceName: 'personal-proxy',
  proxy: {
    http: {
      enabled: true,
      bindHost: '127.0.0.1',
      port: 8080,
      legacyAuth: '',
      idleTimeoutMs: 30000,
      connectTimeoutMs: 10000,
    },
    socks5: {
      enabled: false,
      bindHost: '127.0.0.1',
      port: 1080,
    },
  },
  control: {
    bindHost: '127.0.0.1',
    port: 8081,
  },
  database: {
    path: 'data/proxy.db',
  },
  logging: {
    level: 'info',
    file: '',
  },
  security: {
    allowLan: false,
    allowOpenProxy: false,
  },
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

function fail(message) {
  throw new ConfigError(message);
}

function expectObject(value, label) {
  if (!isPlainObject(value)) fail(`${label} must be an object`);
  return value;
}

function expectKnownKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`unknown configuration key: ${label}.${key}`);
  }
}

function expectString(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') fail(`${label} must be a string`);
  if (!allowEmpty && value.trim() === '') fail(`${label} must not be empty`);
  return value;
}

function expectBoolean(value, label) {
  if (typeof value !== 'boolean') fail(`${label} must be a boolean`);
  return value;
}

function expectInteger(value, label, { min, max }) {
  if (!Number.isInteger(value)) fail(`${label} must be an integer`);
  if (value < min || value > max) fail(`${label} must be between ${min} and ${max}`);
  return value;
}

function expectPort(value, label) {
  return expectInteger(value, label, { min: 0, max: 65535 });
}

function expectHost(value, label) {
  expectString(value, label);
  if (/\s/.test(value)) fail(`${label} must not contain whitespace`);
  return value;
}

/**
 * Validate a full or partial config object and return a frozen, normalized copy.
 * Unknown keys are rejected so typos fail loudly instead of being ignored.
 */
function validateConfig(input = {}) {
  expectObject(input, 'config');
  expectKnownKeys(input, Object.keys(DEFAULTS), 'config');

  const merged = deepMerge(DEFAULTS, input);
  const proxy = expectObject(merged.proxy, 'proxy');
  expectKnownKeys(proxy, ['http', 'socks5'], 'proxy');

  const httpCfg = expectObject(proxy.http, 'proxy.http');
  expectKnownKeys(
    httpCfg,
    ['enabled', 'bindHost', 'port', 'legacyAuth', 'idleTimeoutMs', 'connectTimeoutMs'],
    'proxy.http'
  );
  const socksCfg = expectObject(proxy.socks5, 'proxy.socks5');
  expectKnownKeys(socksCfg, ['enabled', 'bindHost', 'port'], 'proxy.socks5');

  const controlCfg = expectObject(merged.control, 'control');
  expectKnownKeys(controlCfg, ['bindHost', 'port'], 'control');

  const dbCfg = expectObject(merged.database, 'database');
  expectKnownKeys(dbCfg, ['path'], 'database');

  const logCfg = expectObject(merged.logging, 'logging');
  expectKnownKeys(logCfg, ['level', 'file'], 'logging');

  const secCfg = expectObject(merged.security, 'security');
  expectKnownKeys(secCfg, ['allowLan', 'allowOpenProxy'], 'security');

  const config = {
    instanceName: expectString(merged.instanceName, 'instanceName'),
    proxy: {
      http: {
        enabled: expectBoolean(httpCfg.enabled, 'proxy.http.enabled'),
        bindHost: expectHost(httpCfg.bindHost, 'proxy.http.bindHost'),
        port: expectPort(httpCfg.port, 'proxy.http.port'),
        legacyAuth: expectString(httpCfg.legacyAuth, 'proxy.http.legacyAuth', { allowEmpty: true }),
        idleTimeoutMs: expectInteger(httpCfg.idleTimeoutMs, 'proxy.http.idleTimeoutMs', {
          min: 1000,
          max: 3_600_000,
        }),
        connectTimeoutMs: expectInteger(httpCfg.connectTimeoutMs, 'proxy.http.connectTimeoutMs', {
          min: 500,
          max: 120_000,
        }),
      },
      socks5: {
        enabled: expectBoolean(socksCfg.enabled, 'proxy.socks5.enabled'),
        bindHost: expectHost(socksCfg.bindHost, 'proxy.socks5.bindHost'),
        port: expectPort(socksCfg.port, 'proxy.socks5.port'),
      },
    },
    control: {
      bindHost: expectHost(controlCfg.bindHost, 'control.bindHost'),
      port: expectPort(controlCfg.port, 'control.port'),
    },
    database: {
      path: expectString(dbCfg.path, 'database.path'),
    },
    logging: {
      level: expectString(logCfg.level, 'logging.level'),
      file: expectString(logCfg.file, 'logging.file', { allowEmpty: true }),
    },
    security: {
      allowLan: expectBoolean(secCfg.allowLan, 'security.allowLan'),
      allowOpenProxy: expectBoolean(secCfg.allowOpenProxy, 'security.allowOpenProxy'),
    },
  };

  if (!LOG_LEVELS.has(config.logging.level)) {
    fail(`logging.level must be one of: ${[...LOG_LEVELS].join(', ')}`);
  }

  // --- Startup safety guards -------------------------------------------------
  // A proxy reachable from the LAN must be opt-in AND authenticated. This is a
  // hard failure, not a warning: an open proxy is an abuse vector.
  const httpExposed = !isLoopbackHost(config.proxy.http.bindHost);
  if (httpExposed) {
    if (!config.security.allowLan) {
      fail(
        'proxy.http.bindHost is not loopback but security.allowLan is false. ' +
          'Set ALLOW_LAN=true only if you understand the risk.'
      );
    }
    if (!config.proxy.http.legacyAuth && !config.security.allowOpenProxy) {
      fail(
        'refusing to expose the proxy on the LAN without a legacy auth gate. ' +
          'The platform proxy always requires per-user tokens, but LAN exposure is deferred ' +
          'until Phase 3; set PROXY_AUTH=user:pass (or ALLOW_OPEN_PROXY=true if you really mean it).'
      );
    }
  }

  if (config.proxy.socks5.enabled && !isLoopbackHost(config.proxy.socks5.bindHost)) {
    fail('SOCKS5 authentication is not implemented yet; bind it to loopback until Phase 4.');
  }

  if (!isLoopbackHost(config.control.bindHost)) {
    fail('remote dashboard access is not supported yet; bind control.bindHost to loopback until the TLS phase.');
  }

  return deepFreeze(config);
}

function deepFreeze(value) {
  if (isPlainObject(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

module.exports = { DEFAULTS, LOG_LEVELS, validateConfig, deepMerge, deepFreeze };
