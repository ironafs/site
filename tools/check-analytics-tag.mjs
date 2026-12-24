import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { consent } from '../src/content/privacy.ts';
import { choiceKey, measurementId, productionHost } from '../src/data/analytics.ts';
import { policyBodies, policyMediaType, policyPath } from '../src/hosting/policy.mjs';
import { expectedCookies } from '../tests/e2e/analytics.mjs';
import { collectors, tagUrl } from '../tests/fixtures/analytics.mjs';

const outbound = 'https://example.org/out?x=1';
const download = '/files/analytics-probe.pdf?x=1';
const exitPath = '/__analytics-probe-exit';
// The site's opener policy keeps the exit in the same browsing context group. Without it Chromium swaps the group,
// and what the leaving page sends goes past the router, straight to the network.
const inertDocument = {
  headers: { 'content-type': 'text/html', 'cross-origin-opener-policy': 'same-origin' },
  body: '<!doctype html><title>Probe complete</title>',
};

function hasMarker(value, markers) {
  const plain = markers.map(marker => marker.toLowerCase());
  const encoded = markers.flatMap(marker => [0, 1, 2].flatMap(offset => {
    const bytes = Buffer.concat([Buffer.alloc(offset), Buffer.from(marker)]);
    // Only compare sextets made entirely of marker bits.
    const start = Math.ceil(offset * 8 / 6);
    const end = Math.floor(bytes.length * 8 / 6);
    return ['base64', 'base64url'].map(encoding => bytes.toString(encoding).slice(start, end));
  })).filter(Boolean);
  for (;;) {
    const lower = value.toLowerCase();
    if (plain.some(marker => lower.includes(marker)) || encoded.some(marker => value.includes(marker))) return true;
    const decoded = value.replace(/%[a-f0-9]{2}/gi, byte => String.fromCharCode(parseInt(byte.slice(1), 16)));
    if (decoded === value) return false;
    value = decoded;
  }
}

function pageFieldsMatch(fields, page) {
  return fields.getAll('dl').every(value => value === page?.address)
    && fields.getAll('dr').every(value => value === page?.referrer);
}

export function checkRefusal({ blockedURI, directive, disposition, text = '' }, pages, markers) {
  if (blockedURI === undefined && !/content security policy/i.test(text)) return null;
  const connection = /^Connecting to '([^']+)' violates the following Content Security Policy directive: "([a-z][a-z\d-]*)\b/i.exec(text);
  const fetchFailure = /^Fetch API cannot load (\S+?)\.(?:\s|$)/i.exec(text);
  const address = blockedURI ?? connection?.[1] ?? fetchFailure?.[1];
  const url = URL.parse(address ?? '');
  const enforcedConnect = blockedURI !== undefined
    ? directive === 'connect-src' && disposition === 'enforce'
    : connection?.[2] === 'connect-src' || (fetchFailure !== null
      && text.slice(fetchFailure[0].length).startsWith("Refused to connect because it violates the document's Content Security Policy."));
  const expected = url?.origin === 'https://www.google.com' && url.pathname === '/g/collect'
    && enforcedConnect && !/\breport[- ]only\b/i.test(text);
  const failures = [];
  if (!expected) {
    const name = directive ?? /\bdirective:\s*["']([a-z][a-z\d-]*)\b/i.exec(text)?.[1];
    const target = /^https?:$/.test(url?.protocol) ? url.origin + url.pathname : undefined;
    failures.push('CSP ' + (target ?? (/^[a-z][a-z\d-]*$/i.test(name ?? '') ? name : 'unparseable blocked address')));
  }
  if (hasMarker([address, directive, text].join('\n'), markers)) {
    failures.push('UNCLEAN_PAGE_FIELDS CSP refusal contains a marker');
  }
  if (expected && url.href.split('#', 1)[0].includes('?')) {
    const fields = url.searchParams;
    if (!fields.has('dl') || !pages.some(page =>
      (!page.referrer || fields.has('dr')) && pageFieldsMatch(fields, page))) {
      failures.push('UNCLEAN_PAGE_FIELDS CSP refusal has a page field mismatch');
    }
  }
  return { expected, failures };
}

