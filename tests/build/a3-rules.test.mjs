import assert from 'node:assert/strict';
import test from 'node:test';
import { zoneRulesCommand } from '../../tools/zone-rules.mjs';
import { rulesCommand, rulesMain, rulesSession, submitRules } from '../../tools/a3/rules.mjs';
import { refused, sessionTests, terminal } from '../fixtures/a3.mjs';
import { temp } from '../fixtures/deploy.mjs';
import { cache, firewall, gate, phases, response, rotated, rulesetsFixture, zone } from '../fixtures/rulesets-api.mjs';
import golden from '../fixtures/staging-zone-rules.json' with { type: 'json' };

const credential = 'synthetic-rules-access';
const foreign = { action: 'block', expression: rotated, description: gate };
sessionTests('rules', rulesSession, submitRules);

async function setup(t, initial = {}, retired = false) {
  const api = await rulesetsFixture(t, initial);
  const base = temp(t);
  const session = await rulesSession({ base });
  t.after(() => session.close());
  const children = [];
  const messages = [];
  const options = {
    base, origin: api.base, retired, render: retired ? () => ({ ...golden, [firewall]: [] }) : undefined,
    observe(message) { messages.push(JSON.stringify(message)); },
    async execute(child, parse) {
      const { role, args, inputs } = child;
      children.push(args[1]);
      assert.equal(role, 'rules');
      assert.match(args[0], /\/tools\/zone-rules\.mjs$/);
      assert.deepEqual(args.slice(2), ['--zone', zone]);
      assert.ok(!args.join(' ').includes(credential) && !args.join(' ').includes(gate));
      assert.ok(inputs.rules === credential && (retired ? !('gate' in inputs) : inputs.gate === gate));
      const log = [];
      let code;
      if (!retired) {
        code = await zoneRulesCommand(args.slice(1), {
          env: { ZONE_RULES_API_URL: api.base, CLOUDFLARE_ZONE_RULES_TOKEN: inputs.rules, STAGING_GATE_KEY: inputs.gate },
          log: line => log.push(line),
        });
      } else {
        const rules = api.rulesets.get(firewall).rules;
        const line = firewall + ' ironafs-staging-z5 retire';
        if (rules.length) log.push(line);
        if (args[1] === 'apply') { rules.pop(); log.push(line); }
        code = rules.length ? 1 : 0;
      }
      return parse({ code, stdout: Buffer.from(log.map(line => line + '\n').join('')) });
    },
  };
  const run = async (verb, key = gate) => {
    const tty = terminal(zone, credential, ...(retired ? [] : [key]));
    const result = await rulesCommand([verb], { ...options, ...tty });
    assert.equal(tty.output.text.includes('Staging key'), !retired);
    for (const value of [gate, rotated, credential, zone, 'expression']) {
      assert.ok(![JSON.stringify(result), ...messages].some(text => text.includes(value)));
    }
    return result;
  };
  return { ...api, children, run, options, stop: session.close };
}

const privateBody = `fixture body ${zone} ${credential} ${gate}`;
const privateRule = { ...foreign, description: privateBody, expression: privateBody };
const privateError = code => ({ success: false, errors: [{ code, message: privateBody }, { code: 12345 }] });
const listOf = result => ({ success: true, errors: [], result });
const reply = (status, body, headers) => res => res.writeHead(status, { 'X-Fixture': privateBody, ...headers })
  .end(typeof body === 'string' ? body : JSON.stringify({ detail: privateBody, ...body }));
const listReply = (...args) => call => !call.path.includes('/phases/') && reply(...args);
const phaseReply = (...args) => call => call.path.includes(firewall) && reply(...args);

