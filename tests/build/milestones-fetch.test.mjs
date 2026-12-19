import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// tools/milestones.mjs --out: CI's fetch step on a push to main, the only step that holds the job's token. It
// retries only what may pass on a retry, bounds every wait, and never prints the token, a header or a body.
const root = fileURLToPath(new URL('../../', import.meta.url));
const tool = join(root, 'tools/milestones.mjs');
const token = 'test-token-6f1c2a';
const headerMarker = 'header-marker-93d0';
const bodyMarker = 'body-marker-4b7e';
const milestone = n => ({
  number: n, title: `M${n}: x`, state: 'open', open_issues: 1, closed_issues: 2, html_url: `https://github.com/ironafs/ironafs/milestone/${n}`,
  description: 'not kept', creator: { login: 'not kept' },
});

const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'ironafs-ms-fetch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A local API stub: `answer(response, attempt)` answers the attempt-th request (from 1); `seen` holds each request. */
async function stub(t, answer) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, headers: request.headers });
    response.setHeader('X-Probe', headerMarker);
    answer(response, seen.length);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}/repos/ironafs/ironafs/milestones`, seen };
}

const reply = (status, body = '', headers = {}) => response => {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(body);
};

/** Runs the tool with only the given environment (no inherited token); short waits keep every case under a second. */
function run(env, args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [tool, ...args], {
      cwd: root,
      timeout: 10_000,
      env: { PATH: process.env.PATH, GITHUB_TOKEN: token, MILESTONES_TIMEOUT_MS: '200', MILESTONES_RETRY_PAUSES_MS: '10,10', ...env },
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('close', code => resolve({ code, output }));
  });
}

const leaksNothing = output => {
  assert.ok(!output.includes(token), 'the token is never printed');
  assert.ok(!output.includes(headerMarker), 'no response header is printed');
  assert.ok(!output.includes(bodyMarker), 'no response body is printed');
};

test('--out writes { fetchedAt, milestones } with the snapshot\'s fields, sending the token', async t => {
  const api = await stub(t, reply(200, JSON.stringify([milestone(1), milestone(2)])));
  const out = join(temp(t), 'milestones.json');
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', out]);
  assert.equal(code, 0, output);
  const written = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(Object.keys(written), ['fetchedAt', 'milestones']);
  assert.match(written.fetchedAt, /^\d{4}-\d{2}-\d{2}$/);
  const keep = ({ number, title, state, open_issues, closed_issues, html_url }) => ({ number, title, state, open_issues, closed_issues, html_url });
  assert.deepEqual(written.milestones, [keep(milestone(1)), keep(milestone(2))]);
  assert.equal(api.seen.length, 1);
  assert.equal(api.seen[0].url, '/repos/ironafs/ironafs/milestones');
  assert.equal(api.seen[0].headers.authorization, `Bearer ${token}`);
  assert.equal(api.seen[0].headers.accept, 'application/vnd.github+json');
  leaksNothing(output);
});

test('500, 500, 200: the third attempt succeeds', async t => {
  const api = await stub(t, (response, attempt) => reply(attempt < 3 ? 500 : 200, JSON.stringify([milestone(1)]))(response));
  const out = join(temp(t), 'milestones.json');
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', out]);
  assert.equal(code, 0, output);
  assert.equal(api.seen.length, 3);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).milestones.length, 1);
  leaksNothing(output);
});

test('a 429 is retried', async t => {
  const api = await stub(t, (response, attempt) => reply(attempt < 2 ? 429 : 200, '[]')(response));
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', join(temp(t), 'milestones.json')]);
  assert.equal(code, 0, output);
  assert.equal(api.seen.length, 2);
});

test('three 5xx answers fail after three attempts and write nothing', async t => {
  const api = await stub(t, reply(503, `{"message":"${bodyMarker}"}`));
  const out = join(temp(t), 'milestones.json');
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', out]);
  assert.notEqual(code, 0);
  assert.equal(api.seen.length, 3);
  assert.match(output, /GitHub API answered 503/);
  assert.equal(existsSync(out), false);
  leaksNothing(output);
});

test('a 403 fails at once, naming the status only', async t => {
  const api = await stub(t, reply(403, `{"message":"${bodyMarker}"}`));
  const out = join(temp(t), 'milestones.json');
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', out]);
  assert.notEqual(code, 0);
  assert.equal(api.seen.length, 1);
  assert.match(output, /GitHub API answered 403/);
  assert.equal(existsSync(out), false);
  leaksNothing(output);
});

test('a server that never answers times out on each of the three attempts', async t => {
  const api = await stub(t, () => {});
  const started = Date.now();
  const { code, output } = await run({ MILESTONES_API_URL: api.url, MILESTONES_TIMEOUT_MS: '100' }, ['--out', join(temp(t), 'milestones.json')]);
  assert.notEqual(code, 0);
  assert.equal(api.seen.length, 3);
  assert.match(output, /TimeoutError/);
  assert.ok(Date.now() - started < 5000, 'bounded by the injected timeout');
  leaksNothing(output);
});

test('a dropped connection is a network error and is retried', async t => {
  const api = await stub(t, response => response.socket.destroy());
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', join(temp(t), 'milestones.json')]);
  assert.notEqual(code, 0);
  assert.equal(api.seen.length, 3);
  assert.match(output, /TypeError/);
  leaksNothing(output);
});

test('a 200 with an HTML body fails at once, and the body is not printed', async t => {
  const api = await stub(t, reply(200, `<html><body>${bodyMarker}</body></html>`, { 'Content-Type': 'text/html' }));
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', join(temp(t), 'milestones.json')]);
  assert.notEqual(code, 0);
  assert.equal(api.seen.length, 1);
  assert.match(output, /GitHub API answered 200 with a body that is not JSON/);
  leaksNothing(output);
});

test('a 200 that is not an array fails at once', async t => {
  const api = await stub(t, reply(200, `{"message":"${bodyMarker}"}`));
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', join(temp(t), 'milestones.json')]);
  assert.notEqual(code, 0);
  assert.equal(api.seen.length, 1);
  assert.match(output, /did not return an array/);
  leaksNothing(output);
});

test('a redirect fails without a second request', async t => {
  const api = await stub(t, reply(302, '', { Location: '/elsewhere' }));
  const { code, output } = await run({ MILESTONES_API_URL: api.url }, ['--out', join(temp(t), 'milestones.json')]);
  assert.notEqual(code, 0);
  assert.deepEqual(api.seen.map(request => request.url), ['/repos/ironafs/ironafs/milestones']);
  leaksNothing(output);
});

test('a MILESTONES_API_URL other than the API or plain http on 127.0.0.1 is refused before any request', async t => {
  const api = await stub(t, reply(200, '[]'));
  const { port } = new URL(api.url);
  for (const url of [
    'http://127.0.0.1:80@other.example/',
    `http://127.0.0.1:${port}@127.0.0.1:${port}/`,
    `http://u:p@127.0.0.1:${port}/`,
    `http://localhost:${port}/`,
    `https://127.0.0.1:${port}/`,
    'https://api.github.com/repos/ironafs/ironafs/milestones',
    'https://api.github.com.example/repos/ironafs/ironafs/milestones?state=all&sort=due_on',
    'not a url',
  ]) {
    const out = join(temp(t), 'milestones.json');
    const { code, output } = await run({ MILESTONES_API_URL: url }, ['--out', out]);
    assert.notEqual(code, 0, url);
    assert.match(output, /MILESTONES_API_URL must be/, url);
    assert.equal(existsSync(out), false);
  }
  assert.deepEqual(api.seen, []);
});

