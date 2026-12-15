import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import golden from '../../tests/fixtures/staging-wrangler.json' with { type: 'json' };
import { assembleCloudflare, validateHeaders } from '../build-cloudflare.mjs';
import { cache } from '../../src/hosting/headers.mjs';
import { copyWorker, ordinaryFile, versionFrom, workerInputs, writeConfig } from '../deploy/deploy.mjs';
import { assetInventory, snapshot, verifyInventory } from '../deploy/files.mjs';
import { shaPattern } from '../deploy/resolve.mjs';
import { checked, digest, guardedDry, head, localHead, manifest, pinnedWrangler, workspace } from './candidate.mjs';
import { apiGet, assertPrivate, child, evidence, operation, publicResult, staging, withHome, withInputs } from './private.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const kinds = ['rate', 'marker', 'absent', 'present'];
const description = 'tools/a3/fixture.json';
const check = ok => { if (!ok) throw new Error('Hand deployment incomplete'); };
const fields = (object, names) => check(same(Object.keys(object).sort(), names.sort()));
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const hash = path => digest(readFileSync(path));
const utc = () => new Date().toISOString();
const write = (path, value) => writeFileSync(path, value, { flag: 'wx', mode: 0o600 });
const encode = value => JSON.stringify(value, null, 2) + '\n';

async function git(cwd, signal, ...args) {
  const command = '/usr/bin/git';
  return child({ role: 'fixture', cwd, command, args: [command, ...args], signal }, ({ code, stdout }) => {
    check(code === 0);
    return stdout.toString();
  });
}

async function main(context) {
  const { dir, repo, signal } = context;
  const selected = await head(context);
  const receipt = checked(repo, dir);
  check(same(receipt.identity, selected.identity) && same(receipt.archives, selected.artifacts.map(item => item.digest)));
  pinnedWrangler(repo);
  check(!signal.aborted);
  return receipt;
}

function fixtureWorker(source, kind) {
  const replace = (anchor, replacement) => {
    check(source.split(anchor).length === 2);
    return source.replace(anchor, replacement);
  };
  const origin = "new URL(request.url).origin === '" + staging + "'";
  if (kind === 'rate') {
    const methods = "    if (request.method !== 'GET' && request.method !== 'HEAD') {";
    return replace(methods, [
      "    if (" + origin + " && request.method === 'OPTIONS' &&",
      "      request.headers.get('X-IronAFS-A3-Probe') === 'rate') {",
      "      return new Response(null, { status: 429, headers: { 'X-IronAFS-A3-Rate': '1' } });",
      "    }", methods,
    ].join('\n'));
  }
  const headers = "      headers: { ...policyHeaders, 'Content-Type': policyMediaType },";
  return replace(headers, [
    "      headers: { ...policyHeaders, 'Content-Type': policyMediaType,",
    "        ...(" + origin + " ? { 'X-IronAFS-A3-Marker': crypto.randomUUID() } : {}),",
    "      },",
  ].join('\n'));
}

function inputs({ repo, kind, dir }, { identity }) {
  const { sha } = identity;
  const x = 'a3-' + sha + '.txt';
  const paths = ['public/' + x, 'public/_astro/' + x];
  const files = new Map();
  if (kind === 'rate' || kind === 'marker') {
    files.set(workerInputs[0], fixtureWorker(read(ordinaryFile(repo, workerInputs[0])), kind));
  } else {
    const inventory = json(ordinaryFile(dir, 'inventory/inventory.json'));
    for (const path of paths) {
      check(!existsSync(join(repo, path)) && !inventory.some(item => item.path === path.slice(7)));
      if (kind === 'present') files.set(path, 'IronAFS ' + sha + '\n');
    }
  }
  files.set(description, encode({ kind, identity, absent: kind === 'absent' ? paths : [],
    inputs: [...files].map(([path, bytes]) => ({ path, digest: digest(bytes) })) }));
  return files;
}

