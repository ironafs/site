import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { copyWorker, ordinaryFile, versionFrom, workerInputs, wrangler, writeConfig } from '../deploy/deploy.mjs';
import { snapshot, verifyInventory } from '../deploy/files.mjs';
import { identityFields, mainHead, resolveCandidate, sameIdentity, shaPattern, validateIdentity } from '../deploy/resolve.mjs';
import { apiGet, child, choice, evidence, operation, publicResult, withHome } from './private.mjs';
import { budget, watchCommand, watcher } from './watch.mjs';
import golden from '../../tests/fixtures/staging-wrangler.json' with { type: 'json' };

export { budget, watcher, checked, digest, head, localHead, manifest, protectedInputs, workspace };
const root = fileURLToPath(new URL('../..', import.meta.url));
const repository = 'ironafs/site';
const check = ok => { if (!ok) throw new Error('Candidate incomplete'); };
const digest = bytes => createHash('sha256').update(bytes).digest('base64');
const hash = path => digest(readFileSync(path));
const read = path => JSON.parse(readFileSync(path));
const guard = 'tests/fixtures/loopback-only.mjs';

async function localHead(repo, signal) {
  const command = '/usr/bin/git';
  const git = args => child({ role: 'checkout', command, args: [command, ...args], cwd: repo, signal }, ({ code, stdout }) => {
    check(code === 0);
    return stdout.toString().trim();
  });
  check(await git(['status', '--porcelain', '--untracked-files=normal']) === '');
  return evidence({ sha: await git(['rev-parse', '--verify', 'HEAD^{commit}']) }).sha;
}

function artifact(item, run) {
  const { id, name, expired, digest: reported, workflow_run } = item;
  check(Number.isSafeInteger(id) && id > 0 && typeof name === 'string' && typeof expired === 'boolean');
  if (workflow_run) check(String(workflow_run.id) === run);
  const match = typeof reported === 'string' && /^sha256:([a-f0-9]{64})$/.exec(reported);
  if (reported != null) check(match);
  return { id, name, expired, digest: match ? Buffer.from(match[1], 'hex').toString('base64') : null };
}

// Keep A2's selection and exact five fields. Also prove that its stopping
// page really was the end and associate each digest with the selected run.
async function head({ repo, origin = 'https://api.github.com', checkout = localHead, signal }) {
  const local = await checkout(repo, signal);
  check(shaPattern.test(local));
  const lists = new Map();
  const client = {
    repository,
    async api(path) {
      const data = await apiGet(origin, '/repos/' + repository + path, { signal }, reply => {
        check(reply.status === 200);
        const body = reply.json();
        if (path === '/git/ref/heads/main') return { object: evidence({ sha: body.object.sha }) };
        const url = new URL(path, origin);
        const run = /^\/actions\/runs\/(\d+)\/artifacts$/.exec(url.pathname)?.[1];
        const key = run ? 'artifacts' : 'workflow_runs';
        const items = body[key];
        const total = body.total_count;
        check(Number.isSafeInteger(total) && total >= 0 && total < 1000 && Array.isArray(items));
        const list = lists.get(url.pathname) ?? { total, ids: new Map() };
        check(list.total === total && list.ids.size === (Number(url.searchParams.get('page')) - 1) * 100 &&
          items.length === Math.min(100, total - list.ids.size));
        const rows = items.map(item => {
          check(Number.isSafeInteger(item.id) && item.id > 0 && !list.ids.has(item.id));
          const row = run ? artifact(item, run) : {
            id: item.id, run_attempt: item.run_attempt, path: item.path, status: item.status, conclusion: item.conclusion,
            event: item.event, head_sha: item.head_sha, head_branch: item.head_branch,
            head_repository: { full_name: item.head_repository?.full_name },
          };
          list.ids.set(item.id, row);
          return row;
        });
        check(!/rel="next"/.test(reply.headers.link ?? '') || list.ids.size < total);
        lists.set(url.pathname, list);
        return { [key]: rows };
      });
      return { status: 200, json: () => data };
    },
  };
  const selected = await resolveCandidate(client, local);
  check(selected.deploy && selected.sha === await mainHead(client));
  const identity = Object.fromEntries(identityFields.map(field => [field, selected[field]]));
  const list = lists.get('/actions/runs/' + identity.run_id + '/artifacts').ids;
  const artifacts = [identity.assets_artifact_id, identity.inventory_artifact_id].map(id => list.get(Number(id)));
  check(artifacts[0].id !== artifacts[1].id);
  return { identity, artifacts };
}

