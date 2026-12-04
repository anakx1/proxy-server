'use strict';

/**
 * In-memory login throttling. Phase 8 will persist bans and security events;
 * for now this protects the dashboard login without touching the database.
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
    ipEntry.failures += 1;
    if (ipEntry.failures >= this.maxIpFailures) ipEntry.lockedUntil = now + this.lockoutMs;

    const userEntry = this.#entry(this.byUser, username || 'unknown');
    userEntry.failures += 1;
    if (userEntry.failures >= this.maxUserFailures) userEntry.lockedUntil = now + this.lockoutMs;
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