async function prepare(context, receipt) {
  const { repo, kind, source, signal } = context;
  const files = inputs(context, receipt);
  check(!existsSync(source));
  const trailers = (await git(repo, signal, 'log', '-1', '--format=%(trailers:key=Assisted-by)', '--', 'tools/a3/hand.mjs')).trim();
  check(trailers && trailers.split('\n').every(line => /^Assisted-by: (none|[a-z0-9.-]+:[a-z0-9._-]+)$/i.test(line)));
  await git(repo, signal, 'worktree', 'add', '-b', 'a3-' + kind, source, receipt.identity.sha);
  check(lstatSync(source).isDirectory() && await localHead(source, signal) === receipt.identity.sha);
  for (const [path, bytes] of files) {
    const destination = join(source, path);
    const parts = dirname(path).split('/');
    let parent = source;
    for (const part of parts) {
      parent = join(parent, part);
      if (!existsSync(parent)) mkdirSync(parent);
      check(lstatSync(parent).isDirectory());
    }
    if (path === workerInputs[0]) {
      check(lstatSync(ordinaryFile(source, path)).nlink === 1);
      writeFileSync(destination, bytes);
    } else write(destination, bytes);
  }
  await git(source, signal, 'add', '--', ...files.keys());
  mkdirSync(join(source, 'scratch'), { mode: 0o700 });
  write(join(source, 'scratch/message'), 'Stage the ' + kind + ' rehearsal fixture\n\n' + trailers + '\n');
  return { ...receipt.identity, kind, inputs: files.size - 1 };
}

// Verify the single parent, every changed path and the Git object for
// every byte used from the working tree, including unchanged imports.
async function verifyCommit(context, receipt) {
  const { source, repo, signal, sha } = context;
  const parent = receipt.identity.sha;
  check(lstatSync(source).isDirectory() && sha !== parent && await localHead(source, signal) === sha);
  const run = (...args) => git(source, signal, ...args);
  check((await run('rev-list', '--parents', '--max-count=1', 'HEAD')).trim() === sha + ' ' + parent);
  const files = inputs(context, receipt);
  const changed = await run('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', parent, sha, '--');
  check(same(changed.split('\0').slice(0, -1).sort(), [...files.keys()].sort()));
  for (const path of [...workerInputs, 'wrangler.jsonc']) {
    if (!files.has(path)) files.set(path, read(ordinaryFile(repo, path)));
  }
  const tree = await run('ls-tree', '-z', sha, '--', ...files.keys());
  const expected = [];
  for (const [path, bytes] of files) {
    const file = ordinaryFile(source, path);
    check(lstatSync(file).nlink === 1 && readFileSync(file).equals(Buffer.from(bytes)));
    const oid = createHash('sha1').update('blob ' + Buffer.byteLength(bytes) + '\0').update(bytes).digest('hex');
    expected.push('100644 blob ' + oid + '\t' + path);
  }
  check(same(tree.split('\0').slice(0, -1).sort(), expected.sort()));
  check(!signal.aborted);
}

