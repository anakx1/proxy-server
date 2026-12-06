'use strict';

const { insertTrafficSample, latestTrafficSample } = require('../db/repositories/traffic');

function asNumber(value) {
  return Math.max(0, Number(value) || 0);
}

function normalizeUsageMap(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [name, usage] of Object.entries(input)) {
    if (!usage || typeof usage !== 'object') continue;
    out[name] = {
      connections: asNumber(usage.connections),
      bytesUp: asNumber(usage.bytesUp),
      bytesDown: asNumber(usage.bytesDown),
    };
  }
  return out;
}

function deltaUsage(previous, current, sameRun) {
  const out = {};
  for (const [name, usage] of Object.entries(current)) {
    const prior = sameRun ? previous?.[name] : null;
    const priorConnections = asNumber(prior?.connections);
    const priorBytesUp = asNumber(prior?.bytesUp);
    const priorBytesDown = asNumber(prior?.bytesDown);
    const delta = {
      connections: sameRun
        ? Math.max(0, usage.connections - priorConnections)
        : usage.connections,
      bytesUp: sameRun ? Math.max(0, usage.bytesUp - priorBytesUp) : usage.bytesUp,
      bytesDown: sameRun ? Math.max(0, usage.bytesDown - priorBytesDown) : usage.bytesDown,
    };
    if (delta.connections || delta.bytesUp || delta.bytesDown) out[name] = delta;
  }
  return out;
}

/**
 * Persist one durable traffic sample per configured interval. The proxy's
 * cumulative counters are diffed here, in the database-owning process, so the
 * proxy hot path remains database-free. A proxyd restart is detected by its
 * startedAt value; the first sample of a new run is treated as a fresh delta
 * instead of producing a negative difference.
 */
class TrafficHistory {
  constructor({
    db,
    ipc,
    logger,
    enabled = true,
    sampleIntervalMs = 60_000,
    retentionDays = 30,
    now = Date.now,
  } = {}) {
    this.db = db;
    this.ipc = ipc;
    this.logger = logger;
    this.enabled = enabled;
    this.sampleIntervalMs = Math.max(1000, Number(sampleIntervalMs) || 60_000);
    this.retentionDays = Math.max(1, Number(retentionDays) || 30);
    this.now = now;
    this.timer = null;
    this.initialTimer = null;
    this.last = null;
  }

  start() {
    if (!this.enabled || this.timer) return false;
    this.timer = setInterval(() => {
      try {
        this.sample();
      } catch (err) {
        this.logger?.warn({ err }, 'traffic history sample failed');
      }
    }, this.sampleIntervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();

    // Capture an early sample once IPC has had a chance to connect.
    this.initialTimer = setTimeout(() => {
      try {
        this.sample();
      } catch (err) {
        this.logger?.warn({ err }, 'initial traffic history sample failed');
      }
    }, 1000);
    if (typeof this.initialTimer.unref === 'function') this.initialTimer.unref();
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.timer = null;
    this.initialTimer = null;
  }

  sample() {
    const status = this.ipc?.getStatus?.();
    const snapshot = status?.snapshot;
    const registry = snapshot?.registry;
    const totals = registry?.totals;
    if (!status?.connected || !totals) return null;

    const proxyStartedAt =
      registry.startedAt === null || registry.startedAt === undefined
        ? null
        : Number(registry.startedAt);
    const bytesUp = asNumber(totals.bytesUp);
    const bytesDown = asNumber(totals.bytesDown);
    const totalSeen = asNumber(registry.totalSeen ?? totals.connections);
    const byProtocol = normalizeUsageMap(totals.byProtocol);
    const byUser = normalizeUsageMap(totals.byUser);

    // On first use (including a controld restart) continue from the last
    // persisted counters instead of treating the whole proxyd lifetime as new.
    if (!this.last) {
      const previous = latestTrafficSample(this.db);
      if (previous) {
        this.last = {
          proxyStartedAt:
            previous.proxyStartedAt === null || previous.proxyStartedAt === undefined
              ? null
              : Number(previous.proxyStartedAt),
          bytesUp: asNumber(previous.bytesUp),
          bytesDown: asNumber(previous.bytesDown),
          totalSeen: asNumber(previous.totalSeen),
          byProtocol: normalizeUsageMap(previous.byProtocol),
          byUser: normalizeUsageMap(previous.byUser),
        };
      }
    }

    const sameRun = Boolean(this.last && this.last.proxyStartedAt === proxyStartedAt);
    const sample = {
      ts: this.now(),
      proxyStartedAt,
      bytesUp,
      bytesDown,
      deltaUp: sameRun ? Math.max(0, bytesUp - this.last.bytesUp) : bytesUp,
      deltaDown: sameRun ? Math.max(0, bytesDown - this.last.bytesDown) : bytesDown,
      deltaConnections: sameRun ? Math.max(0, totalSeen - this.last.totalSeen) : totalSeen,
      activeConnections: asNumber(registry.count),
      peakConnections: asNumber(registry.peakConnections),
      totalSeen,
      deltaByProtocol: deltaUsage(this.last?.byProtocol, byProtocol, sameRun),
      deltaByUser: deltaUsage(this.last?.byUser, byUser, sameRun),
      byProtocol,
      byUser,
    };

    const id = insertTrafficSample(this.db, sample);
    this.last = {
      proxyStartedAt,
      bytesUp,
      bytesDown,
      totalSeen,
      byProtocol,
      byUser,
    };
    return { id, ...sample };
  }
}

module.exports = { TrafficHistory, deltaUsage, normalizeUsageMap };
