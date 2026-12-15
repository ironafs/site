import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readSession } from '../../tools/a3/read.mjs';
import { child, staging } from '../../tools/a3/private.mjs';
import { httpCommand } from '../../tools/a3/http.mjs';
import { checkedTree, digest, refused, terminal } from '../fixtures/a3.mjs';
import { server, sha, temp } from '../fixtures/deploy.mjs';
import { isSpoofed, replyFor, scriptedRoutes, spoofed } from '../fixtures/scripted-server.mjs';
import contract from '../fixtures/hosting-contract.json' with { type: 'json' };

const key = randomBytes(32).toString('hex');
const old = randomBytes(32).toString('hex');
const policy = contract.policy.path;
const gate = 'x-ironafs-staging';
const rate = 'X-IronAFS-A3-Rate';
const marker = 'X-IronAFS-A3-Marker';
const x = 'a3-' + sha + '.txt';
const xPaths = ['/' + x, '/_astro/' + x];

async function site(t) {
  const { repo, assets, cwd } = await checkedTree(t);
  const base = temp(t);
  const session = await readSession({ base });
  t.after(() => session.close());
  const read = file => readFileSync(join(assets, file));
  const routes = scriptedRoutes(assets);
  const requests = [];
  const launches = [];
  const state = { country: 'non-US', change() {}, edge: 'SFO' };
  const origin = await server(t, (request, response) => {
    const { method, headers, url: path, socket } = request;
    const marked = headers['x-ironafs-a3-probe'] === 'rate';
    const control = ['OPTIONS', 'PUT', 'POST'].includes(method);
    const hashed = path.startsWith('/_astro/');
    const probe = routes.find(p => p.path === path && (p.id === 'C12') === control) ??
      { id: path === policy ? 'C12' : path === '/extra.css' ? 'C10' :
        xPaths.includes(path) && state.present ? (hashed ? 'C5' : 'C8') : hashed ? 'C6' : 'C7', path };
    const row = { method, path, marked, id: probe.id, socket: socket.remotePort,
      keyed: headers[gate] === key, keyless: !(gate in headers), mode: headers['sec-fetch-mode'],
      dest: headers['sec-fetch-dest'], accept: headers.accept,
      spoof: spoofed.findIndex(s => isSpoofed(request, s)),
      clean: ['cookie', 'cache-control', 'pragma', 'if-none-match', 'if-modified-since'].every(k => !(k in headers)) };
    requests.push(row);
    const reply = replyFor(probe, method, 'staging.ironafs.org', state.country, read);
    if (method === 'GET' && ['C5', 'C8', 'C9', 'C10'].includes(probe.id)) {
      reply.body = xPaths.includes(path) ? 'IronAFS ' + sha + '\n' : read(path.slice(1));
    }
    if (marked && state.rate) Object.assign(reply, { status: 429, headers: { [rate]: '1' }, body: '' });
    if (state.marker && probe.id === 'C11') reply.headers[marker] = randomUUID();
    reply.headers['CF-Ray'] = '0123456789abcdef-' + state.edge;
    state.change(row, reply, requests.length);
    if (reply.drop) return socket.destroy();
    const fields = Object.entries(reply.headers).flatMap(([k, v]) => [v].flat().flatMap(value => [k, value]));
    if (method === 'HEAD' && reply.body) {
      socket.write('HTTP/1.1 ' + reply.status + ' Fixture\r\n' +
        Object.entries(reply.headers).map(([k, v]) => k + ': ' + v + '\r\n').join('') + 'Connection: close\r\n\r\n');
      setTimeout(() => socket.end(reply.body), 5);
      return;
    }
    response.writeHead(reply.status, fields);
    response.end(reply.body);
  });
  const execute = (options, parse) => {
    launches.push({ args: options.args, cwd: options.cwd, role: options.role,
      key: options.inputs.gate === key, inputs: Object.keys(options.inputs), keyless: options.keyless });
    return child(options, result => {
      if (!state.reflect) return parse(result);
      const stdout = Buffer.from('policy mode: ' + old + '\n');
      try { return parse({ code: result.code, stdout }); }
      finally { stdout.fill(0); }
    });
  };
  function checker(code = 0, mode = 'opt-in') {
    state.reflect = mode === old;
    const text = state.reflect ? '' : 'policy mode: ' + mode;
    writeFileSync(join(repo, 'tools/check-live.mjs'), 'console.log(' + JSON.stringify(text) + '); process.exitCode=' + code);
  }
  checker();
  const run = (args, input = [key]) => httpCommand(args.split(' '), { repo, base, execute, fixture: origin, ...terminal(...input) });
  return { run, state, requests, launches, checker, cwd, assets, repo, routes };
}

