// node --test scripts/ops/offsite-backup.test.mjs
//
// offsite-backup.sh and offsite-copy.sh run for real — real openssl, real tar —
// with the two machines as two directories. Faked: the dump and restore scripts
// they call (covered elsewhere), `ssh` (runs the command in the host's
// directory), the keychain, launchd and the notification.

import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

const opsDir = dirname(fileURLToPath(import.meta.url));
const PLAIN_TEXT = 'okunabilir metin';
const workspaces = [];
after(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true });
});

const FAKES = {
  docker: 'exit 0',
  ssh: `[ -z "\${FAKE_SSH_DOWN:-}" ] || exit 255
while [ "$1" = -o ]; do shift 2; done
shift; cd "$FAKE_HOST_HOME" && exec bash -c "$*"`,
  // Both sides of the keychain: "security -i" reads the item from stdin.
  security: `if [ "$1" = -i ]; then sed 's/.* -w //' > "$FAKE_KEYCHAIN"; else cat "$FAKE_KEYCHAIN" 2>/dev/null || exit 44; fi`,
  osascript: 'echo "$2" >> "$FAKE_NOTIFICATIONS"',
  launchctl: 'echo "$*" >> "$FAKE_LAUNCHCTL"',
};

const FAKE_DB = `while [ "$#" -gt 0 ]; do [ "$1" = --out ] && out="$2"; shift; done
[ -z "\${FAKE_DB_FAILS:-}" ] || exit 1
mkdir -p "$out"; f="$out/taktic-db-x.dump"
printf 'müşteri kaydı ${PLAIN_TEXT}' > "$f"; echo x > "$f.sha256"
printf 'migrations_applied=111\\nlast_migration=m\\npublic_tables=80\\nrepo_head=abc\\nrows.User=3\\n' > "$f.manifest"
echo "BACKUP_FILE=$f"`;
const FAKE_UPLOADS = `while [ "$#" -gt 0 ]; do [ "$1" = --out ] && out="$2"; shift; done
mkdir -p "$out"; f="$out/taktic-uploads-x.tar.gz"; echo arşiv > "$f"; echo "UPLOADS_ARCHIVE=$f"`;
const FAKE_REHEARSAL = `echo "$*" > "$FAKE_REHEARSAL_ARGS"; cat "$2" > "$FAKE_REHEARSAL_ARGS.dump"; exit "\${FAKE_REHEARSAL_EXIT:-0}"`;

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'taktic-offsite-test-'));
  workspaces.push(root);
  const at = (...parts) => join(root, ...parts);
  for (const dir of ['bin', 'tmp', 'host/repo/scripts/ops', 'host/Backups', 'laptop']) mkdirSync(at(dir), { recursive: true });
  for (const [name, body] of Object.entries(FAKES)) {
    writeFileSync(at('bin', name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(at('bin', name), 0o755);
  }
  const ops = at('host/repo/scripts/ops');
  for (const name of ['lib.sh', 'offsite-backup.sh', 'offsite-copy.sh']) copyFileSync(join(opsDir, name), join(ops, name));
  writeFileSync(join(ops, 'backup-db.sh'), FAKE_DB);
  writeFileSync(join(ops, 'backup-uploads.sh'), FAKE_UPLOADS);
  writeFileSync(join(ops, 'restore-rehearsal.sh'), FAKE_REHEARSAL);
  writeFileSync(at('host/repo/.env'), `DATABASE_PASSWORD=${PLAIN_TEXT}\nOTHER=1\n`);

  const run = (script, args, env = {}) => {
    const result = spawnSync('bash', [join(ops, script), ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${at('bin')}:${process.env.PATH}`,
        HOME: at('laptop'),
        TMPDIR: at('tmp'),
        TAKTIC_BACKUP_DIR: at('host/Backups/taktic'),
        FAKE_HOST_HOME: at('host'),
        FAKE_KEYCHAIN: at('keychain'),
        FAKE_NOTIFICATIONS: at('notifications'),
        FAKE_LAUNCHCTL: at('launchctl'),
        FAKE_REHEARSAL_ARGS: at('rehearsal'),
        ...env,
      },
    });
    return { code: result.status, output: result.stdout + result.stderr };
  };
  const hostDir = at('host/Backups/taktic/offsite');
  const copyDir = at('laptop/Backups/taktic-offsite');
  const bundles = (dir) => readdirSync(dir).filter((name) => name.endsWith('.tar.cms')).sort();
  return {
    at, hostDir, copyDir, bundles,
    init: () => run('offsite-copy.sh', ['init', '--source', 'user@host']),
    backup: (env) => run('offsite-backup.sh', ['run'], env),
    pull: (env) => run('offsite-copy.sh', ['pull'], env),
    rehearse: (env) => run('offsite-copy.sh', ['rehearse'], env),
    run,
    notifications: () => (existsSync(at('notifications')) ? readFileSync(at('notifications'), 'utf8').trim().split('\n') : []),
  };
}

function ok(result) {
  assert.equal(result.code, 0, result.output);
  return result;
}

const stampName = (date) => `taktic-offsite-${date.toISOString().replace(/[-:]|\.\d+/g, '')}.tar.cms`;
const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000);

function everyFile(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

describe('offsite backup', () => {
  it('goes from the host to the other machine encrypted, and restores there', () => {
    const w = workspace();
    ok(w.init());
    ok(w.backup());
    ok(w.pull());
    assert.deepEqual(w.bundles(w.copyDir), w.bundles(w.hostDir));
    assert.equal(w.bundles(w.copyDir).length, 1);

    // Nothing readable on either side, and no work directory left.
    for (const file of [...everyFile(w.at('host/Backups')), ...everyFile(w.copyDir)]) {
      assert.ok(!readFileSync(file).includes(PLAIN_TEXT), file);
    }
    assert.deepEqual(readdirSync(w.hostDir).filter((name) => /^\.(work|lock)/.test(name)), []);

    const rehearsal = ok(w.rehearse());
    assert.ok(!rehearsal.output.includes(PLAIN_TEXT));
    assert.match(rehearsal.output, /configuration: 2 keys/);
    assert.match(readFileSync(w.at('rehearsal.dump'), 'utf8'), new RegExp(PLAIN_TEXT));
    assert.match(readFileSync(join(w.copyDir, 'rehearsals.log'), 'utf8'), / {2}PASS {2}taktic-offsite-/);
    assert.deepEqual(readdirSync(w.at('tmp')), []);
  });

  it('keeps the private key out of every file and message, and never replaces it', () => {
    const w = workspace();
    const first = ok(w.init());
    const key = readFileSync(w.at('keychain'), 'utf8').trim();
    assert.ok(key.length > 1000);
    ok(w.init());
    assert.equal(readFileSync(w.at('keychain'), 'utf8').trim(), key);
    assert.ok(!first.output.includes(key.slice(0, 40)));
    for (const file of [...everyFile(w.at('host')), ...everyFile(w.copyDir)]) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /PRIVATE KEY-----\n/);
      assert.ok(!readFileSync(file, 'utf8').includes(key.slice(0, 40)), file);
    }
  });

  it('leaves no bundle and no plain text behind when the dump fails', () => {
    const w = workspace();
    ok(w.init());
    assert.notEqual(w.backup({ FAKE_DB_FAILS: '1' }).code, 0);
    assert.deepEqual(readdirSync(w.hostDir), ['recipient.pem']);
  });

  it('refuses to run without the recipient or the configuration', () => {
    const w = workspace();
    assert.match(w.backup().output, /no recipient certificate/);
    ok(w.init());
    rmSync(w.at('host/repo/.env'));
    assert.match(w.backup().output, /could not be restored/);
  });

  it('does not keep a damaged bundle, or one encrypted for another key', () => {
    const w = workspace();
    ok(w.init());
    ok(w.backup());
    const [name] = w.bundles(w.hostDir);
    const bytes = readFileSync(join(w.hostDir, name));
    writeFileSync(join(w.hostDir, name), bytes.subarray(0, bytes.length - 10));
    const damaged = w.pull();
    assert.equal(damaged.code, 1);
    assert.match(damaged.output, /checksum mismatch/);
    assert.deepEqual(w.bundles(w.copyDir), []);

    writeFileSync(join(w.hostDir, name), bytes);
    const manifest = join(w.hostDir, `${name}.manifest`);
    writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(/recipient_sha256=.*/, 'recipient_sha256=00'));
    assert.match(w.pull().output, /another key/);
    assert.deepEqual(readdirSync(w.copyDir).sort(), ['.last-alert', 'recipient.pem', 'source']);
  });

  it('says so, once a day, when backups stop coming — and deletes nothing then', () => {
    const w = workspace();
    ok(w.init());
    for (let i = 0; i < 40; i += 1) writeFileSync(join(w.copyDir, stampName(hoursAgo(40 + i))), 'x');
    for (let i = 0; i < 2; i += 1) {
      const result = w.pull({ FAKE_SSH_DOWN: '1' });
      assert.equal(result.code, 1);
      assert.match(result.output, /40 saat önce/);
    }
    assert.equal(w.notifications().length, 1);
    assert.equal(w.bundles(w.copyDir).length, 40);
  });

  it('reports an unreachable host without alarm while the newest copy is fresh', () => {
    const w = workspace();
    ok(w.init());
    writeFileSync(join(w.copyDir, stampName(hoursAgo(35))), 'x');
    assert.equal(w.pull({ FAKE_SSH_DOWN: '1' }).code, 1);
    assert.deepEqual(w.notifications(), []);
  });

  it('keeps the newest 30 and the first of each of 12 months here, the newest 14 on the host', () => {
    const w = workspace();
    ok(w.init());
    const days = Array.from({ length: 500 }, (_, i) => stampName(hoursAgo(24 * i + 1))).sort().reverse();
    for (const name of days) writeFileSync(join(w.copyDir, name), 'x');
    writeFileSync(join(w.copyDir, 'not-a-bundle.tar.cms'), 'x');
    ok(w.pull());
    const firsts = new Map(days.map((name) => [name.slice(15, 21), name]));
    const expected = new Set([...days.slice(0, 30), ...[...firsts.values()].slice(0, 12), 'not-a-bundle.tar.cms']);
    assert.deepEqual(w.bundles(w.copyDir), [...expected].sort());

    for (const name of days.slice(1, 21)) writeFileSync(join(w.hostDir, name), 'x');
    ok(w.backup());
    assert.equal(w.bundles(w.hostDir).length, 14);
    assert.ok(existsSync(join(w.hostDir, 'recipient.pem')));
  });

  it('records a rehearsal that failed, and cleans up after it', () => {
    const w = workspace();
    ok(w.init());
    ok(w.backup());
    ok(w.pull());
    assert.notEqual(w.rehearse({ FAKE_REHEARSAL_EXIT: '1' }).code, 0);
    assert.match(readFileSync(join(w.copyDir, 'rehearsals.log'), 'utf8'), / {2}FAIL {2}/);

    writeFileSync(w.at('keychain'), 'AAAA');
    assert.match(w.rehearse().output, /cannot be decrypted/);
    assert.deepEqual(readdirSync(w.at('tmp')), []);
  });

  it('installs and removes its schedules', () => {
    const w = workspace();
    ok(w.init());
    const agents = w.at('laptop/Library/LaunchAgents');
    assert.equal(w.run('offsite-backup.sh', ['install', '--at', '25:00']).code, 1);
    ok(w.run('offsite-backup.sh', ['install', '--at', '04:05']));
    ok(w.run('offsite-copy.sh', ['install']));
    assert.match(
      readFileSync(join(agents, 'com.taktick.offsite-backup.plist'), 'utf8'),
      /<key>Hour<\/key><integer>4<\/integer><key>Minute<\/key><integer>5<\/integer>/,
    );
    assert.match(readFileSync(join(agents, 'com.taktick.offsite-copy.plist'), 'utf8'), /<integer>3600<\/integer>/);
    ok(w.run('offsite-backup.sh', ['uninstall']));
    ok(w.run('offsite-copy.sh', ['uninstall']));
    assert.deepEqual(readdirSync(agents), []);
  });
});
