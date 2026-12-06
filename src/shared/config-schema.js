'use strict';

const { ConfigError } = require('./errors');
const { isLoopbackHost } = require('./constants');
const { isValidCidr } = require('./ip');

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
      idleTimeoutMs: 30000,
      connectTimeoutMs: 10000,
      handshakeTimeoutMs: 10000,
    },
  },
  control: {
    bindHost: '127.0.0.1',
    port: 8081,
    trustProxy: false,
    tls: {
      enabled: false,
      certFile: '',
      keyFile: '',
    },
  },
  database: {
    path: 'data/proxy.db',
  },
  logging: {
    level: 'info',
    file: '',
  },
  history: {
    enabled: true,
    sampleIntervalMs: 60_000,
    retentionDays: 30,
  },
  retention: {
    auditDays: 90,
  },
  backups: {
    enabled: true,
    directory: 'data/backups',
    intervalMs: 24 * 60 * 60 * 1000,
    retentionDays: 30,
  },
  security: {
    allowLan: false,
    allowOpenProxy: false,
    allowRemoteControl: false,
    remoteControlAllowedCidrs: [],
  },
  policy: {
    allowPrivate: false,
    allowLoopback: false,
    allowLinkLocal: false,
    allowedHosts: [],
    blockedHosts: [],
    allowedCidrs: [],
    blockedCidrs: [],
    allowedPorts: [],
    blockedPorts: [22, 23, 25, 135, 139, 445, 3389],
    dnsTimeoutMs: 5000,
  },
  limits: {
    maxConnections: 200,
    maxConnectionsPerUser: 20,
    maxConnectionsPerIp: 50,
    maxRequestsPerMinutePerUser: 300,
    maxRequestsPerMinutePerIp: 600,
    violationThreshold: 10,
    violationWindowMs: 60_000,
    banDurationMs: 15 * 60_000,
  },
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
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

function expectStringArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  return value.map((entry, index) => expectString(entry, `${label}[${index}]`).trim());
}

function expectHostPatternArray(value, label) {
  const patterns = expectStringArray(value, label);
  for (const [index, pattern] of patterns.entries()) {
    if (pattern.length > 253) fail(`${label}[${index}] must be at most 253 characters`);
    if (/[\s/\\]/.test(pattern)) {
      fail(`${label}[${index}] must be a hostname pattern without whitespace, slash or backslash`);
    }
  }
  return patterns;
}

function expectCidrArray(value, label) {
  const cidrs = expectStringArray(value, label);
  for (const [index, cidr] of cidrs.entries()) {
    if (!isValidCidr(cidr)) fail(`${label}[${index}] must be a valid IPv4 or IPv6 CIDR`);
  }
  return cidrs;
}

function expectDestinationPortArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  return value.map((entry, index) =>
    expectInteger(entry, `${label}[${index}]`, { min: 1, max: 65535 })
  );
}

/**
 * Validate a full or partial config object and return a frozen, normalized copy.
 * Unknown keys are rejected so typos fail loudly instead of being ignored.
 */
