// SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com>
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { judge, lighthouseVersion, readRun, runBudget } from '../../tools/mobile-budget.mjs';

const root = 'http://127.0.0.1:4811/';
const chunks = new Set(['scene.a.js', 'recessed.b.js', 'three.core.c.js', 'stage.d.js']);
const tbt = 'total-blocking-time', lcp = 'largest-contentful-paint', cls = 'cumulative-layout-shift';
const fcp = 'first-contentful-paint';
const tasks = 'long-tasks', network = 'network-requests';
const metric = (id, numericValue, numericUnit) => ({ id, numericValue, numericUnit, scoreDisplayMode: 'numeric' });
const table = (id, items) => ({ id, scoreDisplayMode: 'informative', details: { items } });

function result() {
  return { lhr: {
    lighthouseVersion, requestedUrl: root, finalDisplayedUrl: root,
    configSettings: { formFactor: 'mobile', throttlingMethod: 'simulate' }, runWarnings: [],
    audits: {
      [tbt]: metric(tbt, 600, 'millisecond'), [lcp]: metric(lcp, 2500, 'millisecond'), [cls]: metric(cls, 0.05, 'unitless'),
      [fcp]: metric(fcp, 1250, 'millisecond'),
      [tasks]: table(tasks, [{ duration: 52 }, { duration: 500 }, { duration: 99 }]),
      [network]: table(network, [{ url: root, resourceType: 'Document', statusCode: 200 }, { url: root + 'site.css' }]),
    },
  } };
}

function six() {
  return ['swiftshader', 'disabled'].flatMap(mode => [1, 2, 3].map(index =>
    ({ mode, index, probed: true, ...readRun(result(), root, chunks) })));
}

test('six unique probed runs', () => {
  assert.deepEqual(judge(six().reverse()).failures, []);
  for (const change of [
    runs => runs.pop(), runs => runs.push(runs[0]), runs => { runs[1] = runs[0]; },
    runs => { runs[3].mode = 'other'; }, runs => { runs[4].index = 0; },
    runs => { runs[1].probed = false; }, runs => { delete runs[2].requests; },
    runs => { runs[0].longest = NaN; }, runs => { delete runs[5].tbt; },
  ]) {
    const runs = six();
    change(runs);
    assert.throws(() => judge(runs));
  }
});

test('medians are numeric and separate by mode and metric', () => {
  for (const offset of [0, 3]) for (const [key, limit] of [['tbt', 600], ['lcp', 2500], ['cls', 0.05]]) {
    const runs = six();
    runs[offset][key] = limit + 0.0001;
    assert.deepEqual(judge(runs).failures, []);
    runs[offset + 2][key] = limit + 0.0001;
    assert.equal(judge(runs).failures.length, 1);
  }
  const runs = six();
  [90, 1000, 510].forEach((n, i) => { runs[i].tbt = n; });
  assert.deepEqual(judge(runs).medians, {
    swiftshader: { tbt: 510, lcp: 2500, cls: 0.05 }, disabled: { tbt: 600, lcp: 2500, cls: 0.05 },
  });
});

test('equal passes, one bad task fails', () => {
  assert.deepEqual(judge(six()).failures, []);
  for (const duration of [500.001, 630, 4110]) {
    const r = result(), runs = six();
    r.lhr.audits[tasks].details.items.push({ duration });
    Object.assign(runs[4], readRun(r, root, chunks));
    assert.equal(runs[4].longest, duration);
    assert.equal(judge(runs).failures.length, 1);
  }
});

test('missing, negative, nonfinite and wrong units fail', () => {
  const reject = change => {
    const r = result();
    change(r.lhr, r.lhr.audits);
    assert.throws(() => readRun(r, root, chunks));
  };
  for (const id of [tbt, lcp, cls, tasks, network]) {
    reject((_, a) => { delete a[id]; });
    reject((_, a) => { a[id].id = 'other'; });
    if (id !== tasks) reject((_, a) => { a[id].scoreDisplayMode = 'notApplicable'; });
  }
  for (const id of [tbt, lcp, cls]) {
    reject((_, a) => { a[id].numericUnit = 's'; });
    reject((_, a) => { delete a[id].numericUnit; });
  }
  for (const value of [undefined, null, -1, NaN, Infinity, '1']) {
    for (const id of [tbt, lcp, cls]) reject((_, a) => { a[id].numericValue = value; });
    reject((_, a) => { a[tasks].details.items[0].duration = value; });
  }
  reject((_, a) => { a[lcp].numericValue = 0; });
  for (const change of [
    r => { r.lighthouseVersion = lighthouseVersion.replace(/\d+$/, patch => Number(patch) + 1); },
    r => { r.configSettings.formFactor = 'desktop'; },
    r => { r.configSettings.throttlingMethod = 'provided'; }, r => { r.requestedUrl += '?test'; },
    r => { r.finalDisplayedUrl += 'index.html'; }, r => { delete r.audits; },
  ]) reject(change);
  assert.throws(() => readRun(undefined, root, chunks));
});

