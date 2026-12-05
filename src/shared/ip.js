'use strict';

const net = require('node:net');

/**
 * IP helpers used by the destination policy. Everything is normalized so an
 * IPv4-mapped IPv6 address cannot slip past an IPv4 rule.
 */

function stripBrackets(value) {
  const text = String(value ?? '').trim();
  if (text.startsWith('[') && text.endsWith(']')) return text.slice(1, -1);
  return text;
}

function normalizeIp(input) {
  let ip = stripBrackets(input);
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);

  const family = net.isIP(ip);
  if (family === 6) {
    const lower = ip.toLowerCase();

    // ::ffff:192.0.2.1
    const dotted = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (dotted && net.isIP(dotted[1]) === 4) return dotted[1];

    // ::ffff:7f00:1 (hex form of 127.0.0.1)
    const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const high = Number.parseInt(hex[1], 16);
      const low = Number.parseInt(hex[2], 16);
      return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
    }

    return lower;
  }

  return ip;
}

function normalizeHost(input) {
  let host = stripBrackets(input).toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);

  // Canonicalize IP literals so a blocked `127.0.0.1` also matches
  // `::ffff:127.0.0.1`.
  const ip = normalizeIp(host);
  return net.isIP(ip) ? ip : host;
}

function parseCidr(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('/');
  if (parts.length > 2) return null;

  const ip = normalizeIp(parts[0]);
  const family = net.isIP(ip);
  if (!family) return null;

  const maxPrefix = family === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (parts.length === 2) {
    if (!/^\d+$/.test(parts[1])) return null;
    prefix = Number(parts[1]);
  }

  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return null;
  return { ip, family, prefix };
}

function isValidCidr(value) {
  return parseCidr(value) !== null;
}

function cidrContains(cidr, address) {
  const parsed = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
  if (!parsed) return false;

  const ip = normalizeIp(address);
  const family = net.isIP(ip);
  if (family !== parsed.family) return false;

  const list = new net.BlockList();
  list.addSubnet(parsed.ip, parsed.prefix, parsed.family === 4 ? 'ipv4' : 'ipv6');
  try {
    return list.check(ip, parsed.family === 4 ? 'ipv4' : 'ipv6');
  } catch {
    return false;
  }
}

// Categories are intentionally conservative. Explicit allowlists can narrow
// access, but the category switches are what grant private/loopback access.
const RANGES = Object.freeze({
  loopback: ['127.0.0.0/8', '::1/128'],
  private: [
    '10.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '100.64.0.0/10', // carrier-grade NAT / shared space
    'fc00::/7',
  ],
  link_local: ['169.254.0.0/16', 'fe80::/10'],
  metadata: [
    '169.254.169.254/32',
    '169.254.170.2/32',
    '100.100.100.200/32',
    'fd00:ec2::254/128',
  ],
  multicast: ['224.0.0.0/4', 'ff00::/8'],
  unspecified: ['0.0.0.0/8', '::/128'],
  reserved: [
    '192.0.0.0/24',
    '192.0.2.0/24',
    '198.18.0.0/15',
    '198.51.100.0/24',
    '203.0.113.0/24',
    '240.0.0.0/4',
    '255.255.255.255/32',
    '2001:db8::/32',
    '2001:10::/28',
    '2001:20::/28',
  ],
});

const blockLists = new Map();

function blockListFor(category) {
  let list = blockLists.get(category);
  if (list) return list;

  list = new net.BlockList();
  for (const cidr of RANGES[category]) {
    const parsed = parseCidr(cidr);
    list.addSubnet(parsed.ip, parsed.prefix, parsed.family === 4 ? 'ipv4' : 'ipv6');
  }
  blockLists.set(category, list);
  return list;
}

function inRange(category, address) {
  const ip = normalizeIp(address);
  const family = net.isIP(ip);
  if (!family) return false;

  try {
    return blockListFor(category).check(ip, family === 4 ? 'ipv4' : 'ipv6');
  } catch {
    return false;
  }
}

function classifyAddress(address) {
  const ip = normalizeIp(address);
  if (!net.isIP(ip)) return ['invalid'];

  const categories = [];
  for (const category of Object.keys(RANGES)) {
    if (inRange(category, ip)) categories.push(category);
  }
  return categories.length ? categories : ['public'];
}

function isIpLiteral(value) {
  return net.isIP(normalizeIp(value)) > 0;
}

module.exports = {
  stripBrackets,
  normalizeIp,
  normalizeHost,
  parseCidr,
  isValidCidr,
  cidrContains,
  classifyAddress,
  isIpLiteral,
  RANGES,
};
