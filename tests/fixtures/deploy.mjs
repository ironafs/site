import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const guard = join(root, 'tests/fixtures/loopback-only.mjs');
export const token = 'synthetic-github-token';
export const sha = 'a'.repeat(40);
export const newer = 'b'.repeat(40);
export const repo = 'fixture/site';
export const workRun = (head = sha, changes) => ({
  id: 91, run_attempt: 2, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success',
  event: 'push', head_branch: 'main', head_sha: head, head_repository: { full_name: repo }, ...changes,
});
export const artifactsFor = (head = sha, attempt = 2) => [
  { id: 101, name: 'dist-cloudflare-' + head + '-' + attempt, expired: false },
  { id: 102, name: 'inventory-' + head + '-' + attempt, expired: false },
];

export function temp(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ironafs-deploy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export async function server(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

export async function githubFixture(t, head = sha) {
  const state = { head, runs: [workRun(head)], artifacts: artifactsFor(head), calls: [], onCall: () => {} };
  const base = await server(t, (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace('/repos/' + repo, '');
    state.calls.push({ path, url: req.url, method: req.method, headers: req.headers });
    const send = (body) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (state.onCall(path, res)) return;
    if (path === '/git/ref/heads/main') send({ ref: 'refs/heads/main', object: { type: 'commit', sha: state.head } });
    else if (path === '/actions/workflows/ci.yml/runs') send({ total_count: state.runs.length, workflow_runs: state.runs });
    else if (/^\/actions\/runs\/\d+\/artifacts$/.test(path)) send({ total_count: state.artifacts.length, artifacts: state.artifacts });
    else res.writeHead(500).end('unexpected test call');
  });
  return { state, env: { PATH: process.env.PATH, GITHUB_API_URL: base, GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token } };
}

export function command(file, args, options) {
  return new Promise(resolve => {
    execFile(file, args, options, (error, stdout, stderr) => resolve({
      code: error ? (error.code ?? error.signal ?? 1) : 0,
      signal: error?.signal ?? null,
      stdout, stderr,
    }));
  });
}

export function node(script, args, options) {
  return command(process.execPath, ['--import', guard, join(root, script), ...args], options);
}

export const lines = text => Object.fromEntries(text.trimEnd().split('\n').filter(Boolean).map(line => line.split('=')));
