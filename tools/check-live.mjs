import { readFileSync, readdirSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tcpConnect, isIP } from 'node:net';
import { extname, join, relative } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import contract from '../tests/fixtures/hosting-contract.json' with { type: 'json' };

const { browser, cache, classes, policy, security, weekExtensions } = contract;
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const timeout = 10_000;
const spoofed = [
  { 'CF-IPCountry': 'US' },
  { 'CF-IPCountry': 'DE' },
  { 'X-Forwarded-For': '81.2.69.142' },
];

function candidateProbes(dist) {
  const files = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(dist, join(entry.parentPath, entry.name))).sort();
  const probes = [];
  const add = (id, path, extra = {}) => probes.push({ id, path, ...classes[id], ...extra });
  const artifact = file => readFileSync(join(dist, file));
  const addFile = (id, file) => {
    if (!files.includes(file)) throw new Error('Candidate is missing /' + printable(file));
    add(id, '/' + file, { file, artifact: artifact(file) });
  };
  const markers = file => {
    const html = readFileSync(join(dist, file), 'utf8');
    const title = html.match(/<title>[^<]+<\/title>/)?.[0];
    const canonical = html.match(/<link rel="canonical" href="[^"]+">/)?.[0];
    if (!title || (file !== '404.html' && !canonical)) throw new Error('Candidate page has no identity: ' + file);
    return canonical ? [title, canonical] : [title];
  };
  for (const file of files.filter(file => /(^|\/)index\.html$/.test(file))) {
    const path = '/' + file.slice(0, -'index.html'.length);
    add('C1', path, { markers: markers(file), artifact: artifact(file) });
    if (path !== '/') add('C2', path.slice(0, -1), { location: path });
  }

  const hashed = files.find(file => file.startsWith('_astro/'));
  if (!probes.some(probe => probe.path === '/') || !hashed) throw new Error('Build the candidate with npm run build first');
  const notFound = markers('404.html');
  add('C3', '/404.html');
  add('C4', '/404', { markers: notFound, artifact: artifact('404.html') });
  addFile('C5', hashed);
  add('C6', '/_astro/hosting-probe-missing.js', { markers: notFound });
  add('C7', '/hosting-probe-missing/', { markers: notFound, artifact: artifact('404.html') });
  for (const extension of weekExtensions) {
    const matching = files.filter(file => !file.startsWith('_astro/') && file !== 'site.webmanifest' && extname(file) === '.' + extension);
    for (const file of matching) addFile('C8', file);
  }
  addFile('C9', 'site.webmanifest');
  addFile('C10', 'intro-gate.js');
  add('C11', policy.path);
  add('C12', policy.path);
  return probes;
}

export { candidateProbes, parseHead, spoofed };

const hostname = url => url.hostname.replace(/^\[|\]$/g, '');
const loopback = host => ['127.0.0.1', '::1', 'localhost'].includes(host);

function endpoint(base, connect) {
  const url = new URL(base);
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('The base URL must be an origin without credentials');
  }
  const secure = url.protocol === 'https:';
  if (secure && connect) throw new Error('HTTPS cannot be used with --connect');
  if (!secure && url.protocol !== 'http:') throw new Error('Use HTTPS for live checks or HTTP on loopback');
  const target = connect ? new URL('http://' + connect) : url;
  if (connect && (target.pathname !== '/' || target.search || target.hash || target.username || target.password ||
    !/^(?:\[[^\]]+\]|[^:/]+):\d+$/.test(connect))) throw new Error('--connect needs HOST:PORT');
  if (!secure && !loopback(hostname(target))) throw new Error('HTTP checks require a loopback address');
  const options = { host: hostname(target), port: Number(target.port || (secure ? 443 : 80)) };
  return { address: options, host: url.host, secure };
}

function readReply(target, path, method, extra, signal) {
  const headers = { Host: target.host, Connection: 'close', 'Accept-Encoding': 'identity', ...extra };
  if (method === 'HEAD') return readHead(target, path, headers);
  const request = target.secure ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request({ ...target.address, path, headers, method, agent: false, signal }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({
        status: response.statusCode, rawHeaders: response.rawHeaders, body: Buffer.concat(chunks),
      }));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('response timed out')));
    req.once('error', reject);
    req.end();
  });
}

