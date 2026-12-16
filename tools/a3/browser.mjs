import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { consent } from '../../src/content/privacy.ts';
import { cookiePlan, measurementId, productionHost } from '../../src/data/analytics.ts';
import { stagingGateHeader, stagingGateKeyPattern } from '../../src/hosting/headers.mjs';
import { acceptedPolicy, policyPath } from '../../src/hosting/policy.mjs';
import { redirectFixture, second, withSites } from '../../tests/fixtures/a3-redirect.mjs';
import { collectors, mockTag, tagUrl } from '../../tests/fixtures/analytics.mjs';
import { verifyInventory } from '../deploy/files.mjs';
import { assertPrivate, checkedURL, checkReflection, gateHeaders, operation, staging, withInputs } from './private.mjs';

const tagOrigin = new URL(tagUrl).origin;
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

// Match Fetch and Network independently. Either event can arrive first and
// Chromium reuses Network ids across redirects, including across origins.
export async function installGate(cdp, { mode, gate, frameId, path, candidate, stop = () => {} }, visit) {
  const requests = [];
  const chains = new Map();
  const progress = new EventEmitter();
  const misses = mode === 'misses';
  let pending = 0;
  let refusing = 0;
  let invalid = false;
  let provedView = false;
  const invalidate = () => {
    if (invalid) return;
    invalid = true;
    stop();
    progress.emit('change');
  };
  const retiring = () => visit?.signal.aborted;
  const verify = () => requireProof(!invalid);
  const check = () => requireProof(!invalid && !retiring());
  const work = visit?.work ?? (async run => { check(); return run(); });
  const action = visit?.action ?? work;
  const lost = () => {
    visit?.emergency(true);
    invalidate();
  };

  function pair(id, field, event) {
    requireProof(typeof id === 'string' && id);
    if (!chains.has(id)) chains.set(id, []);
    const chain = chains.get(id);
    let hop = chain.find(item => !item[field]);
    if (!hop) {
      const prior = chain.at(-1);
      hop = { id, prior };
      chain.push(hop);
      requireProof(!prior || prior.redirect);
    }
    hop[field] = event;
    if (hop.announcement && hop.pause) {
      requireProof(hop.announcement.request.url === hop.pause.request.url);
      if (hop.pause.redirectedRequestId) requireProof(hop.pause.redirectedRequestId === hop.prior?.fetchId);
    }
    return hop;
  }

  function validate({ request, frameId: frame, resourceType, networkId }) {
    const url = checkedURL(request.url);
    checkReflection(request.urlFragment ?? '');
    const body = requestBody(request);
    requireProof(frame === frameId && networkId && ['GET', 'POST', 'HEAD'].includes(request.method));
    requireProof(['Document', 'Stylesheet', 'Image', 'Media', 'Font', 'Script', 'XHR', 'Fetch',
      'Manifest', 'Ping', 'Other'].includes(resourceType));
    const external = url.origin !== staging;
    const tag = request.url === tagUrl && resourceType === 'Script' && request.method === 'GET';
    const collect = collectors.includes(url.origin) && ['/g/collect', '/collect'].includes(url.pathname);
    const allowed = [];
    if (mode === 'fixture') allowed.push(second);
    if (state.allowed && tag && ['analytics', 'cookies'].includes(mode)) allowed.push(tagOrigin);
    if (state.allowed && mode === 'analytics' && collect) allowed.push(...collectors);
    const headers = gateHeaders({ ...request, body }, gate, allowed);
    if (misses) requireProof(!external && url.pathname !== policyPath);
    return { url, headers, external, tag, collect, body };
  }

  // Only a passive GET on the script-disabled page can be retired by
  // cancellation. A cancelled beacon can still be sent on detach.
  function cancelled(hop) {
    const event = hop.announcement;
    const failure = hop.failure;
    if (!misses || !retiring() || !hop.retiring || !event || event.redirectResponse ||
        chains.get(hop.id).length !== 1 || hop.sent || hop.wire || hop.mock ||
        !failure?.canceled || failure.errorText !== 'net::ERR_ABORTED' || failure.blockedReason ||
        !['Image', 'Stylesheet', 'Font', 'Media', 'Manifest', 'Other'].includes(event.type)) return false;
    const { request, type } = event;
    requireProof(failure.canceled === true && request.method === 'GET' && request.headers &&
      typeof request.headers === 'object' && !Array.isArray(request.headers));
    validate({ ...event, resourceType: type, networkId: hop.id });
    if (hop.pause) {
      requireProof(hop.cancelRace && hop.pause.resourceType === type && hop.pause.request.method === 'GET');
      validate(hop.pause);
    }
    return true;
  }

  function reconciled() {
    if (pending) return false;
    for (const chain of chains.values()) {
      for (const hop of chain) {
        if (!hop.announcement) return false;
        if (hop.sent) {
          if (!hop.continued || !hop.wire || !(hop.redirect ? hop.followed : hop.complete || hop.errorPage)) return false;
        } else if (!hop.refused && !hop.mock) {
          if (!cancelled(hop)) return false;
          hop.cancelled = true;
        }
      }
    }
    return true;
  }

  async function waitFor(ready, cleanup) {
    // Cleanup uses the visit's single deadline, even after invalidation.
    const timeout = new AbortController();
    const timer = !cleanup && setTimeout(() => timeout.abort(), 5000);
    const signal = cleanup ?? (visit ? AbortSignal.any([visit.signal, timeout.signal]) : timeout.signal);
    try {
      for (;;) {
        if (!cleanup) check();
        if (ready()) return;
        await once(progress, 'change', { signal });
      }
    } catch {
      throw incomplete();
    } finally {
      clearTimeout(timer);
    }
  }
  const state = {
    check, verify, invalidate, work, action, allowed: false, mocks: 0, pauses: [0, 0],
    get transmitted() { return requests.filter(item => item.wire).length; },
    get outstanding() {
      return refusing > 0 || [...chains.values()].some(chain => chain.some(hop =>
        !hop.continued && !hop.refused && !hop.mock && !hop.cancelled));
    },
    async body(url) {
      check();
      const record = requests.findLast(item => item.url === url);
      requireProof(record);
      await waitFor(() => record.wire && record.complete);
      // Do not let Playwright fall back to reloading an empty response.
      const result = await work(() => cdp.send('Network.getResponseBody', { requestId: record.id }));
      return Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8');
    },
    async navigateHead() {
      check();
      const { url, method, sent } = state.navigation;
      requireProof(misses && method === 'HEAD' && !sent && checkedURL(url).origin === staging);
      // Race the caller, but retain the actual send as the active action.
      const navigation = await bounded(action(() => cdp.send('Page.navigate', { url })), 15_000, invalidate);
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
      provedView = true;
      return { utc: sent.utc, path, event: 'page_view', stream: true, origin: true, status: sent.status, headerAbsent: true };
    },
    settled: () => waitFor(reconciled),
    drain: signal => waitFor(reconciled, signal),
    reconciled,
  };
  const observe = (event, handler) => cdp.on(event, data => {
    try { handler(data); } catch { invalidate(); }
    progress.emit('change');
  });
  observe('Target.attachedToTarget', invalidate);
  observe('Network.webSocketCreated', invalidate);
  observe('Network.webTransportCreated', invalidate);
  observe('Network.requestWillBeSent', event => {
    const { requestId, request, redirectResponse } = event;
    if (!/^https?:/.test(request.url)) return;
    const hop = pair(requestId, 'announcement', event);
    hop.retiring = retiring();
    if (hop.prior) {
      const prior = hop.prior;
      requireProof(prior.redirect && !prior.followed && redirectResponse?.url === prior.url &&
        redirectResponse.status === prior.redirect.status && request.url === prior.redirect.url);
      prior.followed = true;
    } else requireProof(!redirectResponse);
  });
  observe('Network.requestWillBeSentExtraInfo', ({ requestId, headers }) => {
    const item = requests.find(record => record.id === requestId && !record.wire);
    if (!item) return lost();
    wireProof(headers, gate, item, misses);
    item.wire = true;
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
      // Chromium may finish rendering its own error page on the same id.
      if (item.errorPage) return;
      requireProof(!item.complete && !item.redirect);
      item.complete = true;
      item.utc = new Date().toISOString();
    }
  });
  observe('Network.loadingFailed', event => {
    const { requestId, errorText, canceled, blockedReason } = event;
    const item = chains.get(requestId)?.at(-1);
    if (!item) return;
    requireProof(!item.failure);
    item.failure = event;
    if (!item.sent) return;
    // Only the rendering failure after a proved empty HEAD 404 is expected.
    requireProof(misses && item.method === 'HEAD' && item.headBody === '' && item.status === 404 &&
      !item.bytes && !item.complete && !item.errorPage && !canceled && !blockedReason && errorText === httpErrorPage);
    item.errorPage = true;
  });

  async function response(event) {
    const { requestId, networkId, request, resourceType, responseStatusCode: status } = event;
    redirectHeaders(event);
    const item = latest(networkId);
    requireProof(item && item.fetchId === requestId && request.url === item.url && !item.response);
    item.response = true;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const locations = event.responseHeaders.filter(field => field.name.toLowerCase() === 'location');
      requireProof(locations.length === 1);
      const url = new URL(locations[0].value, item.url);
      url.hash = '';
      item.redirect = { status, url: url.href };
    }
    if (misses && item.method === 'HEAD') {
      requireProof(event.frameId === frameId && resourceType === 'Document' && request.method === 'HEAD' && status === 404);
      const result = await cdp.send('Fetch.getResponseBody', { requestId });
      requireProof(result.body === '');
      item.headBody = result.body;
    }
    await cdp.send('Fetch.continueResponse', { requestId });
  }

  async function paused(event) {
    const { requestId, networkId, request, resourceType } = event;
    let hop;
    let passive = false;
    try {
      if (event.responseStatusCode !== undefined || event.responseErrorReason) return await response(event);
      hop = pair(networkId, 'pause', event);
      const { url, headers, external, tag, collect, body } = validate(event);
      const params = { requestId, headers, interceptResponse: true };
      if (misses && resourceType !== 'Document') {
        requireProof(request.method === 'GET');
        passive = true;
      } else if (retiring()) {
        requireProof(mode === 'analytics' && provedView && state.allowed && collect &&
          request.method === 'POST' && ['Ping', 'Fetch'].includes(resourceType));
      } else {
        check();
        if (misses) {
          requireProof(request.url === state.navigation?.url && request.method === 'GET' && !state.navigation.sent);
          state.navigation.sent = true;
          if (state.navigation.method === 'HEAD') params.method = 'HEAD';
        }
        if (mode === 'cookies' && tag) {
          await cdp.send('Fetch.fulfillRequest', {
            requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }],
            body: Buffer.from(mockTag + '\nwindow.cookieMockLoaded = true;').toString('base64'),
          });
          hop.mock = true;
          state.mocks++;
          return;
        }
        if (mode === 'fixture') state.pauses[Number(external)]++;
        Object.assign(hop, { sent: true, fetchId: requestId, url: request.url, external, tag,
          method: params.method ?? request.method, bytes: 0, view: collect && pageView(url, body, path) });
        requests.push(hop);
        await cdp.send('Fetch.continueRequest', params);
        hop.continued = true;
        return;
      }
    } catch {
      invalidate();
    }
    refusing++;
    try {
      await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      if (hop) hop.refused = true;
    } catch (error) {
      if (passive && retiring() && /Invalid InterceptionId/.test(error?.message)) hop.cancelRace = true;
      else lost();
    } finally {
      refusing--;
    }
    if (request.url === 'about:blank') visit?.emergency(false);
  }

  try {
    requireProof(stagingGateKeyPattern.test(gate));
    cdp.on('Fetch.requestPaused', event => {
      pending++;
      paused(event).catch(lost).finally(() => {
        pending--;
        progress.emit('change');
      });
    });
    await work(() => cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }));
    await work(() => cdp.send('Network.enable', { maxPostDataSize: 1024 * 1024 }));
    await work(() => cdp.send('Network.setCacheDisabled', { cacheDisabled: true }));
    await work(() => cdp.send('Network.setBypassServiceWorker', { bypass: true }));
    if (visit) visit.state = state;
    await work(() => cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }));
    return state;
  } catch {
    throw incomplete();
  }
}

