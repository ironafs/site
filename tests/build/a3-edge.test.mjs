import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:https';
import test from 'node:test';
import { edgeSession } from '../../tools/a3/edge.mjs';
import { stagingGateHeader } from '../../src/hosting/headers.mjs';
import { identity } from '../fixtures/a3-redirect.mjs';
import { refused, terminal } from '../fixtures/a3.mjs';
import { gate } from '../fixtures/rulesets-api.mjs';
import contract from '../fixtures/hosting-contract.json' with { type: 'json' };

const host = 'staging.ironafs.org';
const paths = [contract.policy.path, '/'];
const addresses = ['127.0.0.1', '::1'];
const home = Buffer.from('<title>Candidate</title><link rel="canonical" href="https://www.ironafs.org/">');
const confirm = count => Array(count).fill('continue');

async function setup(t, options = {}) {
  const state = { answers: [addresses[0]], calls: [], reads: 0, live: false, fail: () => false };
  const fixture = {};
  for (const [index, address] of addresses.entries()) {
    const { cert, key } = identity(options.badName ? 'other.invalid' : host);
    const server = createServer({ cert, key: key.export({ type: 'pkcs8', format: 'pem' }) }, (req, res) => {
      const fields = req.headersDistinct[stagingGateHeader.toLowerCase()] ?? [];
      const kind = !fields.length ? 'none' : fields.length !== 1 || !/^[a-f0-9]{64}$/.test(fields[0]) ?
        'bad' : fields[0] === gate ? 'right' : 'wrong';
      const call = { index, path: req.url, kind, host: req.headers.host, sni: req.socket.servername, method: req.method };
      state.calls.push(call);
      const fault = state.fail(call);
      const policy = call.path === paths[0];
      const headers = { Server: 'cloudflare', 'CF-Ray': '1234567890123456-SJC' };
      if (fault === 'redirect') return res.writeHead(302, { Location: 'https://other.invalid/' }).end(gate);
      if (fault === 'generic') return res.writeHead(403, headers).end('denied');
      if (fault === 'ambiguous') return res.writeHead(522, headers).end('failure');
      if (fault === 'site denial') return res.writeHead(403, headers).end('error code: 1020\n' + home);
      if (fault === 'rate') return res.writeHead(429).end();
      if (!fault && kind !== 'right') return res.writeHead(403, headers).end('error code: 1020');
      if (fault === 'fallback' || (!state.live && fault !== 'site')) {
        return res.writeHead(522, headers).end('error code: 522\n');
      }
      const values = { ...contract.security, 'X-Robots-Tag': 'noindex',
        'Cache-Control': contract.cache[policy ? 'policy' : 'revalidate'] };
      if (policy) values['Content-Type'] = 'application/json';
      if (fault === 'age') values.Age = '0';
      if (fault === 'hit') values['CF-Cache-Status'] = 'HIT';
      if (fault === 'robots') delete values['X-Robots-Tag'];
      res.writeHead(200, values).end(fault === 'body' ? 'wrong' : policy ? contract.policy.bodies.US : home);
    });
    server.listen(0, address);
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    fixture[address] = { port: server.address().port, ca: cert };
  }
  const session = edgeSession({
    fixture, home: () => home, wrong: options.wrong,
    lookup: async name => { assert.equal(name, host); state.reads++; return state.answers; },
  });
  const run = async (verb, ...answers) => {
    const tty = terminal(...answers);
    const result = await session.run(verb, tty);
    assert.ok(![...addresses, gate, 'CF-Ray'].some(item => JSON.stringify(result).includes(item)));
    return result;
  };
  const rearm = () => run('rearm', '522 522', '522 522');
  const pin = () => run('pin', gate, ...confirm(state.answers.length * 4));
  const check = () => run('gate', gate, ...confirm(12));
  return { state, fixture, run, rearm, pin, check };
}

test('pin proves keyed fallback then both negatives on both paths through every address with staging SNI and Host', async t => {
  const { state, pin } = await setup(t);
  state.answers = addresses;
  const evidence = await pin();
  assert.equal(evidence.pins, 2);
  assert.ok(state.calls.every(c => c.host === host && c.sni === host && c.method === 'GET'));
  for (const index of [0, 1]) {
    const list = state.calls.filter(c => c.index === index);
    assert.deepEqual(list.map(c => [c.kind, c.path]), ['right', 'none', 'wrong'].flatMap(k => paths.map(p => [k, p])));
  }
});

for (const kind of ['none', 'wrong']) for (const path of paths) {
  test('pin refuses fallback at second address for ' + kind + ' on ' + path, async t => {
    const { state, pin } = await setup(t);
    state.answers = addresses;
    state.fail = c => c.index === 1 && c.kind === kind && c.path === path && 'fallback';
    await assert.rejects(pin(), refused);
    assert.equal(state.calls.at(-1).index, 1);
  });
}

