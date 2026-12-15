import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const guard = fileURLToPath(new URL('loopback-only.mjs', import.meta.url));
const inputs = ['wrangler.jsonc', 'worker/index.mjs', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs', 'dist-cloudflare'];

export const wranglerEnvironment = home => ({ PATH: process.env.PATH, HOME: home, WRANGLER_SEND_METRICS: 'false' });

function ready(child) {
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { output = (output + chunk).slice(-8000); });
  }
  return new Promise((resolve, reject) => {
    const finish = (error, url) => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('close', closed);
      child.off('error', failed);
      if (error) reject(error);
      else resolve(url);
    };
    const message = raw => {
      if (typeof raw !== 'string') return;
      let event;
      try { event = JSON.parse(raw); } catch { return; }
      if (event.event !== 'DEV_SERVER_READY') return;
      if (event.ip !== '127.0.0.1' || !Number.isInteger(event.port) || event.port <= 0) {
        finish(new Error('Wrangler reported an invalid loopback endpoint'));
      } else finish(null, 'http://' + event.ip + ':' + event.port);
    };
    const closed = (code, signal) => finish(new Error('Wrangler exited before readiness (' + (code ?? signal) + ')\n' + output));
    const failed = error => finish(error);
    const timer = setTimeout(() => finish(new Error('Wrangler readiness timed out\n' + output)), 25_000);
    child.on('message', message);
    child.once('close', closed);
    child.once('error', failed);
  });
}

export async function withWrangler(run) {
  const directory = mkdtempSync(join(tmpdir(), 'ironafs-wrangler-'));
  const home = join(directory, 'home');
  const project = join(directory, 'config');
  const state = join(directory, 'state');
  const group = process.platform !== 'win32';
  let child;
  let close;
  let stopped = false;
  const terminate = () => {
    if (!child?.pid || stopped) return;
    try { process.kill(group ? -child.pid : child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const cleanup = () => {
    terminate();
    rmSync(directory, { recursive: true, force: true });
  };
  process.once('exit', cleanup);
  try {
    mkdirSync(home);
    mkdirSync(state);
    for (const input of inputs) {
      const destination = join(project, input);
      mkdirSync(dirname(destination), { recursive: true });
      cpSync(join(root, input), destination, { recursive: true });
    }
    // Supply Miniflare's local request metadata cache with an unknown country.
    // Its uncached fallback simulates US and its refresh would call Cloudflare.
    const cfCache = join(project, '.wrangler/cache');
    mkdirSync(cfCache, { recursive: true });
    writeFileSync(join(cfCache, 'cf.json'), '{}');
    child = spawn(process.execPath, [
      '--import', guard, join(root, 'node_modules/wrangler/bin/wrangler.js'),
      'dev', '--local', '--config', join(project, 'wrangler.jsonc'), '--persist-to', state,
      '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0',
    ], { cwd: project, env: wranglerEnvironment(home), detached: group, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    close = new Promise(resolve => child.once('close', () => { stopped = true; resolve(); }));
    return await run({ url: await ready(child), directory, project });
  } finally {
    try {
      if (child?.pid && !stopped) {
        child.kill('SIGTERM');
        await Promise.race([close, delay(3000, undefined, { ref: false })]);
        terminate();
        await close;
      }
    } finally {
      process.off('exit', cleanup);
      cleanup();
    }
  }
}
