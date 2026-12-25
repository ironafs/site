import { readFileSync, readdirSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tcpConnect, isIP } from 'node:net';
import { extname, join, relative } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import contract from '../tests/fixtures/hosting-contract.json' with { type: 'json' };

const { browser, cache, classes, policy, security, weekExtensions } = contract;
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const timeout = 10_000;
const requestLimit = 30_000;
const artifactAllowance = 65_536;
const redirectLimit = 65_536;
const headLimit = 65_536;
const policyLimit = 1_024;
const rateLimitBody = 262_144;
const gzipAllowance = 1;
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
  const markers = (file, bytes) => {
    const html = bytes.toString('utf8');
    const title = html.match(/<title>[^<]+<\/title>/)?.[0];
    const canonical = html.match(/<link rel="canonical" href="[^"]+">/)?.[0];
    if (!title || (file !== '404.html' && !canonical)) throw new Error('Candidate page has no identity: ' + file);
    return canonical ? [title, canonical] : [title];
  };
  for (const file of files.filter(file => /(^|\/)index\.html$/.test(file))) {
    const path = '/' + file.slice(0, -'index.html'.length);
    const bytes = artifact(file);
    add('C1', path, { markers: markers(file, bytes), artifact: bytes });
    if (path !== '/') add('C2', path.slice(0, -1), { location: path });
  }

  const hashed = files.find(file => file.startsWith('_astro/'));
  if (!probes.some(probe => probe.path === '/') || !hashed) throw new Error('Build the candidate with npm run build first');
  const missingPage = artifact('404.html');
  const notFound = { markers: markers('404.html', missingPage), artifact: missingPage };
  add('C3', '/404.html');
  add('C4', '/404', notFound);
  addFile('C5', hashed);
  add('C6', '/_astro/hosting-probe-missing.js', notFound);
  add('C7', '/hosting-probe-missing/', notFound);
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

class RequestLimitError extends Error {}
const cancelled = Symbol('outer cancellation');

function requestLifecycle(requestMs, signal, dispatch) {
  return new Promise((resolve, reject) => {
    const resources = [];
    let settled = false;
    let timer;
    const abort = () => settle(cancelled);
    function settle(error, reply) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error || reply.gzipError) for (const resource of resources) resource.destroy();
      if (error) reject(error);
      else resolve(reply);
    }
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => settle(new RequestLimitError('request exceeded ' + requestMs + ' ms')), requestMs);
    try { dispatch(settle, resources, () => !settled); }
    catch (error) { settle(error); }
  });
}

function boundedBody(limit, label, settle, retain = true) {
  const buffer = retain ? Buffer.allocUnsafe(limit) : undefined;
  let used = 0;
  return {
    append(chunk) {
      if (chunk.length > limit - used) {
        settle(new RequestLimitError(label + ' exceeded ' + limit + ' bytes'));
        return false;
      }
      if (buffer) chunk.copy(buffer, used);
      used += chunk.length;
      return true;
    },
    get size() { return used; },
    body: () => buffer.subarray(0, used),
  };
}

function contentEncoding(rawHeaders) {
  const values = headerValues(rawHeaders, 'Content-Encoding');
  return values.length === 0 ? 'none' : values.length === 1 && values[0] === 'gzip' ? 'gzip' : 'other';
}

function responseLimit(probe, status) {
  if (probe.path === policy.path) return status === classes.C13.status ? rateLimitBody : policyLimit;
  return probe.artifact ? probe.artifact.length + artifactAllowance : redirectLimit;
}

