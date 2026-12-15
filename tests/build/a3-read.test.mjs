import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readCommand, readSession, submitRoutes } from '../../tools/a3/read.mjs';
import { refused, sessionTests, terminal } from '../fixtures/a3.mjs';
import { sha, temp } from '../fixtures/deploy.mjs';
import golden from '../fixtures/staging-wrangler.json' with { type: 'json' };

const zone = '9'.repeat(32);
const account = '8'.repeat(32);
const version = '12345678-1234-4234-8234-123456789abc';
const nextVersion = version.replace('1', '2');
const route = { id: '1'.repeat(32), pattern: 'staging.ironafs.org/*', script: golden.name, request_limit_fail_open: false };
const other = { ...route, id: '2'.repeat(32), pattern: 'other.ironafs.org/*', script: 'other' };
const module = { name: 'index.js', type: 'application/javascript+module' };
const bytes = Buffer.from('export default {}');
const settings = { bindings: [{ type: 'assets', name: 'ASSETS' }], assets: golden.assets };
const dry = { sha, entry: module.name, modules: [{ ...module, digest: createHash('sha256').update(bytes).digest('base64') }], settings };
sessionTests('read', readSession, submitRoutes);

async function fixture(t) {
  const base = temp(t);
  const session = await readSession({ base });
  t.after(() => session.close());
  const calls = [];
  const messages = [];
  const state = {
    routes: [other], deployment: version, active: [{ version_id: version, percentage: 100 }],
    metadata: { id: version, annotations: { 'workers/tag': sha, 'workers/message': sha }, settings: structuredClone(settings) },
    content: { version, entry: module.name, modules: [{ ...module, bytes: Buffer.from(bytes) }] },
    status: 200,
  };
  const profile = {
    signedIn: true,
    async get(url, init) {
      calls.push(url);
      assert.deepEqual(init, { method: 'GET', redirect: 'error' });
      const script = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/scripts/' + golden.name;
      let result;
      if (url === 'https://api.cloudflare.com/client/v4/zones/' + zone + '/workers/routes') result = state.routes;
      else if (url === script + '/deployments') result = { deployments: [{ id: state.deployment, versions: state.active }] };
      else if (url === script + '/versions/' + state.metadata.id) result = state.metadata;
      else if (url === script + '/content') {
        if (state.change) {
          state.deployment = version.replace('1', '3');
          state.active = [{ version_id: nextVersion, percentage: 100 }];
          state.metadata = { ...state.metadata, id: nextVersion };
        }
        return { status: state.status, content: state.content };
      } else throw new Error('unapproved request');
      return { status: 200, success: true, result, result_info: state.info };
    },
  };
  const run = async (verb, mode = 'same') => {
    const input = verb === 'routes' ? [zone, mode] : [account];
    const result = await readCommand([verb], {
      ...terminal(...input), base, profile, dry: () => dry, observe: message => messages.push(message),
    });
    for (const secret of [zone, account, 'auth', 'credential']) {
      assert.ok(!JSON.stringify([result, messages]).includes(secret));
    }
    return result;
  };
  return { state, run, calls, profile, session, messages };
}

test('pinned client and missing login stop before prompting or requesting, with no fallback', async t => {
  const { run, profile, calls } = await fixture(t);
  profile.signedIn = false;
  for (const verb of ['routes', 'active', 'bundle']) {
    const tty = terminal(account);
    await assert.rejects(readCommand([verb], tty), refused);
    assert.equal(tty.output.text, '');
    await assert.rejects(run(verb), refused);
  }
  assert.equal(calls.length, 0);
});

test('route session binds one addition, exact equality and removal to complete receipts', async t => {
  const { run, state } = await fixture(t);
  await assert.rejects(run('routes'), refused);
  await run('routes', 'empty');
  await run('routes');
  state.routes.push(route);
  assert.equal((await run('routes', 'add')).delta, 1);
  assert.equal((await run('routes')).delta, 0);
  state.routes.pop();
  assert.equal((await run('routes', 'gone')).delta, -1);
});

for (const mode of ['empty', 'present', 'add', 'gone']) {
  test('route validation rejects staging Worker on another host in ' + mode, async t => {
    const { state, run, messages } = await fixture(t);
    if (mode === 'add') await run('routes', 'empty');
    if (mode === 'gone') {
      state.routes.push(route);
      await run('routes', 'present');
      state.routes.pop();
    }
    state.routes[0] = { ...other, script: route.script };
    if (mode === 'present' || mode === 'add') state.routes.push(route);
    const sent = messages.length;
    await assert.rejects(run('routes', mode), refused);
    assert.equal(messages.length, sent);
  });
}

