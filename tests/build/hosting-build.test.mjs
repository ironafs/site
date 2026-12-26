import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allFiles, dist, visibleText } from './lib.mjs';
import { privacy } from '../../src/content/privacy.ts';
import contract from '../fixtures/hosting-contract.json' with { type: 'json' };
import { workerInputs } from '../../tools/deploy/deploy.mjs';
import { assetInventory } from '../../tools/deploy/files.mjs';
import { validateHeaders } from '../../tools/build-cloudflare.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cloudflare = join(root, 'dist-cloudflare');
const files = dir => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => relative(dir, join(entry.parentPath, entry.name))).sort();
const hashes = dir => Object.fromEntries(files(dir).map(file =>
  [file, createHash('sha256').update(readFileSync(join(dir, file))).digest('hex')]));
const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'ironafs-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the ordinary build is Astro alone and Cloudflare contains exactly its bytes plus _headers', () => {
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(scripts.build, 'astro build');
  assert.equal(scripts['build:cloudflare'], 'npm run build && node tools/build-cloudflare.mjs');
  const candidate = hashes(cloudflare);
  assert.ok(candidate._headers);
  delete candidate._headers;
  assert.equal(existsSync(join(dist, '_headers')), false);
  assert.deepEqual(candidate, hashes(dist));
  assert.ok(!Object.keys(candidate).some(file => /^(?:privacy\/analytics-policy(?:[/.]|$)|worker\/|src\/hosting\/|wrangler\.jsonc$)/.test(file)));
});

test('the Cloudflare candidate ships the hosting disclosure in its privacy page', () => {
  const page = readFileSync(join(cloudflare, 'privacy/index.html'), 'utf8');
  const hosting = /<h2 id="hosting">[^<]*<\/h2>\s*<p>([\s\S]*?)<\/p>/.exec(page);
  assert.ok(hosting);
  const text = visibleText(hosting[1]);
  assert.match(text, /^Cloudflare serves this site and receives your IP address\./);
  assert.equal(text, privacy.hosting.text);
});