test('gate checks hostname and retained pins, refresh adds addresses, closed does no DNS even after repeated removal', async t => {
  const { state, pin, check, run } = await setup(t);
  await pin();
  state.answers = [addresses[1]];
  state.live = true;
  await run('refresh');
  state.calls.length = 0;
  await check();
  assert.deepEqual(state.calls.map(c => c.index), [1, 0, 1].flatMap(i => Array(6).fill(i)));
  assert.deepEqual(state.calls.slice(0, 6).map(c => c.kind), ['none', 'wrong', 'right', 'none', 'wrong', 'right']);
  const reads = state.reads;
  state.answers = [];
  state.live = false;
  state.calls.length = 0;
  await run('closed', 'keyed', gate);
  state.fail = () => 'fallback';
  await run('closed', 'absent');
  assert.equal(state.reads, reads);
  assert.deepEqual(state.calls.map(c => c.index), [0, 0, 1, 1, 0, 0, 1, 1]);
  assert.deepEqual(state.calls.map(c => c.kind), [...Array(4).fill('right'), ...Array(4).fill('none')]);
  await run('finish');
  await assert.rejects(run('closed', 'keyed', gate), refused);
});

test('rearm requires a prior validated signature for both paths and refuses a remaining Worker on just one pin', async t => {
  const { state, run, rearm, check } = await setup(t);
  await assert.rejects(run('closed', 'keyed', gate), refused);
  await assert.rejects(run('rearm', '403 1020', '522 522'), refused);
  state.answers = addresses;
  await rearm();
  state.live = true;
  await check();
  state.live = false;
  state.fail = c => c.index === 1 && c.path === '/' && 'site';
  await assert.rejects(run('closed', 'keyed', gate), refused);
  state.fail = () => false;
  await run('closed', 'keyed', gate);
});

for (const fault of ['redirect', 'ambiguous', 'site', 'generic', 'site denial', 'no answers', 'bad certificate',
  'connection', 'equivalent key', 'malformed key', 'unattributed']) {
  test('pin rejects ' + fault, async t => {
    const { state, fixture, run, pin } = await setup(t, {
      badName: fault === 'bad certificate', wrong: fault === 'equivalent key' ? () => gate : undefined,
    });
    if (fault === 'connection') fixture[addresses[0]].port = 1;
    if (fault === 'no answers') state.answers = [];
    state.fail = c => ['redirect', 'ambiguous', 'site'].includes(fault) ? fault :
      ['generic', 'site denial'].includes(fault) && c.kind === 'none' && fault;
    await assert.rejects(fault === 'unattributed' ? run('pin', gate) :
      fault === 'malformed key' ? run('pin', 'bad') : pin(), refused);
    assert.ok(!state.calls.some(c => c.kind === 'bad'));
    if (fault === 'redirect') assert.equal(state.calls.length, 1);
  });
}

test('a rejected gate prompt leaves refresh and gate available without sending a request', async t => {
  const { state, run, rearm, check } = await setup(t);
  await rearm();
  state.live = true;
  await assert.rejects(run('gate', 'mistyped'), refused);
  await run('refresh');
  await assert.rejects(run('gate'), refused);
  assert.equal(state.calls.length, 0);
  await check();
});

for (const fault of ['age', 'hit', 'robots', 'rate', 'body', 'home', 'wrong', 'none']) {
  test('gate stops on ' + fault + ' and preserves pins for immediate closure', async t => {
    const { state, check, rearm, run } = await setup(t);
    await rearm();
    state.live = true;
    state.fail = c => ['wrong', 'none'].includes(fault) ? c.kind === fault && 'fallback' :
      c.kind === 'right' && (fault === 'home' ? c.path === '/' && 'body' : fault);
    await assert.rejects(check(), refused);
    assert.ok(state.calls.length <= 6);
    state.fail = () => false;
    const count = state.calls.length;
    await assert.rejects(run('refresh'), refused);
    await assert.rejects(check(), refused);
    assert.equal(state.calls.length, count);
    state.live = false;
    await run('closed', 'keyed', gate);
  });
}

test('a failed pre-route negative cannot establish a gate baseline', async t => {
  const { state, pin, check, run } = await setup(t);
  state.fail = c => c.kind === 'none' && 'fallback';
  await assert.rejects(pin(), refused);
  state.fail = () => false;
  state.live = true;
  await assert.rejects(check(), refused);
  state.live = false;
  await run('closed', 'keyed', gate);
});

test('a retired session will not send a gate field again', async t => {
  const { state, rearm, run } = await setup(t);
  await rearm();
  state.fail = () => 'fallback';
  await run('closed', 'absent');
  await assert.rejects(run('closed', 'keyed', gate), refused);
  assert.equal(state.calls.length, 2);
});
