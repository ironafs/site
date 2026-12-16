import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { Http2ServerResponse } from 'node:http2';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { mock, test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { allFiles, dist, read } from './lib.mjs';
import { root, temp } from '../fixtures/deploy.mjs';
import { assetInventory } from '../../tools/deploy/files.mjs';
import { identity, receipts, second } from '../fixtures/a3-redirect.mjs';
import { collectors, tagUrl as tag } from '../fixtures/analytics.mjs';

// Instrumentation exists only in a fresh child running this test file.
// The CLI cases import its real main module once, after installing doubles.
const scenario = process.argv[2] === 'shutdown-case' ? process.argv[3] : undefined;
const test = scenario ? () => {} : nodeTest;
const helper = new URL('../../tools/a3/browser.mjs', import.meta.url);
const browser = scenario?.startsWith('cli-') ? undefined : await import(helper);
const containment = 'Browser containment failed. Invoke Close under P1.';
const stage = 'https://staging.ironafs.org';
const path = '/a3-view-0123456789abcdef/';
const key = randomBytes(32).toString('hex');
const old = randomBytes(32).toString('hex');
const gate = 'x-ironafs-staging';
const body = Buffer.from('candidate');
const failure = error => error.message === 'Browser observation incomplete';

test('the npm test job installs the locked Chromium before running the fixture', () => {
  const yaml = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  const job = yaml.split('\n  test:\n')[1].split(/\n  \w+:\n/)[0];
  assert.match(job, /run: npm ci\n[\s\S]*run: npx playwright install --with-deps chromium\n[\s\S]*run: npm test\n/);
});

test('ephemeral TLS certificates match their pins and are distinct across listeners', () => {
  const a = identity();
  const b = identity();
  const certificate = new X509Certificate(a.cert);
  assert.ok(certificate.checkPrivateKey(a.key));
  assert.ok(certificate.verify(certificate.publicKey));
  assert.notEqual(a.pin, b.pin);
});

for (const path of ['scratch', 'scratch/a3']) {
  test('checked assets reject a symlink at ' + path, t => {
    const repo = temp(t);
    const assets = join(repo, 'scratch/a3/candidate/assets');
    const inventory = join(repo, 'scratch/a3/inventory');
    mkdirSync(assets, { recursive: true });
    mkdirSync(inventory);
    writeFileSync(join(assets, '404.html'), body);
    writeFileSync(join(assets, '_headers'), '');
    writeFileSync(join(inventory, 'inventory.json'), JSON.stringify(assetInventory(assets)));
    assert.ok(browser.checkedAssets(repo).candidate.equals(body));
    const dir = join(repo, path);
    const moved = join(repo, 'moved');
    renameSync(dir, moved);
    symlinkSync(moved, dir, 'dir');
    assert.throws(() => browser.checkedAssets(repo), failure);
  });
}

test('recording, proxy inheritance, service workers and crash reporting stay off, only analytics is visible', () => {
  for (const mode of ['analytics', 'cookies', 'misses', 'fixture']) {
    const { launch, context } = browser.browserOptions(mode, root);
    assert.equal(launch.channel, 'chromium');
    assert.equal(launch.headless, mode !== 'analytics');
    assert.equal(context.serviceWorkers, 'block');
    assert.equal(context.javaScriptEnabled, mode !== 'misses');
    assert.equal(context.acceptDownloads, false);
    assert.ok(!context.recordHar && !context.recordVideo && !context.ignoreHTTPSErrors && !context.extraHTTPHeaders);
    assert.ok(!launch.tracesDir && !launch.logger && !launch.proxy);
    for (const flag of ['--no-proxy-server', '--disable-quic', '--disable-background-networking',
      '--disable-crash-reporter', '--disable-breakpad', '--disable-crashpad', '--disable-logging']) {
      assert.ok(launch.args.includes(flag), flag);
    }
    assert.ok(launch.ignoreDefaultArgs.includes('--disable-popup-blocking'));
    assert.ok(launch.args.every(arg => !/ignore-certificate|net-log|enable-logging/.test(arg)));
    assert.ok(Object.keys(launch.env).every(name => ['HOME', 'PATH', 'TMPDIR', 'DISPLAY', 'XAUTHORITY'].includes(name)));
  }
});

// A session double supplies CDP events independently, including wire evidence
// that contradicts the method requested in Fetch.continueRequest.
async function session(mode = 'fixture', fail = '') {
  const cdp = new EventEmitter();
  const calls = [];
  cdp.send = async (method, params) => {
    if (method === fail) throw { message: old };
    calls.push({ method, params });
  };
  const state = await browser.installGate(cdp, { mode, gate: key, frameId: 'main', path, candidate: body });
  let n = 0;
  const pause = async (url, { type = 'Document', frameId = 'main', headers = {}, ...patch } = {}) => {
    const requestId = String(++n);
    const request = { url, method: 'GET', headers, ...patch };
    cdp.emit('Fetch.requestPaused', { request, requestId, networkId: requestId, frameId, resourceType: type });
    await new Promise(resolve => setImmediate(resolve));
    const sent = calls.find(call => call.params?.requestId === requestId);
    return { id: requestId, method: sent?.method, ...sent?.params };
  };
  const wire = (id, headers = {}) => cdp.emit('Network.requestWillBeSentExtraInfo', { requestId: id, headers });
  const finish = (id, status = 200, complete = true) => {
    cdp.emit('Network.responseReceived', { requestId: id, response: { status } });
    if (complete) cdp.emit('Network.loadingFinished', { requestId: id });
  };
  return { cdp, state, calls, pause, wire, finish };
}

test('catch-all interception replaces inherited mixed-case fields on every hop and on subresources', async () => {
  const { pause, calls, state } = await session();
  const fetch = calls.find(call => call.method === 'Fetch.enable');
  assert.deepEqual(fetch.params.patterns, [{ urlPattern: '*', requestStage: 'Request' }]);
  assert.equal(calls.find(call => call.method === 'Target.setAutoAttach').params.waitForDebuggerOnStart, true);
  for (const url of [stage, stage + '/again', second, stage + '/image', second + '/end']) {
    const request = await pause(url, { type: url.endsWith('image') ? 'Image' : 'Document',
      headers: { 'X-IronAFS-staging': old, 'x-ironafs-STAGING': key } });
    assert.equal(request.method, 'Fetch.continueRequest');
    const fields = request.headers.filter(field => field.name.toLowerCase() === gate);
    assert.equal(fields.length, url.startsWith(stage) ? 1 : 0);
    assert.ok(fields.every(field => field.value === key));
    if (url.startsWith(second)) assert.ok(!JSON.stringify(request).includes(key));
  }
  state.check();
});

for (const [name, url, patch] of [
  ['lookalike', stage + '.invalid/'], ['alternate port', stage + ':8443/'],
  ['downgrade', 'http://staging.ironafs.org/'], ['userinfo', 'https://a@staging.ironafs.org/'],
  ['malformed', 'https:///staging.ironafs.org/'], ['URL', second + '/' + key], ['fragment', second, { urlFragment: '#' + key }],
  ['header', second, { headers: { cookie: old } }], ['body', second, { postData: key, method: 'POST' }],
  ['body entries', second, { postDataEntries: [{ bytes: Buffer.from(old).toString('base64') }] }],
  ['incomplete body', second, { hasPostData: true }], ['frame', stage, { frameId: 'other' }],
  ['worker', stage, { type: 'Worker' }], ['socket', 'wss://staging.ironafs.org/'],
]) {
  test('denies ' + name + ' before transmission', async () => {
    const { pause, state } = await session();
    assert.equal((await pause(url, patch)).method, 'Fetch.failRequest');
    assert.throws(state.check, failure);
  });
}

test('failed interception, continuation and new targets invalidate coverage', async () => {
  await assert.rejects(session('fixture', 'Fetch.enable'), failure);
  const broken = await session('fixture', 'Fetch.continueRequest');
  await broken.pause(stage);
  assert.throws(broken.state.check, failure);
  for (const type of ['worker', 'shared_worker', 'service_worker', 'page', 'iframe']) {
    const { state, cdp } = await session();
    cdp.emit('Target.attachedToTarget', { targetInfo: { type, targetId: 'child' }, waitingForDebugger: true });
    assert.throws(state.check, failure);
  }
});

test('a second receipt, distinct pauses, completed final response and absence of carry-over are all required', () => {
  for (const fault of ['none', 'no second', 'no first', 'wrong', 'duplicate', 'field', 'value', 'pause', 'response']) {
    const proof = receipts(key);
    if (fault !== 'no first') proof.receive(0, ['X-IRONAFS-staging', fault === 'wrong' ? old : key,
      ...(fault === 'duplicate' ? [gate, key] : [])], '/');
    if (fault !== 'no second') proof.receive(1, fault === 'field' ? [gate, old] : ['other', fault === 'value' ? key : 'clean'], '/');
    const prove = () => proof.prove(fault === 'pause' ? [1, 0] : [1, 1], fault !== 'response');
    if (fault === 'none') assert.deepEqual(prove(), { first: 1, second: 1, intercepted: 2, clean: true, complete: true });
    else assert.throws(prove, /Redirect proof incomplete/);
  }
});

for (const hop of [0, 1]) {
  for (const [where, target] of [['path', '/' + key], ['query', '/?id=' + old.toUpperCase()]]) {
    test('redirect receipt rejects a reflected key in the ' + where + ' on hop ' + (hop + 1), () => {
      const proof = receipts(key);
      proof.receive(0, [gate, key], hop === 0 ? target : '/');
      proof.receive(1, [], hop === 1 ? target : '/');
      assert.throws(() => proof.prove([1, 1], true), /Redirect proof incomplete/);
    });
  }
}

test('a fresh fixture failure or unknown mode cannot prompt for a live key', async () => {
  let asked = false;
  const stop = async () => { throw { message: key }; };
  for (const mode of ['cookies', 'misses', 'analytics', 'unknown']) {
    await assert.rejects(browser.gated([mode], stop, () => { asked = true; }), failure);
  }
  assert.equal(asked, false);
});

test('every live mode waits for a new successful fixture before the prompt', async () => {
  const calls = [];
  const proof = async () => {
    calls.push('fixture');
    return { first: 1, second: 1, intercepted: 2, complete: true, clean: true };
  };
  const prompt = mode => calls.push(mode);
  for (const mode of ['cookies', 'misses', 'analytics']) await browser.gated([mode], proof, prompt);
  assert.deepEqual(calls, ['fixture', 'cookies', 'fixture', 'misses', 'fixture', 'analytics']);
  await assert.rejects(browser.gated(['cookies'], async () => ({ ...await proof(), clean: false }), prompt), failure);
  assert.equal(calls.at(-1), 'fixture');
});

test('M7 aborts subresources, flags any policy attempt and never forwards it', async () => {
  const { pause, state } = await session('misses');
  assert.equal((await pause(stage + '/x.js', { type: 'Script' })).method, 'Fetch.failRequest');
  state.check();
  assert.equal((await pause(stage + '/privacy/analytics-policy', { type: 'Image' })).method, 'Fetch.failRequest');
  assert.throws(state.check, failure);
});

test('M7 waits for an announced favicon to pause and its abort to finish', async () => {
  const { cdp, state, pause } = await session('misses');
  const url = stage + '/favicon.ico';
  cdp.emit('Network.requestWillBeSent', { requestId: '1', request: { url } });
  const abort = Promise.withResolvers();
  const send = cdp.send;
  cdp.send = async (method, params) => {
    await send(method, params);
    if (method === 'Fetch.failRequest') await abort.promise;
  };
  let outcome = 'waiting';
  const batch = state.settled().then(() => { outcome = 'passed'; }, () => { outcome = 'failed'; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, 'waiting');
  assert.equal((await pause(url, { type: 'Other' })).method, 'Fetch.failRequest');
  assert.equal(outcome, 'waiting');
  abort.resolve();
  await batch;
  assert.equal(outcome, 'passed');
  assert.equal(state.transmitted, 0);
});

test('M7 refuses a policy attempt that pauses during the coverage check', async () => {
  const { cdp, state, pause } = await session('misses');
  const url = stage + '/privacy/analytics-policy';
  cdp.emit('Network.requestWillBeSent', { requestId: '1', request: { url } });
  const batch = assert.rejects(state.settled(), failure);
  assert.equal((await pause(url, { type: 'Image' })).method, 'Fetch.failRequest');
  await batch;
  assert.equal(state.transmitted, 0);
});

for (const fault of ['none', 'wrong method', 'missing method', 'metadata', 'status', 'body', 'incomplete', 'extra request']) {
  test('M7 compares transmitted HEAD and navigation evidence for ' + fault, async () => {
    const { state, pause, wire, finish } = await session('misses');
    state.navigation = { url: stage + '/absent/', method: 'HEAD' };
    const sent = await pause(state.navigation.url);
    assert.equal(sent.method, 'HEAD');
    const headers = { ':method': fault === 'wrong method' ? 'GET' : 'HEAD', [gate]: key,
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': fault === 'metadata' ? 'image' : 'document' };
    if (fault === 'missing method') delete headers[':method'];
    wire(sent.id, headers);
    if (fault === 'extra request') wire('extra', headers);
    finish(sent.id, fault === 'status' ? 200 : 404, fault !== 'incomplete');
    const verify = () => state.miss(fault === 'body' ? body : Buffer.alloc(0));
    if (fault === 'none') verify();
    else assert.throws(verify, failure);
  });
}

test('M7 leaves GET intact and compares the candidate bytes', async () => {
  const { state, pause, wire, finish } = await session('misses');
  state.navigation = { url: stage + '/missing/', method: 'GET' };
  const sent = await pause(state.navigation.url);
  assert.equal(sent.method, 'Fetch.continueRequest');
  wire(sent.id, { ':method': 'GET', [gate]: key, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
  finish(sent.id, 404);
  assert.throws(() => state.miss(Buffer.from('different')), failure);
});

for (const fault of ['error page', 'normal finish', 'wrong loader', 'wrong frame', 'wrong hop',
  'wrong URL', 'status', 'body', 'no body proof', 'data', 'cancelled', 'transport', 'other navigation error']) {
  test('M7 checks HEAD before Chromium renders a 404 for ' + fault, async () => {
    const { cdp, state, pause, wire, finish } = await session('misses');
    const url = stage + '/absent/';
    state.navigation = { url, method: 'HEAD' };
    const renderError = 'net::ERR_HTTP_RESPONSE_CODE_FAILURE';
    const send = cdp.send;
    let reads = 0;
    cdp.send = async (method, params) => {
      if (method === 'Fetch.getResponseBody') {
        reads++;
        if (fault === 'no body proof') throw new Error('Unavailable');
        return { body: fault === 'body' ? 'eA==' : '', base64Encoded: true };
      }
      if (method !== 'Page.navigate') return send(method, params);
      assert.equal(params.url, url);
      const { id } = await pause(url);
      wire(id, { ':method': 'HEAD', [gate]: key, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
      cdp.emit('Fetch.requestPaused', {
        requestId: fault === 'wrong hop' ? 'other' : id, networkId: id, frameId: 'main', resourceType: 'Document',
        request: { url: fault === 'wrong URL' ? stage + '/' : url, method: 'HEAD' },
        responseStatusCode: fault === 'status' ? 200 : 404, responseHeaders: [],
      });
      await new Promise(resolve => setImmediate(resolve));
      const normal = fault === 'normal finish';
      finish(id, 404, normal);
      if (fault === 'data') cdp.emit('Network.dataReceived', { requestId: id, dataLength: 1 });
      if (!normal) cdp.emit('Network.loadingFailed', {
        requestId: id, errorText: fault === 'transport' ? 'net::ERR_CONNECTION_RESET' : renderError,
        canceled: fault === 'cancelled',
      });
      return {
        loaderId: fault === 'wrong loader' ? 'other' : id, frameId: fault === 'wrong frame' ? 'other' : 'main',
        errorText: normal ? undefined : fault === 'other navigation error' ? 'net::ERR_ABORTED' : renderError,
      };
    };
    if (fault === 'error page' || fault === 'normal finish') {
      await state.navigateHead();
      assert.equal(reads, 1);
      assert.equal(state.transmitted, 1);
    } else await assert.rejects(state.navigateHead(), failure);
  });
}

test('only the exact local tag is fulfilled after Allow, no Google traffic in cookie mode', async () => {
  const { state, pause } = await session('cookies');
  state.allowed = true;
  assert.equal((await pause(tag, { type: 'Script' })).method, 'Fetch.fulfillRequest');
  assert.equal((await pause(tag + '&extra=1', { type: 'Script' })).method, 'Fetch.failRequest');
  assert.throws(state.check, failure);
});

const settings = { cookie_prefix: 'ironafs_nonprod', cookie_domain: 'none', cookie_path: '/', cookie_expires: 2592000, cookie_update: false };
test('both queued commands must independently specify the staging cookie settings', () => {
  const commands = [['set', settings], ['config', 'G-RZM2LM714L', settings]];
  assert.ok(browser.cookieSettings(commands));
  for (const field of Object.keys(settings)) {
    for (const index of [0, 1]) {
      const changed = structuredClone(commands);
      changed[index][index + 1] = { ...settings, [field]: 'wrong' };
      assert.ok(!browser.cookieSettings(changed));
    }
  }
  assert.ok(!browser.cookieSettings([commands[0]]));
  assert.ok(!browser.cookieSettings([commands[1]]));
});

test('cookie comparisons distinguish dotted Domain, host-only, lost, changed and unexpected cookies', () => {
  const expected = [
    { name: 'ironafs_ga', domain: 'www.ironafs.org', value: 'production', path: '/' },
    { name: 'ironafs_ga_RZM2LM714L', domain: '.ironafs.org', value: 'parent', path: '/' },
  ];
  assert.ok(browser.sameJar(expected.toReversed(), expected));
  for (const change of [{ domain: '.www.ironafs.org' }, { value: 'changed' }, { path: '/x' }, { name: '_ga' }]) {
    assert.ok(!browser.sameJar([{ ...expected[0], ...change }, expected[1]], expected));
  }
  assert.ok(!browser.sameJar(expected.slice(1), expected));
  assert.ok(!browser.sameJar([...expected, expected[0]], expected));
});

for (const [reason, url, allowed = true, headers = {}] of [
  ['early tag', tag, false], ['early collection', collectors[0] + '/g/collect', false],
  ['wrong destination', second + '/g/collect'], ['staging lookalike', stage + '.invalid/'],
  ['alternate port', 'https://www.google-analytics.com:8443/g/collect'],
  ['collector lookalike', 'https://www.google-analytics.com.invalid/g/collect'],
  ['downgrade', 'http://www.google-analytics.com/g/collect'],
  ['collection at tag origin', new URL(tag).origin + '/g/collect'],
  ['reflected header', collectors[0] + '/g/collect', true, { 'X-Other': key }],
]) {
  test('analytics blocks ' + reason, async () => {
    const { state, pause } = await session('analytics');
    state.allowed = allowed;
    const request = url === tag ? { type: 'Script' } : { type: 'Ping', method: 'POST', headers };
    assert.equal((await pause(url, request)).method, 'Fetch.failRequest');
    assert.throws(state.check, failure);
  });
}

const view = 'en=page_view&tid=G-RZM2LM714L&dl=' + encodeURIComponent(stage + path);
for (const fault of ['none', 'GET', 'stream', 'event', 'location', 'duplicate', 'no tag', 'failed tag',
  'incomplete', 'failed send', 'gate field', 'key value', 'queued only']) {
  test('analytics delivery proof for ' + fault, async () => {
    const { state, pause, wire, finish } = await session('analytics');
    state.allowed = true;
    if (fault !== 'no tag') {
      const script = await pause(tag, { type: 'Script' });
      wire(script.id);
      finish(script.id, fault === 'failed tag' ? 500 : 200);
    }
    if (fault !== 'queued only') {
      const query = view.replace('714L', fault === 'stream' ? '714X' : '714L')
        .replace('page_view', fault === 'event' ? 'scroll' : 'page_view') +
        (fault === 'location' ? 'x' : fault === 'duplicate' ? '&en=page_view' : '');
      const get = fault === 'GET';
      const sent = await pause(collectors[Number(get)] + '/g/collect?' + (get ? query : 'v=2'),
        get ? { type: 'Image' } : { type: 'Ping', method: 'POST', postData: query });
      wire(sent.id, fault === 'gate field' ? { [gate]: 'bad' } : fault === 'key value' ? { Other: key } : {});
      finish(sent.id, fault === 'failed send' ? 503 : 204, fault !== 'incomplete');
    }
    if (['none', 'GET'].includes(fault)) {
      const proof = state.analytics();
      assert.equal(proof.status, 204);
      assert.ok(proof.event === 'page_view' && proof.path === path && proof.headerAbsent && proof.stream && proof.origin);
      assert.ok(!JSON.stringify(proof).includes(key));
    } else assert.throws(state.analytics, failure);
  });
}

test('Chromium completes the two-server TLS redirect with independent interception', async () => {
  const result = await browser.browserCommand(['fixture']);
  assert.deepEqual(result, { first: 1, second: 1, intercepted: 2, clean: true, complete: true });
});

function receive(req, keyed) {
  const values = req.rawHeaders.filter((_, i) => i % 2 && req.rawHeaders[i - 1].toLowerCase() === gate);
  return keyed ? values.length === 1 && /^[0-9a-f]{64}$/.test(values[0]) :
    !values.length && !req.rawHeaders.some(field => /[0-9a-f]{64}/i.test(field));
}

test('Chromium rechecks a same-origin and cross-origin chain, then loads a staging subresource', async () => {
  const visits = [];
  const route = (req, res) => {
    visits.push([req.url, receive(req, req.url !== '/end')]);
    if (req.url === '/') return res.writeHead(302, { location: '/again' }).end();
    if (req.url === '/again') return res.writeHead(307, { location: second + '/end' }).end();
    if (req.url === '/end') return res.writeHead(200, { 'content-type': 'text/html' })
      .end('<link rel="icon" href="data:,"><img src="' + stage + '/image">');
    res.writeHead(200).end();
  };
  await browser.synthetic('fixture', { [stage]: route, [second]: route });
  assert.deepEqual(visits, [['/', true], ['/again', true], ['/end', true], ['/image', true]]);
});

test('Chromium rejects a chain that never reaches the second listener', async () => {
  let visited = 0;
  await assert.rejects(browser.synthetic('fixture', {
    [stage]: (_, res) => { visited++; res.writeHead(302, { location: second + ':8443/' }).end(); },
    [second]: (_, res) => { visited++; res.end(); },
  }), failure);
  assert.equal(visited, 1);
});

test('Chromium never transmits an unhandled worker request', async t => {
  await isolated(t, 'immediate');
  if (process.platform === 'linux') await isolated(t, 'worker');
});

test('Chromium M7 server receives forty unique keyed navigations, no script, policy or subresource', async () => {
  const paths = new Set();
  const counts = {};
  let ok = true;
  const candidate = Buffer.from('<script>fetch("/privacy/analytics-policy")</script><img src="/extra">');
  const result = await browser.synthetic('misses', {
    [stage]: (req, res) => {
      ok &&= receive(req, true) && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
      paths.add(req.url);
      const name = req.method + (req.url.startsWith('/_astro/') ? 'Asset' : 'Page');
      counts[name] = (counts[name] ?? 0) + 1;
      res.writeHead(404, { 'content-type': 'text/html' }).end(req.method === 'HEAD' ? '' : candidate);
    },
  }, { candidate });
  assert.ok(ok);
  assert.equal(paths.size, 40);
  assert.deepEqual(counts, { GETPage: 10, GETAsset: 10, HEADPage: 10, HEADAsset: 10 });
  assert.equal(result.transmitted, 40);
  assert.equal(result.policy, 0);
});

test('Chromium M7 flags an incidental policy load even with JavaScript disabled', async () => {
  let visits = 0;
  const candidate = Buffer.from('<img src="/privacy/analytics-policy">');
  await assert.rejects(browser.synthetic('misses', {
    [stage]: (_, res) => { visits++; res.writeHead(404, { 'content-type': 'text/html' }).end(candidate); },
  }, { candidate }), failure);
  assert.equal(visits, 1);
});

// Serve the real built consent UI and local static files under the fixture's
// staging authority. Only the fake tag and collection server see a test view.
function site(change = {}) {
  const files = new Set(allFiles());
  const seen = { clean: true, policy: 0, privacy: 0 };
  const serve = (req, res) => {
    seen.clean &&= receive(req, true);
    if (req.url === '/privacy/analytics-policy') {
      seen.policy++;
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{"mode":"opt-in"}');
    }
    const privacy = req.url === '/privacy/';
    if (privacy) seen.privacy++;
    if (privacy && seen.privacy === change.load) {
      const script = '<script>document.addEventListener("DOMContentLoaded", () => {' + change.script + '})</script>';
      return res.writeHead(200, { 'content-type': 'text/html' }).end(read('privacy/index.html').replace('</head>', script + '</head>'));
    }
    const file = privacy ? 'privacy/index.html' : req.url.slice(1);
    const type = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2' }[extname(file)];
    if (files.has(file)) res.writeHead(200, { 'content-type': type ?? 'application/octet-stream' }).end(readFileSync(join(dist, file)));
    else res.writeHead(404, { 'content-type': 'text/html' }).end(read('404.html'));
  };
  return { seen, serve };
}

test('Chromium verifies cookie seeds, disclosure, mock writes, saved grant, reload and denial in the whole jar', async () => {
  const { serve, seen } = site();
  const proof = await browser.synthetic('cookies', { [stage]: serve });
  assert.ok(seen.clean && seen.policy === 1 && seen.privacy === 3);
  assert.ok(proof.disclosure && proof.survived && proof.settings);
  assert.deepEqual(proof.checkpoints.map(row => row.staging), [2, 0, 2, 5, 3, 5, 0]);
  assert.ok(proof.checkpoints.every(row => row.production === 1 && row.domain === 12));
});

for (const fault of ['none', 'fetch', 'stream', 'event', 'location', 'transport', 'status']) {
  test('Chromium uses the loopback tag and collection servers for ' + fault, async () => {
    const { serve, seen } = site();
    let tags = 0;
    let sends = 0;
    const url = collectors[0] + '/g/collect?tid=' + (fault === 'stream' ? 'G-WRONG' : 'G-RZM2LM714L');
    // Chromium can cancel an opaque fetch after the headers of an empty
    // response. Exercise a completed 204 beacon and a fetch with a body.
    const script = [
      'const where = location.origin + location.pathname' + (fault === 'location' ? ' + "wrong"' : '') + ';',
      'const body = "en=' + (fault === 'event' ? 'scroll' : 'page_view') + '&dl=" + encodeURIComponent(where);',
      fault === 'fetch' ? 'fetch("' + url + '", { method: "POST", mode: "no-cors", body });' :
        'navigator.sendBeacon("' + url + '", body);',
    ].join('\n');
    const run = browser.synthetic('analytics', {
      [stage]: serve,
      [new URL(tag).origin]: (req, res) => {
        tags++;
        seen.clean &&= receive(req, false);
        res.writeHead(200, { 'content-type': 'text/javascript' }).end(script);
      },
      [collectors[0]]: (req, res) => {
        sends++;
        seen.clean &&= receive(req, false) && req.method === 'POST';
        if (fault === 'transport') return res.destroy();
        if (fault === 'fetch') return res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
        res.writeHead(fault === 'status' ? 500 : 204).end();
      },
    }, { candidate: Buffer.from(read('404.html')) });
    if (fault === 'none') assert.equal((await run).status, 204);
    else if (fault === 'fetch') assert.equal((await run).status, 200);
    else await assert.rejects(run, failure);
    assert.ok(seen.clean && seen.policy === 1);
    assert.equal(tags, 1);
    assert.equal(sends, 1);
  });
}

test('a body read uses only the completed network id and cannot load the URL again', async () => {
  const { state, pause, wire, finish, cdp } = await session('misses');
  state.navigation = { url: stage + '/absent/', method: 'HEAD' };
  const request = await pause(state.navigation.url);
  wire(request.id, { ':method': 'HEAD', [gate]: key, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
  finish(request.id, 404);
  const calls = [];
  cdp.send = async (method, params) => {
    calls.push([method, params.requestId]);
    return { body: '', base64Encoded: false };
  };
  state.miss(await state.body(state.navigation.url));
  assert.deepEqual(calls, [['Network.getResponseBody', request.id]]);
});

for (const mode of ['misses', 'cookies']) {
  test(mode + ' waits for the matching CDP completion even after Playwright finishes', async () => {
    const { state, pause, wire, finish, cdp } = await session(mode);
    const head = mode === 'misses';
    const url = stage + (head ? '/absent/' : '/privacy/analytics-policy');
    if (head) state.navigation = { url, method: 'HEAD' };
    const { id } = await pause(url, { type: head ? 'Document' : 'Fetch' });
    wire(id, { [gate]: key, ':method': head ? 'HEAD' : 'GET',
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
    finish(id, head ? 404 : 200, false);
    const reads = [];
    cdp.send = async (method, params) => {
      reads.push([method, params.requestId]);
      return { body: head ? '' : '{"mode":"opt-in"}', base64Encoded: false };
    };
    const pending = state.body(url);
    cdp.emit('Network.loadingFinished', { requestId: 'unrelated' });
    assert.deepEqual(reads, []);
    cdp.emit('Network.loadingFinished', { requestId: id });
    const bytes = await pending;
    assert.deepEqual(reads, [['Network.getResponseBody', id]]);
    if (head) state.miss(bytes);
    else assert.ok(bytes.equals(Buffer.from('{"mode":"opt-in"}')));
  });
}

test('failed loading precludes a body read even with a successful status', async () => {
  const { state, pause, wire, finish, cdp, calls } = await session('cookies');
  const url = stage + '/privacy/analytics-policy';
  const { id } = await pause(url, { type: 'Fetch' });
  wire(id, { [gate]: key });
  finish(id, 200, false);
  const pending = state.body(url);
  cdp.emit('Network.loadingFailed', { requestId: id });
  await assert.rejects(pending, failure);
  assert.ok(!calls.some(call => call.method === 'Network.getResponseBody'));
});

test('response interception refuses reflected fields and a redirect downgrade before following', async () => {
  for (const [name, value] of [['Location', 'http://second.invalid/'], ['Location', '/' + key],
    ['Set-Cookie', 'x=' + old], ['Location', 'https://a@second.invalid/']]) {
    const { cdp, pause, state, calls } = await session();
    const { id } = await pause(stage + '/');
    cdp.emit('Fetch.requestPaused', { requestId: id, networkId: id, request: { url: stage + '/' },
      responseStatusCode: 302, responseHeaders: [{ name, value }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.throws(state.check, failure);
    assert.equal(calls.at(-1).method, 'Fetch.failRequest');
  }
});

test('post body cannot be hidden in an empty entry list, denied channels cannot report success', async () => {
  const { pause } = await session();
  const sent = await pause(second, { method: 'POST', hasPostData: true, postDataEntries: [] });
  assert.equal(sent.method, 'Fetch.failRequest');
});

test('a missing wire receipt or different response URL cannot confirm the observed view', async () => {
  for (const issue of ['missing', 'changed']) {
    const { state, pause, wire, finish, cdp } = await session('analytics');
    state.allowed = true;
    const script = await pause(tag, { type: 'Script' });
    wire(script.id);
    finish(script.id);
    const sent = await pause(collectors[0] + '/g/collect?' + view, { type: 'Fetch' });
    if (issue === 'changed') wire(sent.id);
    cdp.emit('Network.responseReceived', { requestId: sent.id, response: { status: 204,
      url: issue === 'changed' ? second + '/' : collectors[0] + '/g/collect?' + view } });
    cdp.emit('Network.loadingFinished', { requestId: sent.id });
    assert.throws(state.analytics, failure);
  }
});

test('a missing pause or missing wire evidence invalidates a completed batch', async () => {
  for (const fault of ['no pause', 'no wire']) {
    const { state, cdp, pause, finish } = await session('cookies');
    const url = stage + '/resource';
    cdp.emit('Network.requestWillBeSent', { requestId: '1', request: { url } });
    if (fault === 'no wire') await pause(url, { type: 'Image' });
    finish('1');
    await assert.rejects(state.settled(), failure);
  }
});

test('a collection request before the tag cannot be credited retroactively', async () => {
  const { state, pause, wire, finish } = await session('analytics');
  state.allowed = true;
  for (const [url, type] of [[collectors[0] + '/g/collect?' + view, 'Ping'], [tag, 'Script']]) {
    const sent = await pause(url, { type });
    wire(sent.id);
    finish(sent.id);
  }
  assert.throws(state.analytics, failure);
});

test('the tag mock derives both writes and preserves existing values on reload', async () => {
  const { state, pause } = await session('cookies');
  state.allowed = true;
  const sent = await pause(tag, { type: 'Script' });
  const writes = [];
  const source = Buffer.from(sent.body, 'base64').toString();
  const window = { dataLayer: [['set', settings], ['config', 'G-RZM2LM714L', settings]] };
  const document = {
    get cookie() { return writes.map(line => line.split(';')[0]).join('; '); },
    set cookie(value) { writes.push(value); },
  };
  const execute = Function('window', 'document', source);
  execute(window, document);
  execute(window, document);
  assert.deepEqual(writes, [
    'ironafs_nonprod_ga=mock; Path=/; Max-Age=2592000',
    'ironafs_nonprod_ga_RZM2LM714L=mock; Path=/; Max-Age=2592000',
  ]);
  window.dataLayer[0][1] = { ...settings, cookie_prefix: 'different' };
  window.dataLayer[1][2] = { ...settings, cookie_update: true, cookie_domain: 'auto' };
  execute(window, document);
  assert.deepEqual(writes.slice(2), [
    'different_ga=mock; Path=/; Max-Age=2592000',
    'ironafs_nonprod_ga_RZM2LM714L=mock; Path=/; Max-Age=2592000; Domain=ironafs.org',
  ]);
});

for (const [fault, load, script] of [
  ['changed parent seed', 1, 'document.cookie = "ironafs_ga=changed; Domain=ironafs.org; Path=/"'],
  ['uncleared legacy name', 1, 'document.cookie = "_ga=unexpected; Path=/"; Object.defineProperty(document, "cookie", {get: () => ""})'],
  ['wrong disclosure', 1, 'document.querySelector("dialog tbody th code").textContent = "other"'],
  ['lost saved grant cookie', 2, 'document.cookie = "_ga_other=; Path=/; Max-Age=0"'],
  ['incomplete denial', 3, 'document.cookie = "ironafs_ga=unexpected; Path=/"; Object.defineProperty(document, "cookie", {get: () => ""})'],
]) {
  test('Chromium rejects ' + fault + ' at the expected cookie checkpoint', async () => {
    const { serve, seen } = site({ load, script });
    await assert.rejects(browser.synthetic('cookies', { [stage]: serve }), failure);
    assert.ok(seen.clean && seen.policy === 1);
    assert.equal(seen.privacy, load);
  });
}

// Only counts, booleans and known labels cross the process boundary.
async function isolated(t, name, code = 0) {
  const directory = temp(t);
  const result = await new Promise(resolve => {
    execFile(process.execPath, [fileURLToPath(import.meta.url), 'shutdown-case', name], {
      env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory,
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ??
          join(process.env.HOME, process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'ms-playwright') },
      timeout: 60_000,
    }, (error, stdout, stderr) => resolve({
      code: error ? error.code : 0, empty: !stdout,
      label: stderr === (code === 2 ? containment + '\n' : code === 1 ? 'Browser observation incomplete\n' : ''),
      failed: /^check [0-9]+\n$/.test(stderr) ? Number(stderr.slice(6)) : 0,
    }));
  });
  assert.deepEqual(result, { code, empty: true, label: true, failed: 0 }, name);
}

test('Chromium cancels a held default icon before disposal', { skip: process.platform !== 'linux' },
  t => isolated(t, 'signal'));

test('live entry points cannot select the adapter', async () => {
  const traps = {
    get adapter() { assert.fail(); }, get factory() { assert.fail(); }, get deadline() { assert.fail(); },
  };
  await assert.rejects(browser.browserCommand(['fixture', '--adapter']), failure);
  const proof = await browser.browserCommand(['fixture'], traps);
  assert.deepEqual(proof, { first: 1, second: 1, intercepted: 2, clean: true, complete: true });
  const result = await browser.synthetic('fixture', {
    [stage]: (_, res) => res.writeHead(302, { location: second + '/' }).end(),
    [second]: (_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="icon" href="data:,">done'),
  }, traps, traps);
  assert.deepEqual(result, { pauses: [1, 1], complete: true });
  const source = readFileSync(helper, 'utf8');
  assert.doesNotMatch(source, /node:test|\.test\.mjs|export .*function visit\(|\badapter\b|\bfactory\b/i);
  assert.equal((source.match(/\bvisit\(/g) ?? []).length, 4);
});

function wrap(object, name, intercept) {
  const original = object[name].bind(object);
  mock.method(object, name, (...args) => intercept(original, ...args));
}

function until(promise) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Missing fixture event')), 5000);
  })]).finally(() => clearTimeout(timer));
}

function instrument(chromium, hooks) {
  const counts = { kills: 0, deaths: 0, closes: 0, contexts: 0, browsers: 0, detaches: 0, stops: 0 };
  wrap(chromium, 'launch', async (launch, options) => {
    const client = await launch(options);
    const bp = client._connection.toImpl(client).options.browserProcess;
    bp.process.on('exit', (code, signal) => { if (code === null && signal === 'SIGKILL') counts.deaths++; });
    bp.process.on('close', () => { counts.closes++; });
    wrap(bp, 'kill', kill => { counts.kills++; return kill(); });
    let session;
    let disposing = false;
    const dispose = async (name, close, ...args) => {
      counts[name]++;
      if (!disposing) {
        disposing = true;
        await hooks.dispose?.(session);
      }
      return close(...args);
    };
    wrap(client, 'close', (...args) => dispose('browsers', ...args));
    wrap(client, 'newContext', async (create, options) => {
      const context = await create(options);
      wrap(context, 'close', (...args) => dispose('contexts', ...args));
      wrap(context, 'exposeBinding', (expose, name, callback) => expose(name, (...args) => {
        hooks.refused?.();
        return callback(...args);
      }));
      wrap(context, 'newPage', async create => {
        const page = await create();
        hooks.page?.(page);
        return page;
      });
      wrap(context, 'newCDPSession', async (create, page) => {
        session = await create(page);
        wrap(session, 'detach', detach => { counts.detaches++; return detach(); });
        wrap(session, 'send', (send, name, params) => {
          if (name === 'Page.stopLoading') counts.stops++;
          return hooks.send ? hooks.send(send, name, params) : send(name, params);
        });
        // Hold the real event above installGate's pending-handler count.
        wrap(session, 'on', (on, name, listener) => name === 'Fetch.requestPaused' && hooks.pause ?
          on(name, event => hooks.pause(listener, event)) : on(name, listener));
        hooks.session?.(session);
        return session;
      });
      return context;
    });
    return client;
  });
  return counts;
}

async function iconCase(chromium) {
  const immediate = scenario === 'immediate';
  const signal = scenario === 'signal';
  const paused = Promise.withResolvers();
  const worker = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  let documents = 0, icons = 0, unknown = 0, authorized = 0, wired = 0;
  let held, fetchId, networkId, continued, acknowledged, blocked, blank, snapshot, loaded;
  if (signal) {
    const end = Http2ServerResponse.prototype.end;
    mock.method(Http2ServerResponse.prototype, 'end', function (data, ...args) {
      if (this.req.url === '/favicon.ico') {
        icons++;
        receipt.resolve();
      } else if (typeof data === 'string' && data.endsWith('done')) {
        documents++;
        data = '<!doctype html><title>fixture</title>done';
      }
      return end.call(this, data, ...args);
    });
  }
  const counts = instrument(chromium, {
    refused: worker.resolve,
    page(page) {
      if (immediate) return;
      wrap(page, 'goto', async (go, url) => {
        const response = await go(url);
        await until(paused.promise);
        if (signal) process.emit('SIGINT');
        else {
          await page.evaluate(() => {
            try { new Worker('/worker.js'); } catch { /* binding reports refusal */ }
          }).catch(() => {});
          await until(worker.promise);
        }
        return response;
      });
    },
    session(session) {
      session.on('Page.lifecycleEvent', event => {
        if (acknowledged && event.name === 'load') loaded = event.loaderId;
      });
      session.on('Network.loadingFailed', event => {
        if (event.requestId === networkId && event.errorText.startsWith('net::ERR_BLOCKED_BY_CLIENT')) blocked = true;
      });
      session.on('Network.requestWillBeSentExtraInfo', event => {
        if (event.requestId === networkId && continued &&
            Object.entries(event.headers).some(([name, value]) => name.toLowerCase() === gate && value === continued)) wired++;
      });
    },
    pause(listener, event) {
      if (!event.request.url.endsWith('/favicon.ico') || event.responseStatusCode !== undefined) return listener(event);
      fetchId = event.requestId;
      networkId = event.networkId;
      if (immediate) return listener(event);
      held = () => listener(event);
      paused.resolve();
    },
    async send(send, name, params) {
      if (name === 'Emulation.setScriptExecutionDisabled') held?.();
      if (name === 'Fetch.continueRequest' && params.requestId === fetchId) {
        continued = params.headers.find(field => field.name.toLowerCase() === gate)?.value;
        if (continued) authorized++;
      }
      const result = await send(name, params);
      if (name === 'Fetch.failRequest' && params.requestId === fetchId) acknowledged = true;
      if (name === 'Page.getFrameTree' && loaded && result.frameTree.frame.url === 'about:blank' &&
          result.frameTree.frame.loaderId === loaded) blank = true;
      return result;
    },
    async dispose(session) {
      if (immediate) return;
      snapshot = !!(held && acknowledged && blocked && blank && !icons);
      await session.detach();
      if (!acknowledged) await until(receipt.promise).catch(() => {});
    },
  });
  const run = signal ? browser.browserCommand(['fixture']) : browser.synthetic('fixture', {
    [stage]: (req, res) => {
      if (req.url === '/' && receive(req, true)) {
        documents++;
        return res.writeHead(200, { 'content-type': 'text/html' }).end(immediate ?
          '<script>new Worker("/worker.js")</script>' : '<!doctype html><title>worker</title>');
      }
      if (req.url === '/favicon.ico') {
        icons++;
        if (!receive(req, true)) unknown++;
        receipt.resolve();
      } else unknown++;
      res.end();
    },
  });
  await assert.rejects(run, failure);
  if (!signal) await until(worker.promise);
  assert.equal(documents, 1);
  assert.equal(unknown, 0);
  assert.equal(icons, authorized);
  assert.equal(wired, authorized);
  if (!immediate) {
    assert.ok(snapshot && acknowledged && blocked && blank);
    assert.equal(icons, 0);
    assert.equal(counts.detaches, 1);
    assert.equal(counts.kills, 0);
    assert.equal(counts.closes, 1);
  }
}

for (const [name, label] of [
  ['delayed', 'delayed keepalive blocks drain'],
  ['invalid', 'delayed keepalive blocks drain even after invalidation'],
  ['lost', 'lost keepalive refusal forces process death'],
  ['stalled', 'stalled keepalive refusal forces process death at the real deadline'],
  ['permitted', 'collector POST racing retirement is deliberately denied'],
  ['endpoint', 'collector POST to an unknown endpoint invalidates retirement'],
  ['mode', 'collector POST outside analytics invalidates retirement'],
  ['early', 'collector POST before consent invalidates retirement'],
  ['control', 'keepalive control reaches its loopback collector'],
]) test('Chromium ' + label, t => isolated(t, name));

async function keepaliveCase(chromium) {
  const { serve, seen } = site();
  const late = collectors[0] + (scenario === 'endpoint' ? '/unknown' : '/g/collect') + '?late';
  const delayed = ['delayed', 'invalid'].includes(scenario);
  const emergency = ['lost', 'stalled'].includes(scenario);
  const control = scenario === 'control';
  const paused = Promise.withResolvers();
  const announced = Promise.withResolvers();
  let page, session, held, fetchId, networkId, loader, blank, refused, waiting, disposing;
  let views = 0, extras = 0, attempts = 0, start;
  const sendLate = () => page.evaluate(url => {
    if (!navigator.sendBeacon(url, 'en=late')) throw new Error('No beacon');
  }, late);
  const counts = instrument(chromium, {
    page(target) {
      page = target;
      if (scenario === 'early') wrap(page, 'goto', async (go, url) => {
        await go(url);
        throw new Error('Stop before consent');
      });
    },
    session(target) {
      session = target;
      session.on('Network.requestWillBeSent', event => {
        if (event.request.url === late && event.request.method === 'POST') announced.resolve(event.requestId);
      });
    },
    pause(listener, event) {
      if (event.request.url !== late || event.responseStatusCode !== undefined) return listener(event);
      fetchId = event.requestId;
      networkId = event.networkId;
      held = () => listener(event);
      paused.resolve();
      if (!delayed) held();
    },
    async send(send, name, params) {
      if (name === 'Emulation.setScriptExecutionDisabled' && !control) {
        start = performance.now();
        if (scenario === 'invalid') session.emit('Network.webSocketCreated', {});
        await sendLate();
        await until(paused.promise);
        assert.equal(await until(announced.promise), networkId);
      }
      if (name === 'Fetch.failRequest' && params.requestId === fetchId) {
        attempts++;
        if (scenario === 'lost') throw new Error('Lost refusal');
        if (scenario === 'stalled') return new Promise(() => {});
        await send(name, params);
        refused = true;
        return;
      }
      const result = await send(name, params);
      if (name === 'Page.navigate' && params.url === 'about:blank') loader = result.loaderId;
      if (name === 'Page.getFrameTree' && loader && result.frameTree.frame.loaderId === loader && !blank) {
        blank = true;
        if (delayed) setImmediate(() => {
          waiting = !disposing && !attempts;
          held();
        });
      }
      return result;
    },
    dispose() { disposing = true; },
  });
  const script = [
    'const body = "en=page_view&dl=" + encodeURIComponent(location.origin + location.pathname);',
    'navigator.sendBeacon("' + collectors[0] + '/g/collect?tid=G-RZM2LM714L", body);',
    'addEventListener("beforeunload", event => { event.preventDefault(); event.returnValue = ""; });',
    'addEventListener("pagehide", () => navigator.sendBeacon("' + collectors[0] + '/g/collect?flush", "flush"));',
    control ? 'navigator.sendBeacon("' + late + '", "en=late");' : '',
  ].join('\n');
  const run = browser.synthetic(scenario === 'mode' ? 'cookies' : 'analytics', {
    [stage]: serve,
    [new URL(tag).origin]: (_, res) => res.writeHead(200, { 'content-type': 'text/javascript' }).end(script),
    [collectors[0]]: (req, res) => {
      seen.clean &&= receive(req, false) && req.method === 'POST';
      if (req.url.startsWith('/g/collect?tid=')) views++;
      else extras++;
      res.writeHead(204).end();
    },
  }, { candidate: Buffer.from(read('404.html')) });
  if (emergency) await assert.rejects(run, error => error.message === containment);
  else if (['permitted', 'delayed', 'control'].includes(scenario)) assert.equal((await run).status, 204);
  else await assert.rejects(run, failure);
  assert.ok(seen.clean);
  assert.equal(views, ['mode', 'early'].includes(scenario) ? 0 : 1);
  assert.equal(extras, Number(control));
  assert.ok(held && fetchId && networkId);
  if (control) return;
  assert.equal(attempts, 1);
  if (emergency) {
    assert.deepEqual(counts, { kills: 1, deaths: 1, closes: 1, contexts: 0, browsers: 0, detaches: 0, stops: 0 });
    assert.ok(!refused);
    if (scenario === 'stalled') assert.ok(performance.now() - start >= 14_000);
  } else {
    assert.ok(refused && blank && disposing);
    assert.equal(counts.kills, 0);
    if (delayed) assert.ok(waiting);
  }
}


// Exercise the same lifetime and return path using a tiny in-process
// Playwright double. No protocol shortcuts or timer knobs in the helper.
function double(fault, counts) {
  const client = new EventEmitter();
  const context = new EventEmitter();
  const page = new EventEmitter();
  const session = new EventEmitter();
  const root = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, signalCode: null, spawnargs: ['--remote-debugging-pipe'],
    stdio: [null, null, null, { writable: true }, { readable: true }],
  });
  const exit = signal => {
    client.emit('disconnected');
    child.emit('exit', signal ? null : 0, signal);
    child.emit('close', signal ? null : 0, signal);
  };
  const bp = {
    process: child,
    async kill() {
      counts.kill++;
      if (fault === 'kill') throw new Error('private');
      if (fault !== 'exit') exit('SIGKILL');
    },
  };
  const options = { browserProcess: bp };
  client._connection = { toImpl: () => ({ options }) };
  if (fault === 'connection') delete client._connection;
  if (fault === 'impl') delete client._connection.toImpl;
  if (fault === 'owner') delete options.browserProcess;
  if (fault === 'handle') delete bp.kill;
  if (fault === 'child') delete bp.process;
  if (fault === 'exited') child.exitCode = 0;
  if (fault === 'signalled') child.signalCode = 'SIGKILL';
  if (fault === 'write') child.stdio[3].destroyed = true;
  if (fault === 'pid') child.pid = 0;
  if (fault === 'pipe') child.stdio[4].readable = false;
  if (fault === 'switch') child.spawnargs = [];
  if (fault === 'port') child.spawnargs.push('--remote-debugging-port=0');
  if (fault === 'socket') options.wsEndpoint = 'unexpected';
  const stuck = () => new Promise(() => {});
  const targetInfo = { targetId: 'bound', type: 'page' };
  let blank = false;
  let enabled = false;
  let n = 0;
  const missing = fault === 'HEAD';
  const frameId = 'frame';
  const header = { ':method': 'GET', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  const frame = () => ({ id: frameId, loaderId: blank ? 'new' : 'old', url: blank ? 'about:blank' : stage });
  root.send = async name => {
    if (blank && name === 'Target.getTargetInfo') {
      if (fault === 'silent') throw new Error('private');
      if (fault === 'target') return stuck();
    }
    return { targetInfo, targetInfos: [] };
  };
  session.send = async (name, params) => {
    if (name === 'Page.stopLoading') counts.stops++;
    if (name === 'Page.enable' && fault === 'silent-page') throw new Error('private');
    if (name === 'Emulation.setScriptExecutionDisabled') {
      counts.retire++;
      if (fault === 'disconnect') client.emit('disconnected');
      if (fault === 'unexpected-exit') child.emit('exit', 0, null);
      if (fault === 'lost-session') session.emit('close');
      if (fault === 'lost-root') root.emit('close');
      if (fault === 'blank-pause') session.emit('Fetch.requestPaused', {
        requestId: 'local', networkId: 'local', frameId, resourceType: 'Document',
        request: { url: 'about:blank', method: 'GET', headers: {} },
      });
    }
    if (name === 'Fetch.enable') enabled = true;
    if (name === 'Fetch.failRequest') counts.refused++;
    if (name === 'Fetch.continueRequest') {
      const requestId = params.requestId;
      const headers = { ...header, ...Object.fromEntries(params.headers.map(({ name, value }) => [name, value])) };
      session.emit('Network.requestWillBeSentExtraInfo', { requestId, headers });
      session.emit('Network.responseReceived', { requestId, response: { status: missing ? 404 : 200 } });
      if (fault !== 'slow') session.emit('Network.loadingFinished', { requestId });
    }
    if (name === 'Network.getResponseBody') return { body: missing ? 'candidate' : 'done' };
    if (name === 'Target.getTargetInfo') return { targetInfo };
    if (counts.retire && name === fault) return stuck();
    if (name === 'Page.getFrameTree') {
      if (blank && fault === 'after') return stuck();
      const current = frame();
      if (blank && fault === 'url') current.url = stage;
      if (blank && fault === 'frame') current.id = 'wrong';
      return { frameTree: { frame: current, childFrames: blank && fault === 'children' ? [{}] : [] } };
    }
    if (name !== 'Page.navigate') return;
    if (params.url !== 'about:blank') {
      counts.head++;
      return stuck();
    }
    counts.blank++;
    blank = true;
    const loaderId = fault === 'same' ? 'old' : fault === 'empty' ? '' : 'new';
    if (fault !== 'load') session.emit('Page.lifecycleEvent', { name: 'load', loaderId, frameId });
    if (fault === 'drain') session.emit('Network.requestWillBeSent', {
      requestId: 'missing', request: { url: stage + '/late' },
    });
    return { frameId, loaderId, errorText: ['error', 'kill', 'exit'].includes(fault) ? 'private' : '' };
  };
  page.goto = async address => {
    counts.go++;
    const requestId = String(++n);
    const url = missing ? address : second + '/';
    const request = { url, headers: {}, method: 'GET' };
    session.emit('Network.requestWillBeSent', { requestId, request, frameId, type: 'Document' });
    session.emit('Fetch.requestPaused', { requestId, networkId: requestId, request, frameId, resourceType: 'Document' });
    if (fault === 'action') {
      session.emit('Network.webSocketCreated', {});
      return stuck();
    }
    if (fault === 'slow') setImmediate(() => {
      counts.early = !!counts.retire;
      session.emit('Network.loadingFinished', { requestId });
    });
    return { url: () => url, status: () => missing ? 404 : 200, finished: () => null, request: () => ({ redirectedFrom: () => null }) };
  };
  Object.assign(context, {
    newPage: () => page, newCDPSession: () => session, setDefaultTimeout() {}, routeWebSocket() {}, exposeBinding() {},
    addInitScript() { if (enabled && fault === 'setup') throw new Error('private'); },
    close() {
      counts.context++;
      if (fault === 'context') return stuck();
      if (fault === 'late') session.emit('Network.webSocketCreated', {});
      page.emit('close');
      context.emit('close');
    },
  });
  client.newContext = () => { counts.created++; return context; };
  client.newBrowserCDPSession = () => root;
  client.close = async () => {
    counts.browser++;
    if (fault === 'browser') return stuck();
    if (fault === 'last') session.emit('Network.webSocketCreated', {});
    if (fault === 'abort') process.emit('SIGINT');
    exit(null);
  };
  return client;
}

const badLaunch = ['connection', 'impl', 'owner', 'child', 'handle', 'pid', 'exited', 'signalled', 'write', 'pipe', 'switch', 'port', 'socket'];
const suspected = ['silent', 'silent-page', 'unexpected-exit', 'disconnect', 'lost-session', 'lost-root', 'drain', 'target'];
const stalls = ['HEAD', 'action', 'Emulation.setScriptExecutionDisabled', 'Page.enable', 'Page.setLifecycleEventsEnabled',
  'Page.getFrameTree', 'Page.navigate', 'load', 'after', 'target', 'drain', 'context', 'browser'];
const failures = ['same', 'empty', 'frame', 'url', 'children', 'error', 'blank-pause'];

async function doubleCase(chromium) {
  let fault, counts, directory;
  mock.method(chromium, 'launch', async options => {
    counts.launched++;
    directory = options.env.HOME;
    return double(fault, counts);
  });
  const reset = name => {
    fault = name;
    counts = { launched: 0, created: 0, go: 0, head: 0, retire: 0, blank: 0, context: 0, browser: 0, kill: 0, stops: 0, refused: 0 };
  };
  if (scenario.startsWith('cli-')) {
    reset(scenario.slice(4));
    if (fault === 'version') createRequire(import.meta.url)('playwright-core/package.json').version = '0.0.0';
    process.argv.splice(1, Infinity, fileURLToPath(helper), 'fixture');
    await import(helper);
    if (fault === 'version') assert.equal(counts.launched, 0);
    if (['child', 'kill', 'exit'].includes(fault)) assert.ok(existsSync(directory));
    if (fault === 'silent' || fault === 'error') {
      assert.equal(counts.kill, 1);
      assert.equal(counts.context + counts.browser, 0);
      assert.ok(!existsSync(directory));
    }
    return;
  }

  // Only the in-memory doubles use virtual time. Run the real stalled
  // refusal for the full production interval.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const name of ['slow', 'late', 'last', 'setup', ...badLaunch, ...failures, ...stalls, ...suspected.filter(value => !stalls.includes(value))]) {
      reset(name);
      const run = browser.synthetic(name === 'HEAD' ? 'misses' : 'fixture', {}, { candidate: body });
      const result = run.then(() => 'ok', error => error.message);
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      if (name === 'child') mock.timers.tick(5000);
      if (name === 'HEAD') {
        assert.equal(counts.head, 1);
        mock.timers.tick(15_000);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(counts.blank + counts.kill, 0);
      }
      if (stalls.includes(name)) {
        assert.equal(counts.kill, 0);
        mock.timers.tick(15_000);
      }
      const expected = name === 'slow' ? 'ok' :
        (badLaunch.includes(name) || suspected.includes(name) ? containment : 'Browser observation incomplete');
      assert.equal(await result, expected, name);
      assert.equal(counts.stops, 0);
      if (badLaunch.includes(name)) {
        assert.equal(counts.created, 0);
        continue;
      }
      if (name === 'slow') assert.equal(counts.early, false);
      if (name === 'setup') assert.equal(counts.go, 0);
      if (name === 'blank-pause') assert.equal(counts.refused, 1);
      if (['HEAD', 'action'].includes(name)) assert.equal(counts.blank, 0);
      else assert.equal(counts.retire, 1);
      if (failures.includes(name) || stalls.includes(name) || suspected.includes(name)) {
        assert.equal(counts.kill, 1);
        if (!['browser', 'context'].includes(name)) assert.equal(counts.context + counts.browser, 0);
      } else {
        assert.equal(counts.kill, 0);
        assert.equal(counts.context, 1);
        assert.equal(counts.browser, 1);
      }
    }
  } finally {
    mock.timers.reset();
  }
}

test('late invalidation prevents a result and every barrier stage has one deadline', t => isolated(t, 'lifetime'));
for (const fault of ['version', 'child', 'kill', 'exit', 'silent', 'error', 'abort']) {
  test('browser CLI preserves the safe exit class for ' + fault, t =>
    isolated(t, 'cli-' + fault, ['version', 'error', 'abort'].includes(fault) ? 1 : 2));
}

if (scenario) {
  try {
    const { chromium } = await import('@playwright/test');
    if (['worker', 'signal', 'immediate'].includes(scenario)) await iconCase(chromium);
    else if (scenario.startsWith('cli-') || scenario === 'lifetime') await doubleCase(chromium);
    else await keepaliveCase(chromium);
  } catch (error) {
    const line = error.stack?.match(/a3-browser\.test\.mjs:(\d+)/)?.[1];
    console.error('check ' + Number(line ?? 0));
    process.exitCode = 3;
  } finally {
    mock.restoreAll();
  }
}

test('M7 accepts only a uniquely announced, cancelled passive GET with no wire event', async () => {
  for (const fault of ['before pause', 'after pause', 'late pause', 'duplicate', 'unattributed', 'frame', 'external',
    'policy', 'type', 'method', 'headers', 'body', 'reflection', 'redirect', 'uncancelled', 'error', 'blocked',
    'Ping', 'Fetch', 'XHR', 'Script', 'wired', 'late wire', 'command', 'active', 'no failure']) {
    const cdp = new EventEmitter();
    const controller = new AbortController();
    let suspected = false;
    const visit = { signal: controller.signal, emergency() { suspected = true; } };
    cdp.send = async name => {
      if (name === 'Fetch.failRequest') throw new Error(fault === 'command' ? 'Unavailable' : 'Invalid InterceptionId');
    };
    const state = await browser.installGate(cdp, { mode: 'misses', gate: key, frameId: 'main' }, visit);
    if (fault !== 'active') controller.abort();
    const requestId = 'icon';
    const request = { url: stage + '/favicon.ico', method: 'GET', headers: {} };
    const event = { requestId, frameId: 'main', type: 'Other', request };
    const failed = { requestId, canceled: true, errorText: 'net::ERR_ABORTED' };
    if (fault === 'frame') delete event.frameId;
    if (fault === 'external') request.url = second + '/favicon.ico';
    if (fault === 'policy') request.url = stage + '/privacy/analytics-policy';
    if (fault === 'type') delete event.type;
    if (fault === 'method') request.method = 'POST';
    if (fault === 'headers') delete request.headers;
    if (fault === 'body') request.hasPostData = true;
    if (fault === 'reflection') request.headers.Other = old;
    if (fault === 'redirect') event.redirectResponse = {};
    if (fault === 'uncancelled') failed.canceled = false;
    if (fault === 'error') failed.errorText = 'net::ERR_FAILED';
    if (fault === 'blocked') failed.blockedReason = 'other';
    if (['Ping', 'Fetch', 'XHR', 'Script'].includes(fault)) event.type = fault;
    const announce = () => cdp.emit('Network.requestWillBeSent', event);
    const wire = () => cdp.emit('Network.requestWillBeSentExtraInfo', { requestId, headers: {} });
    const pause = async () => {
      cdp.emit('Fetch.requestPaused', { networkId: requestId, requestId: 'pause', request, frameId: 'main', resourceType: 'Other' });
      await new Promise(resolve => setImmediate(resolve));
    };
    const accepted = () => {
      try { state.verify(); return !suspected && state.reconciled(); } catch { return false; }
    };
    if (fault !== 'unattributed') announce();
    if (fault === 'duplicate') announce();
    if (fault === 'wired') wire();
    if (['after pause', 'command', 'unattributed'].includes(fault)) await pause();
    if (fault !== 'no failure') cdp.emit('Network.loadingFailed', failed);
    if (fault === 'late wire' || fault === 'late pause') assert.ok(accepted());
    if (fault === 'late wire') wire();
    if (fault === 'late pause') await pause();
    assert.equal(accepted(), ['before pause', 'after pause', 'late pause'].includes(fault), fault);
  }
});

test('a redirect needs its matching next announcement and the final hop must finish', async () => {
  for (const fault of ['none', 'status', 'source', 'target', 'orphan']) {
    const { cdp, pause, state, wire, finish } = await session();
    const url = stage + '/';
    const request = { url, method: 'GET', headers: {} };
    const { id } = await pause(url);
    cdp.emit('Network.requestWillBeSent', { requestId: id, request });
    wire(id, { [gate]: key });
    cdp.emit('Fetch.requestPaused', { requestId: id, networkId: id, request, responseStatusCode: 302,
      responseHeaders: [{ name: 'Location', value: second + '/' }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.reconciled(), false);
    const next = { ...request, url: fault === 'target' ? stage + '/other' : second + '/' };
    cdp.emit('Network.requestWillBeSent', { requestId: fault === 'orphan' ? 'other' : id, request: next,
      redirectResponse: { url: fault === 'source' ? stage + '/other' : url, status: fault === 'status' ? 301 : 302 } });
    if (fault !== 'none') {
      assert.throws(state.check, failure);
      continue;
    }
    cdp.emit('Fetch.requestPaused', { networkId: id, requestId: 'redirect', frameId: 'main',
      resourceType: 'Document', request: next });
    wire(id);
    finish(id, 200, false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.reconciled(), false);
    cdp.emit('Network.loadingFinished', { requestId: id });
    await state.settled();
  }
});
