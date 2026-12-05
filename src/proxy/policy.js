'use strict';

/**
 * Destination policy for the forward proxy.
 *
 * The policy is enforced twice:
 *   1. Host/port checks before any DNS lookup.
 *   2. Every resolved address is checked against private/special ranges and
 *      optional CIDR allow/block lists.
 *
 * Resolution happens exactly once. Callers must connect to the returned
 * addresses (see createPinnedLookup / connectToAddresses) instead of letting
 * the socket layer resolve the hostname again; that closes the DNS-rebinding
 * window between validation and connection.
 */

const dns = require('node:dns').promises;
const net = require('node:net');

const {
  normalizeHost,
  normalizeIp,
  parseCidr,
  cidrContains,
  classifyAddress,
} = require('../shared/ip');

const NOOP_LOGGER = { info() {}, warn() {}, error() {}, debug() {} };

function matchHostPattern(pattern, host) {
  const normalizedPattern = normalizeHost(pattern);
  const normalizedHost = normalizeHost(host);

  if (!normalizedPattern || !normalizedHost) return false;
  if (normalizedPattern === '*') return true;

  // `*.example.com` matches subdomains only.
  if (normalizedPattern.startsWith('*.')) {
    const suffix = normalizedPattern.slice(1);
    return normalizedHost.endsWith(suffix) && normalizedHost.length > suffix.length;
  }

  // `.example.com` matches the domain itself and any subdomain.
  if (normalizedPattern.startsWith('.')) {
    const suffix = normalizedPattern;
    return normalizedHost === suffix.slice(1) || normalizedHost.endsWith(suffix);
  }

  return normalizedHost === normalizedPattern;
}

function matchesAny(patterns, host) {
  return patterns.some((pattern) => matchHostPattern(pattern, host));
}

function deny(reason, status = 403, detail) {
  return { ok: false, reason, status, ...(detail ? { detail } : {}) };
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS lookup timed out')), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class DestinationPolicy {
  constructor({ policy = {}, logger = NOOP_LOGGER, lookup = dns.lookup } = {}) {
    this.allowPrivate = policy.allowPrivate === true;
    this.allowLoopback = policy.allowLoopback === true;
    this.allowLinkLocal = policy.allowLinkLocal === true;
    this.allowedHosts = [...(policy.allowedHosts || [])];
    this.blockedHosts = [...(policy.blockedHosts || [])];
    this.allowedCidrs = (policy.allowedCidrs || []).map((value) => parseCidr(value)).filter(Boolean);
    this.blockedCidrs = (policy.blockedCidrs || []).map((value) => parseCidr(value)).filter(Boolean);
    this.allowedPorts = [...(policy.allowedPorts || [])];
    this.blockedPorts = [...(policy.blockedPorts || [])];
    this.dnsTimeoutMs = policy.dnsTimeoutMs || 5000;
    this.lookup = lookup;
    this.logger = logger;
  }

  /** Synchronous host and port checks. */
  checkHost(host, port) {
    const normalizedHost = normalizeHost(host);
    if (!normalizedHost) return deny('invalid_host', 400);
    if (normalizedHost.length > 253) return deny('invalid_host', 400);
    if (normalizedHost.includes('/') || normalizedHost.includes('\\')) {
      return deny('invalid_host', 400);
    }

    if (matchesAny(this.blockedHosts, normalizedHost)) return deny('blocked_host', 403);
    if (this.allowedHosts.length && !matchesAny(this.allowedHosts, normalizedHost)) {
      return deny('host_not_allowed', 403);
    }

    if (!Number.isInteger(port) || port < 1 || port > 65535) return deny('invalid_port', 400);
    if (this.allowedPorts.length && !this.allowedPorts.includes(port)) {
      return deny('port_not_allowed', 403);
    }
    if (this.blockedPorts.includes(port)) return deny('blocked_port', 403);

    return { ok: true, host: normalizedHost };
  }

  async resolve(host) {
    const normalizedHost = normalizeHost(host);
    if (net.isIP(normalizedHost)) {
      const address = normalizeIp(normalizedHost);
      return { ok: true, addresses: [{ address, family: net.isIP(address) }] };
    }

    let result;
    try {
      result = await withTimeout(
        this.lookup(normalizedHost, { all: true, verbatim: true }),
        this.dnsTimeoutMs
      );
    } catch (err) {
      return deny('dns_error', 502, err.message);
    }

    const list = Array.isArray(result) ? result : result ? [result] : [];
    const addresses = [];
    const seen = new Set();

    for (const entry of list) {
      const address = normalizeIp(entry?.address);
      const family = net.isIP(address);
      if (!family) continue;
      const key = `${family}:${address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addresses.push({ address, family });
    }

    if (!addresses.length) return deny('dns_empty', 502);
    return { ok: true, addresses };
  }

  /** Validate one resolved address against CIDR and special-range rules. */
  checkAddress(address) {
    const ip = normalizeIp(address);
    const family = net.isIP(ip);
    if (!family) return deny('invalid_address', 403);

    for (const cidr of this.blockedCidrs) {
      if (cidrContains(cidr, ip)) return deny('blocked_cidr', 403);
    }

    if (this.allowedCidrs.length && !this.allowedCidrs.some((cidr) => cidrContains(cidr, ip))) {
      return deny('cidr_not_allowed', 403);
    }

    const categories = classifyAddress(ip);

    // Cloud metadata endpoints are never allowed, even if link-local or
    // private access is enabled. They are a classic SSRF target.
    if (categories.includes('metadata')) return deny('metadata_address', 403);
    if (categories.includes('multicast')) return deny('multicast_address', 403);
    if (categories.includes('reserved')) return deny('reserved_address', 403);
    if (categories.includes('unspecified')) return deny('unspecified_address', 403);
    if (categories.includes('invalid')) return deny('invalid_address', 403);

    if (categories.includes('loopback') && !this.allowLoopback) return deny('loopback_address', 403);
    if (categories.includes('link_local') && !this.allowLinkLocal) {
      return deny('link_local_address', 403);
    }
    if (categories.includes('private') && !this.allowPrivate) return deny('private_address', 403);

    return { ok: true, address: ip, family };
  }

  /**
   * Full check: host, port, DNS, and every resolved address.
   * Returns `{ok:true, host, addresses}` or `{ok:false, reason, status}`.
   */
  async check(host, port) {
    const hostResult = this.checkHost(host, port);
    if (!hostResult.ok) return hostResult;

    const resolved = await this.resolve(hostResult.host);
    if (!resolved.ok) return resolved;

    for (const entry of resolved.addresses) {
      const result = this.checkAddress(entry.address);
      if (!result.ok) {
        this.logger.warn(
          { host: hostResult.host, address: entry.address, reason: result.reason },
          'destination address rejected'
        );
        return result;
      }
    }

    return { ok: true, host: hostResult.host, addresses: resolved.addresses };
  }
}

module.exports = { DestinationPolicy, matchHostPattern };
