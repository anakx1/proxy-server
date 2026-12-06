'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '../..');
const bash = spawnSync('bash', ['--version'], { encoding: 'utf8' });
const hasBash = !bash.error && bash.status === 0;

test('lifecycle and boot scripts pass bash syntax checks', { skip: !hasBash }, () => {
  for (const name of ['lib.sh', 'start.sh', 'stop.sh', 'status.sh', 'termux-boot.sh']) {
    const result = spawnSync('bash', ['-n', path.join(ROOT, 'scripts', name)], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
});
