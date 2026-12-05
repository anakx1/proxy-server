'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');

const { openDatabase, closeDatabase, migrate } = require('../../src/db/connection');
const { ControlIpcServer, ProxyIpcClient } = require('../../src/control/ipc');
const { createControlServer } = require('../../src/control/server');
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

  const ipc = new ControlIpcServer({
    socketPath,
    tokenPath,
    getAuthState: () => buildAuthState(db),
  });
  await ipc.start();

  const control = createControlServer({ config: testConfig(), db, ipc, csrfSecret });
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
  assert.equal(status.data.phase, 3);
  assert.equal(status.data.admin.username, 'admin');
  assert.equal(status.data.auth.users, 0);
  assert.equal(status.data.auth.setupRequired, false);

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

  // --- IPC pushes the new auth snapshot ------------------------------------
  let authState = null;
  client = new ProxyIpcClient({
    socketPath,
    tokenPath,
    intervalMs: 50,
    getSnapshot: () => ({ registry: { count: 0, byProtocol: {}, totalSeen: 0, entries: [] } }),
    onAuthState: (state) => {
      authState = state;
    },
  });
  client.start();

  await waitFor(() => ipc.getStatus().connected);
  await waitFor(() => authState && authState.revision >= 1);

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
  assert.match(await dashboard.text(), /Personal Proxy Platform/);

  const audit = await jsonFetch(`${base}/api/audit?limit=20`, { cookie });
  assert.equal(audit.response.status, 200);
  const actions = audit.data.entries.map((entry) => entry.action);
  for (const action of ['admin.setup', 'user.create', 'user.rotate_token']) {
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
