import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { child } from '../../tools/deploy/deploy.mjs';
import { command, githubFixture, newer, node, repo, root, server, temp, token } from '../fixtures/deploy.mjs';
import golden from '../fixtures/staging-wrangler.json' with { type: 'json' };
import productionGolden from '../fixtures/production-wrangler.json' with { type: 'json' };

const apiToken = 'synthetic-cloudflare-token';
const account = 'synthetic-cloudflare-account';
const version = '12345678-1234-4234-8234-123456789abc';
const pin = '4.0.123';
const inputs = ['wrangler.jsonc', 'worker/index.mjs', 'src/hosting/headers.mjs', 'src/hosting/policy.mjs'];
const baseAssets = { _headers: 'headers', 'index.html': 'page' };
const served = 'readiness: candidate served after 12 s (3 consecutive rounds)';
// One-time production creation.
const creationVersionLine = 'Current Version ID: ' + version;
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

// Store synthetic commit objects in the temporary fixture repositories.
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
  const checkedSha = checkout(trusted, 'main');
  checkout(source, options.wrongCheckout ? 'different commit' : 'main');
  write(join(trusted, 'tools/deploy/package.json'), JSON.stringify({ devDependencies: { wrangler: pin } }));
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
  let lookups = 0;
  state.onCall = (path, res) => {
    if (path === '/actions/runs/91/artifacts') options.duringLookup?.(state, { runner, lookup: ++lookups });
    const match = /^\/actions\/artifacts\/(10[12])\/zip$/.exec(path);
    if (!match) return false;
    if (options.direct) res.writeHead(200).end(match[1] === '101' ? assetZip : manifestZip);
    else res.writeHead(302, { Location: origin + signed + match[1] }).end();
    return true;
  };
  // macOS may add its process encoding after exec receives the allowlisted environment.
  const git = join(dir, 'bin/git');
  write(git, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const names = Object.keys(process.env).filter(name => name !== '__CF_USER_TEXT_ENCODING');
fs.appendFileSync('git-calls', JSON.stringify({ args, names }) + '\\n');
const path = process.env.PATH.split(':').slice(1).join(':');
process.stdout.write(require('node:child_process').execFileSync('git', args, { env: { PATH: path } }));
`);
  chmodSync(git, 0o700);
  const path = dirname(git) + ':' + env.PATH;
  const recording = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(path.join(process.cwd(), '../subprocesses'), JSON.stringify({
  entry: process.argv[1], args, cwd: process.cwd(),
  names: Object.keys(process.env).filter(name => name !== '__CF_USER_TEXT_ENCODING').sort(),
  path: process.env.PATH, home: process.env.HOME, metrics: process.env.WRANGLER_SEND_METRICS,
  credentials: process.env.CLOUDFLARE_API_TOKEN === ${JSON.stringify(apiToken)} &&
    process.env.CLOUDFLARE_ACCOUNT_ID === ${JSON.stringify(account)},
}) + '\\n');
console.error('child diagnostic');
`;
  write(join(trusted, childPaths.wrangler), recording + `
if (args[1] === 'upload') console.log(${JSON.stringify(options.versionLine ?? 'Worker Version ID: ' + version)});
if (args[1] === ${JSON.stringify(options.failWrangler)}) process.exitCode = 1;
// One-time production creation.
if (args[0] === 'deploy') {
  const assert = require('node:assert/strict');
  assert.deepEqual(args, ['deploy', '--config', path.join(process.cwd(), 'wrangler.json'), '--message', ${JSON.stringify(checkedSha)}]);
  console.log(${JSON.stringify(options.creationOutput ?? creationVersionLine)});
  process.exitCode = ${options.creationCode ?? 0};
}
`);
  write(join(trusted, childPaths.check), "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\n" +
    recording + 'for (const line of ' + JSON.stringify(options.checkOutput ?? [served, 'policy mode: opt-in']) +
    ') console.log(line);\n' + (options.checkSignal ? "process.kill(process.pid, 'SIGTERM');\n" : '') + 'process.exitCode = ' +
    (options.checkCode ?? 0) + ';');
  const summaryFile = join(runner, 'summary');
  write(summaryFile, '');
  const callArgs = [
    '--sha', checkedSha, '--run-id', '91', '--run-attempt', '2',
    '--assets-artifact-id', '101', '--inventory-artifact-id', '102',
  ];
  const run = async (args = callArgs) => {
    const result = await node('tools/deploy/deploy.mjs', args, {
      cwd: dir, env: {
        ...env, PATH: path, GITHUB_REF: 'refs/heads/main', GITHUB_SHA: checkedSha,
        GITHUB_WORKSPACE: workspace, RUNNER_TEMP: runner, GITHUB_STEP_SUMMARY: summaryFile,
        CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_ACCOUNT_ID: account, CARRY_ME: 'unexpected',
      },
    });
    const records = join(runner, 'subprocesses');
    const calls = existsSync(records) ? readFileSync(records, 'utf8').trimEnd().split('\n').map(JSON.parse) : [];
    const gitLog = join(runner, 'git-calls');
    const gitCalls = existsSync(gitLog) ? readFileSync(gitLog, 'utf8').trimEnd().split('\n').map(JSON.parse) : [];
    const summary = readFileSync(summaryFile, 'utf8');
    for (const value of [token, apiToken, account, signed, 'child diagnostic']) {
      assert.ok(![result.stdout, result.stderr, summary].some(text => text.includes(value)), 'diagnostics leaked synthetic data');
    }
    return { ...result, summary, calls, gitCalls };
  };
  return { run, callArgs, checkedSha, path, source, trusted, runner, candidate, state, downloadCalls, signed };
}

