// SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com>
// SPDX-License-Identifier: GPL-3.0-or-later

// npm run budget:mobile uses Lighthouse to audit the home page served locally by Wrangler.
// Each mode (SwiftShader or GPU disabled) has three runs. Median limits are 600 ms TBT, 2500 ms LCP
// and 0.05 CLS. Any task over 500 ms, hero 3D request or off-origin request fails the budget.
// Only the first NO_NAVSTART across both modes permits a repeat in a fresh browser.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { acceptedPolicy, policyPath } from '../src/hosting/policy.mjs';
import { withWrangler } from '../tests/fixtures/wrangler-harness.mjs';
import { requireHeroFiles, validateHeroFiles } from './bundle-size.mjs';

export const lighthouseVersion = pkg.devDependencies.lighthouse;
const repo = fileURLToPath(new URL('../', import.meta.url));
const guard = new URL('../tests/fixtures/loopback-only.mjs', import.meta.url).href;
const snapshot = 'src/data/milestones.snapshot.json';
const modes = {
  swiftshader: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  disabled: ['--disable-gpu', '--disable-webgl'],
};
const limits = { tbt: 600, lcp: 2500, cls: 0.05 };

// Only these failures can cross the reporting boundary. Exceptions from tools can
// contain page data, machine details or whole command lines.
class Failure extends Error {}
class NoNavStart extends Failure {}
function requireThat(ok, code) {
  if (!ok) throw new Failure(code);
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const valid = value => Number.isFinite(value) && value >= 0;

function originOf(root) {
  const url = new URL(root);
  requireThat(url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) > 0 &&
    root === url.origin + '/', 'origin');
  return url.origin;
}

function checkChunks(chunks) {
  requireThat(chunks instanceof Set, 'hero-files');
  try { validateHeroFiles([...chunks]); }
  catch { throw new Failure('hero-files'); }
}

function requests(items, root, chunks) {
  const origin = originOf(root);
  checkChunks(chunks);
  const paths = new Set([...chunks].map(file => '/_astro/' + file));
  requireThat(Array.isArray(items) && items.length, 'network-requests');
  let document = false, hero = 0, external = 0;
  for (const item of items) {
    const raw = item?.url;
    requireThat(typeof raw === 'string' && URL.canParse(raw), 'request-url');
    const url = new URL(raw);
    // URL parsing normalises dot segments and backslashes. Reject those spellings
    // and encoded separators before comparing the decoded path.
    requireThat(raw === url.href && !url.username && !url.password && /^https?:$/.test(url.protocol) &&
      !/\/\/|%(?:2f|5c|25)/i.test(url.pathname), 'request-url');
    let path;
    try {
      decodeURIComponent(raw);
      path = decodeURIComponent(url.pathname);
    } catch { throw new Failure('request-url'); }
    requireThat(!/[\x00-\x1f\x7f]/.test(path), 'request-url');
    if (url.origin !== origin) external++;
    if (paths.has(path)) hero++;
    if (raw === root && item.resourceType === 'Document' && Number.isInteger(item.statusCode) &&
        item.statusCode >= 200 && item.statusCode < 300) document = true;
  }
  requireThat(document, 'root-document');
  return { requests: items.length, hero, external };
}