test('empty tasks require success', () => {
  const r = result(), audit = r.lhr.audits[tasks];
  const read = () => readRun(r, root, chunks).longest;
  audit.details.items = [];
  assert.equal(read(), 0);
  delete audit.details;
  assert.throws(read);
  audit.scoreDisplayMode = 'notApplicable';
  assert.equal(read(), 0);
  audit.details = { items: [] };
  assert.equal(read(), 0);
  for (const details of [null, {}, { items: null }, { items: [{ duration: 70 }] }]) {
    audit.details = details;
    assert.throws(read);
  }
});

test('audit errors beat exemptions', () => {
  for (const change of [
    r => { r.runtimeError = { code: 'FAILED' }; }, r => r.runWarnings.push('navigation failed'),
    r => { r.audits[tasks].errorMessage = 'failed'; }, r => { r.audits[tasks].scoreDisplayMode = 'error'; },
    r => { r.audits.other = { id: 'other', scoreDisplayMode: 'error' }; },
    r => { r.audits.other = { id: 'other', errorMessage: 'failed' }; },
  ]) {
    const r = result();
    Object.assign(r.lhr.audits[tasks], { scoreDisplayMode: 'notApplicable', details: { items: [] } });
    change(r.lhr);
    assert.throws(() => readRun(r, root, chunks));
  }
});

test('only the exact root and no hero requests', () => {
  const r = result(), audit = r.lhr.audits[network], items = audit.details.items;
  const read = () => readRun(r, root, chunks);
  for (const files of [new Set(), ...[...chunks].slice(0, 3).map(skip => new Set([...chunks].filter(f => f !== skip)))]) {
    assert.throws(() => readRun(r, root, files));
  }
  for (const requests of [undefined, [], [items[1]], [{ ...items[0], resourceType: 'Script' }],
    [{ ...items[0], statusCode: 302 }], [{ ...items[0], url: root + '?x' }]]) {
    audit.details.items = requests;
    assert.throws(read);
  }
  for (const url of ['bad', '//127.0.0.1:4811/', 'http://user@127.0.0.1:4811/', root + '%',
    root + '%ff', root + '%2f', root + '%5C', root + '%252f', root + 'a/../file', root + '//file',
    root + '_astro%2Fscene.a.js', root + '%2e%2e/file', root + 'x?bad=%']) {
    audit.details.items = [...items, { url }];
    assert.throws(read, url);
  }
  for (const url of ['http://127.0.0.1.invalid:4811/', 'http://127.0.0.1:4812/', 'https://127.0.0.1:4811/',
    ...[...chunks].map(file => root + '_astro/' + file + '?x#y'), root + '_astro/%73cene.a.js']) {
    audit.details.items = [...items, { url, statusCode: 0 }, { url, statusCode: 302 }];
    const runs = six();
    Object.assign(runs[0], read());
    assert.equal(runs[0].external + runs[0].hero, 2);
    assert.ok(judge(runs).failures.length);
  }
  audit.details.items = [...items, { url: root + 'other/scene.a.js' }];
  assert.equal(read().hero, 0);
});