function expectedSummary(sha, code, policy, readiness = 'unavailable') {
  return 'Staging deploy\n\n' + [
    'SHA: ' + sha, 'CI run: 91', 'CI attempt: 2', 'Assets artifact: 101', 'Inventory artifact: 102',
    'Wrangler: ' + pin, 'Worker version: ' + version, 'check-live exit: ' + code, 'Readiness: ' + readiness,
    'Policy mode: ' + policy,
  ].map(item => '- ' + item + '\n').join('');
}

function checkSummary(summary, sha, code, policy, readiness) {
  for (const line of expectedSummary(sha, code, policy, readiness).trimEnd().split('\n')) {
    assert.ok(summary.split('\n').includes(line), line);
  }
}

test('the handoff scopes credentials and activates only the checked uploaded version', async t => {
  const { run, candidate, checkedSha, path, source, trusted, state, downloadCalls, signed } = await fixture(t, { reverseInventory: true });
  const result = await run();
  assert.equal(result.code, 0, result.stderr);
  const config = join(candidate, 'wrangler.json');
  const common = ['--config', config, '--tag', checkedSha, '--message', checkedSha];
  assert.equal(result.calls.length, 3);
  const [upload, activate, check] = result.calls;
  assert.deepEqual(upload.args, ['versions', 'upload', ...common]);
  assert.deepEqual(activate.args, ['versions', 'deploy', version + '@100%', '--yes', '--config', config, '--message', checkedSha]);
  assert.deepEqual(check.args, ['https://staging.ironafs.org', '--staging', '--candidate', join(candidate, 'assets'), '--wait', '300']);
  for (const call of [upload, activate]) {
    assert.equal(call.cwd, candidate);
    assert.equal(call.entry, join(trusted, childPaths.wrangler));
    assert.match(call.home, /\/wrangler-home-/);
    assert.deepEqual(readdirSync(call.home), []);
    assert.deepEqual(call.names, ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'HOME', 'PATH', 'WRANGLER_SEND_METRICS']);
    assert.equal(call.credentials, true);
    assert.equal(call.path, path);
    assert.equal(call.metrics, 'false');
  }
  assert.equal(check.entry, join(trusted, childPaths.check));
  assert.equal(check.cwd, candidate);
  assert.deepEqual(check.names, ['PATH']);
  assert.equal(check.path, path);
  assert.deepEqual(result.gitCalls, Array(3).fill({
    names: ['PATH'], args: ['-C', source, 'rev-parse', '--verify', 'HEAD^{commit}'],
  }));
  assert.equal(downloadCalls.length, 2);
  for (const [i, call] of downloadCalls.entries()) {
    assert.equal(call.url, signed + (101 + i));
    assert.ok(!Object.hasOwn(call.headers, 'authorization'));
    assert.ok(!JSON.stringify(call).includes(token));
  }
  const lookup = ['/git/ref/heads/main', '/actions/workflows/ci.yml/runs', '/actions/runs/91/artifacts', '/git/ref/heads/main'];
  assert.deepEqual(state.calls.map(call => call.path), [
    ...lookup, '/actions/artifacts/101/zip', '/actions/artifacts/102/zip', ...lookup, ...lookup,
  ]);
  assert.ok(state.calls.every(call => call.url.startsWith('/repos/' + repo + '/') && call.headers.authorization === 'Bearer ' + token));
  assert.ok(state.calls.filter(call => call.path.endsWith('/runs')).every(call => call.url.includes('head_sha=' + checkedSha)));
  checkSummary(result.summary, checkedSha, 0, 'opt-in', 'served after 12 s');
  assert.deepEqual(result.stdout.trimEnd().split('\n'), [served, 'policy mode: opt-in', 'check-live: 0 lines withheld']);
  assert.equal(existsSync(join(candidate, 'wrangler.jsonc')), false);
  for (const file of inputs.slice(1)) assert.deepEqual(readFileSync(join(candidate, file)), readFileSync(join(source, file)));
  for (const [file, body] of Object.entries(baseAssets)) assert.equal(readFileSync(join(candidate, 'assets', file), 'utf8'), body);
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

test('a push before preparation stops the job before copying or downloading', async t => {
  const { state, run, candidate, downloadCalls } = await fixture(t);
  state.head = newer;
  const result = await run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /head of main/);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(downloadCalls, []);
  assert.equal(existsSync(candidate), false);
});