function withoutQuery(message) {
  return message.replace(/((?:https?|wss?):\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/gi, '$1');
}

export function readHit({ url, method, body = '', hasPostData, headers = {} }) {
  let malformed = !['GET', 'POST'].includes(method) || (method !== 'POST' && Boolean(body));
  const contentLength = headers['content-length'];
  if (method === 'POST' && !body && (hasPostData || (contentLength !== undefined && !/^0+$/.test(contentLength)))) malformed = true;
  const params = text => {
    if (text && text.split('&').some(pair => pair.indexOf('=') <= 0)) malformed = true;
    try { decodeURIComponent(text); }
    catch { malformed = true; }
    return new URLSearchParams(text);
  };
  const query = params(new URL(url).search.slice(1));
  const ids = query.getAll('tid');
  if (ids.length !== 1 || ids[0] !== measurementId) malformed = true;
  const rows = body ? body.replace(/\r?\n$/, '').split(/\r?\n/).map(params) : [];
  const events = [];
  for (const fields of [query, ...rows]) {
    const names = fields.getAll('en');
    if (names.length > 1 || names.includes('') || (fields !== query && !names.length)) malformed = true;
    for (const name of names) if (name) events.push({ name, fields });
  }
  return { query, rows, events, malformed: malformed || !events.length };
}

function captureMismatch(address) {
  const url = new URL(address);
  return 'REQUEST_CAPTURE_MISMATCH ' + url.origin + url.pathname;
}

// Playwright supplies the body, while CDP reports whether a body was sent.
export function matchPostDataFlags(hits, cdpPosts) {
  const postDataFlags = new Map();
  for (const { url, hasPostData } of cdpPosts) {
    const address = url.split('#', 1)[0];
    const flags = postDataFlags.get(address) ?? [];
    flags.push(Boolean(hasPostData));
    postDataFlags.set(address, flags);
  }
  const failures = [];
  for (const hit of hits) {
    if (!hit.collect || hit.method !== 'POST') continue;
    const address = hit.url.split('#', 1)[0];
    const flag = postDataFlags.get(address)?.shift();
    if (flag === undefined) failures.push(captureMismatch(address));
    else hit.hasPostData = flag;
  }
  for (const [address, flags] of postDataFlags) {
    if (flags.length) failures.push(captureMismatch(address));
  }
  return failures;
}

export function checkHits(hits, pages, markers) {
  const failures = new Set();
  const counts = new Map(pages.map(({ address }) => [address, { page_view: 0, scroll: 0, click: 0, file_download: 0 }]));
  const pageFor = value => {
    if (!URL.canParse(value)) return undefined;
    const url = new URL(value);
    return pages.find(({ address }) => address === url.origin + url.pathname);
  };
  let unattributed = 0;
  let unattributedViews = 0;
  for (const [index, hit] of hits.entries()) {
    const label = 'request ' + (index + 1);
    if (hasMarker([hit.url, ...Object.entries(hit.headers ?? {}).flat(), hit.body ?? ''].join('\n'), markers)) {
      failures.add('UNCLEAN_PAGE_FIELDS ' + label + ' contains a marker');
    }
    if (!hit.collect || hit.method === 'OPTIONS') continue;
    const { query, rows, events, malformed } = readHit(hit);
    if (malformed) failures.add('UNRECOGNIZED_PAYLOAD ' + label);

    // A row inherits from the query, never from another row. Use a row
    // address to identify the page when the request has no shared address.
    const enclosing = pageFor(query.get('dl') ?? rows.find(row => row.has('dl'))?.get('dl'));
    const addressesMatch = values => values.length > 0 && values.every(value => pageFor(value) === enclosing);
    const sharedAddressMatches = !query.has('dl') || addressesMatch(query.getAll('dl'));
    if (!enclosing) failures.add('UNCLEAN_PAGE_FIELDS ' + label + ' has no matching page address');
    for (const fields of [query, ...rows]) {
      if (!pageFieldsMatch(fields, enclosing)) {
        failures.add('UNCLEAN_PAGE_FIELDS ' + label + ' has a page field mismatch');
      }
    }
    for (const { name, fields } of events) {
      if (!enclosing || !sharedAddressMatches || !addressesMatch((fields.has('dl') ? fields : query).getAll('dl'))) {
        failures.add('UNCLEAN_PAGE_FIELDS ' + label + ' has an unattributed event');
        unattributed++;
        if (name === 'page_view') unattributedViews++;
        continue;
      }
      if (enclosing.referrer && !fields.has('dr') && !query.has('dr')) {
        failures.add('UNCLEAN_PAGE_FIELDS ' + label + ' is missing a page referrer');
      }
      const pageCounts = counts.get(enclosing.address);
      const links = (fields.has('ep.link_url') ? fields : query).getAll('ep.link_url');
      if (name === 'page_view' || name === 'scroll') pageCounts[name]++;
      if (name === 'click' && links.length && links.every(link => link === outbound)) pageCounts.click++;
      if (name === 'file_download' && links.length && links.every(link => link === new URL(download, enclosing.address).href)) {
        pageCounts.file_download++;
      }
    }
  }
  for (const [address, { page_view, ...events }] of counts) {
    const path = new URL(address).pathname;
    if (page_view !== 1) failures.add('PAGE_VIEW_COUNT ' + path + ' has ' + page_view + ' views, expected 1');
    for (const [event, count] of Object.entries(events)) {
      if (!count) failures.add('MISSING_EVENT ' + path + ' has no matching ' + event);
    }
  }
  if (unattributedViews) failures.add('PAGE_VIEW_COUNT ' + unattributedViews + ' unattributed views');
  return { counts, unattributed, failures: [...failures] };
}

async function downloadTag() {
  const browser = await chromium.launch({ chromiumSandbox: true, args: ['--no-proxy-server'] });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    // Intercept redirect hops too. A preload fetches the bytes without running them.
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    let requested = false;
    cdp.on('Fetch.requestPaused', async ({ request, requestId, resourceType, redirectedRequestId }) => {
      const allow = !requested && !redirectedRequestId && resourceType === 'Script'
        && request.url === tagUrl && request.method === 'GET';
      if (allow) requested = true;
      await cdp.send(allow ? 'Fetch.continueRequest' : 'Fetch.failRequest',
        allow ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    });
    const [response] = await Promise.all([
      page.waitForResponse(tagUrl, { timeout: 20_000 }),
      page.evaluate(url => {
        const link = document.createElement('link');
        link.rel = 'preload';
        link.as = 'script';
        link.referrerPolicy = 'no-referrer';
        link.href = url;
        document.head.append(link);
      }, tagUrl),
    ]);
    assert(requested && response.status() === 200 && !response.request().redirectedFrom(),
      'Tag preload did not return a direct 200');
    const headers = await response.request().allHeaders();
    assert(!('cookie' in headers) && !('referer' in headers), 'Tag preload sent a cookie or referrer');
    const bytes = await response.body();
    assert(bytes.length > 0, 'Tag preload returned no bytes');
    await context.close();
    return bytes;
  } finally {
    await browser.close();
  }
}

function isCollection(url) {
  return collectors.includes(url.origin) && url.pathname === '/g/collect';
}

function launchProbe(hostname) {
  return chromium.launch({
    chromiumSandbox: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ' + hostname],
  });
}

function captureRequests(context, observe = () => {}) {
  const requests = new Set();
  const routed = new Set();
  const loaded = new Set();
  const failed = [];
  const answeredPosts = new Set();
  context.on('request', request => {
    if (!/^https?:/.test(request.url())) return;
    requests.add(request);
    observe(request);
  });
  context.on('requestfinished', request => {
    if (request.url() === tagUrl) loaded.add(request);
  });
  context.on('requestfailed', request => failed.push(request));
  return { requests, routed, loaded, failed, answeredPosts };
}

function reconcileRequests(capture, links, exempt = () => false) {
  const { requests, routed, failed, answeredPosts } = capture;
  const failures = [];
  // Chromium can report an abort before the route's fulfillment promise settles.
  for (const request of failed) {
    if (exempt(request)) continue;
    const error = request.failure()?.errorText;
    const probeLink = request.isNavigationRequest() && links.includes(request.url());
    if (error === 'net::ERR_ABORTED' && (probeLink || answeredPosts.has(request))) continue;
    const { origin, pathname } = new URL(request.url());
    failures.push('REQUEST_FAILED ' + origin + pathname + ' ' + error);
  }
  for (const request of new Set([...requests, ...routed])) {
    if (!exempt(request) && requests.has(request) !== routed.has(request)) failures.push(captureMismatch(request.url()));
  }
  return failures;
}

async function routeProbe(context, capture, {
  origin, links, failures, bytes, country, onRoute = () => {}, onPolicy = () => {},
  onTag = () => {}, onLink = () => {}, localRoute = () => undefined, withdrawal = false,
}) {
  await context.routeWebSocket(/.*/, socket => {
    failures.add('EXTERNAL_REQUEST WebSocket');
    return socket.close();
  });
  await context.route(/^https?:\/\//, async route => {
    const request = route.request();
    capture.routed.add(request);
    const url = new URL(request.url());
    const method = request.method();
    const collect = isCollection(url) || (withdrawal && isGoogleCopy(url));
    const link = links.includes(url.href);
    onRoute(request);
    if (url.href === tagUrl && method === 'GET' && request.resourceType() === 'script') {
      if (await onTag(request, route) === false) return;
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: bytes });
    }
    if (url.href === origin + policyPath) {
      onPolicy();
      return route.fulfill({ status: 200, contentType: policyMediaType, body: policyBodies[country] });
    }
    if ((collect && ['GET', 'POST', 'OPTIONS'].includes(method)) || (link && ['GET', 'OPTIONS'].includes(method))) {
      const headers = { 'access-control-allow-origin': origin };
      if (method === 'OPTIONS') {
        headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
        headers['access-control-allow-headers'] = request.headers()['access-control-request-headers'] ?? '';
      }
      await route.fulfill({ status: 204, headers });
      if (collect && method === 'POST') capture.answeredPosts.add(request);
      if (link && request.isNavigationRequest()) onLink(url.href);
      return;
    }
    if (url.href === origin + exitPath) {
      return route.fulfill(inertDocument);
    }
    if (url.origin === origin && !link && url.pathname !== '/g/collect') {
      return localRoute(route, url) ?? route.continue();
    }
    failures.add('EXTERNAL_REQUEST ' + url.origin + url.pathname);
    return route.abort();
  });
}

async function clickProbe(page, url, answer) {
  const timeout = new AbortController();
  try {
    const [, status] = await Promise.all([
      page.locator('main a[href="' + url + '"]').click().catch(error => {
        if (!error.message.includes('net::ERR_ABORTED')) throw error;
      }),
      Promise.race([answer, delay(10_000, null, { signal: timeout.signal })]),
    ]);
    assert(status === 204, 'Probe link did not receive its local 204');
  } finally {
    timeout.abort();
  }
}

