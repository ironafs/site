// Rewrites src/data/milestones.snapshot.json from the public GitHub API.
// Run by hand (`node tools/milestones.mjs`) or by a scheduled CI job that opens a PR; it never deploys. With
// `--out PATH` it writes the same shape to PATH instead: the push build's milestone file (MILESTONES_FILE), written by
// CI's fetch step before `npm ci`, which is why this script imports only node: modules. Its errors name a status or
// an error class only: never a header, a body or the token.
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const api = 'https://api.github.com/repos/ironafs/ironafs/milestones?state=all&sort=due_on';
const snapshot = fileURLToPath(new URL('../src/data/milestones.snapshot.json', import.meta.url));
const fields = ['number', 'title', 'state', 'open_issues', 'closed_issues', 'html_url'];

class Retryable extends Error {}

/** The API URL; for tests, MILESTONES_API_URL may name plain http on 127.0.0.1 (no credentials). Empty is unset. */
function apiUrl(value) {
  if (!value) return api;
  const refused = 'MILESTONES_API_URL must be the GitHub API URL or plain http on 127.0.0.1';
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(refused);
  }
  if (url.href === api) return api;
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password) return url.href;
  throw new Error(refused);
}

/** Whole milliseconds from the environment (tests only), each `least`..its default: an override only shortens. Empty is unset. */
function millis(name, value, fallback, least) {
  if (!value) return fallback;
  const parts = value.split(',');
  const allowed = (part, i) => /^\d{1,5}$/.test(part) && Number(part) >= least && Number(part) <= fallback[i];
  if (parts.length !== fallback.length || !parts.every(allowed)) {
    throw new Error(`${name} must be ${fallback.map(n => `${least}..${n}`).join(',')}`);
  }
  return parts.map(Number);
}

function target(args) {
  if (args.length === 0) return snapshot;
  if (args.length === 2 && args[0] === '--out' && args[1]) return args[1];
  throw new Error('usage: node tools/milestones.mjs [--out PATH]');
}

/** A thrown error's class; a network error's code too (a fixed identifier, never text from the server). */
function errorClass(error) {
  const code = error?.cause?.code;
  return typeof code === 'string' ? `${error.name} (${code})` : String(error?.name ?? 'Error');
}

/** One attempt. A timeout, a network error, a 5xx or a 429 may pass on a retry; anything else fails at once. */
async function attempt(url, headers, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  const failed = error => {
    const name = error?.name;
    // A network error carries a coded cause; fetch's refused redirect does not, and is not retried.
    const retry = name === 'TimeoutError' || name === 'AbortError' || (name === 'TypeError' && typeof error?.cause?.code === 'string');
    return retry ? new Retryable(errorClass(error)) : new Error(errorClass(error));
  };
  const response = await fetch(url, { headers, redirect: 'error', signal }).catch(error => { throw failed(error); });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const message = `GitHub API answered ${response.status}`;
    throw response.status >= 500 || response.status === 429 ? new Retryable(message) : new Error(message);
  }
  const body = await response.text().catch(error => { throw failed(error); });
  try {
    return JSON.parse(body);
  } catch {
    // The parser's own message quotes the body.
    throw new Error(`GitHub API answered ${response.status} with a body that is not JSON`);
  }
}

async function main() {
  const out = target(process.argv.slice(2));
  const url = apiUrl(process.env.MILESTONES_API_URL);
  const [timeoutMs] = millis('MILESTONES_TIMEOUT_MS', process.env.MILESTONES_TIMEOUT_MS, [10_000], 1);
  // Three attempts at most: at most 3 x 10 s + 2 s + 5 s.
  const pauses = millis('MILESTONES_RETRY_PAUSES_MS', process.env.MILESTONES_RETRY_PAUSES_MS, [2000, 5000], 0);
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let raw;
  for (let i = 0; ; i++) {
    try {
      raw = await attempt(url, headers, timeoutMs);
      break;
    } catch (error) {
      if (!(error instanceof Retryable) || i >= pauses.length) throw error;
      console.error(`milestones: attempt ${i + 1} failed (${error.message}); retrying in ${pauses[i]} ms`);
      await sleep(pauses[i]);
    }
  }
  if (!Array.isArray(raw)) throw new Error('GitHub API did not return an array');
  const slim = raw.map(m => Object.fromEntries(fields.map(f => [f, m?.[f]])));
  const fetchedAt = new Date().toISOString().slice(0, 10);
  writeFileSync(out, `${JSON.stringify({ fetchedAt, milestones: slim }, null, 2)}\n`);
  console.log(`wrote ${slim.length} milestones to ${out}`);
}

try {
  await main();
} catch (error) {
  // Only messages written above: a status, an error class or a setting, never a header or a body.
  console.error(`milestones: ${error instanceof Error ? error.message : 'failed'}`);
  process.exitCode = 1;
}
