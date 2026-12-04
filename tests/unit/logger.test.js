'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');

const { createLogger } = require('../../src/logging/logger');

function capture() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  return { stream, text: () => chunks.join('') };
}

test('emits structured JSON with level and message', async () => {
  const sink = capture();
  const logger = createLogger({ instanceName: 'test', logging: { level: 'info' } }, { stream: sink.stream });
  logger.info({ component: 'unit' }, 'hello');
  await new Promise((resolve) => setImmediate(resolve));

  const lines = sink.text().trim().split('\n');
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.msg, 'hello');
  assert.equal(entry.level, 'info');
  assert.equal(entry.component, 'unit');
  assert.equal(entry.instance, 'test');
});

test('redacts credentials, tokens and cookies', async () => {
  const sink = capture();
  const logger = createLogger({ instanceName: 'test', logging: { level: 'info' } }, { stream: sink.stream });

  logger.info(
    {
      headers: {
        'proxy-authorization': 'Basic c2VjcmV0LWNyZWRz',
        authorization: 'Bearer topsecret',
        cookie: 'sid=abc123',
      },
      password: 'hunter2',
      nested: { token: 'tok-123', secret: 'shh' },
      legacyAuth: 'user:pass',
    },
    'redaction check'
  );

  await new Promise((resolve) => setImmediate(resolve));
  const output = sink.text();

  for (const secret of ['c2VjcmV0LWNyZWRz', 'topsecret', 'sid=abc123', 'hunter2', 'tok-123', 'shh', 'user:pass']) {
    assert.equal(output.includes(secret), false, `leaked: ${secret}`);
  }
  assert.match(output, /\[redacted\]/);
});

test('respects the configured level', async () => {
  const sink = capture();
  const logger = createLogger({ instanceName: 'test', logging: { level: 'warn' } }, { stream: sink.stream });
  logger.info('hidden');
  logger.warn('visible');
  await new Promise((resolve) => setImmediate(resolve));
  const output = sink.text();
  assert.equal(output.includes('hidden'), false);
  assert.equal(output.includes('visible'), true);
});
