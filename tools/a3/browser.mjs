import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { consent } from '../../src/content/privacy.ts';
import { measurementId, productionHost } from '../../src/data/analytics.ts';
import { stagingGateHeader, stagingGateKeyPattern } from '../../src/hosting/headers.mjs';
import { acceptedPolicy, policyPath } from '../../src/hosting/policy.mjs';
import { redirectFixture, second, withSites } from '../../tests/fixtures/a3-redirect.mjs';
import { verifyInventory } from '../deploy/files.mjs';
import { assertPrivate, checkedURL, checkReflection, gateHeaders, operation, staging, withHome, withInputs } from './private.mjs';

const tagOrigin = 'https://www.googletagmanager.com';
const tagUrl = tagOrigin + '/gtag/js?id=' + measurementId;
const collection = ['https://www.google-analytics.com', 'https://region1.google-analytics.com'];
const gateName = stagingGateHeader.toLowerCase();
const httpErrorPage = 'net::ERR_HTTP_RESPONSE_CODE_FAILURE';
const incomplete = () => new Error('Browser observation incomplete');
const requireProof = value => { if (!value) throw incomplete(); };
const fresh = () => randomBytes(16).toString('hex');
const success = status => Number.isInteger(status) && status >= 200 && status < 300;

export function browserOptions(mode, home) {
  const headless = mode !== 'analytics';
  const env = { HOME: home, TMPDIR: home, PATH: process.env.PATH ?? '' };
  if (!headless && process.platform === 'linux') {
    for (const name of ['DISPLAY', 'XAUTHORITY']) if (process.env[name]) env[name] = process.env[name];
  }
  return {
    launch: {
      // Use the same pinned browser executable for the fixture and visible run.
      channel: 'chromium', env, headless, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      ignoreDefaultArgs: ['--disable-popup-blocking'],
      args: ['--no-proxy-server', '--disable-quic', '--disable-background-networking',
        '--disable-crash-reporter', '--disable-breakpad', '--disable-crashpad', '--disable-logging'],
    },
    context: { javaScriptEnabled: mode !== 'misses', serviceWorkers: 'block', acceptDownloads: false },
  };
}

function requestBody(request) {
  const { postData, postDataEntries, hasPostData } = request;
  let body = postData;
  if (postDataEntries) {
    requireProof(postDataEntries.length || !hasPostData);
    const parts = postDataEntries.map(({ bytes }) => {
      requireProof(typeof bytes === 'string' && bytes.length <= 1024 * 1024);
      const buffer = Buffer.from(bytes, 'base64');
      requireProof(buffer.toString('base64') === bytes);
      return buffer;
    });
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
    requireProof(body === undefined || body === decoded);
    body = decoded;
  }
  requireProof(!hasPostData || typeof body === 'string');
  return body ?? '';
}

function pageView(url, body, path) {
  const fields = new URLSearchParams(url.search);
  for (const [name, value] of new URLSearchParams(body)) fields.append(name, value);
  const is = (name, expected) => fields.getAll(name).length === 1 && fields.get(name) === expected;
  return is('en', 'page_view') && is('tid', measurementId) && is('dl', staging + path);
}

function wireProof(headers, gate, record, navigation) {
  const values = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    requireProof(!Object.hasOwn(values, lower));
    if (lower !== gateName) {
      checkReflection(name);
      checkReflection(value);
    }
    values[lower] = value;
  }
  requireProof(record.external ? !Object.hasOwn(values, gateName) : values[gateName] === gate);
  if (navigation) {
    // requestWillBeSent and Playwright's Request precede the Fetch override.
    // Missing HTTP/2 :method is inconclusive even if we requested HEAD.
    requireProof(values[':method'] === record.method && values['sec-fetch-mode'] === 'navigate' &&
      values['sec-fetch-dest'] === 'document');
  }
}

function redirectHeaders(event) {
  requireProof(!event.responseErrorReason);
  for (const { name, value } of event.responseHeaders ?? []) {
    checkReflection(name);
    checkReflection(value);
    if (name.toLowerCase() === 'location') {
      requireProof(!/[\s\\]/.test(value));
      checkedURL(new URL(value, event.request.url).href);
    }
  }
}

