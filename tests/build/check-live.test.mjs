import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { node, server, temp } from '../fixtures/deploy.mjs';
import { dist } from './lib.mjs';
import { fileURLToPath } from 'node:url';
import { candidateProbes, checkLive, waitForCandidate } from '../../tools/check-live.mjs';
import contract from '../fixtures/hosting-contract.json' with { type: 'json' };
import { isSpoofed, replyFor, scriptedRoutes, spoofed, startScriptedServer } from '../fixtures/scripted-server.mjs';

const staging = 'http://staging.ironafs.org';
const www = 'http://www.ironafs.org';
const { policy, classes } = contract;
const robots = classes.C14.header;
const variants = (headers, name) => [
  ['missing ' + name, answer => { delete answer.headers[name]; }],
  ['wrong ' + name, answer => { answer.headers[name] = 'changed'; }],
  ['duplicate ' + name, answer => { answer.headers[name] = [headers[name], headers[name]]; }],
];

async function run({ base = staging, change, stream, country, candidate, compress, ...flags } = {}) {
  const fixture = await startScriptedServer({ change, stream, country, candidate, compress });
  const log = [];
  try {
    const status = await checkLive(base, {
      connect: fixture.connect, staging: base === staging, candidate, log: line => log.push(line), ...flags,
    });
    return { status, log, requests: fixture.requests };
  } finally {
    await new Promise(resolve => fixture.server.close(resolve));
  }
}

test('check-live accepts both host contracts and both policy bodies', async () => {
  for (const options of [
    { expectCountry: 'non-US' }, { base: www, country: 'US', expectCountry: 'US' },
    { base: www, country: 'US' }, { local: true },
  ]) {
    const { status, log } = await run(options);
    assert.equal(status, 0, log.join('\n'));
  }
  const cli = fileURLToPath(new URL('../../tools/check-live.mjs', import.meta.url));
  const fixture = await startScriptedServer({ country: 'US' });
  try {
    const args = [cli, staging, '--connect', fixture.connect, '--staging', '--expect-country', 'US'];
    await promisify(execFile)(process.execPath, args);
    assert.ok(fixture.requests.every(request => request.host === 'staging.ironafs.org'));
    await assert.rejects(promisify(execFile)(process.execPath, [cli, 'https://staging.ironafs.org', '--connect', fixture.connect]),
      error => error.code === 1 && /HTTPS/.test(error.stderr));
  } finally {
    await new Promise(resolve => fixture.server.close(resolve));
  }
});

test('check-live detects independent mutations generated from the contract', async () => {
  for (const id of Object.keys(classes).filter(id => !['C13', 'C14'].includes(id))) {
    const probe = scriptedRoutes().find(probe => probe.id === id);
    const method = id === 'C12' ? 'POST' : 'GET';
    const { headers, status } = replyFor(probe, method, 'staging.ironafs.org', 'non-US');
    const mutations = [
      ['status', answer => { answer.status = status === 200 ? 201 : 200; }],
      ['Set-Cookie', answer => { answer.headers['Set-Cookie'] = 'unexpected=1'; }],
      ...Object.keys(headers).flatMap(name => variants(headers, name)),
    ];
    if (!headers.Location) mutations.push(['unexpected Location', answer => { answer.headers.Location = '/elsewhere'; }]);
    if (classes[id].body) mutations.push(['GET or C12 body', answer => { answer.body = 'incorrect body'; }]);
    for (const [name, mutate] of mutations) {
      const result = await run({ change: (item, request, answer) => {
        if (item.id === id && item.path === probe.path && request.method === method) mutate(answer);
      } });
      assert.equal(result.status, 1, id + ' ' + name + '\n' + result.log.join('\n'));
    }
    if (method === 'GET') {
      const result = await run({ change: (item, request, answer) => {
        if (item.id === id && item.path === probe.path && request.method === 'HEAD') answer.body = 'illegal HEAD bytes';
      } });
      assert.equal(result.status, 1, id + ' illegal HEAD body');
      assert.ok(result.log.some(line => line.includes('HEAD') && line.includes('empty body')), result.log.join('\n'));
    }
  }
});

test('every candidate page and redirect is probed, and swapping 200 pages fails', async () => {
  const pages = scriptedRoutes().filter(probe => probe.id === 'C1');
  assert.ok(pages.some(page => page.path === '/trademarks/'));
  const { requests } = await run();
  for (const probe of scriptedRoutes().filter(probe => ['C1', 'C2'].includes(probe.id))) {
    for (const method of ['GET', 'HEAD']) {
      assert.ok(requests.some(request => request.method === method && request.path === probe.path), method + ' ' + probe.path);
    }
  }
  const result = await run({ change: (probe, request, answer) => {
    if (probe.path === '/trademarks/' && request.method === 'GET') {
      answer.body = replyFor(pages.find(page => page.path === '/privacy/'), 'GET', 'staging.ironafs.org', 'non-US').body;
    }
  } });
  assert.equal(result.status, 1, result.log.join('\n'));
});

test('check-live checks the expected country and rejects each spoof that changes a successful answer', async () => {
  assert.equal((await run({ expectCountry: 'US' })).status, 1);
  for (const headers of spoofed) {
    const { status, log } = await run({ change: (probe, request, answer) => {
      if (probe.id === 'C11' && request.method === 'GET' && isSpoofed(request, headers)) answer.body = policy.bodies.US;
    } });
    assert.equal(status, 1, JSON.stringify(headers));
    assert.match(log.join('\n'), /spoof.*policy body/i);
  }
});

test('local checks allow zero or one cache header but only an exact security value when present on each zone response', async () => {
  for (const id of ['C2', 'C3', 'C6', 'C7']) {
    for (const value of [undefined, 'local cache value']) {
      const change = (probe, request, answer) => {
        if (probe.id !== id) return;
        if (value) answer.headers['Cache-Control'] = value;
        else delete answer.headers['Cache-Control'];
        for (const name of Object.keys(contract.security)) delete answer.headers[name];
        delete answer.headers[robots];
      };
      const local = await run({ local: true, change });
      assert.equal(local.status, 0, local.log.join('\n'));
      for (const name of ['Cache-Control', ...Object.keys(contract.security), robots]) {
        assert.ok(local.log.some(line => line.includes('skip') && line.includes(id) && line.includes(name)), name);
      }
      assert.equal((await run({ change })).status, 1);
    }
    for (const [name, value] of [
      ['Cache-Control', ['first', 'second']], ['X-Frame-Options', 'wrong'], ['X-Frame-Options', ['DENY', 'DENY']],
      ['Set-Cookie', 'unexpected=1'], ['Location', '/wrong'],
    ]) {
      const result = await run({ local: true, change: (probe, request, answer) => {
        if (probe.id === id) answer.headers[name] = value;
      } });
      assert.equal(result.status, 1, id + ' ' + name);
    }
  }
  assert.equal((await run({ local: true, base: www, change: (probe, request, answer) => {
    answer.headers[robots] = 'noindex';
  } })).status, 1);
});

function rateLimit(answer) {
  answer.status = 429;
  answer.headers = { 'Cache-Control': ['platform', 'platform'], 'X-Frame-Options': 'platform', Server: 'fixture' };
  answer.body = '';
}

test('C13 has its own assertions in both modes and any other failure takes precedence', async () => {
  for (const local of [false, true]) {
    const allPolicy = (probe, request, answer) => {
      if (['C11', 'C12'].includes(probe.id)) rateLimit(answer);
    };
    const limited = await run({ local, change: allPolicy });
    assert.equal(limited.status, 3, limited.log.join('\n'));
    assert.match(limited.log.join('\n'), /rate limiting.*unknown cause/i);
    for (const name of ['Set-Cookie', 'Location', robots]) {
      assert.equal((await run({ local, change: (probe, request, answer) => {
        allPolicy(probe, request, answer);
        if (probe.id === 'C11') answer.headers[name] = 'unexpected';
      } })).status, 1, name);
    }
    assert.equal((await run({ local, change: (probe, request, answer) => {
      allPolicy(probe, request, answer);
      if (probe.id === 'C11' && request.method === 'HEAD') answer.body = 'illegal';
    } })).status, 1);
    assert.equal((await run({ local, change: (probe, request, answer) => {
      allPolicy(probe, request, answer);
      if (probe.id === 'C9') answer.status = 429;
    } })).status, 1);
  }
});

function rateLimitBaseline(probe, request, answer) {
  if (probe.id === 'C11' && request.method === 'GET' && !spoofed.some(headers => isSpoofed(request, headers))) rateLimit(answer);
}