async function exercisePage(page, address, links, answers) {
  await page.waitForFunction(() => window.analyticsProbeLoads === 1);
  await delay(1500);
  const depths = await page.evaluate(urls => {
    for (const url of urls) {
      const link = document.createElement('a');
      link.href = url;
      link.textContent = new URL(url).pathname;
      document.querySelector('main').append(link);
    }
    const depth = () => (scrollY + innerHeight) / document.documentElement.scrollHeight;
    const before = depth();
    scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
    return [before, depth()];
  }, links);
  assert(depths[0] < 0.9 && depths[1] > 0.9, 'Probe did not cross 90% scroll depth');
  for (const url of links) {
    const { promise, resolve } = Promise.withResolvers();
    answers.set(url, resolve);
    await clickProbe(page, url, promise);
    answers.delete(url);
    assert(page.url() === address, 'A probe link left the test document');
  }
  await delay(7000);
}

async function probe(target, mode, revision, bytes) {
  const { origin, hostname } = target;
  const parameters = [
    {
      utm_source: 'probe-source-a', utm_campaign: 'probe-campaign-b', gclid: 'probe-gclid-c', extra: 'probe-extra-d',
      gbraid: 'probe-gbraid-h', wbraid: 'probe-wbraid-i', dclid: 'probe-dclid-j',
      gad_source: 'probe-gad-source-l', srsltid: 'probe-srsltid-m',
    },
    { _gl: 'probe-gl-e', fbclid: 'probe-fbclid-f', gclsrc: 'probe-gclsrc-k' },
  ];
  const fragment = 'probe-fragment-g';
  const markers = [...parameters.flatMap(Object.values), fragment];
  const pages = ['/privacy/', '/trademarks/'].map((path, index) => ({
    address: origin + path,
    referrer: index ? origin + '/' : '',
    marked: origin + path + '?' + new URLSearchParams(parameters[index]) + (index ? '#' + fragment : ''),
  }));
  const links = [outbound, origin + download];
  const exitUrl = origin + exitPath;
  const { names: cookieNames, maxAge } = expectedCookies(hostname);
  const browser = await launchProbe(hostname);
  const failures = new Set();
  const hits = [];
  const readingHeaders = [];
  const cdpPosts = [];
  let capture;
  const tags = [];
  const answers = new Map();
  let policyRequests = 0;
  let expectedRefusals = 0;
  let allowed = mode === 'us-default';
  const recordRefusal = refusal => {
    const result = checkRefusal(refusal, pages, markers);
    if (!result) return;
    if (result.expected) {
      expectedRefusals++;
      if (!allowed) failures.add('Analytics activity before Allow');
    }
    for (const failure of result.failures) failures.add(failure);
  };
  try {
    console.log(revision, 'Chromium', browser.version(), new Date().toISOString(), mode, origin);
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 500 } });
    context.setDefaultTimeout(10_000);
    await context.exposeBinding('analyticsProbeCsp', (_source, refusal) => { recordRefusal(refusal); });
    await context.exposeBinding('analyticsProbeAllow', () => { allowed = true; });
    await context.addInitScript(url => {
      window.analyticsProbeLoads = 0;
      document.addEventListener('load', event => {
        if (event.target.src === url) window.analyticsProbeLoads++;
      }, true);
      document.addEventListener('securitypolicyviolation', event => {
        void window.analyticsProbeCsp({
          blockedURI: event.blockedURI, directive: event.violatedDirective, disposition: event.disposition,
        });
      });
      document.addEventListener('click', event => {
        if (event.isTrusted && event.target.closest('[data-notice-allow]')) void window.analyticsProbeAllow();
      }, true);
    }, tagUrl);
    context.on('console', message => recordRefusal({ text: message.text() }));
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    // Chromium's Playwright router handles CORS preflights before route callbacks.
    cdp.on('Network.requestWillBeSent', ({ initiator, request }) => {
      const url = new URL(request.url);
      const collect = isCollection(url);
      if (collect && request.method === 'POST') {
        cdpPosts.push({ url: url.href, hasPostData: request.hasPostData });
      }
      if (initiator.type !== 'preflight' || url.origin === origin || links.includes(url.href)) return;
      if (!allowed && collect) failures.add('Analytics activity before Allow');
      if (!collect) failures.add('EXTERNAL_REQUEST unexpected preflight');
      hits.push({ ...request, body: request.postData, collect });
    });
    capture = captureRequests(context, request => {
      const url = new URL(request.url());
      const collect = isCollection(url);
      if (!allowed && (url.href === tagUrl || collect)) failures.add('Analytics activity before Allow');
      if (url.origin === origin || links.includes(url.href)) return;
      const hit = { url: url.href, method: request.method(), body: request.postData(), collect };
      hits.push(hit);
      readingHeaders.push(request.allHeaders().then(headers => { hit.headers = headers; }, () => {
        failures.add('REQUEST_FAILED could not read external request headers');
      }));
    });
    await routeProbe(context, capture, {
      origin, links, failures, bytes, country: mode === 'us-default' ? 'US' : 'non-US',
      onTag: request => { tags.push({ request, address: request.frame().url() }); },
      onPolicy: () => { policyRequests++; },
      onLink: url => answers.get(url)?.(204),
    });

    const choice = () => page.evaluate(key => localStorage.getItem(key), choiceKey);
    const status = key => page.waitForFunction(text =>
      document.querySelector('#analytics-state')?.textContent === text, consent.status[key]);
    let grant;
    for (const [index, { marked }] of pages.entries()) {
      let response;
      if (index === 0) response = await page.goto(marked);
      else {
        [response] = await Promise.all([
          page.waitForNavigation({ url: marked }),
          page.evaluate(url => { location.assign(url); }, marked),
        ]);
      }
      assert(response?.status() === 200 && page.url() === marked, 'Probe document did not return 200 at the expected address');
      assert(await page.evaluate(() => document.referrer) === (index ? pages[0].marked : ''), 'Unexpected document referrer');
      if (mode === 'us-default') {
        await status('defaultOn');
        assert(await choice() === null, 'US default saved a choice');
      } else {
        if (index === 0) {
          await status('undecided');
          await delay(1500);
          assert(await choice() === null && hits.length === 0 && tags.length === 0 && expectedRefusals === 0,
            'Analytics activity before Allow');
          await page.locator('[data-notice-allow]').click();
          grant = await choice();
          const saved = JSON.parse(grant);
          assert(saved?.value === 'granted' && saved.expires > Date.now(), 'Allow did not save a valid grant');
        }
        await status('granted');
        assert(await choice() === grant, 'Saved grant changed');
      }
      await exercisePage(page, marked, links, answers);
      const cookies = await context.cookies();
      assert(cookies.length === cookieNames.length && cookieNames.every(name => cookies.some(cookie => cookie.name === name)),
        'Unexpected cookie names');
      const now = Date.now() / 1000;
      for (const { name, value, expires } of cookies) {
        if (hasMarker(value, markers)) failures.add('UNCLEAN_PAGE_FIELDS cookie ' + name + ' contains a marker');
        assert(expires > now && expires <= now + maxAge, 'Unexpected cookie lifetime for ' + name);
      }
    }
    const exit = await page.goto(exitUrl);
    assert(exit?.status() === 200 && page.url() === exitUrl, 'Probe exit did not reach inert HTML');
    await delay(7000);
    await context.close();
  } catch (error) {
    failures.add(error.message);
  } finally {
    await browser.close();
  }

  await Promise.all(readingHeaders);
  if (capture) for (const failure of reconcileRequests(capture, links)) failures.add(failure);
  if (!policyRequests) failures.add('Missing regional policy request');
  for (const { marked, address } of pages) {
    const attempts = tags.filter(tag => tag.address === marked);
    if (attempts.length !== 1 || !capture.loaded.has(attempts[0].request)) failures.add('Expected one successful tag load on ' + address);
  }
  if (tags.length !== pages.length) failures.add('Unexpected total tag request count');
  for (const failure of matchPostDataFlags(hits, cdpPosts)) failures.add(failure);
  const result = checkHits(hits, pages, markers);
  for (const failure of result.failures) failures.add(failure);
  for (const [address, counts] of result.counts) console.log(address, JSON.stringify(counts));
  console.log('Unattributed events', result.unattributed);
  console.log('Expected CSP refusal reports', expectedRefusals);
  for (const failure of failures) console.error(withoutQuery(failure));
  console.log(failures.size ? 'FAIL' : 'PASS');
  return failures.size ? 1 : 0;
}