// Fetch ids identify hops. The Network id can be reused across a redirect.
// Keep a separate observation per pause, never a header override per chain.
export async function installGate(cdp, { mode, gate, frameId, path, candidate, stop = () => {} }) {
  let invalid = false;
  const requests = [];
  let pending = 0;
  const announced = new Map();
  const intercepted = new Map();
  const progress = new EventEmitter();
  const invalidate = () => {
    if (invalid) return;
    invalid = true;
    progress.emit('change');
    stop();
  };
  const check = () => requireProof(!invalid);
  async function waitFor(ready) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 5000);
    try {
      check();
      while (!ready()) {
        await once(progress, 'change', { signal: deadline.signal });
        check();
      }
    } catch {
      throw incomplete();
    } finally {
      clearTimeout(timer);
    }
  }
  const state = {
    check, invalidate, allowed: false, mocks: 0, pauses: [0, 0],
    get transmitted() { return requests.filter(item => item.wire).length; },
    async body(url) {
      check();
      const record = requests.findLast(item => item.url === url);
      requireProof(record);
      // Playwright's session can finish first, especially for an empty HEAD.
      // Wait for this session's own evidence on the same request.
      await waitFor(() => record.wire && record.complete);
      // Playwright can fall back to loading the URL again for an empty
      // response with Content-Length. Read only this completed request.
      const result = await cdp.send('Network.getResponseBody', { requestId: record.id });
      return Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8');
    },
    async navigateHead() {
      check();
      const { url, method, sent } = state.navigation;
      requireProof(misses && method === 'HEAD' && !sent && checkedURL(url).origin === staging);
      // Page.navigate exposes the loader id and a structured error for an
      // empty 404 that Chromium replaces with its own error page.
      const timer = setTimeout(invalidate, 15_000);
      let navigation;
      try { navigation = await cdp.send('Page.navigate', { url }); }
      finally { clearTimeout(timer); }
      const record = requests.at(-1);
      requireProof(record?.url === url && record.method === 'HEAD' && navigation.loaderId === record.id &&
        navigation.frameId === frameId && !navigation.isDownload);
      await waitFor(() => record.wire && (record.complete || record.errorPage));
      requireProof(record.headBody === '' && (record.errorPage ? navigation.errorText === httpErrorPage : !navigation.errorText));
      state.miss(record.headBody);
    },
    miss(bytes) {
      check();
      const record = requests.at(-1);
      requireProof(record?.wire && record.status === 404 && (record.method === 'GET'
        ? record.complete && bytes.equals(candidate)
        : (record.complete || record.errorPage) && !bytes.length && !record.bytes));
    },
    analytics() {
      check();
      const sent = requests.find(item => item.view && item.wire && item.complete && success(item.status));
      requireProof(sent && requests.slice(0, requests.indexOf(sent)).some(item =>
        item.tag && item.wire && item.complete && success(item.status)));
      requireProof(requests.every(item => !item.external || item.wire));
      return { utc: sent.utc, path, event: 'page_view', stream: true, origin: true, status: sent.status, headerAbsent: true };
    },
    settled() {
      // Chromium can announce a subresource after load, before its Fetch
      // pause. Wait for every announced hop and its handler, including aborts.
      return waitFor(() => {
        if (pending) return false;
        for (const [id, count] of announced) if (intercepted.get(id) !== count) return false;
        return requests.every(item => item.wire);
      });
    },
  };
  const misses = mode === 'misses';
  const observe = (event, handler) => cdp.on(event, data => {
    try { handler(data); } catch { invalidate(); }
  });
  observe('Target.attachedToTarget', invalidate);
  observe('Network.webSocketCreated', invalidate);
  observe('Network.webTransportCreated', invalidate);
  observe('Network.requestWillBeSent', ({ requestId, request }) => {
    if (/^https?:/.test(request.url)) announced.set(requestId, (announced.get(requestId) ?? 0) + 1);
  });
  observe('Network.requestWillBeSentExtraInfo', ({ requestId, headers }) => {
    const item = requests.find(record => record.id === requestId && !record.wire);
    requireProof(item);
    wireProof(headers, gate, item, misses);
    item.wire = true;
    progress.emit('change');
  });
  const latest = id => requests.findLast(item => item.id === id);
  observe('Network.responseReceived', ({ requestId, response }) => {
    const item = latest(requestId);
    if (!item) return;
    requireProof(response.url === undefined || response.url === item.url);
    requireProof(!response.fromDiskCache && !response.fromServiceWorker && !response.fromPrefetchCache);
    item.status = response.status;
  });
  observe('Network.dataReceived', ({ requestId, dataLength }) => {
    const item = latest(requestId);
    if (item) item.bytes += dataLength;
  });
  observe('Network.loadingFinished', ({ requestId }) => {
    const item = latest(requestId);
    if (item) {
      item.complete = true;
      item.utc = new Date().toISOString();
      progress.emit('change');
    }
  });
  observe('Network.loadingFailed', ({ requestId, errorText, canceled, blockedReason }) => {
    const item = latest(requestId);
    if (!item) return;
    // Only the browser's rendering failure is expected, and only after
    // reading the complete empty HEAD response at the matching Fetch pause.
    requireProof(misses && item.method === 'HEAD' && item.headBody === '' && item.status === 404 &&
      !item.bytes && !item.complete && !item.errorPage && !canceled && !blockedReason && errorText === httpErrorPage);
    item.errorPage = true;
    progress.emit('change');
  });

  async function paused(event) {
    const { requestId, networkId, request, resourceType } = event;
    const abort = () => cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    try {
      check();
      if (event.responseStatusCode !== undefined || event.responseErrorReason) {
        redirectHeaders(event);
        const item = latest(networkId);
        if (misses && item?.method === 'HEAD') {
          requireProof(item.fetchId === requestId && event.frameId === frameId && resourceType === 'Document' &&
            request.url === item.url && request.method === 'HEAD' && event.responseStatusCode === 404);
          const response = await cdp.send('Fetch.getResponseBody', { requestId });
          requireProof(response.body === '');
          item.headBody = response.body;
        }
        await cdp.send('Fetch.continueResponse', { requestId });
        return;
      }
      const url = checkedURL(request.url);
      intercepted.set(networkId, (intercepted.get(networkId) ?? 0) + 1);
      checkReflection(request.urlFragment ?? '');
      const body = requestBody(request);
      requireProof(event.frameId === frameId && networkId && ['GET', 'POST', 'HEAD'].includes(request.method));
      requireProof(['Document', 'Stylesheet', 'Image', 'Media', 'Font', 'Script', 'XHR', 'Fetch',
        'Manifest', 'Ping', 'Other'].includes(resourceType));
      const external = url.origin !== staging;
      const tag = request.url === tagUrl && resourceType === 'Script' && request.method === 'GET';
      const collect = collection.includes(url.origin) && ['/g/collect', '/collect'].includes(url.pathname);
      const allowed = [];
      if (mode === 'fixture') allowed.push(second);
      if (state.allowed && tag && ['analytics', 'cookies'].includes(mode)) allowed.push(tagOrigin);
      if (state.allowed && mode === 'analytics' && collect) allowed.push(...collection);
      const headers = gateHeaders({ ...request, body }, gate, allowed);
      const params = { requestId, headers, interceptResponse: true };
      if (misses) {
        requireProof(url.pathname !== policyPath);
        if (resourceType !== 'Document') return await abort();
        requireProof(request.url === state.navigation?.url && request.method === 'GET' && !state.navigation.sent);
        state.navigation.sent = true;
        if (state.navigation.method === 'HEAD') params.method = 'HEAD';
      }
      if (mode === 'cookies' && tag) {
        state.mocks++;
        await cdp.send('Fetch.fulfillRequest', {
          requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }],
          body: Buffer.from(mockTag).toString('base64'),
        });
        return;
      }
      if (mode === 'fixture') state.pauses[Number(external)]++;
      requests.push({ id: networkId, fetchId: requestId, url: request.url, external, tag,
        method: params.method ?? request.method, bytes: 0, view: collect && pageView(url, body, path) });
      await cdp.send('Fetch.continueRequest', params);
    } catch {
      try { await abort(); } catch { /* target closed */ }
      invalidate();
    }
  }

  try {
    requireProof(stagingGateKeyPattern.test(gate));
    cdp.on('Fetch.requestPaused', event => {
      pending++;
      paused(event).catch(invalidate).finally(() => {
        pending--;
        progress.emit('change');
      });
    });
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await cdp.send('Network.enable', { maxPostDataSize: 1024 * 1024 });
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    return state;
  } catch {
    throw incomplete();
  }
}