function assemble(context, folder, temp) {
  const { kind, source, dir, receipt } = context;
  const cwd = join(folder, 'candidate');
  const assets = join(cwd, 'assets');
  const inventory = join(folder, 'inventory.json');
  const original = join(dir, 'candidate/assets');
  const ci = ordinaryFile(dir, 'inventory/inventory.json');
  copyWorker(source, cwd);
  verifyInventory(original, ci);
  if (kind === 'absent' || kind === 'present') {
    const dist = join(temp, 'dist');
    cpSync(original, dist, { recursive: true, filter: file => file !== join(original, '_headers') });
    const roundTrip = join(temp, 'round-trip');
    assembleCloudflare(dist, roundTrip, join(temp, 'round-trip.json'));
    verifyInventory(roundTrip, ci);
    const x = 'a3-' + receipt.identity.sha + '.txt';
    const additions = [x, '_astro/' + x];
    if (kind === 'present') {
      for (const path of additions) copyFileSync(ordinaryFile(source, 'public/' + path), join(dist, path));
    }
    assembleCloudflare(dist, assets, inventory);
    if (kind === 'present') {
      const before = assetInventory(original);
      const after = assetInventory(assets);
      check(same(before.filter(entry => entry.path !== '_headers'),
        after.filter(entry => entry.path !== '_headers' && !additions.includes(entry.path))));
      const rule = validateHeaders([['/' + x, { 'Cache-Control': cache.week }]]);
      const headers = read(join(assets, '_headers'));
      check(headers.includes(rule) && headers.replace(rule, '') === read(join(original, '_headers')));
      for (const path of additions) check(read(ordinaryFile(assets, path)) === 'IronAFS ' + receipt.identity.sha + '\n');
    } else verifyInventory(assets, ci);
  } else {
    cpSync(original, assets, { recursive: true });
    copyFileSync(ci, inventory);
    verifyInventory(assets, ci);
  }
  verifyInventory(assets, inventory);
  check(same(json(writeConfig(source, cwd)), golden));
}

function protectedLayout(folder) {
  check(lstatSync(folder).isDirectory());
  const cwd = join(folder, 'candidate');
  const inventory = ordinaryFile(folder, 'inventory.json');
  check(same(json(ordinaryFile(cwd, 'wrangler.json')), golden));
  verifyInventory(join(cwd, 'assets'), inventory);
  return { inventory: hash(inventory), candidate: digest(snapshot(cwd)) };
}

function bundle(folder, sha) {
  return manifest(folder, { identity: { sha } }).modules[0].digest;
}

async function layout(context) {
  const { repo, dir, folder, sha, kind, receipt, signal } = context;
  mkdirSync(folder, { mode: 0o700 });
  const cwd = join(folder, 'candidate');
  const before = await withHome(async temp => {
    assemble(context, folder, temp);
    return protectedLayout(folder);
  }, dir);
  await guardedDry(context, cwd, folder);
  await verifyCommit(context, receipt);
  check(!signal.aborted && same(checked(repo, dir), receipt) && same(before, protectedLayout(folder)));
  const record = { kind, sha, parent: receipt.identity.sha, ...before, bundle: bundle(folder, sha) };
  write(join(folder, 'layout.json'), encode(record));
  return record;
}

// A persisted receipt alone cannot vouch for its neighbours. Recreate
// the exact handoff independently before trusting a previous layout.
async function verifiedLayout(context) {
  const { folder, dir, sha, kind, receipt } = context;
  const actual = protectedLayout(folder);
  const record = { kind, sha, parent: receipt.identity.sha, ...actual, bundle: bundle(folder, sha) };
  check(same(json(ordinaryFile(folder, 'layout.json')), record));
  await withHome(async temp => {
    assemble(context, temp, temp);
    check(same(actual, protectedLayout(temp)));
    await guardedDry(context, join(temp, 'candidate'), temp);
    check(bundle(temp, sha) === record.bundle && same(actual, protectedLayout(temp)));
  }, dir);
  return record;
}

const pending = 'restore-required.json';
const instruction = 'Keep Off. Restore checked main by fresh full staging-manual dispatch with bootstrap false. ' +
  'If ingress is uncertain, Close first. After verification run hand.mjs restore <deploy-run-id> <restored-version-id>.';

function history(dir) {
  if (!existsSync(join(dir, pending))) return [];
  const records = json(ordinaryFile(dir, pending));
  check(Array.isArray(records) && [1, 2].includes(records.length));
  for (const record of records) {
    const { kind, sha, version, parent, inventory, bundle, started, activated } = record;
    fields(record, ['kind', 'sha', 'version', 'parent', 'inventory', 'bundle', 'started', 'activated']);
    evidence({ sha, ok: activated });
    evidence({ sha: parent });
    if (version !== null) evidence({ version });
    check(kinds.includes(kind) && (!activated || version) && new Date(started).toISOString() === started);
    for (const value of [inventory, bundle]) check(typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value));
  }
  if (records.length === 2) check(records[0].kind === 'absent' && records[1].kind === 'present');
  return publicResult(records);
}