export function readRun(result, root, chunks) {
  const r = result?.lhr;
  requireThat(record(result) && record(r) && typeof lighthouseVersion === 'string' &&
    r.lighthouseVersion === lighthouseVersion, 'lighthouse-result');
  requireThat(r.requestedUrl === root && r.finalDisplayedUrl === root, 'navigation');
  requireThat(r.configSettings?.formFactor === 'mobile' && r.configSettings.throttlingMethod === 'simulate', 'mobile-settings');
  const error = r.runtimeError;
  if (error !== undefined) {
    const identifier = (key, pattern) => {
      let value;
      try { value = error?.[key]; }
      catch { return ''; }
      return typeof value === 'string' && pattern.test(value) ? value : '';
    };
    const code = identifier('code', /^[A-Z][A-Z0-9_]{0,63}$/);
    const artifact = identifier('artifactKey', /^[A-Za-z][A-Za-z0-9]{0,63}$/);
    const message = ['runtime-error', code, artifact].filter(Boolean).join(' ');
    throw code === 'NO_NAVSTART' ? new NoNavStart(message) : new Failure(message);
  }
  requireThat(Array.isArray(r.runWarnings) && !r.runWarnings.length, 'run-warnings');
  const audits = r.audits;
  requireThat(record(audits), 'audits');
  for (const [id, audit] of Object.entries(audits)) {
    requireThat(record(audit) && audit.id === id, 'audit-id');
    requireThat(audit.errorMessage === undefined && audit.scoreDisplayMode !== 'error', 'audit-error');
  }
  const metric = (id, unit) => {
    const audit = audits[id];
    requireThat(audit?.scoreDisplayMode === 'numeric' && audit.numericUnit === unit && valid(audit.numericValue), id);
    return audit.numericValue;
  };
  const tbt = metric('total-blocking-time', 'millisecond');
  const fcpMs = metric('first-contentful-paint', 'millisecond');
  const lcp = metric('largest-contentful-paint', 'millisecond');
  const cls = metric('cumulative-layout-shift', 'unitless');
  requireThat(fcpMs > 0, 'first-contentful-paint');
  requireThat(lcp > 0, 'largest-contentful-paint');

  const tasks = audits['long-tasks'];
  const exempt = tasks?.scoreDisplayMode === 'notApplicable';
  requireThat(exempt || tasks?.scoreDisplayMode === 'informative', 'long-tasks');
  const items = exempt && tasks.details === undefined ? [] : tasks.details?.items;
  requireThat(Array.isArray(items) && (!exempt || !items.length), 'long-tasks');
  let longest = 0;
  for (const item of items) {
    requireThat(valid(item?.duration), 'long-tasks');
    longest = Math.max(longest, item.duration);
  }
  const network = audits['network-requests'];
  requireThat(network?.scoreDisplayMode === 'informative', 'network-requests');
  return { tbt, fcpMs, lcp, cls, longest, ...requests(network.details?.items, root, chunks) };
}

export function judge(runs) {
  requireThat(Array.isArray(runs) && runs.length === 6, 'run-count');
  const medians = {}, failures = [];
  for (const mode of Object.keys(modes)) {
    const group = runs.filter(r => r?.mode === mode);
    for (const index of [1, 2, 3]) {
      const run = group.find(r => r.index === index);
      requireThat(run?.probed === true && valid(run.longest) && valid(run.tbt) && valid(run.lcp) && run.lcp > 0 &&
        valid(run.fcpMs) && run.fcpMs > 0 &&
        valid(run.cls) && [run.requests, run.hero, run.external].every(n => Number.isInteger(n) && n >= 0) &&
        run.requests > 0, 'invalid-run');
      const name = mode + '-' + index;
      if (run.longest > 500) failures.push(name + '-long-task');
      if (run.hero) failures.push(name + '-hero');
      if (run.external) failures.push(name + '-off-origin');
    }
    medians[mode] = {};
    for (const [metric, limit] of Object.entries(limits)) {
      const median = group.map(run => run[metric]).sort((a, b) => a - b)[1];
      medians[mode][metric] = median;
      if (median > limit) failures.push(mode + '-' + metric);
    }
  }
  return { medians, failures };
}

// A pending Lighthouse call need not settle after its browser has gone away.
// Keep the abort listener scoped to the work, never to teardown.
async function active(signal, work) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', abort);
  try {
    return await Promise.race([stopped.promise, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work();
    })]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = (controller, ms, code) => setTimeout(() => controller.abort(new Failure(code)), ms);

