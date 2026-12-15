import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs, { existsSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { child, staging } from '../../tools/a3/private.mjs';
import { replay } from '../../tools/a3/candidate.mjs';
import { workerInputs, wrangler } from '../../tools/deploy/deploy.mjs';
import { assetInventory, snapshot, verifyInventory } from '../../tools/deploy/files.mjs';
import { handCommand } from '../../tools/a3/hand.mjs';
import { checkedTree, digest, refused, terminal } from '../fixtures/a3.mjs';
import { artifactsFor, newer, root, server, workRun } from '../fixtures/deploy.mjs';
import golden from '../fixtures/staging-wrangler.json' with { type: 'json' };
import contract from '../fixtures/hosting-contract.json' with { type: 'json' };

const account = randomBytes(16).toString('hex');
const deploy = randomBytes(32).toString('base64url');
const first = '12345678-1234-4234-8234-123456789abc';
const version = '22345678-1234-4234-8234-123456789abc';
const restored = '32345678-1234-4234-8234-123456789abc';
const line = 'Worker Version ID: ' + version;
const kinds = ['rate', 'marker', 'absent', 'present'];
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const clean = value => [account, deploy].every(secret => !JSON.stringify(value).includes(secret));
const manifest = 'tools/a3/fixture.json';
const marker = 'X-IronAFS-A3-Marker';
const rate = 'X-IronAFS-A3-Rate';

async function fixture(t) {
  const tree = await checkedTree(t, true);
  const { repo, dir, git, sha } = tree;
  const calls = [];
  const api = [];
  const state = { main: sha, list: artifactsFor(sha), after() {}, stdout: '  ' + line + '  \n', code: 0,
    run: { id: 123, path: '.github/workflows/deploy-staging.yml', head_sha: sha, head_branch: 'main',
      run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'success',
      created_at: null },
    job: { id: 1, name: 'deploy', run_id: 123, run_attempt: 1, status: 'completed', conclusion: 'success',
      steps: [{ name: 'Deploy the checked candidate', status: 'completed', conclusion: 'success' }] } };
  const origin = await server(t, (req, res) => {
    assert.ok(!req.headers.authorization && req.method === 'GET' && clean([req.url, req.headers]));
    const path = req.url.split('?')[0].replace(/^\/repos\/ironafs\/site/, '');
    api.push(path);
    const result = {
      '/git/ref/heads/main': { object: { sha: state.main } },
      '/actions/workflows/ci.yml/runs': { total_count: 1,
        workflow_runs: [workRun(sha, { head_repository: { full_name: 'ironafs/site' } })] },
      '/actions/runs/91/artifacts': { total_count: state.list.length, artifacts: state.list },
      ['/actions/runs/' + state.run.id]: { ...state.run, created_at: state.run.created_at ?? new Date().toISOString() },
      ['/actions/runs/' + state.run.id + '/attempts/1/jobs']: { total_count: 1, jobs: [state.job] },
    }[path];
    if (!result) return res.writeHead(404).end();
    res.end(JSON.stringify(result));
  });
  state.list.forEach((item, i) => { item.digest = 'sha256:' + (i ? '2' : '1').repeat(64); });
  const execute = async (options, parse) => {
    const { role, args, cwd, inputs = {}, guard } = options;
    assert.ok(clean([args, cwd, guard]));
    calls.push({ role, args, cwd, guard, names: Object.keys(inputs).sort(),
      correct: inputs.account === account && inputs.deploy === deploy });
    if (role !== 'wrangler') return child(options, parse);
    if (args[2] === 'upload') {
      await state.after();
      return parse({ code: state.code, stdout: Buffer.from(deploy + '\n' + state.stdout) });
    }
    return parse({ code: state.activation ?? 0, stdout: Buffer.from(deploy) });
  };
  const run = async (args, answers = []) => {
    const tty = terminal(...answers);
    try {
      const result = await handCommand(args, { repo, origin, execute, ...tty });
      assert.ok(clean(result));
      return result;
    } finally { assert.ok(clean(tty.output.text)); }
  };
  const prepare = async (kind, change = () => {}) => {
    const source = join(dir, kind);
    const proposed = await run(['prepare', kind]);
    assert.equal(proposed.sha, sha);
    assert.equal(await git(source, 'rev-parse', 'HEAD'), sha);
    const message = read(join(source, 'scratch/message'));
    assert.match(message, /\nAssisted-by: none\n$/);
    assert.doesNotMatch(message, /Signed-off-by|Co-authored-by|AI-Reviewed-by|Class:/);
    await change(source);
    await git(source, 'commit', '-q', '-F', 'scratch/message');
    const f = await git(source, 'rev-parse', 'HEAD');
    const args = verb => [verb, kind, f];
    const folder = join(dir, kind + '-layout');
    return { f, source, folder, candidate: join(folder, 'candidate'), layout: () => run(args('layout')),
      upload: () => run(args('deploy'), [account, deploy]) };
  };
  const restore = (id = restored, answers = ['continue']) => run(['restore', '123', id], answers);
  return { ...tree, run, prepare, restore, calls, state, api, writes: () => calls.filter(c => c.role === 'wrangler') };
}

test('four distinct local commits have H as sole parent, reproducible inputs and only the A2 handoff', async t => {
  const { dir, prepare, sha, repo, cwd, git, calls, assets } = await fixture(t);
  const commits = new Set();
  const baseline = snapshot(cwd);
  for (const kind of kinds) {
    const { source, f, layout, candidate, folder } = await prepare(kind);
    commits.add(f);
    assert.equal(await git(source, 'rev-parse', 'HEAD^'), sha);
    const x = 'a3-' + sha + '.txt';
    const additions = ['public/' + x, 'public/_astro/' + x];
    const paths = kind === 'present' ? additions : kind === 'absent' ? [] : ['worker/index.mjs'];
    assert.deepEqual((await git(source, 'diff', '--name-only', sha, f)).split('\n').sort(), [manifest, ...paths].sort());
    const file = join(source, manifest);
    const record = json(file);
    assert.deepEqual(record, {
      kind, identity: json(join(dir, 'checked.json')).identity, absent: kind === 'absent' ? additions : [],
      inputs: paths.map(path => ({ path, digest: digest(read(join(source, path))) })),
    });
    const result = await layout();
    assert.equal(result.sha, f);
    assert.equal(result.parent, sha);
    assert.deepEqual(json(join(candidate, 'wrangler.json')), golden);
    assert.deepEqual(readdirSync(candidate).sort(), ['assets', 'src', 'worker', 'wrangler.json']);
    for (const path of workerInputs) assert.equal(read(join(candidate, path)), read(join(source, path)));
    const inventory = join(folder, 'inventory.json');
    const target = join(candidate, 'assets');
    verifyInventory(target, inventory);
    assert.equal(result.inventory, digest(read(inventory)));
    assert.equal(result.bundle, digest(read(join(folder, 'out/index.js'))));
    if (kind === 'present') {
      for (const path of additions) assert.equal(read(join(target, path.slice(7))), 'IronAFS ' + sha + '\n');
      const added = '/' + x + '\n  Cache-Control: public, max-age=604800\n';
      const headers = read(join(target, '_headers'));
      assert.ok(headers.includes(added));
      assert.equal(headers.replace(added, ''), read(join(assets, '_headers')));
      assert.deepEqual(assetInventory(target).filter(a => !a.path.endsWith(x) && a.path !== '_headers'),
        assetInventory(assets).filter(a => a.path !== '_headers'));
    } else assert.equal(snapshot(target), snapshot(assets));
    const dry = calls.find(c => c.role === 'dry' && c.cwd === candidate);
    assert.deepEqual(dry.args.slice(0, -1), [join(repo, wrangler), 'deploy', '--config', join(candidate, 'wrangler.json'),
      '--dry-run', '--outdir']);
    assert.equal(dry.guard, join(repo, 'tests/fixtures/loopback-only.mjs'));
    assert.deepEqual(dry.names, []);
    assert.equal(snapshot(cwd), baseline);
    assert.equal(await git(repo, 'status', '--porcelain'), '');
  }
  assert.equal(commits.size, 4);
  assert.ok(!commits.has(sha));
});

test.describe('fixture inputs', { concurrency: 6 }, () => {
  for (const kind of kinds) test(kind + ' preserves every country branch and scopes every change to staging policy', async t => {
    const { prepare } = await fixture(t);
    const { candidate, layout } = await prepare(kind);
    await layout();
    const worker = (await import(pathToFileURL(join(candidate, 'worker/index.mjs')))).default;
    const original = (await import(pathToFileURL(join(root, 'worker/index.mjs')))).default;
    const headers = { 'X-IronAFS-A3-Probe': 'rate', 'CF-IPCountry': 'US' };
    const binding = { ASSETS: { fetch: () => new Response('asset') } };
    const ids = new Set();
    for (const country of ['US', 'DE', undefined]) for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'POST']) {
      for (const [url, h] of [[staging + contract.policy.path, headers], [staging + contract.policy.path, {}],
        [staging + contract.policy.path, { 'X-IronAFS-A3-Probe': 'Rate' }],
        [staging + contract.policy.path + '/', headers], ['https://www.ironafs.org' + contract.policy.path, headers],
        ['https://staging.ironafs.org:8443' + contract.policy.path, headers]]) {
        const request = new Request(url, { method, headers: h });
        if (country) request.cf = { country };
        const baseline = await original.fetch(request, binding);
        const response = await worker.fetch(request, binding);
        const exact = url === staging + contract.policy.path;
        if (kind === 'rate' && exact && method === 'OPTIONS' && h === headers) {
          assert.equal(response.status, 429);
          assert.equal(await response.text(), '');
          assert.deepEqual([...response.headers], [[rate.toLowerCase(), '1']]);
        } else {
          if (kind === 'marker' && exact && ['GET', 'HEAD'].includes(method)) {
            const id = response.headers.get(marker);
            assert.match(id, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
            assert.ok(!ids.has(id));
            ids.add(id);
            response.headers.delete(marker);
          }
          assert.equal(response.status, baseline.status);
          assert.deepEqual([...response.headers], [...baseline.headers]);
          assert.equal(await response.text(), await baseline.text());
        }
      }
    }
  });

  test('invalid operations, kinds and commit forms stop before a command or API call', async t => {
    const { run, calls, api } = await fixture(t);
    for (const args of [[], ['prepare', '../rate'], ['prepare', 'rate', newer], ['upload', 'rate', newer],
      ['deploy', 'marker', 'HEAD'], ['layout', 'rate'], ['deploy', 'rate', newer + '\n'], ['restore', '1', newer]]) {
      await assert.rejects(run(args), refused);
    }
    assert.equal(calls.length + api.length, 0);
  });

  for (const fault of ['manifest', 'patch', 'extra path', 'wrong parent', 'wrong F', 'dirty', 'missing pin',
    'wrong pin', 'symlink', 'round trip', 'golden date']) test('layout refuses ' + fault + ' before upload', async t => {
    const { prepare, repo, sha, git, writes, dir, assets, run } = await fixture(t);
    const kind = fault === 'round trip' ? 'absent' : 'marker';
    const { source, layout } = await prepare(kind, async source => {
      const file = fault === 'manifest' ? manifest : fault === 'patch' ? 'worker/index.mjs' : 'other';
      if (['manifest', 'patch', 'extra path'].includes(fault)) {
        writeFileSync(join(source, file), 'changed');
        await git(source, 'add', file);
      }
      if (fault === 'wrong parent') await git(source, 'commit', '--only', '--allow-empty', '-m', 'extra');
    });
    if (fault === 'wrong F') {
      await assert.rejects(run(['layout', kind, sha]), refused);
      return;
    }
    if (fault === 'dirty') writeFileSync(join(source, 'extra'), 'changed');
    if (fault === 'missing pin') rmSync(join(repo, wrangler));
    if (fault === 'wrong pin') writeFileSync(join(repo, dirname(wrangler), '../package.json'), '{"version":"4.0.0"}');
    if (fault === 'symlink') {
      const file = join(source, 'worker/index.mjs');
      const saved = join(source, 'scratch/original.mjs');
      renameSync(file, saved);
      symlinkSync(saved, file);
    }
    if (fault === 'round trip') {
      writeFileSync(join(assets, '_headers'), 'bad round trip');
      const inventory = join(dir, 'inventory/inventory.json');
      writeFileSync(inventory, JSON.stringify(assetInventory(assets)));
      const receipt = join(dir, 'checked.json');
      writeFileSync(receipt, JSON.stringify({ ...json(receipt), inventory: digest(read(inventory)) }));
    }
    if (fault === 'golden date') {
      const path = join(repo, 'wrangler.jsonc');
      writeFileSync(path, read(path).replace('2026-01-01', '2026-02-02'));
    }
    await assert.rejects(layout(), refused);
    assert.deepEqual(writes(), []);
  });
});