for (const [name, reason, fixture] of [
  ['list HTTP error', 'list: status 403 code 10000', { beforeCall: listReply(403, privateError(10000)) }],
  ['list invalid error code', 'list: status 403 code <unprintable>', { beforeCall: listReply(403, privateError(100000000)) }],
  ['list invalid JSON', 'list: malformed body', { beforeCall: listReply(200, privateBody) }],
  ['list malformed result', 'list: malformed body', { beforeCall: listReply(200, listOf([{ id: privateBody }])) }],
  ['list Link header', 'list: Link header', { beforeCall: listReply(200, listOf([]), { Link: privateBody }) }],
  ['list pagination', 'list: pagination present', {
    beforeCall: listReply(200, { ...listOf([]), result_info: { cursors: { after: privateBody }, total_count: 0 } }),
  }],
  ['phase HTTP error', `phase ${firewall}: status 404 code 10004`, { beforeCall: phaseReply(404, privateError(10004)) }],
  ['phase malformed 200', `phase ${firewall}: status 200 code <unprintable>`, {
    beforeCall: phaseReply(200, listOf({ rules: privateBody })),
  }],
  ['list and entry point disagree', `phase ${firewall}: list and entry point disagree`, {
    initial: { [firewall]: [privateRule] }, onRead: (_, state) => ({ ...state, id: zone, version: privateBody }),
  }],
  ['all phases present', 'no absent phase (present: 3)', { initial: { [firewall]: [privateRule], [cache]: [], [response]: [] } }],
  ['managed refs on first read', 'managed refs already installed (count: 1)', {
    initial: { [firewall]: [...golden[firewall], privateRule] },
  }],
  ['duplicate rule ids', `phase ${firewall}: duplicate rule ids (count: 1)`, {
    initial: { [firewall]: [{ ...privateRule, id: zone }, { ...privateRule, id: zone }] },
  }],
  ['invalid rule id', `phase ${firewall}: invalid rule id or version (count: 1)`, {
    initial: { [firewall]: [{ ...privateRule, id: privateBody }] },
  }],
  ['invalid rule version', `phase ${firewall}: invalid rule id or version (count: 1)`, {
    initial: { [firewall]: [{ ...privateRule, version: privateBody }] },
  }],
  ['foreign rule blocks ordering', `phase ${firewall}: foreign conflict`, {
    initial: { [firewall]: [privateRule, ...golden[firewall]] },
  }],
  ['plan would change a rule', `phase ${firewall}: foreign conflict`, {
    initial: { [firewall]: [{ ...golden[firewall][0], expression: privateBody }, privateRule] },
  }],
  ['foreign skip', `phase ${firewall}: foreign conflict`, {
    initial: { [firewall]: [{ ...privateRule, action: 'skip' }] },
  }],
  ['no session', 'session', { stop: true }],
  ['comparison refused', 'session', { verb: 'plan' }],
  ['input reflection', 'input', { token: `${credential}-${zone}-${gate}` }],
  ['unexpected failure', 'unknown', {
    initial: { [firewall]: [privateRule] }, onRead: (_, state) => ({ ...state, rules: [...state.rules, null] }),
  }],
]) test('diagnostic for ' + name, async t => {
  const api = await setup(t, fixture.initial);
  if (fixture.beforeCall) api.hooks.beforeCall = fixture.beforeCall;
  if (fixture.onRead) api.hooks.onRead = fixture.onRead;
  if (fixture.stop) await api.stop();
  const tty = terminal(zone, fixture.token ?? credential, gate);
  const stdout = [];
  const stderr = [];
  const code = await rulesMain([fixture.verb ?? 'inspect'], { ...api.options, ...tty }, {
    log: line => stdout.push(line), error: line => stderr.push(line),
  });
  for (const value of [zone, credential, gate, 'fixture body', privateBody]) {
    assert.ok(![...stdout, ...stderr, tty.output.text].some(line => line.includes(value)), 'private fixture data was printed');
  }
  assert.deepEqual(stdout, []);
  assert.equal(code, 1);
  assert.deepEqual(stderr, ['Rules observation incomplete', 'reason: ' + reason]);
  assert.ok(api.calls.every(call => call.method === 'GET'));
});

test('independent GET-only discovery, five adds, apply in order, separate verify and receipt', async t => {
  const { run, calls, children } = await setup(t, { [firewall]: [foreign] });
  const first = await run('inspect');
  assert.deepEqual(first.phases.map(p => [p.status, p.code]), [[200, undefined], [404, 10003], [404, 10003]]);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => call.method === 'GET' && call.auth === 'Bearer ' + credential));
  assert.equal((await run('plan')).exit, 1);
  assert.equal((await run('apply')).exit, 0);
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.body.phase ?? firewall), phases);
  assert.equal((await run('verify')).exit, 0);
  const installed = await run('inspect');
  assert.deepEqual(installed.phases.map(p => p.refs), phases.map(phase => golden[phase].map(rule => rule.ref)));
  assert.ok(installed.phases.every(p => p.equal));
  assert.equal((await run('plan')).exit, 0);
  assert.deepEqual(children, ['plan', 'apply', 'verify', 'plan']);
});

for (const [name, status, errors] of [
  ['different status', 403, [{ code: 10003 }]], ['different code', 404, [{ code: 10004 }]],
  ['string code', 404, [{ code: '10003' }]], ['multiple errors', 404, [{ code: 10003 }, {}]],
  ['redirect', 302, []],
]) test('absent phase rejects ' + name, async t => {
  const { run, hooks } = await setup(t);
  hooks.beforeCall = call => call.path.includes('/phases/') && (res => res.writeHead(status).end(JSON.stringify({ success: false, errors })));
  await assert.rejects(run('inspect'), refused);
});

test('present list entry cannot claim 404 and a truncated list cannot establish absence', async t => {
  const { run, hooks } = await setup(t, { [cache]: [] });
  hooks.beforeCall = call => call.path.includes(cache) && [404, 10003];
  await assert.rejects(run('inspect'), refused);
  hooks.beforeCall = () => res => res.end(JSON.stringify({ success: true, result: [], result_info: { total_count: 2 } }));
  await assert.rejects(run('inspect'), refused);
});

test('all present is inconclusive, no write without qualifying receipt and plan', async t => {
  const { run, children } = await setup(t, Object.fromEntries(phases.map(p => [p, []])));
  await assert.rejects(run('inspect'), refused);
  await assert.rejects(run('apply'), refused);
  assert.deepEqual(children, []);
});

