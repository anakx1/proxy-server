'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  TERMUX_PREFIX,
  isTermux,
  parseBoolean,
  createWakeLockManager,
} = require('../../src/platform/termux');
const {
  BOOT_MARKER,
  bootScriptPath,
  renderBootWrapper,
  installBootHook,
  uninstallBootHook,
} = require('../../scripts/termux-install');

function tmpDir(prefix = 'ppp-termux-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('detects Termux and parses deployment booleans', () => {
  assert.equal(isTermux({}), false);
  assert.equal(isTermux({ PREFIX: '/usr' }), false);
  assert.equal(isTermux({ PREFIX: TERMUX_PREFIX }), true);
  assert.equal(isTermux({ TERMUX_VERSION: '0.118' }), true);

  assert.equal(parseBoolean(undefined, true), true);
  assert.equal(parseBoolean('false', true), false);
  assert.equal(parseBoolean('YES', false), true);
  assert.equal(parseBoolean('invalid', true), true);
});

test('wake lock is acquired once and released once in Termux', () => {
  const calls = [];
  const messages = [];
  const manager = createWakeLockManager({
    env: { PREFIX: TERMUX_PREFIX },
    runCommand: (command) => calls.push(command),
    onLog: (level, message) => messages.push(`${level}:${message}`),
  });

  assert.equal(manager.acquire(), true);
  assert.equal(manager.acquire(), true);
  assert.equal(manager.isHeld(), true);
  assert.deepEqual(calls, ['termux-wake-lock']);

  assert.equal(manager.release(), true);
  assert.equal(manager.release(), false);
  assert.equal(manager.isHeld(), false);
  assert.deepEqual(calls, ['termux-wake-lock', 'termux-wake-unlock']);
  assert.ok(messages.some((message) => message.startsWith('info:Termux wake lock acquired')));
});

test('wake lock is skipped outside Termux or when disabled', () => {
  const calls = [];
  const outside = createWakeLockManager({
    env: {},
    runCommand: (command) => calls.push(command),
  });
  assert.equal(outside.acquire(), false);
  assert.equal(outside.isHeld(), false);

  const disabled = createWakeLockManager({
    env: { PREFIX: TERMUX_PREFIX, TERMUX_WAKE_LOCK: 'false' },
    runCommand: (command) => calls.push(command),
  });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.acquire(), false);
  assert.deepEqual(calls, []);
});

test('wake lock failure is logged and can be retried', () => {
  const messages = [];
  let attempts = 0;
  const manager = createWakeLockManager({
    env: { PREFIX: TERMUX_PREFIX },
    runCommand: () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('termux-api unavailable');
        err.code = 'ENOENT';
        throw err;
      }
    },
    onLog: (level, message) => messages.push(`${level}:${message}`),
  });

  assert.equal(manager.acquire(), false);
  assert.equal(manager.isHeld(), false);
  assert.ok(messages.some((message) => message.startsWith('warn:could not acquire')));
  assert.equal(manager.acquire(), true);
  assert.equal(manager.isHeld(), true);
});

test('boot wrapper is executable and references the repository boot script', () => {
  const home = tmpDir();
  const dataDir = path.join(home, 'data');
  try {
    const result = installBootHook({
      root: '/srv/proxy server',
      home,
      dataDir,
      envTemplate: '',
      bashPath: '/bin/bash',
    });

    assert.equal(result.bootScript, bootScriptPath(home));
    assert.equal(fs.statSync(result.bootScript).mode & 0o777, 0o700);
    const content = fs.readFileSync(result.bootScript, 'utf8');
    assert.match(content, /^#!\/bin\/bash\n/);
    assert.ok(content.includes(BOOT_MARKER));
    assert.ok(content.includes(`exec '/srv/proxy server/scripts/termux-boot.sh' "$@"`));

    const wrapper = renderBootWrapper({ root: '/a/b', bashPath: '/bin/bash' });
    assert.ok(wrapper.includes(`exec '/a/b/scripts/termux-boot.sh' "$@"`));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('installer preserves unmanaged hooks unless forced and can uninstall', () => {
  const home = tmpDir();
  const dataDir = path.join(home, 'data');
  const template = path.join(home, 'platform.env.example');
  fs.writeFileSync(template, '# template\n', 'utf8');
  try {
    const file = bootScriptPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\necho custom\n', 'utf8');

    assert.throws(
      () => installBootHook({ root: '/repo', home, dataDir, envTemplate: template, bashPath: '/bin/bash' }),
      /not managed by this installer/
    );

    const result = installBootHook({
      root: '/repo',
      home,
      dataDir,
      envTemplate: template,
      bashPath: '/bin/bash',
      force: true,
    });
    assert.equal(result.envCreated, true);
    assert.equal(fs.statSync(result.envFile).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(result.envFile, 'utf8'), '# template\n');
    assert.ok(fs.readFileSync(file, 'utf8').includes(BOOT_MARKER));

    assert.equal(uninstallBootHook({ home }).removed, true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(uninstallBootHook({ home }).removed, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