const mutations = [
  ...workerInputs, 'wrangler.json', 'assets/_headers', 'assets/index.html',
  ...Object.keys(golden).map(key => 'config:' + key),
  ...Object.keys(golden.assets).map(key => 'config:assets.' + key),
  'config:routes', 'config:build', 'config:observability.enabled', 'extra asset', 'extra file', 'link',
  'inventory', 'dry bundle', 'checked asset', 'trusted', 'head', 'identity', 'digest', 'switched commit',
];

async function mutate(name, tree, build) {
  const { candidate, folder, source } = build;
  const { repo, assets, state, git, sha } = tree;
  const replace = (path, value = 'changed') => {
    const bytes = existsSync(path) && readFileSync(path);
    writeFileSync(path, value);
    return () => bytes ? writeFileSync(path, bytes) : rmSync(path);
  };
  if (name.startsWith('config:')) {
    const keys = name.slice(7).split('.');
    const config = structuredClone(golden);
    (keys.length === 2 ? config[keys[0]] : config)[keys.at(-1)] = true;
    return replace(join(candidate, 'wrangler.json'), JSON.stringify(config, null, 2) + '\n');
  }
  if (name === 'head') { state.main = newer; return () => { state.main = sha; }; }
  if (name === 'identity' || name === 'digest') {
    const old = { ...state.list[0] };
    if (name === 'identity') state.list[0].id++;
    else state.list[0].digest = state.list[1].digest;
    return () => { state.list[0] = old; };
  }
  if (name === 'switched commit') {
    await git(source, 'checkout', '-q', '--detach', sha);
    return () => git(source, 'checkout', '-q', '--detach', build.f);
  }
  if (name === 'link') {
    const path = join(candidate, 'assets/index.html');
    const saved = join(tree.dir, 'original.html');
    renameSync(path, saved);
    symlinkSync(join(assets, 'index.html'), path);
    return () => { rmSync(path); renameSync(saved, path); };
  }
  if (name === 'trusted') return replace(join(repo, wrangler));
  if (name === 'checked asset') return replace(join(assets, 'index.html'));
  if (name === 'inventory') return replace(join(folder, 'inventory.json'));
  if (name === 'dry bundle') return replace(join(folder, 'out/index.js'));
  return replace(join(candidate, name === 'extra asset' ? 'assets/extra' : name));
}

