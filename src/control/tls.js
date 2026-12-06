'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

const { ConfigError } = require('../shared/errors');
const { normalizeIp } = require('../shared/ip');

const TLS_MIN_VERSION = 'TLSv1.2';
const DEFAULT_DAYS = 365;

// --- Minimal DER encoder for a self-signed X.509 certificate ---------------

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function sequence(...items) {
  return tlv(0x30, Buffer.concat(items));
}

function set(...items) {
  return tlv(0x31, Buffer.concat(items));
}

function integer(value) {
  let bytes;
  if (Buffer.isBuffer(value)) {
    bytes = Buffer.from(value);
    while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.slice(1);
  } else {
    const text = BigInt(value).toString(16);
    const padded = text.length % 2 === 0 ? text : `0${text}`;
    bytes = Buffer.from(padded, 'hex');
  }
  if (bytes.length === 0) bytes = Buffer.from([0]);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
}

function oid(...arcs) {
  const bytes = [40 * arcs[0] + arcs[1]];
  for (const arc of arcs.slice(2)) {
    if (arc < 128) {
      bytes.push(arc);
      continue;
    }
    const encoded = [];
    let remaining = arc;
    while (remaining > 0) {
      encoded.unshift(remaining & 0x7f);
      remaining = Math.floor(remaining / 128);
    }
    for (let index = 0; index < encoded.length; index += 1) {
      encoded[index] |= index === encoded.length - 1 ? 0 : 0x80;
    }
    bytes.push(...encoded);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utf8String(value) {
  return tlv(0x0c, Buffer.from(String(value), 'utf8'));
}

function utcTime(date) {
  const text = date
    .toISOString()
    .slice(2, 19)
    .replace(/[-:T]/g, '');
  return tlv(0x17, Buffer.from(`${text}Z`, 'ascii'));
}

function bitString(value, unusedBits = 0) {
  return tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), value]));
}

function directoryName(commonName) {
  return sequence(set(sequence(oid(2, 5, 4, 3), utf8String(commonName))));
}

function extension(arcs, critical, value) {
  return sequence(
    oid(...arcs),
    ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []),
    tlv(0x04, value)
  );
}

