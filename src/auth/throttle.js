'use strict';

/**
 * In-memory login throttling. Lockout events are written to the durable audit
 * trail by the auth route; the counters intentionally stay process-local and
 * reset when controld restarts.
 */
class LoginThrottle {
  constructor({
    maxIpFailures = 10,
    maxUserFailures = 20,
    windowMs = 15 * 60 * 1000,
    lockoutMs = 15 * 60 * 1000,
    now = Date.now,
  } = {}) {
    this.maxIpFailures = maxIpFailures;
    this.maxUserFailures = maxUserFailures;
    this.windowMs = windowMs;
    this.lockoutMs = lockoutMs;
    this.now = now;
    this.byIp = new Map();
    this.byUser = new Map();
  }

  #entry(map, key) {
    const now = this.now();
    let entry = map.get(key);
    if (!entry || now - entry.windowStart > this.windowMs) {
      entry = { failures: 0, windowStart: now, lockedUntil: 0 };
      map.set(key, entry);
    }
    return entry;
  }

  check(ip, username) {
    const now = this.now();
    const ipEntry = this.#entry(this.byIp, ip || 'unknown');
    const userEntry = this.#entry(this.byUser, username || 'unknown');

    const lockedUntil = Math.max(ipEntry.lockedUntil, userEntry.lockedUntil);
    if (lockedUntil > now) {
      return { allowed: false, retryAfterMs: lockedUntil - now };
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  fail(ip, username) {
    const now = this.now();

    const ipEntry = this.#entry(this.byIp, ip || 'unknown');
    const ipWasLocked = ipEntry.lockedUntil > now;
    ipEntry.failures += 1;
    if (ipEntry.failures >= this.maxIpFailures) ipEntry.lockedUntil = now + this.lockoutMs;

    const userEntry = this.#entry(this.byUser, username || 'unknown');
    const userWasLocked = userEntry.lockedUntil > now;
    userEntry.failures += 1;
    if (userEntry.failures >= this.maxUserFailures) {
      userEntry.lockedUntil = now + this.lockoutMs;
    }

    const ipLockedNow = !ipWasLocked && ipEntry.lockedUntil > now;
    const userLockedNow = !userWasLocked && userEntry.lockedUntil > now;
    const locked = ipLockedNow || userLockedNow;
    const lockedUntil = Math.max(ipEntry.lockedUntil, userEntry.lockedUntil);
    return {
      locked,
      retryAfterMs: lockedUntil > now ? lockedUntil - now : 0,
    };
  }

  success(ip, username) {
    this.byIp.delete(ip || 'unknown');
    this.byUser.delete(username || 'unknown');
  }

  prune() {
    const now = this.now();
    for (const map of [this.byIp, this.byUser]) {
      for (const [key, entry] of map) {
        if (entry.lockedUntil < now && now - entry.windowStart > this.windowMs) map.delete(key);
      }
    }
  }
}

module.exports = { LoginThrottle };
