// Runs CI's browser suite locally, slice by slice as the e2e matrix in .github/workflows/ci.yml has it (each slice's
// project, files, shard and worker count), one after another, with CI=1. Build first (npm run build); set PORT to a
// free port. Prints each slice's counts and exits non-zero when any test failed, or when a name filter matches no slice.
// An unfiltered run also requires the mobile budget to pass after the browser tests.
//   PORT=4617 node tools/ci-local.mjs [--out <dir>] [name filter]
//   PORT=4617 node tools/ci-local.mjs chromium-hosts
// --hardware measures the phone's long tasks, both menu taps and LCP/CLS on the host GPU.
// Build the clean checkout here because dist/ may belong to another commit. All four measurements
// must pass once on that same commit. Print the browser, renderer and measurements for the PR.
//   PORT=4617 node tools/ci-local.mjs --hardware
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slices } from './ci-slices.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@playwright/test/cli.js');
const argv = process.argv.slice(2);
const hardware = argv.includes('--hardware');
if (hardware) argv.splice(argv.indexOf('--hardware'), 1);
const outAt = argv.indexOf('--out');
const out = outAt >= 0 ? argv.splice(outAt, 2)[1] : join(root, 'test-results/ci-local');
const filter = argv[0];
mkdirSync(out, { recursive: true });

/** passed, failed, flaky, skipped and timed-out counts from a JSON report. */
function counts(file) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(report.suites)) throw new Error('missing suites');
  const c = { passed: 0, failed: 0, timedOut: 0, skipped: 0, interrupted: 0 };
  const failures = [];
  const walk = suite => {
    for (const spec of suite.specs ?? []) for (const t of spec.tests) for (const r of t.results) {
      c[r.status] = (c[r.status] ?? 0) + 1;
      if (r.status === 'failed' || r.status === 'timedOut') failures.push(`${t.projectName} ${spec.file}:${spec.line} ${spec.title}`);
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites) walk(suite);
  return { c, failures };
}

if (hardware) {
  const fail = reason => {
    console.log(`hardware gate: FAILED (${reason})`);
    process.exit(1);
  };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) fail(`git ${args[0]} failed`);
    return result.stdout.trim();
  };
  const checkout = () => {
    const sha = git('rev-parse', 'HEAD');
    if (!/^[0-9a-f]{40}$/.test(sha)) fail('invalid HEAD');
    return { sha, dirty: git('status', '--porcelain', '--untracked-files=all') !== '' };
  };
  const { sha, dirty } = checkout();
  const build = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
  if (build.status !== 0) fail(`the build of ${sha} failed`);
  if (dirty) fail(`uncommitted changes before building ${sha}`);

  // A runner that exits without writing JSON must never get credit for an earlier run.
  const json = resolve(out, 'hardware.json');
  try { rmSync(json, { force: true }); } catch { fail('could not remove the previous Playwright report'); }
  const run = spawnSync(process.execPath, [cli, 'test', '--reporter=dot,json', '--project=chromium-phone', '--workers=1', 'tests/e2e/budgets.spec.mjs'], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CI: '1', BUDGET_HW: '1', PLAYWRIGHT_JSON_OUTPUT_NAME: json },
  });
  const after = checkout();
  const changed = after.sha !== sha || after.dirty;
  console.log(`hardware gate: commit ${sha}, built from it by this run${changed ? ' (the checkout changed during the run)' : ''}`);
  const problems = [];
  if (changed) problems.push('the checkout changed');
  if (run.status !== 0) problems.push('Playwright failed');

  // Count entries before collecting attempts. A second entry with no results is still a duplicate.
  const entries = [];
  const walk = suite => {
    for (const spec of suite.specs ?? []) for (const t of spec.tests) {
      for (const r of t.results) console.log(`  ${r.status}: ${spec.title}`);
      if (spec.file === 'budgets.spec.mjs' && t.projectName === 'chromium-phone') entries.push({ title: spec.title, test: t });
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  try {
    const report = JSON.parse(readFileSync(json, 'utf8'));
    if (report.errors?.length) problems.push('Playwright reported errors');
    for (const suite of report.suites) walk(suite);
  } catch {
    fail('missing or invalid Playwright report');
  }

  const annotations = [];
  for (const [name, title] of [
    ['long-task', 'hardware GL: long-task time over 50 ms within 200 ms in the first 10 s, the 3D included'],
    ['at-rest tap', 'hardware GL: at rest after the intro, a tap on #menu-button paints the open dialog within 150 ms'],
    ['during-build tap', 'hardware GL: a tap on #menu-button while the scene is being built paints the dialog within 150 ms'],
    ['LCP/CLS', 'LCP within 2000 ms for the hero, CLS within 0.05: a first visit with no input, through the whole intro'],
  ]) {
    const tests = entries.filter(entry => entry.title === title).map(entry => entry.test);
    const attempts = tests.flatMap(t => t.results);
    for (const item of [...tests, ...attempts]) annotations.push(...(item.annotations ?? []));
    if (tests.length !== 1 || attempts.length !== 1) {
      problems.push(`${name}: entries=${tests.length}, attempts=${attempts.length}`);
      continue;
    }
    const [result] = attempts;
    if (tests[0].expectedStatus !== 'passed' || result.status !== 'passed' || (result.retry ?? 0) !== 0 || result.error || result.errors?.length) {
      problems.push(`${name}: expected ${tests[0].expectedStatus}, got ${result.status}, retry ${result.retry ?? 0}`);
    }
  }
  for (const a of new Map(annotations.map(a => [`${a.type}\n${a.description}`, a])).values()) console.log(`  ${a.type}: ${a.description}`);
  if (problems.length) fail(problems.join(', '));
  console.log('hardware gate: PASSED');
  process.exit(0);
}

let bad = 0;
const total = { passed: 0, failed: 0, timedOut: 0, skipped: 0 };
const chosen = slices().map((slice, i) => ({ slice, i })).filter(({ slice }) => !filter || slice.name.includes(filter));
if (!chosen.length) {
  console.log(`no slice matches ${JSON.stringify(filter)}: nothing was run`);
  process.exit(1);
}
for (const { slice, i } of chosen) {
  const json = join(out, `${String(i + 1).padStart(2, '0')}.json`);
  try { rmSync(json, { force: true }); } catch {
    console.log(`${slice.name}: could not remove the previous Playwright report`);
    bad++;
    continue;
  }
  const started = Date.now();
  const run = spawnSync(process.execPath, [cli, 'test', '--reporter=dot,json', ...slice.args], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CI: '1', PLAYWRIGHT_JSON_OUTPUT_NAME: json },
  });
  let result;
  try { result = counts(json); } catch {
    console.log(`${slice.name}: missing or invalid Playwright report`);
    bad++;
    continue;
  }
  const { c, failures } = result;
  for (const k of Object.keys(total)) total[k] += c[k] ?? 0;
  if (run.status !== 0) bad++;
  console.log(`${slice.name}: ${c.passed} passed, ${c.failed + c.timedOut} failed, ${c.skipped} skipped (${Math.round((Date.now() - started) / 1000)} s)`);
  for (const f of failures) console.log(`  failed: ${f}`);
}
console.log(`total: ${total.passed} passed, ${total.failed + total.timedOut} failed, ${total.skipped} skipped`);
// Playwright can empty test-results when it starts a slice.
if (!filter) {
  const budget = spawnSync('npm', ['run', 'budget:mobile'], { cwd: root, stdio: 'inherit' });
  if (budget.error || budget.signal || budget.status !== 0) bad++;
}
process.exit(bad ? 1 : 0);
