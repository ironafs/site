import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { candidateCommand, watcher, budget, replay, dryBundle } from '../../tools/a3/candidate.mjs';
import { child } from '../../tools/a3/private.mjs';
import { artifactsFor, newer, root, server, sha, temp, workRun } from '../fixtures/deploy.mjs';
import { refused, terminal } from '../fixtures/a3.mjs';
import golden from '../fixtures/staging-wrangler.json' with { type: 'json' };

const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const write = (file, bytes) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); };
const ci = '/actions/workflows/ci.yml/runs';
const deploy = '/actions/workflows/deploy-staging.yml/runs';
const repository = 'ironafs/site';
const prefix = '/repos/' + repository;
const run = changes => workRun(sha, { head_repository: { full_name: repository }, ...changes });

async function api(t, respond) {
  const calls = [];
  const origin = await server(t, (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.slice(prefix.length);
    calls.push({ path, url, headers: req.headers, method: req.method });
    assert.ok(req.url.startsWith(prefix + '/') && req.method === 'GET' && !req.headers.authorization);
    const body = respond(path, url.searchParams, res, req);
    if (body) res.end(JSON.stringify(body));
  });
  return { origin, calls };
}

async function setup(t, fault) {
  const repo = temp(t);
  for (const file of ['worker/index.mjs', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs', 'wrangler.jsonc',
    'tests/fixtures/loopback-only.mjs', 'tools/deploy/unpack.py']) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    copyFileSync(join(root, file), join(repo, file));
  }
  const cli = join(repo, 'tools/deploy/node_modules/wrangler/bin/wrangler.js');
  write(join(dirname(cli), '../package.json'), JSON.stringify({ version: '4.173.1' }));
  write(cli, `
const fs = require('node:fs');
const args = process.argv.slice(2);
const out = args.at(-1);
fs.mkdirSync(out);
fs.writeFileSync(out + '/index.js', 'export default {}');
fs.writeFileSync(out + '/index.js.map', '{}');
fs.writeFileSync(out + '/README.md', 'dry');
fs.writeFileSync(out + '/proof.json', JSON.stringify([process.execArgv, process.argv.slice(1), process.cwd()]));
fs.renameSync(out + '/proof.json', require('node:path').resolve(process.cwd(), '../../../proof.json'));
`);
  const list = artifactsFor();
  const zips = list.map(a => join(repo, a.name + '.zip'));
  const files = { '_headers': 'headers', 'index.html': 'content' };
  if (fault === 'unsafe') files['../escape'] = 'unsafe';
  const inventory = Object.entries(files).map(([path, data]) => ({ path, size: data.length, sha256: hash(data) }));
  if (fault === 'assets') inventory[1].size++;
  const python = join(repo, 'archives.py');
  write(python, `import zipfile, json
for name, files in json.loads(${JSON.stringify(JSON.stringify([[zips[0], files], [zips[1], { 'inventory.json': JSON.stringify(inventory) }]]))}):
    with zipfile.ZipFile(name, "w") as archive:
        for path, text in files.items():
            archive.writestr(path, text)
`);
  await child({ role: 'public', command: '/usr/bin/python3', args: [python], cwd: repo },
    ({ code }) => { assert.equal(code, 0); return true; });
  for (const [i, item] of list.entries()) item.digest = 'sha256:' + hash(readFileSync(zips[i]));
  if (fault === 'digest') list[1].digest = list[0].digest;
  if (fault === 'missing digest') delete list[0].digest;
  if (fault === 'wrong run') list[1].workflow_run = { id: 5 };
  if (fault === 'partial') list.pop();
  if (fault === 'expired') list[0].expired = true;
  if (fault === 'duplicate') list.push({ ...list[0], id: 99 });
  if (fault === 'identity') list[1].id = list[0].id;
  if (fault === 'pair') zips.reverse();
  const { origin, calls } = await api(t, (path, params, response) => {
    if (fault === 'redirect') { response.writeHead(302, { Location: '/other' }).end(); return; }
    if (path === '/git/ref/heads/main') return { object: { sha: fault === 'sha' ? newer : sha } };
    if (path === ci) {
      assert.equal(params.get('head_sha'), sha);
      return { total_count: fault === 'truncated' ? 100 : 1, workflow_runs: [run(fault === 'rerun' ? { run_attempt: 3 } : {})] };
    }
    if (path === '/actions/runs/91/artifacts') return { total_count: list.length, artifacts: list };
    response.writeHead(500).end();
  });
  let unpacks = 0;
  const execute = (options, parse) => {
    if (options.role === 'unpack') {
      unpacks++;
      if (fault === 'protected') write(join(repo, 'worker/index.mjs'), 'changed');
    }
    return child(options, parse);
  };
  return {
    repo, calls, cli, list, unpacks: () => unpacks,
    command: verb => candidateCommand([verb], { repo, origin, checkout: () => sha, execute, ...terminal(...zips) }),
  };
}