test('every handoff file, allowlist field and freshness check blocks a changed upload', async t => {
  const tree = await fixture(t);
  const absent = await tree.prepare('absent');
  await absent.layout();
  tree.state.stdout = 'Worker Version ID: ' + first;
  await absent.upload();
  tree.state.stdout = line;
  const build = await tree.prepare('present');
  await build.layout();
  for (const name of [...mutations, 'assets/a3-' + tree.sha + '.txt', 'assets/_astro/a3-' + tree.sha + '.txt']) {
    const undo = await mutate(name, tree, build);
    await assert.rejects(build.upload(), refused, name);
    assert.equal(tree.writes().length, 2, name);
    await undo();
  }
  await build.upload();
  assert.equal(tree.writes().length, 4);
  await tree.restore();
});

test.describe('activation guard', { concurrency: 6 }, () => {
  for (const name of mutations) test('after upload, changed ' + name + ' prevents activation and preserves the id for restore', async t => {
    const tree = await fixture(t);
    const build = await tree.prepare('marker');
    await build.layout();
    let undo;
    tree.state.after = async () => { undo = await mutate(name, tree, build); };
    await assert.rejects(build.upload(), refused);
    assert.equal(tree.writes().length, 1);
    await undo();
    const record = await tree.restore();
    assert.equal(record.builds[0].version, version);
    assert.equal(record.builds[0].activated, false);
    assert.equal(record.builds[0].sha, build.f);
    assert.equal(record.restored.sha, tree.sha);
  });
});