const legacy = ['_ga', '_ga_RZM2LM714L'];
const production = legacy.map(name => 'ironafs' + name);
const active = legacy.map(name => 'ironafs_nonprod' + name);
const host = new URL(staging).hostname;
const www = 'https://' + productionHost;

export function cookieSettings(commands) {
  const initial = commands.filter(args => args[0] === 'set');
  const configured = commands.filter(args => args[0] === 'config');
  return initial.length === 1 && configured.length === 1 && configured[0][1] === measurementId &&
    [initial[0][1], configured[0][2]].every(settings => settings?.cookie_prefix === 'ironafs_nonprod' &&
      settings.cookie_domain === 'none' && settings.cookie_path === '/' &&
      settings.cookie_expires === 2592000 && settings.cookie_update === false);
}

export function sameJar(actual, expected) {
  const shape = cookies => cookies.map(({ domain, name, value, path }) => JSON.stringify([name, domain, path, value])).sort();
  const wanted = shape(expected);
  return actual.length === expected.length && shape(actual).every((entry, i) => entry === wanted[i]);
}

const mockTag = '(' + function () {
  const commands = window.dataLayer.map(args => Array.from(args));
  const [, initial] = commands.find(command => command[0] === 'set');
  const [, id, configured] = commands.find(command => command[0] === 'config');
  for (const [settings, suffix] of [[initial, '_ga'], [configured, '_ga_' + id.slice(2)]]) {
    const name = settings.cookie_prefix + suffix;
    if (settings.cookie_update === false && document.cookie.split('; ').some(cookie => cookie.startsWith(name + '='))) continue;
    const domain = settings.cookie_domain === 'none' ? '' : '; Domain=ironafs.org';
    document.cookie = name + '=mock; Path=' + settings.cookie_path + '; Max-Age=' + settings.cookie_expires + domain;
  }
  window.cookieMockLoaded = true;
}.toString() + ')();';