test('each identity check catches a push during its artifact lookup before the next Wrangler call', async t => {
  for (const [index, step] of [1, 5, 7].entries()) {
    await t.test('step ' + step, async t => {
      const { run, state, downloadCalls } = await fixture(t, {
        duringLookup(current, { lookup }) {
          if (lookup === index + 1) current.head = newer;
        },
      });
      const result = await run();
      assert.equal(result.code, 1);
      assert.match(result.stderr, /head of main/);
      assert.equal(state.calls.at(-1).path, '/git/ref/heads/main');
      assert.equal(downloadCalls.length, step === 1 ? 0 : 2);
      assert.deepEqual(result.calls.map(call => call.args[1]), step === 7 ? ['upload'] : []);
      assert.equal(result.summary, '');
    });
  }
});

test('a push between the initial check and upload prevents upload', async t => {
  const { run, state } = await fixture(t, { duringDownload: () => { state.head = newer; } });
  const result = await run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /head of main/);
  assert.deepEqual(result.calls, []);
});

test('a push during upload is caught on the first head read after upload', async t => {
  const { run, state, runner } = await fixture(t);
  const lookup = state.onCall;
  state.onCall = (path, res) => {
    if (path === '/git/ref/heads/main' && existsSync(join(runner, 'subprocesses'))) state.head = newer;
    return lookup(path, res);
  };
  const result = await run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /head of main/);
  assert.deepEqual(result.calls.map(call => call.args[1]), ['upload']);
  assert.equal(result.summary, '');
});

test('a changed artifact after upload leaves the version inactive', async t => {
  const { run } = await fixture(t, {
    duringLookup(current, { runner }) {
      if (existsSync(join(runner, 'subprocesses'))) current.artifacts[0].id++;
    },
  });
  const result = await run();
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls.map(call => call.args[1]), ['upload']);
  assert.equal(result.summary, '');
});

