import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { dist, htmlFiles } from './lib.mjs';
import { securityHeaders } from '../../src/hosting/headers.mjs';
import { BUDGET_BYTES, heroBundleGzip, requireHeroFiles, threeDChunks } from '../../tools/bundle-size.mjs';

const tool = fileURLToPath(new URL('../../tools/bundle-size.mjs', import.meta.url));

test('the 3D bundle (three.js, the hero scene and the glyphs) is built, split from the page scripts and within 300 KB gzip', () => {
  const { chunks, total } = heroBundleGzip();
  assert.ok(chunks.some(chunk => chunk.file.startsWith('scene.')), 'the scene chunk is a dynamic import of the hero loader');
  assert.ok(chunks.every(chunk => chunk.roots.length === 1 && chunk.roots[0] === 'hero'), 'only the hero reaches the 3D bundle');
  assert.equal(new Set(chunks.map(chunk => chunk.file)).size, chunks.length, 'no chunk counted twice');
  assert.ok(total > 50 * 1024, `three.js is in it (${total} bytes gzip)`);
  assert.ok(total <= BUDGET_BYTES, `hero bundle ${total} bytes gzip is over ${BUDGET_BYTES}`);
  const run = spawnSync(process.execPath, [tool], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /3D total: [\d.]+ KB gzip/);
});

test('the size check fails above the budget: the CLI exits non-zero on a fake over-budget chunk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hero-bundle-'));
  mkdirSync(join(dir, '_astro'));
  writeFileSync(join(dir, '_astro', 'Hero.astro_astro_type_script_index_0_lang.x.js'), 'import("./scene.x.js");');
  // incompressible bytes: random data does not shrink under gzip
  const noise = Buffer.from(Array.from({ length: BUDGET_BYTES + 4096 }, () => Math.floor(Math.random() * 256)));
  writeFileSync(join(dir, '_astro', 'scene.x.js'), noise);
  assert.ok(heroBundleGzip(dir).total > BUDGET_BYTES);
  const run = spawnSync(process.execPath, [tool, dir], { encoding: 'utf8' });
  assert.notEqual(run.status, 0, 'the CLI rejects an over-budget bundle');
  assert.match(run.stderr, /over budget/);
  assert.match(run.stdout, /3D total: [\d.]+ KB gzip/);
});

// Vite emits a root-relative literal and coerces the importing script's URL to a string.
function workerPath(source) {
  const match = /^new\s+Worker\s*\(\s*new\s+URL\s*\(\s*(["'`])(\/_astro\/probe-worker-[\w-]+\.js)\1\s*,\s*(["'`])\3\s*\+\s*import\.meta\.url\s*\)\s*,\s*\{\s*type\s*:\s*(["'`])module\4\s*\}\s*\)/.exec(source);
  assert.ok(match, 'expected a literal module worker URL');
  return match[2];
}

test('the phone probe is an external page asset outside 3D', t => {
  const csp = securityHeaders['Content-Security-Policy'];
  assert.doesNotMatch(csp, /\b(?:child|worker)-src\b/);
  assert.match(csp, /\bscript-src\s+[^;]*'self'/);
  const builds = [dist, join(dist, '../dist-cloudflare')];
  const paths = builds.map(directory => {
    const files = join(directory, '_astro');
    const js = file => readFileSync(join(files, file), 'utf8');
    const three = new Set(threeDChunks(directory).map(chunk => chunk.file));
    for (const name of requireHeroFiles(directory)) assert.ok(three.has(name));
    const sites = new Map(), reported = new Set();
    const size = file => {
      if (directory === dist && !reported.has(file)) {
        t.diagnostic(file + ' ' + gzipSync(js(file), { level: 9 }).length + ' bytes gzip');
        reported.add(file);
      }
    };
    function eager(file, visited = new Set()) {
      if (visited.has(file)) return visited;
      visited.add(file);
      assert.ok(!three.has(file), file + ' loaded eagerly');
      assert.ok(!file.startsWith('probe-worker-'), file + ' is a worker, not a page script');
      const source = js(file);
      for (const match of source.matchAll(/\bnew\s+Worker\b/g)) {
        sites.set(file + ':' + match.index, { file, path: workerPath(source.slice(match.index)) });
      }
      for (const [, next] of source.matchAll(/(?:from|import)\s*["'`]\.\/([^"'`]+\.js)["'`]/g)) eager(next, visited);
      return visited;
    }

    const roots = [];
    for (const page of htmlFiles()) {
      const html = readFileSync(join(directory, page), 'utf8');
      const scripts = [];
      for (const [tag] of html.matchAll(/<(?:link|script)\b[^>]*>/gi)) {
        if (/^<link/i.test(tag) && !/\brel=["'][^"']*\b(?:module)?preload\b/i.test(tag)) continue;
        const url = /\b(?:href|src)=["']([^"']+)["']/i.exec(tag)?.[1];
        if (!url) continue;
        const path = decodeURIComponent(new URL(url, 'https://example.invalid/' + page).pathname);
        if (!path.startsWith('/_astro/') || !path.endsWith('.js')) continue;
        const file = path.slice('/_astro/'.length);
        eager(file);
        if (/^<script/i.test(tag)) scripts.push(file);
      }
      for (const name of page === 'index.html' ? ['Hero', 'RustLogo'] : page === '404.html' ? ['RustLogo'] : []) {
        const entries = scripts.filter(file => file.startsWith(name + '.astro_astro_type_script'));
        assert.equal(entries.length, 1, page + ' ' + name);
        const graph = eager(entries[0]);
        graph.forEach(size);
        roots.push(graph);
      }
    }
    assert.equal(roots.length, 3);
    assert.equal(sites.size, 1, 'one external graphics worker constructor shared by hero and logos');
    const [{ file, path }] = sites.values();
    for (const root of roots) assert.ok(root.has(file), file + ' shared by every root');
    const workers = readdirSync(files).filter(name => name.startsWith('probe-worker'));
    assert.equal(workers.length, 1);
    const [worker] = workers;
    assert.match(worker, /^probe-worker-[\w-]+\.js$/);
    assert.equal(path, '/_astro/' + worker);
    assert.ok(!three.has(worker));
    const source = js(worker);
    assert.ok(source.trim().length);
    assert.doesNotMatch(source, /\b(?:import|importScripts)\b|\bexport\b[^;]*\bfrom\b/);
    size(worker);
    return path;
  });
  assert.equal(paths[0], paths[1]);
});
