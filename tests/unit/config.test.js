'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../../src/config/loader');
const { validateConfig } = require('../../src/shared/config-schema');
const { ConfigError } = require('../../src/shared/errors');

test('loads defaults from config/default.json', () => {
  const config = loadConfig({ env: {}, ensureDirs: false });
  assert.equal(config.proxy.http.port, 8080);
  assert.equal(config.proxy.http.bindHost, '127.0.0.1');
  assert.equal(config.control.port, 8081);
  assert.equal(config.control.trustProxy, false);
  assert.deepEqual(config.control.tls, { enabled: false, certFile: '', keyFile: '' });
  assert.equal(config.security.allowRemoteControl, false);
  assert.deepEqual(config.security.remoteControlAllowedCidrs, []);
  assert.equal(config.proxy.socks5.enabled, false);
  assert.equal(config.proxy.socks5.handshakeTimeoutMs, 10_000);
  assert.equal(config.proxy.socks5.idleTimeoutMs, 30_000);
  assert.equal(config.proxy.socks5.connectTimeoutMs, 10_000);
  assert.equal(config.logging.level, 'info');
  assert.equal(config.history.enabled, true);
  assert.equal(config.history.sampleIntervalMs, 60_000);
  assert.equal(config.history.retentionDays, 30);
  assert.equal(config.retention.auditDays, 90);
  assert.equal(config.backups.enabled, true);
  assert.match(config.backups.directory, /\/data\/backups$/);
  assert.equal(config.backups.intervalMs, 86_400_000);
  assert.equal(config.backups.retentionDays, 30);
  assert.ok(Object.isFrozen(config));
});

test('environment variables override file config (legacy names included)', () => {
  const config = loadConfig({
    env: { PORT: '9999', HOST: '127.0.0.1', PROXY_AUTH: 'user:secret', LOG_LEVEL: 'debug' },
    ensureDirs: false,
  });
  assert.equal(config.proxy.http.port, 9999);
  assert.equal(config.proxy.http.legacyAuth, 'user:secret');
  assert.equal(config.logging.level, 'debug');
});

test('environment variables configure history, retention and backups', () => {
  const config = loadConfig({
    env: {
      HISTORY_ENABLED: 'false',
      HISTORY_SAMPLE_INTERVAL_MS: '30000',
      HISTORY_RETENTION_DAYS: '14',
      AUDIT_RETENTION_DAYS: '180',
      BACKUPS_ENABLED: 'false',
      BACKUP_DIR: 'data/custom-backups',
      BACKUP_INTERVAL_MS: '3600000',
      BACKUP_RETENTION_DAYS: '7',
    },
    ensureDirs: false,
  });

  assert.equal(config.history.enabled, false);
  assert.equal(config.history.sampleIntervalMs, 30_000);
  assert.equal(config.history.retentionDays, 14);
  assert.equal(config.retention.auditDays, 180);
  assert.equal(config.backups.enabled, false);
  assert.match(config.backups.directory, /\/data\/custom-backups$/);
  assert.equal(config.backups.intervalMs, 3_600_000);
  assert.equal(config.backups.retentionDays, 7);
});

test('rejects invalid ports', () => {
  assert.throws(() => validateConfig({ proxy: { http: { port: 70000 } } }), ConfigError);
  assert.throws(() => validateConfig({ proxy: { http: { port: -1 } } }), ConfigError);
  assert.throws(() => validateConfig({ proxy: { http: { port: '8080' } } }), ConfigError);
});

test('rejects unknown keys instead of silently ignoring typos', () => {
  assert.throws(() => validateConfig({ proxy: { http: { prot: 8080 } } }), /unknown configuration key/);
  assert.throws(() => validateConfig({ nope: true }), /unknown configuration key/);
});

test('refuses LAN binding without allowLan', () => {
  assert.throws(
    () => validateConfig({ proxy: { http: { bindHost: '0.0.0.0' } } }),
    /security.allowLan is false/
  );
});

test('refuses LAN binding without a legacy auth gate', () => {
  assert.throws(
    () =>
      validateConfig({
        proxy: { http: { bindHost: '0.0.0.0' } },
        security: { allowLan: true },
      }),
    /without an auth gate/
  );
});

test('allows LAN binding only with explicit opt-in and auth', () => {
  const config = validateConfig({
    proxy: { http: { bindHost: '0.0.0.0', legacyAuth: 'user:secret' } },
    security: { allowLan: true },
  });
  assert.equal(config.proxy.http.bindHost, '0.0.0.0');
});

test('platform proxyd can expose LAN because it always requires per-user tokens', () => {
  const config = validateConfig(
    {
      proxy: { http: { bindHost: '0.0.0.0', legacyAuth: '' } },
      security: { allowLan: true },
    },
    { platform: true }
  );
  assert.equal(config.proxy.http.bindHost, '0.0.0.0');
  assert.equal(config.proxy.http.legacyAuth, '');
});

