import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { artifactsFor, command, githubFixture, lines, newer, node, repo, sha, temp, token, workRun } from '../fixtures/deploy.mjs';

const identity = {
  sha, run_id: '91', run_attempt: '2', assets_artifact_id: '101', inventory_artifact_id: '102',
};

async function fixture(t) {
  const dir = temp(t);
  const { state, env: apiEnv } = await githubFixture(t);
  const output = join(dir, 'outputs');
  const summary = join(dir, 'summary');
  const env = {
    ...apiEnv, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, SHA: sha,
  };
  const run = async (overrides, args = []) => {
    for (const file of [output, summary]) writeFileSync(file, '');
    const result = await node('tools/deploy/resolve.mjs', args, { env: { ...env, ...overrides } });
    const raw = readFileSync(output, 'utf8');
    const message = readFileSync(summary, 'utf8');
    assert.ok(![result.stdout, result.stderr, raw, message].some(text => text.includes(token)));
    return { ...result, raw, values: lines(raw), summary: message };
  };
  return { state, run };
}

function refused(result, reason) {
  assert.equal(result.code, 1);
  assert.equal(result.raw, '');
  assert.equal(result.stdout, '');
  assert.match(result.stderr, reason);
}

test('dispatch writes exactly the checked identity and shows it for approval', async t => {
  const { state, run } = await fixture(t);
  const pass = await run();
  assert.equal(pass.code, 0, pass.stderr);
  assert.deepEqual(pass.values, identity);
  assert.ok(pass.summary.includes(pass.raw.trimEnd()));
  assert.deepEqual(state.calls.map(c => c.url), [
    '/repos/' + repo + '/git/ref/heads/main',
    '/repos/' + repo + '/actions/workflows/ci.yml/runs?head_sha=' + sha + '&per_page=100&page=1',
    '/repos/' + repo + '/actions/runs/91/artifacts?per_page=100&page=1',
    '/repos/' + repo + '/git/ref/heads/main',
  ]);
  assert.ok(state.calls.every(c => c.headers.authorization === 'Bearer ' + token));
});

test('dispatch requires the main ref, a full lowercase SHA and the same workflow commit before lookup', async t => {
  const { state, run } = await fixture(t);
  refused(await run({ GITHUB_REF: 'refs/heads/other' }), /refs\/heads\/main/);
  for (const SHA of [undefined, '', sha.slice(1), sha.toUpperCase(), sha + '\n', 'g'.repeat(40)]) {
    refused(await run({ SHA, GITHUB_SHA: SHA }), /SHA/);
  }
  refused(await run({ GITHUB_SHA: newer }), /workflow/);
  refused(await run({}, ['--head']), /arguments/);
  assert.deepEqual(state.calls, []);
});

test('an older successful commit and a head superseded during artifact lookup are both refused', async t => {
  const { state, run } = await fixture(t);
  state.head = newer;
  refused(await run(), /head of main/);
  state.head = sha;
  state.onCall = path => { if (path === '/actions/runs/91/artifacts') state.head = newer; };
  refused(await run(), /head of main/);
  assert.equal(state.calls.at(-1).path, '/git/ref/heads/main');
});

test('resolver requires a completed successful CI push from this repository and main', async t => {
  const { state, run } = await fixture(t);
  for (const [field, value] of Object.entries({
    path: '.github/workflows/other.yml', status: 'in_progress', conclusion: 'failure',
    event: 'pull_request', head_branch: 'other', head_repository: { full_name: 'other/site' }, head_sha: newer,
  })) {
    state.runs = [workRun(sha, { [field]: value })];
    refused(await run(), /successful CI/);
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
      refused(await run(), /artifact/);
    }
  }
});

test('a partial CI rerun cannot reuse either prior artifact and a full rerun publishes its own pair', async t => {
  const { state, run } = await fixture(t);
  state.runs = [workRun(sha, { run_attempt: 3 })];
  refused(await run(), /artifact/);
  const [assets, inventory] = artifactsFor(sha, 3).map(item => ({ ...item, id: item.id + 10 }));
  state.artifacts.push(assets);
  refused(await run(), /artifact/);
  state.artifacts.push(inventory);
  assert.deepEqual((await run()).values, { ...identity, run_attempt: '3', assets_artifact_id: '111', inventory_artifact_id: '112' });
});

test('an older success cannot replace the latest attempt of the same run', async t => {
  const { state, run } = await fixture(t);
  const latest = workRun(sha, { run_attempt: 3, conclusion: 'failure' });
  state.runs = [workRun(), latest];
  refused(await run(), /successful CI/);
  latest.conclusion = 'success';
  state.runs.reverse();
  refused(await run(), /artifact/);
  state.artifacts.push(...artifactsFor(sha, 3).map(item => ({ ...item, id: item.id + 10 })));
  assert.deepEqual((await run()).values, { ...identity, run_attempt: '3', assets_artifact_id: '111', inventory_artifact_id: '112' });
});

test('an older successful run cannot supply artifacts missing from the newest successful run', async t => {
  const { state, run } = await fixture(t);
  state.runs = [workRun(), workRun(sha, { id: 92, run_attempt: 1 })];
  state.onCall = (path, res) => {
    if (path === '/actions/runs/92/artifacts') return res.writeHead(200).end(JSON.stringify({ artifacts: [] }));
  };
  refused(await run(), /Expected exactly one unexpired artifact of each kind for the latest CI attempt/);
  assert.deepEqual(state.calls.map(call => call.path).filter(path => path.endsWith('/artifacts')), ['/actions/runs/92/artifacts']);
});

test('each malformed identity field fails without partial output', async t => {
  const { state, run } = await fixture(t);
  for (const [field, breakField] of Object.entries({
    sha: () => { state.head = sha + '\nextra=true'; },
    run_id: () => { state.runs[0].id = '91'; },
    run_attempt: () => { state.runs[0].run_attempt = 3.25; },
    assets_artifact_id: () => { state.artifacts[0].id = null; },
    inventory_artifact_id: () => { delete state.artifacts[1].id; },
  })) {
    state.head = sha;
    state.runs = [workRun()];
    state.artifacts = artifactsFor();
    breakField();
    refused(await run(), new RegExp(field));
  }
});

test('lookup failures give a reason without echoing the API response', async t => {
  const { state, run } = await fixture(t);
  state.onCall = (_, res) => res.writeHead(500).end(token);
  refused(await run(), /HTTP 500/);
});

test('the subprocess fixture reports signal termination as a failure', async () => {
  const result = await command(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")'], { env: {} });
  assert.equal(result.code, 'SIGTERM');
  assert.equal(result.signal, 'SIGTERM');
});