function save(dir, builds, secrets, initial = false) {
  const bytes = encode(publicResult(builds, secrets));
  const file = join(dir, pending);
  if (initial) write(file, bytes);
  else {
    write(file + '.new', bytes);
    renameSync(file + '.new', file);
  }
}

async function deploy(context, builds) {
  const { repo, dir, sha, folder, kind, receipt, signal, execute = child } = context;
  const record = await verifiedLayout(context);
  const before = digest(snapshot(folder));
  const cwd = join(folder, 'candidate');
  const config = join(cwd, 'wrangler.json');
  const verify = async () => {
    check(same(receipt, await main(context)));
    await verifyCommit(context, receipt);
    check(same(receipt, checked(repo, dir)) && same(history(dir), builds) &&
      same(protectedLayout(folder), { inventory: record.inventory, candidate: record.candidate }) &&
      bundle(folder, sha) === record.bundle && digest(snapshot(folder)) === before && !signal.aborted);
  };

  return withInputs(['account', 'deploy'], async inputs => {
    const secrets = Object.values(inputs);
    const call = (args, parse) => execute({ role: 'wrangler', cwd, signal, inputs,
      args: [pinnedWrangler(repo), 'versions', ...args] }, parse);
    await verify();
    const build = { kind, sha, parent: record.parent, inventory: record.inventory, bundle: record.bundle,
      started: utc(), version: null, activated: false };
    builds.push(build);
    // A lost response or interrupt can leave an upload on the service.
    // Make the restoration obligation durable before sending any bytes.
    save(dir, builds, secrets, builds.length === 1);
    const upload = await call(['upload', '--config', config, '--tag', sha, '--message', sha], ({ code, stdout }) =>
      ({ code, version: versionFrom(stdout.toString(), false) }));
    build.version = evidence({ version: upload.version }).version;
    save(dir, builds, secrets);
    check(upload.code === 0 && !builds.slice(0, -1).some(item => item.version === build.version));
    await verify();
    await call(['deploy', build.version + '@100%', '--yes', '--config', config, '--message', sha],
      ({ code }) => { check(code === 0); return true; });
    check(!signal.aborted);
    build.activated = true;
    save(dir, builds, secrets);
    return { ...build, end: utc(), line: 'Worker Version ID: ' + build.version, restoreRequired: true, instruction };
  }, context);
}