const host = new URL(staging).hostname;
const { names: active, legacyNames: legacy, settings: expectedSettings } = cookiePlan(host);
const { names: production } = cookiePlan(productionHost);
const www = 'https://' + productionHost;

export function cookieSettings(commands) {
  const initial = commands.filter(args => args[0] === 'set');
  const configured = commands.filter(args => args[0] === 'config');
  return initial.length === 1 && configured.length === 1 && configured[0][1] === measurementId &&
    [initial[0][1], configured[0][2]].every(settings =>
      Object.entries(expectedSettings).every(([name, value]) => settings?.[name] === value));
}

export function sameJar(actual, expected) {
  const shape = cookies => cookies.map(({ domain, name, value, path }) => JSON.stringify([name, domain, path, value])).sort();
  const wanted = shape(expected);
  return actual.length === expected.length && shape(actual).every((entry, i) => entry === wanted[i]);
}

async function openOptIn(page, state, url, candidate) {
  const [policy, document] = await Promise.all([
    state.work(() => page.waitForResponse(response => response.url() === staging + policyPath)),
    state.action(() => page.goto(url)),
  ]);
  requireProof(document?.url() === url && !document.request().redirectedFrom());
  if (candidate) requireProof(document.status() === 404 && (await state.body(url)).equals(candidate));
  else requireProof(document.status() === 200);
  requireProof(policy.request().method() === 'GET' && !policy.request().redirectedFrom());
  requireProof(await state.work(() => policy.finished()) === null);
  const actual = new Response(await state.body(policy.url()), { status: policy.status(), headers: await state.work(() => policy.allHeaders()) });
  requireProof(await state.work(() => acceptedPolicy(actual)) === 'opt-in');
  await state.work(() => page.locator('[data-analytics-banner]').getByText(consent.notice, { exact: true }).waitFor());
  requireProof(await state.work(() => page.evaluate(() => navigator.globalPrivacyControl !== true)));
  state.check();
}