test('successful spoof probes must agree when the GET baseline is rate limited', async () => {
  const result = await run({ change: (probe, request, answer) => {
    rateLimitBaseline(probe, request, answer);
    if (probe.id === 'C11' && isSpoofed(request, spoofed[1])) answer.body = policy.bodies.US;
  } });
  assert.equal(result.status, 1, result.log.join('\n'));
  assert.match(result.log.join('\n'), /spoof .*policy body differs from another successful policy probe/);
});

test('agreeing spoof probes must honor expected country when the GET baseline is rate limited', async () => {
  const options = { expectCountry: 'non-US', change: rateLimitBaseline };
  const mismatch = await run({ ...options, country: 'US' });
  assert.equal(mismatch.status, 1, mismatch.log.join('\n'));
  assert.equal(mismatch.log.filter(line => /spoof .*unexpected policy body for --expect-country non-US/.test(line)).length,
    spoofed.length, mismatch.log.join('\n'));
  const match = await run({ ...options, country: 'non-US' });
  assert.equal(match.status, 3, match.log.join('\n'));
});

function syntheticCandidate(t, { directory = 'dist-cloudflare', pages = {
  'new/index.html': '<title>New</title><link rel="canonical" href="https://example.invalid/new/">',
} } = {}) {
  const candidate = join(temp(t), directory);
  for (const [path, body] of Object.entries({
    'index.html': '<title>Candidate</title><link rel="canonical" href="https://example.invalid/">',
    '404.html': '<title>Candidate 404</title>',
    '_astro/new.js': 'asset',
    '_astro/z.png': Buffer.from([0, 0xff]),
    'a.png': Buffer.from([0, 0xff, 0xc0]),
    'nested/b.png': Buffer.from([0xfe, 0, 0xf5]),
    'site.webmanifest': '{"name":"Candidate"}',
    'intro-gate.js': 'void "candidate gate";',
    ...pages,
  })) {
    const file = join(candidate, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  return candidate;
}

test('a staging check uses the supplied Cloudflare candidate and reports the policy mode last', async t => {
  const candidate = syntheticCandidate(t);
  const requestMethods = new Set();
  const fixture = await startScriptedServer({
    candidate, staging: true, country: 'US',
    change: (probe, request) => {
      requestMethods.add(request.method);
    },
  });
  t.after(() => new Promise(resolve => fixture.server.close(resolve)));
  const args = ['http://' + fixture.connect, '--staging', '--candidate', candidate];
  const result = await node('tools/check-live.mjs', args, { env: {} });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(requestMethods, new Set(['GET', 'HEAD', 'POST', 'PUT']));
  assert.ok(fixture.requests.some(request => request.path === '/new/'));
  assert.ok(fixture.requests.some(request => request.path === '/new'));
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), 'policy mode: opt-out');
  assert.equal((await node('tools/check-live.mjs', ['--candidate', candidate, ...args], { env: {} })).code, 1);
});

test('GET and wire-level HEAD diagnostics never reflect headers or follow Location', async t => {
  const reflected = 'unexpected-header-value';
  let redirected = 0;
  const otherOrigin = await server(t, (_, response) => {
    redirected++;
    response.end();
  });
  for (const method of ['GET', 'HEAD']) {
    const fixture = await startScriptedServer({
      staging: true,
      change: (probe, request, answer) => {
        if (!['C1', 'C2'].includes(probe.id) || request.method !== method) return;
        if (probe.id === 'C2') answer.headers.Location = otherOrigin + '/' + reflected;
        answer.headers['Set-Cookie'] = 'fixture=' + reflected;
        answer.headers['Cache-Control'] = reflected;
        answer.headers['X-Frame-Options'] = reflected;
        if (method === 'HEAD') answer.body = reflected; // Forces the fixture's raw response writer.
      },
    });
    try {
      for (const local of [[], ['--local']]) {
        const result = await node('tools/check-live.mjs',
          ['http://' + fixture.connect, '--staging', ...local], { env: {} });
        assert.equal(result.code, 1);
        assert.match(result.stdout, new RegExp(method + ' .*Location'));
        assert.match(result.stdout, new RegExp(method + ' .*Set-Cookie'));
        assert.match(result.stdout, new RegExp(method + ' .*X-Frame-Options'));
        assert.ok(!(result.stdout + result.stderr).includes(reflected));
      }
    } finally {
      await new Promise(resolve => fixture.server.close(resolve));
    }
  }
  assert.equal(redirected, 0);
});

test('policy mode is the last line on success or rate limiting, including when only spoofs succeed', async () => {
  assert.equal((await run()).log.at(-1), 'policy mode: opt-in');
  assert.equal((await run({ change: rateLimitBaseline })).log.at(-1), 'policy mode: opt-in');
  const limited = await run({ change: (probe, request, answer) => {
    if (['C11', 'C12'].includes(probe.id)) rateLimit(answer);
  } });
  assert.equal(limited.status, 3);
  assert.equal(limited.log.at(-1), 'policy mode: none succeeded');
});

const beacon = '<script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script>';
const browserAccept = request => (request.headers.accept || '').includes('text/html');

test('a body changed only for browser-shaped requests fails, as the edge beacon did', async () => {
  for (const path of ['/', '/privacy/', '/404', '/hosting-probe-missing/']) {
    const result = await run({ change: (probe, request, answer) => {
      if (probe.path === path && request.method === 'GET' && browserAccept(request)) answer.body += beacon;
    } });
    assert.equal(result.status, 1, path + '\n' + result.log.join('\n'));
    assert.ok(result.log.some(line => line.includes(path) && /browser/.test(line) && /artifact/.test(line)), result.log.join('\n'));
  }
  const { requests } = await run();
  const { accept, userAgent } = contract.browser;
  for (const path of [...scriptedRoutes().filter(probe => probe.id === 'C1').map(probe => probe.path), '/404', '/hosting-probe-missing/']) {
    assert.ok(requests.some(request => request.method === 'GET' && request.path === path &&
      request.accept === accept && request.userAgent === userAgent && request.acceptEncoding === 'identity'), path);
  }
});

test('one changed byte in a page fails even when its identity markers are intact', async () => {
  const result = await run({ change: (probe, request, answer) => {
    if (probe.path === '/privacy/' && request.method === 'GET') answer.body = answer.body.replace(/>\s*$/, '> ');
  } });
  assert.equal(result.status, 1, result.log.join('\n'));
});

test('the gzip browser probe requires gzip on every page, and only a local server may answer without it', async () => {
  const gzipped = (mutate = body => body) => (probe, request, answer) => {
    if (probe.path === '/' && request.method === 'GET' && /gzip/.test(request.headers['accept-encoding'] || '')) {
      answer.headers['Content-Encoding'] = 'gzip';
      answer.body = gzipSync(Buffer.from(mutate(answer.body)));
    }
  };
  const pages = scriptedRoutes().filter(probe => probe.id === 'C1').map(probe => probe.path);
  const good = await run();
  assert.equal(good.status, 0, good.log.join('\n'));
  assert.equal(good.log.filter(line => /content-encoding: gzip$/.test(line)).length, pages.length, good.log.join('\n'));
  for (const path of pages) {
    assert.ok(good.requests.some(request => request.path === path && request.acceptEncoding === 'gzip' &&
      request.accept === contract.browser.accept), path);
  }
  const identity = await run({ compress: false });
  assert.equal(identity.status, 1, identity.log.join('\n'));
  assert.deepEqual(failureLines(identity.log),
    pages.map(path => 'C1 GET ' + path + ' browser gzip failed: Content-Encoding must be gzip'));
  const localIdentity = await run({ compress: false, local: true });
  assert.equal(localIdentity.status, 0, localIdentity.log.join('\n'));
  assert.equal(localIdentity.log.filter(line => /the local server does not compress/.test(line)).length, pages.length);
  const changed = await run({ change: gzipped(body => body + beacon) });
  assert.equal(changed.status, 1, changed.log.join('\n'));
  const reflected = 'unexpected-encoding-value';
  const other = await run({ change: (probe, request, answer) => {
    if (probe.path === '/' && request.method === 'GET' && /gzip/.test(request.headers['accept-encoding'] || '')) {
      answer.headers['Content-Encoding'] = reflected;
    }
  } });
  assert.equal(other.status, 1, other.log.join('\n'));
  assert.ok(other.log.some(line => /content-encoding: other$/.test(line)));
  assert.ok(!other.log.join('\n').includes(reflected));
  const identityProbeEncoded = await run({ change: (probe, request, answer) => {
    if (probe.path === '/' && request.method === 'GET' && request.headers['accept-encoding'] === 'identity' && browserAccept(request)) {
      answer.headers['Content-Encoding'] = 'gzip';
      answer.body = gzipSync(Buffer.from(answer.body));
    }
  } });
  assert.equal(identityProbeEncoded.status, 1, identityProbeEncoded.log.join('\n'));
  const bomb = await run({ change: gzipped(() => 'x'.repeat(64 * 1024 * 1024)) });
  assert.equal(bomb.status, 1, bomb.log.join('\n'));
  assert.deepEqual(failureLines(bomb.log), [
    'C1 GET / browser gzip failed: decoded gzip body exceeded ' + (readFileSync(join(dist, 'index.html')).length + 1) + ' bytes',
  ]);
});