test('every same-SHA run or artifact identity change fails before Wrangler', async t => {
  for (const field of ['run_id', 'run_attempt', 'assets_artifact_id', 'inventory_artifact_id']) {
    await t.test(field, async t => {
      const { run, state, downloadCalls } = await fixture(t);
      if (field === 'run_id') state.runs[0].id++;
      if (field === 'run_attempt') {
        state.runs[0].run_attempt++;
        for (const item of state.artifacts) item.name = item.name.replace(/-2$/, '-3');
      }
      if (field === 'assets_artifact_id') state.artifacts[0].id++;
      if (field === 'inventory_artifact_id') state.artifacts[1].id++;
      const result = await run();
      assert.equal(result.code, 1);
      assert.deepEqual(downloadCalls, []);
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
  const refusedSnapshot = ({ state }) => assert.equal(state.calls.length, 6);
  const cases = [
    ['API 200', { direct: true }, ({ state, downloadCalls }) => {
      assert.equal(state.calls.length, 5);
      assert.equal(downloadCalls.length, 0);
    }],
    ['second redirect', { secondRedirect: true }, ({ downloadCalls }) => assert.equal(downloadCalls.length, 1)],
    ['assets already exist', { duringDownload: ({ candidate }) => mkdirSync(join(candidate, 'assets')) }],
    ['inventory already exists', { duringDownload: ({ candidate }) => mkdirSync(join(dirname(candidate), 'inventory')) }],
    ['file size differs', { assets: { ...baseAssets, 'index.html': 'extra bytes' } }],
    ['_headers unlisted', { manifest: { 'index.html': 'page' } }],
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
    ...Object.entries({
      name: 'other', main: 'other.mjs', compatibility_date: '2026-1-1', workers_dev: true, preview_urls: true,
      observability: { enabled: true },
    }).map(([key, value]) => [key, { config: conf => { conf[key] = value; } }]),
    ...Object.entries({
      directory: './other', binding: 'OTHER', not_found_handling: 'none', html_handling: 'none',
      run_worker_first: ['/other'],
    }).map(([key, value]) => [key, { config: conf => { conf.assets[key] = value; } }]),
    ['non-string date', { config: conf => { conf.compatibility_date = [conf.compatibility_date]; } }],
    ['non-array policy path', { config: conf => { conf.assets.run_worker_first = conf.assets.run_worker_first[0]; } }],
    ['extra Worker path', { config: conf => { conf.assets.run_worker_first.push('/other'); } }],
    ['missing key', { config: conf => { delete conf.assets.binding; } }],
    ['missing observability', { config: conf => { delete conf.observability; } }],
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
      if (options.config) assert.match(result.stderr, /configuration is outside the allowlist/);
      check?.(setup);
    });
  }
});

test('version parser refuses a missing, malformed or ambiguous version id', async t => {
  const valid = 'Worker Version ID: ' + version;
  for (const [label, versionLine] of [
    ['missing', 'No version'], ['malformed', 'Worker Version ID: invalid-id'], ['ambiguous', valid + '\n' + valid],
  ]) {
    await t.test(label, async t => {
      const { run } = await fixture(t, { versionLine });
      const result = await run();
      assert.equal(result.code, 1);
      assert.equal(result.calls.length, 1);
      assert.match(result.stderr, /version id/);
    });
  }
});

test('failed versions upload stops before the next command', async t => {
  const { run } = await fixture(t, { failWrangler: 'upload' });
  const result = await run();
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls.map(call => call.args[1]), ['upload']);
  assert.equal(result.summary, '');
});

test('failed versions deploy reports the uploaded version and unknown activation before exiting 1', async t => {
  const { run, checkedSha } = await fixture(t, { failWrangler: 'deploy' });
  const result = await run();
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls.map(call => call.args[1]), ['upload', 'deploy']);
  for (const item of [
    'SHA: ' + checkedSha, 'CI run: 91', 'CI attempt: 2', 'Assets artifact: 101', 'Inventory artifact: 102',
    'Wrangler: ' + pin, 'Worker version: ' + version,
  ]) assert.ok(result.summary.split('\n').includes('- ' + item), item);
  assert.match(result.summary, /activation result is unknown[^\n]*check the active version in the Cloudflare dashboard/i);
});

