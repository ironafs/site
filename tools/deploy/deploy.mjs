import { execFile } from 'node:child_process';
import { createWriteStream, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { stagingGateKeyPattern } from '../../src/hosting/headers.mjs';
import { policyPath } from '../../src/hosting/policy.mjs';
import { snapshot, verifyInventory } from './files.mjs';
import { github, identityFields, loopbackURL, mainHead, resolveCandidate, sameIdentity, summary, uuid, validateIdentity } from './resolve.mjs';

const execute = promisify(execFile);
const workerInputs = ['worker/index.mjs', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs'];
const wrangler = 'tools/deploy/node_modules/wrangler/bin/wrangler.js';
const staging = 'https://staging.ironafs.org';
const pathEnv = () => ({ PATH: process.env.PATH ?? '' });

class DeployError extends Error {}

async function child(command, args, cwd, env) {
  try {
    const { stdout } = await execute(command, args, { cwd, env: { ...pathEnv(), ...env } });
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '' };
  }
}

function ordinaryFile(root, path) {
  let current = root;
  const parts = path.split('/');
  const file = parts.pop();
  for (const part of parts) {
    current = join(current, part);
    if (!lstatSync(current).isDirectory()) throw new DeployError('Invalid directory in the checked inputs');
  }
  const absolute = join(current, file);
  if (!lstatSync(absolute).isFile()) throw new DeployError('Invalid file in the checked inputs');
  return absolute;
}

function copyWorker(source, candidate) {
  if (!lstatSync(source).isDirectory()) throw new DeployError('Invalid candidate source directory');
  mkdirSync(candidate, { mode: 0o700 });
  for (const path of workerInputs) {
    const destination = join(candidate, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(ordinaryFile(source, path), destination);
  }
}

function exactKeys(object, keys) {
  return object && typeof object === 'object' && Object.keys(object).length === keys.length &&
    keys.every(key => Object.hasOwn(object, key));
}

function writeConfig(source, candidate) {
  const base = JSON.parse(readFileSync(ordinaryFile(source, 'wrangler.jsonc'), 'utf8').replace(/^\/\/.*\n/gm, ''));
  const { assets, compatibility_date } = base;
  if (!exactKeys(base, ['name', 'main', 'compatibility_date', 'workers_dev', 'preview_urls', 'observability', 'assets']) ||
    !exactKeys(assets, ['directory', 'binding', 'not_found_handling', 'html_handling', 'run_worker_first']) ||
    !exactKeys(base.observability, ['enabled']) || base.observability.enabled !== false ||
    base.name !== 'ironafs-site' || base.main !== workerInputs[0] || base.workers_dev !== false || base.preview_urls !== false ||
    typeof compatibility_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(compatibility_date) ||
    assets.directory !== './dist-cloudflare' || assets.binding !== 'ASSETS' ||
    assets.not_found_handling !== '404-page' || assets.html_handling !== 'auto-trailing-slash' ||
    !Array.isArray(assets.run_worker_first) || assets.run_worker_first.length !== 1 || assets.run_worker_first[0] !== policyPath) {
    throw new DeployError('Checked Wrangler configuration is outside the allowlist');
  }
  const config = {
    name: 'ironafs-site-staging', main: workerInputs[0], compatibility_date,
    assets: {
      directory: './assets', binding: 'ASSETS', not_found_handling: assets.not_found_handling,
      html_handling: assets.html_handling, run_worker_first: assets.run_worker_first,
    },
    workers_dev: false, preview_urls: false, observability: { enabled: false },
  };
  const path = join(candidate, 'wrangler.json');
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  return path;
}

async function download(client, id, runner, destination) {
  const redirected = await client.api('/actions/artifacts/' + id + '/zip');
  const location = redirected.headers.get('Location');
  if (redirected.status !== 302 || !location) throw new DeployError('Artifact API did not return a download redirect');
  const url = new URL(location);
  const localApi = loopbackURL(new URL(process.env.GITHUB_API_URL ?? 'https://api.github.com'));
  const allowed = localApi ? loopbackURL(url) : url.protocol === 'https:';
  const api = new URL(process.env.GITHUB_API_URL ?? 'https://api.github.com');
  if (!allowed || url.origin === api.origin || url.username || url.password) throw new DeployError('Invalid artifact download origin');
  const archive = join(mkdtempSync(join(runner, 'artifact-')), 'artifact.zip');
  const response = await fetch(url, { redirect: 'manual' });
  if (response.status !== 200 || !response.body) throw new DeployError('Artifact download failed');
  await pipeline(response.body, createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
  const unpacker = fileURLToPath(new URL('unpack.py', import.meta.url));
  const { code } = await child('python3', ['-I', unpacker, archive, destination], runner);
  if (code !== 0) throw new DeployError('Artifact ZIP could not be safely unpacked');
}

const compareSnapshots = (roots, before) =>
  roots.every(([root, except], i) => snapshot(root, except) === before[i]);

async function fresh(client, identity) {
  const selected = await resolveCandidate(client, identity.sha);
  if (await mainHead(client) !== identity.sha || selected.sha !== identity.sha) {
    summary('Staging deploy stopped because the head of main moved.');
    return false;
  }
  if (!selected.deploy || !sameIdentity(selected, identity)) throw new DeployError('Candidate CI identity changed');
  return true;
}

function versionFrom(stdout, bootstrap) {
  const label = bootstrap ? 'Current Version ID:' : 'Worker Version ID:';
  const lines = stdout.split(/\r?\n/).filter(line => line.trimStart().startsWith(label));
  const version = lines.length === 1 && new RegExp('^' + label + ' (' + uuid + ')$').exec(lines[0].trim())?.[1];
  if (!version) throw new DeployError('Wrangler did not report a valid version id');
  return version;
}

function argsIdentity(args) {
  const identity = {};
  let bootstrap = false;
  const flags = new Map(identityFields.map(field => ['--' + field.replaceAll('_', '-'), field]));
  while (args.length) {
    const flag = args.shift();
    if (flag === '--bootstrap' && !bootstrap) bootstrap = true;
    else {
      const field = flags.get(flag);
      if (!field || Object.hasOwn(identity, field)) throw new DeployError('Invalid deployment argument');
      identity[field] = args.shift();
    }
  }
  validateIdentity(identity);
  return { identity, bootstrap };
}

async function deploy(args) {
  const { identity, bootstrap } = argsIdentity(args);
  const { GITHUB_WORKSPACE: workspace, RUNNER_TEMP: runner, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, STAGING_GATE_KEY } = process.env;
  if (!isAbsolute(workspace ?? '') || !isAbsolute(runner ?? '') ||
    !CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID || !stagingGateKeyPattern.test(STAGING_GATE_KEY ?? '')) {
    throw new DeployError('Required staging deploy inputs are missing or invalid');
  }
  const client = github();
  const trusted = join(workspace, 'trusted');
  const source = join(workspace, 'candidate-src');
  const candidate = join(runner, 'candidate');
  const assets = join(candidate, 'assets');
  const inventory = join(runner, 'inventory');

  const git = await child('git', ['-C', source, 'rev-parse', '--verify', 'HEAD^{commit}'], runner);
  if (git.code !== 0 || git.stdout.trim() !== identity.sha) throw new DeployError('Candidate checkout SHA differs from the resolved SHA');
  copyWorker(source, candidate);
  const roots = [[candidate, 'assets'], [trusted], [source]];
  const before = roots.map(([root, except]) => snapshot(root, except));
  await download(client, identity.assets_artifact_id, runner, assets);
  await download(client, identity.inventory_artifact_id, runner, inventory);
  if (!compareSnapshots(roots, before)) throw new DeployError('Protected deployment inputs changed during download');
  const inventoryFiles = readdirSync(inventory);
  if (inventoryFiles.length !== 1 || inventoryFiles[0] !== 'inventory.json') throw new DeployError('Expected only inventory.json');
  verifyInventory(assets, ordinaryFile(inventory, 'inventory.json'));
  const config = writeConfig(source, candidate);
  const workerCli = join(trusted, wrangler);
  const home = mkdtempSync(join(runner, 'wrangler-home-'));
  const wranglerEnv = { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, WRANGLER_SEND_METRICS: 'false', HOME: home };
  const runWrangler = (...parameters) => child(process.execPath, [workerCli, ...parameters], candidate, wranglerEnv);

  if (!await fresh(client, identity)) return 0;
  const upload = await runWrangler(...(bootstrap ? ['deploy'] : ['versions', 'upload']),
    '--config', config, '--tag', identity.sha, '--message', identity.sha);
  if (upload.code !== 0) throw new DeployError('Wrangler upload failed');
  const version = versionFrom(upload.stdout, bootstrap);
  if (!bootstrap) {
    if (!await fresh(client, identity)) return 0;
    const activation = await runWrangler('versions', 'deploy', version + '@100%', '--yes',
      '--config', config, '--message', identity.sha);
    if (activation.code !== 0) throw new DeployError('Wrangler activation failed');
  }

  let policy = 'skipped';
  let failed = false;
  if (!bootstrap) {
    const check = await child(process.execPath, [join(trusted, 'tools/check-live.mjs'),
      staging, '--staging', '--candidate', assets, '--header-env', 'STAGING_GATE_KEY'], candidate, { STAGING_GATE_KEY });
    policy = /^policy mode: (opt-in|opt-out|none succeeded)$/.exec(check.stdout.trimEnd().split('\n').at(-1))?.[1] ?? 'unavailable';
    failed = ![0, 3].includes(check.code) || policy === 'unavailable';
    if (check.code === 3) {
      console.log('::warning::Staging policy requests were rate limited.');
      summary('Warning: staging policy requests were rate limited.');
    }
  }
  summary('Staging deploy\n\n- SHA: ' + identity.sha + '\n- CI run: ' + identity.run_id + '\n- Worker version: ' + version +
    '\n- Bootstrap: ' + bootstrap + '\n- Policy mode: ' + policy);
  if (failed) throw new DeployError('Staging hosting check failed');
  return 0;
}

async function dryRun() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const runner = process.env.RUNNER_TEMP;
  if (!isAbsolute(runner ?? '')) throw new DeployError('RUNNER_TEMP must be an absolute directory');
  const temp = mkdtempSync(join(runner, 'staging-dry-run-'));
  const candidate = join(temp, 'candidate');
  const assets = join(candidate, 'assets');
  copyWorker(root, candidate);
  // Check the source before copying it, so cp cannot turn an invalid input into a valid one.
  verifyInventory(join(root, 'dist-cloudflare'), join(root, 'inventory.json'));
  cpSync(join(root, 'dist-cloudflare'), assets, { recursive: true });
  verifyInventory(assets, join(root, 'inventory.json'));
  const config = writeConfig(root, candidate);
  const home = join(temp, 'wrangler-home');
  mkdirSync(home);
  const guard = join(root, 'tests/fixtures/loopback-only.mjs');
  const out = join(temp, 'out');
  const { code, stdout } = await child(process.execPath, ['--import', guard, join(root, wrangler),
    'deploy', '--config', config, '--dry-run', '--outdir', out], candidate, { HOME: home, WRANGLER_SEND_METRICS: 'false' });
  if (code !== 0) throw new DeployError('Wrangler dry run failed');
  console.log(stdout.trimEnd());
}

export { copyWorker, deploy, ordinaryFile, versionFrom, workerInputs, wrangler, writeConfig };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--dry-run') await dryRun();
    else process.exitCode = await deploy(args);
  } catch (error) {
    // Child and API errors can include credentials, signed URLs or request content.
    console.error(error instanceof DeployError ? error.message : 'Staging deploy could not complete the candidate checks');
    process.exitCode = 1;
  }
}