async function discover(profile, fetch, signal) {
  // The file and the browser endpoint must agree before we use any page target.
  const read = async url => {
    let response;
    try { response = await fetch(url, { signal, redirect: 'manual' }); }
    catch {
      signal.throwIfAborted();
      return null;
    }
    requireThat(response.ok, 'devtools-http');
    return response.json();
  };
  for (;; await delay(100)) {
    signal.throwIfAborted();
    let text;
    try { text = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const match = /^(\d+)\r?\n(\/devtools\/browser\/[\w-]+)(?:\r?\n)?$/.exec(text);
    if (!match) continue;
    const port = Number(match[1]);
    requireThat(port > 0 && port <= 65535, 'devtools-port');
    const host = '127.0.0.1:' + port;
    const version = await read('http://' + host + '/json/version');
    if (!version) continue;
    const expected = 'ws://' + host + match[2];
    const actual = version.webSocketDebuggerUrl;
    requireThat(typeof actual === 'string' && actual.startsWith(expected), 'browser-endpoint');
    if (actual !== expected) {
      requireThat(/^[\w-]+$/.test(actual.slice(expected.length)), 'browser-endpoint');
      continue;
    }
    signal.throwIfAborted();
    const targets = await read('http://' + host + '/json/list');
    if (!targets) continue;
    requireThat(Array.isArray(targets), 'page-list');
    const pages = targets.filter(t => t.type === 'page');
    if (!pages.length) continue;
    requireThat(pages.length === 1, 'ambiguous-page');
    const [page] = pages;
    if (page.url !== 'about:blank') continue;
    requireThat(typeof page.id === 'string' && /^[\w-]+$/.test(page.id) &&
      page.webSocketDebuggerUrl === 'ws://' + host + '/devtools/page/' + page.id, 'page-endpoint');
    return { port, socket: page.webSocketDebuggerUrl };
  }
}

// Only a boolean leaves the blank page. The audit starts after this client disconnects.
function checkGL(disabled) {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (gl === null) return disabled;
  let matches = false;
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    matches = !disabled && !!info && /swiftshader/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
  } finally {
    gl.getExtension('WEBGL_lose_context').loseContext();
  }
  return gl.isContextLost() && matches;
}

async function probe(socket, mode, controller) {
  const closed = Promise.withResolvers(), reply = Promise.withResolvers();
  let failed = false;
  socket.addEventListener('close', () => {
    closed.resolve();
    reply.reject(new Failure('probe-closed'));
  });
  socket.addEventListener('error', () => {
    failed = true;
    reply.reject(new Failure('probe-socket'));
  });
  socket.addEventListener('open', () => {
    try {
      socket.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate',
        params: { expression: '(' + checkGL + ')(' + (mode === 'disabled') + ')', returnByValue: true },
      }));
    } catch (error) { reply.reject(error); }
  }, { once: true });
  socket.addEventListener('message', event => {
    try {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      const result = message.result;
      requireThat(!message.error && result && !result.exceptionDetails && result.result?.type === 'boolean' &&
        result.result.value === true, 'probe-result');
      reply.resolve();
    } catch (error) { reply.reject(error); }
  });
  let timer;
  try {
    await active(controller.signal, () => reply.promise);
  } finally {
    try {
      socket.close();
      await Promise.race([closed.promise, new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Failure('probe-close-timeout');
          controller.abort(error);
          reject(error);
        }, 2000);
      })]);
      requireThat(!failed, 'probe-socket');
    } finally { clearTimeout(timer); }
  }
}

function signalGroup(child, kill, signal) {
  requireThat(Number.isSafeInteger(child.pid) && child.pid > 0, 'child-pid');
  try { kill(-child.pid, signal); }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
  return true;
}

async function stopChrome(child, kill, closed) {
  // The browser can exit before its helpers. Wait for the group as well as close.
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    signalGroup(child, kill, signal);
    const end = Date.now() + 5000;
    for (;;) {
      if (closed() && !signalGroup(child, kill, 0)) return signal === 'SIGTERM';
      const left = end - Date.now();
      if (left <= 0) break;
      await delay(Math.min(100, left));
    }
  }
  throw new Failure('chrome-cleanup-timeout');
}

function chromeArgs(profile, mode) {
  return [
    '--user-data-dir=' + profile, '--headless=new', '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-domain-reliability', '--disable-breakpad', '--disable-crash-reporter',
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
    // Match Playwright on hosts without unprivileged user namespaces. Only open our local site.
    '--no-sandbox',
    ...process.platform === 'darwin' ? ['--use-mock-keychain'] : ['--password-store=basic', '--disable-dev-shm-usage'],
    ...modes[mode], 'about:blank',
  ];
}