test('checker uses URL first, checked assets and only the named gate, keyless is explicit', async t => {
  const { run, launches, repo, cwd, assets, requests } = await site(t);
  const args = [join(repo, 'tools/check-live.mjs'), staging, '--staging', '--candidate', assets];
  const checked = await run('contract');
  assert.equal(checked.exit, 0);
  assert.equal(checked.mode, 'opt-in');
  assert.deepEqual(launches[0], { role: 'checker', args: [...args, '--header-env', 'STAGING_GATE_KEY'],
    cwd, key: true, inputs: ['gate'], keyless: false });
  assert.equal((await run('contract --keyless', [])).exit, 0);
  assert.deepEqual(launches[1], { role: 'checker', args, cwd, key: false, inputs: [], keyless: true });
  for (const bad of ['m4 --keyless', 'country --keyless', 'country us', 'country', 'marker', 'contract --local',
    'fresh-pair --keyless extra', 'contract --connect', 'm1 extra', 'other']) await assert.rejects(run(bad), refused);
  await assert.rejects(run('contract', ['invalid']), refused);
  writeFileSync(join(assets, 'index.html'), 'changed');
  await assert.rejects(run('contract'), refused);
  assert.equal(launches.length, 2);
  assert.deepEqual(requests.map(r => [r.id, r.keyed]), [['C5', true], ['C5', false]]);
});

test('checker preserves failure over limits and refuses success without one public policy mode', async t => {
  const { run, checker } = await site(t);
  for (const [code, mode, exit] of [[3, 'none succeeded', 3], [3, 'opt-out', 3], [1, 'opt-in', 1],
    [0, 'none succeeded', 3], [0, old, 3], [0, 'opt-in wrong', 3]]) {
    checker(code, mode);
    const result = await run('contract');
    assert.equal(result.exit, exit);
    assert.ok(!JSON.stringify(result).includes(old));
  }
});

for (const country of ['US', 'non-US']) test('country ' + country + ' binds checker and all raw spoofs', async t => {
  const { run, state, launches, requests, checker } = await site(t);
  state.country = country;
  checker(0, country === 'US' ? 'opt-out' : 'opt-in');
  assert.equal((await run('country ' + country)).exit, 0);
  assert.deepEqual(launches[0].args.slice(-2), ['--expect-country', country]);
  assert.deepEqual(requests.map(r => [r.method, r.spoof]), [['GET', -1], ['HEAD', -1], ['GET', 0], ['GET', 1], ['GET', 2]]);
  assert.ok(requests.every(r => r.keyed && r.path === policy));
  state.change = (r, a) => { if (r.spoof === 2) a.headers.Age = '0'; };
  assert.equal((await run('country ' + country)).exit, 1);
  state.change = () => {};
  state.country = country === 'US' ? 'non-US' : 'US';
  assert.equal((await run('country ' + country)).exit, 1);
  assert.equal((await run('country ' + state.country)).exit, 1);
});