function receiveBody(response, probe, shape, settle, resources, pending) {
  const reply = { status: response.statusCode, rawHeaders: response.rawHeaders };
  const gzip = shape === 'gzip' && contentEncoding(reply.rawHeaders) === 'gzip';
  const received = boundedBody(responseLimit(probe, reply.status), 'response body', settle, !gzip);
  response.once('close', () => {
    if (!response.readableEnded) settle(new Error('incomplete HTTP response'));
  });
  if (!gzip) {
    response.on('data', chunk => { if (pending()) received.append(chunk); });
    response.once('end', () => {
      if (pending()) settle(null, { ...reply, body: received.body() });
    });
    return;
  }

  const decoded = boundedBody(probe.artifact.length + gzipAllowance, 'decoded gzip body', settle);
  const decoder = createGunzip();
  resources.push(decoder);
  const decodeError = () => settle(null, { ...reply, gzipError: true });
  const resume = () => { if (pending()) response.resume(); };
  decoder.on('error', decodeError);
  decoder.on('data', chunk => { if (pending()) decoded.append(chunk); });
  // Gzip padding can end the readable side before all input has arrived.
  const complete = () => {
    if (pending() && response.readableEnded && decoder.readableEnded && decoder.writableFinished) {
      settle(null, { ...reply, received: received.size, body: decoded.body() });
    }
  };
  decoder.once('end', complete);
  decoder.once('finish', complete);
  decoder.once('close', () => {
    if (!decoder.readableEnded || !decoder.writableFinished) settle(new Error('incomplete gzip body'));
  });
  response.on('data', chunk => {
    if (!pending() || !received.append(chunk)) return;
    if (!decoder.write(chunk)) {
      response.pause();
      decoder.once('drain', resume);
    }
  });
  response.once('end', () => {
    if (!pending()) return;
    if (received.size === 0) decodeError();
    else decoder.end();
  });
}

