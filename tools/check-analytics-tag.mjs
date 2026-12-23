import assert from 'node:assert/strict';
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
  const browser = await chromium.launch({
    chromiumSandbox: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ' + hostname],
  });
  const failures = new Set();
  const hits = [];
  const readingHeaders = [];
  const cdpPosts = [];
  const requests = new Set();
  const routed = new Set();
  const loaded = new Set();
  const failedRequests = [];
  const answeredCollectionPosts = new Set();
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
    await context.routeWebSocket(/.*/, socket => {
      failures.add('EXTERNAL_REQUEST WebSocket');
      return socket.close();
    });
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
    context.on('request', request => {
      const url = new URL(request.url());
      if (!['http:', 'https:'].includes(url.protocol)) return;
      requests.add(request);
      const collect = isCollection(url);
      if (!allowed && (url.href === tagUrl || collect)) failures.add('Analytics activity before Allow');
      if (url.origin === origin || links.includes(url.href)) return;
      const hit = { url: url.href, method: request.method(), body: request.postData(), collect };
      hits.push(hit);
      readingHeaders.push(request.allHeaders().then(headers => { hit.headers = headers; }, () => {
        failures.add('REQUEST_FAILED could not read external request headers');
      }));
    });
    context.on('requestfinished', request => {
      if (request.url() === tagUrl) loaded.add(request);
    });
    context.on('requestfailed', request => failedRequests.push(request));
    await context.route(/^https?:\/\//, async route => {
      const request = route.request();
      routed.add(request);
      const url = new URL(request.url());
      const method = request.method();
      const collect = isCollection(url);
      const link = links.includes(url.href);
      if (url.href === tagUrl && method === 'GET' && request.resourceType() === 'script') {
        tags.push({ request, address: request.frame().url() });
        return route.fulfill({ status: 200, contentType: 'text/javascript', body: bytes });
      }
      if (url.href === origin + policyPath) {
        policyRequests++;
        return route.fulfill({ status: 200, contentType: policyMediaType, body: policyBodies[mode === 'us-default' ? 'US' : 'non-US'] });
      }
      if ((collect && ['GET', 'POST', 'OPTIONS'].includes(method)) || (link && ['GET', 'OPTIONS'].includes(method))) {
        const headers = { 'access-control-allow-origin': origin };
        if (method === 'OPTIONS') {
          headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
          headers['access-control-allow-headers'] = request.headers()['access-control-request-headers'] ?? '';
        }
        await route.fulfill({ status: 204, headers });
        if (collect && method === 'POST') answeredCollectionPosts.add(request);
        if (link && request.isNavigationRequest()) answers.get(url.href)?.(204);
        return;
      }
      if (url.href === exitUrl) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Probe complete</title>' });
      if (url.origin === origin && !link && url.pathname !== '/g/collect') return route.continue();
      failures.add('EXTERNAL_REQUEST ' + url.origin + url.pathname);
      return route.abort();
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
  // Chromium can report an abort before the route's fulfillment promise settles.
  for (const request of failedRequests) {
    const error = request.failure()?.errorText;
    const probeLink = request.isNavigationRequest() && links.includes(request.url());
    if (error === 'net::ERR_ABORTED' && (probeLink || answeredCollectionPosts.has(request))) continue;
    failures.add('REQUEST_FAILED ' + new URL(request.url()).pathname + ' ' + error);
  }
  for (const request of new Set([...requests, ...routed])) {
    if (requests.has(request) !== routed.has(request)) {
      failures.add(captureMismatch(request.url()));
    }
  }
  if (!policyRequests) failures.add('Missing regional policy request');
  for (const { marked, address } of pages) {
    const attempts = tags.filter(tag => tag.address === marked);
    if (attempts.length !== 1 || !loaded.has(attempts[0].request)) failures.add('Expected one successful tag load on ' + address);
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

async function cli(args) {
  const usage = 'Usage: check-analytics-tag.mjs --url URL --mode us-default|allow --revision SHA';
  let input;
  try {
    input = parseArgs({ args, tokens: true, options: {
      url: { type: 'string' }, mode: { type: 'string' }, revision: { type: 'string' },
    } });
  } catch { throw new Error(usage); }
  const { url, mode, revision } = input.values;
  assert(input.tokens.length === 3 && URL.canParse(url) && ['us-default', 'allow'].includes(mode)
    && /^[a-f0-9]{7,40}$/i.test(revision ?? ''), usage);
  const target = new URL(url);
  const production = target.origin === 'https://' + productionHost;
  const loopback = target.protocol === 'http:' && target.hostname === '127.0.0.1';
  assert((production || loopback) && target.href === target.origin + '/', usage);
  return probe(target, mode, revision, await downloadTag());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await cli(process.argv.slice(2)); }
  catch (error) { console.error(withoutQuery(error.message)); process.exitCode = 1; }
}