function parseHead(wire) {
  let remaining = wire;
  while (remaining.length) {
    const end = remaining.indexOf('\r\n\r\n');
    if (end < 0) break;
    const [line, ...fields] = remaining.subarray(0, end).toString('latin1').split('\r\n');
    const status = Number(/^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(line)?.[1]);
    if (!status) throw new Error('invalid HTTP status line');
    remaining = remaining.subarray(end + 4);
    if (status < 200 && status !== 101) continue;
    const rawHeaders = fields.flatMap(field => {
      const colon = field.indexOf(':');
      if (colon < 1) throw new Error('invalid HTTP header');
      return [field.slice(0, colon), field.slice(colon + 1).trim()];
    });
    return { status, rawHeaders, body: remaining };
  }
  throw new Error('no complete HTTP response');
}

function readHead({ address, secure }, path, headers) {
  // Node's HTTP client treats HEAD as bodyless. Read through connection close to see any illegal bytes.
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tlsConnect({ ...address, servername: isIP(address.host) ? undefined : address.host, ALPNProtocols: ['http/1.1'] })
      : tcpConnect(address);
    const chunks = [];
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      const fields = Object.entries(headers).map(([name, value]) => name + ': ' + value);
      socket.write(['HEAD ' + path + ' HTTP/1.1', ...fields, '', ''].join('\r\n'));
    });
    socket.on('data', chunk => chunks.push(chunk));
    socket.setTimeout(timeout, () => socket.destroy(new Error('response timed out')));
    socket.once('error', reject);
    socket.once('end', () => {
      try { resolve(parseHead(Buffer.concat(chunks))); } catch (error) { reject(error); }
    });
  });
}

export function headerValues(raw, name) {
  const values = [];
  for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === name.toLowerCase()) values.push(raw[i + 1]);
  return values;
}

// A path character outside printable ASCII is shown as its UTF-8 bytes, so a file name cannot add a log line.
const printable = path => path.replace(/[^!-~]/gu, character =>
  [...Buffer.from(character)].map(byte => '%' + byte.toString(16).toUpperCase().padStart(2, '0')).join(''));
const labelFor = ({ id, path }, method, { spoof, shape } = {}) =>
  [id, method, printable(path), spoof && 'spoof ' + Object.entries(spoof)[0].join(': '), shape && 'browser ' + shape]
    .filter(Boolean).join(' ');
const lineFor = (label, [kind, text]) => label + ' ' + (kind ? kind + ': ' : '') + text;

