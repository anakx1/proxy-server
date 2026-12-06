'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { openDatabase, closeDatabase, migrate } = require('../../src/db/connection');
const { TrafficHistory } = require('../../src/control/history');
const {
  getAnalytics,
  insertTrafficSample,
  pruneTrafficSamples,
} = require('../../src/db/repositories/traffic');
const { pruneHistoricalData } = require('../../src/control/maintenance');
const { MIGRATIONS_DIR } = require('../../src/shared/constants');
const { tmpDir, rmrf } = require('../helpers');

function snapshot({ startedAt, bytesUp, bytesDown, totalSeen, count = 1, user = 'phone' }) {
  return {
    connected: true,
    snapshot: {
      registry: {
        count,
        totalSeen,
        peakConnections: Math.max(count, 3),
        startedAt,
        totals: {
          bytesUp,
          bytesDown,
          byProtocol: {
            http: { connections: totalSeen, bytesUp, bytesDown },
          },
          byUser: {
            [user]: { connections: totalSeen, bytesUp, bytesDown },
          },
        },
      },
    },
  };
}

test('traffic history stores deltas, detects proxy restarts and aggregates ranges', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });

  let now = 10_000;
  let status = snapshot({
    startedAt: 1_000,
    bytesUp: 1_000,
    bytesDown: 2_000,
    totalSeen: 10,
  });
  const history = new TrafficHistory({
    db,
    ipc: { getStatus: () => status },
    now: () => now,
  });

  const first = history.sample();
  assert.ok(first.id > 0);
  assert.equal(first.deltaUp, 1_000);
  assert.equal(first.deltaDown, 2_000);
  assert.equal(first.deltaConnections, 10);
  assert.deepEqual(first.deltaByUser.phone, {
    connections: 10,
    bytesUp: 1_000,
    bytesDown: 2_000,
  });

  now = 70_000;
  status = snapshot({
    startedAt: 1_000,
    bytesUp: 1_500,
    bytesDown: 3_000,
    totalSeen: 12,
    count: 2,
  });
  const second = history.sample();
  assert.equal(second.deltaUp, 500);
  assert.equal(second.deltaDown, 1_000);
  assert.equal(second.deltaConnections, 2);

  // A new proxyd run must not generate a negative delta.
  now = 90_000;
  status = snapshot({
    startedAt: 2_000,
    bytesUp: 300,
    bytesDown: 400,
    totalSeen: 1,
  });
  const restarted = history.sample();
  assert.equal(restarted.deltaUp, 300);
  assert.equal(restarted.deltaDown, 400);
  assert.equal(restarted.deltaConnections, 1);

  const analytics = getAnalytics(db, { from: 0, to: 100_000, bucketMs: 60_000 });
  assert.equal(analytics.sampleCount, 3);
  assert.equal(analytics.totals.bytesUp, 1_800);
  assert.equal(analytics.totals.bytesDown, 3_400);
  assert.equal(analytics.totals.connections, 13);
  assert.equal(analytics.totals.peakActive, 2);
  assert.equal(analytics.byUser[0].name, 'phone');
  assert.equal(analytics.byUser[0].bytesUp, 1_800);
  assert.equal(analytics.byProtocol[0].name, 'http');
  assert.equal(analytics.series.length, 2);
  assert.equal(analytics.series[0].bytesUp, 1_000);
  assert.equal(analytics.series[1].bytesUp, 800);
});

test('traffic history resumes from persisted counters after controld restart', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });

  let now = 10_000;
  let status = snapshot({
    startedAt: 1_000,
    bytesUp: 1_000,
    bytesDown: 2_000,
    totalSeen: 10,
  });
  const first = new TrafficHistory({
    db,
    ipc: { getStatus: () => status },
    now: () => now,
  });
  assert.equal(first.sample().deltaUp, 1_000);

  // Simulate controld restarting while proxyd keeps the same run and counters.
  now = 20_000;
  status = snapshot({
    startedAt: 1_000,
    bytesUp: 1_500,
    bytesDown: 2_600,
    totalSeen: 12,
    count: 2,
  });
  const restarted = new TrafficHistory({
    db,
    ipc: { getStatus: () => status },
    now: () => now,
  });
  const resumed = restarted.sample();
  assert.equal(resumed.deltaUp, 500);
  assert.equal(resumed.deltaDown, 600);
  assert.equal(resumed.deltaConnections, 2);
  assert.deepEqual(resumed.deltaByUser.phone, {
    connections: 2,
    bytesUp: 500,
    bytesDown: 600,
  });

  const analytics = getAnalytics(db, { from: 0, to: 30_000, bucketMs: 60_000 });
  assert.equal(analytics.sampleCount, 2);
  assert.equal(analytics.totals.bytesUp, 1_500);
  assert.equal(analytics.totals.bytesDown, 2_600);
  assert.equal(analytics.totals.connections, 12);
});

test('history and audit retention prune old rows', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const db = openDatabase(path.join(dir, 'proxy.db'));
  t.after(() => closeDatabase(db));
  migrate(db, { migrationsDir: MIGRATIONS_DIR });

  const now = 10 * 24 * 60 * 60 * 1000;
  insertTrafficSample(db, { ts: now - 40 * 24 * 60 * 60 * 1000, deltaUp: 1 });
  insertTrafficSample(db, { ts: now - 1_000, deltaUp: 2 });
  db.prepare(
    `INSERT INTO audit_log (ts, actor_type, action) VALUES (?, 'system', 'old')`
  ).run(now - 100 * 24 * 60 * 60 * 1000);
  db.prepare(
    `INSERT INTO audit_log (ts, actor_type, action) VALUES (?, 'system', 'new')`
  ).run(now - 1_000);

  const result = pruneHistoricalData(db, {
    trafficRetentionDays: 30,
    auditRetentionDays: 90,
    now,
  });
  assert.equal(result.trafficSamplesDeleted, 1);
  assert.equal(result.auditEntriesDeleted, 1);

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM traffic_samples').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count, 1);
  assert.equal(pruneTrafficSamples(db, now), 1);
});