for (const [label, code, text] of [
  ['API error', 1, 'API call failed ' + rotated], ['ambiguity', 2, 'foreign skip'],
  ['partial plan', 1, firewall + ' ironafs-staging-z5 add'], ['false equality', 0, ''],
]) test('plan refuses ' + label + ' and cannot arm a write', async t => {
  const { run, options, children } = await setup(t);
  await run('inspect');
  const execute = options.execute;
  options.execute = (_, parse) => parse({ code, stdout: Buffer.from(text + '\n') });
  await assert.rejects(run('plan'), refused);
  options.execute = execute;
  await assert.rejects(run('apply'), refused);
  assert.deepEqual(children, []);
});

test('partial writes retain Z5, require a fresh plan and accept only remaining adds', async t => {
  const { run, hooks, rulesets } = await setup(t);
  await run('inspect');
  await run('plan');
  hooks.beforeCall = call => call.body?.phase === cache && [500, 10000, rotated];
  await assert.rejects(run('apply'), refused);
  assert.deepEqual([...rulesets.keys()], [firewall]);
  hooks.beforeCall = () => {};
  await assert.rejects(run('apply'), refused);
  assert.equal((await run('plan')).changes.length, 4);
  await run('apply');
  await run('verify');
});

for (const drift of ['foreign version', 'foreign id', 'foreign order', 'added foreign', 'Z5 last',
  'Z4 first', 'transform order', 'predicate', 'cache', 'phase version', 'rule id', 'wrong key', 'absent']) {
  test('later reads refuse ' + drift, async t => {
    const { run, rulesets, stored } = await setup(t, { [firewall]: [foreign, foreign],
      [cache]: [{ expression: 'http.host eq "else.invalid"', action: 'set_cache_settings' }] });
    await run('inspect');
    await run('plan');
    await run('apply');
    const fw = rulesets.get(firewall).rules;
    const requests = rulesets.get(cache).rules;
    const headers = rulesets.get(response).rules;
    if (drift === 'foreign version') fw[1].version = '2';
    if (drift === 'foreign id') fw[1].id = '8'.repeat(32);
    if (drift === 'foreign order') fw.push(fw.splice(1, 1)[0]);
    if (drift === 'added foreign') fw.push(stored(foreign));
    if (drift === 'Z5 last') fw.reverse();
    if (drift === 'Z4 first') requests.reverse();
    if (drift === 'transform order') headers.reverse();
    if (drift === 'predicate') headers[2].expression = rotated;
    if (drift === 'cache') requests.at(-1).action_parameters.cache = true;
    if (drift === 'phase version') rulesets.get(response).version = '55';
    if (drift === 'rule id') headers[0].id = rotated;
    if (drift === 'absent') rulesets.delete(response);
    await assert.rejects(run('inspect', drift === 'wrong key' ? rotated : gate), refused);
  });
}

test('foreign skip and malformed key stop before writes', async t => {
  const { run, calls } = await setup(t, { [firewall]: [{ ...foreign, action: 'skip' }] });
  await assert.rejects(run('inspect', 'bad'), refused);
  assert.equal(calls.length, 0);
  await assert.rejects(run('inspect'), refused);
  assert.ok(calls.every(call => call.method === 'GET'));
});

test('retirement plans just Z5, no key prompt or child key, preserves Z1–Z4', async t => {
  const { run } = await setup(t, golden, true);
  assert.equal((await run('plan')).changes.length, 1);
  await run('apply');
  await run('verify');
  assert.deepEqual((await run('inspect')).phases[0].refs, []);
});

test('an unsuccessful re-plan invalidates permission to apply an older plan', async t => {
  const { run, options, calls } = await setup(t);
  await run('inspect');
  await run('plan');
  const execute = options.execute;
  options.execute = (_, parse) => parse({ code: 1, stdout: Buffer.from('API failure') });
  await assert.rejects(run('plan'), refused);
  options.execute = execute;
  await assert.rejects(run('apply'), refused);
  assert.ok(calls.every(call => call.method === 'GET'));
});

test('retirement rejects foreign drift between plan and removal', async t => {
  const { run, rulesets } = await setup(t, golden, true);
  await run('plan');
  rulesets.get(cache).rules[0].version = '14';
  await assert.rejects(run('apply'), refused);
  assert.equal(rulesets.get(firewall).rules.length, 1);
});

test('loss of the rules comparison process stops an already planned apply', async t => {
  const { run, stop, children } = await setup(t);
  await run('inspect');
  await run('plan');
  await stop();
  await assert.rejects(run('apply'), refused);
  assert.deepEqual(children, ['plan']);
});

test('inspect retains only checked managed ids and versions for attribution', async t => {
  const { run, rulesets } = await setup(t);
  await run('inspect');
  await run('plan');
  await run('apply');
  const { phases } = await run('inspect');
  const rule = rulesets.get(cache).rules[0];
  assert.deepEqual(phases[1].managed, [{ ref: rule.ref, id: rule.id, version: rule.version }]);
  assert.equal(phases[1].bypass, true);
});