const oldValue = 'withdrawal-old-page';
const blockedValue = 'withdrawal_blocked_event';
const newValue = 'withdrawal_new_event';
const heldLoadPath = '/__analytics-probe-load.svg';
const denial = '{"value":"denied"}';
const isGoogleCopy = url => url.origin === 'https://www.google.com' && url.pathname === '/g/collect';
const isAnalyticsCookie = name => /^(?:(?:ironafs|ironafs_nonprod))?_ga(?:_|$)/.test(name);
const networkKey = ({ method, url }) => method + ' ' + url.split('#', 1)[0];

export function classifyPostCutoff(request, cdp, routed) {
  const type = request?.type;
  return request && cdp && !routed && (type === 'image' || type === 'script')
    && type === cdp.type?.toLowerCase() && request.method === 'GET'
    && networkKey(request) === networkKey(cdp) && !cdp.preflight && cdp.blockedReason === 'csp'
    ? 'attempt' : 'failure';
}

function hitEvents(record, validOnly = false) {
  const url = new URL(record.url);
  if (!(isCollection(url) || isGoogleCopy(url)) || !['GET', 'POST'].includes(record.method)) return [];
  const hit = readHit(record);
  if (validOnly && hit.malformed) return [];
  return hit.events.map(({ name, fields }) => ({
    name, address: fields.get('dl') ?? hit.query.get('dl'),
    percent: fields.get('epn.percent_scrolled') ?? fields.get('ep.percent_scrolled'),
    title: fields.get('dt') ?? hit.query.get('dt'),
  }));
}

function isHeldScroll(record, address) {
  return hitEvents(record, true).some(event => event.name === 'scroll' && event.address === address && event.title === oldValue
    && (event.percent === null || event.percent === '90'));
}

export function heldEventFailure(attempts, document, address) {
  // The header policy refuses the copy to www.google.com anyway, so it proves nothing about the cutoff.
  return attempts.some(attempt => attempt.document === document && attempt.phase === 'off' && isCollection(new URL(attempt.url))
    && isHeldScroll(attempt, address)) ? null : 'INCONCLUSIVE no post-cutoff attempt carried the held scroll';
}

// Each row names the observation that changes eligibility and the applicable tag states.
const withdrawalCases = [
  { action: 'notice', stages: ['held', 'before', 'download'], reload: 'ack' },
  { action: 'dialog', stages: ['held', 'download'], reload: 'immediate' },
  { action: 'save-off', stages: ['held'], reload: 'immediate' },
  { action: 'other-tab', stages: ['held'], reload: 'immediate' },
  { action: 'restore-pageshow', stages: ['held'], reload: 'immediate' },
  { action: 'restore-visible', stages: ['held'], reload: 'immediate' },
  { action: 'gpc', stages: ['held'], reload: 'immediate' },
  { action: 'expiry', stages: ['held', 'download'], expires: true },
  { action: 'blocked-decline', stages: ['held', 'download'], failWrites: true },
  { action: 'unreadable-tab', stages: ['held', 'download'], failReads: true },
  { action: 'blocked-gpc', stages: ['held', 'before', 'download'], failReads: true, failWrites: true },
  { action: 'startup-gpc', stages: ['before'], startup: true },
  { action: 'expiry-us-default', stages: ['held'], expires: true, control: 'timer' },
  { action: 'saved-allow', stages: ['held'], allow: 'saved' },
  { action: 'unsaved-allow', stages: ['held'], failWrites: true, allow: 'unsaved' },
  { action: 'control-timer', stages: ['held'], control: 'timer' },
  { action: 'control-exit', stages: ['held'], control: 'exit' },
];

