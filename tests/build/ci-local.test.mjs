import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// tools/ci-local.mjs: a filter that matches no slice is a failure, not an empty pass; the hardware gate builds the
// checkout before it measures (dist/ is untracked) and stops when that build fails.
const root = fileURLToPath(new URL('../../', import.meta.url));
const tool = join(root, 'tools/ci-local.mjs');

test('a name filter that matches no slice exits non-zero and runs nothing', () => {
  const out = mkdtempSync(join(tmpdir(), 'ironafs-ci-local-'));
  try {
    const run = spawnSync(process.execPath, [tool, '--out', out, 'no-such-slice-name'], { cwd: root, encoding: 'utf8', timeout: 20_000 });
    assert.notEqual(run.status, 0);
    assert.match(run.stdout, /no slice matches "no-such-slice-name"/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('the hardware gate builds first, and a failed build fails the gate before anything is measured', { skip: process.platform === 'win32' }, () => {
  const bin = mkdtempSync(join(tmpdir(), 'ironafs-fake-npm-'));
  try {
    const log = join(bin, 'calls');
    // npm stands in for the build: it records its arguments and fails
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`);
    chmodSync(join(bin, 'npm'), 0o755);
    const run = spawnSync(process.execPath, [tool, '--hardware', '--out', bin], {
      cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stdout, /hardware gate: FAILED \(the build of [0-9a-f]{40} failed\)/);
    assert.equal(readFileSync(log, 'utf8').trim(), 'run build');
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

// The CLI resolves Playwright beside itself. Give it a private checkout so neither a browser
// nor the state of the developer's worktree can affect the participation checks.
function localFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ironafs-hardware-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), tools = join(dir, 'tools'), cli = join(dir, 'node_modules/@playwright/test');
  for (const path of [bin, tools, cli]) mkdirSync(path, { recursive: true });
  for (const file of ['ci-local.mjs', 'ci-slices.mjs']) copyFileSync(join(root, 'tools', file), join(tools, file));
  const sha = 'a'.repeat(40);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
state=$BEFORE
if [ -f measured ]; then state=$AFTER; fi
case "$1" in
  rev-parse)
    case "$state" in
      moved) echo ${'b'.repeat(40)} ;;
      empty) exit 0 ;;
      *) echo ${sha} ;;
    esac
    if [ "$state" = head-error ]; then exit 1; fi ;;
  status)
    case "$state" in
      tracked) echo " M src/page" ;;
      untracked) case "$*" in *--untracked-files=no*|*"-uno"*) ;; *) echo "?? new-page" ;; esac ;;
      status-error) exit 1 ;;
    esac ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  const workflows = join(dir, '.github/workflows');
  mkdirSync(workflows, { recursive: true });
  writeFileSync(join(workflows, 'ci.yml'), `
      matrix:
        include:
          - name: first
            browser: chromium
            args: --project=first
          - name: second
            browser: webkit
            args: --project=second
`);
  writeFileSync(join(bin, 'npm'), `#!/bin/sh
echo "$*" >> calls
case "$*" in
  "run build") echo built > built ;;
  "run budget:mobile")
    echo "budget ran"
    if [ "$BUDGET" = signal ]; then kill -TERM $$; fi
    exit "$BUDGET" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(cli, 'cli.js'), `
const fs = require('node:fs');
const assert = require('node:assert/strict');
if (!process.env.BUDGET_HW) {
  const project = process.argv.find(a => a.startsWith('--project=')).split('=')[1];
  fs.appendFileSync('calls', project + '\\n');
  const result = project === 'first' ? process.env.BROWSER : '0';
  if (result !== 'missing') fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, result === 'malformed' ? '{' : '{"suites":[]}');
  if (result === 'signal') process.kill(process.pid, 'SIGTERM');
  process.exit(result === '1' ? 1 : 0);
}
assert(fs.existsSync('built'));
assert.equal(process.env.BUDGET_HW, '1');
assert(process.argv.includes('--project=chromium-phone'));
assert(process.argv.includes('tests/e2e/budgets.spec.mjs'));
fs.writeFileSync('measured', '');
if (process.env.WRITE === 'yes') fs.copyFileSync('report.json', process.env.PLAYWRIGHT_JSON_OUTPUT_NAME);
process.exitCode = Number(process.env.EXIT);
`);
  return { dir, bin, tools };
}

function hardwareFixture(t) {
  const { dir, bin, tools } = localFixture(t);
  return (t, label, { specs = hardwareSpecs(), before = '', after = '', errors = [], malformed, stale, exit = 0 } = {}) => {
    for (const file of ['built', 'measured', 'hardware.json']) rmSync(join(dir, file), { force: true });
    writeFileSync(join(dir, 'calls'), '');
    const report = JSON.stringify({ errors, suites: [{ title: 'budgets.spec.mjs', suites: [{ title: 'phone profile', specs }] }] });
    writeFileSync(join(dir, 'report.json'), malformed ? '{' : report);
    if (stale) writeFileSync(join(dir, 'hardware.json'), report);
    const run = spawnSync(process.execPath, [join(tools, 'ci-local.mjs'), '--hardware', '--out', dir], {
      cwd: dir, encoding: 'utf8', timeout: 20_000,
      env: { PATH: `${bin}:${process.env.PATH}`, BEFORE: before, AFTER: after, WRITE: stale ? 'no' : 'yes', EXIT: String(exit) },
    });
    assert.ifError(run.error);
    assert.doesNotMatch(readFileSync(join(dir, 'calls'), 'utf8'), /budget:mobile/);
    const outcome = run.stdout.split('\n').find(line => /^hardware gate: (PASSED|FAILED)/.test(line));
    t.diagnostic(`${label} — ${outcome ?? run.stderr.split('\n').find(line => line.startsWith('SyntaxError:'))}`);
    return run;
  };
}

function slicesFixture(t) {
  const { dir, bin, tools } = localFixture(t);
  return (browser, budget, args = []) => {
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    const run = spawnSync(process.execPath, [join(tools, 'ci-local.mjs'), ...args], {
      cwd: dir, encoding: 'utf8', timeout: 20_000,
      env: { PATH: `${bin}:${process.env.PATH}`, BROWSER: String(browser), BUDGET: String(budget), WRITE: 'no', EXIT: '0' },
    });
    assert.ifError(run.error);
    return { status: run.status, calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean), output: run.stdout };
  };
}

test('full runs budget once even after browser failure', { skip: process.platform === 'win32' }, async t => {
  const run = slicesFixture(t);
  for (const [browser, budget] of [[0, 0], [0, 1], [1, 0], [1, 1], ['missing', 0], ['malformed', 0], ['signal', 0], [0, 'signal']]) {
    await t.test(`browser ${browser}, budget ${budget}`, () => {
      const result = run(browser, budget, budget === 1 ? ['--out', 'reports'] : []);
      assert.equal(result.status, browser || budget ? 1 : 0, result.output);
      assert.deepEqual(result.calls, ['first', 'second', 'run budget:mobile']);
      assert.match(result.output, /budget ran/);
    });
  }
});

test('filters and hardware omit budget', { skip: process.platform === 'win32' }, t => {
  const run = slicesFixture(t);
  const filtered = run(0, 1, ['first']);
  assert.equal(filtered.status, 0);
  assert.deepEqual(filtered.calls, ['first']);
  const missing = run(0, 1, ['unmatched']);
  assert.equal(missing.status, 1);
  assert.deepEqual(missing.calls, []);
  assert.deepEqual(run(0, 1, ['--hardware']).calls, ['run build']);
});

const titles = {
  lcp: 'LCP within 2000 ms for the hero, CLS within 0.05: a first visit with no input, through the whole intro',
  rest: 'hardware GL: at rest after the intro, a tap on #menu-button paints the open dialog within 150 ms',
  build: 'hardware GL: a tap on #menu-button while the scene is being built paints the dialog within 150 ms',
  long: 'hardware GL: long-task time over 50 ms within 200 ms in the first 10 s, the 3D included',
};

function hardwareSpecs() {
  return Object.values(titles).map(title => ({
    title, file: 'budgets.spec.mjs',
    tests: [{
      projectName: 'chromium-phone', expectedStatus: 'passed',
      annotations: [{ type: 'renderer', description: 'Apple M4' }],
      results: [{ status: 'passed', retry: 0, annotations: [{ type: 'scene live', description: '1234 ms' }] }],
    }],
  }));
}

test('hardware requires all four once', { skip: process.platform === 'win32' }, async t => {
  const run = hardwareFixture(t);
  await t.test('all four pass once', t => {
    const specs = hardwareSpecs();
    specs.push({ title: 'desktop only', file: 'budgets.spec.mjs', tests: [
      { projectName: 'chromium-phone', expectedStatus: 'skipped', results: [{ status: 'skipped' }] },
    ] });
    const result = run(t, 'control', { specs });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /hardware gate: PASSED/);
    assert.match(result.stdout, /renderer: Apple M4/);
    assert.match(result.stdout, /scene live: 1234 ms/);
  });

  // A duplicate with no attempts still counts as a second test entry.
  for (const [name, change] of [
    ['omitted', (spec, _, specs) => specs.splice(specs.indexOf(spec), 1)],
    ['skipped', (_, entry) => { entry.expectedStatus = entry.results[0].status = 'skipped'; }],
    ['failed', (_, entry) => { entry.results[0].status = 'failed'; }],
    ['wrong project', (_, entry) => { entry.projectName = 'chromium-desktop'; }],
    ['wrong file', spec => { spec.file = 'other.spec.mjs'; }],
    ['longer title', spec => { spec.title += ' extra'; }],
    ['duplicate', (spec, entry) => spec.tests.push(entry)],
    ['duplicate without results', (spec, entry) => spec.tests.push({ ...entry, results: [] })],
    ['retry', (_, entry) => { entry.results = [{ status: 'failed', retry: 0 }, { status: 'passed', retry: 1 }]; }],
    ['retry alone', (_, entry) => { entry.results[0].retry = 1; }],
    ['empty results', (_, entry) => { entry.results = []; }],
    ['expected failure', (_, entry) => { entry.expectedStatus = 'failed'; }],
  ]) {
    await t.test(name, t => {
      const accepted = [];
      for (const [key, title] of Object.entries(titles)) {
        const specs = hardwareSpecs();
        const spec = specs.find(s => s.title === title);
        change(spec, spec.tests[0], specs);
        const result = run(t, `${name} ${key}`, { specs });
        if (result.status !== 1 || !result.stdout.includes('hardware gate: FAILED')) accepted.push(key);
      }
      assert.deepEqual(accepted, []);
    });
  }

  for (const [name, options] of [
    ['tracked change before', { before: 'tracked' }],
    ['tracked change after', { after: 'tracked' }],
    ['untracked file before', { before: 'untracked' }],
    ['untracked file after', { after: 'untracked' }],
    ['HEAD moved', { after: 'moved' }],
    ['HEAD read failed before', { before: 'head-error' }],
    ['HEAD read failed after', { after: 'head-error' }],
    ['status read failed before', { before: 'status-error' }],
    ['status read failed after', { after: 'status-error' }],
    ['empty HEAD', { before: 'empty', after: 'empty' }],
    ['stale report', { stale: true }],
    ['malformed JSON', { malformed: true }],
    ['report error', { errors: [{ message: 'worker stopped' }] }],
    ['nonzero Playwright exit', { exit: 1 }],
  ]) {
    await t.test(name, t => {
      const result = run(t, name, options);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stdout, /hardware gate: FAILED/);
    });
  }
});
