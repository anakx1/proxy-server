'use strict';

/**
 * In-memory registry of live proxy connections and traffic counters.
 *
 * Per-connection entries are removed when a request/tunnel closes, but their
 * byte deltas are folded into process-lifetime totals first. Bandwidth rates
 * are computed from successive snapshots, so proxyd's one-second IPC sampling
 * produces a smooth live view without touching the database.
 */
class ConnectionRegistry {
  constructor({ maxEntries = 2000, maxHistory = 60, now = Date.now } = {}) {
    this.maxEntries = maxEntries;
    this.maxHistory = maxHistory;
    this.now = now;
    this.entries = new Map();
    this.nextId = 1;
    this.totalSeen = 0;
    this.peakConnections = 0;
    this.completedBytesUp = 0;
    this.completedBytesDown = 0;
    this.completedByProtocol = new Map();
    this.completedByUser = new Map();
    this.lastSample = null;
    this.history = [];
    this.startedAt = now();
  }

  add(entry) {
    const id = this.nextId++;
    this.totalSeen += 1;

    const record = {
      id,
      protocol: entry.protocol || 'http',
      user: entry.user || null,
      clientIp: entry.clientIp || null,
      destHost: entry.destHost || null,
      destPort: entry.destPort || null,
      startedAt: this.now(),
      clientSocket: entry.clientSocket || null,
      startBytesRead: safeNumber(entry.clientSocket, 'bytesRead'),
      startBytesWritten: safeNumber(entry.clientSocket, 'bytesWritten'),
    };

    this.entries.set(id, record);
    this.peakConnections = Math.max(this.peakConnections, this.entries.size);

    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.#complete(oldest);
    }

    return id;
  }

  remove(id) {
    return this.#complete(id);
  }

  #complete(id) {
    const record = this.entries.get(id);
    if (!record) return false;

    const bytes = connectionBytes(record);
    this.completedBytesUp += bytes.bytesUp;
    this.completedBytesDown += bytes.bytesDown;
    addUsage(this.completedByProtocol, record.protocol || 'http', bytes);
    addUsage(this.completedByUser, record.user || 'anonymous', bytes);
    this.entries.delete(id);
    return true;
  }

  size() {
    return this.entries.size;
  }

  snapshot({ limit = 100 } = {}) {
    const now = this.now();
    const all = [];
    let activeUp = 0;
    let activeDown = 0;
    const protocols = {};
    const byUser = {};
    const cumulativeProtocols = cloneUsageMap(this.completedByProtocol);
    const cumulativeUsers = cloneUsageMap(this.completedByUser);

    for (const record of this.entries.values()) {
      const bytes = connectionBytes(record);
      activeUp += bytes.bytesUp;
      activeDown += bytes.bytesDown;

      const protocol = record.protocol || 'http';
      const protocolStats = protocols[protocol] || {
        connections: 0,
        bytesUp: 0,
        bytesDown: 0,
      };
      protocolStats.connections += 1;
      protocolStats.bytesUp += bytes.bytesUp;
      protocolStats.bytesDown += bytes.bytesDown;
      protocols[protocol] = protocolStats;

      const user = record.user || 'anonymous';
      const userStats = byUser[user] || { connections: 0, bytesUp: 0, bytesDown: 0 };
      userStats.connections += 1;
      userStats.bytesUp += bytes.bytesUp;
      userStats.bytesDown += bytes.bytesDown;
      byUser[user] = userStats;

      addUsage(cumulativeProtocols, protocol, bytes);
      addUsage(cumulativeUsers, user, bytes);

      all.push({
        id: record.id,
        protocol,
        user: record.user,
        clientIp: record.clientIp,
        destHost: record.destHost,
        destPort: record.destPort,
        startedAt: record.startedAt,
        durationMs: Math.max(0, now - record.startedAt),
        bytesUp: bytes.bytesUp,
        bytesDown: bytes.bytesDown,
      });
    }

    const totalUp = this.completedBytesUp + activeUp;
    const totalDown = this.completedBytesDown + activeDown;
    let upBps = 0;
    let downBps = 0;
    let windowMs = 0;

    if (this.lastSample) {
      windowMs = Math.max(1, now - this.lastSample.ts);
      upBps = Math.max(0, ((totalUp - this.lastSample.bytesUp) * 1000) / windowMs);
      downBps = Math.max(0, ((totalDown - this.lastSample.bytesDown) * 1000) / windowMs);
    }
    this.lastSample = { ts: now, bytesUp: totalUp, bytesDown: totalDown };

    if (windowMs > 0) {
      this.history.push({
        ts: now,
        upBps: Math.round(upBps),
        downBps: Math.round(downBps),
        connections: all.length,
      });
      if (this.history.length > this.maxHistory) {
        this.history.splice(0, this.history.length - this.maxHistory);
      }
    }

    const byProtocol = {};
    for (const [protocol, stats] of Object.entries(protocols)) {
      byProtocol[protocol] = stats.connections;
    }

    return {
      count: all.length,
      byProtocol,
      protocols,
      byUser,
      totalSeen: this.totalSeen,
      peakConnections: this.peakConnections,
      startedAt: this.startedAt,
      totals: {
        bytesUp: totalUp,
        bytesDown: totalDown,
        completedBytesUp: this.completedBytesUp,
        completedBytesDown: this.completedBytesDown,
        connections: this.totalSeen,
        byProtocol: usageMapToObject(cumulativeProtocols),
        byUser: usageMapToObject(cumulativeUsers),
      },
      bandwidth: {
        upBps: Math.round(upBps),
        downBps: Math.round(downBps),
        windowMs,
        sampledAt: now,
      },
      history: this.history.slice(),
      entries: all.slice(-limit),
    };
  }
}

function addUsage(map, name, bytes) {
  const usage = map.get(name) || { connections: 0, bytesUp: 0, bytesDown: 0 };
  usage.connections += 1;
  usage.bytesUp += bytes.bytesUp;
  usage.bytesDown += bytes.bytesDown;
  map.set(name, usage);
}

function cloneUsageMap(map) {
  const copy = new Map();
  for (const [name, usage] of map) copy.set(name, { ...usage });
  return copy;
}

function usageMapToObject(map) {
  const out = {};
  for (const [name, usage] of map) out[name] = { ...usage };
  return out;
}

function connectionBytes(record) {
  return {
    bytesUp: Math.max(0, safeNumber(record.clientSocket, 'bytesRead') - record.startBytesRead),
    bytesDown: Math.max(0, safeNumber(record.clientSocket, 'bytesWritten') - record.startBytesWritten),
  };
}

function safeNumber(socket, key) {
  if (!socket) return 0;
  const value = socket[key];
  return Number.isFinite(value) ? value : 0;
}

module.exports = { ConnectionRegistry };