test('after activation every check writes a summary, failure exits 1 and rate limiting warns', async t => {
  for (const [checkCode, checkOutput, policy] of [
    [1, ['could not read the response'], 'unavailable'], [1, ['policy mode: opt-out'], 'opt-out'],
    [3, ['policy mode: none succeeded'], 'none succeeded'], [3, [], 'unavailable'],
  ]) {
    await t.test(checkCode + ' ' + policy, async t => {
      const { run, checkedSha } = await fixture(t, { checkCode, checkOutput });
      const result = await run();
      assert.equal(result.code, checkCode === 1 ? 1 : 0, result.stderr);
      assert.equal(result.calls.length, 3);
      checkSummary(result.summary, checkedSha, checkCode, policy);
      if (checkCode === 3) assert.match(result.stdout, /::warning::/);
    });
  }
});

const limitLines = [
  'C1 GET / failed: response body exceeded 145208 bytes',
  'C1 HEAD / failed: raw HEAD response exceeded 65536 bytes',
  'C1 GET / browser gzip failed: decoded gzip body exceeded 79673 bytes',
  'C12 PUT /privacy/analytics-policy failed: request exceeded 30000 ms',
];

test('check-live\'s failure lines reach the job log, after which the run still writes the summary and exits 1', async t => {
  const failures = [
    'C1 GET / browser identity failed: body differs from the artifact\'s file',
    'C10 GET /intro-gate.js failed: Cache-Control must occur once with the contract value (observed 1 fields)',
    ...limitLines,
  ];
  const { run, checkedSha } = await fixture(t, { checkCode: 1, checkOutput: failures });
  const result = await run();
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout.trimEnd().split('\n'),
    [...failures, 'check-live: 0 lines withheld', 'check-live exited with code 1; its stderr is not shown']);
  assert.equal(result.summary, expectedSummary(checkedSha, 1, 'unavailable'));
  assert.match(result.stderr, /Staging hosting check failed/);
});

test('only check-live\'s own line forms are printed, within the length and line caps', async t => {
  const last = limitLines.at(-1);
  const valid = [
    'C5 GET /_astro/new.js failed: body differs from the artifact\'s file',
    'C8 GET /nested/b.png failed: Content-Encoding must be absent (observed 2 fields)',
    'C8 GET /nested/b.png failed: could not read the response',
    ...Array.from({ length: 1_193 }, (_, i) => 'readiness round ' + (i + 1) + ': 1 of 2 requests pass'),
    ...limitLines.slice(0, -1),
    last.replace('/privacy/analytics-policy', '/privacy/' + 'a'.repeat(300 - last.length) + 'analytics-policy'),
  ];
  const refused = [
    '::error::injected', 'C1 GET /\u001b[31m failed: body differs from the artifact\'s file',
    'C1 GET /' + 'a'.repeat(293), 'readiness: candidate served after x s (3 consecutive rounds)',
  ];
  assert.equal(refused[2].length, 301);
  assert.equal(valid.at(-1).length, 300);
  const { run, checkedSha } = await fixture(t, { checkOutput: [...refused, ...valid, limitLines[0], 'policy mode: opt-in'] });
  const result = await run();
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.trimEnd().split('\n');
  assert.deepEqual(lines, [...valid, 'check-live: 6 lines withheld']);
  assert.ok(!result.stdout.includes('\u001b') && !result.stdout.includes('::error::'));
  checkSummary(result.summary, checkedSha, 0, 'opt-in');
});

test('a readiness timeout writes the summary, names the limit and exits 1', async t => {
  const mismatch = 'C10 GET /intro-gate.js failed: body differs from the artifact\'s file';
  const checkOutput = [
    'readiness round 1: 1 of 2 requests pass', 'readiness: timed out after 300 s waiting for the candidate',
    'C1 GET / browser identity failed: body differs from the artifact\'s file',
    mismatch,
    limitLines[0],
  ];
  const { run, checkedSha } = await fixture(t, { checkCode: 4, checkOutput });
  const result = await run();
  assert.equal(result.code, 1);
  assert.equal(result.summary, expectedSummary(checkedSha, 4, 'unavailable', 'timed out after 300 s'));
  assert.match(result.stderr, /^Timed out after 300 s waiting for staging to pass the readiness checks; /);
  assert.deepEqual(result.stdout.trimEnd().split('\n'),
    [...checkOutput, 'check-live: 0 lines withheld', 'check-live exited with code 4; its stderr is not shown']);
});