test('public head, checked ZIP identity, exact guarded dry command, staging golden and byte manifest', async t => {
  const { repo, calls, cli, command } = await setup(t);
  const identity = await command('head');
  assert.equal(identity.run_attempt, '2');
  assert.equal(identity.assets_artifact_id, '101');
  assert.equal(identity.inventory_artifact_id, '102');
  await command('check');
  const result = await command('dry');
  assert.ok(calls.every(c => c.method === 'GET' && !c.headers.authorization));
  const candidate = join(repo, 'scratch/a3/candidate');
  const config = join(candidate, 'wrangler.json');
  assert.deepEqual(JSON.parse(readFileSync(config)), golden);
  const [flags, args, cwd] = JSON.parse(readFileSync(join(repo, 'proof.json')));
  assert.equal(cwd, candidate);
  assert.deepEqual(flags, ['--import', join(repo, 'tests/fixtures/loopback-only.mjs')]);
  assert.deepEqual(args, [cli, 'deploy', '--config', config, '--dry-run', '--outdir', args.at(-1)]);
  assert.equal(result.entry, 'index.js');
  assert.deepEqual(result.modules, [{ name: 'index.js', type: 'application/javascript+module', digest: hash('export default {}', 'base64') }]);
  assert.deepEqual(dryBundle(repo), result);
  write(join(candidate, 'assets/index.html'), 'tampered');
  assert.throws(() => dryBundle(repo));
});

for (const fault of ['sha', 'redirect', 'truncated', 'expired', 'identity', 'pair', 'duplicate', 'partial',
  'rerun', 'digest', 'missing digest', 'wrong run', 'unsafe', 'assets', 'protected']) {
  test('candidate refuses ' + fault + ' without publishing partial inputs', async t => {
    const { repo, command, unpacks, calls } = await setup(t, fault);
    await assert.rejects(command('check'), refused);
    assert.equal(existsSync(join(repo, 'scratch/a3/candidate')), false);
    if (!['unsafe', 'assets', 'protected'].includes(fault)) assert.equal(unpacks(), 0);
    if (fault === 'redirect') assert.equal(calls.length, 1);
  });
}

test('dry refuses a changed published digest with unchanged artifact ids', async t => {
  const { command, list } = await setup(t);
  await command('check');
  list[1].digest = list[0].digest;
  await assert.rejects(command('dry'), refused);
});

const uuid = '12345678-1234-4234-8234-123456789abc';
const next = uuid.replace('1', '2');
const lines = ['Current Version ID: ' + uuid, 'Worker Version ID: ' + next];
test('replay observes both actual deploy summaries, bootstrap skip and exact activation', async () => {
  const result = await candidateCommand(['replay'], terminal(...lines));
  assert.deepEqual(result.map(row => row.version), [uuid, next]);
  assert.deepEqual(result.map(row => row.skipped), [true, false]);
  assert.equal(result[1].activation, next + '@100%');
});

for (const [name, change] of [
  ['label', line => line.replace('Version', 'version')], ['spacing', line => line.replace(': ', ':  ')],
  ['multiplicity', line => line + '\n' + line], ['UUID length', line => line.slice(0, -1)],
  ['UUID case', line => line.replace('abc', 'ABC')], ['trailing output', line => line + '!'],
]) test('replay rejects ' + name + ' in either line', async () => {
  for (const i of [0, 1]) await assert.rejects(replay(lines.with(i, change(lines[i]))), refused);
});

const minute = 60_000;
const off = Date.UTC(2026, 9, 1, 12);
const date = ms => new Date(ms).toISOString();
const row = (id, path, changes) => ({
  id, path: '.github/workflows/' + path + '.yml', status: 'completed', conclusion: 'success', run_attempt: 1,
  event: path === 'ci' ? 'push' : 'workflow_run', created_at: date(off - minute), updated_at: date(off), ...changes,
});
const job = (run, status = 'completed', id = run.id) => ({
  id, run_id: run.id, run_attempt: run.run_attempt, status, name: 'eligible', conclusion: status === 'completed' ? 'success' : null,
});
const views = { events: ['1.1=2.1'], clear: true };