test('both trimmed lines replay through A2 before pinned upload and activation, only Wrangler gets deploy inputs', async t => {
  assert.deepEqual((await replay(['Current Version ID: ' + first, line])).map(row => row.version), [first, version]);
  const { repo, prepare, calls, writes, sha, restore } = await fixture(t);
  const { f, layout, upload, candidate } = await prepare('rate');
  await layout();
  const result = await upload();
  const cli = join(repo, wrangler);
  const config = join(candidate, 'wrangler.json');
  assert.deepEqual(writes().map(c => c.args), [
    [cli, 'versions', 'upload', '--config', config, '--tag', f, '--message', f],
    [cli, 'versions', 'deploy', version + '@100%', '--yes', '--config', config, '--message', f],
  ]);
  assert.ok(writes().every(c => c.cwd === candidate && c.correct && c.names.join() === 'account,deploy'));
  assert.ok(calls.filter(c => c.role !== 'wrangler').every(c => !c.names.length));
  assert.equal(result.version, version);
  assert.equal(result.sha, f);
  assert.equal(result.parent, sha);
  assert.equal(result.line, line);
  assert.equal(result.restoreRequired, true);
  assert.equal((await restore()).restored.version, restored);
});

for (const problem of ['wrong label', 'two lines', 'bad id', 'nonzero', 'activation', 'interrupt']) {
  test('ambiguous or failed ' + problem + ' leaves restoration required and cannot silently retry', async t => {
    const { prepare, state, writes, restore } = await fixture(t);
    const build = await prepare('marker');
    await build.layout();
    if (problem === 'wrong label') state.stdout = 'Current Version ID: ' + first;
    if (problem === 'two lines') state.stdout = line + '\n' + line;
    if (problem === 'bad id') state.stdout = line + deploy;
    if (problem === 'nonzero') state.code = 1;
    if (problem === 'activation') state.activation = 1;
    if (problem === 'interrupt') state.after = () => process.emit('SIGINT');
    await assert.rejects(build.upload(), refused);
    await assert.rejects(build.upload(), refused);
    assert.equal(writes().length, problem === 'activation' ? 2 : 1);
    const result = await restore();
    assert.equal(result.builds[0].activated, false);
    assert.equal(result.restored.version, restored);
  });
}