test('M4 covers every candidate page, extension, unhashed script and style, C1–C12 and C14', async t => {
  const { run, requests, routes } = await site(t);
  const result = await run('m4');
  assert.equal(result.exit, 0);
  assert.equal(result.mode, 'opt-in');
  const expected = [...routes, { id: 'C10', path: '/extra.css' }].flatMap(({ id, path }) =>
    (id === 'C12' ? ['POST', 'PUT'] : ['GET', 'HEAD']).map(method => [id, path, method]));
  assert.deepEqual(requests.filter(r => r.spoof < 0).map(r => [r.id, r.path, r.method]).sort(), expected.sort());
  assert.deepEqual(requests.filter(r => r.spoof >= 0).map(r => r.spoof), [0, 1, 2]);
  assert.equal(result.rows.length, expected.length + 3);
  assert.ok(result.rows.every(r => r.ok && r.body && result.shapes[r.shape].counts['X-Robots-Tag'] === 1));
  assert.ok(result.shapes.length < result.rows.length && result.shapes.reduce((n, s) => n + s.count, 0) === result.rows.length);
});

for (const [id, field, value] of [
  ['C1', 'body', '<title>Home</title>'], ['C2', 'Location', '/'], ['C3', 'status', 308], ['C4', 'body', 'home'],
  ['C5', 'body', 'wrong asset'], ['C6', 'Cache-Control', ['no-store', contract.cache.immutable]],
  ['C7', 'body', '<title>Missing</title>wrong'], ['C8', 'Cache-Control', 'no-cache'],
  ['C9', 'Content-Type', [contract.manifestType, contract.manifestType]], ['C10', 'Cache-Control', 'no-store'],
  ['C11', 'body', '{"mode":"opt-in"}\n'], ['C11', 'Content-Type', 'application/json; charset=utf-8'],
  ['C12', 'Allow', 'GET'], ['C12', 'body', 'error'], ['C14', 'X-Robots-Tag', ['noindex', 'noindex']],
  ...Object.entries(contract.security).map(([k, v]) => ['C1', k, [v, v]]),
]) test('M4 refuses ' + id + ' wrong or duplicate ' + field, async t => {
  const { state, run } = await site(t);
  state.change = (r, a) => {
    if (r.id === id || id === 'C14') (field in a ? a : a.headers)[field] = value;
  };
  assert.equal((await run('m4')).exit, 1);
});

for (const [command, path] of [['m1', '/hosting-probe-missing/'], ['m2', '/_astro/hosting-probe-missing.js'], ['m3', '/privacy']]) {
  test(command + ' stops at first hop and sees illegal HEAD bytes arriving after headers', async t => {
    const { run, requests, state } = await site(t);
    assert.equal((await run(command)).exit, 0);
    assert.deepEqual(requests.map(r => [r.method, r.path]), [['GET', path], ['HEAD', path]]);
    state.change = (r, a) => { if (r.method === 'HEAD') a.body = 'late'; };
    assert.equal((await run(command)).exit, 1);
    state.change = (r, a) => {
      a.headers.Location = 'https://example.invalid/?' + key;
      a.headers['Set-Cookie'] = old;
      a.headers['X-' + old] = key;
      a.headers['Cache-Control'] = ['no-store', 'no-cache'];
    };
    const result = await run(command);
    assert.equal(result.exit, 1);
    const shape = result.shapes[0];
    assert.equal(shape.counts['Cache-Control'], 2);
    assert.deepEqual(shape.fields.filter(([name]) => name === 'Cache-Control').map(([, v]) => v), ['no-store', 'no-cache']);
    assert.ok(![key, old, 'example.invalid'].some(s => JSON.stringify(result).includes(s)));
    assert.ok(requests.every(r => r.path === path && r.keyed));
  });
}

test('M8 checks both private paths against the exact candidate 404 bytes', async t => {
  const { run, requests, state } = await site(t);
  const paths = ['/_headers', '/wrangler.jsonc'];
  assert.equal((await run('m8')).exit, 0);
  assert.deepEqual(requests.map(r => [r.method, r.path]), paths.map(path => ['GET', path]));
  for (const path of paths) {
    state.change = (r, a) => { if (r.path === path) a.body = 'exposed'; };
    assert.equal((await run('m8')).exit, 1);
  }
});

