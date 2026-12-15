import assert from 'node:assert/strict';
import { randomBytes, X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import test from 'node:test';
import { allFiles, dist, read } from './lib.mjs';
import { root, temp } from '../fixtures/deploy.mjs';
import { assetInventory } from '../../tools/deploy/files.mjs';
import * as browser from '../../tools/a3/browser.mjs';
import { identity, receipts, second } from '../fixtures/a3-redirect.mjs';
import { collectors, tagUrl as tag } from '../fixtures/analytics.mjs';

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

test('Chromium never transmits an unhandled worker request', async () => {
  let attempted = false;
  let escaped = false;
  await assert.rejects(browser.synthetic('fixture', {
    [stage]: (req, res) => {
      if (req.url === '/') {
        attempted = true;
        res.writeHead(200, { 'content-type': 'text/html' }).end('<script>new Worker("/worker.js")</script>');
      } else { escaped = true; res.end(); }
    },
  }), failure);
  assert.ok(attempted && !escaped);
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