// This function runs before any site code in the measured page.
function instrumentWithdrawal({ choiceKey, tagUrl, exitPath, heldLoadPath, stage, action, startup, oldValue, measurementId }) {
  if (window.top !== window) return;
  const documentId = crypto.randomUUID();
  const phaseKey = '__analytics_probe_phase';
  let phase = location.pathname === exitPath ? 'exit' : sessionStorage.getItem(phaseKey) ?? 'before';
  let sequence = 0;
  let inspect;
  const log = (kind, details = {}) => window.analyticsWithdrawal(JSON.stringify({
    document: documentId, phase, kind, at: performance.timeOrigin + performance.now(), ...details,
  }));
  log('document');
  addEventListener('pagehide', event => {
    log('pagehide', { persisted: event.persisted, trusted: event.isTrusted, ...inspect?.() });
  }, true);
  addEventListener('beforeunload', event => log('beforeunload', { trusted: event.isTrusted }), true);
  addEventListener('pageshow', event => log('pageshow', { persisted: event.persisted, trusted: event.isTrusted }), true);
  if (phase === 'exit') return;

  const state = window.analyticsWithdrawalState = {
    documentId, failReads: false, failWrites: false, gpc: !!startup,
    cut() {
      phase = 'off';
      sessionStorage.setItem(phaseKey, phase);
      log('cutoff');
    },
    snapshot: () => ({
      documentId, phase, cookies: cookieNames(), disabled: window['ga-disable-' + measurementId],
      queue: Array.isArray(window.dataLayer), tag: !!document.querySelector('script[src="' + tagUrl + '"]'),
      status: document.querySelector('#analytics-state')?.textContent,
      dialog: !!document.querySelector('[data-analytics-preferences][open]'),
      checked: document.querySelector('[data-analytics-toggle]')?.checked,
    }),
    integrity: () => window.fetch === observedFetch && navigator.sendBeacon === observedBeacon
      && window.fetchLater === observedFetchLater
      && Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')?.set === observedCookie,
  };
  if (startup) state.cut();
  if (action.startsWith('restore')) {
    // Capture the consent handler during site setup. A test event sent to
    // window would also flush the tag's queue before the restore cutoff.
    const add = window.addEventListener;
    window.addEventListener = function (type, handler, options) {
      if (this === window && type === 'pagehide' && (options === undefined || options === true)) {
        window.addEventListener = add;
        state.depart = () => {
          handler.call(window, new PageTransitionEvent('pagehide', { persisted: true }));
          log('site pagehide', { persisted: true, trusted: false });
        };
      }
      return add.apply(this, arguments);
    };
  }
  Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { configurable: true, get: () => state.gpc });
  const { getItem, setItem } = Storage.prototype;
  Storage.prototype.getItem = function (key) {
    if (this === localStorage && key === choiceKey && state.failReads) {
      log('choice-read-blocked');
      throw new DOMException('Choice read blocked', 'SecurityError');
    }
    return getItem.call(this, key);
  };
  Storage.prototype.setItem = function (key, value) {
    if (this === localStorage && key === choiceKey && state.failWrites) {
      log('choice-write-blocked');
      throw new DOMException('Choice write blocked', 'QuotaExceededError');
    }
    return setItem.call(this, key, value);
  };
  addEventListener('storage', event => {
    if (event.isTrusted && event.storageArea === localStorage && event.key === choiceKey
        && (action === 'other-tab' || action === 'unreadable-tab')) state.cut();
  }, true);
  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-notice-decline],[data-analytics-decline],[data-analytics-save]')) state.cut();
    if (phase === 'off' && event.target.closest?.('[data-notice-allow],[data-analytics-allow]')) {
      // Only the document that a saved Allow opens may collect again.
      if (!state.failWrites) sessionStorage.setItem(phaseKey, 'fresh');
      log('allow');
    }
  }, true);
  document.addEventListener('securitypolicyviolation', event => {
    log('csp', { directive: event.effectiveDirective, url: event.blockedURI });
  });

  const googleAddress = input => {
    const url = URL.parse(input?.url ?? input, location.href);
    return url && /(^|\.)(google-analytics|googletagmanager|google)\.com$/.test(url.hostname) ? url : null;
  };
  const attempt = (transport, input, method, body) => {
    const url = googleAddress(input);
    if (!url) return;
    const id = ++sequence;
    const data = { id, transport, url: url.href, method };
    if (body?.text && typeof body.text === 'function') {
      log('attempt', { ...data, pending: true });
      Promise.resolve().then(() => body.text()).then(
        text => log('attempt-body', { id, body: text }),
        () => log('attempt-body-failed', { id }),
      );
    } else {
      log('attempt', { ...data, body: body == null ? '' : String(body) });
    }
  };
  const fetch = window.fetch;
  const observedFetch = window.fetch = function (input, options) {
    if (!googleAddress(input)) return fetch.apply(this, arguments);
    const method = (options?.method ?? input?.method ?? 'GET').toUpperCase();
    const body = options?.body ?? (input instanceof Request && input.body ? input.clone() : undefined);
    attempt('fetch', input, method, body);
    return fetch.apply(this, arguments);
  };
  const beacon = navigator.sendBeacon;
  const observedBeacon = navigator.sendBeacon = function (url, body) {
    attempt('beacon', url, 'POST', body);
    return beacon.apply(this, arguments);
  };
  for (const [type, transport] of [[HTMLImageElement, 'image'], [HTMLScriptElement, 'script-src']]) {
    const src = Object.getOwnPropertyDescriptor(type.prototype, 'src');
    Object.defineProperty(type.prototype, 'src', {
      ...src,
      set(value) {
        attempt(transport, value, 'GET');
        return src.set.call(this, value);
      },
    });
  }
  const { fetchLater } = window;
  const observedFetchLater = fetchLater && function () {
    log('fetch-later');
    return fetchLater.apply(this, arguments);
  };
  if (fetchLater) window.fetchLater = observedFetchLater;
  const xhr = new WeakMap();
  const { open, send } = XMLHttpRequest.prototype;
  XMLHttpRequest.prototype.open = function (method, url) {
    const result = open.apply(this, arguments);
    xhr.set(this, [String(method).toUpperCase(), url]);
    return result;
  };
  XMLHttpRequest.prototype.send = function (body) {
    const details = xhr.get(this);
    if (details) attempt('xhr', details[1], details[0], body);
    return send.apply(this, arguments);
  };

  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  const isAnalyticsCookie = name => /^(?:(?:ironafs|ironafs_nonprod))?_ga(?:_|$)/.test(name);
  const cookieNames = () => cookie.get.call(document).split(';').map(pair => pair.split('=', 1)[0].trim()).filter(isAnalyticsCookie);
  const observedCookie = function (value) {
    const [pair, ...attributes] = String(value).split(';');
    const name = pair.split('=', 1)[0].trim();
    const result = cookie.set.call(this, value);
    if (isAnalyticsCookie(name)) {
      const deletion = attributes.some(attribute => /^\s*max-age\s*=\s*(?:0|-\d+)\s*$/i.test(attribute)
        || (/^\s*expires\s*=/i.test(attribute) && Date.parse(attribute.split('=')[1]) <= Date.now()));
      log('cookie-write', { name, deletion, cookies: cookieNames() });
    }
    return result;
  };
  Object.defineProperty(Document.prototype, 'cookie', { ...cookie, set: observedCookie });
  if (window.cookieStore) {
    const prototype = Object.getPrototypeOf(cookieStore);
    for (const operation of ['set', 'delete']) {
      const native = prototype[operation];
      prototype[operation] = function (name) {
        const result = native.apply(this, arguments);
        const cookieName = typeof name === 'string' ? name : name?.name;
        if (isAnalyticsCookie(cookieName)) {
          log('cookie-store', { name: cookieName, deletion: operation === 'delete' || name?.expires <= Date.now() });
        }
        return result;
      };
    }
  }
  const remove = Element.prototype.remove;
  Element.prototype.remove = function () {
    const tag = this instanceof HTMLScriptElement && this.src === tagUrl;
    const result = remove.call(this);
    if (tag) log('tag-removed', { cookies: cookieNames(), disabled: window['ga-disable-' + measurementId] });
    return result;
  };
  inspect = () => ({ cookies: cookieNames(), intact: state.integrity() });
  document.addEventListener('DOMContentLoaded', () => {
    if (phase === 'before') document.title = oldValue;
    if (stage === 'before' && !startup && phase === 'before') {
      const image = new Image();
      image.src = heldLoadPath;
      document.body.append(image);
    }
  }, { once: true });
}

async function waitForProbe(condition, failure, timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    assert(Date.now() < deadline, failure);
    await delay(50);
  }
}

function externalRecord(request) {
  return {
    url: request.url(), method: request.method(), type: request.resourceType(),
    body: request.postData() ?? '', headers: request.headers(),
  };
}

function networkObservation(cdp, origin, links, timeline) {
  const documents = new Map();
  const attempts = [];
  const starts = [];
  const byRequestId = new Map();
  let loader;
  let current;
  // Sends that the added policy may not cover: a request queued before the cutoff, or a frame with a policy of its own.
  const uncovered = new Set();
  const significant = url => /^https?:/.test(url) && new URL(url).origin !== origin && !links.includes(url);
  const phaseOf = (document = current) => documents.get(document)?.phase;
  const snapshot = () => ({ document: current, phase: phaseOf() });

  cdp.on('Page.frameNavigated', ({ frame, type }) => {
    if (frame.parentId) return;
    loader = frame.loaderId;
    timeline('navigation ' + type + ' ' + new URL(frame.url).pathname);
  });
  cdp.on('Page.frameAttached', () => {
    uncovered.add('frame');
    timeline('frame attached', snapshot());
  });
  cdp.on('Runtime.bindingCalled', ({ name, payload }) => {
    if (name !== 'analyticsWithdrawal') return;
    const event = JSON.parse(payload);
    if (event.kind === 'document') {
      current = event.document;
      documents.set(current, { loader, phase: event.phase, events: [] });
    }
    const document = documents.get(event.document);
    if (!document) return;
    document.phase = event.phase;
    document.events.push(event);
    if (event.kind === 'pageshow' && event.trusted) current = event.document;
    if (event.kind === 'attempt') attempts.push(event);
    if (event.kind === 'fetch-later') uncovered.add('fetchLater');
    if (event.kind === 'attempt-body') {
      const attempt = attempts.findLast(entry => entry.document === event.document && entry.id === event.id);
      if (attempt) Object.assign(attempt, { pending: false, body: event.body });
    }
    const { url, transport, cookies, persisted, trusted, name: cookie, deletion } = event;
    const address = URL.parse(url ?? '');
    const fields = event.kind === 'attempt' ? hitEvents(event).map(({ name, percent, title }) =>
      name + (percent ? '/' + percent : '') + (title === oldValue ? '/old' : '')).join(',') : '';
    timeline([event.kind, transport, address && address.origin + address.pathname, fields,
      event.directive, cookie && cookie + (deletion ? ' deleted' : ' written'), cookies && 'cookies=' + cookies.length,
      persisted === undefined ? undefined : 'persisted=' + persisted + ' trusted=' + trusted,
    ].filter(Boolean).join(' '), event);
  });
  cdp.on('Network.requestWillBeSent', ({ requestId, loaderId, request, initiator, type, wallTime }) => {
    if (!significant(request.url)) return;
    const identified = loaderId && [...documents].reverse().find(([, value]) => value.loader === loaderId)?.[0];
    const document = identified || current;
    const start = { ...request, document, identified, phase: phaseOf(document), type, requestId, at: wallTime * 1000,
      preflight: initiator.type === 'preflight' || request.method === 'OPTIONS', parent: initiator.requestId };
    starts.push(start);
    byRequestId.set(requestId, start);
    timeline('CDP ' + request.method + ' ' + withoutQuery(request.url), start);
  });
  cdp.on('Network.loadingFailed', ({ requestId, blockedReason, errorText }) => {
    const record = byRequestId.get(requestId);
    if (record) {
      record.blockedReason = blockedReason;
      record.error = errorText;
      timeline('CDP failed ' + (blockedReason ?? errorText) + ' ' + withoutQuery(record.url), record);
    }
  });
  return { documents, attempts, starts, uncovered, snapshot, significant };
}