test('open-proxy override is explicit', () => {
  const config = validateConfig({
    proxy: { http: { bindHost: '0.0.0.0', legacyAuth: '' } },
    security: { allowLan: true, allowOpenProxy: true },
  });
  assert.equal(config.security.allowOpenProxy, true);
});

test('remote dashboard access requires explicit opt-in, TLS and credentials', () => {
  assert.throws(
    () => validateConfig({ control: { bindHost: '0.0.0.0' } }),
    /allowRemoteControl is false/
  );
  assert.throws(
    () =>
      validateConfig({
        control: { bindHost: '0.0.0.0' },
        security: { allowRemoteControl: true },
      }),
    /requires control\.tls\.enabled=true/
  );
  assert.throws(
    () => validateConfig({ control: { tls: { enabled: true } } }),
    /control\.tls\.certFile is required/
  );

  const config = validateConfig({
    control: {
      bindHost: '0.0.0.0',
      tls: { enabled: true, certFile: 'data/tls/server.crt', keyFile: 'data/tls/server.key' },
    },
    security: { allowRemoteControl: true, remoteControlAllowedCidrs: ['192.168.1.0/24'] },
  });
  assert.equal(config.control.tls.enabled, true);
  assert.equal(config.control.bindHost, '0.0.0.0');
  assert.deepEqual(config.security.remoteControlAllowedCidrs, ['192.168.1.0/24']);
});

test('experimental TLS on loopback still requires a cert and key', () => {
  assert.throws(
    () => validateConfig({ control: { tls: { enabled: true, certFile: 'cert.pem' } } }),
    /control\.tls\.keyFile is required/
  );

  const config = validateConfig({
    control: { tls: { enabled: true, certFile: 'cert.pem', keyFile: 'key.pem' } },
  });
  assert.equal(config.control.tls.enabled, true);
});

test('environment variables configure dashboard TLS and remote access', () => {
  const config = loadConfig({
    env: {
      CONTROL_TLS_ENABLED: 'true',
      CONTROL_TLS_CERT: 'data/tls/server.crt',
      CONTROL_TLS_KEY: 'data/tls/server.key',
      CONTROL_TRUST_PROXY: 'true',
      ALLOW_REMOTE_CONTROL: 'true',
      CONTROL_HOST: '0.0.0.0',
      CONTROL_ALLOWED_CIDRS: '192.168.1.0/24,10.0.0.0/8',
    },
    ensureDirs: false,
  });

  assert.equal(config.control.tls.enabled, true);
  assert.match(config.control.tls.certFile, /\/data\/tls\/server\.crt$/);
  assert.match(config.control.tls.keyFile, /\/data\/tls\/server\.key$/);
  assert.equal(config.control.trustProxy, true);
  assert.equal(config.control.bindHost, '0.0.0.0');
  assert.equal(config.security.allowRemoteControl, true);
  assert.deepEqual(config.security.remoteControlAllowedCidrs, ['192.168.1.0/24', '10.0.0.0/8']);
});

test('rejects invalid remote-control CIDRs', () => {
  assert.throws(
    () =>
      validateConfig({
        control: {
          bindHost: '0.0.0.0',
          tls: { enabled: true, certFile: 'cert.pem', keyFile: 'key.pem' },
        },
        security: { allowRemoteControl: true, remoteControlAllowedCidrs: ['not-a-cidr'] },
      }),
    /remoteControlAllowedCidrs/
  );
});

test('environment variables configure the SOCKS5 engine', () => {
  const config = loadConfig({
    env: {
      SOCKS5_ENABLED: 'true',
      SOCKS5_HOST: '127.0.0.1',
      SOCKS5_PORT: '1081',
      SOCKS5_IDLE_TIMEOUT_MS: '45000',
      SOCKS5_CONNECT_TIMEOUT_MS: '8000',
      SOCKS5_HANDSHAKE_TIMEOUT_MS: '6000',
    },
    ensureDirs: false,
  });

  assert.equal(config.proxy.socks5.enabled, true);
  assert.equal(config.proxy.socks5.port, 1081);
  assert.equal(config.proxy.socks5.idleTimeoutMs, 45_000);
  assert.equal(config.proxy.socks5.connectTimeoutMs, 8_000);
  assert.equal(config.proxy.socks5.handshakeTimeoutMs, 6_000);
  assert.equal(config.proxy.http.enabled, true);
});

