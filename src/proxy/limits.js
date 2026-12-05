'use strict';

/**
 * Per-process connection/request limiter and temporary ban list.
 *
 * State is intentionally in memory: proxyd owns live connection accounting and
 * never touches the database. Bans are therefore lost on restart, which is
 * acceptable for abuse mitigation; durable audit data belongs to controld.
 */

const RATE_WINDOW_MS = 60_000;

class ProxyLimits {
  constructor({ config = {}, logger = null, now = Date.now } = {}) {
    this.maxConnections = config.maxConnections ?? 200;
    this.maxConnectionsPerUser = config.maxConnectionsPerUser ?? 20;
    this.maxConnectionsPerIp = config.maxConnectionsPerIp ?? 50;
    this.maxRequestsPerMinutePerUser = config.maxRequestsPerMinutePerUser ?? 300;
    this.maxRequestsPerMinutePerIp = config.maxRequestsPerMinutePerIp ?? 600;
    this.violationThreshold = config.violationThreshold ?? 10;
    this.violationWindowMs = config.violationWindowMs ?? 60_000;
    this.banDurationMs = config.banDurationMs ?? 15 * 60_000;

    this.now = now;
    this.logger = logger;
    this.active = 0;
    this.byUser = new Map();
    this.byIp = new Map();
    this.rates = new Map();
    this.violations = new Map();
    this.bans = new Map();
    this.rejections = {
      policy: 0,
      rate: 0,
      capacity: 0,
      ban: 0,
      dns: 0,
    };
    this.lastPrune = 0;
  }

  ipKey(ip) {
    return `ip:${ip || 'unknown'}`;
  }

  userKey(user) {
    return user ? `user:${user}` : null;
  }

  count(map, key) {
    return map.get(key) || 0;
  }

  /** Remaining ban time in milliseconds, or 0 if not banned. */
  bannedFor(key, now) {
    const until = this.bans.get(key);
    if (!until) return 0;
    if (until <= now) {
      this.bans.delete(key);
      return 0;
    }
    return until - now;
  }

  rateWait(key, limit, now) {
    if (!limit) return 0;
    const timestamps = this.rates.get(key);
    if (!timestamps?.length) return 0;

    const cutoff = now - RATE_WINDOW_MS;
    while (timestamps.length && timestamps[0] <= cutoff) timestamps.shift();
    if (!timestamps.length) {
      this.rates.delete(key);
      return 0;
    }
    if (timestamps.length < limit) return 0;
    return Math.max(1, timestamps[0] + RATE_WINDOW_MS - now);
  }

  recordRate(key, now) {
    let timestamps = this.rates.get(key);
    if (!timestamps) {
      timestamps = [];
      this.rates.set(key, timestamps);
    }
    timestamps.push(now);
  }

  /**
   * Reserve a slot for one request/tunnel.
   * Returns `{ok:true, release}` or `{ok:false, reason, retryAfterMs?}`.
   */
  begin({ ip, user } = {}) {
    const now = this.now();
    this.prune(now);

    const ipKey = this.ipKey(ip);
    const userKey = this.userKey(user);

    const ipBan = this.bannedFor(ipKey, now);
    const userBan = userKey ? this.bannedFor(userKey, now) : 0;
    if (ipBan || userBan) {
      return { ok: false, reason: 'ban', retryAfterMs: Math.max(ipBan, userBan) };
    }

    const ipWait = this.rateWait(ipKey, this.maxRequestsPerMinutePerIp, now);
    if (ipWait) return { ok: false, reason: 'rate', retryAfterMs: ipWait };

    const userWait = userKey
      ? this.rateWait(userKey, this.maxRequestsPerMinutePerUser, now)
      : 0;
    if (userWait) return { ok: false, reason: 'rate', retryAfterMs: userWait };

    if (this.maxConnections && this.active >= this.maxConnections) {
      return { ok: false, reason: 'capacity' };
    }
    if (
      userKey &&
      this.maxConnectionsPerUser &&
      this.count(this.byUser, userKey) >= this.maxConnectionsPerUser
    ) {
      return { ok: false, reason: 'capacity' };
    }
    if (
      this.maxConnectionsPerIp &&
      this.count(this.byIp, ipKey) >= this.maxConnectionsPerIp
    ) {
      return { ok: false, reason: 'capacity' };
    }

    if (this.maxRequestsPerMinutePerIp) this.recordRate(ipKey, now);
    if (userKey && this.maxRequestsPerMinutePerUser) this.recordRate(userKey, now);

    this.active += 1;
    this.byIp.set(ipKey, this.count(this.byIp, ipKey) + 1);
    if (userKey) this.byUser.set(userKey, this.count(this.byUser, userKey) + 1);

    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.active = Math.max(0, this.active - 1);

        const ipCount = this.count(this.byIp, ipKey) - 1;
        if (ipCount > 0) this.byIp.set(ipKey, ipCount);
        else this.byIp.delete(ipKey);

        if (userKey) {
          const userCount = this.count(this.byUser, userKey) - 1;
          if (userCount > 0) this.byUser.set(userKey, userCount);
          else this.byUser.delete(userKey);
        }
      },
    };
  }

  /** Record a rejected request for metrics and, for abuse, for banning. */
  noteRejection(kind, { ip, user } = {}) {
    if (!(kind in this.rejections)) this.rejections[kind] = 0;
    this.rejections[kind] += 1;

    if (kind !== 'policy' && kind !== 'rate') return;
    const now = this.now();
    this.recordViolation(this.ipKey(ip), now);
    const userKey = this.userKey(user);
    if (userKey) this.recordViolation(userKey, now);
  }

  recordViolation(key, now) {
    const current = this.violations.get(key);
    if (!current || now - current.start > this.violationWindowMs) {
      this.violations.set(key, { start: now, count: 1 });
    } else {
      current.count += 1;
    }

    const entry = this.violations.get(key);
    if (entry.count >= this.violationThreshold) {
      this.violations.delete(key);
      this.bans.set(key, now + this.banDurationMs);
      if (this.logger) {
        this.logger.warn({ key, banDurationMs: this.banDurationMs }, 'temporary destination ban applied');
      }
    }
  }

  prune(now = this.now()) {
    if (now - this.lastPrune < 1000) return;
    this.lastPrune = now;

    const cutoff = now - RATE_WINDOW_MS;
    for (const [key, timestamps] of this.rates) {
      while (timestamps.length && timestamps[0] <= cutoff) timestamps.shift();
      if (!timestamps.length) this.rates.delete(key);
    }

    for (const [key, entry] of this.violations) {
      if (now - entry.start > this.violationWindowMs) this.violations.delete(key);
    }

    for (const [key, until] of this.bans) {
      if (until <= now) this.bans.delete(key);
    }
  }

  snapshot() {
    this.prune();
    return {
      active: this.active,
      max: {
        global: this.maxConnections,
        perUser: this.maxConnectionsPerUser,
        perIp: this.maxConnectionsPerIp,
      },
      banned: this.bans.size,
      rejections: { ...this.rejections },
    };
  }
}

module.exports = { ProxyLimits, RATE_WINDOW_MS };