function withdrawalRequests(capture, observed, records, links, cancelled, failures, address) {
  const { attempts, starts } = observed;
  const exempt = new Set(cancelled);
  const matches = new Map();
  const usedAttempts = new Set();
  const actual = [];
  const collection = address => isCollection(new URL(address)) || isGoogleCopy(new URL(address));
  const off = record => record?.phase === 'off' || record?.phase === 'exit';
  const addFailure = record => failures.add('POST_CUTOFF_REQUEST ' + record.method + ' ' + withoutQuery(record.url));
  for (const [request, record] of records) {
    if (cancelled.has(request)) continue;
    const key = networkKey(record);
    const match = starts.find(start => !matches.has(start) && !start.preflight && networkKey(start) === key);
    if (match) matches.set(match, record);
    const handovers = attempts.filter(attempt => !usedAttempts.has(attempt)
      && (!match?.identified || attempt.document === match.document)
      && networkKey(attempt) === key);
    const singleDocument = handovers.length && handovers.every(attempt => attempt.document === handovers[0].document);
    const document = match?.identified || (singleDocument ? handovers[0].document : match?.document ?? record.document);
    const handover = handovers.find(attempt => attempt.document === document);
    if (handover) usedAttempts.add(handover);
    // A loader identifies the document across navigation. Match each native
    // handover once so a repeat URL cannot inherit an earlier eligible send.
    const routed = capture.routed.has(request);
    // The original intercepted download may finish after cutoff. Its request
    // event and route both belong to the earlier phase.
    const inFlightTag = record.url === tagUrl && routed && record.phase === 'before'
      && record.routePhase === 'before' && handover?.phase === 'before';
    const phase = inFlightTag ? 'before' : off(handover) ? handover.phase : match?.identified
      ? match.phase : handover?.phase ?? match?.phase ?? record.phase;
    if (phase === 'off' || phase === 'exit' || (off(record) && (!match || !handover))) {
      if (classifyPostCutoff(record, match, routed) === 'attempt') {
        exempt.add(request);
        continue;
      }
      addFailure(record);
      if (routed && isHeldScroll(record, address)) failures.add('HELD_SCROLL_SENT');
    }
    if (!match && record.method !== 'OPTIONS') failures.add(captureMismatch(record.url));
    actual.push({ ...record, document, phase, collect: collection(record.url) });
  }
  for (const start of starts) {
    if (matches.has(start)) continue;
    if ([...cancelled].some(request => request.url() === start.url && start.document === records.get(request)?.document)) continue;
    const parent = starts.find(record => record.requestId === start.parent);
    if (off(start) || off(parent)) addFailure(start);
    if (!start.preflight) failures.add(captureMismatch(start.url));
    else if (!collection(start.url)) failures.add('EXTERNAL_REQUEST unexpected preflight');
    actual.push({ ...start, body: start.postData ?? '', collect: collection(start.url) });
  }
  for (const failure of reconcileRequests(capture, links, request => exempt.has(request))) failures.add(failure);
  const postFlags = starts.filter(start => matches.has(start) && start.method === 'POST' && collection(start.url));
  for (const failure of matchPostDataFlags(actual, postFlags)) failures.add(failure);
  for (const hit of actual) {
    if (hit.collect && hit.method !== 'OPTIONS' && readHit(hit).malformed) failures.add('UNRECOGNIZED_PAYLOAD ' + withoutQuery(hit.url));
  }
  return actual;
}