function ipv6Buffer(address) {
  let text = normalizeIp(address).toLowerCase();
  if (!text.includes('::')) return ipv6GroupsBuffer(text.split(':'), []);
  if (text.includes('.')) {
    const index = text.lastIndexOf(':');
    const v4 = text.slice(index + 1).split('.').map(Number);
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, index + 1)}${high}:${low}`;
  }
  const [left, right] = text.split('::');
  return ipv6GroupsBuffer(left ? left.split(':') : [], right ? right.split(':') : []);
}

function ipv6GroupsBuffer(left, right) {
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  const out = Buffer.alloc(16);
  for (let index = 0; index < 8; index += 1) {
    out.writeUInt16BE(Number.parseInt(groups[index] || '0', 16) || 0, index * 2);
  }
  return out;
}

function ipBuffer(address) {
  const normalized = normalizeIp(address);
  if (net.isIP(normalized) === 4) {
    return Buffer.from(normalized.split('.').map(Number));
  }
  if (net.isIP(normalized) === 6) return ipv6Buffer(normalized);
  throw new Error(`invalid IP address: ${address}`);
}

function generalNames({ hosts, ips }) {
  const names = [];
  for (const host of hosts) {
    names.push(tlv(0x82, Buffer.from(String(host), 'ascii')));
  }
  for (const ip of ips) {
    names.push(tlv(0x87, ipBuffer(ip)));
  }
  return sequence(...names);
}

function pem(label, content) {
  const lines = content.toString('base64').match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/**
 * Generate a self-signed RSA certificate using only node:crypto. The result is
 * intended for local/LAN dashboards; users who expose the dashboard remotely
 * should trust the certificate explicitly or use a proper CA-issued one.
 */
function generateSelfSignedCertificate({
  commonName = 'localhost',
  hosts = ['localhost'],
  ips = ['127.0.0.1', '::1'],
  days = DEFAULT_DAYS,
  keySize = 2048,
  now = Date.now(),
} = {}) {
  const cn = String(commonName || 'localhost').trim() || 'localhost';
  const dnsNames = [...new Set((hosts || []).map((host) => String(host).trim()).filter(Boolean))];
  const ipAddresses = [...new Set((ips || []).map((ip) => normalizeIp(ip)).filter(Boolean))];
  if (!dnsNames.length && !ipAddresses.length) {
    throw new Error('at least one hostname or IP SAN is required');
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: keySize,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const signatureAlgorithm = sequence(
    oid(1, 2, 840, 113549, 1, 1, 11),
    tlv(0x05, Buffer.alloc(0))
  );
  const serial = crypto.randomBytes(16);
  serial[0] |= 0x01;
  const name = directoryName(cn);
  const notBefore = new Date(now - 5 * 60 * 1000);
  const notAfter = new Date(now + Math.max(1, Number(days) || DEFAULT_DAYS) * 24 * 60 * 60 * 1000);

  const extensions = [
    extension(
      [2, 5, 29, 19],
      true,
      sequence(tlv(0x01, Buffer.from([0xff])))
    ),
    extension([2, 5, 29, 15], true, bitString(Buffer.from([0xa4]), 2)),
    extension(
      [2, 5, 29, 37],
      false,
      sequence(oid(1, 3, 6, 1, 5, 5, 7, 3, 1))
    ),
    extension([2, 5, 29, 17], false, generalNames({ hosts: dnsNames, ips: ipAddresses })),
  ];

  const tbsCertificate = sequence(
    tlv(0xa0, integer(2)),
    integer(serial),
    signatureAlgorithm,
    name,
    sequence(utcTime(notBefore), utcTime(notAfter)),
    name,
    publicKey,
    tlv(0xa3, sequence(...extensions))
  );

  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const certificate = sequence(
    tbsCertificate,
    signatureAlgorithm,
    bitString(signature)
  );

  return {
    cert: pem('CERTIFICATE', certificate),
    key: privateKey,
    commonName: cn,
    hosts: dnsNames,
    ips: ipAddresses,
    validFrom: notBefore.getTime(),
    validTo: notAfter.getTime(),
  };
}

function writeSelfSignedCertificate({
  directory,
  commonName = 'localhost',
  hosts = ['localhost'],
  ips = ['127.0.0.1', '::1'],
  days = DEFAULT_DAYS,
  force = false,
  now = Date.now(),
} = {}) {
  if (!directory) throw new Error('certificate output directory is required');
  const outDir = path.resolve(directory);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(outDir, 0o700);

  const certFile = path.join(outDir, 'server.crt');
  const keyFile = path.join(outDir, 'server.key');
  if (!force && (fs.existsSync(certFile) || fs.existsSync(keyFile))) {
    throw new Error(`certificate files already exist in ${outDir}; pass --force to replace them`);
  }

  const generated = generateSelfSignedCertificate({ commonName, hosts, ips, days, now });
  fs.writeFileSync(keyFile, generated.key, { mode: 0o600 });
  fs.writeFileSync(certFile, generated.cert, { mode: 0o644 });
  fs.chmodSync(keyFile, 0o600);
  fs.chmodSync(certFile, 0o644);

  return { ...generated, certFile, keyFile, directory: outDir };
}

function readRequiredFile(file, label) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    throw new ConfigError(`cannot read ${label} ${file}: ${err.message}`, { cause: err });
  }
}

function loadTlsOptions(config, { logger = null } = {}) {
  if (!config?.enabled) return null;
  if (!config.certFile || !config.keyFile) {
    throw new ConfigError('TLS requires both certFile and keyFile');
  }

  try {
    const stat = fs.statSync(config.keyFile);
    if ((stat.mode & 0o077) !== 0) {
      logger?.warn(
        { keyFile: config.keyFile },
        'TLS private key is readable by group or others; chmod 600 is recommended'
      );
    }
  } catch (err) {
    throw new ConfigError(`cannot stat TLS private key ${config.keyFile}: ${err.message}`, {
      cause: err,
    });
  }

  const cert = readRequiredFile(config.certFile, 'TLS certificate');
  const key = readRequiredFile(config.keyFile, 'TLS private key');
  try {
    const certificate = new crypto.X509Certificate(cert);
    if (!certificate.checkPrivateKey(crypto.createPrivateKey(key))) {
      throw new Error('certificate and private key do not match');
    }
    tls.createSecureContext({ cert, key, minVersion: TLS_MIN_VERSION });
  } catch (err) {
    throw new ConfigError(`invalid TLS certificate/key: ${err.message}`, { cause: err });
  }

  return { cert, key, minVersion: TLS_MIN_VERSION };
}

module.exports = {
  TLS_MIN_VERSION,
  generateSelfSignedCertificate,
  writeSelfSignedCertificate,
  loadTlsOptions,
};