const previous = '<!-- previous-version-0d1e -->';
const identityBrowser = request => request.method === 'GET' && browserAccept(request) &&
  request.headers['accept-encoding'] === 'identity';
const staleFor = (count, match, mutate = answer => { answer.body += previous; }) => {
  let seen = 0;
  return (probe, request, answer) => {
    if (match(probe, request) && seen++ < count) mutate(answer);
  };
};
const stalePage = count => staleFor(count, (probe, request) => probe.path === '/' && identityBrowser(request));

test('a location still serving the previous page fails the contract check without a wait', async () => {
  const result = await run({ change: stalePage(1) });
  assert.equal(result.status, 1, result.log.join('\n'));
  assert.ok(result.log.includes('C1 GET / browser identity failed: body differs from the artifact\'s file'), result.log.join('\n'));
});

// Readiness with an injected clock: each sleep advances it, and no test waits in real time.
async function ready({ change, stream, candidate, local = false, step = 0, ...options } = {}) {
  const fixture = await startScriptedServer({ change, stream, candidate, staging: true });
  const log = [];
  let clock = 0;
  const common = { connect: fixture.connect, staging: true, candidate, local, log: line => log.push(line) };
  try {
    const served = await waitForCandidate(staging, {
      ...common, limit: 300_000, now: () => clock += step, sleep: async ms => { clock += ms; }, ...options,
    });
    const status = served ? await checkLive(staging, common) : 4;
    return { served, status, log, requests: fixture.requests };
  } finally {
    await new Promise(resolve => fixture.server.close(resolve));
  }
}

const roundLines = log => log.filter(line => line.startsWith('readiness round '));
const readinessForms = [
  /^readiness round \d+: \d+ of \d+ requests pass$/,
  /^readiness: candidate served after \d+ s \(\d+ consecutive rounds\)$/,
  /^readiness: timed out after \d+ s waiting for the candidate$/,
];
const probeLine = /^C\d{1,2} (GET|HEAD|POST|PUT) \/[!-~]*( [ -~]*)?$/;

const staticPaths = [
  ['C5', '/_astro/new.js'], ['C8', '/nested/b.png'], ['C9', '/site.webmanifest'], ['C10', '/intro-gate.js'],
];
const bodyMismatch = (id, path) => id + ' GET ' + path + ' failed: body differs from the artifact\'s file';
const failureLines = log => log.filter(line => line.includes(' failed: '));
const timeoutLine = seconds => 'readiness: timed out after ' + seconds + ' s waiting for the candidate';

test('exact static files pass readiness and contract with exhaustive identity GET and HEAD coverage', async t => {
  const candidate = syntheticCandidate(t);
  const waited = await ready({ candidate });
  const standalone = await run({ candidate });
  assert.equal(waited.served, true, waited.log.join('\n'));
  assert.equal(waited.status, 0, waited.log.join('\n'));
  assert.equal(standalone.status, 0, standalone.log.join('\n'));
  for (const [result, gets] of [[waited, 4], [standalone, 1]]) {
    for (const path of [...staticPaths.map(([, path]) => path), '/a.png']) {
      const requests = result.requests.filter(request => request.path === path);
      assert.deepEqual(requests.map(request => request.method), [...Array(gets).fill('GET'), 'HEAD'], path);
      assert.ok(requests.filter(request => request.method === 'GET').every(request =>
        request.acceptEncoding === 'identity' && request.accept === undefined && request.userAgent === undefined), path);
    }
    assert.ok(!result.requests.some(request => request.path === '/_astro/z.png'));
  }
});

const bodySentinel = 'OLD!';
function substitute(answer) {
  assert.ok(answer.body.length >= bodySentinel.length);
  answer.body.write(bodySentinel);
}

async function staticFailure(t, [id, path], mutate, expected, flags = {}) {
  const candidate = syntheticCandidate(t);
  const change = (probe, request, answer) => {
    if (probe.id === id && probe.path === path && request.method === 'GET') mutate(answer);
  };
  for (const [name, check] of [['readiness', ready], ['contract', run]]) {
    await t.test(name, async () => {
      const result = await check({ candidate, change, ...flags, ...(name === 'readiness' ? { limit: 30_000 } : {}) });
      if (name === 'readiness') {
        assert.equal(result.served, false, result.log.join('\n'));
        assert.ok(result.log.includes(timeoutLine(30)), result.log.join('\n'));
        assert.deepEqual(result.log.slice(result.log.indexOf(timeoutLine(30)) + 1), expected);
      } else assert.equal(result.status, 1, result.log.join('\n'));
      assert.deepEqual(failureLines(result.log), expected);
      for (const sentinel of [bodySentinel, 'unique-static-encoding']) assert.ok(!result.log.join('\n').includes(sentinel));
    });
  }
}

test('only changing static GET bytes fails readiness and contract', async t => {
  for (const [id, path] of staticPaths) {
    await t.test(id, t => staticFailure(t, [id, path], answer => {
      if (id === 'C8') answer.body[0] ^= 1;
      else substitute(answer);
    }, [bodyMismatch(id, path)]));
  }
  const [id, path] = staticPaths[0];
  await t.test('truncated C5', t => staticFailure(t, [id, path],
    answer => { answer.body = answer.body.subarray(0, -1); }, [bodyMismatch(id, path)]));
});

test('any Content-Encoding on a static GET fails readiness and contract', async t => {
  for (const [id, path] of staticPaths) {
    for (const gzipBody of [true, false]) {
      const expected = [id + ' GET ' + path + ' failed: Content-Encoding must be absent (observed 1 fields)'];
      if (gzipBody) expected.push(bodyMismatch(id, path));
      await t.test(id + (gzipBody ? ' gzip bytes' : ' raw bytes'), t => staticFailure(t, [id, path], answer => {
        answer.headers['Content-Encoding'] = 'gzip';
        if (gzipBody) answer.body = gzipSync(answer.body);
      }, expected));
    }
  }
  for (const encoding of [['gzip', 'identity'], 'unique-static-encoding', '', 'identity']) {
    const fields = Array.isArray(encoding) ? encoding.length : 1;
    await t.test(JSON.stringify(encoding), t => staticFailure(t, staticPaths[1],
      answer => { answer.headers['Content-Encoding'] = encoding; },
      ['C8 GET /nested/b.png failed: Content-Encoding must be absent (observed ' + fields + ' fields)'], { local: true }));
  }
});

test('a page has one HTML type, with or without a charset', async () => {
  for (const [type, status] of [
    ['text/html', 0], ['Text/HTML; charset=utf-8', 0], ['text/plain', 1], ['text/html-sandboxed', 1],
    ['text/html, text/plain', 1], [['text/html', 'text/html'], 1], [undefined, 1],
  ]) {
    const result = await run({ change: (probe, request, answer) => {
      if (probe.path !== '/privacy/') return;
      if (type === undefined) delete answer.headers['Content-Type'];
      else answer.headers['Content-Type'] = type;
    } });
    assert.equal(result.status, status, String(type) + '\n' + result.log.join('\n'));
  }
});

test('a plain page GET must equal its file and carry no encoding', async t => {
  const candidate = syntheticCandidate(t);
  const plainPage = (probe, request) => probe.id === 'C1' && request.method === 'GET' && !browserAccept(request);
  for (const check of [ready, run]) {
    const changed = await check({ candidate, change: (probe, request, answer) => {
      if (plainPage(probe, request)) answer.body += previous;
    } });
    assert.notEqual(changed.status, 0, changed.log.join('\n'));
    assert.ok(failureLines(changed.log).includes(bodyMismatch('C1', '/')), changed.log.join('\n'));
  }
  const encoded = await run({ candidate, change: (probe, request, answer) => {
    if (plainPage(probe, request)) answer.headers['Content-Encoding'] = 'br';
  } });
  assert.equal(encoded.status, 1, encoded.log.join('\n'));
});