function readReply(target, probe, method, extra, shape, signal, requestMs) {
  const { path } = probe;
  const headers = { Host: target.host, Connection: 'close', 'Accept-Encoding': 'identity', ...extra };
  if (method === 'HEAD') return readHead(target, path, headers, signal, requestMs);
  const request = target.secure ? httpsRequest : httpRequest;
  return requestLifecycle(requestMs, signal, (settle, resources, pending) => {
    let gotResponse = false;
    const req = request({ ...target.address, path, headers, method, agent: false }, response => {
      response.on('error', settle);
      if (!pending()) { response.destroy(); return; }
      gotResponse = true;
      resources.push(response);
      try { receiveBody(response, probe, shape, settle, resources, pending); }
      catch (error) { settle(error); }
    });
    resources.push(req);
    req.on('error', settle);
    req.once('close', () => {
      if (!gotResponse) settle(new Error('incomplete HTTP response'));
    });
    req.setTimeout(timeout, () => settle(new Error('response timed out')));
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

function readHead({ address, secure }, path, headers, signal, requestMs) {
  // Node's HTTP client treats HEAD as bodyless. Read through connection close to see any illegal bytes.
  return requestLifecycle(requestMs, signal, (settle, resources, pending) => {
    const socket = secure
      ? tlsConnect({ ...address, servername: isIP(address.host) ? undefined : address.host, ALPNProtocols: ['http/1.1'] })
      : tcpConnect(address);
    resources.push(socket);
    socket.on('error', settle);
    const wire = boundedBody(headLimit, 'raw HEAD response', settle);
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      if (!pending()) return;
      const fields = Object.entries(headers).map(([name, value]) => name + ': ' + value);
      socket.write(['HEAD ' + path + ' HTTP/1.1', ...fields, '', ''].join('\r\n'));
    });
    socket.on('data', chunk => { if (pending()) wire.append(chunk); });
    socket.setTimeout(timeout, () => settle(new Error('response timed out')));
    socket.once('close', () => settle(new Error('incomplete HTTP response')));
    socket.once('end', () => {
      if (!pending()) return;
      try { settle(null, parseHead(wire.body())); } catch (error) { settle(error); }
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

function pageSample(method, { rawHeaders, body, received }, values, equal) {
  const types = values('Content-Type');
  const html = types.length === 1 && !types[0].includes(',') && types[0].split(';', 1)[0].trim().toLowerCase() === 'text/html';
  const vary = values('Vary').flatMap(field => field.split(',')).map(token => token.trim().toLowerCase());
  const outcome = method === 'HEAD' ? (body.length ? 'nonempty' : 'empty') :
    equal === undefined ? 'unavailable' : equal ? 'equal' : 'different';
  return 'sample ct=' + (html ? 'html' : 'other') + ' ce=' + contentEncoding(rawHeaders) +
    ' ae=' + Number(vary.includes('accept-encoding')) + ' star=' + Number(vary.includes('*')) +
    ' received=' + (received ?? body?.length ?? '-') + ' body=' + outcome;
}

// Observations may precede failures. Never echo response values.
async function assess(probe, method, { target, staging = false, local = false, expectCountry, spoof, shape, signal, requestMs } = {}) {
  const { path } = probe;
  const notes = [];
  const result = { notes, limited: false };
  const fail = detail => notes.push(['failed', detail]);
  const skip = detail => notes.push(['skip', detail]);
  let response;
  // A browser-shaped GET sees what a visitor's browser gets, including any change the edge makes to HTML.
  const extra = shape ? { Accept: browser.accept, 'User-Agent': browser.userAgent, 'Accept-Encoding': shape } : spoof;
  try {
    response = await readReply(target, probe, method, extra, shape, signal, requestMs);
  } catch (error) {
    if (error === cancelled) result.cancelled = true;
    else if (error instanceof RequestLimitError) fail(error.message);
    else fail('could not read the response');
    return result;
  }
  const { status, rawHeaders, body, gzipError } = response;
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
  const fileGet = method === 'GET' && probe.file !== undefined;
  const exact = method === 'GET' && (probe.id === 'C1' || fileGet || shape !== undefined);
  const equal = exact && body?.equals(probe.artifact);
  if (probe.id === 'C1') notes.push(['', pageSample(method, response, values, equal)]);
  if (method === 'HEAD') return result;
  if (shape === 'gzip') {
    const token = contentEncoding(rawHeaders);
    notes.push(['', 'content-encoding: ' + token]);
    if (token === 'other') { fail('Content-Encoding must be absent or gzip'); return result; }
    if (gzipError) { fail('could not decode the gzip body'); return result; }
  } else if (shape || fileGet) header('Content-Encoding');
  if (probe.body === 'empty' && body.length) fail('expected an empty body');
  if (probe.markers && !probe.markers.every(marker => body.includes(marker))) fail('body does not identify the candidate page');
  if (exact && !equal) fail('body differs from the artifact\'s file');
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

function checkRequestLimit(requestMs) {
  if (!Number.isInteger(requestMs) || requestMs < 1 || requestMs > requestLimit) {
    throw new Error('Request limit must be an integer from 1 to 30000 milliseconds');
  }
}

export async function checkLive(base, {
  connect, staging = false, local = false, expectCountry, candidate = dist, log = console.log, requestMs = requestLimit,
} = {}) {
  const target = endpoint(base, connect);
  checkCountry(expectCountry);
  checkRequestLimit(requestMs);
  let failures = 0;
  let limited = 0;
  let reference;

  async function check(probe, method, request = {}) {
    const label = labelFor(probe, method, request);
    const fail = detail => { failures++; log(label + ' failed: ' + detail); };
    const result = await assess(probe, method, { target, staging, local, expectCountry, ...request, requestMs });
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
    if (probe.id === 'C1') await check(probe, 'GET', { shape: 'gzip' });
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
  log = console.log, now = Date.now, sleep = delay, requestMs = requestLimit,
} = {}) {
  if (!Number.isFinite(limit) || limit < 0) throw new Error('Readiness limit must be a finite non-negative number of milliseconds');
  checkRequestLimit(requestMs);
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
      const { notes, cancelled } = await assess(probe, 'GET', { target, staging, local, ...request, signal, requestMs });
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