function validateConfig(input = {}, { platform = false } = {}) {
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
  expectKnownKeys(
    socksCfg,
    ['enabled', 'bindHost', 'port', 'idleTimeoutMs', 'connectTimeoutMs', 'handshakeTimeoutMs'],
    'proxy.socks5'
  );

  const controlCfg = expectObject(merged.control, 'control');
  expectKnownKeys(controlCfg, ['bindHost', 'port', 'trustProxy', 'tls'], 'control');
  const controlTlsCfg = expectObject(controlCfg.tls, 'control.tls');
  expectKnownKeys(controlTlsCfg, ['enabled', 'certFile', 'keyFile'], 'control.tls');

  const dbCfg = expectObject(merged.database, 'database');
  expectKnownKeys(dbCfg, ['path'], 'database');

  const logCfg = expectObject(merged.logging, 'logging');
  expectKnownKeys(logCfg, ['level', 'file'], 'logging');

  const historyCfg = expectObject(merged.history, 'history');
  expectKnownKeys(historyCfg, ['enabled', 'sampleIntervalMs', 'retentionDays'], 'history');

  const retentionCfg = expectObject(merged.retention, 'retention');
  expectKnownKeys(retentionCfg, ['auditDays'], 'retention');

  const backupsCfg = expectObject(merged.backups, 'backups');
  expectKnownKeys(backupsCfg, ['enabled', 'directory', 'intervalMs', 'retentionDays'], 'backups');

  const secCfg = expectObject(merged.security, 'security');
  expectKnownKeys(
    secCfg,
    ['allowLan', 'allowOpenProxy', 'allowRemoteControl', 'remoteControlAllowedCidrs'],
    'security'
  );

  const policyCfg = expectObject(merged.policy, 'policy');
  expectKnownKeys(
    policyCfg,
    [
      'allowPrivate',
      'allowLoopback',
      'allowLinkLocal',
      'allowedHosts',
      'blockedHosts',
      'allowedCidrs',
      'blockedCidrs',
      'allowedPorts',
      'blockedPorts',
      'dnsTimeoutMs',
    ],
    'policy'
  );

  const limitsCfg = expectObject(merged.limits, 'limits');
  expectKnownKeys(
    limitsCfg,
    [
      'maxConnections',
      'maxConnectionsPerUser',
      'maxConnectionsPerIp',
      'maxRequestsPerMinutePerUser',
      'maxRequestsPerMinutePerIp',
      'violationThreshold',
      'violationWindowMs',
      'banDurationMs',
    ],
    'limits'
  );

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
        idleTimeoutMs: expectInteger(socksCfg.idleTimeoutMs, 'proxy.socks5.idleTimeoutMs', {
          min: 1000,
          max: 3_600_000,
        }),
        connectTimeoutMs: expectInteger(socksCfg.connectTimeoutMs, 'proxy.socks5.connectTimeoutMs', {
          min: 500,
          max: 120_000,
        }),
        handshakeTimeoutMs: expectInteger(
          socksCfg.handshakeTimeoutMs,
          'proxy.socks5.handshakeTimeoutMs',
          { min: 500, max: 120_000 }
        ),
      },
    },
    control: {
      bindHost: expectHost(controlCfg.bindHost, 'control.bindHost'),
      port: expectPort(controlCfg.port, 'control.port'),
      trustProxy: expectBoolean(controlCfg.trustProxy, 'control.trustProxy'),
      tls: {
        enabled: expectBoolean(controlTlsCfg.enabled, 'control.tls.enabled'),
        certFile: expectString(controlTlsCfg.certFile, 'control.tls.certFile', {
          allowEmpty: true,
        }),
        keyFile: expectString(controlTlsCfg.keyFile, 'control.tls.keyFile', {
          allowEmpty: true,
        }),
      },
    },
    database: {
      path: expectString(dbCfg.path, 'database.path'),
    },
    logging: {
      level: expectString(logCfg.level, 'logging.level'),
      file: expectString(logCfg.file, 'logging.file', { allowEmpty: true }),
    },
    history: {
      enabled: expectBoolean(historyCfg.enabled, 'history.enabled'),
      sampleIntervalMs: expectInteger(historyCfg.sampleIntervalMs, 'history.sampleIntervalMs', {
        min: 1000,
        max: 3_600_000,
      }),
      retentionDays: expectInteger(historyCfg.retentionDays, 'history.retentionDays', {
        min: 1,
        max: 3650,
      }),
    },
    retention: {
      auditDays: expectInteger(retentionCfg.auditDays, 'retention.auditDays', {
        min: 1,
        max: 3650,
      }),
    },
    backups: {
      enabled: expectBoolean(backupsCfg.enabled, 'backups.enabled'),
      directory: expectString(backupsCfg.directory, 'backups.directory'),
      intervalMs: expectInteger(backupsCfg.intervalMs, 'backups.intervalMs', {
        min: 60 * 60 * 1000,
        max: 30 * 24 * 60 * 60 * 1000,
      }),
      retentionDays: expectInteger(backupsCfg.retentionDays, 'backups.retentionDays', {
        min: 1,
        max: 3650,
      }),
    },
    security: {
      allowLan: expectBoolean(secCfg.allowLan, 'security.allowLan'),
      allowOpenProxy: expectBoolean(secCfg.allowOpenProxy, 'security.allowOpenProxy'),
      allowRemoteControl: expectBoolean(
        secCfg.allowRemoteControl,
        'security.allowRemoteControl'
      ),
      remoteControlAllowedCidrs: expectCidrArray(
        secCfg.remoteControlAllowedCidrs,
        'security.remoteControlAllowedCidrs'
      ),
    },
    policy: {
      allowPrivate: expectBoolean(policyCfg.allowPrivate, 'policy.allowPrivate'),
      allowLoopback: expectBoolean(policyCfg.allowLoopback, 'policy.allowLoopback'),
      allowLinkLocal: expectBoolean(policyCfg.allowLinkLocal, 'policy.allowLinkLocal'),
      allowedHosts: expectHostPatternArray(policyCfg.allowedHosts, 'policy.allowedHosts'),
      blockedHosts: expectHostPatternArray(policyCfg.blockedHosts, 'policy.blockedHosts'),
      allowedCidrs: expectCidrArray(policyCfg.allowedCidrs, 'policy.allowedCidrs'),
      blockedCidrs: expectCidrArray(policyCfg.blockedCidrs, 'policy.blockedCidrs'),
      allowedPorts: expectDestinationPortArray(policyCfg.allowedPorts, 'policy.allowedPorts'),
      blockedPorts: expectDestinationPortArray(policyCfg.blockedPorts, 'policy.blockedPorts'),
      dnsTimeoutMs: expectInteger(policyCfg.dnsTimeoutMs, 'policy.dnsTimeoutMs', {
        min: 100,
        max: 30_000,
      }),
    },
    limits: {
      maxConnections: expectInteger(limitsCfg.maxConnections, 'limits.maxConnections', {
        min: 1,
        max: 10_000,
      }),
      maxConnectionsPerUser: expectInteger(
        limitsCfg.maxConnectionsPerUser,
        'limits.maxConnectionsPerUser',
        { min: 1, max: 1000 }
      ),
      maxConnectionsPerIp: expectInteger(
        limitsCfg.maxConnectionsPerIp,
        'limits.maxConnectionsPerIp',
        { min: 1, max: 5000 }
      ),
      maxRequestsPerMinutePerUser: expectInteger(
        limitsCfg.maxRequestsPerMinutePerUser,
        'limits.maxRequestsPerMinutePerUser',
        { min: 0, max: 100_000 }
      ),
      maxRequestsPerMinutePerIp: expectInteger(
        limitsCfg.maxRequestsPerMinutePerIp,
        'limits.maxRequestsPerMinutePerIp',
        { min: 0, max: 100_000 }
      ),
      violationThreshold: expectInteger(
        limitsCfg.violationThreshold,
        'limits.violationThreshold',
        { min: 1, max: 1000 }
      ),
      violationWindowMs: expectInteger(
        limitsCfg.violationWindowMs,
        'limits.violationWindowMs',
        { min: 1000, max: 3_600_000 }
      ),
      banDurationMs: expectInteger(limitsCfg.banDurationMs, 'limits.banDurationMs', {
        min: 1000,
        max: 86_400_000,
      }),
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
    if (!config.proxy.http.legacyAuth && !config.security.allowOpenProxy && !platform) {
      fail(
        'refusing to expose the proxy on the LAN without an auth gate. ' +
          'Set PROXY_AUTH=user:pass for the legacy server.js entrypoint, or use the ' +
          'platform proxyd, which always requires per-user tokens. ' +
          'Set ALLOW_OPEN_PROXY=true only if you really mean it.'
      );
    }
  }

  if (config.proxy.socks5.enabled && !isLoopbackHost(config.proxy.socks5.bindHost)) {
    if (!config.security.allowLan) {
      fail(
        'proxy.socks5.bindHost is not loopback but security.allowLan is false. ' +
          'Set ALLOW_LAN=true only if you understand the risk.'
      );
    }
    if (!platform) {
      fail(
        'SOCKS5 with per-user tokens is only available in the platform proxyd; ' +
          'bind it to loopback or run the platform supervisor.'
      );
    }
  }

  if (config.control.tls.enabled) {
    if (!config.control.tls.certFile) {
      fail('control.tls.certFile is required when dashboard TLS is enabled');
    }
    if (!config.control.tls.keyFile) {
      fail('control.tls.keyFile is required when dashboard TLS is enabled');
    }
  }

  if (!isLoopbackHost(config.control.bindHost)) {
    if (!config.security.allowRemoteControl) {
      fail(
        'control.bindHost is not loopback but security.allowRemoteControl is false. ' +
          'Keep the dashboard on loopback or set ALLOW_REMOTE_CONTROL=true explicitly.'
      );
    }
    if (!config.control.tls.enabled) {
      fail(
        'remote dashboard access requires control.tls.enabled=true with a certificate and key. ' +
          'Plain HTTP dashboards must stay loopback-only.'
      );
    }
    if (!config.control.tls.certFile || !config.control.tls.keyFile) {
      fail('remote dashboard access requires control.tls.certFile and control.tls.keyFile');
    }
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