test('any Content-Encoding on a page HEAD fails in full and local modes', async t => {
  const pages = scriptedRoutes().filter(probe => probe.id === 'C1').map(probe => probe.path);
  for (const [local, encoding, name = 'Content-Encoding'] of [
    [false, 'gzip'], [true, 'gzip'], [false, 'identity'], [true, 'unique-page-encoding'],
    [false, ['gzip', 'identity']], [true, ''], [false, 'gzip', 'content-encoding'],
  ]) {
    const fields = Array.isArray(encoding) ? encoding.length : 1;
    await t.test((local ? 'local ' : 'full ') + name + ' ' + JSON.stringify(encoding), async () => {
      const { status, log } = await run({ local, change: (probe, request, answer) => {
        if (request.method === 'HEAD' && probe.id === 'C1') answer.headers[name] = encoding;
      } });
      assert.deepEqual(failureLines(log), pages.map(path =>
        'C1 HEAD ' + path + ' failed: Content-Encoding must be absent (observed ' + fields + ' fields)'));
      assert.equal(status, 1, log.join('\n'));
      assert.ok(!log.join('\n').includes('unique-page-encoding'));
    });
  }
});

test('Content-Encoding on other HEAD responses passes in full and local modes', async () => {
  for (const local of [false, true]) {
    const { status, log } = await run({ local, change: (probe, request, answer) => {
      if (request.method === 'HEAD' && probe.id !== 'C1') answer.headers['Content-Encoding'] = 'gzip';
    } });
    assert.equal(status, 0, log.join('\n'));
  }
});

test('plain error page GETs can change bytes while keeping their markers', async t => {
  const candidate = syntheticCandidate(t);
  for (const check of [ready, run]) {
    const changed = new Set();
    const result = await check({ candidate, change: (probe, request, answer) => {
      if (['C4', 'C6', 'C7'].includes(probe.id) && request.method === 'GET' && !browserAccept(request)) {
        changed.add(probe.id);
        answer.body += previous;
      }
    } });
    assert.equal(result.status, 0, result.log.join('\n'));
    assert.deepEqual(changed, new Set(['C4', 'C6', 'C7']));
  }
});

test('a missing required static file fails before making any request', async t => {
  let requests = 0;
  const base = await server(t, (_, response) => { requests++; response.writeHead(500).end(); });
  for (const file of ['site.webmanifest', 'intro-gate.js']) {
    await t.test(file, async t => {
      const candidate = syntheticCandidate(t);
      rmSync(join(candidate, file));
      const expected = { message: 'Candidate is missing /' + file };
      let clock = 0;
      const options = { candidate, limit: 30_000, log: () => {}, now: () => clock, sleep: async ms => { clock += ms; } };
      await Promise.all([
        assert.rejects(waitForCandidate(base, options), expected),
        assert.rejects(checkLive(base, options), expected),
        Promise.resolve().then(() => assert.throws(() => candidateProbes(candidate), expected)),
      ]);
      assert.equal(requests, 0);
      for (const flags of [[], ['--wait', '30']]) {
        const result = await node('tools/check-live.mjs', [base, '--candidate', candidate, ...flags], { env: {} });
        assert.equal(result.code, 1);
        assert.equal(result.stderr.trim(), expected.message);
        assert.equal(result.stdout, '');
      }
      assert.equal(requests, 0);
    });
  }
  for (const file of ['index.html', '_astro']) {
    const candidate = syntheticCandidate(t);
    rmSync(join(candidate, file), { recursive: true });
    assert.throws(() => candidateProbes(candidate), { message: 'Build the candidate with npm run build first' });
  }
});

test('readiness waits for the candidate page and then runs the contract check once', async () => {
  const result = await ready({ change: stalePage(2) });
  assert.equal(result.served, true, result.log.join('\n'));
  assert.equal(result.status, 0, result.log.join('\n'));
  const rounds = roundLines(result.log);
  assert.equal(rounds.length, 5, result.log.join('\n'));
  assert.ok(rounds.slice(0, 2).every(line => !/: (\d+) of \1 /.test(line)), rounds.join('\n'));
  assert.ok(rounds.slice(2).every(line => /: (\d+) of \1 /.test(line)), rounds.join('\n'));
  assert.ok(result.log.includes('readiness: candidate served after 20 s (3 consecutive rounds)'), result.log.join('\n'));
  assert.ok(!result.log.some(line => line.includes('failed')), result.log.join('\n'));
  assert.equal(result.log.at(-1), 'policy mode: opt-in');
});

test('a candidate never served times out and shows the last round\'s failures without any other probe', async () => {
  const result = await ready({ change: stalePage(Infinity), limit: 30_000 });
  assert.equal(result.served, false);
  const timeout = result.log.indexOf('readiness: timed out after 30 s waiting for the candidate');
  assert.ok(timeout > 0, result.log.join('\n'));
  assert.equal(roundLines(result.log).length, 6);
  assert.deepEqual(result.log.slice(timeout + 1), ['C1 GET / browser identity failed: body differs from the artifact\'s file']);
  assert.ok(result.requests.every(request => request.method === 'GET' && request.path !== policy.path &&
    request.acceptEncoding === 'identity'), JSON.stringify(result.requests));
  assert.ok(!result.log.includes('Hosting contract passed'));
});

test('readiness needs consecutive passing rounds when an edge flips between versions', async () => {
  let seen = 0;
  const result = await ready({ change: (probe, request, answer) => {
    if (probe.path === '/' && identityBrowser(request) && ++seen === 2) answer.body += previous;
  } });
  assert.equal(result.status, 0, result.log.join('\n'));
  const rounds = roundLines(result.log);
  assert.equal(rounds.length, 5, result.log.join('\n'));
  assert.match(rounds[0], /: (\d+) of \1 /);
  assert.doesNotMatch(rounds[1], /: (\d+) of \1 /);
  assert.ok(result.log.includes('readiness: candidate served after 20 s (3 consecutive rounds)'), result.log.join('\n'));
});

test('readiness waits for a previous header as well as a previous body', async () => {
  const header = count => staleFor(count, (probe, request) => probe.id === 'C10' && request.method === 'GET',
    answer => { answer.headers['Cache-Control'] = 'public, max-age=60'; });
  const waited = await ready({ change: header(2) });
  assert.equal(waited.status, 0, waited.log.join('\n'));
  assert.equal(roundLines(waited.log).length, 5, waited.log.join('\n'));
  const unwaited = await run({ change: header(1) });
  assert.equal(unwaited.status, 1, unwaited.log.join('\n'));
  assert.ok(unwaited.log.includes('C10 GET /intro-gate.js failed: Cache-Control must occur once with the contract value (observed 1 fields)'),
    unwaited.log.join('\n'));
});

test('a refused readiness request counts as not ready and the wait goes on', async () => {
  let first = true;
  const result = await ready({ change: (probe, request) => {
    if (first) { first = false; request.socket.destroy(); }
  } });
  assert.equal(result.status, 0, result.log.join('\n'));
  assert.equal(roundLines(result.log).length, 4, result.log.join('\n'));
  assert.doesNotMatch(roundLines(result.log)[0], /: (\d+) of \1 /);
  const unreadable = await ready({ limit: 30_000, change: (probe, request) => {
    if (probe.id === 'C10') request.socket.destroy();
  } });
  assert.equal(unreadable.served, false);
  assert.deepEqual(unreadable.log.filter(line => line.includes(' failed: ')),
    ['C10 GET /intro-gate.js failed: could not read the response']);
});

test('readiness never echoes a body or header value and prints whole seconds', async () => {
  const marker = 'reflected-previous-value';
  const change = (probe, request, answer) => {
    if (request.method !== 'GET') return;
    if (answer.body) answer.body += marker;
    answer.headers['Cache-Control'] = marker;
    answer.headers['X-Frame-Options'] = marker;
  };
  for (const options of [{ change, limit: 30_000 }, { change: undefined }]) {
    const result = await ready({ ...options, step: 123.4 });
    assert.ok(!result.log.join('\n').includes(marker), result.log.join('\n'));
    const readiness = result.log.filter(line => line.startsWith('readiness'));
    assert.ok(readiness.length > 1);
    for (const line of readiness) assert.ok(readinessForms.some(form => form.test(line)), line);
    for (const line of result.log.filter(line => /^C\d/.test(line))) assert.match(line, probeLine);
  }
});