// One request and its assertions. Returns notes in order: failures, skips and observations, never a response value.
async function assess(probe, method, { target, staging = false, local = false, expectCountry, spoof, shape, signal } = {}) {
  const { path } = probe;
  const notes = [];
  const result = { notes, limited: false };
  const fail = detail => notes.push(['failed', detail]);
  const skip = detail => notes.push(['skip', detail]);
  let response;
  // A browser-shaped GET sees what a visitor's browser gets, including any change the edge makes to HTML.
  const extra = shape ? { Accept: browser.accept, 'User-Agent': browser.userAgent, 'Accept-Encoding': shape } : spoof;
  try {
    response = await readReply(target, path, method, extra, signal);
  } catch {
    if (signal?.aborted) result.cancelled = true;
    else fail('could not read the response');
    return result;
  }
  const { status, rawHeaders, body } = response;
  const values = name => headerValues(rawHeaders, name);
  const header = (name, expected) => {
    const actual = values(name);
    if (actual.length !== (expected === undefined ? 0 : 1) || actual[0] !== expected) {
      fail(name + (expected === undefined ? ' must be absent' : ' must occur once with the contract value') +
        ' (observed ' + actual.length + ' fields)');
    }
  };
  const rateLimited = path === policy.path && status === classes.C13.status;
  header('Location', probe.location);
  header('Set-Cookie');
  const robots = classes.C14.header;
  if (rateLimited || !staging) header(robots);
  else if (local) skip(robots + ' staging requirement');
  else header(robots, classes.C14.value);
  if (method === 'HEAD' && body.length) fail('expected an empty body');

  if (rateLimited) {
    result.limited = true;
    notes.push(['', 'C13: rate limiting (unknown cause)']);
    if (method === 'GET') skip('policy body and spoof comparison for this rate-limited response');
    return result;
  }
  if (status !== probe.status) fail('status expected ' + probe.status + ', received ' + status);
  if (local && probe.zone) {
    const cached = values('Cache-Control');
    skip('Cache-Control value and required presence; observed ' + cached.length + ' fields');
    if (cached.length > 1) fail('Cache-Control appeared more than once');
    for (const [name, value] of Object.entries(security)) {
      const observed = values(name);
      skip(name + ' required presence; observed ' + observed.length + ' fields');
      if (observed.length) header(name, value);
    }
  } else {
    header('Cache-Control', cache[probe.cache]);
    for (const [name, value] of Object.entries(security)) header(name, value);
  }
  if (probe.type) header('Content-Type', probe.type);
  if (probe.allow) header('Allow', probe.allow);
  if (method === 'HEAD') return result;
  const fileGet = method === 'GET' && probe.file !== undefined;
  let content = body;
  if (shape === 'gzip') {
    const encoding = values('Content-Encoding');
    const token = encoding.length === 0 ? 'none' : encoding.length === 1 && encoding[0] === 'gzip' ? 'gzip' : 'other';
    notes.push(['', 'content-encoding: ' + token]);
    if (token === 'other') { fail('Content-Encoding must be absent or gzip'); return result; }
    if (token === 'gzip') {
      // Output past the artifact's length cannot match it, so decoding stops there.
      try { content = gunzipSync(body, { maxOutputLength: probe.artifact.length + 1 }); }
      catch { fail('could not decode the gzip body within the artifact\'s length'); return result; }
    }
  } else if (shape || fileGet) header('Content-Encoding');
  if (probe.body === 'empty' && content.length) fail('expected an empty body');
  if (probe.markers && !probe.markers.every(marker => content.includes(marker))) fail('body does not identify the candidate page');
  if ((fileGet || shape) && !content.equals(probe.artifact)) fail('body differs from the artifact\'s file');
  if (probe.body === 'policy') {
    const mode = Object.values(policy.bodies).find(candidate => body.equals(Buffer.from(candidate)));
    if (!mode) fail('unexpected policy body');
    else if (expectCountry && mode !== policy.bodies[expectCountry]) fail('unexpected policy body for --expect-country ' + expectCountry);
    if (status === probe.status && mode) result.mode = mode;
  }
  return result;
}

function checkCountry(expectCountry) {
  if (expectCountry !== undefined && !Object.hasOwn(policy.bodies, expectCountry)) throw new Error('Expected country must be US or non-US');
}

export async function checkLive(base, { connect, staging = false, local = false, expectCountry, candidate = dist, log = console.log } = {}) {
  const target = endpoint(base, connect);
  checkCountry(expectCountry);
  let failures = 0;
  let limited = 0;
  let reference;

  async function check(probe, method, request = {}) {
    const label = labelFor(probe, method, request);
    const fail = detail => { failures++; log(label + ' failed: ' + detail); };
    const result = await assess(probe, method, { target, staging, local, expectCountry, ...request });
    for (const note of result.notes) {
      if (note[0] === 'failed') failures++;
      log(lineFor(label, note));
    }
    if (result.limited) limited++;
    if (result.mode) {
      if (reference && result.mode !== reference) fail('policy body differs from another successful policy probe');
      reference ??= result.mode;
    }
  }

  for (const probe of candidateProbes(candidate)) {
    for (const method of probe.id === 'C12' ? ['POST', 'PUT'] : ['GET', 'HEAD']) await check(probe, method);
    if (probe.id === 'C11') for (const spoof of spoofed) await check(probe, 'GET', { spoof });
    if (probe.browser) await check(probe, 'GET', { shape: 'identity' });
    if (probe.browser && probe.path === '/') await check(probe, 'GET', { shape: 'gzip' });
  }
  if (failures) return 1;
  if (!limited) log('Hosting contract passed');
  const mode = reference === policy.bodies.US ? 'opt-out' :
    reference === policy.bodies['non-US'] ? 'opt-in' : 'none succeeded';
  log('policy mode: ' + mode);
  return limited ? 3 : 0;
}