for (const [fault, initial, invalid] of [
  ['wildcard', 'empty', [{ ...other, pattern: '*.ironafs.org/*' }]],
  ['null script', 'empty', [{ ...other, script: null }]],
  ['bypass', 'present', [{ ...route, script: null }]],
  ['target', 'present', [{ ...route, script: 'changed' }]],
  ['staging subpath', 'empty', [{ ...other, pattern: 'staging.ironafs.org/private/*' }]],
  ['fail open', 'present', [{ ...route, request_limit_fail_open: true }]],
  ['duplicate pattern', 'present', [route, { ...route, id: '3'.repeat(32) }]],
]) {
  for (const mode of [initial, 'add']) {
    test('route validation rejects ' + fault + ' in ' + mode, async t => {
      const { state, run, messages } = await fixture(t);
      state.routes = [];
      if (mode === 'add') await run('routes', 'empty');
      state.routes = invalid;
      const sent = messages.length;
      await assert.rejects(run('routes', mode), refused);
      // A rejected comparison would already have sent the invalid list.
      assert.equal(messages.length, sent);
    });
  }
}

for (const fault of ['truncation', 'replacement', 'other field', 'other route', 'lost']) {
  test('route comparison rejects ' + fault, async t => {
    const { state, run, session } = await fixture(t);
    state.routes.push({ ...route });
    await run('routes', 'present');
    const current = state.routes[1];
    if (fault === 'truncation') state.info = { total_count: 4, total_pages: 2 };
    if (fault === 'replacement') current.id = '3'.repeat(32);
    if (fault === 'other field') delete current.request_limit_fail_open;
    if (fault === 'other route') state.routes.shift();
    if (fault === 'lost') await session.close();
    await assert.rejects(run('routes'), refused);
  });
}

test('signed-in GET-only metadata and independent content binding, active on both sides', async t => {
  const { run, calls } = await fixture(t);
  assert.equal((await run('active')).version, version);
  const result = await run('bundle');
  assert.equal(result.version, version);
  assert.equal(result.sha, sha);
  assert.equal(result.modules[0].digest, dry.modules[0].digest);
  assert.equal(calls.filter(url => url.endsWith('/deployments')).length, 3);
});

for (const fault of ['split', 'percentage', 'active changed', 'tag', 'wrong version', 'unbound', 'entry', 'type',
  'missing module', 'extra module', 'same size', 'settings', 'bindings', 'redirect', 'lookup']) {
  test('bundle rejects ' + fault, async t => {
    const { run, state } = await fixture(t);
    const { metadata, content } = state;
    if (fault === 'split') state.active.push({ version_id: version, percentage: 1 });
    if (fault === 'percentage') state.active[0].percentage = 99;
    if (fault === 'active changed') state.change = true;
    if (fault === 'tag') metadata.annotations['workers/tag'] = 'b'.repeat(40);
    if (fault === 'wrong version') content.version = version.replace('1', '2');
    if (fault === 'unbound') delete content.version;
    if (fault === 'entry') content.entry = 'wrong.js';
    if (fault === 'type') content.modules[0].type = 'text/plain';
    if (fault === 'missing module') content.modules = [];
    if (fault === 'extra module') content.modules.push({ ...module, name: 'other.js', bytes });
    if (fault === 'same size') content.modules[0].bytes[0] ^= 1;
    if (fault === 'settings') metadata.settings.assets.binding = 'OTHER';
    if (fault === 'bindings') metadata.settings.bindings.pop();
    if (fault === 'redirect') state.status = 302;
    if (fault === 'lookup') state.status = 404;
    await assert.rejects(run('bundle'), refused);
    if (fault === 'active changed') assert.equal((await run('active')).version, nextVersion);
  });
}

test('an unordered deployment history cannot identify the active version', async t => {
  const { run, profile } = await fixture(t);
  const get = profile.get;
  profile.get = async (...args) => {
    const reply = await get(...args);
    if (args[0].endsWith('/deployments')) reply.result.deployments.push({ id: version, versions: [] });
    return reply;
  };
  await assert.rejects(run('active'), refused);
});

test('verified older deployment history does not contribute traffic to the active version', async t => {
  const { run, profile } = await fixture(t);
  const get = profile.get;
  profile.get = async (...args) => {
    const reply = await get(...args);
    if (args[0].endsWith('/deployments')) {
      reply.result.deployments[0].created_on = '2026-12-15T02:00:00Z';
      reply.result.deployments.push({ id: version.replace('1', '3'), created_on: '2026-12-15T01:00:00Z', versions: [] });
    }
    return reply;
  };
  assert.equal((await run('active')).version, version);
});