// Keep the port files, CDP messages and process events real enough to test the handoff
// without listening on a socket or running any command.
function fixture(t, options = {}) {
  const reports = mkdtempSync(join(tmpdir(), 'ironafs-budget-'));
  t.after(() => rmSync(reports, { recursive: true, force: true }));
  const events = new EventEmitter(), calls = [], profiles = [], messages = [];
  // The simulated permission failure leaves a profile that the runner cannot safely remove.
  t.after(() => { for (const path of profiles) rmSync(path, { recursive: true, force: true }); });
  const env = { PATH: 'bin', CI: '1', HOME: 'original', MILESTONES_FIXTURE: 'fixture', MILESTONES_REQUIRE_LIVE: '1', EXTRA: 'drop' };
  const endpoint = 'ws://127.0.0.1:4812/devtools/';
  const wait = ms => ms && new Promise(resolve => setTimeout(resolve, ms));
  let child, disabled, settings, alive, buildEnv;
  const audit = async (url, flags) => {
    calls.push('audit');
    assert.equal(url, root);
    assert.deepEqual(flags, { port: 4812, hostname: '127.0.0.1', logLevel: 'silent', output: 'json' });
    if (options.pending && profiles.length === options.pending) return new Promise(() => {});
    await wait(options.auditTime);
    const r = result();
    if (options.paint) r.lhr.audits[fcp].numericValue = options.paint[profiles.length - 1];
    if (options.blocking) r.lhr.audits[tbt].numericValue = options.blocking[profiles.length - 1];
    if (options.breach) r.lhr.audits[tbt].numericValue++;
    r.lhr.runtimeError = options.invalid ? {} : options.runtimeErrors?.[profiles.length];
    return r;
  };
  const deps = {
    reports, events, env, log: (...args) => messages.push(...args),
    executable() {
      assert.equal(env.HOME, 'original');
      return process.execPath;
    },
    async build(command, args, opts) {
      calls.push('build');
      assert.equal(command, 'npm');
      assert.deepEqual(args, ['run', 'build:cloudflare']);
      buildEnv = opts.env;
      settings = { ...env };
      opts.signal.addEventListener('abort', () => calls.push('abort'));
      if (options.buildTime) await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, options.buildTime);
        opts.signal.addEventListener('abort', () => { clearTimeout(timer); reject(opts.signal.reason); }, { once: true });
      });
      return options.build ?? { status: 0 };
    },
    files() { calls.push('chunks'); return chunks; },
    load() { calls.push('import'); return audit; },
    async withWrangler(run) {
      calls.push('serve');
      try { await run({ url: root.slice(0, -1) }); }
      finally {
        calls.push('unwind');
        await options.cleanup;
        calls.push('done');
      }
    },
    async fetch(url, init) {
      assert.equal(init.redirect, 'manual');
      if (url === root + 'privacy/analytics-policy') {
        calls.push('policy');
        return Response.json({ mode: options.policy ?? 'opt-in' });
      }
      if (url === 'http://127.0.0.1:4812/json/version') {
        await wait(options.discoveryTime);
        return Response.json({ webSocketDebuggerUrl: endpoint + 'browser/' + (options.conflict ? 'other' : 'id') });
      }
      assert.equal(url, 'http://127.0.0.1:4812/json/list');
      const page = { type: 'page', id: 'p', url: 'about:blank', webSocketDebuggerUrl: endpoint + 'page/p' };
      return Response.json(options.ambiguous ? [page, page] : [page]);
    },
    launch(file, args, opts) {
      assert.equal(file, process.execPath);
      assert.equal(opts.detached, true);
      assert.equal(opts.stdio, 'ignore');
      assert.equal(args.at(-1), 'about:blank');
      assert.ok(args.includes('--no-sandbox') && args.includes('--remote-debugging-port=0'));
      const profile = args.find(a => a.startsWith('--user-data-dir=')).split('=')[1];
      assert.deepEqual(readdirSync(profile), []);
      profiles.push(profile);
      disabled = args.includes('--disable-webgl');
      assert.equal(args.includes('--disable-gpu'), disabled);
      assert.equal(args.includes('--use-angle=swiftshader'), !disabled);
      assert.equal(args.includes('--enable-unsafe-swiftshader'), !disabled);
      calls.push(disabled ? 'disabled' : 'swiftshader');
      writeFileSync(join(profile, 'DevToolsActivePort'), '4812\n/devtools/browser/id');
      child = new EventEmitter();
      child.pid = 420;
      alive = true;
      if (options.early) queueMicrotask(() => child.emit(options.early, 1));
      return child;
    },
    kill(pid, signal) {
      assert.equal(pid, -420);
      if (!alive) throw Object.assign(new Error(), { code: 'ESRCH' });
      if (signal === 0) return;
      calls.push(signal);
      if (options.stubborn && signal === 'SIGTERM') return;
      alive = false;
      child.emit('exit', null, signal);
      child.emit('close', null, signal);
    },
    connect(url) {
      assert.equal(url, endpoint + 'page/p');
      const socket = new EventTarget();
      queueMicrotask(() => socket.dispatchEvent(new Event('open')));
      socket.send = async text => {
        const { id, method, params } = JSON.parse(text);
        assert.equal(method, 'Runtime.evaluate');
        assert.equal(params.returnByValue, true);
        await wait(options.probeTime);
        let lost = false;
        const gl = {
          getExtension: name => name === 'WEBGL_lose_context'
            ? { loseContext() { calls.push('lose'); lost = !options.lossFailed; } }
            : options.masked ? null : { UNMASKED_RENDERER_WEBGL: 42 },
          getParameter: n => n === 42 ? 'test SwiftShader' : '',
          isContextLost: () => lost,
        };
        const document = { createElement: () => ({ getContext(type) {
          calls.push('probe');
          if (type !== 'webgl2' || (disabled && options.exception)) throw new Error();
          return disabled ? null : gl;
        } }) };
        let reply;
        try {
          const value = runInNewContext(params.expression, { document });
          reply = { result: { type: typeof value, value } };
        } catch { reply = { exceptionDetails: {} }; }
        socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: reply }) }));
      };
      socket.close = () => {
        calls.push('disconnect');
        if (!options.noClose) queueMicrotask(() => socket.dispatchEvent(new Event('close')));
      };
      return socket;
    },
  };
  return { deps, calls, messages, profiles, reports, events, settings: () => settings, buildEnv: () => buildEnv };
}

