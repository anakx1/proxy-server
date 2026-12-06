'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');

const { openDatabase, closeDatabase, migrate } = require('../../src/db/connection');
const { ControlIpcServer, ProxyIpcClient } = require('../../src/control/ipc');
const { createControlServer } = require('../../src/control/server');
const { BackupManager } = require('../../src/control/backups');
const { insertTrafficSample } = require('../../src/db/repositories/traffic');
const { getCsrfSecret } = require('../../src/auth/csrf');
const { ensureSetupToken } = require('../../src/auth/setup');
const { buildAuthState } = require('../../src/auth/state');
const { MIGRATIONS_DIR } = require('../../src/shared/constants');
const { tmpDir, rmrf, waitFor, testConfig } = require('../helpers');

function cookieFrom(response) {
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  return cookies.map((value) => value.split(';')[0]).join('; ');
}

async function jsonFetch(url, { method = 'GET', cookie, csrf, body } = {}) {
  const headers = { accept: 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (csrf) headers['x-csrf-token'] = csrf;
  if (body !== undefined) headers['content-type'] = 'application/json';

  const response = await fetch(url, {
    method,
    headers,
    redirect: 'manual',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  return { response, data };
}

test('setup, login, sessions, CSRF, user CRUD and auth-state IPC', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));

  const socketPath = path.join(dir, 'control.sock');
  const tokenPath = path.join(dir, 'control.token');
  const db = openDatabase(path.join(dir, 'proxy.db'));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });
  const csrfSecret = getCsrfSecret(db);
  const backupManager = new BackupManager({
    db,
    directory: path.join(dir, 'backups'),
    retentionDays: 30,
  });

  const ipc = new ControlIpcServer({
    socketPath,
    tokenPath,
    getAuthState: () => buildAuthState(db),
  });
  await ipc.start();

  const control = createControlServer({
    config: testConfig(),
    db,
    ipc,
    csrfSecret,
    backupManager,
  });
  const address = await control.start();
  const base = `http://127.0.0.1:${address.port}`;

  let client;
  t.after(async () => {
    if (client) client.stop();
    await control.stop();
    await ipc.stop();
    closeDatabase(db);
  });

  // --- public surface -------------------------------------------------------
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');

  const anonymousStatus = await jsonFetch(`${base}/api/status`);
  assert.equal(anonymousStatus.response.status, 401);

  const anonymousMonitor = await jsonFetch(`${base}/api/monitor`);
  assert.equal(anonymousMonitor.response.status, 401);

  const anonymousAnalytics = await jsonFetch(`${base}/api/analytics`);
  assert.equal(anonymousAnalytics.response.status, 401);

  const anonymousBackups = await jsonFetch(`${base}/api/backups`);
  assert.equal(anonymousBackups.response.status, 401);

  const root = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/setup');

  const setupStatus = await jsonFetch(`${base}/api/setup/status`);
  assert.equal(setupStatus.response.status, 200);
  assert.equal(setupStatus.data.required, true);

  // --- first-run setup ------------------------------------------------------
  const setup = ensureSetupToken(db);
  assert.ok(setup.token);

  const setupResult = await jsonFetch(`${base}/api/setup`, {
    method: 'POST',
    body: { token: setup.token, username: 'admin', password: 'correct-horse-battery' },
  });
  assert.equal(setupResult.response.status, 201);
  assert.equal(setupResult.data.user.username, 'admin');
  assert.ok(setupResult.data.csrfToken);

  let cookie = cookieFrom(setupResult.response);
  assert.match(cookie, /ppp_sid=/);
  let csrf = setupResult.data.csrfToken;

  const setupDone = await jsonFetch(`${base}/api/setup/status`);
  assert.equal(setupDone.data.required, false);

  const sessionInfo = await jsonFetch(`${base}/api/auth/session`, { cookie });
  assert.equal(sessionInfo.response.status, 200);
  assert.equal(sessionInfo.data.user.username, 'admin');
  assert.equal(sessionInfo.data.csrfToken, csrf);

  // Setup cannot be replayed.
  const replay = await jsonFetch(`${base}/api/setup`, {
    method: 'POST',
    body: { token: setup.token, username: 'other', password: 'another-password-1' },
  });
  assert.equal(replay.response.status, 409);

  // --- admin API ------------------------------------------------------------
  const status = await jsonFetch(`${base}/api/status`, { cookie });
  assert.equal(status.response.status, 200);
  assert.equal(status.data.phase, 9);
  assert.equal(status.data.admin.username, 'admin');
  assert.equal(status.data.auth.users, 0);
  assert.equal(status.data.auth.setupRequired, false);
  assert.equal(status.data.security.tls.enabled, false);
  assert.equal(status.data.security.tls.remote, false);
  assert.equal(status.data.security.client.secure, false);

  insertTrafficSample(db, {
    ts: Date.now() - 30_000,
    deltaUp: 1_000,
    deltaDown: 2_000,
    deltaConnections: 2,
    activeConnections: 1,
    peakConnections: 2,
    totalSeen: 2,
    deltaByProtocol: { http: { connections: 2, bytesUp: 1_000, bytesDown: 2_000 } },
    deltaByUser: { phone: { connections: 2, bytesUp: 1_000, bytesDown: 2_000 } },
  });
  const analytics = await jsonFetch(`${base}/api/analytics?range=1h`, { cookie });
  assert.equal(analytics.response.status, 200);
  assert.equal(analytics.data.range, '1h');
  assert.equal(analytics.data.sampleCount, 1);
  assert.equal(analytics.data.totals.bytesUp, 1_000);
  assert.equal(analytics.data.totals.bytesDown, 2_000);
  assert.equal(analytics.data.byUser[0].name, 'phone');

  const badAnalytics = await jsonFetch(`${base}/api/analytics?range=forever`, { cookie });
  assert.equal(badAnalytics.response.status, 400);

  const initialBackups = await jsonFetch(`${base}/api/backups`, { cookie });
  assert.equal(initialBackups.response.status, 200);
  assert.equal(initialBackups.data.count, 0);
  assert.deepEqual(initialBackups.data.backups, []);

  const createdBackup = await jsonFetch(`${base}/api/backups`, {
    method: 'POST',
    cookie,
    csrf,
  });
  assert.equal(createdBackup.response.status, 201);
  assert.equal(createdBackup.data.backup.reason, 'manual');
  assert.ok(createdBackup.data.backup.sizeBytes > 0);

  const listedBackups = await jsonFetch(`${base}/api/backups`, { cookie });
  assert.equal(listedBackups.data.count, 1);
  assert.equal(listedBackups.data.backups[0].id, createdBackup.data.backup.id);

  const download = await fetch(
    `${base}/api/backups/${createdBackup.data.backup.id}/download`,
    { headers: { cookie } }
  );
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') || '', /attachment/);
  assert.ok((await download.arrayBuffer()).byteLength > 0);

  const deletedBackup = await jsonFetch(
    `${base}/api/backups/${createdBackup.data.backup.id}`,
    { method: 'DELETE', cookie, csrf }
  );
  assert.equal(deletedBackup.response.status, 204);

  const initialUsers = await jsonFetch(`${base}/api/users`, { cookie });
  assert.equal(initialUsers.response.status, 200);
  assert.deepEqual(initialUsers.data.users, []);

  const noCsrf = await jsonFetch(`${base}/api/users`, {
    method: 'POST',
    cookie,
    body: { username: 'phone', note: 'test device' },
  });
  assert.equal(noCsrf.response.status, 403);

  const created = await jsonFetch(`${base}/api/users`, {
    method: 'POST',
    cookie,
    csrf,
    body: { username: 'Phone', note: 'test device' },
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.data.user.username, 'phone');
  assert.equal(created.data.user.enabled, true);
  assert.ok(created.data.token.startsWith('ppp_'));

  const listed = await jsonFetch(`${base}/api/users`, { cookie });
  assert.equal(listed.data.users.length, 1);

  const updatedNote = await jsonFetch(`${base}/api/users/1`, {
    method: 'PATCH',
    cookie,
    csrf,
    body: { note: 'edited from the dashboard' },
  });
  assert.equal(updatedNote.response.status, 200);
  assert.equal(updatedNote.data.user.note, 'edited from the dashboard');

  // --- IPC pushes the new auth snapshot and live monitoring -----------------
  let authState = null;
  const monitorSnapshot = {
    ts: Date.now(),
    registry: {
      count: 1,
      byProtocol: { http: 1 },
      protocols: { http: { connections: 1, bytesUp: 1234, bytesDown: 5678 } },
      byUser: { phone: { connections: 1, bytesUp: 1234, bytesDown: 5678 } },
      totalSeen: 1,
      peakConnections: 1,
      startedAt: Date.now() - 1000,
      totals: {
        bytesUp: 1234,
        bytesDown: 5678,
        completedBytesUp: 0,
        completedBytesDown: 0,
        connections: 1,
      },
      bandwidth: { upBps: 100, downBps: 200, windowMs: 1000, sampledAt: Date.now() },
      history: [{ ts: Date.now(), upBps: 100, downBps: 200, connections: 1 }],
      entries: [
        {
          id: 1,
          protocol: 'http',
          user: 'phone',
          clientIp: '127.0.0.1',
          destHost: 'example.com',
          destPort: 80,
          startedAt: Date.now() - 1000,
          durationMs: 1000,
          bytesUp: 1234,
          bytesDown: 5678,
        },
      ],
    },
    services: { http: 'online', socks5: 'disabled' },
    limits: { activeConnections: 0 },
    health: { code: 'ok' },
  };
  client = new ProxyIpcClient({
    socketPath,
    tokenPath,
    intervalMs: 50,
    getSnapshot: () => monitorSnapshot,
    onAuthState: (state) => {
      authState = state;
    },
  });
  client.start();

  await waitFor(() => ipc.getStatus().connected);
  await waitFor(() => authState && authState.revision >= 1);
  await waitFor(() => ipc.getStatus().snapshot?.registry?.entries?.length === 1);

  const monitor = await jsonFetch(`${base}/api/monitor`, { cookie });
  assert.equal(monitor.response.status, 200);
  assert.equal(monitor.data.connected, true);
  assert.equal(monitor.data.connections, 1);
  assert.equal(monitor.data.bandwidth.downBps, 200);
  assert.equal(monitor.data.protocols.http.bytesDown, 5678);
  assert.equal(monitor.data.entries[0].destHost, 'example.com');
  assert.equal(monitor.data.entries[0].bytesDown, 5678);

  const statusWithTraffic = await jsonFetch(`${base}/api/status`, { cookie });
  assert.equal(statusWithTraffic.response.status, 200);
  assert.equal(statusWithTraffic.data.proxy.bandwidth.downBps, 200);
  assert.equal(statusWithTraffic.data.proxy.totals.bytesDown, 5678);

  assert.equal(authState.required, true);
  assert.equal(authState.users.length, 1);
  assert.equal(authState.users[0].username, 'phone');
  assert.match(authState.users[0].tokenHash, /^[0-9a-f]{64}$/);

  const ping = await ipc.command('ping');
  assert.equal(ping.ok, true);

  // Rotating the token bumps the revision and pushes a new snapshot.
  const rotated = await jsonFetch(`${base}/api/users/1/rotate-token`, {
    method: 'POST',
    cookie,
    csrf,
  });
  assert.equal(rotated.response.status, 200);
  assert.notEqual(rotated.data.token, created.data.token);

  await waitFor(() => authState.revision >= 2);
  assert.equal(authState.users[0].tokenHash, require('../../src/auth/tokens').hashToken(rotated.data.token));

  // --- page + audit ---------------------------------------------------------
  const dashboard = await fetch(`${base}/`, { headers: { cookie } });
  assert.equal(dashboard.status, 200);
  const dashboardHtml = await dashboard.text();
  assert.match(dashboardHtml, /Personal Proxy Platform/);
  assert.match(dashboardHtml, /id="view-overview"/);
  assert.match(dashboardHtml, /id="view-analytics"/);
  assert.match(dashboardHtml, /id="view-backups"/);
  assert.match(dashboardHtml, /data-view-link="users"/);

  const audit = await jsonFetch(`${base}/api/audit?limit=20`, { cookie });
  assert.equal(audit.response.status, 200);
  const actions = audit.data.entries.map((entry) => entry.action);
  for (const action of [
    'admin.setup',
    'backup.create',
    'backup.delete',
    'user.create',
    'user.rotate_token',
  ]) {
    assert.ok(actions.includes(action), `missing audit action ${action}`);
  }

  // --- logout and re-login --------------------------------------------------
  const logout = await jsonFetch(`${base}/api/auth/logout`, { method: 'POST', cookie, csrf });
  assert.equal(logout.response.status, 200);

  const afterLogout = await jsonFetch(`${base}/api/status`, { cookie });
  assert.equal(afterLogout.response.status, 401);

  const login = await jsonFetch(`${base}/api/auth/login`, {
    method: 'POST',
    body: { username: 'admin', password: 'correct-horse-battery' },
  });
  assert.equal(login.response.status, 200);
  cookie = cookieFrom(login.response);
  csrf = login.data.csrfToken;

  const afterLogin = await jsonFetch(`${base}/api/status`, { cookie });
  assert.equal(afterLogin.response.status, 200);
});

test('rejects IPC clients with a bad token', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));

  const socketPath = path.join(dir, 'control.sock');
  const tokenPath = path.join(dir, 'control.token');
  const ipc = new ControlIpcServer({ socketPath, tokenPath });
  await ipc.start();
  t.after(() => ipc.stop());

  const socket = net.connect(socketPath);
  await new Promise((resolve) => socket.once('connect', resolve));
  socket.write(`${JSON.stringify({ v: 1, type: 'auth', token: 'wrong-token' })}\n`);

  await new Promise((resolve) => socket.once('close', resolve));
  assert.equal(ipc.getStatus().connected, false);
});