async function runWithdrawal(browser, origin, bytes, scenario, stage) {
  const { action, control, expires, failReads, failWrites, startup, allow } = scenario;
  const reload = stage !== 'before' ? scenario.reload : undefined;
  const address = origin + '/privacy/';
  const exit = origin + exitPath;
  const links = [];
  const offStatus = allow === 'unsaved' ? 'allowNotSaved' : expires ? 'undecided' : action.endsWith('gpc') ? 'gpc' : 'denied';
  const failures = new Set();
  const timeline = [];
  const start = Date.now();
  const log = (message, { document, phase, at = Date.now() } = {}) => {
    timeline.push({ at, text: [document?.slice(0, 8), phase, withoutQuery(message)].filter(Boolean).join(' ') });
  };
  const check = (condition, failure) => { if (!condition) failures.add(failure); };
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 500 } });
  context.setDefaultTimeout(5000);
  const records = new Map();
  const cancelled = new Set();
  const tags = [];
  const holdTag = Promise.withResolvers();
  const holdLoad = Promise.withResolvers();
  let capture, observed, old, fresh, policyCount = 0;
  try {
    // Open the inert writer first, so creating a tab cannot flush the measured event.
    const other = ['other-tab', 'unreadable-tab'].includes(action) ? await context.newPage() : null;
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const cdp = await context.newCDPSession(page);
    observed = networkObservation(cdp, origin, links, log);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable', { maxPostDataSize: 65536 });
    await cdp.send('Runtime.enable');
    await cdp.send('Runtime.addBinding', { name: 'analyticsWithdrawal' });
    await page.addInitScript(instrumentWithdrawal, {
      choiceKey, tagUrl, exitPath, heldLoadPath, stage, action, startup, oldValue, measurementId,
    });
    capture = captureRequests(context, request => {
      if (!observed.significant(request.url())) return;
      const record = { ...externalRecord(request), ...observed.snapshot() };
      records.set(request, record);
      const events = hitEvents(record).map(({ name }) => name).join(',');
      log('Playwright ' + record.method + ' ' + withoutQuery(record.url) + (events ? ' ' + events : ''), record);
    });
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin === origin && response.status() >= 400) failures.add('SITE_RESOURCE_FAILED ' + url.pathname);
    });
    let loadHeld = false;
    await routeProbe(context, capture, {
      origin, links, failures, bytes, withdrawal: true, country: action === 'expiry' ? 'non-US' : 'US',
      onPolicy: () => { policyCount++; },
      onRoute: request => {
        const record = records.get(request);
        if (record) {
          record.routePhase = observed.snapshot().phase;
          log('route ' + withoutQuery(request.url()), { ...record, phase: record.routePhase });
        }
      },
      async onTag(request, route) {
        const record = { request, ...(records.get(request) ?? observed.snapshot()) };
        tags.push(record);
        log('tag requested', record);
        if (stage === 'download' && tags.length === 1) {
          if (await holdTag.promise === 'cancel') {
            cancelled.add(request);
            await route.abort().catch(() => {});
            return false;
          }
        }
        try {
          await route.fulfill({ status: 200, contentType: 'text/javascript', body: bytes });
          record.delivered = true;
          log('tag delivered', { ...record, phase: observed.documents.get(record.document)?.phase });
        } catch {
          failures.add('TAG_DELIVERY_FAILED');
        }
        return false;
      },
      localRoute: (route, url) => {
        if (url.pathname !== heldLoadPath) return;
        loadHeld = true;
        return holdLoad.promise.then(() => route.fulfill({
          contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
        })).catch(() => {});
      },
    });
    if (other) await other.goto(exit);
    const response = await page.goto(address, { waitUntil: 'domcontentloaded' });
    assert(response?.status() === 200, 'Probe document did not return 200');
    const snapshot = () => page.evaluate(() => window.analyticsWithdrawalState?.snapshot());
    old = (await snapshot()).documentId;
    const events = (document = old) => observed.documents.get(document)?.events ?? [];
    const event = (kind, document) => events(document).find(entry => entry.kind === kind);
    const status = (...keys) => page.waitForFunction(texts =>
      texts.includes(document.querySelector('#analytics-state')?.textContent), keys.map(key => consent.status[key]));
    const tagExecuted = documentId => page.waitForFunction(id =>
      window.analyticsWithdrawalState?.documentId === id && !!window.google_tag_manager, documentId);
    const settings = () => page.locator('main [data-analytics-settings]').evaluate(button => button.click());
    const click = selector => page.locator(selector).evaluate(button => button.click());
    const pageHits = () => [...records].filter(([request]) => capture.routed.has(request))
      .map(([, record]) => record);
    const scrollHits = () => pageHits().filter(record => isHeldScroll(record, address));
    const anyScroll = () => pageHits().some(record => hitEvents(record).some(entry => entry.name === 'scroll'));
    const viewCount = () => pageHits().flatMap(hitEvents).filter(entry => entry.name === 'page_view').length;
    const cookies = async () => (await context.cookies()).filter(cookie => isAnalyticsCookie(cookie.name));
    const sendEvent = name => page.evaluate(name => {
      function gtag(..._args) { window.dataLayer.push(arguments); }
      gtag('event', name);
    }, name);
    const checkOff = async (expectQueue, key) => {
      await status(key);
      const state = await snapshot();
      check(state?.disabled === true && !state.tag && state.queue === expectQueue, 'Expected disabled flag, tag removal and queue state');
      check(state?.cookies.length === 0 && (await cookies()).length === 0, 'Analytics cookies remained after withdrawal');
      check(await page.evaluate(() => window.analyticsWithdrawalState?.integrity()), 'Native observation hooks were replaced');
    };

    if (!startup) {
      await status(action === 'expiry' ? 'undecided' : 'defaultOn');
      if (expires) {
        await settings();
        await click('[data-analytics-allow]');
        await status('granted');
      }
      if (stage === 'before') await waitForProbe(() => loadHeld, 'Load was never held before tag insertion');
      else await waitForProbe(() => tags.length > 0, 'No initial tag request was observed');
      if (stage === 'held') {
        await waitForProbe(() => viewCount() > 0, 'INCONCLUSIVE no initial page view');
        await delay(1500);
        check((await cookies()).length === expectedCookies(new URL(origin).hostname).names.length,
          'Expected active analytics cookies before withdrawal');
      }
      if (action.startsWith('restore')) {
        await page.evaluate(() => window.analyticsWithdrawalState.depart());
      }
      if (stage === 'held') {
        const crossed = await page.evaluate(() => {
          const depth = () => (scrollY + innerHeight) / document.documentElement.scrollHeight;
          const before = depth();
          scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
          return before < 0.9 && depth() > 0.9;
        });
        assert(crossed, 'INCONCLUSIVE did not cross 90% scroll depth');
        log('crossed 90% scroll depth', observed.snapshot());
        await delay(700);
        check(!anyScroll() && viewCount() === 1, 'INCONCLUSIVE scroll was not held after one page view');
      }
      await page.evaluate(options => Object.assign(window.analyticsWithdrawalState, options),
        { failReads: !!failReads, failWrites: !!failWrites });

      if (expires) {
        await page.evaluate(({ choiceKey, control }) => {
          const expires = Date.now() + 250;
          localStorage.setItem(choiceKey, JSON.stringify({ value: 'granted', expires }));
          // Register before the site's expiry timer so the phase is already marked when it runs.
          if (!control) setTimeout(() => window.analyticsWithdrawalState.cut(), expires - Date.now() - 1);
          window.dispatchEvent(new StorageEvent('storage', { key: choiceKey, storageArea: localStorage }));
        }, { choiceKey, control });
      } else if (other) {
        await other.evaluate(({ choiceKey, denial }) => localStorage.setItem(choiceKey, denial), { choiceKey, denial });
      } else if (action.startsWith('restore')) {
        await page.evaluate(({ choiceKey, denial, action }) => {
          localStorage.setItem(choiceKey, denial);
          window.analyticsWithdrawalState.cut();
          if (action === 'restore-pageshow') window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
          else document.dispatchEvent(new Event('visibilitychange'));
        }, { choiceKey, denial, action });
      } else if (action === 'gpc' || action === 'blocked-gpc') {
        await page.evaluate(() => {
          window.analyticsWithdrawalState.cut();
          window.analyticsWithdrawalState.gpc = true;
          document.dispatchEvent(new Event('visibilitychange'));
        });
      } else if (action === 'dialog' || action === 'save-off') {
        await settings();
        if (action === 'save-off') await click('[data-analytics-toggle]');
        await click(action === 'save-off' ? '[data-analytics-save]' : '[data-analytics-decline]');
      } else if (!control) await click('[data-notice-decline]');
    }

    if (control) {
      if (expires) {
        await status('defaultOn');
        check((await snapshot()).disabled === false, 'The US default stopped at grant expiry');
      }
      if (control === 'timer') await waitForProbe(() => scrollHits().length, 'INCONCLUSIVE no timer flush', 7500);
    } else {
      await waitForProbe(() => !!event('cutoff'), 'No causal cutoff was observed');
      if (stage === 'before') {
        if (!startup) {
          await status(offStatus);
          holdLoad.resolve();
        }
        await page.waitForLoadState('load');
        await delay(1700);
        await checkOff(false, offStatus);
        check(tags.length === 0 && (await snapshot()).documentId === old, 'Before-insertion withdrawal started or reloaded the tag');
        if (startup) check(policyCount === 0, 'Startup GPC requested the regional policy');
      } else {
        if (stage === 'download' && reload !== 'immediate') {
          await waitForProbe(() => !!event('tag-removed'), 'Late-delivery case did not remove the old tag');
          holdTag.resolve('deliver');
          // A removed script does not dispatch its load event on the document.
          await tagExecuted(old);
          await waitForProbe(() => tags[0]?.delivered, 'Late tag response was not delivered');
          log('late tag evaluated', observed.snapshot());
        }
        if (reload) {
          await waitForProbe(() => observed.snapshot().document !== old && observed.snapshot().phase === 'off',
            'Saved withdrawal did not reload').catch(error => failures.add(error.message));
          if (stage === 'download' && reload === 'immediate') {
            check(observed.snapshot().document !== old && !tags[0]?.delivered, 'Withdrawal did not cancel the held download');
            holdTag.resolve('cancel');
          }
          if (observed.snapshot().document !== old) await checkOff(false, 'denied');
          await delay(2000);
        } else if (allow !== 'saved') {
          if (allow === 'unsaved') {
            await settings();
            await click('[data-analytics-allow]');
            const state = await snapshot();
            check(state.status === consent.status.allowNotSaved && state.dialog && !state.checked, 'Failed Allow did not stay off and show its message');
            await sendEvent(blockedValue);
          }
          await delay(7000);
          check((await snapshot()).documentId === old, 'Withdrawal unexpectedly reloaded');
          await checkOff(true, offStatus);
        }
        if (allow) {
          // Allow in the sealed document: during the acknowledgement, or after an Allow that could not be saved.
          if (allow === 'saved') await settings();
          else await page.evaluate(() => { window.analyticsWithdrawalState.failWrites = false; });
          await click('[data-analytics-allow]');
          await waitForProbe(() => observed.snapshot().document !== old && observed.snapshot().phase === 'fresh',
            'Saved Allow did not open a fresh document');
          fresh = observed.snapshot().document;
          // Decline's own reload starts after one second: an earlier start is Allow's, however slow the response.
          const reloadStart = events().find(entry => entry.kind === 'beforeunload' && entry.trusted && entry.phase === 'off');
          if (allow === 'saved') check(reloadStart?.at >= event('allow')?.at && reloadStart.at - event('cutoff').at < 950, 'INCONCLUSIVE the reload may be the acknowledgement\'s own');
          await status('granted');
          await tagExecuted(fresh);
          const granted = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), choiceKey);
          check(granted?.value === 'granted' && granted.expires > Date.now(), 'Allow did not leave a readable grant');
          await sendEvent(newValue);
          await waitForProbe(() => pageHits().some(hit => hitEvents(hit).some(entry => entry.name === newValue)),
            'New event did not arrive after Allow');
          const expectedNames = expectedCookies(new URL(origin).hostname).names;
          check((await cookies()).map(cookie => cookie.name).sort().join() === expectedNames.slice().sort().join(),
            'Fresh Allow did not create the expected analytics cookies');
        }
      }
    }
    if (failReads && !(action === 'blocked-gpc' && stage === 'before')) {
      check(!!event('choice-read-blocked'), 'The cutoff did not observe a blocked choice read');
    }
    if (failWrites) check(!!event('choice-write-blocked'), 'The cutoff did not observe a blocked choice write');
    if (control === 'exit') check(!anyScroll(), 'INCONCLUSIVE scroll reached a route before exit');
    if (observed.snapshot().document === old || fresh) {
      log('exit requested', observed.snapshot());
      const responseAtExit = await page.goto(exit);
      assert(responseAtExit?.status() === 200 && page.url() === exit, 'Probe exit did not reach inert HTML');
      await delay(2000);
    }
    if (control) check(scrollHits().length === 1 && viewCount() === 1, 'INCONCLUSIVE control did not capture one held scroll and one view');
    else if (!fresh) check((await cookies()).length === 0, 'Analytics cookies appeared through exit');
  } catch (error) {
    failures.add(withoutQuery(error.message));
  } finally {
    holdLoad.resolve();
    holdTag.resolve('cancel');
    await context.close();
  }

  if (observed && capture) {
    const actual = withdrawalRequests(capture, observed, records, links, cancelled, failures, address);
    for (const channel of observed.uncovered) failures.add('UNCOVERED_CHANNEL ' + channel);
    const offEvents = [...observed.documents.values()].flatMap(document => document.events)
      .filter(event => event.phase === 'off');
    for (const entry of offEvents) {
      if ((['cookie-write', 'cookie-store'].includes(entry.kind) && !entry.deletion)
          || (entry.kind === 'tag-removed' && (entry.cookies.length || !entry.disabled))
          || (entry.kind === 'pagehide' && (entry.cookies?.length || entry.intact !== true))) {
        failures.add('COOKIE_CUTOFF_FAILED');
      }
    }
    check(!observed.attempts.some(entry => entry.pending && entry.phase === 'off'
      && (isCollection(new URL(entry.url)) || isGoogleCopy(new URL(entry.url)))), 'REQUEST_CAPTURE_MISMATCH missing off-phase attempt body');
    if (!control && stage === 'held') {
      const held = heldEventFailure(observed.attempts, old, address);
      if (held) failures.add(held);
      const removed = offEvents.some(entry => entry.document === old && entry.kind === 'tag-removed');
      check(removed, 'Missing old-document tag removal snapshot');
      const oldViews = actual.filter(record => record.document === old)
        .flatMap(hitEvents).filter(entry => entry.name === 'page_view');
      check(oldViews.length === 1, 'Expected one old-document page view');
      check(!actual.some(record => record.document === old && record.phase === 'before'
        && hitEvents(record).some(entry => entry.name === 'scroll')), 'INCONCLUSIVE scroll was sent before the cutoff');
    }
    if (!control) {
      const active = actual.filter(record => hitEvents(record).length);
      check(active.every(record => record.phase === 'before' || (fresh && record.document === fresh)),
        'Unexpected collection outside the eligible documents');
      check(stage === 'held' || active.length === 0, 'Collection occurred before insertion or during download');
      check(tags.length === (stage === 'before' ? 0 : fresh ? 2 : 1), 'Unexpected tag request count');
      if (fresh) {
        const freshEvents = active.filter(record => record.document === fresh).flatMap(hitEvents);
        check(freshEvents.some(entry => entry.name === newValue) && freshEvents.filter(entry => entry.name === 'page_view').length === 1,
          'Fresh document did not send the new event and a single view');
        check(freshEvents.every(entry => entry.title && entry.name !== blockedValue)
          && !active.some(record => record.document === fresh && (record.url + record.body).includes(oldValue)),
          'Old, blocked or untitled value appeared in the fresh document');
      }
    }
  }
  return { name: action + '/' + stage, failures, timeline, start,
    success: control ? 'held scroll reached the ' + control + ' route' : 'zero post-cutoff requests' };
}