function protectedInputs(repo) {
  const files = ['wrangler.jsonc', ...workerInputs, 'tools/deploy/unpack.py', guard, wrangler];
  return [...files.map(path => hash(ordinaryFile(repo, path))), digest(snapshot(join(repo, 'tools/deploy')))];
}

function workspace(repo) {
  const scratch = join(repo, 'scratch');
  const dir = join(scratch, 'a3');
  for (const path of [scratch, dir]) {
    if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
    check(lstatSync(path).isDirectory());
  }
  return dir;
}

function checked(repo, dir) {
  const receipt = read(ordinaryFile(dir, 'checked.json'));
  validateIdentity(receipt.identity);
  const candidate = join(dir, 'candidate');
  check(same(receipt.protected, protectedInputs(repo)) && snapshot(candidate, 'assets') === receipt.snapshot);
  const manifest = ordinaryFile(dir, 'inventory/inventory.json');
  check(hash(manifest) === receipt.inventory && same(read(ordinaryFile(candidate, 'wrangler.json')), golden));
  verifyInventory(join(candidate, 'assets'), manifest);
  return receipt;
}

// Only replace a previous, recognisable checked tree. Never remove the
// hand-deployment directories that share the rehearsal workspace.
function publish(source, target, names) {
  const previous = join(source, 'previous');
  mkdirSync(previous);
  const moved = [];
  const installed = [];
  try {
    for (const name of names) {
      if (existsSync(join(target, name))) {
        renameSync(join(target, name), join(previous, name));
        moved.push(name);
      }
      renameSync(join(source, name), join(target, name));
      installed.push(name);
    }
  } catch (error) {
    for (const name of installed.reverse()) renameSync(join(target, name), join(source, name));
    for (const name of moved.reverse()) renameSync(join(previous, name), join(target, name));
    throw error;
  }
}

async function verifyPair(options, selected) {
  const { repo, execute = child, signal } = options;
  const { identity, artifacts } = selected;
  const dir = workspace(repo);
  const before = protectedInputs(repo);
  return withHome(async temp => {
    const candidate = join(temp, 'candidate');
    copyWorker(repo, candidate);
    const protectedCandidate = snapshot(candidate);
    const archives = [];
    for (const [i, name] of ['assetsZip', 'inventoryZip'].entries()) {
      const path = await choice(name, options);
      const item = artifacts[i];
      check(basename(path) === item.name + '.zip' && lstatSync(path).isFile() && item.digest);
      const archive = join(temp, name + '.zip');
      copyFileSync(path, archive);
      check(hash(archive) === item.digest);
      archives.push(archive);
    }
    const assets = join(candidate, 'assets');
    const inventory = join(temp, 'inventory');
    for (const [i, destination] of [assets, inventory].entries()) {
      check(same(before, protectedInputs(repo)) && hash(archives[i]) === artifacts[i].digest);
      await execute({ role: 'unpack', command: '/usr/bin/python3', cwd: temp, signal,
        args: [ordinaryFile(repo, 'tools/deploy/unpack.py'), archives[i], destination] },
      ({ code }) => { check(code === 0); return true; });
      check(snapshot(candidate, 'assets') === protectedCandidate && same(before, protectedInputs(repo)));
    }
    check(same(readdirSync(inventory), ['inventory.json']));
    const manifest = ordinaryFile(inventory, 'inventory.json');
    verifyInventory(assets, manifest);
    check(same(read(writeConfig(repo, candidate)), golden));
    const receipt = { identity, archives: artifacts.map(item => item.digest), inventory: hash(manifest),
      snapshot: snapshot(candidate, 'assets'), protected: before };
    writeFileSync(join(temp, 'checked.json'), JSON.stringify(receipt), { flag: 'wx' });
    check(same(selected, await head(options)));
    checked(repo, temp);
    const names = ['candidate', 'inventory', 'checked.json'];
    if (names.some(name => existsSync(join(dir, name)))) {
      const old = read(ordinaryFile(dir, 'checked.json'));
      validateIdentity(old.identity);
      check(snapshot(join(dir, 'candidate'), 'assets') === old.snapshot &&
        old.inventory === hash(ordinaryFile(dir, 'inventory/inventory.json')));
      verifyInventory(join(dir, 'candidate/assets'), join(dir, 'inventory/inventory.json'));
    }
    check(!signal.aborted);
    publish(temp, dir, names);
    return { ...identity, inventory: receipt.inventory };
  }, dir);
}

