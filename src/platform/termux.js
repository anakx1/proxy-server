'use strict';

/**
 * Termux runtime helpers. These are deliberately dependency-free so the
 * supervisor and deployment scripts can use them on a stock Termux install.
 */

const { execFileSync } = require('node:child_process');

const TERMUX_PREFIX = '/data/data/com.termux/files/usr';

function isTermux(env = process.env) {
  const prefix = env.PREFIX || '';
  return Boolean(
    env.TERMUX_VERSION ||
      env.TERMUX_APP__PACKAGE_NAME ||
      prefix === TERMUX_PREFIX ||
      prefix.startsWith(`${TERMUX_PREFIX}/`) ||
      /com\.termux/i.test(prefix)
  );
}

function isValidBoolean(value) {
  return typeof value === 'boolean' || /^(1|0|true|false|yes|no|on|off)$/i.test(String(value));
}

function parseBoolean(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (/^(1|true|yes|on)$/i.test(String(value))) return true;
  if (/^(0|false|no|off)$/i.test(String(value))) return false;
  return fallback;
}

function defaultRunCommand(command) {
  execFileSync(command, [], { stdio: 'ignore', timeout: 5000 });
}

/**
 * Hold an Android wake lock through Termux while the platform is running.
 * The lock is released on a clean supervisor shutdown. SIGKILL cannot be
 * intercepted, so `scripts/stop.sh` also performs a best-effort unlock.
 */
function createWakeLockManager({
  env = process.env,
  runCommand = defaultRunCommand,
  onLog = () => {},
} = {}) {
  const rawEnabled = env.TERMUX_WAKE_LOCK;
  const enabled = parseBoolean(rawEnabled, true);
  let held = false;

  if (rawEnabled !== undefined && rawEnabled !== '' && !isValidBoolean(rawEnabled)) {
    onLog('warn', `ignoring invalid TERMUX_WAKE_LOCK=${rawEnabled}; expected true or false`);
  }

  function acquire() {
    if (!enabled) {
      onLog('info', 'Termux wake lock disabled (TERMUX_WAKE_LOCK=false)');
      return false;
    }
    if (held) return true;
    if (!isTermux(env)) {
      onLog('debug', 'not running in Termux; wake lock not requested');
      return false;
    }

    try {
      runCommand('termux-wake-lock');
      held = true;
      onLog('info', 'Termux wake lock acquired');
      return true;
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      onLog('warn', `could not acquire Termux wake lock (${message})`);
      return false;
    }
  }

  function release() {
    if (!held) return false;
    held = false;
    try {
      runCommand('termux-wake-unlock');
      onLog('info', 'Termux wake lock released');
      return true;
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      onLog('warn', `could not release Termux wake lock (${message})`);
      return false;
    }
  }

  return {
    enabled,
    acquire,
    release,
    isHeld: () => held,
  };
}

module.exports = {
  TERMUX_PREFIX,
  isTermux,
  parseBoolean,
  createWakeLockManager,
};