async function probeWithdrawal(target, revision, bytes) {
  const browser = await launchProbe(target.hostname);
  try {
    const digest = createHash('sha256').update(bytes).digest('hex');
    console.log(revision, 'Chromium', browser.version(), new Date().toISOString(), 'withdrawal', target.origin, 'tag SHA-256', digest);
    const cases = withdrawalCases.flatMap(scenario => scenario.stages.map(stage => ({ scenario, stage })));
    let next = 0;
    let failed = false;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < cases.length) {
        const { scenario, stage } = cases[next++];
        try {
          const result = await runWithdrawal(browser, target.origin, bytes, scenario, stage);
          failed ||= result.failures.size > 0;
          const reason = [...result.failures].map(message => withoutQuery(message).replace(/\s+/g, ' ')).join('; ');
          console.log(result.name, reason ? 'FAIL' : 'PASS', reason || result.success);
          if (reason) for (const { at, text } of result.timeline.sort((a, b) => a.at - b.at)) {
            console.log('  ' + Math.round(at - result.start) + ' ms ' + text);
          }
        } catch (error) {
          failed = true;
          console.log(scenario.action + '/' + stage, 'FAIL', withoutQuery(error.message).replace(/\s+/g, ' '));
        }
      }
    }));
    return failed ? 1 : 0;
  } finally {
    await browser.close();
  }
}

async function cli(args) {
  const usage = 'Usage: check-analytics-tag.mjs --url URL --mode us-default|allow|withdrawal --revision SHA';
  let input;
  try {
    input = parseArgs({ args, tokens: true, options: {
      url: { type: 'string' }, mode: { type: 'string' }, revision: { type: 'string' },
    } });
  } catch { throw new Error(usage); }
  const { url, mode, revision } = input.values;
  assert(input.tokens.length === 3 && URL.canParse(url) && ['us-default', 'allow', 'withdrawal'].includes(mode)
    && /^[a-f0-9]{7,40}$/i.test(revision ?? ''), usage);
  const target = new URL(url);
  const production = target.origin === 'https://' + productionHost;
  const loopback = target.protocol === 'http:' && target.hostname === '127.0.0.1';
  assert((production || loopback) && target.href === target.origin + '/', usage);
  const bytes = await downloadTag();
  return mode === 'withdrawal' ? probeWithdrawal(target, revision, bytes) : probe(target, mode, revision, bytes);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await cli(process.argv.slice(2)); }
  catch (error) { console.error(withoutQuery(error.message)); process.exitCode = 1; }
}