test('a child past its wall-clock limit has no exit code', async t => {
  const result = await child(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], temp(t), {}, 100);
  assert.equal(typeof result.code === 'number', false);
});

test('a check-live that did not finish writes the summary and exits 1', async t => {
  const { run, checkedSha } = await fixture(t, { checkSignal: true });
  const result = await run();
  assert.equal(result.code, 1);
  assert.ok(result.summary.split('\n').includes('- check-live exit: none (did not finish)'), result.summary);
  assert.ok(result.summary.split('\n').includes('- SHA: ' + checkedSha));
  assert.match(result.stderr, /^check-live did not finish \(wall-clock limit 600 s\)$/m);
});

test('deploy rejects unknown or repeated targets and conflicting modes before candidate checks', async t => {
  const dir = temp(t);
  const identity = ['--sha', 'a'.repeat(40), '--run-id', '91', '--run-attempt', '2', '--assets-artifact-id', '101',
    '--inventory-artifact-id', '102'];
  for (const args of [
    ['--staging', ...identity], ['--target', 'production', ...identity], ['--production=true', ...identity],
    ['--production', '--production', ...identity], ['--dry-run', '--production', '--production'],
    ['--dry-run', '--dry-run'], ['--production', '--dry-run', ...identity],
    ['--sha', '--production', ...identity.slice(1)],
  ]) {
    const result = await node('tools/deploy/deploy.mjs', args, { cwd: dir, env: { PATH: process.env.PATH, RUNNER_TEMP: dir } });
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, /Invalid deployment argument/, args.join(' '));
    assert.deepEqual(readdirSync(dir), []);
  }
});

test('production selector still requires the full checked CI identity', async t => {
  const result = await node('tools/deploy/deploy.mjs', ['--production'], { cwd: temp(t), env: { PATH: process.env.PATH } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /identity|SHA/i);
});

test('production uses the independent golden config and exact public checker arguments', async t => {
  const { run, callArgs, candidate, checkedSha, trusted, source, state } = await fixture(t);
  const result = await run(['--production', ...callArgs]);
  const config = join(candidate, 'wrangler.json');
  assert.ok(existsSync(config), result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), productionGolden);
  assert.equal(result.code, 0, result.stderr);
  const check = result.calls.at(-1);
  assert.equal(check.entry, join(trusted, childPaths.check));
  assert.deepEqual(check.args, ['https://www.ironafs.org', '--candidate', join(candidate, 'assets'), '--wait', '300']);
  assert.deepEqual(check.names, ['PATH']);
  assert.deepEqual(result.gitCalls, Array(3).fill({ names: ['PATH'], args: ['-C', source, 'rev-parse', '--verify', 'HEAD^{commit}'] }));
  const lookup = ['/git/ref/heads/main', '/actions/workflows/ci.yml/runs', '/actions/runs/91/artifacts', '/git/ref/heads/main'];
  assert.deepEqual(state.calls.map(call => call.path), [
    ...lookup, '/actions/artifacts/101/zip', '/actions/artifacts/102/zip', ...lookup, ...lookup,
  ]);
  for (const line of expectedSummary(checkedSha, 0, 'opt-in', 'served after 12 s').replace('Staging deploy', 'Production deploy').trimEnd().split('\n')) {
    assert.ok(result.summary.split('\n').includes(line), line);
  }
});

test('production copies the checked compatibility date into its generated config', async t => {
  const date = '2026-02-01';
  const { run, callArgs, candidate } = await fixture(t, { config: config => { config.compatibility_date = date; } });
  const result = await run(['--production', ...callArgs]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(join(candidate, 'wrangler.json'), 'utf8')).compatibility_date, date);
});