test('every run reports FCP without judging its magnitude', async t => {
  const paint = [0.1, 234.75, 9000, 1234.567, 50_000, 40_000];
  const f = fixture(t, { paint });
  assert.equal(await runBudget(f.deps), 0);
  const dir = join(f.reports, readdirSync(f.reports)[0]);
  const runs = six();
  const expected = judge(runs);
  for (const [i, run] of runs.entries()) {
    const file = join(dir, run.mode + '-' + run.index + '.json');
    assert.equal(JSON.parse(readFileSync(file)).fcpMs, paint[i]);
    run.fcpMs = paint[i];
    assert.deepEqual(judge(runs), expected);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'aggregate.json'))), expected);
  for (const value of [undefined, null, 0, -1, NaN, Infinity, '1000']) {
    const r = result();
    r.lhr.audits[fcp].numericValue = value;
    assert.throws(() => readRun(r, root, chunks));
    runs[0].fcpMs = value;
    assert.throws(() => judge(runs));
  }
  for (const change of [
    a => { delete a[fcp]; }, a => { a[fcp].numericUnit = 'second'; },
    a => { a[fcp].scoreDisplayMode = 'notApplicable'; }, a => { a[fcp].errorMessage = 'failed'; },
  ]) {
    const r = result();
    change(r.lhr.audits);
    assert.throws(() => readRun(r, root, chunks));
  }
});

test('every launch probes before audit', async t => {
  for (const breach of [false, true]) {
    const f = fixture(t, { breach });
    assert.equal(await runBudget(f.deps), Number(breach), f.messages.join('\n'));
    assert.doesNotMatch(f.messages.join('\n'), /repeated after/);
    if (breach) assert.equal(f.messages.at(-1), 'mobile budget FAILED swiftshader-tbt disabled-tbt');
    const expected = ['build', 'chunks', 'import', 'serve', 'policy'];
    for (const { mode } of six()) {
      expected.push(mode, 'probe');
      if (mode === 'swiftshader') expected.push('lose');
      expected.push('disconnect', 'audit', 'SIGTERM');
    }
    assert.deepEqual(f.calls, [...expected, 'unwind', 'done']);
    assert.equal(new Set(f.profiles).size, 6);
    assert.ok(f.profiles.every(p => !existsSync(p)));
    const dirs = readdirSync(f.reports);
    assert.equal(dirs.length, 1);
    const dir = join(f.reports, dirs[0]);
    const files = readdirSync(dir);
    assert.equal(files.length, 7);
    for (const file of files) {
      assert.match(file, /^(aggregate|(disabled|swiftshader)-[123])\.json$/);
      const text = readFileSync(join(dir, file), 'utf8');
      assert.doesNotMatch(text, /http|renderer|audits|trace|test SwiftShader/i);
      assert.ok(JSON.parse(text));
    }
  }
  for (const bad of ['masked', 'lossFailed', 'exception', 'conflict', 'ambiguous', 'invalid']) {
    const f = fixture(t, { [bad]: true });
    assert.equal(await runBudget(f.deps), 1, bad);
    const count = name => f.calls.filter(c => c === name).length;
    assert.equal(count('audit'), bad === 'exception' ? 3 : bad === 'invalid' ? 1 : 0, bad);
    assert.equal(count('SIGTERM'), f.profiles.length);
    assert.equal(count('disconnect'), count('probe'));
    assert.equal(count('lose'), Math.min(count('probe'), 3));
  }
});