test('--wait runs readiness through the CLI, exits 0 when served and 4 on timeout', async t => {
  const fresh = await startScriptedServer({ staging: true });
  const stale = await startScriptedServer({ staging: true, change: stalePage(Infinity) });
  const candidate = syntheticCandidate(t);
  const limit = artifactLength(candidate, 'index.html') + allowance;
  const oversized = await startScriptedServer({ candidate, staging: true, change: (probe, request, answer) => {
    if (plainHome(probe, request)) answer.body = answer.body.padEnd(limit + 1, sentinel);
  } });
  const fixtures = [fresh, stale, oversized];
  t.after(() => Promise.all(fixtures.map(fixture => new Promise(resolve => fixture.server.close(resolve)))));
  const started = Date.now();
  const [served, timedOut, over] = await Promise.all(fixtures.map(fixture =>
    node('tools/check-live.mjs', ['http://' + fixture.connect, '--staging', '--wait', '30',
      ...(fixture === oversized ? ['--candidate', candidate] : []),
    ], { env: {} })));
  assert.equal(served.code, 0, served.stdout + served.stderr);
  const lines = served.stdout.trimEnd().split('\n');
  assert.equal(lines.filter(line => line.startsWith('readiness round ')).length, 3, served.stdout);
  assert.ok(lines.some(line => /^readiness: candidate served after 1\d s \(3 consecutive rounds\)$/.test(line)), served.stdout);
  assert.equal(lines.at(-2), 'Hosting contract passed');
  assert.equal(timedOut.code, 4, timedOut.stdout + timedOut.stderr);
  assert.match(timedOut.stdout, /^readiness: timed out after 3\d s waiting for the candidate$/m);
  assert.equal(timedOut.stdout.trimEnd().split('\n').at(-1), 'C1 GET / browser identity failed: body differs from the artifact\'s file');
  assert.ok(stale.requests.every(request => request.method === 'GET' && request.path !== policy.path));
  assert.ok(Date.now() - started >= 30_000);
  assert.equal(over.code, 4, over.stdout + over.stderr);
  assert.deepEqual(failureLines(over.stdout.trimEnd().split('\n')), [bodyLimit('C1 GET /', limit)]);
  assert.ok(oversized.requests.length >= roundSize(candidate));
  assert.ok(oversized.requests.every(request => request.method === 'GET' && request.path !== policy.path &&
    request.acceptEncoding === 'identity'));
});

test('--wait takes one whole number of seconds from 30 to 600', async () => {
  for (const wait of [[], ['29'], ['601'], ['1.5'], ['abc'], ['30', '--wait', '30']]) {
    const result = await node('tools/check-live.mjs', [staging, '--connect', '127.0.0.1:9', '--wait', ...wait], { env: {} });
    assert.equal(result.code, 1, wait.join(' '));
    assert.match(result.stderr, /^Usage: check-live\.mjs .*\[--wait SECONDS\]$/m, wait.join(' '));
  }
});

test('--wait refuses a bad --expect-country before waiting', async () => {
  const started = Date.now();
  const result = await node('tools/check-live.mjs',
    [staging, '--connect', '127.0.0.1:9', '--wait', '30', '--expect-country', 'GB'], { env: {} });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^Expected country must be US or non-US$/m);
  assert.doesNotMatch(result.stdout, /readiness/);
  assert.ok(Date.now() - started < 10_000);
});

test('readiness requires a finite non-negative limit in either clock mode', async t => {
  const candidate = syntheticCandidate(t);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const expected = { message: 'Readiness limit must be a finite non-negative number of milliseconds' };
  for (const now of [() => assert.fail('invalid limit reached the clock'), Date.now]) {
    for (const limit of [undefined, -1, NaN, Infinity, '30000', null]) {
      await assert.rejects(waitForCandidate('http://127.0.0.1:9', { candidate, limit, now }), expected);
    }
  }
  assert.equal(timeout.mock.callCount(), 0);
});

function roundSize(candidate) {
  return scriptedRoutes(candidate).filter(probe => !['C11', 'C12'].includes(probe.id))
    .reduce((count, probe) => count + (classes[probe.id].browser ? 2 : 1), 0);
}

test('the injected readiness clock stops dispatch during a round and prevents expired success', async t => {
  for (const expiryRound of [1, 3]) {
    await t.test('round ' + expiryRound, async t => {
      const candidate = syntheticCandidate(t);
      const timeout = t.mock.method(AbortSignal, 'timeout');
      let clock = 0;
      let round = 0;
      const sleeps = [];
      const result = await ready({ candidate, limit: 30_000, now: () => clock, sleep: async ms => {
        sleeps.push(ms);
        clock += ms;
      }, change: (probe, request, answer) => {
        if (probe.path === '/' && !browserAccept(request)) round++;
        if (round !== expiryRound) return;
        if (expiryRound === 1 && probe.path === '/' && identityBrowser(request)) answer.body += previous;
        if (probe.id === 'C5') clock = 30_000;
      } });
      assert.equal(timeout.mock.callCount(), 0);
      assert.equal(result.served, false, result.log.join('\n'));
      assert.deepEqual(sleeps, Array(expiryRound - 1).fill(5_000));
      assert.equal(result.requests.length, (expiryRound - 1) * roundSize(candidate) + 9);
      assert.equal(result.requests.at(-1).path, '/_astro/new.js');
      assert.equal(roundLines(result.log).length, expiryRound);
      assert.deepEqual(result.log.slice(expiryRound - 1), [
        'readiness round ' + expiryRound + ': ' + (expiryRound === 1 ? 8 : 9) + ' of ' + roundSize(candidate) + ' requests pass',
        timeoutLine(30),
        ...(expiryRound === 1 ? [bodyMismatch('C1', '/ browser identity')] : []),
      ]);
    });
  }
  await t.test('sleep is capped to the remaining budget', async t => {
    const candidate = syntheticCandidate(t);
    const timeout = t.mock.method(AbortSignal, 'timeout');
    const sleeps = [];
    let clock = 0;
    const result = await ready({
      candidate, change: stalePage(Infinity), limit: 30_000, interval: 11_000, now: () => clock,
      sleep: async ms => { sleeps.push(ms); clock += ms; },
    });
    assert.equal(timeout.mock.callCount(), 0);
    assert.equal(result.served, false);
    assert.deepEqual(sleeps, [11_000, 11_000, 8_000]);
    assert.deepEqual(result.log.slice(3), [timeoutLine(30), bodyMismatch('C1', '/ browser identity')]);
  });
});

async function outstandingGet(t, candidate, change, options) {
  const routes = scriptedRoutes(candidate);
  const readPage = file => readFileSync(join(candidate, file), 'utf8');
  const requests = [];
  const closedWhileWaiting = [];
  const log = [];
  let round = 0;
  const base = await server(t, (request, response) => {
    if (request.url === '/' && !browserAccept(request)) round++;
    requests.push(request.url);
    const probe = routes.find(probe => probe.path === request.url);
    const answer = replyFor(probe, request.method, 'staging.ironafs.org', 'non-US', readPage);
    const send = () => response.writeHead(answer.status, answer.headers).end(answer.body);
    if (change(round, probe, request, answer)) {
      const fallback = setTimeout(send, 3_000);
      closedWhileWaiting.push(new Promise(resolve => response.once('close', () => {
        clearTimeout(fallback);
        resolve(!response.writableEnded);
      })));
    } else send();
  });
  const served = await waitForCandidate(base, { candidate, staging: true, log: line => log.push(line), ...options });
  return { served, requests, log, cancelled: await Promise.all(closedWhileWaiting) };
}

test('readiness cancellation selects failures from the interrupted or preceding round', async t => {
  for (const interruptedFailure of [false, true]) {
    await t.test(interruptedFailure ? 'interrupted C5' : 'preceding C10', async t => {
      const candidate = syntheticCandidate(t);
      const controller = new AbortController();
      const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
      const heldPath = interruptedFailure ? '/site.webmanifest' : '/';
      const result = await outstandingGet(t, candidate, (round, probe, request, answer) => {
        if (probe.id === 'C10' || (round === 2 && interruptedFailure && probe.id === 'C5')) substitute(answer);
        if (round !== 2 || probe.path !== heldPath) return false;
        controller.abort();
        return true;
      }, { limit: 1_000, interval: 1_000, sleep: async ms => {
        if (controller.signal.aborted) await delay(ms);
      } });
      assert.equal(timeout.mock.callCount(), 1);
      assert.equal(timeout.mock.calls[0].arguments[0], 1_000);
      assert.equal(result.served, false, result.log.join('\n'));
      assert.deepEqual(result.cancelled, [true]);
      assert.equal(result.requests.at(-1), heldPath);
      assert.equal(roundLines(result.log).length, 2);
      assert.match(result.log[2], /^readiness: timed out after \d+ s waiting for the candidate$/);
      assert.deepEqual(result.log.slice(3), [interruptedFailure ?
        bodyMismatch('C5', '/_astro/new.js') : bodyMismatch('C10', '/intro-gate.js')]);
    });
  }
});