async function drain(t, remaining = 100) {
  const state = {
    now: off, remaining, reset: off + 60 * minute, ci: [row(1, 'ci')], deploy: [row(2, 'deploy-staging')],
    old: [], jobs: new Map(), before: () => {}, count304: 0,
  };
  const { calls, origin } = await api(t, (path, params, res, req) => {
    const limit = () => {
      if (state.reset <= state.now) { state.remaining = 100; state.reset = state.now + 60 * minute; }
      res.setHeader('X-RateLimit-Remaining', String(state.remaining));
      res.setHeader('X-RateLimit-Reset', String(state.reset / 1000));
    };
    state.before(path, params);
    if (state.disconnect) { res.destroy(); return; }
    if (state.throttled) { limit(); res.writeHead(state.throttled, { 'Retry-After': '900' }).end(); return; }
    let body;
    const page = (items, key) => {
      const n = Number(params.get('page'));
      assert.equal(params.get('per_page'), '100');
      return { total_count: items.length, [key]: items.slice(100 * (n - 1), 100 * n) };
    };
    if (path === ci || path === deploy) {
      const after = Date.parse(params.get('created')?.slice(2));
      assert.ok(params.get('created')?.startsWith('>=') && Number.isFinite(after));
      body = page((path === ci ? state.ci : state.deploy).filter(r => Date.parse(r.created_at) >= after), 'workflow_runs');
    } else {
      const [, id, attempt, jobs] = /^\/actions\/runs\/(\d+)(?:\/attempts\/(\d+)(\/jobs)?)?$/.exec(path) ?? [];
      const run = [...state.old, ...state.ci, ...state.deploy].find(r => r.id === Number(id) && (!attempt || r.run_attempt === Number(attempt)));
      if (!run) { limit(); res.writeHead(404).end(); return; }
      body = jobs ? page(state.jobs.get(id + '.' + attempt) ?? [job(run)], 'jobs') : run;
    }
    const etag = '"' + hash(JSON.stringify(body), 'base64') + '"';
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      state.count304++;
      limit();
      res.writeHead(304).end();
      return;
    }
    state.remaining--;
    limit();
    return body;
  });
  const allowance = budget();
  const start = (time = off) => watcher({ origin, clock: () => state.now, off: time, allowance });
  return { state, calls, start, allowance };
}

test('watch bounds history at Off minus 30 minutes, revalidates ETags and reuses only terminal attempts', async t => {
  const { state, calls, start } = await drain(t);
  for (let n = 3; n < 1500; n++) state.ci.push(row(n, 'ci', { created_at: date(off - 31 * minute) }));
  const watch = start();
  const first = await watch.scan('start', views);
  assert.ok(first.complete && first.empty && !first.ready);
  assert.equal(calls[0].url.searchParams.get('created'), '>=' + date(off - 30 * minute));
  const jobs = () => calls.filter(c => c.path.endsWith('/jobs')).length;
  const initial = jobs();
  assert.ok(initial >= 2 && initial <= 4);
  state.now += 9 * minute;
  const count = calls.length;
  assert.equal((await watch.scan('poll', views)).complete, false);
  assert.equal(calls.length, count);
  state.now += minute;
  const poll = await watch.scan('poll', views);
  assert.ok(poll.complete && !poll.ready && state.count304 > 0);
  assert.equal(jobs(), initial);
  assert.ok(calls.slice(count).every(call => call.headers['if-none-match']));
  assert.equal(poll.remaining, first.remaining - (calls.length - count));
  state.now += 20 * minute;
  assert.ok((await watch.scan('final', views)).ready);
});

test('explicit older ids cover old reruns, unfinished work and unmatched completions without paging old terminal jobs', async t => {
  const { state, calls, start } = await drain(t);
  const old = { created_at: date(off - 240 * minute), updated_at: date(off - 180 * minute) };
  state.old.push(row(5, 'ci', { ...old, run_attempt: 2, updated_at: date(off), event: 'pull_request', conclusion: 'failure' }),
    row(5, 'ci', old), row(6, 'deploy-staging', { ...old, status: 'in_progress', conclusion: null }),
    row(7, 'ci', old));
  const watch = start();
  const first = await watch.scan('start', { ...views, older: [5, 6, 7] });
  assert.deepEqual(first.unmatched, ['5.2', '7.1', '6.1']);
  assert.equal(first.empty, false);
  assert.ok(calls.some(c => c.path.endsWith('/5/attempts/2/jobs')));
  assert.ok(!calls.some(c => /\/(5|7)\/attempts\/1\/jobs/.test(c.path)));
  state.now += 10 * minute;
  const again = await watch.scan('poll', views);
  assert.ok(!again.empty && again.unmatched.includes('5.2'));
});