test('SOCKS5 LAN binding requires allowLan and the platform proxyd', () => {
  assert.throws(
    () => validateConfig({ proxy: { socks5: { enabled: true, bindHost: '0.0.0.0' } } }),
    /security.allowLan is false/
  );
  assert.throws(
    () =>
      validateConfig({
        proxy: { socks5: { enabled: true, bindHost: '0.0.0.0' } },
        security: { allowLan: true },
      }),
    /only available in the platform proxyd/
  );

  const config = validateConfig(
    {
      proxy: { socks5: { enabled: true, bindHost: '0.0.0.0' } },
      security: { allowLan: true },
    },
    { platform: true }
  );
  assert.equal(config.proxy.socks5.bindHost, '0.0.0.0');
});

test('rejects invalid SOCKS5 timeout values', () => {
  assert.throws(
    () => validateConfig({ proxy: { socks5: { handshakeTimeoutMs: 10 } } }),
    /proxy\.socks5\.handshakeTimeoutMs/
  );
  assert.throws(
    () => validateConfig({ proxy: { socks5: { idleTimeoutMs: 0 } } }),
    /proxy\.socks5\.idleTimeoutMs/
  );
});

test('resolves relative database and log paths against the project root', () => {
  const config = loadConfig({ env: { DB_PATH: 'data/custom.db' }, ensureDirs: false });
  assert.match(config.database.path, /\/data\/custom\.db$/);
  assert.equal(config.logging.file, '');
});

test('destination policy defaults to denying private and special destinations', () => {
  const config = loadConfig({ env: {}, ensureDirs: false });
  assert.equal(config.policy.allowPrivate, false);
  assert.equal(config.policy.allowLoopback, false);
  assert.equal(config.policy.allowLinkLocal, false);
  assert.deepEqual(config.policy.blockedPorts, [22, 23, 25, 135, 139, 445, 3389]);
  assert.equal(config.limits.maxConnections, 200);
  assert.equal(config.limits.maxConnectionsPerUser, 20);
});

test('environment variables override destination policy and limits', () => {
  const config = loadConfig({
    env: {
      ALLOW_PRIVATE_DESTINATIONS: 'true',
      ALLOW_LOOPBACK_DESTINATIONS: '1',
      POLICY_BLOCKED_PORTS: '22,25',
      POLICY_ALLOWED_HOSTS: '*.example.com,api.example.net',
      POLICY_BLOCKED_CIDRS: '203.0.113.0/24',
      MAX_CONNECTIONS: '50',
      MAX_CONNECTIONS_PER_USER: '5',
      BAN_AFTER_VIOLATIONS: '4',
      BAN_DURATION_MS: '60000',
    },
    ensureDirs: false,
  });

  assert.equal(config.policy.allowPrivate, true);
  assert.equal(config.policy.allowLoopback, true);
  assert.deepEqual(config.policy.blockedPorts, [22, 25]);
  assert.deepEqual(config.policy.allowedHosts, ['*.example.com', 'api.example.net']);
  assert.deepEqual(config.policy.blockedCidrs, ['203.0.113.0/24']);
  assert.equal(config.limits.maxConnections, 50);
  assert.equal(config.limits.maxConnectionsPerUser, 5);
  assert.equal(config.limits.violationThreshold, 4);
  assert.equal(config.limits.banDurationMs, 60_000);
});

test('rejects malformed destination policy and limit values', () => {
  assert.throws(
    () => validateConfig({ policy: { allowedCidrs: ['not-a-cidr'] } }),
    /valid IPv4 or IPv6 CIDR/
  );
  assert.throws(
    () => validateConfig({ policy: { allowedHosts: ['bad host'] } }),
    /must be a hostname pattern/
  );
  assert.throws(
    () => validateConfig({ policy: { allowedPorts: [0] } }),
    /policy\.allowedPorts\[0\]/
  );
  assert.throws(
    () => validateConfig({ policy: { nope: true } }),
    /unknown configuration key: policy\.nope/
  );
  assert.throws(
    () => validateConfig({ limits: { maxConnections: 0 } }),
    /limits\.maxConnections/
  );
  assert.throws(
    () => validateConfig({ limits: { maxRequestsPerMinutePerIp: -1 } }),
    /limits\.maxRequestsPerMinutePerIp/
  );
  assert.throws(
    () => validateConfig({ history: { sampleIntervalMs: 10 } }),
    /history\.sampleIntervalMs/
  );
  assert.throws(
    () => validateConfig({ history: { retentionDays: 0 } }),
    /history\.retentionDays/
  );
  assert.throws(
    () => validateConfig({ retention: { auditDays: 0 } }),
    /retention\.auditDays/
  );
  assert.throws(
    () => validateConfig({ backups: { directory: '' } }),
    /backups\.directory/
  );
  assert.throws(
    () => validateConfig({ backups: { intervalMs: 1000 } }),
    /backups\.intervalMs/
  );
});
