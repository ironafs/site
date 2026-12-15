import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { root, sha as synthetic, temp } from './deploy.mjs';
import { protectedInputs } from '../../tools/a3/candidate.mjs';
import { child } from '../../tools/a3/private.mjs';
import { assembleCloudflare } from '../../tools/build-cloudflare.mjs';
import { copyWorker, workerInputs, wrangler, writeConfig } from '../../tools/deploy/deploy.mjs';
import { snapshot } from '../../tools/deploy/files.mjs';

const runner = process.execArgv;
test.before(() => { process.execArgv = []; });
test.after(() => { process.execArgv = runner; });

export function terminal(...answers) {
  const input = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode(on) { this.isRaw = on; },
    pause() {},
    resume() {
      assert.ok(this.isRaw);
      queueMicrotask(() => {
        if (!answers.length) input.emit('end');
        else input.emit('data', Buffer.from(answers.shift() + '\r'));
      });
    },
  });
  const output = { isTTY: true, text: '', write(text) { this.text += text; } };
  return { input, output, timeout: 500 };
}

export const refused = { message: 'Private operation stopped' };

export function sessionTests(kind, start, send) {
  for (const interrupted of [false, true]) {
    test(kind + ' uses owner-only local IPC, loses baseline on ' + (interrupted ? 'interrupt' : 'finish'), async t => {
      const base = temp(t);
      const controller = new AbortController();
      const options = { base, signal: controller.signal };
      const listener = await start(options);
      t.after(() => listener.close());
      assert.equal(typeof listener.address, 'string');
      assert.ok(listener.address.startsWith(base + '/'));
      const directory = join(base, readdirSync(base)[0]);
      assert.equal(lstatSync(directory).mode & 0o777, 0o700);
      assert.equal(lstatSync(listener.address).mode & 0o777, 0o600);
      const { output } = terminal();
      await assert.rejects(start({ ...options, output }));
      assert.ok(output.text.includes(listener.address.slice(base.length + 1)));
      assert.match(output.text, /only if no session is listening/i);
      assert.ok(lstatSync(listener.address).isSocket());
      await assert.rejects(send({ gate: 'a'.repeat(64) }, options));
      await assert.rejects(send({ extra: 'synthetic-credential' }, options));
      if (interrupted) controller.abort();
      else await listener.close();
      await listener.done;
      assert.deepEqual(readdirSync(base), []);
      await assert.rejects(send({}, { base }));
    });
  }
}

export const digest = data => createHash('sha256').update(data).digest('base64');

// A small checked tree with a real header round trip and a dry-only CLI.
export async function checkedTree(t, repository = false) {
  const repo = temp(t);
  const dir = join(repo, 'scratch/a3');
  const cwd = join(dir, 'candidate');
  const assets = join(cwd, 'assets');
  const write = (file, data) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  for (const path of [...workerInputs, 'wrangler.jsonc', '.gitignore', 'tools/build-cloudflare.mjs',
    'tools/deploy/unpack.py', 'tests/fixtures/loopback-only.mjs']) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    copyFileSync(join(root, path), join(repo, path));
  }
  write(join(repo, 'tools/a3/hand.mjs'), '// fixture');
  write(join(repo, dirname(wrangler), '../package.json'), '{"version":"4.173.1"}');
  write(join(repo, wrangler), `
const fs = require('node:fs');
if (!process.argv.includes('--dry-run')) process.exit(1);
const out = process.argv.at(-1);
fs.mkdirSync(out);
fs.copyFileSync('worker/index.mjs', out + '/index.js');
`);
  const script = join(repo, 'scratch/git.sh');
  write(script, 'exec git -c user.name=Fixture -c user.email=fixture@example.invalid "$@"\n');
  const git = (cwd, ...args) => child({ role: 'public', command: '/bin/sh', args: [script, ...args], cwd },
    ({ code, stdout }) => { assert.equal(code, 0); return stdout.toString().trim(); });
  let sha = synthetic;
  if (repository) {
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'Main fixture', '-m', 'Assisted-by: none');
    sha = await git(repo, 'rev-parse', 'HEAD');
  }
  const source = join(dir, 'dist');
  for (const [file, data] of Object.entries({
    'index.html': '<title>Home</title><link rel="canonical" href="https://example.invalid/">',
    'privacy/index.html': '<title>Privacy</title><link rel="canonical" href="https://example.invalid/privacy/">',
    '404.html': '<title>Missing</title><p>Missing</p>',
    '_astro/main.js': 'script', 'intro-gate.js': 'intro', 'extra.css': 'body{}',
    'robots.txt': 'robots', 'image.png': 'image', 'site.webmanifest': '{}',
  })) write(join(source, file), data);
  copyWorker(repo, cwd);
  writeConfig(repo, cwd);
  mkdirSync(join(dir, 'inventory'));
  const inventory = join(dir, 'inventory/inventory.json');
  assembleCloudflare(source, assets, inventory);
  const identity = { sha, run_id: '91', run_attempt: '2', assets_artifact_id: '101', inventory_artifact_id: '102' };
  write(join(dir, 'checked.json'), JSON.stringify({
    identity, archives: [1, 2].map(i => Buffer.from(String(i).repeat(64), 'hex').toString('base64')),
    inventory: digest(readFileSync(inventory)), snapshot: snapshot(cwd, 'assets'), protected: protectedInputs(repo),
  }));
  return { repo, dir, cwd, assets, git, sha };
}