async function openOptIn(page, state, url, candidate) {
  const [policy, document] = await Promise.all([
    page.waitForResponse(response => response.url() === staging + policyPath),
    page.goto(url),
  ]);
  requireProof(document?.url() === url && !document.request().redirectedFrom());
  if (candidate) requireProof(document.status() === 404 && (await state.body(url)).equals(candidate));
  else requireProof(document.status() === 200);
  requireProof(policy.request().method() === 'GET' && !policy.request().redirectedFrom());
  requireProof(await policy.finished() === null);
  const actual = new Response(await state.body(policy.url()), { status: policy.status(), headers: await policy.allHeaders() });
  requireProof(await acceptedPolicy(actual) === 'opt-in');
  await page.locator('[data-analytics-banner]').getByText(consent.notice, { exact: true }).waitFor();
  requireProof(await page.evaluate(() => navigator.globalPrivacyControl !== true));
  state.check();
}

async function cookies(page, context, state) {
  const checkpoints = [];
  const protectedCookies = [{ name: production[0], domain: productionHost, path: '/', value: fresh() }];
  for (const domain of ['.' + productionHost, '.' + host, '.ironafs.org']) {
    for (const name of [...production, ...legacy]) protectedCookies.push({ name, domain, path: '/', value: fresh() });
  }
  const local = (names, value) => names.map(name => ({ name, domain: host, path: '/', value: value ?? fresh() }));
  const seed = entries => context.addCookies(entries.map(cookie => cookie.domain.startsWith('.') ? cookie :
    { name: cookie.name, value: cookie.value, url: 'https://' + cookie.domain + '/' }));
  async function checkpoint(stagingCookies) {
    state.check();
    const expected = [...protectedCookies, ...stagingCookies];
    requireProof(sameJar(await context.cookies(), expected));
    for (const url of [staging, www]) {
      const hostname = new URL(url).hostname;
      const visible = expected.filter(({ domain }) => domain === hostname || domain === '.' + hostname || domain === '.ironafs.org');
      requireProof(sameJar(await context.cookies(url + '/'), visible));
    }
    checkpoints.push({ staging: stagingCookies.length, production: 1, domain: protectedCookies.length - 1 });
  }
  async function loaded(count) {
    await page.waitForFunction(() => window.cookieMockLoaded === true);
    requireProof(state.mocks === count);
    const commands = await page.evaluate(() => window.dataLayer.map(args => Array.from(args)));
    requireProof(cookieSettings(commands));
  }

  const initial = local(legacy);
  await seed([...protectedCookies, ...initial]);
  await checkpoint(initial);
  await openOptIn(page, state, staging + '/privacy/');
  await checkpoint([]);
  const dialog = page.getByRole('dialog', { name: consent.heading });
  await page.locator('[data-analytics-banner]').getByRole('button', { name: consent.manage }).click();
  await dialog.locator('summary').click();
  const names = dialog.locator('tbody th code');
  requireProof(await names.count() === 2);
  for (const [i, name] of active.entries()) {
    requireProof(await names.nth(i).isVisible() && await names.nth(i).textContent() === name);
  }
  state.allowed = true;
  await dialog.getByRole('button', { name: consent.allow, exact: true }).click();
  await loaded(1);
  await checkpoint(local(active, 'mock'));

  const saved = local([...active, '_ga_other']);
  const before = [...saved, ...local(legacy)];
  await seed(before);
  await checkpoint(before);
  requireProof((await page.reload())?.status() === 200);
  await loaded(2);
  await checkpoint(saved);
  const copies = local(production);
  await seed(copies);
  await checkpoint([...saved, ...copies]);
  await page.locator('#site-footer').getByRole('button', { name: consent.settings }).click();
  state.allowed = false;
  const [response] = await Promise.all([
    page.waitForNavigation({ waitUntil: 'load' }),
    dialog.getByRole('button', { name: consent.decline, exact: true }).click(),
  ]);
  requireProof(response?.status() === 200 && response.url() === staging + '/privacy/');
  const status = page.locator('main [data-analytics-status]');
  await status.filter({ hasText: consent.status.denied }).waitFor();
  requireProof(await status.textContent() === consent.status.denied);
  await checkpoint([]);
  requireProof(state.mocks === 2);
  return { checkpoints, settings: true, disclosure: true, survived: true };
}

