'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const https = require('node:https');

const { openDatabase, closeDatabase, migrate } = require('../../src/db/connection');
const { createControlServer } = require('../../src/control/server');
const { writeSelfSignedCertificate } = require('../../src/control/tls');
const { getCsrfSecret } = require('../../src/auth/csrf');
const { ensureSetupToken } = require('../../src/auth/setup');
const { LoginThrottle } = require('../../src/auth/throttle');
const { listAudit } = require('../../src/db/repositories/audit');
const { MIGRATIONS_DIR } = require('../../src/shared/constants');
const { tmpDir, rmrf, testConfig } = require('../helpers');

function request(url, { method = 'GET', headers = {}, body } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const requestHeaders = { ...headers };
    if (payload) {
      requestHeaders['content-type'] = 'application/json';
      requestHeaders['content-length'] = String(payload.length);
    }
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: requestHeaders,
        rejectUnauthorized: false,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            /* plain-text response */
          }
          resolve({ status: response.statusCode, headers: response.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function cookieFrom(response) {
  const cookies = Array.isArray(response.headers['set-cookie'])
    ? response.headers['set-cookie']
    : [];
  return cookies.map((value) => value.split(';')[0]).join('; ');
}

test('dashboard TLS terminates HTTPS, sets security headers and uses secure cookies', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const written = writeSelfSignedCertificate({
    directory: path.join(dir, 'tls'),
    commonName: 'localhost',
    hosts: ['localhost'],
    ips: ['127.0.0.1'],
  });

  const db = openDatabase(path.join(dir, 'proxy.db'));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });
  const csrfSecret = getCsrfSecret(db);
  const throttle = new LoginThrottle({ maxIpFailures: 2, maxUserFailures: 99 });
  const control = createControlServer({
    config: testConfig({
      control: {
        tls: {
          enabled: true,
          certFile: written.certFile,
          keyFile: written.keyFile,
        },
      },
    }),
    db,
    ipc: { getStatus: () => ({ connected: false, fresh: false, snapshot: {} }) },
    csrfSecret,
    throttle,
  });

  const address = await control.start();
  const base = `https://127.0.0.1:${address.port}`;
  t.after(async () => {
    await control.stop();
    closeDatabase(db);
  });

  assert.equal(control.secure, true);

  const health = await request(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(health.json.status, 'ok');
  assert.match(health.headers['strict-transport-security'] || '', /max-age=15552000/);
  assert.match(health.headers['content-security-policy'] || '', /upgrade-insecure-requests/);
  assert.equal(health.headers['x-robots-tag'], 'noindex, nofollow');

  const root = await request(`${base}/`, { headers: { accept: 'text/html' } });
  assert.equal(root.status, 302);
  assert.equal(root.headers.location, '/setup');

  const setupToken = ensureSetupToken(db);
  const setup = await request(`${base}/api/setup`, {
    method: 'POST',
    body: { token: setupToken.token, username: 'admin', password: 'correct-horse-battery' },
  });
  assert.equal(setup.status, 201);
  const cookie = cookieFrom(setup);
  assert.match(cookie, /ppp_sid=/);
  assert.match(setup.headers['set-cookie'][0], /; Secure/);

  const page = await request(`${base}/`, { headers: { cookie, accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-store');

  const status = await request(`${base}/api/status`, { headers: { cookie } });
  assert.equal(status.status, 200);
  assert.equal(status.json.security.tls.enabled, true);
  assert.equal(status.json.security.tls.remote, false);
  assert.equal(status.json.security.client.secure, true);
  assert.equal(status.json.phase, 8);

  const logout = await request(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': setup.json.csrfToken },
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers['set-cookie'][0], /; Secure/);

  const failedLogin = { username: 'admin', password: 'wrong-password' };
  const firstFailure = await request(`${base}/api/auth/login`, {
    method: 'POST',
    body: failedLogin,
  });
  assert.equal(firstFailure.status, 401);
  const secondFailure = await request(`${base}/api/auth/login`, {
    method: 'POST',
    body: failedLogin,
  });
  assert.equal(secondFailure.status, 401);

  const lockEvents = listAudit(db, { limit: 20 }).filter((entry) => entry.action === 'login_locked');
  assert.equal(lockEvents.length, 1);
  assert.ok(lockEvents[0].detail.retryAfterMs > 0);

  const throttled = await request(`${base}/api/auth/login`, {
    method: 'POST',
    body: failedLogin,
  });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers['retry-after']) > 0);
});
