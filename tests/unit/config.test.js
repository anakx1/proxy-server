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
  assert.equal(config.proxy.socks5.enabled, false);
  assert.equal(config.logging.level, 'info');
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
    /without a legacy auth gate/
  );
});

test('allows LAN binding only with explicit opt-in and auth', () => {
  const config = validateConfig({
    proxy: { http: { bindHost: '0.0.0.0', legacyAuth: 'user:secret' } },
    security: { allowLan: true },
  });
  assert.equal(config.proxy.http.bindHost, '0.0.0.0');
});

test('open-proxy override is explicit', () => {
  const config = validateConfig({
    proxy: { http: { bindHost: '0.0.0.0', legacyAuth: '' } },
    security: { allowLan: true, allowOpenProxy: true },
  });
  assert.equal(config.security.allowOpenProxy, true);
});

test('dashboard must stay on loopback until remote access is hardened', () => {
  assert.throws(
    () => validateConfig({ control: { bindHost: '0.0.0.0' } }),
    /bind control.bindHost to loopback/
  );
});

test('resolves relative database and log paths against the project root', () => {
  const config = loadConfig({ env: { DB_PATH: 'data/custom.db' }, ensureDirs: false });
  assert.match(config.database.path, /\/data\/custom\.db$/);
  assert.equal(config.logging.file, '');
});
