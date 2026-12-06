'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ConnectionRegistry } = require('../../src/proxy/registry');

test('registry tracks live bytes, totals, per-protocol/user data and bandwidth', () => {
  let now = 1_000;
  const registry = new ConnectionRegistry({ now: () => now });

  const httpSocket = { bytesRead: 100, bytesWritten: 200 };
  const socksSocket = { bytesRead: 10, bytesWritten: 20 };

  const httpId = registry.add({
    protocol: 'http',
    user: 'phone',
    clientIp: '127.0.0.1',
    destHost: 'example.com',
    destPort: 80,
    clientSocket: httpSocket,
  });
  registry.add({
    protocol: 'socks5',
    user: 'phone',
    clientIp: '127.0.0.1',
    destHost: 'example.net',
    destPort: 443,
    clientSocket: socksSocket,
  });

  let snapshot = registry.snapshot({ limit: 10 });
  assert.equal(snapshot.count, 2);
  assert.equal(snapshot.totalSeen, 2);
  assert.equal(snapshot.peakConnections, 2);
  assert.equal(snapshot.byProtocol.http, 1);
  assert.equal(snapshot.byProtocol.socks5, 1);
  assert.deepEqual(snapshot.protocols.http, {
    connections: 1,
    bytesUp: 0,
    bytesDown: 0,
  });
  assert.deepEqual(snapshot.byUser.phone, {
    connections: 2,
    bytesUp: 0,
    bytesDown: 0,
  });
  assert.equal(snapshot.totals.bytesUp, 0);
  assert.equal(snapshot.totals.bytesDown, 0);
  assert.deepEqual(snapshot.totals.byProtocol.http, {
    connections: 1,
    bytesUp: 0,
    bytesDown: 0,
  });
  assert.deepEqual(snapshot.totals.byUser.phone, {
    connections: 2,
    bytesUp: 0,
    bytesDown: 0,
  });
  assert.equal(snapshot.bandwidth.upBps, 0);
  assert.equal(snapshot.bandwidth.downBps, 0);

  now = 2_000;
  httpSocket.bytesRead = 600;
  httpSocket.bytesWritten = 700;
  socksSocket.bytesRead = 110;
  socksSocket.bytesWritten = 120;

  snapshot = registry.snapshot({ limit: 10 });
  assert.equal(snapshot.totals.bytesUp, 600);
  assert.equal(snapshot.totals.bytesDown, 600);
  assert.equal(snapshot.bandwidth.upBps, 600);
  assert.equal(snapshot.bandwidth.downBps, 600);
  assert.equal(snapshot.bandwidth.windowMs, 1_000);
  assert.equal(snapshot.history.length, 1);
  assert.deepEqual(snapshot.protocols.http, {
    connections: 1,
    bytesUp: 500,
    bytesDown: 500,
  });
  assert.deepEqual(snapshot.protocols.socks5, {
    connections: 1,
    bytesUp: 100,
    bytesDown: 100,
  });

  registry.remove(httpId);
  now = 3_000;
  snapshot = registry.snapshot({ limit: 10 });
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.totals.bytesUp, 600);
  assert.equal(snapshot.totals.bytesDown, 600);
  assert.equal(snapshot.totals.completedBytesUp, 500);
  assert.equal(snapshot.totals.completedBytesDown, 500);
  assert.deepEqual(snapshot.totals.byProtocol.http, {
    connections: 1,
    bytesUp: 500,
    bytesDown: 500,
  });
  assert.deepEqual(snapshot.totals.byUser.phone, {
    connections: 2,
    bytesUp: 600,
    bytesDown: 600,
  });
  assert.equal(snapshot.bandwidth.upBps, 0);
  assert.equal(snapshot.bandwidth.downBps, 0);

  registry.remove(httpId);
  snapshot = registry.snapshot({ limit: 10 });
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.totals.completedBytesUp, 500);
});

test('registry accounts for evicted entries and caps bandwidth history', () => {
  let now = 100;
  const registry = new ConnectionRegistry({ maxEntries: 1, maxHistory: 2, now: () => now });
  const firstSocket = { bytesRead: 0, bytesWritten: 0 };
  const secondSocket = { bytesRead: 0, bytesWritten: 0 };

  registry.add({ protocol: 'http', clientSocket: firstSocket });
  firstSocket.bytesRead = 10;
  firstSocket.bytesWritten = 20;
  registry.add({ protocol: 'http', clientSocket: secondSocket });
  secondSocket.bytesRead = 30;
  secondSocket.bytesWritten = 40;

  let snapshot = registry.snapshot();
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.totalSeen, 2);
  assert.equal(snapshot.totals.completedBytesUp, 10);
  assert.equal(snapshot.totals.completedBytesDown, 20);
  assert.equal(snapshot.totals.bytesUp, 40);
  assert.equal(snapshot.totals.bytesDown, 60);

  for (let i = 1; i <= 4; i += 1) {
    now += 1_000;
    registry.snapshot();
  }
  now = 4_200;
  snapshot = registry.snapshot();
  assert.equal(snapshot.history.length, 2);
  assert.deepEqual(snapshot.history.map((sample) => sample.ts), [4_100, 4_200]);
});