test('production rejects cross-target config, changed CI identity and unsafe ZIPs before Wrangler', async t => {
  for (const [name, options, error] of [
    ['staging Worker name', { config: config => { config.name = 'ironafs-site-staging'; } }, /configuration is outside the allowlist/],
    ['production Worker name in source', { config: config => { config.name = 'ironafs-site-production'; } }, /configuration is outside the allowlist/],
    ['changed inventory ID', {
      duringLookup(state, { lookup }) { if (lookup === 2) state.artifacts[1].id++; },
    }, /Candidate CI identity changed/],
    ['ZIP traversal', { assets: { ...baseAssets, '../escape': 'unapproved bytes' } }, /ZIP could not be safely unpacked/],
  ]) {
    await t.test(name, async t => {
      const { run, callArgs, candidate } = await fixture(t, options);
      const result = await run(['--production', ...callArgs]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, error);
      assert.deepEqual(result.calls, []);
      assert.equal(result.summary, '');
      assert.equal(existsSync(join(candidate, 'escape')), false);
    });
  }
});

test('production records checker failures and filters diagnostics without turning exit 4 into success', async t => {
  const mismatch = "C1 GET /privacy/ browser identity failed: body differs from the artifact's file";
  const timeout = 'readiness: timed out after 300 s waiting for the candidate';
  for (const [name, checkCode, checkSignal, checkOutput, exit, status, readiness, diagnostic] of [
    ['readiness timeout', 4, false, [timeout, mismatch], 1, 4, 'timed out after 300 s', /waiting for production/],
    ['contract failure', 1, false, [served, mismatch], 1, 1, 'served after 12 s', /Production hosting check failed/],
    ['rate limit', 3, false, [served], 0, 3, 'served after 12 s', /::warning::Production policy requests were rate limited/],
    ['signal', 0, true, [], 1, 'none (did not finish)', 'unavailable', /wall-clock limit 600 s/],
  ]) {
    await t.test(name, async t => {
      const { run, callArgs, checkedSha } = await fixture(t, {
        checkCode, checkSignal, checkOutput: [...checkOutput, '::error::' + apiToken, account, token],
      });
      const result = await run(['--production', ...callArgs]);
      assert.match(result.stdout + result.stderr, diagnostic);
      assert.equal(result.code, exit, result.stderr);
      assert.match(result.stdout, /check-live: 3 lines withheld/);
      assert.doesNotMatch(result.stdout, /::error::/);
      for (const line of expectedSummary(checkedSha, status, 'unavailable', readiness)
        .replace('Staging deploy', 'Production deploy').trimEnd().split('\n')) assert.ok(result.summary.split('\n').includes(line), line);
    });
  }
});

// One-time production creation.
test('production creation calls top-level deploy once with the SHA message and never uploads a separate version', async t => {
  const { run, callArgs, checkedSha, candidate } = await fixture(t);
  const result = await run(['--production', ...callArgs]);
  assert.deepEqual(result.calls[0]?.args, ['deploy', '--config', join(candidate, 'wrangler.json'), '--message', checkedSha]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.calls.length, 2);
  assert.deepEqual(result.calls[0].names, ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'HOME', 'PATH', 'WRANGLER_SEND_METRICS']);
  assert.equal(result.calls[0].credentials, true);
  assert.equal(result.calls[0].metrics, 'false');
});

test('production creation rejects unsupported operation and Wrangler arguments before candidate checks', async t => {
  const { run, callArgs, state } = await fixture(t);
  for (const extra of [['--create'], ['--message', 'm'], ['--tag', 't'], ['--config', 'alternate.json']]) {
    const result = await run(['--production', ...callArgs, ...extra]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Invalid deployment argument/);
    assert.deepEqual(result.calls, []);
  }
  assert.deepEqual(state.calls, []);
});

