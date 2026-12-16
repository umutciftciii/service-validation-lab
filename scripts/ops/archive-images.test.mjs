// node --test scripts/ops/archive-images.test.mjs
//
// archive-images.sh run for real against a fake `docker` on PATH whose `save`
// writes a genuine OCI-layout tar and whose `load` reads one back. Each test
// says what is left in Docker and on the archive disk afterwards — above all
// that nothing leaves Docker before its archive has been read back intact.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

const script = join(dirname(fileURLToPath(import.meta.url)), 'archive-images.sh');
const workspaces = [];
after(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true });
});

const FAKE_DOCKER = String.raw`#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const statePath = process.env.FAKE_DOCKER_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args);
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
save();
const sha = (text) => createHash('sha256').update(text).digest('hex');
const lines = (list) => process.stdout.write(list.map((l) => l + '\n').join(''));

if (args[0] === 'images') lines(Object.keys(state.images));
else if (args[0] === 'ps') lines(state.containers);
else if (args[0] === 'image' && args[1] === 'inspect') {
  const image = state.images[args[args.length - 1]];
  if (!image) process.exit(1);
  lines([args.includes('{{.Created}}') ? image.created : image.id]);
} else if (args[0] === 'image' && args[1] === 'rm') {
  if (state.containers.includes(args[2])) process.exit(1);
  delete state.images[args[2]];
  save();
} else if (args[0] === 'save') {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-save-'));
  fs.mkdirSync(path.join(work, 'blobs/sha256'), { recursive: true });
  const blob = (text) => { fs.writeFileSync(path.join(work, 'blobs/sha256', sha(text)), text); return 'blobs/sha256/' + sha(text); };
  const manifest = args.slice(3).map((name) => ({ Config: blob(name), RepoTags: [name], Layers: [blob('layer of ' + name), blob('shared layer')] }));
  if (state.saveLosesLayer) fs.rmSync(path.join(work, manifest[0].Layers[0]));
  fs.writeFileSync(path.join(work, 'manifest.json'), JSON.stringify(manifest));
  execFileSync('tar', ['-cf', args[2], '-C', work, 'blobs', 'manifest.json']);
  fs.rmSync(work, { recursive: true });
} else if (args[0] === 'load') {
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', args[2], 'manifest.json'], { encoding: 'utf8' }));
  for (const image of manifest) state.images[image.RepoTags[0]] = { id: 'sha256:' + path.basename(image.Config), created: '2026-01-01T00:00:00Z' };
  save();
} else process.exit(99);
`;

const TARGETS = ['api', 'web', 'admin', 'migrate'];
const [OLDEST, OLD, PREVIOUS, CURRENT] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40));
const CREATED = { [OLDEST]: '2026-12-01', [OLD]: '2026-12-02', [PREVIOUS]: '2026-12-03', [CURRENT]: '2026-12-04' };
const FOREIGN = ['dream-api:' + OLDEST, 'postgres:16.6-alpine', 'taktic-api:latest', 'taktic-uat-api:' + OLDEST];

async function workspace(overrides = {}) {
  const { createHash } = await import('node:crypto');
  const root = mkdtempSync(join(tmpdir(), 'taktic-archive-test-'));
  workspaces.push(root);
  const bin = join(root, 'bin');
  const dir = join(root, 'External HD', 'images');
  mkdirSync(bin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
  chmodSync(join(bin, 'docker'), 0o755);
  const images = {};
  for (const [commit, created] of Object.entries(CREATED)) {
    for (const target of TARGETS) {
      const name = `taktic-${target}:${commit}`;
      images[name] = { id: 'sha256:' + createHash('sha256').update(name).digest('hex'), created: `${created}T00:00:00Z` };
    }
  }
  for (const name of FOREIGN) images[name] = { id: 'sha256:foreign', created: '2020-01-01T00:00:00Z' };
  const statePath = join(root, 'state.json');
  const containers = ['api', 'web', 'admin'].map((t) => `taktic-${t}:${CURRENT}`).concat('dream-api:' + OLDEST, 'postgres:16.6-alpine');
  writeFileSync(statePath, JSON.stringify({ images, containers, calls: [], ...overrides }));
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const run = (command, ...args) => {
    const result = spawnSync('bash', [script, command, '--dir', dir, ...args], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, TMPDIR: root, FAKE_DOCKER_STATE: statePath },
    });
    return { code: result.status, text: result.stdout + result.stderr };
  };
  const inDocker = () => Object.keys(state().images);
  const setInDocker = (commit) => TARGETS.filter((t) => inDocker().includes(`taktic-${t}:${commit}`)).length;
  return { dir, state, run, inDocker, setInDocker, initial: images, patch: (p) => writeFileSync(statePath, JSON.stringify({ ...state(), ...p })) };
}

const removals = (ws) => ws.state().calls.filter((args) => args.includes('rm'));

