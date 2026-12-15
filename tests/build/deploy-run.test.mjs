import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { githubFixture, newer, node, repo, root, server, temp, token } from '../fixtures/deploy.mjs';
import golden from '../fixtures/staging-wrangler.json' with { type: 'json' };

const apiToken = 'synthetic-cloudflare-token';
const account = 'synthetic-cloudflare-account';
const gate = 'c'.repeat(64);
const version = '12345678-1234-4234-8234-123456789abc';
const provisional = readFileSync(join(root, 'tests/fixtures/wrangler-version.txt'), 'utf8');
const inputs = ['wrangler.jsonc', 'worker/index.mjs', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs'];
const baseAssets = { _headers: 'headers', 'index.html': 'page' };
const childPaths = {
  wrangler: 'tools/deploy/node_modules/wrangler/bin/wrangler.js',
  check: 'tools/check-live.mjs',
};

function zip(files, link) {
  return execFileSync('python3', ['-I', '-c', `
import io, json, stat, sys, zipfile
files, link = json.load(sys.stdin)
stream = io.BytesIO()
with zipfile.ZipFile(stream, 'w') as archive:
    for name, value in files.items():
        entry = zipfile.ZipInfo(name)
        if name == link:
            entry.create_system = 3
            entry.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(entry, value)
sys.stdout.buffer.write(stream.getvalue())
`], { input: JSON.stringify([files, link]), env: { PATH: process.env.PATH } });
}

const inventory = files => JSON.stringify(Object.entries(files).sort(([a], [b]) => a < b ? -1 : 1)
  .map(([path, data]) => ({ path, size: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') })));

function write(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

// Store distinct synthetic commit objects in the temporary fixture repositories.
function checkout(path, label) {
  mkdirSync(path, { recursive: true });
  const git = (args, input) => execFileSync('git', ['-C', path, ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  git(['init', '--template=']);
  const tree = git(['hash-object', '-w', '-t', 'tree', '--stdin'], '');
  const author = 'Fixture <fixture@example.invalid> 1700000000 +0000';
  const commit = git(['hash-object', '-w', '-t', 'commit', '--stdin'],
    'tree ' + tree + '\nauthor ' + author + '\ncommitter ' + author + '\n\n' + label + '\n');
  write(join(path, '.git/HEAD'), commit + '\n');
  return commit;
}

async function fixture(t, options = {}) {
  const dir = temp(t);
  const workspace = join(dir, 'workspace');
  const source = join(workspace, 'candidate-src');
  const trusted = join(workspace, 'trusted');
  const runner = join(dir, 'runner');
  const candidate = join(runner, 'candidate');
  mkdirSync(runner);
  const checkedSha = checkout(source, 'candidate source');
  const workflowSha = checkout(trusted, 'trusted workflow');
  for (const file of inputs) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    copyFileSync(join(root, file), join(source, file));
  }
  if (options.config) {
    const path = join(source, 'wrangler.jsonc');
    const config = JSON.parse(readFileSync(path, 'utf8').replace(/^\/\/.*\n/gm, ''));
    options.config(config);
    write(path, JSON.stringify(config));
  }
  const downloadCalls = [];
  const signed = '/payload?signature=synthetic-signed-location&artifact=';
  const assetZip = zip(options.assets ?? baseAssets, options.link);
  const listed = inventory(options.manifest ?? baseAssets);
  const manifestZip = zip({ 'inventory.json': options.reverseInventory ? JSON.stringify(JSON.parse(listed).reverse()) : listed });
  const origin = await server(t, (req, res) => {
    downloadCalls.push({ url: req.url, headers: req.headers });
    if (req.url === signed + '101') {
      options.duringDownload?.({ trusted, source, candidate });
      if (options.secondRedirect) return res.writeHead(302, { Location: signed + 'redirected-assets' }).end();
      res.writeHead(200).end(assetZip);
    } else if (req.url === signed + 'redirected-assets') {
      res.writeHead(200).end(assetZip);
    } else if (req.url === signed + '102') {
      options.duringInventory?.({ trusted, source, candidate });
      res.writeHead(200).end(manifestZip);
    } else res.writeHead(404).end();
  });
  const { state, env } = await githubFixture(t, checkedSha);
  state.onCall = (path, res) => {
    if (path === '/actions/runs/91/artifacts') options.duringLookup?.(state, { runner, candidate });
    const match = /^\/actions\/artifacts\/(10[12])\/zip$/.exec(path);
    if (!match) return false;
    if (options.direct) res.writeHead(200).end(match[1] === '101' ? assetZip : manifestZip);
    else res.writeHead(302, { Location: origin + signed + match[1] }).end();
    return true;
  };
  const recording = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(path.join(process.cwd(), '../subprocesses'), JSON.stringify({
  entry: process.argv[1], args, cwd: process.cwd(), env: process.env,
}) + '\\n');
console.error(Object.values(process.env).join(' '));
`;
  write(join(trusted, childPaths.wrangler), recording + `
if (args[0] === 'deploy') console.log(${JSON.stringify(options.versionLine ?? provisional)});
if (args[1] === 'upload') console.log(${JSON.stringify(options.versionLine ?? 'Worker Version ID: ' + version)});
`);
  write(join(trusted, childPaths.check), "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\n" +
    recording + '\nconsole.log("policy mode: opt-in");\nprocess.exitCode = ' + (options.checkCode ?? 0) + ';');
  const summaryFile = join(runner, 'summary');
  write(summaryFile, '');
  const callArgs = [
    '--sha', options.wrongCheckout ? workflowSha : checkedSha, '--run-id', '91', '--run-attempt', '2',
    '--assets-artifact-id', '101', '--inventory-artifact-id', '102',
  ];
  const run = async (args = callArgs) => {
    const result = await node('tools/deploy/deploy.mjs', args, {
      cwd: dir, env: {
        ...env, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: runner, GITHUB_STEP_SUMMARY: summaryFile,
        CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_ACCOUNT_ID: account, STAGING_GATE_KEY: gate, CARRY_ME: 'unexpected',
      },
    });
    const records = join(runner, 'subprocesses');
    const calls = existsSync(records) ? readFileSync(records, 'utf8').trimEnd().split('\n').map(JSON.parse) : [];
    const summary = readFileSync(summaryFile, 'utf8');
    for (const value of [token, apiToken, account, gate, signed]) {
      assert.ok(![result.stdout, result.stderr, summary].some(text => text.includes(value)), 'diagnostics leaked synthetic data');
    }
    return { ...result, summary, calls };
  };
  return { run, callArgs, checkedSha, workflowSha, trusted, runner, candidate, state, downloadCalls, origin, signed };
}

test('the handoff scopes credentials and activates only the checked uploaded version', async t => {
  const { run, candidate, checkedSha, workflowSha, trusted, state, downloadCalls, signed } = await fixture(t, { reverseInventory: true });
  assert.notEqual(workflowSha, checkedSha);
  const result = await run();
  assert.equal(result.code, 0, result.stderr);
  const config = join(candidate, 'wrangler.json');
  const common = ['--config', config, '--tag', checkedSha, '--message', checkedSha];
  assert.equal(result.calls.length, 3);
  if (process.platform === 'darwin') {
    // macOS can insert its process encoding after exec receives the explicit environment.
    for (const call of result.calls) delete call.env.__CF_USER_TEXT_ENCODING;
  }
  const [upload, activate, check] = result.calls;
  assert.deepEqual(upload.args, ['versions', 'upload', ...common]);
  assert.deepEqual(activate.args, ['versions', 'deploy', version + '@100%', '--yes', '--config', config, '--message', checkedSha]);
  assert.deepEqual(check.args, ['https://staging.ironafs.org', '--staging', '--candidate', join(candidate, 'assets'), '--header-env', 'STAGING_GATE_KEY']);
  for (const call of [upload, activate]) {
    assert.equal(call.cwd, candidate);
    assert.equal(call.entry, join(trusted, childPaths.wrangler));
    const { HOME: home, ...env } = call.env;
    assert.match(home, /\/wrangler-home-/);
    assert.deepEqual(readdirSync(home), []);
    assert.deepEqual(env, { PATH: process.env.PATH, CLOUDFLARE_API_TOKEN: apiToken,
      CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: 'false' });
  }
  assert.equal(check.entry, join(trusted, childPaths.check));
  assert.equal(check.cwd, candidate);
  assert.deepEqual(check.env, { PATH: process.env.PATH, STAGING_GATE_KEY: gate });
  assert.equal(downloadCalls.length, 2);
  for (const [i, call] of downloadCalls.entries()) {
    assert.equal(call.url, signed + (101 + i));
    assert.ok(!Object.hasOwn(call.headers, 'authorization'));
    assert.ok(!JSON.stringify(call).includes(token));
  }
  assert.deepEqual(state.calls.map(call => call.path), [
    '/actions/artifacts/101/zip', '/actions/artifacts/102/zip',
    ...Array(2).fill(['/git/ref/heads/main', '/actions/workflows/ci.yml/runs', '/actions/runs/91/artifacts', '/git/ref/heads/main']).flat(),
  ]);
  assert.ok(state.calls.every(call => call.url.startsWith('/repos/' + repo + '/') && call.headers.authorization === 'Bearer ' + token));
  assert.ok(state.calls.filter(call => call.path.endsWith('/runs')).every(call => call.url.includes('head_sha=' + checkedSha)));
  assert.match(result.summary, new RegExp(checkedSha + '[\\s\\S]*91[\\s\\S]*' + version + '[\\s\\S]*opt-in'));
  const actual = JSON.parse(readFileSync(config, 'utf8'));
  assert.deepEqual(actual, golden);
  assert.equal(resolve(dirname(config), actual.main), join(candidate, 'worker/index.mjs'));
});

test('candidate checkout mismatch stops before download, copying or Wrangler', async t => {
  const { state, run, candidate } = await fixture(t, { wrongCheckout: true });
  const result = await run();
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(state.calls, []);
  assert.equal(existsSync(candidate), false);
});

test('all five validated identity arguments are required before any download', async t => {
  const { callArgs, state, run } = await fixture(t);
  for (let i = 0; i < callArgs.length; i += 2) {
    const missing = callArgs.filter((_, index) => index !== i && index !== i + 1);
    const invalid = callArgs.map((arg, index) => index === i + 1 ? arg + 'x' : arg);
    for (const args of [missing, invalid]) {
      const result = await run(args);
      assert.equal(result.code, 1, callArgs[i]);
      assert.deepEqual(result.calls, []);
    }
  }
  assert.deepEqual(state.calls, []);
});

test('a push during the final artifact lookup prevents starting Wrangler', async t => {
  const { run, state } = await fixture(t, { duringLookup: current => { current.head = newer; } });
  const result = await run();
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls, []);
  assert.match(result.summary, /head of main moved/);
  assert.equal(state.calls.at(-1).path, '/git/ref/heads/main');
});

test('head movement before lookup and between upload and activation are both caught', async t => {
  await t.test('before lookup', async t => {
    const { state, run } = await fixture(t);
    state.head = newer;
    const result = await run();
    assert.equal(result.code, 0);
    assert.deepEqual(result.calls, []);
    assert.match(result.summary, /head of main moved/);
  });
  await t.test('after upload', async t => {
    const { run } = await fixture(t, {
      duringLookup: (current, { runner }) => { if (existsSync(join(runner, 'subprocesses'))) current.head = newer; },
    });
    const result = await run();
    assert.equal(result.code, 0);
    assert.deepEqual(result.calls.map(call => call.args[1]), ['upload']);
    assert.match(result.summary, /head of main moved/);
  });
});

test('every same-SHA run or artifact identity change fails before Wrangler', async t => {
  for (const field of ['run_id', 'run_attempt', 'assets_artifact_id', 'inventory_artifact_id']) {
    await t.test(field, async t => {
      const { run, state } = await fixture(t);
      if (field === 'run_id') state.runs[0].id++;
      if (field === 'run_attempt') {
        state.runs[0].run_attempt++;
        for (const item of state.artifacts) item.name = item.name.replace(/-2$/, '-3');
      }
      if (field === 'assets_artifact_id') state.artifacts[0].id++;
      if (field === 'inventory_artifact_id') state.artifacts[1].id++;
      const result = await run();
      assert.equal(result.code, 1);
      assert.deepEqual(result.calls, []);
    });
  }
});

test('invalid downloads, archive entries, assets, protected inputs and configs never call Wrangler', async t => {
  const plus = path => ({ ...baseAssets, [path]: 'unapproved bytes' });
  const refusedArchive = ({ candidate, downloadCalls }) => {
    assert.equal(existsSync(join(candidate, 'assets')), false);
    assert.equal(downloadCalls.length, 1);
  };
  const refusedSnapshot = ({ state }) => assert.equal(state.calls.length, 2);
  const cases = [
    ['API 200', { direct: true }, ({ state, downloadCalls }) => {
      assert.equal(state.calls.length, 1);
      assert.equal(downloadCalls.length, 0);
    }],
    ['second redirect', { secondRedirect: true }, ({ downloadCalls }) => assert.equal(downloadCalls.length, 1)],
    ['file missing', { assets: { _headers: baseAssets._headers } }],
    ['_headers absent and omitted from inventory', { assets: { 'index.html': 'page' }, manifest: { 'index.html': 'page' } }],
    ['file contents differ at the same size', { assets: { ...baseAssets, 'index.html': 'swap' } }],
    ['extra file', { assets: plus('extra.txt') }],
    ...['.secret.txt', '_worker.js', '_routes.json', '_redirects'].map(path => [path, { assets: plus(path), manifest: plus(path) }]),
    ...[['../escape', 'escape'], ['/absolute', 'absolute']].map(([path, name]) =>
      [path, { assets: plus(path), manifest: plus(name) }, refusedArchive]),
    ['link archive entry', { assets: plus('link'), manifest: plus('link'), link: 'link' }, refusedArchive],
    ['planted symlink', {
      manifest: { ...baseAssets, link: baseAssets._headers },
      duringInventory: ({ candidate }) => symlinkSync('_headers', join(candidate, 'assets/link')),
    }],
    ['extra file outside assets', { duringDownload: ({ candidate }) => write(join(candidate, 'unexpected.txt'), 'extra') }],
    ['overwrite copied Worker', { duringDownload: ({ candidate }) => write(join(candidate, 'worker/index.mjs'), 'changed') }],
    ['overwrite trusted CLI', {
      duringDownload: ({ trusted }) => appendFileSync(join(trusted, childPaths.wrangler), '\n// changed\n'),
    }, refusedSnapshot],
    ['overwrite candidate config', {
      duringDownload: ({ source }) => {
        const path = join(source, 'wrangler.jsonc');
        write(path, '// changed\n' + readFileSync(path, 'utf8'));
      },
    }, refusedSnapshot],
    ...['build', 'route', 'routes', 'kv_namespaces', 'env', 'triggers'].map(key => [key, { config: conf => { conf[key] = {}; } }]),
    ['nested assets key', { config: conf => { conf.assets.additional = true; } }],
    ['nested observability key', { config: conf => { conf.observability.logs = { enabled: true }; } }],
  ];
  for (const [name, options, check] of cases) {
    await t.test(name, async t => {
      const setup = await fixture(t, options);
      const result = await setup.run();
      assert.equal(result.code, 1);
      assert.deepEqual(result.calls, []);
      assert.equal(existsSync(join(setup.runner, 'candidate/escape')), false);
      check?.(setup);
    });
  }
});

test('version parser rejects missing and malformed ids, and bootstrap skips the staging check', async t => {
  for (const versionLine of ['No version', 'Worker Version ID: invalid-id']) {
    await t.test(versionLine, async t => {
      const { run } = await fixture(t, { versionLine });
      const result = await run();
      assert.equal(result.code, 1);
      assert.equal(result.calls.length, 1);
    });
  }
  await t.test('bootstrap', async t => {
    const { run, callArgs, candidate, checkedSha } = await fixture(t);
    const result = await run([...callArgs, '--bootstrap']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.calls.map(call => call.args), [
      ['deploy', '--config', join(candidate, 'wrangler.json'), '--tag', checkedSha, '--message', checkedSha],
    ]);
    assert.match(result.summary, /Bootstrap: true[\s\S]*Policy mode: skipped/);
  });
});

test('failed hosting checks fail the job and exit 3 warns', async t => {
  for (const checkCode of [1, 3]) {
    await t.test(String(checkCode), async t => {
      const { run } = await fixture(t, { checkCode });
      const result = await run();
      assert.equal(result.code, checkCode === 1 ? 1 : 0, result.stderr);
      assert.equal(result.calls.length, 3);
      if (checkCode === 3) assert.match(result.stdout, /::warning::/);
    });
  }
});
