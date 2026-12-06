'use strict';

/**
 * Minimal supervisor: keeps proxyd and controld alive with capped exponential
 * backoff. In Termux this is the process you keep in the foreground (or under
 * nohup) and it holds the Termux wake lock while the platform is running.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { ROOT, RUN_DIR, FILES } = require('../src/shared/constants');
const { createWakeLockManager } = require('../src/platform/termux');

const ROLES = ['controld', 'proxyd'];
const MAX_RESTARTS = 20;
const RESTART_WINDOW_MS = 10 * 60 * 1000;

const state = new Map();
const children = new Map();
let shuttingDown = false;

function log(message) {
  console.log(`${new Date().toISOString()} [supervisor] ${message}`);
}

const wakeLock = createWakeLockManager({
  onLog(level, message) {
    if (level === 'debug') return;
    log(message);
  },
});

function pidFile(role) {
  return FILES.pidFor(role);
}

function spawnRole(role) {
  if (shuttingDown) return;

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js'), role], {
    cwd: ROOT,
    env: process.env,
    stdio: 'inherit',
  });

  children.set(role, child);
  fs.writeFileSync(pidFile(role), `${child.pid}\n`, { mode: 0o600 });
  log(`${role} started (pid ${child.pid})`);

  child.on('exit', (code, signal) => {
    children.delete(role);
    fs.rmSync(pidFile(role), { force: true });

    if (shuttingDown) return;

    if (code === 0 && !signal) {
      log(`${role} exited cleanly; not restarting`);
      return;
    }

    const record = state.get(role) || { restarts: 0, windowStart: Date.now() };
    if (Date.now() - record.windowStart > RESTART_WINDOW_MS) {
      record.restarts = 0;
      record.windowStart = Date.now();
    }
    record.restarts += 1;
    state.set(role, record);

    if (record.restarts > MAX_RESTARTS) {
      log(`${role} crashed ${record.restarts} times in 10 minutes; giving up`);
      return;
    }

    const delay = Math.min(10_000, 500 * 2 ** Math.min(record.restarts, 5));
    log(`${role} exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}); restarting in ${delay}ms`);
    setTimeout(() => spawnRole(role), delay);
  });

  child.on('error', (err) => {
    log(`failed to spawn ${role}: ${err.message}`);
  });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}; stopping children`);

  for (const child of children.values()) child.kill('SIGTERM');

  const force = setTimeout(() => {
    for (const child of children.values()) child.kill('SIGKILL');
  }, 5000);

  const wait = setInterval(() => {
    if (children.size === 0) {
      clearInterval(wait);
      clearTimeout(force);
      cleanup();
      process.exit(0);
    }
  }, 100);

  // Do not let the force timer keep the process alive on its own.
  if (typeof force.unref === 'function') force.unref();
}

function cleanup() {
  wakeLock.release();
  for (const role of ROLES) fs.rmSync(pidFile(role), { force: true });
  fs.rmSync(FILES.supervisorPid, { force: true });
  fs.rmSync(FILES.controlSocket, { force: true });
  log('stopped');
}

function run() {
  fs.mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(FILES.supervisorPid, `${process.pid}\n`, { mode: 0o600 });

  log(`starting (pid ${process.pid})`);
  wakeLock.acquire();
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('exit', () => {
    if (!shuttingDown) cleanup();
  });

  // controld owns the database and the control socket; start it first so the
  // proxy finds a listener immediately. proxyd reconnects anyway.
  spawnRole('controld');
  spawnRole('proxyd');
}

module.exports = { run };

if (require.main === module) {
  run();
}