test('the real readiness deadline cancels an outstanding GET without reviving old failures', async t => {
  for (const heldRound of [1, 3]) {
    await t.test('round ' + heldRound, async t => {
      const candidate = syntheticCandidate(t);
      const result = await outstandingGet(t, candidate, (round, probe, request, answer) => {
        if (heldRound === 3 && round === 1 && probe.id === 'C10') substitute(answer);
        return round === heldRound && probe.path === '/';
      }, { limit: 2_000, interval: 5 });
      assert.equal(result.served, false, result.log.join('\n'));
      assert.deepEqual(result.cancelled, [true]);
      assert.equal(result.requests.length, (heldRound - 1) * roundSize(candidate) + 1);
      const size = roundSize(candidate);
      assert.deepEqual(roundLines(result.log), [
        ...(heldRound === 3 ? [
          'readiness round 1: ' + (size - 1) + ' of ' + size + ' requests pass',
          'readiness round 2: ' + size + ' of ' + size + ' requests pass',
        ] : []),
        'readiness round ' + heldRound + ': 0 of ' + size + ' requests pass',
      ]);
      assert.equal(result.log.length, heldRound + 1);
      assert.match(result.log.at(-1), /^readiness: timed out after \d+ s waiting for the candidate$/);
      assert.deepEqual(failureLines(result.log), []);
    });
  }
});

test('a readiness signal expiring during sleep preserves the completed round without starting another', async t => {
  const candidate = syntheticCandidate(t);
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const limit = 30_000;
  const start = Date.now();
  const slept = [];
  const result = await ready({
    candidate, limit, now: Date.now, change: (probe, request, answer) => {
      if (probe.id === 'C10') substitute(answer);
    },
    sleep: async ms => {
      slept.push(ms);
      controller.abort();
      if (slept.length > 1) throw new Error('readiness slept again after cancellation');
    },
  });
  assert.equal(timeout.mock.callCount(), 1);
  assert.equal(result.served, false);
  assert.ok(Date.now() - start < limit);
  assert.deepEqual(slept, [5_000]);
  assert.equal(result.requests.length, roundSize(candidate));
  assert.equal(roundLines(result.log).length, 1);
  assert.match(result.log[1], /^readiness: timed out after \d+ s waiting for the candidate$/);
  assert.deepEqual(result.log.slice(2), [bodyMismatch('C10', '/intro-gate.js')]);
});

test('a candidate file name cannot add a line to the log', async t => {
  const forged = 'x\nreadiness: candidate served after 0 s (3 consecutive rounds)';
  const candidate = syntheticCandidate(t, { directory: 'dist', pages: {
    [forged + '/index.html']: '<title>Forged</title><link rel="canonical" href="https://example.invalid/x/">',
  } });
  const fixture = await startScriptedServer({ candidate, staging: true });
  t.after(() => new Promise(resolve => fixture.server.close(resolve)));
  const log = [];
  let clock = 0;
  assert.equal(await waitForCandidate(staging, {
    connect: fixture.connect, staging: true, candidate, limit: 30_000, log: line => log.push(line),
    now: () => clock, sleep: async ms => { clock += ms; },
  }), false);
  const lines = log.join('\n').split('\n');
  assert.ok(!lines.some(line => /^readiness: candidate served after \d+ s \(\d+ consecutive rounds\)$/.test(line)), lines.join('\n'));
  assert.ok(lines.some(line => line.includes('%0A') && line.includes(' failed: ')), lines.join('\n'));
});

const allowance = 65_536;
const sentinel = 'untrusted-response-value';
const artifactLength = (candidate, file) => readFileSync(join(candidate, file)).length;
const plainHome = (probe, request) => probe.path === '/' && request.method === 'GET' && !browserAccept(request);
const gzipHome = (probe, request) => probe.path === '/' && request.method === 'GET' &&
  request.headers['accept-encoding'] === 'gzip';
const bodyLimit = (label, limit) => label + ' failed: response body exceeded ' + limit + ' bytes';
const rawLimit = 'C1 HEAD / failed: raw HEAD response exceeded 65536 bytes';
const decodedLimit = length => 'C1 GET / browser gzip failed: decoded gzip body exceeded ' + (length + 1) + ' bytes';

test('inclusive response body allowances preserve the ordinary assertions', async t => {
  const candidate = syntheticCandidate(t);
  const at404 = '404.html';
  const policyPath = policy.path;
  for (const [id, path, method, size, within, shape, rate, spoof] of [
    ['C1', '/', 'GET', 'index.html', 'artifact'],
    ['C1', '/new/', 'GET', 'new/index.html', 'artifact', 'identity'],
    ['C1', '/', 'GET', 'index.html', 'artifact', 'gzip'],
    ['C2', '/new', 'GET', allowance],
    ['C3', '/404.html', 'GET', allowance],
    ['C4', '/404', 'GET', at404],
    ['C4', '/404', 'GET', at404, 'artifact', 'identity'],
    ['C6', '/_astro/hosting-probe-missing.js', 'GET', at404],
    ['C7', '/hosting-probe-missing/', 'GET', at404],
    ['C7', '/hosting-probe-missing/', 'GET', at404, 'artifact', 'identity'],
    ['C5', '/_astro/new.js', 'GET', '_astro/new.js', 'artifact'],
    ['C8', '/nested/b.png', 'GET', 'nested/b.png', 'artifact'],
    ['C9', '/site.webmanifest', 'GET', 'site.webmanifest', 'artifact'],
    ['C10', '/intro-gate.js', 'GET', 'intro-gate.js', 'artifact'],
    ['C11', policyPath, 'GET', 1_024, 'unexpected policy body'],
    ['C11', policyPath, 'GET', 1_024, 'unexpected policy body', undefined, false, spoofed[0]],
    ['C12', policyPath, 'POST', 1_024, 'expected an empty body'],
    ['C12', policyPath, 'PUT', 1_024, 'expected an empty body'],
    ['C11', policyPath, 'GET', 262_144, undefined, undefined, true],
    ['C12', policyPath, 'POST', 262_144, undefined, undefined, true],
    ['C12', policyPath, 'PUT', 262_144, undefined, undefined, true],
  ]) {
    const label = [id, method, path, shape && 'browser ' + shape,
      spoof && 'spoof ' + Object.entries(spoof)[0].join(': ')].filter(Boolean).join(' ');
    const limit = typeof size === 'number' ? size : artifactLength(candidate, size) + allowance;
    const prefix = label + (rate ? ' with 429' : '');
    const change = length => (probe, request, answer) => {
      if (probe.path !== path || request.method !== method || browserAccept(request) !== Boolean(shape) ||
        (shape && request.headers['accept-encoding'] !== shape) ||
        (spoof ? !isSpoofed(request, spoof) : spoofed.some(fields => isSpoofed(request, fields)))) return;
      if (rate) rateLimit(answer);
      const body = Buffer.alloc(length, sentinel);
      Buffer.from(answer.body).copy(body);
      answer.body = body;
    };
    await t.test(prefix + ' at the limit', async () => {
      const result = await run({ candidate, change: change(limit), compress: shape !== 'gzip', local: shape === 'gzip' });
      assert.equal(result.status, rate ? 3 : within ? 1 : 0, result.log.join('\n'));
      assert.deepEqual(failureLines(result.log), within ? [
        within === 'artifact' ? bodyMismatch(id, label.slice((id + ' GET ').length)) : label + ' failed: ' + within,
      ] : []);
    });
    await t.test(prefix + ' one byte over', async () => {
      const result = await run({ candidate, change: change(limit + 1), compress: shape !== 'gzip', local: shape === 'gzip' });
      assert.deepEqual(failureLines(result.log), [bodyLimit(label, limit)]);
      assert.equal(result.status, 1);
      assert.ok(!result.log.join('\n').includes(sentinel));
    });
  }
});

function headBlock(answer) {
  const fields = Object.entries(answer.headers).map(([name, value]) => name + ': ' + value);
  return Buffer.from(['HTTP/1.1 ' + answer.status + ' Fixture', ...fields, 'Connection: close', '', ''].join('\r\n'));
}

test('the raw HEAD allowance includes informational headers, final headers and body', async t => {
  const candidate = syntheticCandidate(t);
  for (const rate of [false, true]) {
    for (const extra of [0, 1]) {
      const label = rate ? 'C11 HEAD ' + policy.path : 'C1 HEAD /';
      await t.test(label + ' at ' + (allowance + extra) + ' bytes', async () => {
        const result = await run({ candidate, stream: (probe, request, _, answer) => {
          if (request.method !== 'HEAD' || probe.path !== (rate ? policy.path : '/')) return false;
          if (rate) rateLimit(answer);
          const headers = headBlock(answer);
          const wire = Buffer.alloc(allowance + extra, sentinel);
          const info = Buffer.from('HTTP/1.1 103 Early Hints\r\nX-Fixture: yes\r\n\r\n');
          info.copy(wire);
          headers.copy(wire, info.length);
          request.socket.end(wire);
          return true;
        } });
        assert.equal(result.status, 1);
        assert.deepEqual(failureLines(result.log), [label + (extra ?
          ' failed: raw HEAD response exceeded 65536 bytes' : ' failed: expected an empty body')]);
      });
    }
  }
});

