'use strict';

const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(ROOT, 'data');
const RUN_DIR = path.join(ROOT, 'run');
const CONFIG_DIR = path.join(ROOT, 'config');
const MIGRATIONS_DIR = path.join(ROOT, 'src', 'db', 'migrations');
const DASHBOARD_DIR = path.join(ROOT, 'src', 'dashboard', 'public');

const FILES = Object.freeze({
  controlSocket: path.join(RUN_DIR, 'control.sock'),
  controlToken: path.join(RUN_DIR, 'control.token'),
  supervisorPid: path.join(RUN_DIR, 'supervisor.pid'),
  pidFor: (role) => path.join(RUN_DIR, `${role}.pid`),
});

const PHASE = 6;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '0:0:0:0:0:0:0:1']);

const AUTH = Object.freeze({
  SESSION_COOKIE: 'ppp_sid',
  SESSION_TTL_MS: 12 * 60 * 60 * 1000,
  SESSION_IDLE_MS: 2 * 60 * 60 * 1000,
  SESSION_TOUCH_MS: 60 * 1000,
  SETUP_TOKEN_TTL_MS: 30 * 60 * 1000,
  SETUP_TOKEN_KEY: 'setup_token_hash',
  SETUP_EXPIRES_KEY: 'setup_token_expires_at',
  CSRF_SECRET_KEY: 'csrf_secret',
  AUTH_REVISION_KEY: 'auth_revision',
});

function isLoopbackHost(host) {
  return typeof host === 'string' && LOOPBACK_HOSTS.has(host.toLowerCase());
}

function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  if (address === '::1' || address === '0:0:0:0:0:0:0:1') return true;
  if (address.startsWith('::ffff:')) return isLoopbackAddress(address.slice(7));
  return /^127\./.test(address);
}

module.exports = {
  ROOT,
  DATA_DIR,
  RUN_DIR,
  CONFIG_DIR,
  MIGRATIONS_DIR,
  DASHBOARD_DIR,
  FILES,
  LOOPBACK_HOSTS,
  AUTH,
  PHASE,
  isLoopbackHost,
  isLoopbackAddress,
  VERSION: require(path.join(ROOT, 'package.json')).version,
};