async function checkRuntimeError(t, runtimeError, expected) {
  const f = fixture(t, { runtimeErrors: { 1: runtimeError } });
  assert.equal(await runBudget(f.deps), 1);
  assert.equal(f.profiles.length, 1);
  const dir = join(f.reports, readdirSync(f.reports)[0]);
  const path = relative(fileURLToPath(new URL('../../', import.meta.url)), dir);
  assert.deepEqual(f.messages, ['mobile budget reports ' + path, 'mobile budget swiftshader-1', expected]);
  assert.deepEqual(readdirSync(dir), []);
}

test('runtime errors report only the Lighthouse code and artifact', async t => {
  await checkRuntimeError(t, {
    code: 'PROTOCOL_TIMEOUT', artifactKey: 'Trace', message: 'LEAK_MESSAGE', errorStack: 'LEAK_STACK',
  }, 'mobile budget FAILED swiftshader-1 validation runtime-error PROTOCOL_TIMEOUT Trace');
});

test('runtime error identifiers are checked independently', async t => {
  await checkRuntimeError(t, { code: 'NO_FCP', artifactKey: '/leak/trace' },
    'mobile budget FAILED swiftshader-1 validation runtime-error NO_FCP');
  await checkRuntimeError(t, { code: 'LEAK\n', artifactKey: 'PageLoadError' },
    'mobile budget FAILED swiftshader-1 validation runtime-error PageLoadError');
  await checkRuntimeError(t, { code: 'PAGE_HUNG', get artifactKey() { throw new Error('LEAK'); } },
    'mobile budget FAILED swiftshader-1 validation runtime-error PAGE_HUNG');
});

test('malformed runtime errors fail without exposing their values', async t => {
  for (const runtimeError of [
    {}, null, 'LEAK', false, 0, '',
    { code: 'https://leak.invalid/', artifactKey: '/leak/path' },
    { code: 'NO_FCP\nLEAK', artifactKey: 'Leak\n' },
    { code: 'LEAK'.padEnd(65, 'A'), artifactKey: 'Leak'.padEnd(65, 'B') },
    { code: ['LEAK'], artifactKey: { toString: () => 'Leak' } },
    { code: null, artifactKey: 42 },
    { get code() { throw new Error('LEAK'); } },
  ]) await checkRuntimeError(t, runtimeError, 'mobile budget FAILED swiftshader-1 validation runtime-error');
});

test('only the exact NO_NAVSTART code permits a repeat', async t => {
  const failure = 'mobile budget FAILED swiftshader-1 validation runtime-error';
  await checkRuntimeError(t, { code: 'NO_NAVSTART_X' }, failure + ' NO_NAVSTART_X');
  for (const code of ['no_navstart', 'NO_NAVSTART\n', ['NO_NAVSTART']]) {
    await checkRuntimeError(t, { code, message: 'NO_NAVSTART' }, failure);
  }
});