// Waits until every non-policy GET, and every identity browser GET, passes its contract assertions
// in `rounds` consecutive rounds. Sends no HEAD, spoof, gzip or policy request.
export async function waitForCandidate(base, {
  connect, staging = false, local = false, candidate = dist, limit, interval = 5_000, rounds = 3,
  log = console.log, now = Date.now, sleep = delay,
} = {}) {
  if (!Number.isFinite(limit) || limit < 0) throw new Error('Readiness limit must be a finite non-negative number of milliseconds');
  const target = endpoint(base, connect);
  const requests = candidateProbes(candidate).filter(probe => !['C11', 'C12'].includes(probe.id))
    .flatMap(probe => [[probe, {}], ...probe.browser ? [[probe, { shape: 'identity' }]] : []]);
  const start = now();
  const signal = now === Date.now ? AbortSignal.timeout(limit) : undefined;
  const expired = () => now() - start >= limit || Boolean(signal?.aborted);
  const seconds = () => Math.round((now() - start) / 1000);
  let round = 0;
  let passed = 0;
  let lastCompletedFailures = [];
  let interruptedFailures = [];
  while (!expired()) {
    const failed = [];
    let started = false;
    let finished = 0;
    let pass = 0;
    for (const [probe, request] of requests) {
      if (expired()) break;
      if (!started) {
        started = true;
        round++;
      }
      const { notes, cancelled } = await assess(probe, 'GET', { target, staging, local, ...request, signal });
      if (cancelled) break;
      finished++;
      const failures = notes.filter(([kind]) => kind === 'failed');
      if (!failures.length) pass++;
      for (const note of failures) failed.push(lineFor(labelFor(probe, 'GET', request), note));
      if (expired()) break;
    }
    if (!started) break;
    log('readiness round ' + round + ': ' + pass + ' of ' + requests.length + ' requests pass');
    if (finished !== requests.length) {
      interruptedFailures = failed;
      break;
    }
    lastCompletedFailures = failed;
    if (expired()) break;
    passed = failed.length ? 0 : passed + 1;
    if (passed === rounds) {
      log('readiness: candidate served after ' + seconds() + ' s (' + rounds + ' consecutive rounds)');
      return true;
    }
    await sleep(Math.min(interval, Math.max(0, limit - (now() - start))));
  }
  log('readiness: timed out after ' + seconds() + ' s waiting for the candidate');
  for (const line of interruptedFailures.length ? interruptedFailures : lastCompletedFailures) log(line);
  return false;
}

const usage = 'Usage: check-live.mjs <base-url> [--connect HOST:PORT] [--staging] [--local] ' +
  '[--expect-country US|non-US] [--candidate DIR] [--wait SECONDS]';

async function cli(args) {
  const [base, ...flags] = args;
  if (!base) throw new Error(usage);
  const options = {};
  let wait;
  while (flags.length) {
    const flag = flags.shift();
    if (flag === '--local') options.local = true;
    else if (flag === '--staging') options.staging = true;
    else if (flag === '--wait') {
      const value = flags.shift();
      // A whole number of seconds, long enough for three rounds.
      if (wait !== undefined || !/^\d+$/.test(value ?? '') || Number(value) < 30 || Number(value) > 600) throw new Error(usage);
      wait = Number(value);
    } else if (['--connect', '--expect-country', '--candidate'].includes(flag)) {
      const value = flags.shift();
      if (!value || value.startsWith('--')) throw new Error(flag + ' needs a value');
      if (flag === '--connect') options.connect = value;
      else if (flag === '--expect-country') options.expectCountry = value;
      else options.candidate = value;
    } else throw new Error('Unknown option ' + flag);
  }
  // Refuse a bad option before the wait, not after it.
  checkCountry(options.expectCountry);
  if (wait !== undefined && !await waitForCandidate(base, { ...options, limit: wait * 1000 })) return 4;
  return checkLive(base, options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await cli(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