for (const status of ['in_progress', 'waiting', 'queued', 'requested', 'pending', 'cancelling']) {
  test('completed deploy still blocked by eligible ' + status + ' until observed terminal', async t => {
    const { state, start } = await drain(t);
    state.jobs.set('2.1', [job(state.deploy[0], status)]);
    const watch = start();
    const first = await watch.scan('start', views);
    assert.ok(!first.empty && first.outstanding.some(item => item.job === 2 && item.status === status));
    state.now += 30 * minute;
    assert.equal((await watch.scan('final', views)).ready, false);
    state.jobs.delete('2.1');
    state.now += 10 * minute;
    const terminal = await watch.scan('poll', views);
    assert.ok(terminal.empty && !terminal.ready);
    assert.equal(terminal.quietSince, state.now);
  });
}

test('new attempts, missing event correlations, queue uncertainty and late arrivals restart quiet time', async t => {
  const { state, start, calls } = await drain(t);
  const watch = start();
  const first = await watch.scan('start', { clear: true });
  assert.deepEqual(first.unmatched, ['1.1', '2.1']);
  state.now += 30 * minute;
  assert.ok(!(await watch.scan('final', views)).ready);
  state.old.push(state.ci[0]);
  state.ci[0] = row(1, 'ci', { run_attempt: 2, updated_at: date(state.now) });
  state.deploy.push(row(3, 'deploy-staging', { created_at: date(state.now), updated_at: date(state.now) }));
  state.now += 30 * minute;
  const matched = { clear: true, events: [...views.events, '1.2=3.1'] };
  assert.equal((await watch.scan('final', matched)).ready, false);
  assert.ok(calls.some(c => c.path.endsWith('/1/attempts/2/jobs')));
  state.now += 30 * minute;
  assert.equal((await watch.scan('final', { ...matched, clear: false })).ready, false);
  state.now += 30 * minute;
  assert.ok(!(await watch.scan('final', matched)).ready);
  state.now += 30 * minute;
  assert.ok((await watch.scan('final', matched)).ready);
});

test('page shift across 100 runs cannot pass a partial scan', async t => {
  const { state, start } = await drain(t, 500);
  state.ci = Array.from({ length: 101 }, (_, i) => row(i + 10, 'ci'));
  state.before = (path, params) => {
    if (path === ci && params.get('page') === '2') state.ci.unshift(state.ci.pop());
  };
  assert.equal((await start().scan('start', views)).complete, false);
});

test('two drains charge 304s, reserve the last scan and wait for a reported reset', async t => {
  const { state, start, calls } = await drain(t, 10);
  const watch = start();
  const first = await watch.scan('start', views);
  assert.ok(first.complete);
  state.now += 10 * minute;
  const count = calls.length;
  assert.equal((await watch.scan('poll', views)).complete, false);
  assert.equal(calls.length, count);
  state.now += 20 * minute;
  const final = await watch.scan('final', views);
  assert.ok(final.ready);
  const next = start(state.now);
  const end = calls.length;
  const held = await next.scan('start', views);
  assert.ok(!held.complete && !held.ready);
  assert.equal(calls.length, end);
  state.now = state.reset + 1000;
  state.reset += 60 * minute;
  state.remaining = 60;
  assert.ok((await next.scan('start', { ...views, older: [1, 2] })).complete);
});

test('watch retries an unknown allowance after the first GET disconnects', async t => {
  const { state, calls, start } = await drain(t);
  const watch = start();
  state.disconnect = true;
  const failed = await watch.scan('start', views);
  assert.ok(!failed.complete && !failed.ready);
  assert.equal(failed.requests, 1);
  state.disconnect = false;
  state.now += 9 * minute;
  const held = await watch.scan('start', views);
  assert.ok(held.wait && !held.complete && !held.ready);
  assert.equal(calls.length, 1);
  state.now += minute;
  const recovered = await watch.scan('start', views);
  assert.ok(recovered.complete && !recovered.ready && recovered.remaining > 0);
  assert.equal(failed.remaining, null);
  assert.equal(failed.retry, state.now);
});

