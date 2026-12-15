import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { connect as tcpConnect, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { parseHead } from '../check-live.mjs';
import { stagingGateHeader, stagingGateKeyPattern } from '../../src/hosting/headers.mjs';
import contract from '../../tests/fixtures/hosting-contract.json' with { type: 'json' };
import { shaPattern, uuid } from '../deploy/resolve.mjs';

export const staging = 'https://staging.ironafs.org';
const stopped = () => new Error('Private operation stopped');
const requireValue = ok => { if (!ok) throw stopped(); };
const identifier = /^[a-f0-9]{32}$/;
const credential = /^[\x21-\x7e]{1,4096}$/;
const bearer = /^(?!.*[a-f0-9]{64})[A-Za-z0-9._~+/-]+=*$/i;
const fields = {
  gate: ['Staging key', stagingGateKeyPattern],
  account: ['Account id', identifier],
  zone: ['Zone id', identifier],
  deploy: ['Deploy credential', credential],
  rules: ['Rules credential', credential],
  read: ['Read token', bearer],
  confirm: ['Type continue', /^continue$/],
  finish: ['Type finish to end the session', /^finish$/],
  routes: ['Expected route state (empty, present, same, add, gone)', /^(empty|present|same|add|gone)$/],
  edge: ['Command (pin, rearm, refresh, gate, closed, finish)', /^(pin|rearm|refresh|gate|closed|finish)$/],
  closure: ['Z5 (keyed unless verified absent)', /^(keyed|absent)$/],
  policyFallback: ['Policy fallback status and code', /^5\d\d \d{3,4}$/],
  homeFallback: ['Home fallback status and code', /^5\d\d \d{3,4}$/],
  assetsZip: ['Absolute path to the assets ZIP', /^\/[^\r\n]+\.zip$/],
  inventoryZip: ['Absolute path to the inventory ZIP', /^\/[^\r\n]+\.zip$/],
  bootstrapLine: ['Validated bootstrap version line', /^Current Version ID: [a-f0-9-]{36}$/],
  uploadLine: ['Validated upload version line', /^Worker Version ID: [a-f0-9-]{36}$/],
  off: ['Off confirmed at UTC (YYYY-MM-DDTHH:mm:ssZ)', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/],
  older: ['Older run ids including reruns and unmatched completions (comma-separated or none)', /^(none|[1-9]\d*(,[1-9]\d*)*)$/],
  events: ['Verified CI id.attempt=deploy id.attempt pairs (comma-separated or none)', /^(none|\d+\.\d+=\d+\.\d+(,\d+\.\d+=\d+\.\d+)*)$/],
  views: ['Off, continuous UI watch, events reconciled, queues and backlog clear (clear or hold)', /^(clear|hold)$/],
  watch: ['Command (start, poll, final, finish)', /^(start|poll|final|finish)$/],
};

export function assertPrivate(settings = process.env, options = process.execArgv) {
  const unsafe = ['DEBUG', 'PWDEBUG', 'NODE_OPTIONS', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE',
    'SSLKEYLOGFILE', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY',
    'NODE_V8_COVERAGE', 'NODE_REDIRECT_WARNINGS', 'PLAYWRIGHT_DEBUG_LOG', 'CHROME_LOG_FILE',
    'PW_CHROMIUM_ATTACH_TO_OTHER', 'PLAYWRIGHT_CHROMIUM_USE_HEADLESS_NEW',
    'SELENIUM_REMOTE_URL', 'SELENIUM_REMOTE_HEADERS', 'SELENIUM_REMOTE_CAPABILITIES'];
  requireValue(!unsafe.some(name => settings[name]) && !options.length);
}

export function switchState(deploy, bootstrap, initial = false) {
  if (initial && deploy === undefined && bootstrap === undefined) return 'Unset';
  if (deploy === 'off' && bootstrap === 'closed') return 'Off';
  if (deploy === 'off' && bootstrap === 'open') return 'Open';
  if (deploy === 'on' && bootstrap === 'closed') return 'On';
  throw stopped();
}

// A command owns its signal handlers. Callers close their transports on abort
// and finish disposal before returning, including when interrupted.
export async function operation(run) {
  const controller = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
  const abort = () => controller.abort();
  for (const name of signals) process.on(name, abort);
  try {
    const result = await run(controller.signal);
    requireValue(!controller.signal.aborted);
    return result;
  } catch {
    throw stopped();
  } finally {
    for (const name of signals) process.off(name, abort);
  }
}

async function prompt(name, { input = process.stdin, output = process.stderr, signal, timeout = 120_000 }) {
  requireValue(input.isTTY && output.isTTY && !input.isRaw && !signal?.aborted && Object.hasOwn(fields, name));
  const [label, pattern] = fields[name];
  const bytes = Buffer.alloc(4096);
  let size = 0;
  let timer;
  let finish;
  let cancel;
  let receive;
  try {
    input.setRawMode(true);
    requireValue(input.isRaw === true);
    return await new Promise((resolve, reject) => {
      let ending;
      cancel = () => reject(stopped());
      receive = chunk => {
        try {
          requireValue(Buffer.isBuffer(chunk));
          for (let i = 0; i < chunk.length; i++) {
            const byte = chunk[i];
            if (ending) requireValue(ending === 13 && byte === 10);
            if (byte === 10 || byte === 13) {
              ending = byte;
              continue;
            }
            requireValue(byte >= 32 && byte <= 126 && size < bytes.length);
            bytes[size++] = byte;
          }
          if (ending && !finish) {
            const value = bytes.toString('ascii', 0, size);
            requireValue(pattern.test(value));
            // Check the rest of this input turn, including a split CRLF.
            finish = setImmediate(resolve, value);
          }
        } catch {
          cancel();
        } finally {
          if (Buffer.isBuffer(chunk)) chunk.fill(0);
        }
      };
      timer = setTimeout(cancel, timeout);
      signal?.addEventListener('abort', cancel);
      input.on('data', receive);
      input.on('error', cancel);
      input.on('end', cancel);
      input.on('close', cancel);
      output.write(label + ' > ');
      input.resume();
    });
  } finally {
    bytes.fill(0);
    clearTimeout(timer);
    clearImmediate(finish);
    try {
      input.pause();
      if (cancel) {
        signal?.removeEventListener('abort', cancel);
        input.off('data', receive);
        for (const event of ['error', 'end', 'close']) input.off(event, cancel);
      }
    } finally {
      input.setRawMode(false);
      output.write('\n');
    }
  }
}

export async function withInputs(names, use, options = {}) {
  const values = {};
  try {
    assertPrivate();
    for (const name of names) values[name] = await prompt(name, options);
    requireValue(!options.signal?.aborted);
    const secrets = Object.entries(values).filter(([name]) => name !== 'confirm').map(([, value]) => value);
    return publicResult(await use(values), secrets);
  } catch {
    throw stopped();
  } finally {
    for (const name of Object.keys(values)) delete values[name];
  }
}

export async function choice(name, options = {}) {
  assertPrivate();
  requireValue(['edge', 'closure', 'policyFallback', 'homeFallback', 'assetsZip', 'inventoryZip',
    'bootstrapLine', 'uploadLine', 'off', 'older', 'events', 'views', 'watch'].includes(name));
  return publicResult(await prompt(name, options));
}

export async function withHome(run, parent = tmpdir()) {
  try {
    const home = mkdtempSync(join(parent, 'ironafs-'));
    try { return await run(home); }
    finally { rmSync(home, { recursive: true, force: true }); }
  } catch {
    throw stopped();
  }
}

// Never put an untrusted string, including an exception's message, in a
// diagnostic. Reconstruct public observations field by field.
const count = n => Number.isSafeInteger(n) && n >= 0;
const status = n => count(n) && n >= 100 && n < 600;
const versionPattern = new RegExp('^' + uuid + '$');
const publicFields = {
  count, status, ok: value => typeof value === 'boolean',
  sha: value => typeof value === 'string' && shaPattern.test(value),
  version: value => typeof value === 'string' && versionPattern.test(value),
  mode: value => ['opt-in', 'opt-out'].includes(value),
};

export function evidence(row) {
  const result = {};
  for (const [name, value] of Object.entries(row)) {
    requireValue(Object.hasOwn(publicFields, name) && publicFields[name](value));
    result[name] = value;
  }
  return result;
}

const publicHeaders = {
  ...contract.security, 'Cache-Control': Object.values(contract.cache),
  'Content-Type': [contract.policy.mediaType, contract.manifestType],
  Allow: contract.policy.allow, 'X-Robots-Tag': contract.classes.C14.value,
  'CF-Cache-Status': ['HIT', 'MISS', 'DYNAMIC', 'BYPASS', 'EXPIRED', 'STALE', 'REVALIDATED', 'UPDATING'],
  Age: '0', Location: [], 'Set-Cookie': [], 'X-IronAFS-A3-Rate': '1',
  'X-IronAFS-A3-Marker': [], Server: [], 'Content-Encoding': ['gzip', 'br', 'zstd', 'identity'],
};

export function headerEvidence(raw, locations = []) {
  requireValue(Array.isArray(raw) && raw.length % 2 === 0 && raw.every(field => typeof field === 'string'));
  requireValue(locations.every(path => /^\/(?:[a-z0-9-]+\/)*$|^\/404$/.test(path) && !/[a-f0-9]{32}/i.test(path)));
  const names = Object.keys(publicHeaders);
  const counts = Object.fromEntries(names.map(name => [name, 0]));
  const fields = [];
  let withheld = 0;
  for (let i = 0; i < raw.length; i += 2) {
    const name = names.find(name => name.toLowerCase() === raw[i].toLowerCase());
    if (name) counts[name]++;
    const allowed = name === 'Location' ? locations : [publicHeaders[name]].flat();
    const keep = name && allowed.includes(raw[i + 1]);
    if (!keep) withheld++;
    fields.push([name ? raw[i] : '[withheld]', keep ? raw[i + 1] : '[withheld]']);
  }
  return { fields, counts, withheld };
}

export function checkReflection(text, secrets = []) {
  requireValue(typeof text === 'string');
  for (let i = 0; i < 5; i++) {
    requireValue(!/[a-f0-9]{64}/i.test(text));
    for (const secret of secrets) {
      const candidate = identifier.test(secret) ? text.toLowerCase() : text;
      requireValue(!candidate.includes(secret));
    }
    if (!/%[\da-f]{2}/i.test(text)) return;
    text = text.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  throw stopped();
}

export function checkedURL(text) {
  try {
    checkReflection(text);
    requireValue(/^https:\/\/[^/@\\?#]+(?:\/|$)/.test(text) && !/[\s\\]|%(?![\da-f]{2})/i.test(text));
    const url = new URL(text);
    requireValue(!url.username && !url.password && url.protocol === 'https:');
    return url;
  } catch {
    throw stopped();
  }
}

export function gateHeaders({ url, headers = {}, body = '' }, gate, allowed = []) {
  const { origin } = checkedURL(url);
  requireValue(typeof gate === 'string' && stagingGateKeyPattern.test(gate));
  requireValue(origin === staging || allowed.includes(origin));
  checkReflection(body);
  const result = [];
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === stagingGateHeader.toLowerCase()) continue;
    checkReflection(name);
    checkReflection(value);
    requireValue(/^[\w!#$%&'*+.^~|-]+$/.test(name) && !/[\r\n\0]/.test(value));
    result.push({ name, value });
  }
  if (origin === staging) result.push({ name: stagingGateHeader, value: gate });
  return result;
}

// Single-hop GET. The consumer compares the private response in memory.
// A Location is data, never a second target.
export function withReply(address, { gate, origin = staging, signal, timeout = 10_000 }, use) {
  return receiveReply(address, { gate, origin, signal, timeout }, use);
}

export async function edgeReply(path, { gate, address, fixture, signal }, use) {
  requireValue([contract.policy.path, '/'].includes(path));
  const hostname = new URL(staging).hostname;
  const tls = { servername: hostname };
  if (address !== undefined) {
    requireValue(isIP(address));
    tls.hostname = address;
  }
  if (fixture) {
    requireValue(['127.0.0.1', '::1'].includes(address) && Object.hasOwn(fixture, address));
    const { port, ca } = fixture[address];
    requireValue(Number.isInteger(port) && port > 0 && port <= 65535 && typeof ca === 'string');
    Object.assign(tls, { port, ca });
  }
  return receiveReply(staging + path, { gate, signal, origin: staging, timeout: 10_000, tls }, use);
}

async function receiveReply(address, { gate, origin, signal, timeout, tls }, use) {
  try {
    assertPrivate();
    const url = new URL(address);
    const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
    requireValue(url.origin === origin && !url.username && !url.password && !url.hash &&
      (origin === staging || (local && ['http:', 'https:'].includes(url.protocol))));
    const headers = tls && gate === undefined ? {} : Object.fromEntries(gateHeaders({ url: staging + url.pathname + url.search }, gate)
      .map(({ name, value }) => [name, value]));
    if (tls) Object.assign(headers, { Host: url.hostname, 'Accept-Encoding': 'identity', Connection: 'close' });
    return await singleHop(url, { tls, headers, signal, timeout, limit: 25 }, async (response, body) =>
      publicResult(await use({ status: response.statusCode, rawHeaders: response.rawHeaders, body }), gate ? [gate] : []));
  } catch {
    throw stopped();
  }
}

// The HTTP client discards bytes after HEAD headers. Bound the entire
// wire read, including the wait for EOF, before using the checker's parser.
async function wireHead(url, { headers, signal, timeout }, use) {
  const secure = url.protocol === 'https:';
  const host = url.hostname;
  const socket = secure
    ? tlsConnect({ host, port: 443, servername: host, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'], signal })
    : tcpConnect({ host, port: Number(url.port), signal });
  const timer = setTimeout(() => socket.destroy(stopped()), timeout);
  const chunks = [];
  let wire;
  let length = 0;
  try {
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      const fields = Object.entries(headers).map(([name, value]) => name + ': ' + value);
      socket.write(['HEAD ' + url.pathname + ' HTTP/1.1', ...fields, '', ''].join('\r\n'));
    });
    for await (const chunk of socket) {
      chunks.push(chunk);
      length += chunk.length;
      requireValue(length <= 1024 * 1024);
    }
    requireValue(socket.readableEnded);
    wire = Buffer.concat(chunks);
    const reply = parseHead(wire);
    requireValue(status(reply.status) && reply.status >= 200);
    return await use(reply);
  } finally {
    clearTimeout(timer);
    socket.destroy();
    wire?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

export async function probeReply(path, { gate, keyless, method, extra = {}, signal, fixture }, use) {
  try {
    assertPrivate();
    requireValue(!signal?.aborted && ['GET', 'HEAD', 'POST', 'PUT', 'OPTIONS'].includes(method));
    const target = checkedURL(staging + path);
    requireValue(target.origin === staging && target.pathname === path && /^\/[a-zA-Z0-9_./-]*$/.test(path) &&
      !path.startsWith('//') && !path.includes('..'));
    const url = fixture === undefined ? target : new URL(fixture + path);
    requireValue(fixture === undefined || (url.origin === fixture && url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' && url.port && !url.username && !url.password));
    const headers = { Host: target.hostname, Connection: 'close', 'Accept-Encoding': 'identity' };
    for (const [name, value] of Object.entries(extra)) {
      requireValue(['CF-IPCountry', 'X-Forwarded-For', 'X-IronAFS-A3-Probe', 'Accept', 'Sec-Fetch-Mode',
        'Sec-Fetch-Dest'].includes(name) && /^[ -~]+$/.test(value));
      checkReflection(value);
      headers[name] = value;
    }
    if (keyless) requireValue(gate === undefined);
    else for (const field of gateHeaders({ url: target.href }, gate)) headers[field.name] = field.value;
    const consume = async reply => publicResult(await use(reply), gate ? [gate] : []);
    const options = { headers, method, signal, timeout: 10_000, limit: 25 };
    if (method === 'HEAD') return await wireHead(url, options, consume);
    return await singleHop(url, options, (response, body) => {
      requireValue(!response.rawTrailers.length);
      return consume({ status: response.statusCode, rawHeaders: response.rawHeaders, body });
    });
  } catch {
    throw stopped();
  }
}

async function singleHop(url, { tls, headers, signal, timeout, limit, method }, parse) {
  const chunks = [];
  let body;
  try {
    const request = url.protocol === 'https:' ? https : http;
    const response = await new Promise((resolve, reject) => {
      const req = request(url, { ...tls, agent: false, signal, headers, method, rejectUnauthorized: true });
      if (method) req.maxHeadersCount = 0;
      const timer = setTimeout(() => req.destroy(stopped()), timeout);
      req.once('close', () => clearTimeout(timer));
      req.once('error', reject);
      req.once('response', resolve);
      req.end();
    });
    let length = 0;
    for await (const chunk of response) {
      chunks.push(chunk);
      length += chunk.length;
      requireValue(length <= limit * 1024 * 1024);
    }
    requireValue(response.complete && status(response.statusCode));
    body = Buffer.concat(chunks);
    return await parse(response, body);
  } finally {
    body?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function childEnvironment(role, inputs, home, args, keyless) {
  requireValue(Object.getPrototypeOf(inputs) === Object.prototype);
  const env = { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: home };
  const { gate, account, deploy, rules } = inputs;
  const allowed = {
    checker: ['gate'], rules: ['rules', 'gate'], wrangler: ['account', 'deploy'], dry: [], public: [],
    checkout: [], fixture: [], unpack: [],
  };
  requireValue(Object.hasOwn(allowed, role));
  for (const [name, value] of Object.entries(inputs)) {
    requireValue(allowed[role].includes(name) && typeof value === 'string' && fields[name][1].test(value));
  }
  for (const arg of args) {
    checkReflection(arg);
    requireValue(!Object.values(inputs).some(value => arg.includes(value)) && !/^-[rep]/.test(arg) &&
      !/^--(?:require|eval|print|import|experimental-loader|loader|use-openssl-ca)/.test(arg) &&
      !/^--(?:inspect|trace|debug|log|report|tls-keylog|heapsnapshot)/.test(arg));
  }
  requireValue(isAbsolute(args[0]) && lstatSync(args[0]).isFile());
  if (role === 'checker') {
    requireValue(keyless ? gate === undefined && !args.includes('--header-env') : !!gate);
    requireValue(args[1] === staging && args[2] === '--staging' && !args.includes('--connect') && !args.includes('--local'));
  }
  if (gate) env.STAGING_GATE_KEY = gate;
  if (role === 'rules') {
    requireValue(rules);
    env.CLOUDFLARE_ZONE_RULES_TOKEN = rules;
  }
  if (role === 'wrangler') {
    requireValue(account && deploy);
    env.CLOUDFLARE_ACCOUNT_ID = account;
    env.CLOUDFLARE_API_TOKEN = deploy;
  }
  if (role === 'wrangler' || role === 'dry') env.WRANGLER_SEND_METRICS = 'false';
  return env;
}

// A parser can return plain observations. Keep buffers, accessors and
// private values inside the operation even if nested in a report.
export function publicResult(value, secrets = []) {
  if (value == null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    checkReflection(value, secrets);
    return value;
  }
  if (Array.isArray(value)) return value.map(item => publicResult(item, secrets));
  requireValue(Object.getPrototypeOf(value) === Object.prototype);
  return Object.fromEntries(Object.keys(value).map(name => {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    requireValue(Object.hasOwn(descriptor, 'value'));
    return [publicResult(name, secrets), publicResult(descriptor.value, secrets)];
  }));
}

// Only the trusted parser sees stdout, including on nonzero exits. Never
// pass along exec errors, which may contain arguments or captured output.
export function child({ role, command = process.execPath, args, cwd, inputs = {}, temp, signal, timeout = 60_000,
  keyless = false, guard }, parse) {
  return withHome(async home => {
    assertPrivate();
    requireValue(!signal?.aborted && isAbsolute(cwd) && isAbsolute(command));
    const env = childEnvironment(role, inputs, home, args, keyless);
    if (guard !== undefined) {
      requireValue(role === 'dry' && command === process.execPath && isAbsolute(guard) && lstatSync(guard).isFile() &&
        guard.endsWith('/tests/fixtures/loopback-only.mjs') &&
        readFileSync(guard).equals(readFileSync(new URL('../../tests/fixtures/loopback-only.mjs', import.meta.url))) &&
        args[0] === join(guard, '../../../tools/deploy/node_modules/wrangler/bin/wrangler.js') &&
        args.length === 7 && args[1] === 'deploy' && args[2] === '--config' && args[3] === join(cwd, 'wrangler.json') &&
        args[4] === '--dry-run' && args[5] === '--outdir' && isAbsolute(args[6]));
      checkReflection(guard);
      args = ['--import', guard, ...args];
    }
    if (role === 'checkout') {
      requireValue(command === '/usr/bin/git' && args[0] === command &&
        ['rev-parse --verify HEAD^{commit}', 'status --porcelain --untracked-files=normal'].includes(args.slice(1).join(' ')));
      args = args.slice(1);
    }
    if (role === 'fixture') {
      requireValue(command === '/usr/bin/git' && args[0] === command);
      args = args.slice(1);
      const [verb, ...rest] = args;
      const kinds = ['rate', 'marker', 'absent', 'present'];
      const input = path => ['worker/index.mjs', 'tools/a3/fixture.json'].includes(path) ||
        /^public\/(?:_astro\/)?a3-[a-f0-9]{40}\.txt$/.test(path);
      requireValue(
        (verb === 'worktree' && rest.length === 5 && rest[0] === 'add' && rest[1] === '-b' &&
          kinds.some(kind => rest[2] === 'a3-' + kind && rest[3] === join(cwd, 'scratch/a3', kind)) &&
          shaPattern.test(rest[4])) ||
        (verb === 'add' && rest[0] === '--' && rest.length > 1 && rest.slice(1).every(input)) ||
        (verb === 'rev-list' && rest.join(' ') === '--parents --max-count=1 HEAD') ||
        (verb === 'diff' && rest.length === 7 && rest.slice(0, 4).join(' ') === '--no-ext-diff --no-renames --name-only -z' &&
          rest.slice(4, 6).every(sha => shaPattern.test(sha)) && rest[6] === '--') ||
        (verb === 'ls-tree' && rest[0] === '-z' && shaPattern.test(rest[1]) && rest[2] === '--' &&
          rest.length > 3 && rest.slice(3).every(path => input(path) ||
            ['wrangler.jsonc', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs'].includes(path))) ||
        (verb === 'log' && rest.join(' ') === '-1 --format=%(trailers:key=Assisted-by) -- tools/a3/hand.mjs'));
    }
    if (role === 'unpack') {
      requireValue(command === '/usr/bin/python3' && args.length === 3 && args[0].endsWith('/tools/deploy/unpack.py') &&
        args.every(isAbsolute));
      args = ['-I', ...args];
    }
    const group = process.platform !== 'win32';
    const proc = spawn(command, args, { env, cwd, detached: group, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    let stdout;
    let size = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      if (!proc.pid) return;
      try { process.kill(group ? -proc.pid : proc.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const timer = setTimeout(stop, timeout);
    signal?.addEventListener('abort', stop);
    try {
      const code = await new Promise(resolve => {
        proc.once('error', stop);
        proc.stdout.once('error', stop);
        proc.stdout.on('data', chunk => {
          size += chunk.length;
          if (size > 1024 * 1024) { chunk.fill(0); stop(); }
          else chunks.push(chunk);
        });
        proc.once('close', resolve);
      });
      requireValue(!failed && Number.isInteger(code));
      stdout = Buffer.concat(chunks);
      return publicResult(await parse({ code, stdout }), Object.values(inputs));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      proc.stdout.destroy();
      stdout?.fill(0);
      for (const chunk of chunks) chunk.fill(0);
      for (const name of Object.keys(env)) delete env[name];
    }
  }, temp);
}

// Only these two API families are used. Callers supply relative, locally
// constructed paths. The parser must project the reply before returning.
export async function apiGet(origin, path, { rules, etag, signal }, parse) {
  try {
    assertPrivate();
    const url = new URL(origin + path);
    const zone = /^\/client\/v4\/zones\/[a-f0-9]{32}\/rulesets(?:\/phases\/[a-z_]+\/entrypoint)?$/;
    const repository = /^\/repos\/ironafs\/site\/(?:git\/ref\/heads\/main|actions\/[a-z0-9_./-]+)$/;
    const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
    requireValue(url.origin === origin && url.href === origin + path && !url.hash && !url.username && !url.password);
    requireValue((local && ['http:', 'https:'].includes(url.protocol)) ||
      origin === (rules ? 'https://api.cloudflare.com' : 'https://api.github.com'));
    const headers = { 'User-Agent': 'ironafs-site' };
    if (rules !== undefined) {
      checkReflection(rules);
      requireValue(typeof rules === 'string' && credential.test(rules) && !etag && zone.test(url.pathname) && !url.search);
      headers.Authorization = 'Bearer ' + rules;
    } else {
      requireValue(repository.test(url.pathname) && !path.includes('..'));
      headers.Accept = 'application/vnd.github+json';
      headers['X-GitHub-Api-Version'] = '2022-11-28';
      if (etag !== undefined) {
        checkReflection(etag);
        requireValue(/^(?:W\/)?"[!#-~]{1,200}"$/.test(etag));
        headers['If-None-Match'] = etag;
      }
    }
    return await singleHop(url, { headers, signal, timeout: 15_000, limit: 16 }, async (response, body) => {
      const result = await parse({ status: response.statusCode, headers: response.headers, json: () => JSON.parse(body) });
      return publicResult(result, rules ? [rules] : []);
    });
  } catch {
    throw stopped();
  }
}

const routePage = /^\/client\/v4\/zones\/[a-f0-9]{32}\/workers\/routes(?:\?page=[1-9]\d*)?$/;
const workerRead = new RegExp('^/client/v4/accounts/[a-f0-9]{32}/workers/scripts/ironafs-site-staging/(deployments|content|versions/' + uuid + ')$');

// No configurable origin, redirect handling or credentials shared with
// the rules and deploy clients. Only the parser sees content bytes.
export async function readGet(path, { read, signal, denied }, parse) {
  try {
    assertPrivate();
    requireValue(typeof read === 'string' && credential.test(read) && bearer.test(read) && !signal?.aborted);
    checkReflection(path, [read]);
    requireValue(routePage.test(path) || workerRead.test(path));
    const url = new URL('https://api.cloudflare.com' + path);
    const headers = { 'User-Agent': 'ironafs-site', Authorization: 'Bearer ' + read };
    return await singleHop(url, { method: 'GET', headers, signal, timeout: 15_000, limit: 16 }, async (response, body) => {
      if (response.statusCode === 401 || response.statusCode === 403) denied?.();
      requireValue(response.statusCode === 200 && !response.rawTrailers.length);
      return publicResult(await parse({ headers: response.headersDistinct, body }), [read]);
    });
  } catch {
    throw stopped();
  }
}
