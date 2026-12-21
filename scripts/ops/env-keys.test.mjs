// node --test scripts/ops/env-keys.test.mjs
//
// env-keys.sh must never print a value, whatever the key is called.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

const script = join(dirname(fileURLToPath(import.meta.url)), 'env-keys.sh');
const dir = mkdtempSync(join(tmpdir(), 'env-keys-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const file = join(dir, 'env');
writeFileSync(
  file,
  [
    '# OLD_TOKEN=leak-comment',
    'APP_ENVIRONMENT=leak-plain',
    'OPS_ALERT_TELEGRAM_BOT_TOKEN=leak-token',
    '  export SPACED_KEY = "leak-quoted # x"  ',
    'EMPTY=',
    'QUOTED_EMPTY=""',
    'TWICE=leak-first',
    'TWICE=',
    'WINDOWS=leak-crlf\r',
    'leak-continuation-line',
    '',
  ].join('\n'),
);
const run = (...args) => {
  const result = spawnSync('bash', [script, ...args], { encoding: 'utf8' });
  assert.doesNotMatch(result.stdout + result.stderr, /leak/);
  return result;
};

describe('env-keys.sh', () => {
  it('reports every name and only whether it has a value', () => {
    const { status, stdout, stderr } = run('--file', file);
    assert.equal(status, 0);
    assert.deepEqual(
      stdout.trim().split('\n').map((line) => line.split(/\s+/)),
      [
        ['set', 'APP_ENVIRONMENT'],
        ['set', 'OPS_ALERT_TELEGRAM_BOT_TOKEN'],
        ['set', 'SPACED_KEY'],
        ['empty', 'EMPTY'],
        ['empty', 'QUOTED_EMPTY'],
        ['empty', 'TWICE'],
        ['set', 'WINDOWS'],
      ],
    );
    assert.match(stderr, /1 line\(s\)/);
  });

  it('answers for the names it is asked about, missing ones included', () => {
    const { stdout } = run('--file', file, 'OPS_ALERT_TELEGRAM_BOT_TOKEN', 'NOT_THERE');
    assert.equal(stdout, 'set      OPS_ALERT_TELEGRAM_BOT_TOKEN\nmissing  NOT_THERE\n');
  });

  it('refuses a pasted value and an unknown option without repeating them', () => {
    assert.equal(run('--file', file, 'NAME=leak-pasted').status, 2);
    assert.equal(run('--leak-option').status, 2);
    assert.equal(run('--file', join(dir, 'absent')).status, 1);
  });
});