for (const code of [403, 429]) test('watch stops on HTTP ' + code + ' and honors retry delay', async t => {
  const { state, calls, start } = await drain(t);
  state.throttled = code;
  const watch = start();
  assert.ok(!(await watch.scan('start', views)).complete);
  state.throttled = false;
  state.now += 10 * minute;
  assert.ok(!(await watch.scan('start', views)).complete);
  assert.equal(calls.length, 1);
});

test('a drained budget or a missing job page cannot certify an empty scan', async t => {
  const { calls, start } = await drain(t, 1);
  const result = await start().scan('start', views);
  assert.equal(calls.length, 1);
  assert.ok(!result.complete && !result.ready);
});

test('an owner hold between scans resets the quiet window even when polling is too early', async t => {
  const { state, start } = await drain(t);
  const watch = start();
  await watch.scan('start', views);
  state.now += 8 * minute;
  await watch.scan('poll', { clear: false });
  state.now += 22 * minute;
  assert.equal((await watch.scan('final', views)).ready, false);
});

test('conditional reads retain unresolved jobs across a rerun, including page two', async t => {
  const { state, start, calls } = await drain(t);
  const jobs = Array.from({ length: 101 }, (_, i) => job(state.deploy[0], i === 100 ? 'waiting' : 'completed', i + 1));
  state.jobs.set('2.1', jobs);
  const watch = start();
  const result = await watch.scan('start', views);
  assert.equal(result.outstanding[0].job, 101);
  state.old.push(state.deploy[0]);
  state.deploy[0] = row(2, 'deploy-staging', { run_attempt: 2 });
  state.now += 10 * minute;
  const next = await watch.scan('poll', views);
  assert.ok(next.complete && next.outstanding.some(item => item.job === 101));
  assert.ok(calls.some(call => call.path.endsWith('/2/attempts/1/jobs') &&
    call.url.searchParams.get('page') === '2' && call.headers['if-none-match']));
  jobs.pop();
  state.now += 10 * minute;
  const missing = await watch.scan('poll', views);
  assert.ok(!missing.complete && !missing.ready);
});

test('UI correlations cannot silently change at a final scan', async t => {
  const { state, start } = await drain(t);
  state.ci.push(row(3, 'ci'));
  state.deploy.push(row(4, 'deploy-staging'));
  const watch = start();
  const result = await watch.scan('start', { clear: true, events: ['1.1=2.1', '3.1=4.1'] });
  assert.ok(result.complete);
  state.now += 30 * minute;
  const final = await watch.scan('final', { clear: true, events: ['1.1=4.1', '3.1=2.1'] });
  assert.equal(final.ready, false);
});

test('a late manual deployment is recorded by id even if it has already finished', async t => {
  const { state, start } = await drain(t);
  const watch = start();
  await watch.scan('start', views);
  state.now += 31 * minute;
  state.deploy.push(row(8, 'deploy-staging', { event: 'workflow_dispatch', created_at: date(state.now), updated_at: date(state.now) }));
  const result = await watch.scan('final', views);
  assert.ok(result.complete && !result.ready);
  assert.ok(result.runs.some(item => item.run === '8.1' && item.manual));
});

test('a missing or incomplete allowance, an unbound 304 or a truncated jobs page cannot pass', async t => {
  for (const fault of ['remaining', 'reset', '304', 'jobs', 'link']) {
    const { origin } = await api(t, (path, params, res) => {
      if (fault !== 'remaining') res.setHeader('X-RateLimit-Remaining', '100');
      if (fault !== 'reset') res.setHeader('X-RateLimit-Reset', String(off / 1000 + 3600));
      res.setHeader('ETag', '"test"');
      if (fault === '304') { res.writeHead(304).end(); return; }
      if (path === ci) return { total_count: 1, workflow_runs: [row(1, 'ci')] };
      if (path === deploy) return { total_count: 0, workflow_runs: [] };
      const jobs = Array.from({ length: 100 }, (_, i) => job(row(1, 'ci'), 'completed', i + 1));
      if (fault === 'link') res.setHeader('Link', '<https://other.invalid/>; rel="next"');
      return { total_count: fault === 'jobs' ? 101 : 100, jobs };
    });
    const result = await watcher({ origin, off, clock: () => off }).scan('start', { clear: true });
    assert.ok(!result.complete && !result.ready, fault);
  }
});