async function cookies(page, context, state) {
  const checkpoints = [];
  const protectedCookies = [{ name: production[0], domain: productionHost, path: '/', value: fresh() }];
  for (const domain of ['.' + productionHost, '.' + host, '.ironafs.org']) {
    for (const name of [...production, ...legacy]) protectedCookies.push({ name, domain, path: '/', value: fresh() });
  }
  const local = (names, value) => names.map(name => ({ name, domain: host, path: '/', value: value ?? fresh() }));
  const seed = entries => state.work(() => context.addCookies(entries.map(cookie => cookie.domain.startsWith('.') ? cookie :
    { name: cookie.name, value: cookie.value, url: 'https://' + cookie.domain + '/' })));
  async function checkpoint(stagingCookies) {
    state.check();
    const expected = [...protectedCookies, ...stagingCookies];
    requireProof(sameJar(await state.work(() => context.cookies()), expected));
    for (const url of [staging, www]) {
      const hostname = new URL(url).hostname;
      const visible = expected.filter(({ domain }) => domain === hostname || domain === '.' + hostname || domain === '.ironafs.org');
      requireProof(sameJar(await state.work(() => context.cookies(url + '/')), visible));
    }
    checkpoints.push({ staging: stagingCookies.length, production: 1, domain: protectedCookies.length - 1 });
  }
  async function loaded(count) {
    await state.work(() => page.waitForFunction(() => window.cookieMockLoaded === true));
    requireProof(state.mocks === count);
    const commands = await state.work(() => page.evaluate(() => window.dataLayer.map(args => Array.from(args))));
    requireProof(cookieSettings(commands));
  }

  const initial = local(legacy);
  await seed([...protectedCookies, ...initial]);
  await checkpoint(initial);
  await openOptIn(page, state, staging + '/privacy/');
  await checkpoint([]);
  const dialog = page.getByRole('dialog', { name: consent.heading });
  await state.action(() => page.locator('[data-analytics-banner]').getByRole('button', { name: consent.manage }).click());
  await state.action(() => dialog.locator('summary').click());
  const names = dialog.locator('tbody th code');
  requireProof(await state.work(() => names.count()) === active.length);
  for (const [i, name] of active.entries()) {
    requireProof(await state.work(() => names.nth(i).isVisible()) && await state.work(() => names.nth(i).textContent()) === name);
  }
  state.check();
  state.allowed = true;
  await state.action(() => dialog.getByRole('button', { name: consent.allow, exact: true }).click());
  await loaded(1);
  await checkpoint(local(active, 'mock'));

  const saved = local([...active, '_ga_other']);
  const before = [...saved, ...local(legacy)];
  await seed(before);
  await checkpoint(before);
  requireProof((await state.action(() => page.reload()))?.status() === 200);
  await loaded(2);
  await checkpoint(saved);
  const copies = local(production);
  await seed(copies);
  await checkpoint([...saved, ...copies]);
  await state.action(() => page.locator('#site-footer').getByRole('button', { name: consent.settings }).click());
  state.check();
  state.allowed = false;
  const [response] = await Promise.all([
    state.work(() => page.waitForNavigation({ waitUntil: 'load' })),
    state.action(() => dialog.getByRole('button', { name: consent.decline, exact: true }).click()),
  ]);
  requireProof(response?.status() === 200 && response.url() === staging + '/privacy/');
  const status = page.locator('main [data-analytics-status]');
  await state.work(() => status.filter({ hasText: consent.status.denied }).waitFor());
  requireProof(await state.work(() => status.textContent()) === consent.status.denied);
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
        state.check();
        state.navigation = { url: staging + path, method };
        if (method === 'HEAD') await state.navigateHead();
        else {
          const response = await state.action(() => page.goto(state.navigation.url));
          requireProof(response?.status() === 404 && response.url() === state.navigation.url &&
            !response.request().redirectedFrom() && await state.work(() => response.finished()) === null);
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
  state.check();
  state.allowed = true;
  await state.action(() => page.locator('[data-notice-allow]').click());
  const end = Date.now() + timeout;
  do {
    state.check();
    try { return state.analytics(); } catch { /* wait for the completed response */ }
    await state.work(() => delay(50));
  } while (Date.now() < end);
  throw incomplete();
}

async function bounded(task, ms, expired) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired?.();
        reject(incomplete());
      }, ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// The caller can stop waiting without cancelling the underlying CDP call.
