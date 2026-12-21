import { execFile } from 'node:child_process';
import { createWriteStream, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { policyPath } from '../../src/hosting/policy.mjs';
import { snapshot, verifyInventory } from './files.mjs';
import { github, identityFields, loopbackURL, ResolutionError, resolveCandidate, sameIdentity, summary, uuid, validateIdentity } from './resolve.mjs';

const execute = promisify(execFile);
const workerInputs = ['worker/index.mjs', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs'];
const wrangler = 'tools/deploy/node_modules/wrangler/bin/wrangler.js';
const stagingURL = 'https://staging.ironafs.org';
const productionURL = 'https://www.ironafs.org';
const pathEnv = () => ({ PATH: process.env.PATH ?? '' });
const waitSeconds = 300;
// A wall-clock limit for the whole check, so a slow server cannot outlast the job.
const checkSeconds = waitSeconds + 300;
const served = /^readiness: candidate served after (\d+) s \(\d+ consecutive rounds\)$/;
const timedOut = /^readiness: timed out after (\d+) s waiting for the candidate$/;
// check-live's own line forms. Anything else, such as a workflow command or a control character, is not printed.
const checkLines = [
  /^C\d{1,2} (GET|HEAD|POST|PUT) \/[!-~]*( [ -~]*)?$/,
  /^readiness round \d+: \d+ of \d+ requests pass$/,
  served,
  timedOut,
  /^Hosting contract passed$/,
  /^policy mode: (opt-in|opt-out|none succeeded)$/,
];
const lineLength = 300;
const lineCount = 1_200;

class DeployError extends Error {}

async function child(command, args, cwd, env, timeout = 0) {
  try {
    const { stdout } = await execute(command, args, { cwd, env: { ...pathEnv(), ...env }, timeout });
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

function writeConfig(source, candidate, production = false) {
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
    name: production ? 'ironafs-site-production' : 'ironafs-site-staging',
    main: workerInputs[0], compatibility_date: production ? '2026-01-01' : compatibility_date,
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

function reportedVersion(stdout, label) {
  const lines = stdout.split(/\r?\n/).filter(line => line.trimStart().startsWith(label));
  if (lines.length === 1) return new RegExp('^' + label + ' (' + uuid + ')$').exec(lines[0].trim())?.[1];
}

function versionFrom(stdout) {
  const version = reportedVersion(stdout, 'Worker Version ID:');
  if (!version) throw new DeployError('Wrangler did not report a valid version id');
  return version;
}

function deploymentArgs(args) {
  const identity = {};
  const modes = new Set();
  const flags = new Map(identityFields.map(field => ['--' + field.replaceAll('_', '-'), field]));
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run' || arg === '--production') {
      if (modes.has(arg)) throw new DeployError('Invalid deployment argument');
      modes.add(arg);
      continue;
    }
    const field = flags.get(arg);
    if (!field || Object.hasOwn(identity, field)) throw new DeployError('Invalid deployment argument');
    identity[field] = args[++i];
  }
  const dry = modes.has('--dry-run');
  if (dry && Object.keys(identity).length) throw new DeployError('Invalid deployment argument');
  if (!dry) validateIdentity(identity);
  return { identity, dry, production: modes.has('--production') };
}

async function deploy(args) {
  const { identity, dry, production } = deploymentArgs(args);
  const target = production ? 'production' : 'staging';
  const title = production ? 'Production' : 'Staging';
  if (dry) {
    await dryRun(production);
    return 0;
  }
  const { GITHUB_WORKSPACE: workspace, RUNNER_TEMP: runner, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env;
  if (!isAbsolute(workspace ?? '') || !isAbsolute(runner ?? '') ||
    !CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID) {
    throw new DeployError('Required ' + target + ' deploy inputs are missing or invalid');
  }
  const client = github();
  const trusted = join(workspace, 'trusted');
  const source = join(workspace, 'candidate-src');
  const candidate = join(runner, 'candidate');
  const assets = join(candidate, 'assets');
  const inventory = join(runner, 'inventory');

  async function checkIdentity() {
    const git = await child('git', ['-C', source, 'rev-parse', '--verify', 'HEAD^{commit}'], runner);
    if (git.code !== 0 || git.stdout.trim() !== identity.sha) throw new DeployError('Candidate checkout SHA differs from the resolved SHA');
    const selected = await resolveCandidate(client, identity.sha);
    if (!sameIdentity(selected, identity)) throw new DeployError('Candidate CI identity changed');
  }

  await checkIdentity();
  copyWorker(source, candidate);
  const roots = [[candidate, 'assets'], [trusted], [source]];
  const before = roots.map(([root, except]) => snapshot(root, except));
  await download(client, identity.assets_artifact_id, runner, assets);
  await download(client, identity.inventory_artifact_id, runner, inventory);
  if (!compareSnapshots(roots, before)) throw new DeployError('Protected deployment inputs changed during download');
  const inventoryFiles = readdirSync(inventory);
  if (inventoryFiles.length !== 1 || inventoryFiles[0] !== 'inventory.json') throw new DeployError('Expected only inventory.json');
  verifyInventory(assets, ordinaryFile(inventory, 'inventory.json'));
  const config = writeConfig(source, candidate, production);
  const workerCli = join(trusted, wrangler);
  const packageFile = ordinaryFile(trusted, 'tools/deploy/package.json');
  const pin = JSON.parse(readFileSync(packageFile, 'utf8')).devDependencies.wrangler;
  const home = mkdtempSync(join(runner, 'wrangler-home-'));
  const wranglerEnv = { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, WRANGLER_SEND_METRICS: 'false', HOME: home };
  const runWrangler = (...parameters) => child(process.execPath, [workerCli, ...parameters], candidate, wranglerEnv);

  const summaryLines = [
    title + ' deploy', '',
    '- SHA: ' + identity.sha,
    '- CI run: ' + identity.run_id,
    '- CI attempt: ' + identity.run_attempt,
    '- Assets artifact: ' + identity.assets_artifact_id,
    '- Inventory artifact: ' + identity.inventory_artifact_id,
    '- Wrangler: ' + pin,
  ];

  await checkIdentity();
  // One-time production creation.
  if (production) {
    const creation = await runWrangler('deploy', '--config', config, '--message', identity.sha);
    const version = reportedVersion(creation.stdout, 'Current Version ID:');
    if (version) summaryLines.push('- Worker version: ' + version);
    if (creation.code !== 0 || !version) {
      const message = 'Production creation is uncertain. Reconcile the result in the Cloudflare dashboard.';
      summary([...summaryLines, '- ' + message].join('\n'));
      throw new DeployError(message);
    }
    summary(summaryLines.join('\n'));
    await checkIdentity();
  } else {
    const upload = await runWrangler('versions', 'upload', '--config', config, '--tag', identity.sha, '--message', identity.sha);
    if (upload.code !== 0) throw new DeployError('Wrangler upload failed');
    const version = versionFrom(upload.stdout);

    await checkIdentity();
    const activation = await runWrangler('versions', 'deploy', version + '@100%', '--yes',
      '--config', config, '--message', identity.sha);
    summaryLines.push('- Worker version: ' + version);
    if (activation.code !== 0) {
      summary([...summaryLines, '- Activation result is unknown. Check the active version in the Cloudflare dashboard.'].join('\n'));
      throw new DeployError('Wrangler activation failed');
    }
  }

  const checkTarget = production ? [productionURL] : [stagingURL, '--staging'];
  const check = await child(process.execPath, [join(trusted, 'tools/check-live.mjs'),
    ...checkTarget, '--candidate', assets, '--wait', String(waitSeconds)], candidate, {}, checkSeconds * 1000);
  const finished = typeof check.code === 'number';
  const lines = check.stdout ? check.stdout.replace(/\n$/, '').split('\n') : [];
  let shown = 0;
  for (const line of lines) {
    if (shown < lineCount && line.length <= lineLength && checkLines.some(form => form.test(line))) {
      console.log(line);
      shown++;
    }
  }
  console.log('check-live: ' + (lines.length - shown) + ' lines withheld');
  if (finished && check.code !== 0) console.log('check-live exited with code ' + check.code + '; its stderr is not shown');
  const readiness = lines.findLast(line => served.test(line) || timedOut.test(line));
  const waited = readiness === undefined ? 'unavailable' : served.test(readiness)
    ? 'served after ' + served.exec(readiness)[1] + ' s' : 'timed out after ' + timedOut.exec(readiness)[1] + ' s';
  const last = check.stdout.trimEnd().split('\n').at(-1);
  const policy = /^policy mode: (opt-in|opt-out|none succeeded)$/.exec(last)?.[1] ?? 'unavailable';
  summary([
    // One-time production creation already recorded the version and identity.
    ...(production ? [] : summaryLines),
    '- check-live exit: ' + (finished ? check.code : 'none (did not finish)'),
    '- Readiness: ' + waited,
    '- Policy mode: ' + policy,
  ].join('\n'));
  if (!finished) throw new DeployError('check-live did not finish (wall-clock limit ' + checkSeconds + ' s)');
  if (check.code === 3) {
    console.log('::warning::' + title + ' policy requests were rate limited.');
    summary('Warning: ' + target + ' policy requests were rate limited.');
  } else if (check.code === 4) {
    throw new DeployError('Timed out after ' + waitSeconds + ' s waiting for ' + target + ' to pass the readiness checks; ' +
      'the last round\'s failures are in the log above');
  } else if (check.code !== 0) throw new DeployError(title + ' hosting check failed');
  return 0;
}

async function dryRun(production) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const runner = process.env.RUNNER_TEMP;
  if (!isAbsolute(runner ?? '')) throw new DeployError('RUNNER_TEMP must be an absolute directory');
  const temp = mkdtempSync(join(runner, production ? 'production-dry-run-' : 'staging-dry-run-'));
  const candidate = join(temp, 'candidate');
  const assets = join(candidate, 'assets');
  copyWorker(root, candidate);
  // Check the source before copying it, so cp cannot turn an invalid input into a valid one.
  verifyInventory(join(root, 'dist-cloudflare'), join(root, 'inventory.json'));
  cpSync(join(root, 'dist-cloudflare'), assets, { recursive: true });
  verifyInventory(assets, join(root, 'inventory.json'));
  const config = writeConfig(root, candidate, production);
  const home = join(temp, 'wrangler-home');
  mkdirSync(home);
  const guard = join(root, 'tests/fixtures/loopback-only.mjs');
  const out = join(temp, 'out');
  const { code, stdout } = await child(process.execPath, ['--import', guard, join(root, wrangler),
    'deploy', '--config', config, '--dry-run', '--outdir', out], candidate, { HOME: home, WRANGLER_SEND_METRICS: 'false' });
  if (code !== 0) throw new DeployError('Wrangler dry run failed');
  console.log(stdout.trimEnd());
}

export { child, copyWorker, deploy, ordinaryFile, versionFrom, workerInputs, wrangler, writeConfig };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  try {
    process.exitCode = await deploy(args);
  } catch (error) {
    // Child and API errors can include credentials, signed URLs or request content.
    console.error(error instanceof DeployError || error instanceof ResolutionError
      ? error.message : (args.includes('--production') ? 'Production' : 'Staging') + ' deploy could not complete the candidate checks');
    process.exitCode = 1;
  }
}
