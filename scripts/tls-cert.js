#!/usr/bin/env node
'use strict';

const path = require('node:path');

const { ROOT } = require('../src/shared/constants');
const { writeSelfSignedCertificate } = require('../src/control/tls');

function usage() {
  console.log(`Usage: npm run tls:init -- [options]

Generate a self-signed TLS certificate for the dashboard using node:crypto.

Options:
  --host <name>    DNS SAN to include (repeatable; default: localhost)
  --ip <address>   IP SAN to include (repeatable; default: 127.0.0.1, ::1)
  --cn <name>      Certificate common name (default: first --host or localhost)
  --days <number>  Validity in days (default: 365)
  --out <dir>      Output directory (default: data/tls)
  --force          Replace an existing server.crt/server.key
  --help           Show this help
`);
}

function parseArgs(argv) {
  const options = {
    hosts: [],
    ips: [],
    commonName: null,
    days: 365,
    out: path.join(ROOT, 'data', 'tls'),
    force: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${arg} requires a value`);
      return argv[index];
    };

    switch (arg) {
      case '--host':
      case '--dns':
        options.hosts.push(next());
        break;
      case '--ip':
        options.ips.push(next());
        break;
      case '--cn':
        options.commonName = next();
        break;
      case '--days':
        options.days = Number(next());
        break;
      case '--out':
        options.out = next();
        break;
      case '--force':
        options.force = true;
        break;
      case '--help':
      case '-h':
        usage();
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(options.days) || options.days < 1 || options.days > 3650) {
    throw new Error('--days must be an integer between 1 and 3650');
  }
  if (!options.hosts.length) options.hosts = ['localhost'];
  if (!options.ips.length) options.ips = ['127.0.0.1', '::1'];
  if (!options.commonName) options.commonName = options.hosts[0];
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = writeSelfSignedCertificate({
    directory: options.out,
    commonName: options.commonName,
    hosts: options.hosts,
    ips: options.ips,
    days: options.days,
    force: options.force,
  });

  const relative = (file) => path.relative(ROOT, file) || file;
  console.log('Generated self-signed dashboard certificate:');
  console.log(`  certificate: ${result.certFile}`);
  console.log(`  private key: ${result.keyFile}`);
  console.log(`  common name: ${result.commonName}`);
  console.log(`  DNS SANs:    ${result.hosts.join(', ')}`);
  console.log(`  IP SANs:     ${result.ips.join(', ')}`);
  console.log(`  valid until: ${new Date(result.validTo).toISOString()}`);
  console.log('');
  console.log('Enable it with:');
  console.log('  CONTROL_TLS_ENABLED=true \\');
  console.log(`  CONTROL_TLS_CERT=${relative(result.certFile)} \\`);
  console.log(`  CONTROL_TLS_KEY=${relative(result.keyFile)} \\`);
  console.log('  npm run start:platform');
  console.log('');
  console.log('For LAN access, also set ALLOW_REMOTE_CONTROL=true CONTROL_HOST=0.0.0.0');
  console.log('and preferably restrict clients with CONTROL_ALLOWED_CIDRS=192.168.1.0/24.');
  console.log('Trust the certificate on the admin device to avoid browser warnings.');
}

try {
  main();
} catch (err) {
  console.error(`tls:init: ${err.message}`);
  process.exitCode = 1;
}