// Always observe that promise and prevent the next step after revocation.
async function interruptible(signal, run) {
  requireProof(!signal.aborted);
  const interrupted = Promise.withResolvers();
  const abort = () => interrupted.reject(incomplete());
  signal.addEventListener('abort', abort);
  try {
    const value = await Promise.race([run(), interrupted.promise]);
    requireProof(!signal.aborted);
    return value;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// Private to the pinned in-process Playwright. Requalify before upgrading.
// Never print the child, its launch arguments or a Playwright exception.
function captureProcess(browser, lost) {
  const options = browser._connection?.toImpl?.(browser)?.options;
  const bp = options?.browserProcess;
  const child = bp?.process;
  const kill = typeof bp?.kill === 'function' && bp.kill.bind(bp);
  const closed = Promise.withResolvers();
  let exit;
  child?.once('exit', (code, signal) => {
    exit = { code, signal };
    lost();
  });
  child?.once('close', (code, signal) => {
    closed.resolve(exit && exit.code === code && exit.signal === signal ? exit : null);
    lost();
  });
  const valid = kill && Number.isInteger(child?.pid) && child.pid > 0 &&
    child.exitCode === null && child.signalCode === null &&
    child.stdio?.[3]?.writable && child.stdio?.[4]?.readable &&
    !child.stdio[3].destroyed && !child.stdio[4].destroyed &&
    child.spawnargs?.includes('--remote-debugging-pipe') &&
    !child.spawnargs.some(arg => /^--remote-debugging-port(?:=|$)/.test(arg)) &&
    options.wsEndpoint === undefined;
  return { kill, valid, closed: closed.promise };
}

async function retire({ session, frameId, emergency }, signal) {
  const send = (name, params) => interruptible(signal, async () => {
    try { return await session.send(name, params); }
    catch {
      // A silent detach can surface as the first failed command.
      emergency(true);
      throw incomplete();
    }
  });
  const loads = new Set();
  const progress = new EventEmitter();
  const loaded = event => {
    if (event.frameId === frameId && event.name === 'load') {
      loads.add(event.loaderId);
      progress.emit('load');
    }
  };
  session.on('Page.lifecycleEvent', loaded);
  try {
    await send('Emulation.setScriptExecutionDisabled', { value: true });
    await send('Page.enable');
    await send('Page.setLifecycleEventsEnabled', { enabled: true });
    const before = (await send('Page.getFrameTree')).frameTree.frame;
    requireProof(before.id === frameId && before.loaderId);
    const navigation = await send('Page.navigate', { url: 'about:blank' });
    const { loaderId } = navigation;
    requireProof(navigation.frameId === frameId && !navigation.errorText && !navigation.isDownload &&
      typeof loaderId === 'string' && loaderId && loaderId !== before.loaderId);
    while (!loads.has(loaderId)) await once(progress, 'load', { signal });
    const { frameTree } = await send('Page.getFrameTree');
    requireProof(frameTree.frame.id === frameId && frameTree.frame.loaderId === loaderId &&
      frameTree.frame.url === 'about:blank' && !frameTree.childFrames?.length);
    return loaderId;
  } finally {
    session.off('Page.lifecycleEvent', loaded);
  }
}

async function probe(visit, run, loaderId) {
  const { session, root, frameId, targetId } = visit;
  visit.probing = true;
  try {
    const { frameTree } = await run(() => session.send('Page.getFrameTree'));
    requireProof(frameTree.frame.id === frameId && (!loaderId || (frameTree.frame.loaderId === loaderId &&
      frameTree.frame.url === 'about:blank' && !frameTree.childFrames?.length)));
    const { targetInfo } = await run(() => root.send('Target.getTargetInfo', { targetId }));
    requireProof(targetInfo.targetId === targetId && targetInfo.type === 'page');
  } catch {
    visit.emergency(true);
    throw incomplete();
  } finally {
    visit.probing = false;
  }
}

// Bind the only permitted execution target before the first navigation.
async function protect(browser, context, page, options, visit) {
  const { work, loss } = visit;
  const session = visit.session = await work(() => context.newCDPSession(page));
  session.on('close', loss);
  session.on('Inspector.detached', loss);
  session.on('Inspector.targetCrashed', loss);
  const { frameTree } = await work(() => session.send('Page.getFrameTree'));
  visit.frameId = frameTree.frame.id;
  const { targetInfo } = await work(() => session.send('Target.getTargetInfo'));
  visit.targetId = targetInfo.targetId;
  requireProof(visit.frameId && visit.targetId);
  const root = visit.root = await work(() => browser.newBrowserCDPSession());
  root.on('close', visit.rootLoss);
  root.on('Inspector.detached', visit.rootLoss);
  const state = await installGate(session, {
    ...options, frameId: visit.frameId, stop: visit.fail,
  }, visit);
  root.on('Target.attachedToTarget', event => {
    if (event.targetInfo.targetId !== visit.targetId) state.invalidate();
  });
  root.on('Target.detachedFromTarget', event => {
    if (event.targetId === visit.targetId) loss();
  });
  await work(() => root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }));
  await probe(visit, work);
  context.on('page', state.invalidate);
  context.on('serviceworker', state.invalidate);
  page.on('worker', state.invalidate);
  page.on('download', state.invalidate);
  await work(() => context.routeWebSocket(/.*/, socket => {
    state.invalidate();
    socket.close().catch(() => {});
  }));
  await work(() => context.exposeBinding('refuseChannel', state.invalidate));
  await work(() => context.addInitScript(() => {
    const refuse = function () {
      void window.refuseChannel();
      throw new Error('Channel disabled');
    };
    for (const name of ['Worker', 'SharedWorker', 'WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'open']) {
      Object.defineProperty(window, name, { value: refuse, configurable: false, writable: false });
    }
  }));
  state.check();
  return state;
}

async function measure(page, context, state, { mode, candidate, assets, path, local }) {
  if (mode === 'fixture') {
    const response = await state.action(() => page.goto(staging + '/'));
    requireProof(response?.status() === 200 && await state.work(() => response.finished()) === null);
    return { pauses: state.pauses, complete: response.url() === second + '/' &&
      (await state.body(response.url())).toString().endsWith('done') };
  }
  if (mode === 'misses') return misses(page, state, assets);
  if (mode === 'cookies') return cookies(page, context, state);
  if (mode === 'analytics') return analytics(page, state, path, candidate, local ? 3000 : 30_000);
  throw incomplete();
}

async function runVisit(browser, settings, options, outcome, home) {
  const { signal } = options;
  const mode = new AbortController();
  const barrier = new AbortController();
  const work = run => interruptible(mode.signal, run);
  const step = run => interruptible(barrier.signal, run);
  let context, active, cleanup, killing, owner;
  let failed = false;
  let disposing = false;
  let closing = false;
  let expectedKill = false;
  const fail = () => { failed = true; stop(); };
  const rootLoss = () => { if (!closing && !expectedKill) emergency(true); };
  const loss = () => { if (!disposing && !expectedKill) emergency(true); };
  const visit = {
    signal: mode.signal, work, fail, emergency, loss, rootLoss,
    action: run => work(() => {
      requireProof(!active);
      active = Promise.resolve(run()).finally(() => { active = undefined; });
      return active;
    }),
  };

  function stop() {
    if (cleanup) return;
    // Publish first. Invalidation, signal and both finally paths join this
    // one deadline, even when an action or a Fetch handler is wedged.
    cleanup = bounded(Promise.resolve().then(dispose), 15_000, () => emergency(false))
      .catch(() => emergency(false));
    mode.abort();
  }

  function emergency(suspect) {
    if (expectedKill) return;
    failed = true;
    if (suspect || visit.probing || visit.state?.outstanding) outcome.containment = true;
    expectedKill = true;
    killing = hardStop();
    barrier.abort();
    stop();
  }

  async function hardStop() {
    try {
      const [, exit] = await bounded(Promise.all([owner.kill(), owner.closed]), 5000);
      requireProof(exit?.code === null && exit.signal === 'SIGKILL');
      home.confirmed = true;
    } catch {
      outcome.containment = true;
    }
  }

  async function dispose() {
    const { state, root } = visit;
    if (state) {
      if (active) await step(() => active.catch(() => {}));
      const loaderId = await retire(visit, barrier.signal);
      await step(() => state.drain(barrier.signal));
      await probe(visit, step, loaderId);
      await step(() => state.drain(barrier.signal));
      requireProof(state.reconciled());
    }
    barrier.signal.throwIfAborted();
    disposing = true;
    if (context) await step(() => context.close());
    if (state) {
      requireProof(state.reconciled());
      visit.probing = true;
      try {
        const { targetInfos } = await step(() => root.send('Target.getTargets'));
        requireProof(Array.isArray(targetInfos));
      } catch {
        emergency(true);
        throw incomplete();
      } finally {
        visit.probing = false;
      }
    }
    barrier.signal.throwIfAborted();
    closing = true;
    await step(() => browser.close());
    const exit = await step(() => owner.closed);
    requireProof(exit?.code === 0 && exit.signal === null);
    home.confirmed = true;
  }

  // An unqualified launch has never created a context or seen any input.
  try { owner = captureProcess(browser, rootLoss); } catch { /* unknown pin shape */ }
  if (!owner?.valid) {
    outcome.containment = true;
    if (owner?.kill) { expectedKill = true; await hardStop(); }
    else {
      closing = true;
      try { await bounded(browser.close(), 5000); } catch { /* no ownership proof */ }
    }
    throw incomplete();
  }
  browser.on('disconnected', rootLoss);
  signal?.addEventListener('abort', fail);
  let result;
  try {
    if (signal?.aborted) fail();
    context = await work(() => browser.newContext(settings));
    try {
      context.on('close', loss);
      context.setDefaultTimeout(15_000);
      const page = await work(() => context.newPage());
      page.on('crash', loss);
      page.on('close', loss);
      const state = await protect(browser, context, page, options, visit);
      result = await work(() => measure(page, context, state, options));
      await work(() => state.settled());
      requireProof(state.reconciled());
    } finally {
      stop();
    }
  } catch {
    fail();
  } finally {
    stop();
    await cleanup;
    await killing;
    signal?.removeEventListener('abort', fail);
  }
  requireProof(home.confirmed && !failed && !signal?.aborted && visit.state?.reconciled());
  visit.state.verify();
  return result;
}

async function visit(mode, gate, outcome, { local, signal, candidate, assets = new Set(), path } = {}) {
  requireProof(stagingGateKeyPattern.test(gate) && !signal?.aborted);
  const test = createRequire(import.meta.resolve('@playwright/test'));
  const playwright = createRequire(test.resolve('playwright'));
  requireProof(playwright('playwright-core/package.json').version === '1.58.2');
  const { chromium } = await import('@playwright/test');
  requireProof(!signal?.aborted);
  // Unlike ordinary private operations, a browser can outlive its deadline.
  // Keep its home private until the child's exit and close agree.
  const directory = mkdtempSync(join(tmpdir(), 'ironafs-'));
  const home = { confirmed: false };
  try {
    const { launch, context } = browserOptions(mode, directory);
    if (local) {
      launch.headless = true;
      launch.args.push(...local);
    }
    const browser = await chromium.launch(launch);
    return await runVisit(browser, context, { mode, gate, local, signal, candidate, assets, path }, outcome, home);
  } finally {
    if (home.confirmed) rmSync(directory, { recursive: true, force: true });
  }
}

const containment = new Error('Browser containment failed. Invoke Close under P1.');

// The private operation wrappers deliberately replace errors. Keep this
// decision outside them, independent of all exception messages.
async function observeVisit(run) {
  const outcome = { containment: false };
  try {
    const result = await run(outcome);
    if (!outcome.containment) return result;
  } catch { /* expose only a fixed label */ }
  throw outcome.containment ? containment : incomplete();
}

// Local sites and synthetic input are inseparable. No live command accepts
// a resolver override, a certificate exception or a supplied key.
export async function synthetic(mode, sites, { candidate } = {}) {
  return observeVisit(outcome => withSites(sites, local => visit(mode, randomBytes(32).toString('hex'), outcome, {
    local, candidate, path: '/a3-view-' + fresh() + '/',
  })));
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

async function live(mode, signal, outcome) {
  const checked = mode === 'cookies' ? {} : checkedAssets();
  if (mode === 'analytics') {
    checked.path = '/a3-view-' + fresh() + '/';
    requireProof(!checked.assets.has(checked.path.slice(1) + 'index.html'));
    process.stderr.write('Check the empty Realtime row for ' + checked.path + '\n');
    await withInputs(['confirm'], () => true, { signal });
  }
  return withInputs(['gate'], ({ gate }) => visit(mode, gate, outcome, { ...checked, signal }), { signal });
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
  return observeVisit(outcome => gated(args,
    signal => redirectFixture((gate, local) => visit('fixture', gate, outcome, { local, signal })),
    (mode, signal) => live(mode, signal, outcome)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assertPrivate();
    console.log(JSON.stringify(await browserCommand(process.argv.slice(2))));
  } catch (error) {
    console.error(error === containment ? containment.message : incomplete().message);
    process.exitCode = error === containment ? 2 : 1;
  }
}