function checkSettings(env) {
  for (const dir of [env.XDG_CONFIG_HOME, join(env.HOME, '.config')]) {
    requireThat(!existsSync(join(dir, 'configstore/lighthouse.json')), 'settings-write');
  }
}

async function measure(ctx, mode, index, root, chunks, audit) {
  const { controller, deps, stage, parent, deadline } = ctx;
  const { signal } = controller;
  const { env } = deps;
  stage('launch');
  const profile = mkdtempSync(join(parent, 'ironafs-chrome-'));
  const end = Math.min(deadline, Date.now() + 180_000);
  const cutoff = timeout(controller, end - Date.now() - 12_000, 'launch-timeout');
  let child, closing = false, closed = false, timer;
  try {
    timer = timeout(controller, 60_000, 'discovery-timeout');
    child = deps.launch(env.CHROME_PATH, chromeArgs(profile, mode), { env, detached: true, stdio: 'ignore' });
    const exited = () => { if (!closing) controller.abort(new Failure('chrome-exit')); };
    child.once('error', () => controller.abort(new Failure('chrome-error')));
    child.once('exit', exited);
    child.once('close', () => { closed = true; exited(); });
    stage('discovery');
    const target = await active(signal, () => discover(profile, deps.fetch, signal));
    clearTimeout(timer);
    stage('probe');
    await probe(deps.connect(target.socket), mode, controller);
    stage('audit');
    timer = timeout(controller, 90_000, 'audit-timeout');
    const result = await active(signal, () => audit(root, {
      port: target.port, hostname: '127.0.0.1', logLevel: 'silent', output: 'json',
    }));
    clearTimeout(timer);
    stage('validation');
    return { mode, index, probed: true, ...readRun(result, root, chunks) };
  } finally {
    closing = true;
    clearTimeout(timer);
    clearTimeout(cutoff);
    let graceful = true;
    try {
      if (child?.pid) graceful = await stopChrome(child, deps.kill, () => closed);
      rmSync(profile, { recursive: true, force: true });
    } catch (error) {
      stage('chrome-cleanup', false);
      throw error;
    }
    requireThat(graceful, 'chrome-forced-kill');
    requireThat(Date.now() <= end, 'launch-timeout');
    checkSettings(env);
  }
}

async function build(command, args, { signal, ...options }) {
  // Reading a bad date can make the site build fall back to its bundled snapshot.
  const data = JSON.parse(readFileSync(join(repo, snapshot), 'utf8'));
  requireThat(/^\d{4}-\d\d-\d\d$/.test(data.fetchedAt) &&
    new Date(data.fetchedAt).toISOString().startsWith(data.fetchedAt), 'snapshot');
  const { parseMilestones } = await import('../src/data/milestones.ts');
  parseMilestones(data.milestones);
  signal.throwIfAborted();
  const child = spawn(command, args, { ...options, detached: true });
  return new Promise((resolve, reject) => {
    let timer;
    // npm starts a shell and more Node processes. Cancel the whole build.
    const stop = () => {
      try {
        if (child.pid) signalGroup(child, process.kill, 'SIGKILL');
        timer = setTimeout(() => reject(new Failure('build-cleanup-timeout')), 5000);
      }
      catch (error) { reject(error); }
    };
    signal.addEventListener('abort', stop);
    child.once('error', reject);
    child.once('close', (status, reason) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) return reject(signal.reason);
      resolve({ status, signal: reason });
    });
  });
}

function isolate(env, directory, chrome) {
  requireThat(statSync(chrome).isFile(), 'chromium-path');
  accessSync(chrome, constants.X_OK);
  for (const name of Object.keys(env)) if (name !== 'PATH' && name !== 'CI') delete env[name];
  for (const name of ['HOME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']) {
    env[name] = join(directory, name);
    mkdirSync(env[name], { mode: 0o700 });
  }
  Object.assign(env, {
    CHROME_PATH: chrome, ASTRO_TELEMETRY_DISABLED: '1', npm_config_offline: 'true',
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
  });
}

const defaults = {
  env: process.env, events: process, log: console.log, reports: join(repo, 'test-results/lighthouse'),
  executable: async () => (await import('@playwright/test')).chromium.executablePath(),
  load: async () => (await import('lighthouse')).default,
  build, files: requireHeroFiles, withWrangler, fetch: globalThis.fetch, launch: spawn,
  connect: url => new WebSocket(url), kill: process.kill, write: writeFileSync,
};

