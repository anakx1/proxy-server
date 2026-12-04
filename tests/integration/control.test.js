'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { openDatabase, closeDatabase, migrate } = require('../../src/db/connection');
const { ControlIpcServer, ProxyIpcClient } = require('../../src/control/ipc');
const { createControlServer } = require('../../src/control/server');
const { MIGRATIONS_DIR } = require('../../src/shared/constants');
const { tmpDir, rmrf, waitFor, testConfig } = require('../helpers');

test('control plane serves health/status and receives proxy snapshots over IPC', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));

  const socketPath = path.join(dir, 'control.sock');
  const tokenPath = path.join(dir, 'control.token');
  const db = openDatabase(path.join(dir, 'proxy.db'));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });

  const ipc = new ControlIpcServer({ socketPath, tokenPath });
  await ipc.start();

  const control = createControlServer({ config: testConfig(), db, ipc });
  const address = await control.start();

  let client;
  t.after(async () => {
    if (client) client.stop();
    await control.stop();
    await ipc.stop();
    closeDatabase(db);
  });

  const base = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');

  const before = await (await fetch(`${base}/api/status`)).json();
  assert.equal(before.proxy.connected, false);
  assert.equal(before.db.ok, true);
  assert.equal(before.phase, 1);

  client = new ProxyIpcClient({
    socketPath,
    tokenPath,
    intervalMs: 50,
    getSnapshot: () => ({
      registry: { count: 0, byProtocol: {}, totalSeen: 0, entries: [] },
      health: { pid: process.pid, uptimeSec: 1 },
    }),
  });
  client.start();

  await waitFor(() => ipc.getStatus().connected);

  const ping = await ipc.command('ping');
  assert.equal(ping.ok, true);

  await waitFor(async () => {
    const status = await (await fetch(`${base}/api/status`)).json();
    return status.proxy.connected && status.proxy.fresh;
  });

  const after = await (await fetch(`${base}/api/status`)).json();
  assert.equal(after.proxy.connected, true);
  assert.equal(after.proxy.connections, 0);

  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Personal Proxy Platform/);
});

test('rejects IPC clients with a bad token', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));

  const socketPath = path.join(dir, 'control.sock');
  const tokenPath = path.join(dir, 'control.token');
  const ipc = new ControlIpcServer({ socketPath, tokenPath });
  await ipc.start();
  t.after(() => ipc.stop());

  const net = require('node:net');
  const socket = net.connect(socketPath);
  await new Promise((resolve) => socket.once('connect', resolve));
  socket.write(`${JSON.stringify({ v: 1, type: 'auth', token: 'wrong-token' })}\n`);

  await new Promise((resolve) => socket.once('close', resolve));
  assert.equal(ipc.getStatus().connected, false);
});
