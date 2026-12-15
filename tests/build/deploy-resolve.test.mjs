import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { artifactsFor, command, githubFixture, lines, newer, node, repo, root, sha, temp, token, workRun } from '../fixtures/deploy.mjs';

const identity = {
  sha, run_id: '91', run_attempt: '2', assets_artifact_id: '101', inventory_artifact_id: '102',
};
const ready = { deploy: 'true', ...identity, ready: 'true' };

async function fixture(t) {
  const dir = temp(t);
  const { state, env: apiEnv } = await githubFixture(t);
  const output = join(dir, 'outputs');
  const summary = join(dir, 'summary');
  const env = { ...apiEnv, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, DEPLOY_MODE: 'auto', WORKFLOW_SHA: sha };
  const run = async (overrides, eligible = false) => {
    for (const file of [output, summary]) writeFileSync(file, '');
    const options = { env: { ...env, ...overrides } };
    const result = eligible
      ? await command('bash', [join(root, 'tools/deploy/eligible.sh')], options)
      : await node('tools/deploy/resolve.mjs', [], options);
    const raw = readFileSync(output, 'utf8');
    return { ...result, raw, values: lines(raw), summary: readFileSync(summary, 'utf8') };
  };
  return { state, run };
}

test('resolver selects head and only a completed successful CI push from this repository and main', async t => {
  const { state, run } = await fixture(t);
  const pass = await run({ UPSTREAM_SHA: newer });
  assert.equal(pass.code, 0, pass.stderr);
  assert.deepEqual(pass.values, ready);
  assert.ok(pass.raw.endsWith('ready=true\n'));
  assert.deepEqual(state.calls.map(c => c.url), [
    '/repos/' + repo + '/git/ref/heads/main',
    '/repos/' + repo + '/actions/workflows/ci.yml/runs?head_sha=' + sha + '&per_page=100&page=1',
    '/repos/' + repo + '/actions/runs/91/artifacts?per_page=100&page=1',
  ]);
  assert.ok(state.calls.every(c => c.headers.authorization === 'Bearer ' + token));
  for (const [field, value] of Object.entries({
    path: '.github/workflows/other.yml', status: 'in_progress', conclusion: 'failure',
    event: 'pull_request', head_branch: 'other', head_repository: { full_name: 'other/site' }, head_sha: newer,
  })) {
    state.runs = [workRun(sha, { [field]: value })];
    const no = await run();
    assert.equal(no.code, 0, field);
    assert.deepEqual(no.values, { deploy: 'false' }, field);
    assert.match(no.summary, /no successful CI attempt/);
  }
});

test('resolver refuses each missing, duplicate or expired artifact', async t => {
  const { state, run } = await fixture(t);
  for (const index of [0, 1]) {
    for (const broken of ['missing', 'duplicate', 'expired']) {
      state.artifacts = artifactsFor();
      if (broken === 'missing') state.artifacts.splice(index, 1);
      if (broken === 'duplicate') state.artifacts.push({ ...state.artifacts[index], id: 9001 });
      if (broken === 'expired') state.artifacts[index].expired = true;
      assert.deepEqual((await run()).values, { deploy: 'false' }, index + ' ' + broken);
    }
  }
});

test('a partial CI rerun cannot reuse either prior artifact and a full rerun publishes its own pair', async t => {
  const { state, run } = await fixture(t);
  state.runs = [workRun(sha, { run_attempt: 3 })];
  assert.deepEqual((await run()).values, { deploy: 'false' });
  const [assets, inventory] = artifactsFor(sha, 3).map(item => ({ ...item, id: item.id + 10 }));
  state.artifacts.push(assets);
  assert.deepEqual((await run()).values, { deploy: 'false' });
  state.artifacts.push(inventory);
  assert.deepEqual((await run()).values, { ...ready, run_attempt: '3', assets_artifact_id: '111', inventory_artifact_id: '112' });
});

test('each malformed identity field fails with ready unset and no partial output', async t => {
  const { state, run } = await fixture(t);
  for (const [field, breakField] of Object.entries({
    sha: () => { state.head = sha + '\nready=true'; },
    run_id: () => { state.runs[0].id = '91'; },
    run_attempt: () => { state.runs[0].run_attempt = 3.25; },
    assets_artifact_id: () => { state.artifacts[0].id = null; },
    inventory_artifact_id: () => { delete state.artifacts[1].id; },
  })) {
    state.head = sha;
    state.runs = [workRun()];
    state.artifacts = artifactsFor();
    breakField();
    const result = await run();
    assert.equal(result.code, 1, field);
    assert.deepEqual(result.values, {}, field);
  }
});