async function misses(page, state, assets) {
  const counts = { GET: 0, HEAD: 0 };
  for (const method of ['GET', 'HEAD']) {
    for (const hashed of [false, true]) {
      for (let i = 0; i < 10; i++) {
        const path = hashed ? '/_astro/a3-' + fresh() + '.js' : '/a3-' + fresh() + '/';
        requireProof(!assets.has(path.slice(1)) && !assets.has(path.slice(1) + 'index.html'));
        state.navigation = { url: staging + path, method };
        if (method === 'HEAD') await state.navigateHead();
        else {
          const response = await page.goto(state.navigation.url);
          requireProof(response?.status() === 404 && response.url() === state.navigation.url &&
            !response.request().redirectedFrom() && await response.finished() === null);
          state.miss(await state.body(state.navigation.url));
        }
        await state.settled();
        counts[method]++;
        requireProof(state.transmitted === counts.GET + counts.HEAD);
      }
    }
  }
  return { ...counts, transmitted: state.transmitted, policy: 0 };
}

async function analytics(page, state, path, candidate, timeout) {
  await openOptIn(page, state, staging + path, candidate);
  state.allowed = true;
  await page.locator('[data-notice-allow]').click();
  const end = Date.now() + timeout;
  do {
    state.check();
    try { return state.analytics(); } catch { /* wait for the completed response */ }
    await delay(50);
  } while (Date.now() < end);
  throw incomplete();
}