describe('archive-images.sh', () => {
  it('rotate without --apply only prints the plan', async () => {
    const ws = await workspace();
    const { code, text } = ws.run('rotate');
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(`in use, stays: +${CURRENT}`));
    assert.match(text, new RegExp(`rollback, stays: +${PREVIOUS}`));
    assert.match(text, new RegExp(`leaves Docker: +${OLD}`));
    assert.match(text, new RegExp(`leaves Docker: +${OLDEST}`));
    assert.deepEqual(readdirSync(ws.dir), []);
    assert.deepEqual(ws.state().images, ws.initial);
  });

  it('rotate --apply archives every set, then keeps the running and the newest rollback set', async () => {
    const ws = await workspace();
    const { code, text } = ws.run('rotate', '--apply');
    assert.equal(code, 0, text);
    assert.deepEqual(readdirSync(ws.dir).sort(), [OLDEST, OLD, PREVIOUS, CURRENT]);
    assert.deepEqual([OLDEST, OLD, PREVIOUS, CURRENT].map(ws.setInDocker), [0, 0, 4, 4]);
    for (const name of FOREIGN) assert.ok(ws.inDocker().includes(name), `${name} must stay`);
    for (const args of removals(ws)) assert.ok(!args.some((a) => a.startsWith('-')), 'never forced');
    // A second run has nothing left to do.
    const again = ws.run('rotate', '--apply');
    assert.equal(again.code, 0, again.text);
    assert.equal(removals(ws).length, 8);
  });

  it('a set a container still uses stays, however old it is', async () => {
    const ws = await workspace();
    ws.patch({ containers: ws.state().containers.concat('taktic-web:' + OLDEST) });
    const { code, text } = ws.run('rotate', '--apply');
    assert.equal(code, 0, text);
    assert.deepEqual([OLDEST, OLD, PREVIOUS, CURRENT].map(ws.setInDocker), [4, 0, 4, 4]);
  });

  it('refuses to rotate when no container shows which set is current', async () => {
    const ws = await workspace({ containers: ['postgres:16.6-alpine'] });
    assert.equal(ws.run('rotate', '--apply').code, 1);
    assert.deepEqual(ws.state().images, ws.initial);
  });

  it('restore brings back the same image ids', async () => {
    const ws = await workspace();
    ws.run('rotate', '--apply');
    const { code, text } = ws.run('restore', OLDEST);
    assert.equal(code, 0, text);
    for (const target of TARGETS) {
      const name = `taktic-${target}:${OLDEST}`;
      assert.equal(ws.state().images[name].id, ws.initial[name].id);
    }
  });

  it('a new archive with a missing layer is not kept, and nothing leaves Docker', async () => {
    const ws = await workspace({ saveLosesLayer: true });
    const { code, text } = ws.run('rotate', '--apply');
    assert.equal(code, 1);
    assert.match(text, /incomplete/);
    assert.deepEqual(readdirSync(ws.dir), [`.partial-${OLDEST}`]);
    assert.deepEqual(ws.state().images, ws.initial);
  });

  it('an archive damaged on the disk stops verify, restore and rotate', async () => {
    const ws = await workspace();
    assert.equal(ws.run('save', OLDEST).code, 0);
    const path = join(ws.dir, OLDEST, 'images.tar');
    const bytes = readFileSync(path);
    const at = bytes.indexOf('layer of taktic-web');
    assert.ok(at > 0);
    bytes[at] = 'X'.charCodeAt(0);
    writeFileSync(path, bytes);
    for (const args of [['verify', OLDEST], ['restore', OLDEST], ['rotate', '--apply']]) {
      const { code, text } = ws.run(...args);
      assert.equal(code, 1, args[0]);
      assert.match(text, /damaged/);
    }
    assert.deepEqual(ws.state().images, ws.initial);
    assert.ok(!ws.state().calls.some((args) => args[0] === 'load'));
    assert.deepEqual(readdirSync(ws.dir), [OLDEST], 'no unpacked copy is left behind');
  });

  it('an image rebuilt since it was archived is not taken for the archived one', async () => {
    const ws = await workspace();
    ws.run('save', OLDEST);
    const { images } = ws.state();
    images[`taktic-api:${OLDEST}`].id = 'sha256:' + '0'.repeat(64);
    ws.patch({ images });
    const { code, text } = ws.run('rotate', '--apply');
    assert.equal(code, 1);
    assert.match(text, /is not the archived image/);
    assert.deepEqual(removals(ws), []);
  });

  it('an unmounted disk stops it instead of filling the internal one', async () => {
    const ws = await workspace();
    rmSync(resolve(ws.dir, '..'), { recursive: true });
    const { code, text } = ws.run('rotate', '--apply');
    assert.equal(code, 1);
    assert.match(text, /is the disk mounted/);
    assert.ok(!existsSync(ws.dir));
    assert.deepEqual(ws.state().images, ws.initial);
  });

  it('refuses a short commit and a rotation that keeps no rollback set', async () => {
    const ws = await workspace();
    assert.equal(ws.run('save', OLDEST.slice(0, 12)).code, 1);
    assert.equal(ws.run('rotate', '--keep', '0', '--apply').code, 1);
    assert.deepEqual(ws.state().images, ws.initial);
  });
});