test('the gzip decoded allowance admits a one-byte difference and rejects two bytes', async t => {
  const candidate = syntheticCandidate(t);
  const length = artifactLength(candidate, 'index.html');
  for (const extra of [1, 2]) {
    await t.test('artifact plus ' + extra, async () => {
      const result = await run({ candidate, change: (probe, request, answer) => {
        if (!gzipHome(probe, request)) return;
        answer.headers['Content-Encoding'] = 'gzip';
        answer.body = gzipSync(answer.body + 'x'.repeat(extra));
      } });
      assert.equal(result.status, 1);
      assert.deepEqual(failureLines(result.log), [extra === 1 ?
        bodyMismatch('C1', '/ browser gzip') : decodedLimit(length)]);
    });
  }
});

test('the received gzip allowance is inclusive even with a matching decoded body', async t => {
  const candidate = syntheticCandidate(t);
  const limit = artifactLength(candidate, 'index.html') + allowance;
  for (const extra of [0, 1]) {
    await t.test('received ' + (limit + extra), async () => {
      const result = await run({ candidate, change: (probe, request, answer) => {
        if (!gzipHome(probe, request)) return;
        const member = gzipSync(answer.body);
        answer.headers['Content-Encoding'] = 'gzip';
        answer.body = Buffer.alloc(limit + extra); // Gzip padding leaves the decoded length unchanged.
        member.copy(answer.body);
      } });
      assert.deepEqual(failureLines(result.log), extra ? [bodyLimit('C1 GET / browser gzip', limit)] : []);
      assert.equal(result.status, extra ? 1 : 0);
    });
  }
});

test('a poster-sized C5 passes both phases and its allowance follows the selected file size', async t => {
  const candidate = syntheticCandidate(t);
  const file = '_astro/new.js';
  for (const length of [1_369_154, 23]) {
    writeFileSync(join(candidate, file), Buffer.alloc(length, 0xbc));
    const pass = await ready({ candidate });
    assert.equal(pass.served, true, pass.log.join('\n'));
    assert.equal(pass.status, 0, pass.log.join('\n'));
    await t.test('one byte over with C5 size ' + length, async () => {
      const result = await run({ candidate, change: (probe, request, answer) => {
        if (probe.id === 'C5' && request.method === 'GET') answer.body = Buffer.alloc(length + allowance + 1);
      } });
      assert.equal(result.status, 1);
      assert.deepEqual(failureLines(result.log), [bodyLimit('C5 GET /' + file, length + allowance)]);
    });
  }
});

test('malformed gzip gives a fixed decode failure and still checks status and headers', async t => {
  const candidate = syntheticCandidate(t);
  const label = 'C1 GET / browser gzip';
  for (const [name, body] of [
    ['invalid bytes', Buffer.from(sentinel)], ['no received bytes', Buffer.alloc(0)], ['valid empty member', gzipSync('')],
  ]) {
    await t.test(name, async () => {
      const result = await run({ candidate, change: (probe, request, answer) => {
        if (!gzipHome(probe, request)) return;
        if (name === 'invalid bytes') {
          answer.status = 201;
          answer.headers['Set-Cookie'] = sentinel;
        }
        answer.headers['Content-Encoding'] = 'gzip';
        answer.body = body;
      } });
      assert.equal(result.status, 1);
      assert.ok(result.log.includes(label + ' content-encoding: gzip'));
      assert.deepEqual(failureLines(result.log), [
        ...(name === 'invalid bytes' ? [
          label + ' failed: Set-Cookie must be absent (observed 1 fields)',
          label + ' failed: status expected 200, received 201',
        ] : []),
        ...(name === 'valid empty member' ? [
          label + ' failed: body does not identify the candidate page', bodyMismatch('C1', '/ browser gzip'),
        ] : [label + ' failed: could not decode the gzip body']),
      ]);
      assert.ok(!result.log.join('\n').includes(sentinel));
    });
  }
});

test('requestMs is validated before dispatch or readiness timing in either clock mode', async t => {
  const candidate = syntheticCandidate(t);
  let requests = 0;
  const base = await server(t, (_, response) => { requests++; response.writeHead(500).end(); });
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const expected = { message: 'Request limit must be an integer from 1 to 30000 milliseconds' };
  for (const requestMs of [0, -1, 1.5, 30001, NaN, Infinity, '1000', null]) {
    await t.test(String(requestMs), async () => {
      const calls = await Promise.allSettled([
        checkLive(base, { candidate, requestMs, log: () => {} }),
        waitForCandidate(base, { candidate, requestMs, limit: 100, log: () => {} }),
        waitForCandidate(base, { candidate, requestMs, limit: 100, now: () => assert.fail('reached the clock') }),
      ]);
      assert.deepEqual(calls.map(call => call.reason?.message), Array(3).fill(expected.message));
    });
  }
  assert.equal(requests, 0);
  assert.equal(timeout.mock.callCount(), 0);
});

// The observation is registered before writing and collected before server teardown.
function holdOpen(observations, transport, first, next, start = () => {}) {
  let serverEnded = false;
  let writes = 0;
  const write = chunk => {
    if (transport.destroyed) return;
    transport.write(chunk);
    writes++;
  };
  const fallback = setTimeout(() => {
    serverEnded = true;
    transport.destroy();
  }, 5_000);
  const ticks = setInterval(() => write(next(writes)), 25);
  observations.push(new Promise(resolve => transport.once('close', () => {
    clearTimeout(fallback);
    clearInterval(ticks);
    resolve({ serverEnded, writes, writableEnded: transport.writableEnded });
  })));
  start();
  write(first);
  return true;
}

const byte = () => 'x';

async function openCheck(t, candidate, stream, check) {
  const observations = [];
  const fixture = await startScriptedServer({
    candidate, stream: (...args) => stream(observations, ...args),
  });
  t.after(() => new Promise(resolve => fixture.server.close(resolve)));
  const log = [];
  const result = await check(staging, {
    candidate, connect: fixture.connect, staging: true, log: line => log.push(line),
  });
  return { result, log, requests: fixture.requests, closed: await Promise.all(observations) };
}

function assertPeerClosed(closed, { http = true, minimum = 2 } = {}) {
  assert.equal(closed.serverEnded, false, 'server fallback closed the stream');
  if (http) assert.equal(closed.writableEnded, false);
  assert.ok(closed.writes >= minimum, 'only ' + closed.writes + ' writes before closure');
}

test('an open undeclared-length GET crosses the body cap in each phase', async t => {
  for (const phase of ['contract', 'readiness']) {
    await t.test(phase, async t => {
      const candidate = syntheticCandidate(t);
      const limit = artifactLength(candidate, 'index.html') + allowance;
      let clock = 0;
      const result = await openCheck(t, candidate, (observations, probe, request, response, answer) => {
        if (!plainHome(probe, request)) return false;
        const first = Buffer.alloc(limit, sentinel);
        Buffer.from(answer.body).copy(first);
        return holdOpen(observations, response, first, byte, () => response.writeHead(answer.status, answer.headers));
      }, (base, options) => phase === 'contract' ? checkLive(base, options) : waitForCandidate(base, {
        ...options, limit: 5_000, now: () => clock, sleep: async ms => { clock += ms; },
      }));
      assert.deepEqual(failureLines(result.log), [bodyLimit('C1 GET /', limit)]);
      assert.equal(result.closed.length, 1);
      assertPeerClosed(result.closed[0]);
      assert.equal(result.result, phase === 'contract' ? 1 : false);
      if (phase === 'readiness') {
        const size = roundSize(candidate);
        assert.deepEqual(result.log, [
          'readiness round 1: ' + (size - 1) + ' of ' + size + ' requests pass',
          timeoutLine(5), bodyLimit('C1 GET /', limit),
        ]);
        assert.equal(result.requests.length, size);
      }
    });
  }
});

test('an open raw HEAD crosses its cumulative cap before or after final headers', async t => {
  for (const complete of [false, true]) {
    await t.test(complete ? 'complete headers and excess body' : 'unterminated headers', async t => {
      const candidate = syntheticCandidate(t);
      const result = await openCheck(t, candidate, (observations, probe, request, _, answer) => {
        if (probe.path !== '/' || request.method !== 'HEAD') return false;
        const first = Buffer.alloc(allowance, sentinel);
        const info = Buffer.from('HTTP/1.1 103 Early Hints\r\nX-Fixture: yes\r\n\r\n');
        info.copy(first);
        const headers = complete ? headBlock(answer) : Buffer.from('HTTP/1.1 200 Fixture\r\nX-Unterminated: ');
        headers.copy(first, info.length);
        return holdOpen(observations, request.socket, first, byte);
      }, checkLive);
      assert.deepEqual(failureLines(result.log), [rawLimit]);
      assert.equal(result.result, 1);
      assert.equal(result.closed.length, 1);
      assertPeerClosed(result.closed[0], { http: false });
    });
  }
});