const upstream = {
  GITHUB_EVENT_NAME: 'workflow_run', UPSTREAM_PATH: '.github/workflows/ci.yml', UPSTREAM_CONCLUSION: 'success',
  UPSTREAM_EVENT: 'push', UPSTREAM_BRANCH: 'main', UPSTREAM_REPOSITORY: repo, UPSTREAM_SHA: sha, STAGING_DEPLOY: 'on',
};
test('eligibility checks each upstream field and the exact case-sensitive switch', async t => {
  const { state, run } = await fixture(t);
  assert.deepEqual((await run(upstream, true)).values, { mode: 'auto', bootstrap: 'false' });
  for (const [name, value] of [
    ['UPSTREAM_PATH', 'other'], ['UPSTREAM_CONCLUSION', 'failure'], ['UPSTREAM_EVENT', 'pull_request'],
    ['UPSTREAM_BRANCH', 'main; printf injected >&2'], ['UPSTREAM_REPOSITORY', 'other/site'], ['UPSTREAM_SHA', newer],
    ...['ON', 'On', 'on ', 'off', ''].map(value => ['STAGING_DEPLOY', value]),
  ]) {
    const no = await run({ ...upstream, [name]: value }, true);
    assert.equal(no.code, 0);
    assert.equal(no.stderr, '');
    assert.deepEqual(no.values, {}, name + '=' + value);
  }
  state.onCall = (path, res) => res.writeHead(500).end();
  assert.equal((await run(upstream, true)).code, 1);
});

const manual = {
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  DISPATCH_SHA: sha, DISPATCH_BOOTSTRAP: 'false', STAGING_BOOTSTRAP: '', STAGING_DEPLOY: 'off',
};

test('manual approval binds every pre-review field and aborts if the head or CI identity changes', async t => {
  const { state, run } = await fixture(t);
  const eligible = await run(manual, true);
  assert.deepEqual(eligible.values, { mode: 'manual', bootstrap: 'false', ...identity });
  for (const [field, value] of Object.entries(identity)) assert.match(eligible.summary, new RegExp(field + '=' + value));
  const approval = {
    DEPLOY_MODE: 'manual', BOOTSTRAP: 'false',
    ...Object.fromEntries(Object.entries(identity).map(([field, value]) => ['APPROVED_' + field.toUpperCase(), value])),
  };
  assert.deepEqual((await run(approval)).values, ready);
  state.head = newer;
  assert.deepEqual((await run(approval)).values, { deploy: 'false' });
  state.head = sha;
  state.artifacts[0].id++;
  assert.deepEqual((await run(approval)).values, { deploy: 'false' });
  state.artifacts = artifactsFor();
  state.onCall = path => { if (path === '/actions/runs/91/artifacts') state.head = newer; };
  assert.deepEqual((await run(approval)).values, { deploy: 'false' });
});

test('manual dispatch requires main and a full SHA, and bootstrap is refused once closed', async t => {
  const { run } = await fixture(t);
  for (const overrides of [
    { GITHUB_REF: 'refs/heads/other' }, { DISPATCH_SHA: '' }, { DISPATCH_SHA: newer },
    ...['OPEN', 'open ', 'closed', ''].map(STAGING_BOOTSTRAP => ({ DISPATCH_BOOTSTRAP: 'true', STAGING_BOOTSTRAP })),
  ]) assert.deepEqual((await run({ ...manual, ...overrides }, true)).values, {});
  assert.deepEqual((await run({ ...manual, DISPATCH_BOOTSTRAP: 'true', STAGING_BOOTSTRAP: 'open' }, true)).values,
    { mode: 'manual', bootstrap: 'true', ...identity });
  const approved = Object.fromEntries(Object.entries(identity).map(([field, value]) => ['APPROVED_' + field.toUpperCase(), value]));
  assert.deepEqual((await run({ ...approved, DEPLOY_MODE: 'manual', BOOTSTRAP: 'true', STAGING_BOOTSTRAP: 'closed' })).values,
    { deploy: 'false' });
  assert.deepEqual((await run({ ...approved, DEPLOY_MODE: 'manual', BOOTSTRAP: 'true', STAGING_BOOTSTRAP: 'open' })).values, ready);
});

test('resolver rejects invalid job controls and automatic bootstrap before looking up a candidate', async t => {
  const { state, run } = await fixture(t);
  for (const value of [undefined, '', 'AUTO', 'manua']) {
    const result = await run({ DEPLOY_MODE: value, BOOTSTRAP: 'true', STAGING_BOOTSTRAP: 'open' });
    assert.equal(result.code, 1);
    assert.deepEqual(result.values, {});
  }
  for (const value of ['TRUE', 'false ', '1']) {
    const result = await run({ BOOTSTRAP: value });
    assert.equal(result.code, 1);
    assert.deepEqual(result.values, {});
  }
  for (const setting of ['closed', 'open']) {
    const result = await run({ BOOTSTRAP: 'true', STAGING_BOOTSTRAP: setting });
    assert.equal(result.code, 0);
    assert.deepEqual(result.values, { deploy: 'false' });
    assert.match(result.summary, /Bootstrap requires a manual deploy/);
  }
  assert.deepEqual(state.calls, []);
  assert.deepEqual((await run({ BOOTSTRAP: '' })).values, ready);
});

test('the subprocess fixture reports signal termination as a failure', async () => {
  const result = await command(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")'], { env: {} });
  assert.equal(result.code, 'SIGTERM');
  assert.equal(result.signal, 'SIGTERM');
});
