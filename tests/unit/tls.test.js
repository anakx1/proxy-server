'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const { X509Certificate } = require('node:crypto');

const { ConfigError } = require('../../src/shared/errors');
const {
  TLS_MIN_VERSION,
  generateSelfSignedCertificate,
  writeSelfSignedCertificate,
  loadTlsOptions,
} = require('../../src/control/tls');
const { tmpDir, rmrf } = require('../helpers');

test('generates a valid self-signed certificate with DNS and IP SANs', () => {
  const generated = generateSelfSignedCertificate({
    commonName: 'proxy.local',
    hosts: ['proxy.local', 'localhost'],
    ips: ['192.168.1.20', '127.0.0.1', '::1'],
    days: 10,
    now: Date.UTC(2026, 0, 2, 3, 4, 5),
  });

  const cert = new X509Certificate(generated.cert);
  assert.match(cert.subject, /CN=proxy\.local/);
  assert.equal(cert.verify(cert.publicKey), true);
  assert.equal(cert.checkHost('proxy.local'), 'proxy.local');
  assert.equal(cert.checkHost('localhost'), 'localhost');
  assert.equal(cert.checkIP('192.168.1.20'), '192.168.1.20');
  assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(cert.checkIP('::1'), '::1');
  assert.match(cert.subjectAltName, /DNS:proxy\.local/);
  assert.match(cert.subjectAltName, /IP Address:192\.168\.1\.20/);

  const notBefore = new Date(cert.validFrom).getTime();
  const notAfter = new Date(cert.validTo).getTime();
  assert.ok(notBefore <= generated.validFrom);
  assert.ok(notAfter >= generated.validTo);
  assert.equal(generated.key.includes('BEGIN PRIVATE KEY'), true);

  assert.doesNotThrow(() =>
    tls.createSecureContext({ cert: generated.cert, key: generated.key })
  );
});

test('writes a private-key-0600 certificate bundle and loads it for TLS', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));

  const written = writeSelfSignedCertificate({
    directory: dir,
    commonName: 'localhost',
    hosts: ['localhost'],
    ips: ['127.0.0.1'],
    days: 30,
  });

  assert.equal(written.certFile, path.join(dir, 'server.crt'));
  assert.equal(written.keyFile, path.join(dir, 'server.key'));
  assert.equal(fs.statSync(written.keyFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(written.certFile).mode & 0o777, 0o644);

  const options = loadTlsOptions({
    enabled: true,
    certFile: written.certFile,
    keyFile: written.keyFile,
  });
  assert.equal(options.minVersion, TLS_MIN_VERSION);
  assert.ok(Buffer.isBuffer(options.cert));
  assert.ok(Buffer.isBuffer(options.key));

  assert.throws(
    () =>
      writeSelfSignedCertificate({
        directory: dir,
        hosts: ['localhost'],
      }),
    /already exist/
  );

  assert.doesNotThrow(() =>
    writeSelfSignedCertificate({
      directory: dir,
      hosts: ['localhost'],
      force: true,
    })
  );
});

test('warns when the TLS private key is readable by group or others', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const written = writeSelfSignedCertificate({ directory: dir, hosts: ['localhost'] });
  fs.chmodSync(written.keyFile, 0o644);

  const warnings = [];
  loadTlsOptions(
    { enabled: true, certFile: written.certFile, keyFile: written.keyFile },
    { logger: { warn: (meta, message) => warnings.push({ meta, message }) } }
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /chmod 600/);
});

test('rejects missing and malformed TLS files with ConfigError', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));

  assert.throws(
    () =>
      loadTlsOptions({
        enabled: true,
        certFile: path.join(dir, 'missing.crt'),
        keyFile: path.join(dir, 'missing.key'),
      }),
    ConfigError
  );

  const certFile = path.join(dir, 'bad.crt');
  const keyFile = path.join(dir, 'bad.key');
  fs.writeFileSync(certFile, 'not a certificate');
  fs.writeFileSync(keyFile, 'not a key');
  assert.throws(
    () => loadTlsOptions({ enabled: true, certFile, keyFile }),
    ConfigError
  );

  const first = writeSelfSignedCertificate({ directory: path.join(dir, 'first'), hosts: ['localhost'] });
  const second = writeSelfSignedCertificate({ directory: path.join(dir, 'second'), hosts: ['localhost'] });
  assert.throws(
    () =>
      loadTlsOptions({
        enabled: true,
        certFile: first.certFile,
        keyFile: second.keyFile,
      }),
    /do not match/
  );
  assert.equal(loadTlsOptions({ enabled: false }), null);
});

test('requires at least one SAN and valid IP addresses', () => {
  assert.throws(
    () => generateSelfSignedCertificate({ hosts: [], ips: [] }),
    /at least one hostname/
  );
  assert.throws(
    () => generateSelfSignedCertificate({ hosts: [], ips: ['not-an-ip'] }),
    /invalid IP address/
  );
});