test('M6 records both immutable commit/version pairs and one fresh full manual main restore', async t => {
  const { prepare, state, restore, writes, sha, cwd } = await fixture(t);
  const main = snapshot(cwd);
  const builds = [];
  for (const kind of ['absent', 'present']) {
    const build = await prepare(kind);
    await build.layout();
    const id = kind === 'absent' ? first : version;
    state.stdout = 'Worker Version ID: ' + id;
    await build.upload();
    builds.push([build.f, id]);
  }
  const result = await restore();
  assert.deepEqual(result.builds.map(b => [b.sha, b.version]), builds);
  assert.equal(result.restored.sha, sha);
  assert.equal(result.restored.version, restored);
  assert.equal(result.restored.run, 123);
  assert.equal(result.restored.bootstrap, false);
  assert.equal(result.restored.environment, 'staging-manual');
  assert.equal(writes().length, 4);
  assert.equal(snapshot(cwd), main);
  await assert.rejects(restore(), refused);
});

test('restore refuses stale, automatic, rerun, skipped, unconfirmed or wrong-version evidence, keeps the original record', async t => {
  const { prepare, state, restore, writes, sha } = await fixture(t);
  const build = await prepare('marker');
  await build.layout();
  await build.upload();
  for (const [obj, key, bad] of [[state.run, 'created_at', '2025-01-01T00:00:00Z'], [state.run, 'head_sha', newer],
    [state.run, 'event', 'workflow_run'], [state.run, 'run_attempt', 2], [state.run, 'conclusion', 'failure'],
    [state.job, 'conclusion', 'skipped'], [state.job.steps[0], 'conclusion', 'skipped']]) {
    const before = obj[key];
    obj[key] = bad;
    await assert.rejects(restore(), refused);
    obj[key] = before;
  }
  await assert.rejects(restore(version), refused);
  await assert.rejects(restore(restored, []), refused);
  await assert.rejects(build.upload(), refused);
  const result = await restore();
  assert.equal(result.restored.sha, sha);
  assert.equal(result.builds[0].sha, build.f);
  assert.equal(writes().length, 2);
});