// The dispatch and approval belong to the owner in Actions. Verify the
// public run and actual deploy step, then require the independent UI,
// route, gate and HTTP evidence that a green run alone cannot establish.
async function restore(context, builds, run, version) {
  const { origin = 'https://api.github.com', signal, dir, output = process.stderr, receipt } = context;
  const { identity } = receipt;
  check(builds.length && builds.every(item => item.version !== version));
  const get = (suffix, verify) => apiGet(origin, '/repos/ironafs/site/actions/runs/' + run + suffix, { signal }, reply => {
    check(reply.status === 200 && !/rel="?next/.test(reply.headers.link ?? ''));
    verify(reply.json());
    return true;
  });
  const success = item => item.status === 'completed' && item.conclusion === 'success';
  await get('', item => {
    const created = Date.parse(item.created_at);
    check(typeof item.created_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(item.created_at) &&
      created > Date.parse(builds.at(-1).started) && created <= Date.now());
    if (item.inputs !== undefined) {
      check(item.inputs.sha === identity.sha && ['false', false].includes(item.inputs.bootstrap));
    }
    check(item.id === run && item.run_attempt === 1 && item.event === 'workflow_dispatch' &&
      item.path === '.github/workflows/deploy-staging.yml' && item.head_branch === 'main' &&
      item.head_sha === identity.sha && success(item));
  });
  await get('/attempts/1/jobs', ({ total_count, jobs }) => {
    check(Array.isArray(jobs) && jobs.length === total_count);
    const deploy = jobs.filter(item => item.name === 'deploy');
    check(deploy.length === 1 && deploy[0].run_id === run && deploy[0].run_attempt === 1 && success(deploy[0]));
    const steps = deploy[0].steps.filter(step => step.name === 'Deploy the checked candidate');
    check(steps.length === 1 && success(steps[0]));
  });
  const changed = builds.some(item => item.parent !== identity.sha);
  const marker = builds.some(item => item.kind === 'marker');
  output.write('Confirm Off and drained, fresh checked artifacts, approved staging-manual full dispatch, bootstrap false, ' +
    'matching summary and 100% activation, unchanged routes, gate, contract without warnings and restored' +
    (marker ? ' on both exits' : '') + (changed ? '. Main moved. Confirm reviewed replacement and invalidate old series' : '') +
    '. If unproved, Close.\n');
  await withInputs(['confirm'], () => true, context);
  check(same(receipt, await main(context)) && same(builds, history(dir)));
  // A restore without its matching archive still owns the pending builds.
  const record = 'restore-' + run + '.json';
  const archive = join(dir, 'builds-' + run + '.json');
  check(!existsSync(archive));
  for (const file of readdirSync(dir)) {
    const id = /^restore-([1-9]\d*)\.json$/.exec(file)?.[1];
    if (id && file !== record) check(existsSync(join(dir, 'builds-' + id + '.json')));
  }
  const saved = existsSync(join(dir, record)) ? json(ordinaryFile(dir, record)) : undefined;
  const end = saved === undefined ? utc() : saved.restored.end;
  check(new Date(end).toISOString() === end);
  const result = publicResult({ builds, changed, restored: { ...identity, run, version, bootstrap: false,
    environment: 'staging-manual', end } });
  if (saved === undefined) write(join(dir, record), encode(result));
  else check(same(saved, result));
  renameSync(join(dir, pending), archive);
  return result;
}

export function handCommand(args, options = {}) {
  return operation(async signal => {
    assertPrivate();
    const [verb, kind, sha] = args;
    if (verb === 'restore') {
      check(args.length === 3 && /^[1-9]\d*$/.test(kind) && Number.isSafeInteger(Number(kind)));
      evidence({ version: sha });
    } else {
      check(kinds.includes(kind) && (verb === 'prepare' ? args.length === 2 :
        ['layout', 'deploy'].includes(verb) && args.length === 3 && typeof sha === 'string' && shaPattern.test(sha)));
    }
    const repo = options.repo ?? root;
    const dir = workspace(repo);
    const context = { ...options, repo, dir, signal };
    const builds = history(dir);
    if (verb === 'restore') {
      check(builds.length);
      context.receipt = await main(context);
      return restore(context, builds, Number(kind), sha);
    }
    if (kind === 'present' && verb === 'deploy') check(builds.length === 1);
    check(!builds.length || (kind === 'present' && builds.length === 1 && builds[0].kind === 'absent' && builds[0].activated));
    const receipt = await main(context);
    check(builds.every(item => item.parent === receipt.identity.sha));
    Object.assign(context, { kind, sha, receipt, source: join(dir, kind), folder: join(dir, kind + '-layout') });
    if (verb === 'prepare') return publicResult(await prepare(context, receipt));
    await verifyCommit(context, receipt);
    if (verb === 'layout') return publicResult(await layout(context));
    return deploy(context, builds);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await handCommand(process.argv.slice(2)))); }
  catch {
    console.error('Hand operation incomplete. Reconcile any upload in Deployments. ' + instruction);
    process.exitCode = 1;
  }
}