test('bad arguments and bad test settings are refused before any request', async t => {
  const api = await stub(t, reply(200, '[]'));
  const out = join(temp(t), 'milestones.json');
  for (const [env, args] of [
    [{}, ['--out']],
    [{}, ['--out', '']],
    [{}, ['--other', out]],
    [{ MILESTONES_TIMEOUT_MS: '0' }, ['--out', out]],
    [{ MILESTONES_RETRY_PAUSES_MS: '10' }, ['--out', out]],
    [{ MILESTONES_RETRY_PAUSES_MS: '10,x' }, ['--out', out]],
    [{ MILESTONES_TIMEOUT_MS: '10001' }, ['--out', out]],
    [{ MILESTONES_TIMEOUT_MS: '9'.repeat(400) }, ['--out', out]],
    [{ MILESTONES_RETRY_PAUSES_MS: '2001,10' }, ['--out', out]],
    [{ MILESTONES_RETRY_PAUSES_MS: '10,5001' }, ['--out', out]],
    [{ MILESTONES_RETRY_PAUSES_MS: `10,${'9'.repeat(400)}` }, ['--out', out]],
  ]) {
    const { code } = await run({ MILESTONES_API_URL: api.url, ...env }, args);
    assert.notEqual(code, 0, JSON.stringify([env, args]));
  }
  assert.deepEqual(api.seen, []);
  assert.equal(existsSync(out), false);
});

test('tools/milestones.mjs imports only node: modules', () => {
  const source = readFileSync(tool, 'utf8');
  const specifiers = [...source.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1]);
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) assert.match(specifier, /^node:/);
  assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(/, 'no dynamic import or require');
});

// The fetch step holds the token, runs before npm ci (no dependency code exists yet) and only on a push to main;
// the npm test step hands its file to the build and requires live data under the same condition.
test('ci.yml: the fetch step precedes npm ci on a push to main, and is the test job\'s only step with the token', () => {
  const ci = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const pushToMain = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
  const steps = ci.jobs.test.steps;
  const setup = steps.findIndex(step => step.uses?.startsWith('actions/setup-node@'));
  const fetchStep = steps.findIndex(step => step.run?.startsWith('node tools/milestones.mjs'));
  const install = steps.findIndex(step => step.run === 'npm ci');
  assert.ok(setup >= 0 && fetchStep === setup + 1 && install === fetchStep + 1, `${setup} ${fetchStep} ${install}`);
  assert.deepEqual(steps[fetchStep], {
    name: 'Fetch the milestones (push to main only)',
    if: pushToMain,
    'timeout-minutes': 2,
    env: { GITHUB_TOKEN: '${{ github.token }}' },
    run: 'node tools/milestones.mjs --out "$RUNNER_TEMP/milestones.json"',
  });
  for (const upload of steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'))) assert.equal(upload.if, pushToMain);
  const holders = steps.filter(step => /GITHUB_TOKEN|github\.token/.test(JSON.stringify(step)));
  assert.deepEqual(holders, [steps[fetchStep]]);
  assert.equal(ci.env, undefined);
  assert.equal(ci.jobs.test.env, undefined);
  const npmTest = steps.filter(step => step.run === 'npm test');
  assert.equal(npmTest.length, 1);
  assert.deepEqual(npmTest[0].env, {
    MILESTONES_FIXTURE: '',
    MILESTONES_FILE: `\${{ ${pushToMain} && format('{0}/milestones.json', runner.temp) || '' }}`,
    MILESTONES_REQUIRE_LIVE: `\${{ ${pushToMain} && '1' || '' }}`,
  });
});