test('an open gzip response crosses either independent byte allowance', async t => {
  for (const received of [true, false]) {
    await t.test(received ? 'received' : 'decoded', async t => {
      const candidate = syntheticCandidate(t);
      const length = artifactLength(candidate, 'index.html');
      const limit = length + allowance;
      const empty = gzipSync('');
      const members = Buffer.concat(Array(Math.ceil((limit + 1) / empty.length) + 1).fill(empty));
      const result = await openCheck(t, candidate, (observations, probe, request, response, answer) => {
        if (!gzipHome(probe, request)) return false;
        const first = received ? members.subarray(0, limit) :
          gzipSync(Buffer.concat([readFileSync(join(candidate, 'index.html')), Buffer.from('x')]));
        const next = received ? writes => members.subarray(limit + writes - 1, limit + writes) : () => gzipSync('x');
        return holdOpen(observations, response, first, next, () => response.writeHead(answer.status, answer.headers));
      }, checkLive);
      assert.deepEqual(failureLines(result.log), [received ? bodyLimit('C1 GET / browser gzip', limit) : decodedLimit(length)]);
      assert.equal(result.result, 1);
      assert.equal(result.closed.length, 1);
      assertPeerClosed(result.closed[0]);
    });
  }
});

test('a malformed gzip member closes an open response before HTTP message end', async t => {
  const candidate = syntheticCandidate(t);
  const result = await openCheck(t, candidate, (observations, probe, request, response, answer) => {
    if (!gzipHome(probe, request)) return false;
    answer.headers['Content-Encoding'] = 'gzip';
    return holdOpen(observations, response, sentinel, byte, () => response.writeHead(answer.status, answer.headers));
  }, checkLive);
  assert.deepEqual(failureLines(result.log), ['C1 GET / browser gzip failed: could not decode the gzip body']);
  assert.ok(result.log.includes('C1 GET / browser gzip content-encoding: gzip'));
  assert.ok(!result.log.join('\n').includes(sentinel));
  assert.equal(result.result, 1);
  assert.equal(result.closed.length, 1);
  assertPeerClosed(result.closed[0], { minimum: 1 });
});

const requestTimeout = label => label + ' failed: request exceeded 1000 ms';

test('the contract total deadline cuts off drips in the body, HEAD and incomplete GET headers', async t => {
  for (const phase of ['GET body', 'HEAD', 'GET headers']) {
    await t.test(phase, async t => {
      const candidate = syntheticCandidate(t);
      const result = await openCheck(t, candidate, (observations, probe, request, response, answer) => {
        if (phase === 'HEAD') {
          if (probe.path !== '/' || request.method !== 'HEAD') return false;
          return holdOpen(observations, request.socket, headBlock(answer), byte);
        }
        if (!plainHome(probe, request)) return false;
        if (phase === 'GET headers') {
          return holdOpen(observations, request.socket, 'HTTP/1.1 200 Fixture\r\nX-Unterminated: ', byte);
        }
        return holdOpen(observations, response, byte(), byte, () => response.writeHead(answer.status, answer.headers));
      }, (base, options) => checkLive(base, { ...options, requestMs: 1_000 }));
      assert.deepEqual(failureLines(result.log), [requestTimeout('C1 ' + (phase === 'HEAD' ? 'HEAD' : 'GET') + ' /')]);
      assert.equal(result.result, 1);
      assert.equal(result.closed.length, 1);
      assertPeerClosed(result.closed[0], { http: phase === 'GET body' });
    });
  }
});

test('a readiness request deadline fails round 1 and still allows later probes', async t => {
  const candidate = syntheticCandidate(t);
  const result = await openCheck(t, candidate, (observations, probe, request, response, answer) => {
    if (!plainHome(probe, request)) return false;
    return holdOpen(observations, response, byte(), byte, () => response.writeHead(answer.status, answer.headers));
  }, (base, options) => waitForCandidate(base, { ...options, limit: 3_000, requestMs: 1_000 }));
  const size = roundSize(candidate);
  assert.deepEqual(failureLines(result.log), [requestTimeout('C1 GET /')]);
  assert.equal(roundLines(result.log)[0], 'readiness round 1: ' + (size - 1) + ' of ' + size + ' requests pass');
  assert.equal(result.log.at(-2), timeoutLine(3));
  assert.equal(result.log.at(-1), requestTimeout('C1 GET /'));
  assert.equal(result.result, false);
  assert.ok(result.requests.length >= size && result.requests.length <= size + 1);
  assert.ok(result.requests.slice(1, size).some(request => request.path === '/intro-gate.js'));
  assert.ok(result.requests.every(request => request.method === 'GET' && request.path !== policy.path));
  assert.ok(result.closed.length >= 1 && result.closed.length <= 2);
  assertPeerClosed(result.closed[0]);
  if (result.closed[1]) assertPeerClosed(result.closed[1], { minimum: 0 });
});

test('the outer readiness deadline cancels a drip before a longer request deadline', async t => {
  const candidate = syntheticCandidate(t);
  let round = 0;
  const result = await openCheck(t, candidate, (observations, probe, request, response, answer) => {
    if (plainHome(probe, request) && ++round === 2) {
      return holdOpen(observations, response, byte(), byte, () => response.writeHead(answer.status, answer.headers));
    }
    if (round === 1 && probe.id === 'C10') substitute(answer);
    return false;
  }, (base, options) => waitForCandidate(base, { ...options, limit: 1_000, interval: 5, requestMs: 3_000 }));
  assert.equal(result.result, false);
  assert.equal(result.requests.length, roundSize(candidate) + 1);
  assert.equal(result.closed.length, 1);
  assertPeerClosed(result.closed[0]);
  assert.deepEqual(failureLines(result.log), [bodyMismatch('C10', '/intro-gate.js')]);
  assert.equal(roundLines(result.log).at(-1), 'readiness round 2: 0 of ' + roundSize(candidate) + ' requests pass');
  assert.deepEqual(result.log.slice(2), [timeoutLine(1), bodyMismatch('C10', '/intro-gate.js')]);
});

test('body limits take precedence over an independent C13 and never reflect response values', async t => {
  const candidate = syntheticCandidate(t);
  const limit = artifactLength(candidate, 'index.html') + allowance;
  const limited = await run({ candidate, change: rateLimitBaseline });
  assert.equal(limited.status, 3, limited.log.join('\n'));
  const result = await run({ candidate, change: (probe, request, answer) => {
    rateLimitBaseline(probe, request, answer);
    if (!plainHome(probe, request)) return;
    answer.body = answer.body.padEnd(limit + 1, sentinel);
    answer.headers['Set-Cookie'] = sentinel;
    answer.status = 429; // Only the policy path uses the C13 allowance.
  } });
  assert.deepEqual(failureLines(result.log), [bodyLimit('C1 GET /', limit)]);
  assert.equal(result.status, 1);
  assert.ok(result.log.some(line => line.includes('C13: rate limiting (unknown cause)')));
  assert.ok(!result.log.join('\n').includes(sentinel));
});

test('an unexpected policy status retains the requested probe allowance', async t => {
  const candidate = syntheticCandidate(t);
  const result = await run({ candidate, change: (probe, request, answer) => {
    if (probe.id !== 'C12' || request.method !== 'PUT') return;
    answer.status = 500;
    answer.body = Buffer.alloc(1_025, sentinel);
  } });
  assert.deepEqual(failureLines(result.log), [bodyLimit('C12 PUT ' + policy.path, 1_024)]);
  assert.equal(result.status, 1);
});

test('three passing readiness rounds suppress a transient body limit failure', async t => {
  const candidate = syntheticCandidate(t);
  let first = true;
  const limit = artifactLength(candidate, 'index.html') + allowance;
  const result = await ready({ candidate, change: (probe, request, answer) => {
    if (!first || !plainHome(probe, request)) return;
    first = false;
    answer.body = answer.body.padEnd(limit + 1, sentinel);
  } });
  const size = roundSize(candidate);
  assert.equal(result.served, true);
  assert.equal(result.status, 0);
  assert.deepEqual(roundLines(result.log), [1, 2, 3, 4].map(round =>
    'readiness round ' + round + ': ' + (round === 1 ? size - 1 : size) + ' of ' + size + ' requests pass'));
  assert.deepEqual(failureLines(result.log), []);
});