// One blank page is the only permitted execution target. Refuse channels
// outside Fetch before page scripts run, and stop on any other attached target.
async function protect(browser, context, page, options) {
  const session = await context.newCDPSession(page);
  const { frameTree } = await session.send('Page.getFrameTree');
  const state = await installGate(session, {
    ...options, frameId: frameTree.frame.id, stop: () => context.close().catch(() => {}),
  });
  const root = await browser.newBrowserCDPSession();
  const { targetInfo } = await session.send('Target.getTargetInfo');
  root.on('Target.attachedToTarget', event => {
    if (event.targetInfo.targetId !== targetInfo.targetId) state.invalidate();
  });
  await root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  context.on('page', state.invalidate);
  context.on('serviceworker', state.invalidate);
  page.on('worker', state.invalidate);
  page.on('crash', state.invalidate);
  page.on('download', state.invalidate);
  await context.routeWebSocket(/.*/, socket => {
    state.invalidate();
    socket.close().catch(() => {});
  });
  await context.exposeBinding('refuseChannel', state.invalidate);
  await context.addInitScript(() => {
    const refuse = function () {
      void window.refuseChannel();
      throw new Error('Channel disabled');
    };
    for (const name of ['Worker', 'SharedWorker', 'WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'open']) {
      Object.defineProperty(window, name, { value: refuse, configurable: false, writable: false });
    }
  });
  state.check();
  return state;
}

async function visit(mode, gate, { local, signal, candidate, assets = new Set(), path } = {}) {
  requireProof(stagingGateKeyPattern.test(gate) && !signal?.aborted);
  const { chromium } = await import('@playwright/test');
  return withHome(async home => {
    const { launch, context: settings } = browserOptions(mode, home);
    if (local) {
      launch.headless = true;
      launch.args.push(...local);
    }
    const browser = await chromium.launch(launch);
    const close = () => browser.close().catch(() => {});
    signal?.addEventListener('abort', close);
    try {
      requireProof(!signal?.aborted);
      const context = await browser.newContext(settings);
      try {
        context.setDefaultTimeout(15_000);
        const page = await context.newPage();
        const state = await protect(browser, context, page, { mode, gate, candidate, path });
        let result;
        if (mode === 'fixture') {
          const response = await page.goto(staging + '/');
          requireProof(response?.status() === 200 && await response.finished() === null);
          result = { pauses: state.pauses, complete: response.url() === second + '/' &&
            (await state.body(response.url())).toString().endsWith('done') };
        } else if (mode === 'misses') result = await misses(page, state, assets);
        else if (mode === 'cookies') result = await cookies(page, context, state);
        else if (mode === 'analytics') result = await analytics(page, state, path, candidate, local ? 3000 : 30_000);
        else throw incomplete();
        await state.settled();
        return result;
      } finally {
        await context.close();
      }
    } finally {
      signal?.removeEventListener('abort', close);
      await browser.close();
    }
  });
}

// Local sites and synthetic input are inseparable. No live command accepts
// a resolver override, a certificate exception or a supplied key.
export async function synthetic(mode, sites, { candidate } = {}) {
  try {
    return await withSites(sites, local => visit(mode, randomBytes(32).toString('hex'), {
      local, candidate, path: '/a3-view-' + fresh() + '/',
    }));
  } catch {
    throw incomplete();
  }
}

export function checkedAssets(repo = fileURLToPath(new URL('../..', import.meta.url))) {
  const scratch = join(repo, 'scratch');
  const root = join(scratch, 'a3');
  const assets = join(root, 'candidate/assets');
  const inventory = join(root, 'inventory/inventory.json');
  for (const dir of [scratch, root, join(root, 'candidate'), join(root, 'inventory')]) {
    requireProof(lstatSync(dir).isDirectory());
  }
  requireProof(lstatSync(inventory).isFile());
  verifyInventory(assets, inventory);
  const paths = new Set(JSON.parse(readFileSync(inventory, 'utf8')).map(entry => entry.path));
  const candidate = readFileSync(join(assets, '404.html'));
  requireProof(paths.has('404.html') && candidate.length);
  return { candidate, assets: paths };
}

async function live(mode, signal) {
  const checked = mode === 'cookies' ? {} : checkedAssets();
  if (mode === 'analytics') {
    checked.path = '/a3-view-' + fresh() + '/';
    requireProof(!checked.assets.has(checked.path.slice(1) + 'index.html'));
    process.stderr.write('Check the empty Realtime row for ' + checked.path + '\n');
    await withInputs(['confirm'], () => true, { signal });
  }
  return withInputs(['gate'], ({ gate }) => visit(mode, gate, { ...checked, signal }), { signal });
}

export async function gated(args, fixture, run) {
  try {
    return await operation(async signal => {
      const [mode] = args;
      requireProof(args.length === 1 && ['fixture', 'cookies', 'misses', 'analytics'].includes(mode));
      const result = await fixture(signal);
      requireProof(!signal.aborted && result.first === 1 && result.second === 1 && result.intercepted === 2 &&
        result.complete === true && result.clean === true);
      if (mode === 'fixture') return result;
      return run(mode, signal);
    });
  } catch {
    throw incomplete();
  }
}

export function browserCommand(args) {
  return gated(args, signal => redirectFixture((gate, local) => visit('fixture', gate, { local, signal })), live);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assertPrivate();
    console.log(JSON.stringify(await browserCommand(process.argv.slice(2))));
  } catch {
    console.error('Browser observation incomplete');
    process.exitCode = 1;
  }
}
