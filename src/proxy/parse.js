'use strict';

/**
 * Parse a proxy authority string such as:
 *   example.com:443   example.com   [::1]:443   [2001:db8::1]
 * Returns null for anything malformed. Ports must be 1..65535; the fallback
 * is used when no port is present.
 */
function splitHostPort(authority, fallbackPort = 443) {
  if (typeof authority !== 'string') return null;
  const value = authority.trim();
  if (!value) return null;

  let host;
  let portRaw = '';
  let hasExplicitPort = false;

  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return null;
    host = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest && !rest.startsWith(':')) return null;
    if (rest) {
      hasExplicitPort = true;
      portRaw = rest.slice(1);
    }
    if (host.includes(':') === false) return null; // brackets are for IPv6 only
  } else {
    const idx = value.lastIndexOf(':');
    if (idx === -1) {
      host = value;
    } else {
      host = value.slice(0, idx);
      portRaw = value.slice(idx + 1);
      hasExplicitPort = true;
      // Unbracketed IPv6 (more than one colon) is ambiguous and rejected.
      if (host.includes(':')) return null;
    }
  }

  if (!host) return null;

  let port = fallbackPort;
  if (hasExplicitPort) {
    if (portRaw === '') return null;
    if (!/^\d{1,5}$/.test(portRaw)) return null;
    port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

module.exports = { splitHostPort };