test('NO_NAVSTART repeats the same slot in fresh Chrome and saves six measurements', async t => {
  const f = fixture(t, {
    runtimeErrors: { 3: { code: 'NO_NAVSTART', artifactKey: 'TraceElements', message: 'LEAK' } },
    blocking: [500, 700, 100, 550, 150, 250, 200],
  });
  const repeat = 'mobile budget swiftshader-3 repeated after NO_NAVSTART';
  const launch = f.deps.launch;
  f.deps.launch = (...args) => {
    if (f.profiles.length === 3) assert.equal(f.messages.at(-1), repeat);
    return launch(...args);
  };
  assert.equal(await runBudget(f.deps), 0, f.messages.join('\n'));
  assert.equal(f.profiles.length, 7);
  assert.equal(new Set(f.profiles).size, 7);
  assert.ok(f.profiles.every(p => !existsSync(p)));
  assert.deepEqual(f.calls.filter(c => c === 'swiftshader' || c === 'disabled'),
    ['swiftshader', 'swiftshader', 'swiftshader', 'swiftshader', 'disabled', 'disabled', 'disabled']);
  assert.deepEqual(f.messages.slice(1), [
    'mobile budget swiftshader-1', 'mobile budget swiftshader-2', 'mobile budget swiftshader-3',
    repeat,
    'mobile budget disabled-1', 'mobile budget disabled-2', 'mobile budget disabled-3', 'mobile budget PASSED',
  ]);
  const dir = join(f.reports, readdirSync(f.reports)[0]);
  assert.equal(readdirSync(dir).length, 7);
  const runs = six();
  for (const [i, run] of runs.entries()) {
    run.tbt = [500, 700, 550, 150, 250, 200][i];
    assert.deepEqual(JSON.parse(readFileSync(join(dir, run.mode + '-' + run.index + '.json'))), run);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'aggregate.json'))), {
    medians: { swiftshader: { tbt: 550, lcp: 2500, cls: 0.05 }, disabled: { tbt: 200, lcp: 2500, cls: 0.05 } },
    failures: [],
  });
});

for (const [launch, slot] of [[2, 'swiftshader-1'], [5, 'disabled-1']]) {
  test('a second NO_NAVSTART fails in ' + slot, async t => {
    const f = fixture(t, { runtimeErrors: {
      1: { code: 'NO_NAVSTART' }, [launch]: { code: 'NO_NAVSTART', artifactKey: 'Trace' },
    } });
    assert.equal(await runBudget(f.deps), 1);
    assert.equal(f.profiles.length, launch);
    assert.deepEqual(f.messages.filter(line => line.includes('repeated after')),
      ['mobile budget swiftshader-1 repeated after NO_NAVSTART']);
    assert.equal(f.messages.at(-1), 'mobile budget FAILED ' + slot + ' validation runtime-error NO_NAVSTART Trace');
  });
}

test('Chrome cleanup failure or abort after NO_NAVSTART prevents a repeat', async t => {
  for (const abort of [false, true]) {
    const f = fixture(t, { runtimeErrors: { 1: { code: 'NO_NAVSTART' } } });
    const kill = f.deps.kill;
    f.deps.kill = (pid, signal) => {
      if (!abort) throw Object.assign(new Error('runtime-error NO_NAVSTART'), { code: 'NO_NAVSTART' });
      if (signal === 'SIGTERM') f.events.emit('SIGINT');
      kill(pid, signal);
    };
    assert.equal(await runBudget(f.deps), 1);
    assert.equal(f.profiles.length, 1);
    assert.ok(f.calls.includes('audit'));
    const reason = abort ? 'validation signal' : 'chrome-cleanup failed';
    assert.deepEqual(f.messages.slice(1), ['mobile budget swiftshader-1', 'mobile budget FAILED swiftshader-1 ' + reason]);
  }
});

test('snapshot and private homes', async t => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url)));
  assert.equal(pkg.scripts['budget:mobile'], 'node --import ./tests/fixtures/loopback-only.mjs tools/mobile-budget.mjs');
  const f = fixture(t);
  assert.equal(await runBudget(f.deps), 0);
  const env = f.settings(), build = f.buildEnv();
  assert.equal(env.CHROME_PATH, process.execPath);
  assert.equal(env.EXTRA, undefined);
  assert.equal(env.ASTRO_TELEMETRY_DISABLED, '1');
  assert.equal(env.npm_config_offline, 'true');
  for (const key of ['audit', 'fund', 'update_notifier']) assert.equal(env['npm_config_' + key], 'false');
  assert.equal(build.MILESTONES_FILE, 'src/data/milestones.snapshot.json');
  assert.equal(build.MILESTONES_FIXTURE, undefined);
  assert.equal(build.MILESTONES_REQUIRE_LIVE, undefined);
  assert.equal(build.NODE_OPTIONS, '--import=' + new URL('../fixtures/loopback-only.mjs', import.meta.url).href);
  for (const key of ['HOME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) {
    assert.ok(env[key] && env[key] !== 'original' && env[key] === build[key]);
    assert.ok(!existsSync(env[key]));
  }
});

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  return async ms => { t.mock.timers.tick(ms); await turn(); };
}

