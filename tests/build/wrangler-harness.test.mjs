import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLive } from '../../tools/check-live.mjs';
import { withWrangler, wranglerEnvironment } from '../fixtures/wrangler-harness.mjs';
import { startZoneProxy } from '../fixtures/zone-proxy.mjs';
import { allFiles } from './lib.mjs';
import contract from '../fixtures/hosting-contract.json' with { type: 'json' };

test('Wrangler gets a fresh HOME, a strict environment allowlist and loopback-only Node connections', () => {
  const saved = process.env.CLOUDFLARE_TEST_SENTINEL;
  try {
    process.env.CLOUDFLARE_TEST_SENTINEL = 'fixture';
    assert.deepEqual(wranglerEnvironment('/fixture/home'), {
      PATH: process.env.PATH, HOME: '/fixture/home', WRANGLER_SEND_METRICS: 'false',
    });
  } finally {
    if (saved === undefined) delete process.env.CLOUDFLARE_TEST_SENTINEL;
    else process.env.CLOUDFLARE_TEST_SENTINEL = saved;
  }
  const guard = fileURLToPath(new URL('../fixtures/loopback-only.mjs', import.meta.url));
  assert.equal(execFileSync(process.execPath, ['--import', guard, '--input-type=module', '-e',
    'import assert from "node:assert/strict"; import net from "node:net"; assert.throws(() => net.connect(80, "external.invalid"), /loopback/);',
  ], { encoding: 'utf8' }), '');
});

test('the loopback guard accepts TCP and IPC overloads and blocks external TCP hosts', () => {
  const guard = new URL('../fixtures/loopback-only.mjs', import.meta.url);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { Socket } from 'node:net';
    Socket.prototype.connect = (...args) => args;
    await import(${JSON.stringify(guard.href)});
    const socket = new Socket();
    const listener = () => {};
    const path = '/tmp/wrangler-test.sock';
    for (const args of [
      [{ port: 80, host: '127.0.0.1' }, listener],
      [[{ port: 80, host: '::1' }, listener]],
      [{ path }, listener],
      [[{ path }, listener]],
      [80], [80, listener], [80, 'localhost'], [80, 'localhost', listener],
      [path], [path, listener],
    ]) assert.deepEqual(socket.connect(...args), args);
    for (const args of [
      [{ port: 80, host: 'external.invalid' }, listener],
      [[{ port: 80, host: 'external.invalid' }, listener]],
      [80, 'external.invalid'], [80, 'external.invalid', listener], ['80', 'external.invalid', listener],
    ]) assert.throws(() => socket.connect(...args), /loopback/);
  `]);
});

test('the same candidate supplies Worker inputs and assets to local, staging and www contract checks', async t => {
  let scratch;
  let address;
  await withWrangler(async ({ url, directory, project }) => {
    scratch = directory;
    address = url;
    const root = fileURLToPath(new URL('../../', import.meta.url));
    for (const file of [
      'wrangler.jsonc', 'worker/index.mjs', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs',
      'dist-cloudflare/_headers', 'dist-cloudflare/index.html',
    ]) assert.deepEqual(readFileSync(join(project, file)), readFileSync(join(root, file)), file);
    assert.ok(!existsSync(join(project, 'dist-cloudflare/worker/index.mjs')));
    const log = [];
    assert.equal(await checkLive(url, { local: true, expectCountry: 'non-US', log: line => log.push(line) }), 0, log.join('\n'));
    for (const file of allFiles().filter(file => file.endsWith('.html'))) {
      const path = file === '404.html' ? '/404' : '/' + file.slice(0, -'index.html'.length);
      const reply = await fetch(url + path, { method: 'HEAD', redirect: 'manual', headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(reply.status, 200, path);
      assert.equal(reply.headers.get('Cache-Control'), path === '/404' ? 'no-cache, no-transform' : 'no-cache', path);
      assert.equal(reply.headers.get('Vary'), path === '/404' ? null : contract.pageVary, path);
    }
    for (const id of ['C2', 'C3', 'C6', 'C7']) {
      const observed = log.filter(line => line.startsWith(id + ' GET') && line.includes('observed'));
      // C2 has two pages; C7 also has its browser-shaped GET.
      assert.equal(observed.length, ['C2', 'C7'].includes(id) ? 16 : 8);
      for (const line of observed) t.diagnostic(line);
    }

    const proxy = await startZoneProxy(url);
    const weekPaths = allFiles().filter(file => !file.startsWith('_astro/') && file !== 'site.webmanifest' &&
      contract.weekExtensions.includes(extname(file).slice(1))).sort().map(file => '/' + file);
    try {
      for (const [host, staging] of [['staging.ironafs.org', true], ['www.ironafs.org', false]]) {
        const log = [];
        assert.equal(await checkLive('http://' + host, { connect: proxy.connect, staging, expectCountry: 'non-US', log: line => log.push(line) }), 0,
          log.join('\n'));
        assert.ok(proxy.decisions.some(entry => entry.host === host && entry.path === '/' && entry.decision === 'lookup'));
        assert.ok(proxy.decisions.some(entry => entry.host === host && entry.path === contract.policy.path && entry.decision === 'bypass'));
        for (const method of ['GET', 'HEAD']) {
          const observed = proxy.decisions.filter(entry => entry.host === host && entry.method === method)
            .map(entry => entry.path).filter(path => weekPaths.includes(path)).sort();
          assert.deepEqual(observed, weekPaths, host + ' ' + method + ' week-cache paths');
        }
      }
    } finally {
      await new Promise(resolve => proxy.server.close(resolve));
    }
  });
  assert.equal(existsSync(scratch), false);
  await assert.rejects(fetch(address));
});

test('Wrangler shuts down and removes its temporary project when the caller fails', async () => {
  let directory;
  let url;
  const failure = new Error('fixture failure during local checks');
  await assert.rejects(withWrangler(async runtime => {
    ({ directory, url } = runtime);
    throw failure;
  }), error => error === failure);
  assert.equal(existsSync(directory), false);
  await assert.rejects(fetch(url));
});
