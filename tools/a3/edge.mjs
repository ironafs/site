import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { headerValues } from '../check-live.mjs';
import { checkedAssets } from './browser.mjs';
import { assertPrivate, choice, edgeReply, evidence, operation, publicResult, staging, withInputs } from './private.mjs';
import { stagingGateKeyPattern } from '../../src/hosting/headers.mjs';
import contract from '../../tests/fixtures/hosting-contract.json' with { type: 'json' };

const { policy, classes, cache, security } = contract;
const paths = [policy.path, '/'];
const hostname = new URL(staging).hostname;
const check = ok => { if (!ok) throw new Error('Edge proof incomplete'); };
const resolve = async host => (await lookup(host, { all: true })).map(answer => answer.address);

function candidateHome() {
  check(checkedAssets().assets.has('index.html'));
  return readFileSync(new URL('../../scratch/a3/candidate/assets/index.html', import.meta.url));
}

function wrongKey() {
  const bytes = randomBytes(32);
  try { return bytes.toString('hex'); }
  finally { bytes.fill(0); }
}

function signature(status, code) {
  check([521, 522, 523, 524, 525, 526].includes(status) && status === code);
  return { status, code };
}

function classify({ status, rawHeaders, body }, path, expected, home) {
  const values = name => headerValues(rawHeaders, name);
  const field = (name, value) => check(isDeepStrictEqual(values(name), value === undefined ? [] : [value]));
  field('Location');
  field('Set-Cookie');
  field('Content-Encoding');
  const isPolicy = path === policy.path;
  if (expected === 'site') {
    const probe = isPolicy ? classes.C11 : classes.C1;
    check(status === probe.status);
    field(classes.C14.header, classes.C14.value);
    field('Cache-Control', cache[probe.cache]);
    for (const [name, value] of Object.entries(security)) field(name, value);
    if (isPolicy) {
      field('Content-Type', probe.type);
      field('Age');
      const cacheStatus = values('CF-Cache-Status');
      check(cacheStatus.length <= 1 && cacheStatus.every(value => ['BYPASS', 'DYNAMIC', 'MISS'].includes(value)));
      check(Object.values(policy.bodies).some(text => body.equals(Buffer.from(text))));
    } else check(body.equals(home));
    return evidence({ status, ok: true });
  }

  field('Server', 'cloudflare');
  const rays = values('CF-Ray');
  check(rays.length === 1 && /^[\da-f]{16,32}-[A-Z]{3}$/i.test(rays[0]));
  check(!values('Content-Type').some(type => /json/i.test(type)) && !values('X-IronAFS-A3-Marker').length);
  const text = body.toString('utf8').trim();
  check(!/rel=["']canonical|["']mode["']\s*:|<title>IronAFS/i.test(text));
  const codes = [...text.matchAll(/(?:error code:\s*|class="cf-error-code">)(\d{3,4})\b/gi)];
  const code = codes.length === 1 ? Number(codes[0][1]) : undefined;
  const plain = text === 'error code: ' + code;
  const page = /id="cf-error-details"/.test(text) && /Cloudflare/i.test(text);
  if (expected === 'block') {
    check(status === 403 && ((code === 1020 && (plain || page)) ||
      (!codes.length && page && /you have been blocked/i.test(text))));
    return evidence({ status, ok: true });
  }
  check(plain || page);
  return signature(status, code);
}

