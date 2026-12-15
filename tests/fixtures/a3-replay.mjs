// Isolated replay child. Run the real deployment control flow against
// in-memory command and API doubles. No network or subprocess is needed.
import './loopback-only.mjs';
import assert from 'node:assert/strict';
import processes from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { artifactsFor, repo, root, sha, workRun } from './deploy.mjs';
import { assetInventory } from '../../tools/deploy/files.mjs';

const [bootstrapId, uploadId] = process.argv.slice(2);
const trusted = join(process.cwd(), 'trusted');
const source = join(process.cwd(), 'candidate-src');
mkdirSync(trusted);
for (const path of ['wrangler.jsonc', 'worker/index.mjs', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs']) {
  mkdirSync(dirname(join(source, path)), { recursive: true });
  copyFileSync(join(root, path), join(source, path));
}

globalThis.fetch = async (url, options) => {
  url = String(url);
  assert.equal(options.redirect, 'manual');
  if (url.startsWith('http://127.0.0.1:2/')) return new Response('fixture');
  const prefix = 'http://127.0.0.1:1/repos/' + repo;
  assert.ok(url.startsWith(prefix));
  const path = url.slice(prefix.length).split('?')[0];
  if (/^\/actions\/artifacts\/10[12]\/zip$/.test(path)) return Response.redirect('http://127.0.0.1:2/archive');
  if (path === '/git/ref/heads/main') return Response.json({ object: { sha } });
  if (path === '/actions/workflows/ci.yml/runs') return Response.json({ workflow_runs: [workRun()] });
  if (path === '/actions/runs/91/artifacts') return Response.json({ artifacts: artifactsFor() });
  throw new Error('Unexpected replay call');
};

let calls;
processes.execFile = () => { throw new Error('No real command in a replay'); };
processes.execFile[promisify.custom] = async (command, args, { cwd }) => {
  if (command === 'git') return { stdout: sha };
  if (command === 'python3') {
    const target = args.at(-1);
    mkdirSync(target);
    if (target.endsWith('/assets')) writeFileSync(join(target, '_headers'), 'fixture');
    else writeFileSync(join(target, 'inventory.json'), JSON.stringify(assetInventory(join(cwd, 'candidate/assets'))));
    return { stdout: '' };
  }
  assert.equal(command, process.execPath);
  calls.push(args);
  if (args[0] === join(trusted, 'tools/check-live.mjs')) return { stdout: 'policy mode: opt-in\n' };
  assert.equal(args[0], join(trusted, 'tools/deploy/node_modules/wrangler/bin/wrangler.js'));
  if (args[1] === 'deploy') return { stdout: 'Current Version ID: ' + bootstrapId + '\n' };
  if (args[2] === 'upload') return { stdout: 'Worker Version ID: ' + uploadId + '\n' };
  return { stdout: '' };
};
syncBuiltinESMExports();
const { deploy, wrangler } = await import('../../tools/deploy/deploy.mjs');
const rows = [];
for (const bootstrap of [true, false]) {
  const runner = join(process.cwd(), bootstrap ? 'bootstrap' : 'upload');
  mkdirSync(runner);
  const summary = join(runner, 'summary');
  // Disposable stand-ins satisfy the production entry checks. The fakes
  // neither read nor record a child environment.
  process.env = {
    GITHUB_WORKSPACE: process.cwd(), RUNNER_TEMP: runner, GITHUB_STEP_SUMMARY: summary,
    GITHUB_API_URL: 'http://127.0.0.1:1', GITHUB_REPOSITORY: repo, GITHUB_TOKEN: 'fixture',
    CLOUDFLARE_ACCOUNT_ID: 'fixture', CLOUDFLARE_API_TOKEN: 'fixture', STAGING_GATE_KEY: 'a'.repeat(64),
  };
  calls = [];
  const result = await deploy(['--sha', sha, '--run-id', '91', '--run-attempt', '2',
    '--assets-artifact-id', '101', '--inventory-artifact-id', '102', ...(bootstrap ? ['--bootstrap'] : [])]);
  assert.equal(result, 0);
  const version = bootstrap ? bootstrapId : uploadId;
  const cli = join(trusted, wrangler);
  const config = join(runner, 'candidate/wrangler.json');
  const upload = [cli, ...(bootstrap ? ['deploy'] : ['versions', 'upload']), '--config', config, '--tag', sha, '--message', sha];
  const activation = version + '@100%';
  assert.deepEqual(calls, bootstrap ? [upload] : [upload,
    [cli, 'versions', 'deploy', activation, '--yes', '--config', config, '--message', sha],
    [join(trusted, 'tools/check-live.mjs'), 'https://staging.ironafs.org', '--staging', '--candidate',
      join(runner, 'candidate/assets'), '--header-env', 'STAGING_GATE_KEY']]);
  const report = readFileSync(summary, 'utf8');
  assert.equal(report, 'Staging deploy\n\n- SHA: ' + sha + '\n- CI run: 91\n- Worker version: ' + version +
    '\n- Bootstrap: ' + bootstrap + '\n- Policy mode: ' + (bootstrap ? 'skipped' : 'opt-in') + '\n');
  rows.push({ version, skipped: calls.length === 1, ...(bootstrap ? {} : { activation: calls[1][3] }) });
}
console.log(JSON.stringify(rows));
