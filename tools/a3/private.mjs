import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { stagingGateHeader, stagingGateKeyPattern } from '../../src/hosting/headers.mjs';
import contract from '../../tests/fixtures/hosting-contract.json' with { type: 'json' };
import { shaPattern, uuid } from '../deploy/resolve.mjs';

export const staging = 'https://staging.ironafs.org';
const stopped = () => new Error('Private operation stopped');
const requireValue = ok => { if (!ok) throw stopped(); };
const identifier = /^[a-f0-9]{32}$/;
const credential = /^[\x21-\x7e]{1,4096}$/;
const fields = {
  gate: ['Staging key', stagingGateKeyPattern],
  account: ['Account id', identifier],
  zone: ['Zone id', identifier],
  deploy: ['Deploy credential', credential],
  rules: ['Rules credential', credential],
  confirm: ['Type continue', /^continue$/],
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
  let cancel;
  let receive;
  try {
    input.setRawMode(true);
    requireValue(input.isRaw === true);
    return await new Promise((resolve, reject) => {
      cancel = () => reject(stopped());
      receive = chunk => {
        try {
          requireValue(Buffer.isBuffer(chunk));
          for (let i = 0; i < chunk.length; i++) {
            const byte = chunk[i];
            if (byte === 10 || byte === 13) {
              requireValue(i === chunk.length - 1);
              const value = bytes.toString('ascii', 0, size);
              requireValue(pattern.test(value));
              return resolve(value);
            }
            requireValue(byte >= 32 && byte <= 126 && size < bytes.length);
            bytes[size++] = byte;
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
export async function withReply(address, { gate, origin = staging, signal, timeout = 10_000 }, use) {
  const chunks = [];
  let body;
  try {
    assertPrivate();
    const url = new URL(address);
    const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
    requireValue(url.origin === origin && !url.username && !url.password && !url.hash &&
      (origin === staging || (local && ['http:', 'https:'].includes(url.protocol))));
    const headers = Object.fromEntries(gateHeaders({ url: staging + url.pathname + url.search }, gate)
      .map(({ name, value }) => [name, value]));
    const request = url.protocol === 'https:' ? https : http;
    const response = await new Promise((resolve, reject) => {
      const req = request(url, { agent: false, signal, headers, rejectUnauthorized: true });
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
      requireValue(length <= 25 * 1024 * 1024);
    }
    requireValue(response.complete && status(response.statusCode));
    body = Buffer.concat(chunks);
    return publicResult(await use({ status: response.statusCode, rawHeaders: response.rawHeaders, body }), [gate]);
  } catch {
    throw stopped();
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
function publicResult(value, secrets) {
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
export function child({ role, command = process.execPath, args, cwd, inputs = {}, temp, signal, timeout = 60_000, keyless = false }, parse) {
  return withHome(async home => {
    assertPrivate();
    requireValue(!signal?.aborted && isAbsolute(cwd) && isAbsolute(command));
    const env = childEnvironment(role, inputs, home, args, keyless);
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