export async function runBudget(overrides = {}) {
  const deadline = Date.now() + 1_200_000;
  const deps = { ...defaults, ...overrides };
  const { env, events, log } = deps;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort(new Failure('signal'));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of signals) events.on(name, stop);
  const total = timeout(controller, deadline - Date.now() - 12_000, 'total-timeout');
  const runs = [];
  let repeated = false;
  let home, reports, step = 'setup', slot = '', summary;
  const stage = (name, check = true) => {
    if (check) signal.throwIfAborted();
    step = name;
  };
  const save = (name, data) => {
    stage('write');
    deps.write(join(reports, name + '.json'), JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
  };
  const failed = error => {
    const code = error instanceof Failure ? error.message : 'failed';
    log('mobile budget FAILED ' + [slot, step, code].filter(Boolean).join(' '));
    return 1;
  };
  try {
    try {
      const parent = tmpdir();
      home = mkdtempSync(join(parent, 'ironafs-budget-'));
      mkdirSync(deps.reports, { recursive: true, mode: 0o700 });
      reports = mkdtempSync(join(deps.reports, 'run-'));
      log('mobile budget reports ' + relative(repo, reports));
      stage('chromium-path');
      isolate(env, home, await active(signal, deps.executable));
      stage('build');
      const timer = timeout(controller, 300_000, 'build-timeout');
      try {
        // The build cancels its process group on abort. Wait for close before removing its home.
        const result = await deps.build('npm', ['run', 'build:cloudflare'], {
          cwd: repo, stdio: 'ignore', signal,
          env: { ...env, MILESTONES_FILE: snapshot, NODE_OPTIONS: '--import=' + guard },
        });
        requireThat(!result.error && !result.signal && result.status === 0, 'cloudflare-build');
      } finally { clearTimeout(timer); }

      stage('hero-files');
      const chunks = deps.files(join(repo, 'dist-cloudflare'));
      checkChunks(chunks);
      stage('lighthouse-import');
      checkSettings(env);
      const audit = await active(signal, deps.load);
      checkSettings(env);
      stage('wrangler');
      await deps.withWrangler(async ({ url }) => {
        stage('policy');
        const root = url + '/';
        originOf(root);
        const policy = await active(signal, async () =>
          acceptedPolicy(await deps.fetch(url + policyPath, { signal, redirect: 'manual' })));
        requireThat(policy === 'opt-in', 'not-opt-in');
        const ctx = { controller, stage, deadline, deps, parent };
        for (const mode of Object.keys(modes)) for (const index of [1, 2, 3]) {
          slot = mode + '-' + index;
          log('mobile budget ' + slot);
          const attempt = () => measure(ctx, mode, index, root, chunks, audit);
          let run;
          try { run = await attempt(); }
          catch (error) {
            if (repeated || signal.aborted || !(error instanceof NoNavStart)) throw error;
            repeated = true;
            log('mobile budget ' + slot + ' repeated after NO_NAVSTART');
            run = await attempt();
          }
          runs.push(run);
          save(slot, run);
        }
        slot = '';
        stage('wrangler-cleanup');
      });
      stage('judge');
      summary = judge(runs);
    } finally {
      if (home) {
        try { rmSync(home, { recursive: true, force: true }); }
        catch { throw new Failure('temporary-cleanup'); }
      }
    }
    save('aggregate', summary);
    requireThat(Date.now() <= deadline, 'total-timeout');
    if (summary.failures.length) {
      log('mobile budget FAILED ' + summary.failures.join(' '));
      return 1;
    }
    log('mobile budget PASSED');
    return 0;
  } catch (error) {
    return failed(signal.aborted ? signal.reason : error);
  } finally {
    clearTimeout(total);
    for (const name of signals) events.off(name, stop);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // A broken pipe must not interrupt cleanup or change the budget result.
  process.stdout.on('error', () => {});
  const code = await runBudget();
  // A timed-out audit may still hold a debugging connection. Force exit after the queued logs.
  process.stdout.write('', () => process.exit(code));
}
