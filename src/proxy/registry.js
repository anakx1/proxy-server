'use strict';

/**
 * In-memory registry of live proxy connections. Phase 1 only exposes counts
 * and per-connection byte deltas; Phase 5 feeds this into the dashboard.
 */
class ConnectionRegistry {
  constructor({ maxEntries = 2000 } = {}) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.nextId = 1;
    this.totalSeen = 0;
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
      startedAt: Date.now(),
      clientSocket: entry.clientSocket || null,
      startBytesRead: safeNumber(entry.clientSocket, 'bytesRead'),
      startBytesWritten: safeNumber(entry.clientSocket, 'bytesWritten'),
    };

    this.entries.set(id, record);

    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }

    return id;
  }

  remove(id) {
    this.entries.delete(id);
  }

  size() {
    return this.entries.size;
  }

  snapshot({ limit = 100 } = {}) {
    const now = Date.now();
    const all = [];

    for (const record of this.entries.values()) {
      all.push({
        id: record.id,
        protocol: record.protocol,
        user: record.user,
        clientIp: record.clientIp,
        destHost: record.destHost,
        destPort: record.destPort,
        startedAt: record.startedAt,
        durationMs: now - record.startedAt,
        bytesUp: Math.max(0, safeNumber(record.clientSocket, 'bytesRead') - record.startBytesRead),
        bytesDown: Math.max(0, safeNumber(record.clientSocket, 'bytesWritten') - record.startBytesWritten),
      });
    }

    const byProtocol = {};
    for (const item of all) byProtocol[item.protocol] = (byProtocol[item.protocol] || 0) + 1;

    return {
      count: all.length,
      byProtocol,
      totalSeen: this.totalSeen,
      entries: all.slice(-limit),
    };
  }
}

function safeNumber(socket, key) {
  if (!socket) return 0;
  const value = socket[key];
  return Number.isFinite(value) ? value : 0;
}

module.exports = { ConnectionRegistry };