test('production creation requires one valid UUID under the top-level deploy label', async t => {
  for (const [name, creationOutput] of [
    ['upload label only', 'Worker Version ID: ' + version],
    ['malformed', 'Current Version ID: ' + apiToken],
    ['ambiguous', creationVersionLine + '\n' + creationVersionLine],
    ['valid and malformed', creationVersionLine + '\nCurrent Version ID: malformed'],
  ]) {
    await t.test(name, async t => {
      const { run, callArgs } = await fixture(t, { creationOutput });
      const result = await run(['--production', ...callArgs]);
      assert.match(result.stderr, /creation.*uncertain.*dashboard/i);
      assert.equal(result.code, 1);
      assert.deepEqual(result.calls.map(call => call.args[0]), ['deploy']);
      assert.match(result.summary, /creation.*uncertain.*dashboard/i);
      assert.doesNotMatch(result.summary, /Worker version:/);
    });
  }
});

test('production creation records the version and CI identity before a failed post-creation recheck', async t => {
  let atRecheck;
  const { run, callArgs, checkedSha } = await fixture(t, {
    duringLookup(state, { lookup, runner }) {
      if (lookup !== 3) return;
      atRecheck = readFileSync(join(runner, 'summary'), 'utf8');
      state.artifacts[1].id++;
    },
  });
  const result = await run(['--production', ...callArgs]);
  assert.ok(atRecheck, 'creation summary must already exist at the third identity check');
  assert.equal(result.summary, atRecheck);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Candidate CI identity changed/);
  assert.deepEqual(result.calls.map(call => call.args[0]), ['deploy']);
  for (const line of ['SHA: ' + checkedSha, 'CI run: 91', 'CI attempt: 2', 'Assets artifact: 101',
    'Inventory artifact: 102', 'Wrangler: ' + pin, 'Worker version: ' + version]) assert.ok(atRecheck.split('\n').includes('- ' + line), line);
});

test('a failed production creation reports uncertainty even when Wrangler has printed a UUID', async t => {
  const { run, callArgs } = await fixture(t, { creationCode: 1 });
  const result = await run(['--production', ...callArgs]);
  assert.match(result.stderr, /creation.*uncertain.*dashboard/i);
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls.map(call => call.args[0]), ['deploy']);
  assert.match(result.summary, /creation.*uncertain.*dashboard/i);
  assert.ok(result.summary.split('\n').includes('- Worker version: ' + version));
  assert.doesNotMatch(result.summary, /check-live exit:/);
});

async function dryRunFixture(t, expected, args) {
  const dir = temp(t);
  const runner = join(dir, 'runner');
  mkdirSync(runner);
  for (const file of [...inputs, 'tools/deploy/deploy.mjs', 'tools/deploy/files.mjs', 'tools/deploy/resolve.mjs',
    'tests/fixtures/loopback-only.mjs']) write(join(dir, file), readFileSync(join(root, file)));
  for (const [file, data] of Object.entries(baseAssets)) write(join(dir, 'dist-cloudflare', file), data);
  write(join(dir, 'inventory.json'), inventory(baseAssets));
  write(join(dir, childPaths.wrangler), `
const assert = require('node:assert/strict');
const path = require('node:path');
const cwd = process.cwd();
assert.deepEqual(process.argv.slice(2), ['deploy', '--config', path.join(cwd, 'wrangler.json'), '--dry-run',
  '--outdir', path.join(path.dirname(cwd), 'out')]);
assert.deepEqual(require(path.join(cwd, 'wrangler.json')), ${JSON.stringify(expected)});
assert.equal(process.env.WRANGLER_SEND_METRICS, 'false');
console.log('bundled');
`);
  const result = await command(process.execPath, [join(dir, 'tools/deploy/deploy.mjs'), ...args], {
    env: { PATH: process.env.PATH, RUNNER_TEMP: runner },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'bundled');
}

test('dry run lays out and bundles the local build without credentials', async t => {
  await dryRunFixture(t, golden, ['--dry-run']);
});

test('production dry run bundles the production golden config without credentials', async t => {
  await dryRunFixture(t, productionGolden, ['--dry-run', '--production']);
});