for (const problem of ['alone', 'Location', 'Set-Cookie', 'X-Robots-Tag', 'HEAD', 'disagreement', 'other failure']) {
  test('C13 rate limit ' + problem + ' preserves error precedence even if baseline limited', async t => {
    const { run, state } = await site(t);
    state.change = (r, a) => {
      if (r.id === 'C11' && r.spoof < 0) {
        a.status = 429;
        a.headers = { 'Cache-Control': ['one', 'two'] };
        if (['Location', 'Set-Cookie', 'X-Robots-Tag'].includes(problem)) a.headers[problem] = old;
        if (problem === 'HEAD' && r.method === 'HEAD') a.body = 'wrong';
      }
      if (problem === 'disagreement' && r.spoof === 2) a.body = contract.policy.bodies.US;
      if (problem === 'other failure' && r.id === 'C12') a.status = 200;
    };
    const result = await run('m4');
    assert.equal(result.exit, problem === 'alone' ? 3 : 1);
    assert.ok(result.rows.some(r => r.id === 'C13' && result.shapes[r.shape].counts['Cache-Control'] === 2));
  });
}

test('rate alternates controls twice, distinguishes an unmarked 429 and rejects a broken control', async t => {
  const { run, state, requests } = await site(t);
  state.rate = true;
  assert.equal((await run('rate')).exit, 0);
  assert.deepEqual(requests.map(r => [r.method, r.marked]), Array(2).fill([['OPTIONS', false], ['OPTIONS', true], ['GET', false]]).flat());
  assert.ok(requests.every(r => r.path === policy));
  for (const [field, value, exit] of [[rate, undefined, 3], ['X-Robots-Tag', 'noindex', 1], ['Location', '/', 1]]) {
    state.change = (r, a) => { if (r.marked) value ? a.headers[field] = value : delete a.headers[field]; };
    assert.equal((await run('rate')).exit, exit);
  }
  state.change = (r, a) => { if (!r.marked) delete a.headers['X-Robots-Tag']; };
  assert.equal((await run('rate')).exit, 1);
  state.change = (r, a) => { if (r.marked) a.body = 'unexpected'; };
  assert.equal((await run('rate')).exit, 1);
});

test('Z4 controls and twelve distinct markers across four fresh same-URL calls, UUIDs stay private', async t => {
  const { run, state, requests } = await site(t);
  state.marker = true;
  const ids = [];
  state.change = (r, a) => { if (r.path === policy) ids.push(a.headers[marker]); };
  assert.equal((await run('z4-control')).exit, 0);
  assert.deepEqual(requests.map(r => r.path), Array(4).fill('/privacy/'));
  for (const [i, country] of ['US', 'non-US', 'US', 'non-US'].entries()) {
    state.country = country;
    const result = await run('marker ' + country);
    assert.equal(result.exit, 0);
    assert.equal(result.distinct, (i + 1) * 3);
    assert.ok(ids.every(id => !JSON.stringify(result).includes(id)));
  }
  const probes = requests.slice(4);
  assert.ok(probes.every(r => r.clean && r.keyed && r.path === policy && r.spoof === -1));
  assert.deepEqual(probes.map(r => r.method), Array(4).fill(['GET', 'GET', 'HEAD']).flat());
  assert.equal(new Set(probes.map(r => r.socket)).size, 12);
});