// With the fixed staging config Wrangler bundles the Worker into one
// ES module. Fail on new files until their upload types are known.
function manifest(dir, receipt) {
  const out = join(dir, 'out');
  check(lstatSync(out).isDirectory());
  for (const file of readdirSync(out)) {
    check(['index.js', 'index.js.map', 'README.md'].includes(file));
    ordinaryFile(out, file);
  }
  const entry = 'index.js';
  const file = ordinaryFile(out, entry);
  check(lstatSync(file).size > 0);
  return { sha: receipt.identity.sha, entry,
    modules: [{ name: entry, type: 'application/javascript+module', digest: hash(file) }],
    settings: { bindings: [{ type: 'assets', name: golden.assets.binding }], assets: golden.assets } };
}

export function dryBundle(repo = root) {
  const dir = workspace(repo);
  const receipt = checked(repo, dir);
  const result = manifest(dir, receipt);
  const saved = read(ordinaryFile(dir, 'bundle.json'));
  check(same(saved, { receipt, result }));
  return publicResult(result);
}

export function pinnedWrangler(repo) {
  check(read(ordinaryFile(repo, 'tools/deploy/node_modules/wrangler/package.json')).version === '4.173.1');
  return ordinaryFile(repo, wrangler);
}

export async function guardedDry({ repo, execute = child, signal }, cwd, temp) {
  const args = [pinnedWrangler(repo), 'deploy', '--config', join(cwd, 'wrangler.json'),
    '--dry-run', '--outdir', join(temp, 'out')];
  await execute({ role: 'dry', cwd, args, guard: ordinaryFile(repo, guard), signal },
    ({ code }) => { check(code === 0); return true; });
}

async function dry(options, selected) {
  const { repo, signal } = options;
  const dir = workspace(repo);
  const receipt = checked(repo, dir);
  check(sameIdentity(receipt.identity, selected.identity) &&
    same(receipt.archives, selected.artifacts.map(item => item.digest)));
  return withHome(async temp => {
    await guardedDry(options, join(dir, 'candidate'), temp);
    check(same(receipt, checked(repo, dir)) && !signal.aborted);
    const result = manifest(temp, receipt);
    writeFileSync(join(temp, 'bundle.json'), JSON.stringify({ receipt, result }), { flag: 'wx' });
    if (existsSync(join(dir, 'out'))) {
      const previous = read(ordinaryFile(dir, 'bundle.json'));
      check(same(previous.result, manifest(dir, previous.receipt)));
    }
    publish(temp, dir, ['out', 'bundle.json']);
    return dryBundle(repo);
  }, dir);
}

export function replay(lines, parent) {
  return operation(async signal => {
    check(lines.length === 2);
    const versions = lines.map((line, i) => versionFrom(line, i === 0));
    return withHome(cwd => child({ role: 'public', cwd, signal: parent ?? signal,
      args: [join(root, 'tests/fixtures/a3-replay.mjs'), ...versions] }, ({ code, stdout }) => {
      check(code === 0);
      const rows = JSON.parse(stdout);
      check(same(rows, [{ version: versions[0], skipped: true },
        { version: versions[1], skipped: false, activation: versions[1] + '@100%' }]));
      return rows;
    }));
  });
}

export function candidateCommand(args, options = {}) {
  return operation(async signal => {
    const [verb] = args;
    check(args.length === 1 && ['head', 'check', 'dry', 'replay', 'watch'].includes(verb));
    const context = { repo: root, ...options, signal };
    if (verb === 'watch') return watchCommand(context);
    if (verb === 'replay') {
      return replay([await choice('bootstrapLine', context), await choice('uploadLine', context)], signal);
    }
    const selected = await head(context);
    if (verb === 'head') return publicResult(selected.identity);
    return verb === 'check' ? verifyPair(context, selected) : dry(context, selected);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await candidateCommand(process.argv.slice(2)))); }
  catch { console.error('Candidate observation incomplete'); process.exitCode = 1; }
}