test('a present deployment needs the recorded absence activation on this main', async t => {
  const { prepare, writes } = await fixture(t);
  const build = await prepare('present');
  await build.layout();
  await assert.rejects(build.upload(), refused);
  assert.equal(writes().length, 0);
});

test('restore rejects a run timestamp in the future or a job with contradictory dispatch inputs', async t => {
  const { state, prepare, restore } = await fixture(t);
  const build = await prepare('absent');
  await build.layout();
  await build.upload();
  state.run.created_at = '2099-01-01T00:00:00Z';
  await assert.rejects(restore(), refused);
  state.run.created_at = null;
  state.run.inputs = { sha: state.main, bootstrap: 'true' };
  await assert.rejects(restore(), refused);
  state.run.inputs = { sha: newer, bootstrap: 'false' };
  await assert.rejects(restore(), refused);
  state.run.inputs = { sha: state.main, bootstrap: 'false' };
  assert.equal((await restore()).restored.version, restored);
});

test('interrupted restore resumes only the same verified run and version, preserving its original record', async t => {
  const { dir, state, prepare, restore, run } = await fixture(t);
  const build = await prepare('marker');
  await build.layout();
  await build.upload();
  const pending = join(dir, 'restore-required.json');
  const record = join(dir, 'restore-123.json');
  const archive = join(dir, 'builds-123.json');
  const original = read(pending);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === pending && to === archive) throw new Error('Interrupted before archive');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(restore(), refused); }
  finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const saved = read(record);
  assert.equal(read(pending), original);
  assert.ok(!existsSync(archive));
  await assert.rejects(restore(first), refused);
  state.run.id = state.job.run_id = 124;
  await assert.rejects(run(['restore', '124', restored], ['continue']), refused);
  assert.ok(!existsSync(join(dir, 'restore-124.json')));
  state.run.id = state.job.run_id = 123;
  state.run.conclusion = 'failure';
  await assert.rejects(restore(), refused);
  state.run.conclusion = 'success';
  assert.equal(read(pending), original);
  assert.deepEqual(await restore(), JSON.parse(saved));
  assert.equal(read(record), saved);
  assert.equal(read(archive), original);
  assert.ok(!existsSync(pending));
});