test('setup, timeout, teardown and write failures propagate', async t => {
  for (const options of [
    { build: { status: 1 } }, { build: { status: null, signal: 'SIGTERM' } }, { policy: 'opt-out' },
    { early: 'exit' }, { early: 'error' }, { write: true }, { teardown: true },
  ]) {
    const f = fixture(t, options);
    const fail = () => { throw new Error('private detail'); };
    if (options.write) f.deps.write = fail;
    if (options.teardown) f.deps.kill = fail;
    assert.equal(await runBudget(f.deps), 1);
    assert.ok(f.profiles.length <= 1);
    assert.doesNotMatch(f.messages.join(' '), /private detail/);
    if (options.early || options.policy || options.build) assert.ok(!f.calls.includes('audit'));
  }
  for (const [name, options, limit] of [
    ['build', { buildTime: 301_000 }, 300_000], ['discovery', { discoveryTime: 61_000 }, 60_000],
    ['probe close', { noClose: true }, 2000], ['kill', { stubborn: true }, 5000],
    ['audit', { pending: 1 }, 90_000],
    ['launch', { pending: 1, discoveryTime: 50_000, probeTime: 35_000 }, 83_000],
    ['total', { pending: 6, buildTime: 290_000, discoveryTime: 50_000, probeTime: 30_000, auditTime: 80_000 }, 18_000],
  ]) await t.test(name, async t => {
    const tick = clock(t), f = fixture(t, options);
    let finished = false;
    const run = runBudget(f.deps).finally(() => { finished = true; });
    await turn();
    if (name === 'total') {
      await tick(options.buildTime);
      for (let i = 0; i < 5; i++) {
        await tick(options.discoveryTime);
        await tick(options.probeTime);
        await tick(options.auditTime);
      }
    }
    if (options.pending) {
      if (options.discoveryTime) await tick(options.discoveryTime);
      if (options.probeTime) await tick(options.probeTime);
      assert.equal(f.calls.filter(c => c === 'audit').length, options.pending);
    }
    await tick(limit - 1);
    assert.equal(finished, false);
    await tick(1);
    assert.equal(finished, true, f.calls.join(' '));
    assert.equal(await run, 1);
    assert.equal(f.calls.filter(c => c === 'SIGTERM').length, f.profiles.length);
    if (name !== 'build') assert.deepEqual(f.calls.slice(-2), ['unwind', 'done']);
    assert.deepEqual(f.events.eventNames(), []);
    assert.ok(f.profiles.every(p => !existsSync(p)));
    if (name === 'kill') assert.ok(f.calls.includes('SIGKILL'));
    if (name !== 'kill') assert.equal(f.calls.filter(c => c === 'abort').length, 1);
  });
});

test('signals unwind before failure', async t => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) await t.test(signal, async t => {
    const cleanup = Promise.withResolvers();
    const f = fixture(t, { pending: 1, cleanup: cleanup.promise });
    let finished = false;
    const run = runBudget(f.deps).finally(() => { finished = true; });
    await turn();
    assert.equal(f.calls.at(-1), 'audit');
    assert.ok(f.events.emit(signal));
    await turn();
    assert.equal(f.calls.at(-1), 'unwind');
    assert.ok(f.events.emit(signal));
    assert.equal(finished, false);
    cleanup.resolve();
    assert.equal(await run, 1);
    assert.equal(f.profiles.length, 1);
    for (const call of ['abort', 'SIGTERM', 'unwind', 'done']) assert.equal(f.calls.filter(c => c === call).length, 1);
    assert.deepEqual(f.events.eventNames(), []);
  });
});

test('the CLI waits for piped output and keeps the failure code on a broken pipe', () => {
  const cli = fileURLToPath(new URL('../../tools/mobile-budget.mjs', import.meta.url));
  for (const pipe of ['open', 'broken']) {
    // A file as the temp directory fails setup before Chromium. The interval keeps the child alive until forced exit.
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { pathToFileURL } from 'node:url';
      const out = process.stdout;
      out.cork();
      setInterval(() => {
        if (!out.writableLength) return;
        if (process.argv[2] === 'broken') out.destroy(new Error('private detail'));
        else out.uncork();
      }, 10);
      await import(pathToFileURL(process.argv[1]));
    `, cli, pipe], { env: { TMPDIR: process.execPath, TEMP: process.execPath }, timeout: 5000, encoding: 'utf8' });
    assert.equal(child.status, 1);
    assert.equal(child.stderr, '');
    assert.equal(child.stdout, pipe === 'open' ? 'mobile budget FAILED setup failed\n' : '');
  }
});