for (const [problem, exit] of [['same', 1], ['previous exit', 1], ['missing', 3], ['malformed', 3], ['wrong mode', 1]]) {
  test('marker rejects ' + problem, async t => {
    const { run, state } = await site(t);
    state.marker = true;
    const id = randomUUID();
    await run('z4-control');
    state.country = 'US';
    state.change = (r, a) => { a.headers[marker] = id; };
    if (problem === 'previous exit') {
      state.change = (r, a) => { if (r.method === 'HEAD') a.headers[marker] = id; };
      assert.equal((await run('marker US')).exit, 0);
      state.country = 'non-US';
    } else if (problem === 'missing') state.change = (r, a) => { delete a.headers[marker]; };
    else if (problem === 'malformed') state.change = (r, a) => { a.headers[marker] = old; };
    else if (problem === 'wrong mode') state.change = (r, a) => { a.body = contract.policy.bodies['non-US']; };
    assert.equal((await run('marker ' + state.country)).exit, exit);
  });
}

for (const [field, value] of [['Age', '0'], ['CF-Cache-Status', 'HIT'], ['CF-Cache-Status', 'HiT'],
  ['CF-Cache-Status', 'REVALIDATED'], ['CF-Cache-Status', ['MISS', 'HIT']]]) {
  test('policy rejects reuse ' + field + ' ' + value, async t => {
    const { run, state } = await site(t);
    state.change = (r, a) => { a.headers[field] = value; };
    assert.equal((await run('fresh-pair')).exit, 1);
  });
}

test('M6 expands identical X URLs and compares the first present reads and edge in memory', async t => {
  const { run, state, requests } = await site(t);
  assert.equal((await run('absent')).exit, 0);
  state.present = true;
  const result = await run('present');
  assert.equal(result.exit, 0);
  assert.equal(result.edgeEqual, true);
  assert.ok(!JSON.stringify(result).includes('SFO'));
  assert.deepEqual(requests.map(r => r.path), [...xPaths, ...xPaths]);
  assert.ok(requests.every(r => r.clean && r.keyed && r.method === 'GET'));
  for (const row of result.rows) assert.deepEqual([row.expected, row.observed], Array(2).fill(digest('IronAFS ' + sha + '\n')));
  await assert.rejects(run('present'), refused);
  assert.equal(requests.length, 4);
});

for (const [problem, exit] of [['changed edge', 3], ['missing edge', 3], ['bytes', 1], ['stale miss', 1],
  ['root cache', 1], ['hashed cache', 1]]) test('M6 refuses ' + problem, async t => {
  const { run, state } = await site(t);
  assert.equal((await run('absent')).exit, 0);
  state.present = problem !== 'stale miss';
  if (problem === 'changed edge') state.edge = 'LHR';
  state.change = (r, a) => {
    if (problem === 'missing edge') delete a.headers['CF-Ray'];
    if (problem === 'bytes') a.body = 'IronAFS ' + sha;
    if (problem === (r.path.startsWith('/_astro/') ? 'hashed cache' : 'root cache')) a.headers['Cache-Control'] = 'no-cache';
  };
  assert.equal((await run('present')).exit, exit);
});

test('restored proves normal GET, HEAD and both OPTIONS plus two X absences, rejects each remnant', async t => {
  const { run, state, requests } = await site(t);
  assert.equal((await run('restored')).exit, 0);
  assert.deepEqual(requests.map(r => r.method + ' ' + r.path), ['GET', 'HEAD', 'OPTIONS', 'OPTIONS']
    .map(m => m + ' ' + policy).concat(xPaths.map(p => 'GET ' + p)));
  assert.deepEqual(requests.slice(2, 4).map(r => r.marked), [false, true]);
  for (const prop of ['present', 'marker', 'rate']) {
    state[prop] = true;
    assert.notEqual((await run('restored')).exit, 0);
    state[prop] = false;
  }
});

test('M7 miss matrix is ten unique requests per cell without a policy attempt', async t => {
  const { run, requests, launches } = await site(t);
  const result = await run('misses');
  assert.equal(result.exit, 0);
  assert.equal(requests.length, 80);
  assert.equal(new Set(requests.map(r => r.path)).size, 80);
  assert.equal(launches.length, 0);
  for (const method of ['GET', 'HEAD']) for (const hashed of [false, true]) for (const nav of [false, true]) {
    const group = requests.filter(r => r.method === method && r.path.startsWith('/_astro/') === hashed &&
      r.mode === (nav ? 'navigate' : 'no-cors'));
    assert.equal(group.length, 10);
    assert.ok(group.every(r => r.accept === (nav ? 'text/html' : '*/*') && r.dest === (nav ? 'document' : 'script') &&
      r.keyed && r.clean && r.path !== policy && !r.path.includes('?')));
  }
});