test('a second Astro and Cloudflare build drops a deleted public asset and leaves dist byte-for-byte untouched', t => {
  const dir = temp(t);
  mkdirSync(join(dir, 'src/pages'), { recursive: true });
  mkdirSync(join(dir, 'public'));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  writeFileSync(join(dir, 'src/pages/index.astro'), '<html><body>Build fixture</body></html>');
  const asset = join(dir, 'public/old.txt');
  writeFileSync(asset, 'Old asset');
  const build = () => {
    // The fixture's page never loads the milestones, but a later one must not inherit CI's push-build settings.
    const env = { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' };
    delete env.MILESTONES_FILE;
    delete env.MILESTONES_REQUIRE_LIVE;
    execFileSync(join(root, 'node_modules/.bin/astro'), ['build'], { cwd: dir, env });
    const ordinary = join(dir, 'dist');
    const before = hashes(ordinary);
    execFileSync(process.execPath, [join(root, 'tools/build-cloudflare.mjs')], { cwd: dir, env });
    assert.deepEqual(hashes(ordinary), before);
    assert.ok(!('_headers' in before));
  };
  build();
  const copied = join(dir, 'dist-cloudflare/old.txt');
  assert.equal(readFileSync(copied, 'utf8'), 'Old asset');
  rmSync(asset);
  build();
  assert.equal(existsSync(copied), false);
  assert.doesNotMatch(readFileSync(join(dir, 'dist-cloudflare/_headers'), 'utf8'), /old\.txt/);
});

test('_headers gives each inventory URL exactly its rule and specializes the manifest once', () => {
  const body = readFileSync(join(cloudflare, '_headers'), 'utf8').trimEnd();
  const rules = body.split(/\n(?=\/)/).map(rule => rule.split('\n'));
  assert.ok(rules.length <= 90);
  for (const line of body.split('\n')) assert.ok(line.length <= 2000);
  assert.deepEqual(rules.filter(([path]) => path === '/*'), [[
    '/*', ...Object.entries(contract.security).map(([name, value]) => '  ' + name + ': ' + value),
  ]]);
  assert.deepEqual(rules.filter(([path]) => path === '/_astro/*'), [['/_astro/*', '  Cache-Control: ' + contract.cache.immutable]]);
  const actual = rules.filter(([path]) => !['/*', '/_astro/*'].includes(path)).sort();
  const expected = [];
  for (const file of allFiles().filter(file => !file.startsWith('_astro/'))) {
    const extension = extname(file).slice(1);
    let path = '/' + file;
    if (file === '404.html') path = '/404';
    else if (extension === 'html') {
      assert.match(file, /(?:^|\/)index\.html$/);
      path = path.slice(0, -'index.html'.length);
    }
    const value = file === '404.html' ? contract.cache.notFoundPage :
      contract.weekExtensions.includes(extension) ? contract.cache.week : contract.cache.revalidate;
    assert.ok(['html', 'js', 'css', ...contract.weekExtensions].includes(extension), file);
    const rule = [path, '  Cache-Control: ' + value];
    if (path === '/site.webmanifest') rule.push('  Content-Type: ' + contract.manifestType);
    if (path.endsWith('/')) rule.push('  Vary: ' + contract.pageVary);
    expected.push(rule);
  }
  assert.deepEqual(actual, expected.sort());
});

test('the assembler rejects unclassified assets, overlapping cache rules, and platform rule limits', t => {
  const dir = temp(t);
  mkdirSync(join(dir, 'dist'));
  const asset = join(dir, 'dist/unknown.bin');
  writeFileSync(asset, 'Unknown asset');
  assert.throws(() => execFileSync(process.execPath, [join(root, 'tools/build-cloudflare.mjs')], { cwd: dir, stdio: 'pipe' }),
    /No cache rule for unknown\.bin/);
  const cache = { 'Cache-Control': 'no-cache' };
  assert.throws(() => validateHeaders([['/same', cache], ['/same', cache]]), /overlap/);
  assert.throws(() => validateHeaders([['/*', cache], ['/same', cache]]), /overlap/);
  assert.throws(() => validateHeaders([['/_astro/literal.js', cache]]), /literal/);
  assert.throws(() => validateHeaders([['/' + 'a'.repeat(2000), cache]]), /2,000/);
  assert.throws(() => validateHeaders(Array.from({ length: 91 }, (_, i) => ['/' + i, cache])), /90/);
});

test('Wrangler shapes the checked candidate and carries no deployment or remote-binding config', () => {
  const config = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8').replace(/^\/\/.*\n/gm, ''));
  assert.deepEqual(Object.keys(config).sort(),
    ['assets', 'compatibility_date', 'main', 'name', 'observability', 'preview_urls', 'workers_dev'].sort());
  assert.match(config.compatibility_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(config.main, 'worker/index.mjs');
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.observability, { enabled: false });
  assert.deepEqual(config.assets, {
    directory: './dist-cloudflare', binding: 'ASSETS', not_found_handling: '404-page',
    html_handling: 'auto-trailing-slash', run_worker_first: [contract.policy.path],
  });
});

test('every checkout in the npm test job disables persisted credentials', () => {
  const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  const jobs = workflow.split('\njobs:\n')[1].split(/^ {2}(?=[\w-]+:[ \t]*(?:#.*)?$)/m).slice(1);
  const testJobs = jobs.filter(job => /^ {6}(?:- | {2})run: npm test[ \t]*(?:#.*)?$/m.test(job));
  assert.ok(testJobs.length, 'CI runs npm test');
  for (const job of testJobs) {
    const steps = job.split(/^ {6}- /m).slice(1);
    const checkouts = steps.filter(step => /(?:^|\n {8})uses: ['"]?actions\/checkout@/.test(step));
    assert.ok(checkouts.length, 'the npm test job checks out the repository');
    for (const [index, checkout] of checkouts.entries()) {
      const inputs = /^ {8}with:[ \t]*(?:#.*)?\n((?: {10}[^\n]*\n?)+)/m.exec(checkout)?.[1] ?? '';
      assert.match(inputs, /^ {10}persist-credentials: false[ \t]*(?:#.*)?$/m,
        job.split(':', 1)[0] + ' checkout ' + (index + 1) + ' must set persist-credentials: false');
    }
  }
});

test('the deploy copies the full Worker import graph and keeps it and the configuration out of assets', () => {
  const inputs = new Set(['wrangler.jsonc']);
  function walk(file) {
    if (inputs.has(file)) return;
    inputs.add(file);
    const source = readFileSync(join(root, file), 'utf8');
    const specifiers = JSON.parse(execFileSync(process.execPath, [
      '--experimental-vm-modules', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
        import { readFileSync } from 'node:fs';
        import { SourceTextModule } from 'node:vm';
        const { moduleRequests } = new SourceTextModule(readFileSync(0, 'utf8'));
        console.log(JSON.stringify(moduleRequests.map(request => request.specifier)));
      `,
    ], { input: source, encoding: 'utf8' }));
    for (const specifier of specifiers) {
      assert.ok(specifier.startsWith('.'), specifier);
      walk(join(dirname(file), specifier));
    }
  }
  const config = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8').replace(/^\/\/.*\n/gm, ''));
  walk(config.main);
  assert.deepEqual(['wrangler.jsonc', ...workerInputs].sort(), [...inputs].sort());
  for (const file of inputs) assert.equal(existsSync(join(cloudflare, file)), false);
});

test('the external Cloudflare inventory records every asset size and SHA-256', () => {
  assert.equal(existsSync(join(cloudflare, 'inventory.json')), false);
  const entries = JSON.parse(readFileSync(join(root, 'inventory.json'), 'utf8'));
  const actual = files(cloudflare).map(path => {
    const bytes = readFileSync(join(cloudflare, path));
    assert.ok(path.split('/').every(part => !part.startsWith('.')));
    return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  assert.deepEqual(entries, actual);
  assert.ok(entries.some(file => file.path === '_headers'));
});

test('Cloudflare assembly fails on dot-files and dot-directories', t => {
  const dir = temp(t);
  mkdirSync(join(dir, 'dist/_astro/.hidden'), { recursive: true });
  const build = () => execFileSync(process.execPath, [join(root, 'tools/build-cloudflare.mjs')], { cwd: dir, stdio: 'pipe' });
  assert.throws(build, /cannot include dot-files/);
  rmSync(join(dir, 'dist/_astro/.hidden'), { recursive: true });
  writeFileSync(join(dir, 'dist/_astro/.hidden.js'), 'hidden fixture');
  assert.throws(build, /cannot include dot-files/);
});

test('asset validation rejects files or counts over the platform limits', t => {
  const dir = temp(t);
  writeFileSync(join(dir, '_headers'), 'headers');
  const large = join(dir, 'oversize');
  writeFileSync(large, '');
  truncateSync(large, 25 * 1024 * 1024 + 1);
  assert.throws(() => assetInventory(dir), /size or count limit/);
  rmSync(large);
  // Simulate the oversized listing without creating 20,001 files on disk.
  const listing = t.mock.method(fs, 'readdirSync', () => Array(20_001).fill('_headers'));
  syncBuiltinESMExports();
  try { assert.throws(() => assetInventory(dir), /size or count limit/); }
  finally {
    listing.mock.restore();
    syncBuiltinESMExports();
  }
});
