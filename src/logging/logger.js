'use strict';

const pino = require('pino');

// Anything that can carry credentials or session material is redacted.
const REDACT_PATHS = [
  'password',
  'token',
  'secret',
  'legacyAuth',
  '*.password',
  '*.token',
  '*.secret',
  '*.legacyAuth',
  'req.headers.proxy-authorization',
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.proxy-authorization',
  'headers.authorization',
  'headers.cookie',
];

/**
 * Structured JSON logger (pino). Pass `stream` in tests to capture output.
 */
function createLogger(config, { stream } = {}) {
  const options = {
    level: config?.logging?.level || 'info',
    base: { app: 'proxy-platform', instance: config?.instanceName || 'personal-proxy' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
  };

  let destination = stream;
  if (!destination && config?.logging?.file) {
    destination = pino.destination({ dest: config.logging.file, sync: false, mkdir: true });
  }

  return destination ? pino(options, destination) : pino(options);
}

module.exports = { createLogger, REDACT_PATHS };