export function edgeSession({ lookup = resolve, fixture, home = candidateHome, wrong = wrongKey } = {}) {
  const pins = new Set();
  const signatures = new Map();
  let finished = false;
  let removed = false;
  let retired = false;
  let armed = false;

  async function answers() {
    const list = await lookup(hostname);
    check(Array.isArray(list) && list.length && list.every(address => isIP(address)));
    return list;
  }

  async function probe(verb, gate, options) {
    const rows = [];
    const candidate = verb === 'gate' ? home() : undefined;
    const other = verb === 'closed' ? undefined : wrong();
    if (verb !== 'closed') check(typeof other === 'string' && stagingGateKeyPattern.test(other) && other !== gate);
    const targets = [...pins];
    if (verb === 'gate') targets.unshift(fixture ? (await answers())[0] : undefined);
    const requests = verb === 'pin' ? ['right', 'none', 'wrong'].flatMap(kind => paths.map(path => [kind, path])) :
      paths.flatMap(path => (verb === 'gate' ? ['none', 'wrong', 'right'] : ['closure']).map(kind => [kind, path]));

    if (verb === 'gate') armed = false;
    for (const [i, address] of targets.entries()) {
      for (const [kind, path] of requests) {
        const expected = ['none', 'wrong'].includes(kind) ? 'block' : verb === 'gate' ? 'site' : 'fallback';
        const key = kind === 'none' ? undefined : kind === 'wrong' ? other : gate;
        const utc = new Date().toISOString();
        const row = await edgeReply(path, { gate: key, address, fixture, signal: options.signal },
          reply => classify(reply, path, expected, candidate));
        if (expected === 'fallback') {
          if (verb === 'pin' && !signatures.has(path)) signatures.set(path, row);
          check(isDeepStrictEqual(signatures.get(path), row));
        }
        const ordinal = verb === 'gate' ? i : i + 1;
        if (expected === 'block') {
          const output = options.output ?? process.stderr;
          output.write('Confirm Z5 at ' + utc + ' for ' + path + ' (' + kind + ', target ' + ordinal + ')\n');
          await withInputs(['confirm'], () => true, options);
        }
        rows.push({ ordinal, path, kind, utc, ...row, attributed: expected === 'block' });
      }
    }
    return { pins: pins.size, rows };
  }

  function finish() {
    pins.clear();
    signatures.clear();
    finished = true;
  }

  async function run(verb, options = {}) {
    assertPrivate();
    check(!finished && !options.signal?.aborted);
    if (verb === 'finish') { finish(); return true; }
    if (verb === 'pin' || verb === 'rearm') {
      check(!pins.size);
      if (verb === 'rearm') {
        const prior = [];
        for (const name of ['policyFallback', 'homeFallback']) {
          prior.push(signature(...(await choice(name, options)).split(' ').map(Number)));
        }
        for (const address of await answers()) pins.add(address);
        paths.forEach((path, i) => signatures.set(path, prior[i]));
        armed = true;
        return publicResult({ pins: pins.size });
      }
      const result = await withInputs(['gate'], async ({ gate }) => {
        for (const address of await answers()) pins.add(address);
        return probe(verb, gate, options);
      }, options);
      armed = true;
      return result;
    }
    check(pins.size && signatures.size === paths.length);
    if (verb === 'refresh') {
      check(armed && !removed);
      for (const address of await answers()) pins.add(address);
      return publicResult({ pins: pins.size });
    }
    if (verb === 'closed') {
      removed = true;
      if (await choice('closure', options) === 'absent') {
        retired = true;
        return publicResult(await probe(verb, undefined, options));
      }
      check(!retired);
    } else check(verb === 'gate' && armed && !removed);
    const result = await withInputs(['gate'], ({ gate }) => probe(verb, gate, options), options);
    if (verb === 'gate') armed = true;
    return result;
  }
  return { run: (verb, options) => operation(signal => run(verb, { ...options, signal: options?.signal ?? signal })), finish };
}

async function interactive(signal) {
  check(process.argv.length === 2);
  const session = edgeSession();
  try {
    while (!signal.aborted) {
      const verb = await choice('edge', { signal, timeout: 24 * 3600_000 });
      try {
        const result = await session.run(verb, { signal });
        if (verb === 'finish') return;
        console.log(JSON.stringify(result));
      } catch {
        console.error('Edge proof incomplete. Stop and follow containment. Pins retained.');
      }
    }
  } finally { session.finish(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await operation(interactive); }
  catch { console.error('Edge session stopped'); process.exitCode = 1; }
}
