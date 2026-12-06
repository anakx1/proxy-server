'use strict';

function asNumber(value) {
  return Math.max(0, Number(value) || 0);
}

function parseUsageMap(value) {
  if (!value) return {};
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

  const out = {};
  for (const [name, usage] of Object.entries(parsed)) {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) continue;
    out[name] = {
      connections: asNumber(usage.connections),
      bytesUp: asNumber(usage.bytesUp),
      bytesDown: asNumber(usage.bytesDown),
    };
  }
  return out;
}

function insertTrafficSample(
  db,
  {
    ts = Date.now(),
    proxyStartedAt = null,
    bytesUp = 0,
    bytesDown = 0,
    deltaUp = 0,
    deltaDown = 0,
    deltaConnections = 0,
    activeConnections = 0,
    peakConnections = 0,
    totalSeen = 0,
    deltaByProtocol = {},
    deltaByUser = {},
    byProtocol = {},
    byUser = {},
  } = {}
) {
  const result = db
    .prepare(
      `INSERT INTO traffic_samples
        (ts, proxy_started_at, bytes_up, bytes_down, delta_up, delta_down,
         delta_connections, active_connections, peak_connections, total_seen,
         delta_by_protocol_json, delta_by_user_json,
         cumulative_by_protocol_json, cumulative_by_user_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Number(ts),
      proxyStartedAt === null || proxyStartedAt === undefined ? null : Number(proxyStartedAt),
      asNumber(bytesUp),
      asNumber(bytesDown),
      asNumber(deltaUp),
      asNumber(deltaDown),
      asNumber(deltaConnections),
      asNumber(activeConnections),
      asNumber(peakConnections),
      asNumber(totalSeen),
      JSON.stringify(compactUsageMap(deltaByProtocol)),
      JSON.stringify(compactUsageMap(deltaByUser)),
      JSON.stringify(compactUsageMap(byProtocol)),
      JSON.stringify(compactUsageMap(byUser))
    );

  return Number(result.lastInsertRowid);
}

function latestTrafficSample(db) {
  const row = db
    .prepare('SELECT * FROM traffic_samples ORDER BY id DESC LIMIT 1')
    .get();
  if (!row) return null;

  return {
    id: row.id,
    ts: row.ts,
    proxyStartedAt: row.proxy_started_at,
    bytesUp: row.bytes_up,
    bytesDown: row.bytes_down,
    totalSeen: row.total_seen,
    byProtocol: parseUsageMap(row.cumulative_by_protocol_json),
    byUser: parseUsageMap(row.cumulative_by_user_json),
  };
}

function compactUsageMap(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [name, usage] of Object.entries(input)) {
    if (!usage || typeof usage !== 'object') continue;
    const connections = asNumber(usage.connections);
    const bytesUp = asNumber(usage.bytesUp);
    const bytesDown = asNumber(usage.bytesDown);
    if (connections || bytesUp || bytesDown) {
      out[name] = { connections, bytesUp, bytesDown };
    }
  }
  return out;
}

function pruneTrafficSamples(db, cutoff) {
  const result = db.prepare('DELETE FROM traffic_samples WHERE ts < ?').run(Number(cutoff));
  return Number(result.changes || 0);
}

/**
 * Aggregate stored deltas into a compact analytics response. Only deltas are
 * summed; cumulative counters are retained separately for diagnostics and
 * proxy-restart detection.
 */
function getAnalytics(db, { from, to, bucketMs }) {
  const rows = db
    .prepare(
      `SELECT ts, delta_up, delta_down, delta_connections, active_connections,
              peak_connections, delta_by_protocol_json, delta_by_user_json
       FROM traffic_samples
       WHERE ts >= ? AND ts < ?
       ORDER BY ts`
    )
    .all(Number(from), Number(to));

  const bucketSize = Math.max(1, Number(bucketMs) || 60 * 60 * 1000);
  const buckets = new Map();
  const byProtocol = new Map();
  const byUser = new Map();
  let bytesUp = 0;
  let bytesDown = 0;
  let connections = 0;
  let peakActive = 0;
  let peakConnections = 0;
  let firstSampleAt = null;
  let lastSampleAt = null;

  for (const row of rows) {
    const ts = Number(row.ts) || 0;
    const up = asNumber(row.delta_up);
    const down = asNumber(row.delta_down);
    const newConnections = asNumber(row.delta_connections);
    const active = asNumber(row.active_connections);
    const peak = asNumber(row.peak_connections);

    bytesUp += up;
    bytesDown += down;
    connections += newConnections;
    peakActive = Math.max(peakActive, active);
    peakConnections = Math.max(peakConnections, peak);
    if (firstSampleAt === null) firstSampleAt = ts;
    lastSampleAt = ts;

    const bucketTs = Math.floor(ts / bucketSize) * bucketSize;
    const bucket = buckets.get(bucketTs) || {
      ts: bucketTs,
      bytesUp: 0,
      bytesDown: 0,
      connections: 0,
      activeConnections: 0,
    };
    bucket.bytesUp += up;
    bucket.bytesDown += down;
    bucket.connections += newConnections;
    bucket.activeConnections = Math.max(bucket.activeConnections, active);
    buckets.set(bucketTs, bucket);

    addUsageMap(byProtocol, parseUsageMap(row.delta_by_protocol_json));
    addUsageMap(byUser, parseUsageMap(row.delta_by_user_json));
  }

  // Fill empty buckets so the chart has a continuous time axis.
  const startBucket = Math.floor(Number(from) / bucketSize) * bucketSize;
  const endBucket = Math.floor((Number(to) - 1) / bucketSize) * bucketSize;
  const series = [];
  for (let ts = startBucket; ts <= endBucket; ts += bucketSize) {
    series.push(
      buckets.get(ts) || {
        ts,
        bytesUp: 0,
        bytesDown: 0,
        connections: 0,
        activeConnections: 0,
      }
    );
  }

  return {
    from: Number(from),
    to: Number(to),
    bucketMs: bucketSize,
    sampleCount: rows.length,
    firstSampleAt,
    lastSampleAt,
    totals: {
      bytesUp,
      bytesDown,
      connections,
      peakActive,
      peakConnections,
    },
    series,
    byProtocol: usageMapToList(byProtocol),
    byUser: usageMapToList(byUser),
  };
}

function addUsageMap(target, source) {
  for (const [name, usage] of Object.entries(source)) {
    const entry = target.get(name) || { connections: 0, bytesUp: 0, bytesDown: 0 };
    entry.connections += usage.connections;
    entry.bytesUp += usage.bytesUp;
    entry.bytesDown += usage.bytesDown;
    target.set(name, entry);
  }
}

function usageMapToList(map) {
  return [...map.entries()]
    .map(([name, usage]) => ({ name, ...usage }))
    .sort((a, b) => b.bytesUp + b.bytesDown - (a.bytesUp + a.bytesDown))
    .slice(0, 50);
}

module.exports = {
  insertTrafficSample,
  latestTrafficSample,
  pruneTrafficSamples,
  getAnalytics,
  parseUsageMap,
};