test('ten sends exactly ten explicit GETs, no retry on a dropped connection', async t => {
  const { run, state, requests, launches } = await site(t);
  assert.equal((await run('ten')).exit, 0);
  assert.equal(requests.length, 10);
  assert.ok(requests.every(r => r.method === 'GET' && r.keyed && r.path === policy));
  state.change = (r, a) => { a.drop = true; };
  assert.equal((await run('ten')).exit, 3);
  assert.equal(requests.length, 11);
  assert.equal(launches.length, 0);
});

for (const keyless of [true, false]) test('fresh non-US pair uses separate clients, US spoof only second, keyless ' + keyless, async t => {
  const { run, state, requests } = await site(t);
  const command = keyless ? 'fresh-pair --keyless' : 'fresh-pair';
  assert.equal((await run(command, keyless ? [] : [key])).exit, 0);
  assert.deepEqual(requests.map(r => r.spoof), [-1, 0]);
  assert.notEqual(requests[0].socket, requests[1].socket);
  assert.ok(requests.every(r => r.clean && r.path === policy && r[keyless ? 'keyless' : 'keyed']));
  state.country = 'US';
  assert.equal((await run(command)).exit, 1);
});

test('repeating a whole marker batch on the other exit cannot pass at the previous distinct count', async t => {
  const { run, state } = await site(t);
  await run('z4-control');
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  let n = 0;
  state.change = (r, a) => { a.headers[marker] = ids[n++ % 3]; };
  state.country = 'US';
  assert.equal((await run('marker US')).exit, 0);
  state.country = 'non-US';
  assert.equal((await run('marker non-US')).exit, 1);
});

test('M7 records attempted and completed counts separately when a batch is cut short', async t => {
  const { run, state } = await site(t);
  assert.deepEqual((await run('misses')).totals, { attempted: 80, completed: 80, policy: 0, GET: 40, HEAD: 40 });
  state.change = (r, a, n) => { if (n === 83) a.drop = true; };
  assert.deepEqual((await run('ten')).totals, { attempted: 3, completed: 2, policy: 3, GET: 3 });
});

test('a failed second absence observation cannot leave a stale edge comparison available', async t => {
  const { run, state } = await site(t);
  assert.equal((await run('absent')).exit, 0);
  state.present = true;
  assert.equal((await run('absent')).exit, 1);
  await assert.rejects(run('present'), refused);
});

test('a checker mode preceding unrelated trailing output is incomplete', async t => {
  const { run, repo } = await site(t);
  writeFileSync(join(repo, 'tools/check-live.mjs'), 'console.log("policy mode: opt-in"); console.log("incomplete");');
  assert.equal((await run('contract')).exit, 3);
});

for (const exit of [1, 3]) test('marker exit ' + exit + ' invalidates the control before a retry', async t => {
  const { run, state } = await site(t);
  state.marker = true;
  state.country = 'US';
  assert.equal((await run('z4-control')).exit, 0);
  assert.equal((await run('marker US')).distinct, 3);
  state.country = 'non-US';
  state.change = (r, a) => {
    if (r.method !== 'HEAD') return;
    if (exit === 1) a.headers.Age = '0';
    else delete a.headers[marker];
  };
  assert.equal((await run('marker non-US')).exit, exit);
  state.change = () => {};
  await assert.rejects(run('marker non-US'), refused);
  state.country = 'US';
  assert.equal((await run('z4-control')).exit, 0);
  assert.equal((await run('marker US')).distinct, 3);
});
