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

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '0:0:0:0:0:0:0:1']);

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
  isLoopbackHost,
  isLoopbackAddress,
  VERSION: require(path.join(ROOT, 'package.json')).version,
};
