import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { renderRules } from '../../tools/zone-rules.mjs';
import { command, guard, root, temp } from '../fixtures/deploy.mjs';
import golden from '../fixtures/staging-zone-rules.json' with { type: 'json' };
import wwwGolden from '../fixtures/www-zone-rules.json' with { type: 'json' };
import { cache, firewall, response, rulesetsFixture, zone } from '../fixtures/rulesets-api.mjs';

const host = 'http.host eq "staging.ironafs.org"';
const policyPath = 'http.request.uri.path eq "/privacy/analytics-policy"';
const headerSet = values => ({ headers: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { operation: 'set', value }])) });
const marker = 'private-fixture-value';
const z5 = { ref: 'ironafs-staging-z5', description: 'IronAFS staging Z5', expression: host, action: 'block' };
const foreignFirewall = { ref: marker, description: 'foreign ' + marker, expression: '(ip.src eq 192.0.2.1)', action: 'block' };
const foreignCache = {
  ref: 'direct-cache', expression: '(' + host + ' and ' + policyPath + ')', action: 'set_cache_settings',
  action_parameters: { cache: true },
};
const foreignResponse = {
  ref: 'direct-transform', expression: golden[response][0].expression, action: 'rewrite',
  action_parameters: { headers: { 'X-Frame-Options': { operation: 'remove' } } },
};
const foreignVarySet = { ...foreignResponse, expression: host, action_parameters: headerSet({ VaRy: 'User-Agent' }) };
const foreignVaryRemove = {
  ...foreignVarySet, action_parameters: { headers: { Vary: { operation: 'remove' } } },
};

async function fixture(t, rules) {
  const api = await rulesetsFixture(t, rules);
  const dir = temp(t);
  const run = async (mode, ...flags) => {
    const result = await command(process.execPath, ['--import', guard, join(root, 'tools/zone-rules.mjs'), mode, '--zone', zone, ...flags], {
      cwd: dir, env: api.env,
    });
    assert.ok(![marker, api.env.CLOUDFLARE_ZONE_RULES_TOKEN].some(key => (result.stdout + result.stderr).includes(key)),
      'zone diagnostics leaked synthetic data');
    assert.deepEqual(readdirSync(dir), [], 'the zone tool writes no files');
    return result;
  };
  return { ...api, run, writes: () => api.calls.filter(call => call.method !== 'GET') };
}

test('pure renderer matches the independently specified expressions, phases and actions', () => {
  assert.deepEqual(renderRules(), golden);
});

const wwwHost = 'http.host eq "www.ironafs.org"';
const bareHsts = {
  ...foreignResponse, ref: 'bare-hsts', expression: '(http.host eq "ironafs.org" and http.response.code eq 308)',
  action_parameters: headerSet({ 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload' }),
};
const both = () => Object.fromEntries([cache, response].map(phase => [phase, [...wwwGolden[phase], ...golden[phase]]]));
const phaseRules = (rulesets, phase) => rulesets.get(phase).rules;

test('production plan and verify print notices only for foreign rules', async t => {
  const initial = both();
  initial[firewall] = [foreignFirewall];
  initial[cache].unshift(foreignCache);
  initial[response].unshift(bareHsts);
  const { run, rulesets, writes } = await fixture(t, initial);
  const notices = [firewall, cache, response].map(phase => phase + ' foreign rule ' + phaseRules(rulesets, phase)[0].id);
  for (const command of ['plan', 'verify']) {
    const result = await run(command, '--www');
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), notices, command);
  }
  assert.deepEqual(writes(), []);
});

test('production plan and apply add only the exact www rules before staging and a second apply writes nothing', async t => {
  const { run, rulesets, writes } = await fixture(t, {
    [firewall]: [foreignFirewall], [cache]: [foreignCache, ...golden[cache]], [response]: [bareHsts, ...golden[response]],
  });
  const previous = structuredClone(rulesets);
  const plan = await run('plan', '--www');
  assert.equal(plan.code, 1);
  assert.match(plan.stdout, /ironafs-www-z4 add/);
  assert.deepEqual(writes(), []);
  const applied = await run('apply', '--www');
  assert.equal(applied.code, 0, applied.stdout);
  assert.deepEqual(writes().map(({ method, body }) => [method, body]), [
    ['POST', { ...wwwGolden[cache][0], position: { index: 2 } }],
    ['POST', { ...wwwGolden[response][0], position: { index: 2 } }],
    ['POST', { ...wwwGolden[response][1], position: { index: 3 } }],
  ]);
  for (const phase of [cache, response]) {
    const rules = phaseRules(rulesets, phase);
    assert.deepEqual(rules.map(rule => rule.ref), [previous.get(phase).rules[0].ref, ...both()[phase].map(rule => rule.ref)]);
    assert.deepEqual(rules.filter(rule => !rule.ref.startsWith('ironafs-www-')), previous.get(phase).rules);
  }
  assert.deepEqual(rulesets.get(firewall), previous.get(firewall));
  for (const flags of [[], ['--www']]) assert.equal((await run('verify', ...flags)).code, 0);
  assert.equal((await run('apply', '--www')).code, 0);
  assert.equal(writes().length, 3);
});

test('production moves and repairs rules at the end of the prefix without moving staging', async t => {
  const [z1, z2] = wwwGolden[response];
  const { run, rulesets, writes } = await fixture(t, {
    [cache]: [...wwwGolden[cache], foreignCache, ...golden[cache]],
    [response]: [{ ...z2, enabled: false }, bareHsts, z1, ...golden[response]],
  });
  const previous = structuredClone(rulesets);
  const applied = await run('apply', '--www');
  assert.equal(applied.code, 0, applied.stdout);
  assert.deepEqual(writes().map(({ method, body }) => [method, body]), [
    ['PATCH', { ...wwwGolden[cache][0], position: { index: 2 } }], ['PATCH', { ...z2, position: { index: 3 } }],
  ]);
  for (const phase of [cache, response]) {
    const rules = phaseRules(rulesets, phase);
    assert.deepEqual(rules.slice(1).map(rule => rule.ref), both()[phase].map(rule => rule.ref));
    assert.deepEqual(rules.filter(rule => !rule.ref.startsWith('ironafs-www-')),
      previous.get(phase).rules.filter(rule => !rule.ref.startsWith('ironafs-www-')));
  }
});

test('production rejects Z3, invalid managed identities and unresolved overlaps before writes', async t => {
  const noindex = { ...foreignResponse, expression: wwwHost, action_parameters: headerSet({ 'x-RoBots-TaG': 'noindex' }) };
  const z1 = wwwGolden[response][0];
  for (const [name, phase, rule, error] of [
    ['production Z3', response, { ...noindex, ref: 'ironafs-www-z3', enabled: false }, /ironafs-www-z3 invalid identity/],
    ['duplicate ref', response, z1, /ironafs-www-z1 invalid identity/],
    ['wrong phase', cache, z1, /ironafs-www-z1 invalid identity/],
    ['missing ref', response, { ...z1, ref: undefined }, /missing managed ref/],
    ['wrong ref', response, { ...z1, ref: 'unrelated' }, /invalid managed ref/],
    ['foreign noindex', response, noindex, /unresolved precedence/],
    ['foreign Vary set', response, { ...foreignVarySet, expression: wwwHost }, /unresolved precedence/],
    ['foreign Vary remove', response, { ...foreignVaryRemove, expression: wwwHost }, /unresolved precedence/],
    ['lookalike OR', response, { ...noindex, expression: '(http.host eq "www.ironafs.org.example" or ' + wwwHost + ')' }, /unresolved precedence/],
    ['lookalike operator', response, { ...noindex, expression: 'http.host contains "www.ironafs.org"' }, /unresolved precedence/],
    ['lookalike string', response, { ...noindex, expression: String.raw`http.request.uri.path eq r#"http.host eq "other.ironafs.org""#` }, /unresolved precedence/],
    ['overlapping cache', cache, { ...foreignCache, expression: wwwHost }, /unresolved precedence/],
    ['foreign skip', firewall, { ...foreignFirewall, action: 'skip' }, /foreign skip/],
  ]) await t.test(name, async t => {
    const initial = both();
    initial[phase] = [rule, ...(initial[phase] ?? [])];
    const { run, writes } = await fixture(t, initial);
    const result = await run('apply', '--www');
    assert.match(result.stdout, error);
    assert.equal(result.code, 2);
    assert.deepEqual(writes(), []);
  });
});

test('both modes accept a leading bare HSTS rule and report it after the staging block', async t => {
  const initial = both();
  initial[response].unshift(bareHsts);
  const { run, rulesets, writes, stored } = await fixture(t, initial);
  const rules = phaseRules(rulesets, response);
  rules.unshift(stored({ ...foreignResponse, expression: 'http.host eq "www.ironafs.org.example"' }));
  const before = structuredClone(rulesets);
  for (const flags of [[], ['--www']]) {
    for (const command of ['plan', 'verify', 'apply']) {
      const result = await run(command, ...flags);
      assert.equal(result.code, 0, result.stdout);
    }
  }
  assert.deepEqual(rulesets, before);
  rules.push(...rules.splice(1, 1));
  const staging = await run('verify');
  assert.equal(staging.code, 1, staging.stdout);
  assert.match(staging.stdout, /ironafs-staging-z1 move/);
  const production = await run('verify', '--www');
  assert.equal(production.code, 2, production.stdout);
  assert.match(production.stdout, /staging block/);
  assert.deepEqual(writes(), []);
});

test('staging plan, apply and verify preserve the complete www siblings during staging repair', async t => {
  const initial = both();
  initial[response].push(bareHsts);
  const { run, rulesets, writes } = await fixture(t, initial);
  const wwwSiblings = phase => phaseRules(rulesets, phase).filter(rule => rule.ref.startsWith('ironafs-www-'));
  const previous = [cache, response].map(phase => structuredClone(wwwSiblings(phase)));
  for (const command of ['plan', 'verify']) assert.equal((await run(command)).code, 1);
  assert.deepEqual(writes(), []);
  assert.equal((await run('apply')).code, 0);
  assert.equal((await run('verify')).code, 0);
  assert.ok(writes().every(call => call.body.ref.startsWith('ironafs-staging-')));
  assert.deepEqual([cache, response].map(wwwSiblings), previous);
});

test('production refuses incomplete, changed or displaced staging on initial read, refresh and read-back', async t => {
  for (const [name, count, phase, change, error] of [
    ['absent staging', 1, cache, rules => rules.pop(), /staging block/],
    ['staging drift', 1, response, rules => { rules.at(-1).enabled = false; }, /staging block/],
    ['staging displaced', 1, response, rules => rules.push(rules.shift()), /staging block/],
    ['duplicate staging ref', 1, response, rules => rules.unshift(rules.at(-1)), /ironafs-staging-z3 invalid identity/],
    ['staging retirement pending', 1, firewall, (rules, stored) => rules.push(stored(z5)), /staging block/],
    ['refresh displacement', 2, cache, rules => rules.push(rules.shift()), /staging block/],
    ['refreshed sibling version', 2, cache, rules => { rules.at(-1).version = '99'; }, /foreign rule changed or moved/],
    ['read-back displacement', 3, cache, rules => rules.push(rules.shift()), /staging block/],
    ['read-back sibling version', 3, cache, rules => { rules.at(-1).version = '99'; }, /foreign rule changed or moved/],
  ]) await t.test(name, async t => {
    const { run, hooks, writes, reads, stored } = await fixture(t, { ...both(), [firewall]: [foreignFirewall] });
    hooks.onRead = (current, result, read) => {
      if (current === phase && read === count) change(result.rules, stored);
      return result;
    };
    const result = await run('apply', '--www');
    assert.match(result.stdout, error);
    assert.equal(result.code, count === 3 || name.includes('version') ? 1 : 2);
    assert.deepEqual(writes(), []);
    if (count > 1) assert.equal(reads.get(phase), count);
  });
});

test('production stops after a partial write and retries around untouched staging and foreign rules', async t => {
  const { run, hooks, rulesets, writes } = await fixture(t, {
    ...golden, [response]: [bareHsts, ...golden[response]],
  });
  const previous = structuredClone(rulesets);
  hooks.beforeCall = call => call.method === 'POST' && call.body?.ref === 'ironafs-www-z2' ? [429, 991, marker] : undefined;
  const failed = await run('apply', '--www');
  assert.match(failed.stdout, /HTTP 429, code 991/);
  assert.equal(failed.code, 1);
  assert.deepEqual(writes().map(call => call.body.ref), ['ironafs-www-z4', 'ironafs-www-z1', 'ironafs-www-z2']);
  assert.equal((await run('verify', '--www')).code, 1);
  hooks.beforeCall = () => {};
  assert.equal((await run('apply', '--www')).code, 0);
  assert.equal((await run('verify', '--www')).code, 0);
  assert.equal((await run('verify')).code, 0);
  assert.equal((await run('apply', '--www')).code, 0);
  assert.deepEqual(writes().map(call => call.body.ref), ['ironafs-www-z4', 'ironafs-www-z1', 'ironafs-www-z2', 'ironafs-www-z2']);
  for (const phase of [cache, response]) {
    assert.deepEqual(phaseRules(rulesets, phase).filter(rule => !rule.ref.startsWith('ironafs-www-')), previous.get(phase).rules);
  }
});

test('plan and verify are GET-only and detect every projected field and order', async t => {
  const { run, rulesets, writes } = await fixture(t, golden);
  assert.equal((await run('plan')).code, 0);
  assert.equal((await run('verify')).code, 0);
  for (const [field, value] of Object.entries({
    ref: 'changed-ref', description: marker, expression: marker, action: 'skip',
    action_parameters: { unexpected: marker }, enabled: false,
  })) {
    const rule = rulesets.get(response).rules[0];
    const old = rule[field];
    rule[field] = value;
    assert.equal((await run('verify')).code === 0, false, field);
    rule[field] = old;
  }
  const first = rulesets.get(response).rules[0];
  delete first.enabled;
  assert.equal((await run('verify')).code, 0);
  first.enabled = null;
  assert.equal((await run('verify')).code, 1);
  first.enabled = true;
  rulesets.get(response).rules.reverse();
  assert.equal((await run('verify')).code, 1);
  assert.equal((await run('plan')).code, 1);
  assert.deepEqual(writes(), []);
});

test('apply creates only missing entry points and leaves the firewall alone', async t => {
  const { run, rulesets, writes } = await fixture(t, { [firewall]: [{ ...foreignFirewall, id: 'invalid-' + marker }] });
  const before = structuredClone(rulesets.get(firewall).rules[0]);
  const out = await run('apply');
  assert.equal(out.code, 0, out.stdout);
  assert.match(out.stdout, /foreign rule <unprintable>/);
  const calls = writes();
  assert.deepEqual(calls.map(call => call.method), ['POST', 'POST']);
  assert.deepEqual(calls.map(call => [call.body.phase, call.body.rules]), [[cache, golden[cache]], [response, golden[response]]]);
  assert.deepEqual(rulesets.get(firewall).rules, [before]);
  assert.ok(calls.every(call => call.auth === 'Bearer synthetic-zone-token' &&
    !(JSON.stringify(call.body).includes(marker))));
  assert.equal((await run('verify')).code, 0);
});

test('a foreign rule added between initial read and writes survives without being sent back', async t => {
  const { run, hooks, rulesets, writes, stored } = await fixture(t, { [cache]: [foreignCache] });
  const added = stored({ ...foreignCache, ref: marker });
  hooks.beforeCall = call => {
    if (call.method === 'POST' && call.body?.ref === 'ironafs-staging-z4') rulesets.get(cache).rules.unshift(added);
  };
  const result = await run('apply');
  // The concurrent insertion can change the index. Final verification must catch the resulting precedence.
  assert.equal(result.code, 1);
  assert.deepEqual(rulesets.get(cache).rules.find(rule => rule.id === added.id), added);
  assert.equal(writes().some(call => JSON.stringify(call.body).includes(marker)), false);
  hooks.beforeCall = () => {};
  assert.equal((await run('apply')).code, 0);
  assert.deepEqual(rulesets.get(cache).rules.find(rule => rule.id === added.id), added);
});

test('duplicate, misplaced, unlabelled managed identity and foreign skips refuse before writes', async t => {
  for (const [name, initial] of [
    ['duplicate', { [response]: [...golden[response], golden[response][0]] }],
    ['misplaced', { [cache]: [z5] }],
    ['duplicate retired ref', { [firewall]: [z5, z5] }],
    ['missing ref', { [firewall]: [{ ...z5, ref: undefined, id: marker }] }],
    ['foreign skip', { [firewall]: [{ ...foreignFirewall, action: 'skip' }] }],
  ]) await t.test(name, async t => {
    const { run, writes } = await fixture(t, initial);
    assert.equal((await run('apply')).code, 2);
    assert.deepEqual(writes(), []);
  });
});

test('unrecognized API read failures and missing codes make no writes', async t => {
  const { run, hooks, writes } = await fixture(t);
  for (const [status, code, reply] of [
    [403, 10003], [404, 12345], [500, 10003], [404, undefined],
    [404, undefined, res => res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"success":false,"errors":[]}')],
    [404, undefined, res => res.writeHead(404, { 'Content-Type': 'text/plain' }).end('API echo ' + marker)],
  ]) {
    hooks.beforeCall = call => call.method === 'GET' ? (reply ?? [status, code, 'API echo ' + marker]) : undefined;
    const result = await run('apply');
    assert.equal(result.code, 1);
    assert.match(result.stdout, new RegExp('HTTP ' + status));
    if (code === undefined) assert.doesNotMatch(result.stdout, /, code/);
    else assert.match(result.stdout, new RegExp(', code ' + code));
    assert.deepEqual(writes(), []);
  }
});

test('the rulesets fixture rejects every rule-level write for an incorrect zone', async t => {
  const { env, rulesets } = await rulesetsFixture(t, golden);
  const existing = rulesets.get(cache);
  const before = structuredClone(existing);
  const path = env.ZONE_RULES_API_URL + '/client/v4/zones/' + '8'.repeat(32) + '/rulesets/' + existing.id + '/rules';
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const target = method === 'POST' ? path : path + '/' + existing.rules[0].id;
    const body = method === 'DELETE' ? undefined : JSON.stringify({ ...foreignCache, position: { index: 1 } });
    assert.equal((await fetch(target, { method, body })).status, 500);
    assert.deepEqual(existing, before);
  }
});

test('later foreign cache and header overrides fail verification and apply restores full phase precedence', async t => {
  const { run, rulesets, writes } = await fixture(t, {
    ...golden, [cache]: [...golden[cache], foreignCache], [response]: [...golden[response], foreignResponse],
  });
  const before = [cache, response].map(phase => structuredClone(rulesets.get(phase).rules.at(-1)));
  const verify = await run('verify');
  assert.equal(verify.code, 1, verify.stdout);
  assert.match(verify.stdout, /ironafs-staging-z4 move/);
  assert.match(verify.stdout, /ironafs-staging-z1 move/);
  const applied = await run('apply');
  assert.equal(applied.code, 0, applied.stdout);
  assert.deepEqual([cache, response].map(phase => rulesets.get(phase).rules[0]), before);
  assert.deepEqual(writes().map(call => call.body.ref), [
    'ironafs-staging-z4', 'ironafs-staging-z1', 'ironafs-staging-z2', 'ironafs-staging-z3',
  ]);
  // Simulate an order-only dashboard edit; the identities and versions still agree.
  const rules = rulesets.get(cache).rules;
  rules.push(rules.shift());
  assert.deepEqual(rules.at(-1), before[0]);
  assert.equal((await run('verify')).code, 1);
});

test('cache rules that could affect staging outside what Z4 replaces are refused before writes', async t => {
  const wwwHost = 'http.host eq "www.ironafs.org"';
  const { run, rulesets, stored, writes } = await fixture(t, golden);
  for (const rule of [
    { ...foreignCache, expression: '(' + host + ')' },
    { ...foreignCache, expression: 'true' },
    { ...foreignCache, expression: '(' + wwwHost + ' and ' + policyPath + ') or (' + host + ')' },
    { ...foreignCache, expression: '(' + wwwHost + ' && ' + policyPath + ' || ' + host + ')' },
    { ...foreignCache, expression: '(' + wwwHost + ' xor ' + host + ')' },
    { ...foreignCache, action_parameters: { cache: true, browser_ttl: { mode: 'override_origin', default: 3600 } } },
    { ...foreignCache, action_parameters: [] },
  ]) {
    rulesets.get(cache).rules.unshift(stored(rule));
    const result = await run('apply');
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stdout, /unresolved precedence/);
    assert.deepEqual(writes(), []);
    rulesets.get(cache).rules.shift();
  }
});

test('compound www cache and response rules are left alone during staging plan, apply, and verify', async t => {
  const wwwHost = 'http.host eq "www.ironafs.org"';
  const wwwCache = { ...golden[cache][0], ref: 'ironafs-www-z4', expression: '(' + wwwHost + ' and ' + policyPath + ')' };
  const wwwResponse = golden[response].slice(0, 2).map((rule, index) => ({
    ...rule, ref: 'ironafs-www-z' + (index + 1), expression: rule.expression.replace(host, wwwHost),
  }));
  const grouped = {
    ...foreignResponse, ref: 'foreign-www',
    expression: String.raw`((http.request.uri.path eq "/contains or \"and\"" || http.request.uri.path eq r#"/raw or "quoted""# || ${policyPath}) && ((${wwwHost})))`,
  };
  const { run, rulesets, writes } = await fixture(t, {
    ...golden, [cache]: [wwwCache, ...golden[cache]], [response]: [...wwwResponse, grouped, ...golden[response]],
  });
  const previous = [cache, response].map(phase => structuredClone(rulesets.get(phase).rules));
  assert.equal((await run('plan')).code, 0);
  assert.equal((await run('apply')).code, 0);
  assert.equal((await run('verify')).code, 0);
  assert.deepEqual([cache, response].map(phase => rulesets.get(phase).rules), previous);
  assert.deepEqual(writes(), []);
});

test('staging response rewrites with malformed header maps refuse before writes', async t => {
  const { run, rulesets, stored, writes } = await fixture(t, golden);
  for (const headers of [null, [], 'header', true, 42]) {
    rulesets.get(response).rules.unshift(stored({ ...foreignResponse, action_parameters: { headers } }));
    assert.equal((await run('verify')).code, 2);
    assert.equal((await run('apply')).code, 2);
    assert.deepEqual(writes(), []);
    rulesets.get(response).rules.shift();
  }
});

test('unresolved overlaps refuse before writes and foreign relative reordering during apply fails read-back', async t => {
  await t.test('opaque cache action or uncovered response transform', async t => {
    const { run, rulesets, stored, writes } = await fixture(t, golden);
    for (const [phase, rule] of [
      [cache, { ...foreignCache, action: 'execute' }],
      [response, { ...foreignResponse, expression: host }],
      [response, { ...foreignResponse, action_parameters: headerSet({ 'Set-Cookie': 'anything' }) }],
      [response, foreignVarySet],
      [response, foreignVaryRemove],
    ]) {
      rulesets.get(phase).rules.unshift(stored(rule));
      assert.equal((await run('apply')).code, 2);
      rulesets.get(phase).rules.shift();
      assert.deepEqual(writes(), []);
    }
  });
  await t.test('foreign order-only edit', async t => {
    const { run, hooks } = await fixture(t, { ...golden, [cache]: [foreignCache, { ...foreignCache, ref: 'second' }, ...golden[cache]] });
    hooks.onRead = (phase, result, read) => {
      if (phase === cache && read === 3) [result.rules[0], result.rules[1]] = [result.rules[1], result.rules[0]];
      return result;
    };
    const result = await run('apply');
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^http_request_cache_settings foreign rule changed or moved [0-9a-f]{32}$/m);
  });
});

test('read-back refuses a changed field, order, or version using safe labels', async t => {
  for (const field of ['ref', 'description', 'expression', 'action', 'action_parameters', 'enabled', 'order', 'version']) {
    await t.test(field, async t => {
      const { run, hooks } = await fixture(t, { ...golden, [response]: [foreignResponse, ...golden[response]] });
      hooks.onRead = (phase, result, count) => {
        if (phase !== response || count !== 3) return result;
        if (field === 'order') [result.rules[1], result.rules[2]] = [result.rules[2], result.rules[1]];
        else if (field === 'version') result.rules[0].version = '99';
        else result.rules[1][field] = field === 'enabled' ? false : marker;
        return result;
      };
      const result = await run('apply');
      assert.equal(result.code, 1);
      const expected = {
        ref: 'ironafs-staging-z1 add', order: 'ironafs-staging-z1 move (order)',
        version: 'foreign rule changed or moved ' + '0'.repeat(31) + 'e',
      }[field] ?? 'ironafs-staging-z1 change ' + field;
      assert.ok(result.stdout.split('\n').includes(response + ' ' + expected), result.stdout);
    });
  }
});

test('failure creating Z4 after Z5 retirement converges on retry without touching foreign rules', async t => {
  const { run, hooks, rulesets, writes } = await fixture(t, { [firewall]: [z5], [cache]: [foreignCache], [response]: [foreignResponse] });
  const foreign = structuredClone(rulesets.get(cache).rules[0]);
  hooks.beforeCall = call => call.method === 'POST' && call.body?.ref === 'ironafs-staging-z4'
    ? [429, 991, 'echoed request ' + JSON.stringify(call.body) + marker] : undefined;
  const fail = await run('apply');
  assert.equal(fail.code, 1);
  assert.match(fail.stdout, /HTTP 429, code 991/);
  assert.deepEqual(rulesets.get(firewall).rules, []);
  assert.deepEqual(rulesets.get(cache).rules, [foreign]);
  assert.equal(rulesets.get(response).rules.length, 1);
  assert.equal(writes().length, 2);
  hooks.beforeCall = () => {};
  assert.equal((await run('apply')).code, 0);
  assert.equal((await run('verify')).code, 0);
  assert.deepEqual(rulesets.get(firewall).rules, []);
  assert.deepEqual(rulesets.get(cache).rules[0], foreign);
  assert.ok(writes().every(call => !Object.hasOwn(call.body ?? {}, 'id')));
});

test('verify requires Z5 absent and apply deletes it by id, preserving foreign rules', async t => {
  const { run, rulesets, writes } = await fixture(t, {
    ...golden, [firewall]: [foreignFirewall, z5, { ...foreignFirewall, ref: 'second' }],
  });
  const initial = structuredClone(rulesets.get(firewall));
  const verify = await run('verify');
  assert.equal(verify.code, 1);
  assert.match(verify.stdout, /ironafs-staging-z5 retire/);
  assert.deepEqual(writes(), []);
  assert.equal((await run('apply')).code, 0);
  const changes = writes();
  assert.equal(changes.length, 1);
  assert.equal(changes[0].method, 'DELETE');
  assert.ok(changes[0].path.endsWith('/' + initial.id + '/rules/' + initial.rules[1].id));
  assert.deepEqual(rulesets.get(firewall).rules, [initial.rules[0], initial.rules[2]]);
  assert.equal((await run('verify')).code, 0);
  assert.equal((await run('apply')).code, 0);
  assert.equal(writes().length, 1);
});

test('an API error during retirement prints only its phase, status and code', async t => {
  const { run, hooks, writes } = await fixture(t, { [firewall]: [z5] });
  hooks.beforeCall = call => call.method === 'DELETE' ? [400, 12345, marker] : undefined;
  const result = await run('apply');
  assert.equal(result.code, 1);
  assert.match(result.stdout, /http_request_firewall_custom API call failed \(HTTP 400, code 12345\)/);
  assert.equal(writes().length, 1);
});

test('retiring the only firewall rule leaves an entry point without rules, which reads as empty', async t => {
  const { run, rulesets, writes } = await fixture(t, { ...golden, [firewall]: [z5] });
  assert.equal((await run('apply')).code, 0);
  assert.deepEqual(writes().map(call => call.method), ['DELETE']);
  assert.deepEqual(rulesets.get(firewall).rules, []);
  const verify = await run('verify');
  assert.equal(verify.code, 0);
  assert.equal(verify.stdout + verify.stderr, '');
  assert.equal((await run('apply')).code, 0);
  assert.equal(writes().length, 1);
});

test('a malformed entry point is refused before writes, with or without a rules field', async t => {
  const { run, hooks, writes } = await fixture(t, { ...golden, [firewall]: [z5] });
  const empty = { id: '0'.repeat(32), kind: 'zone', phase: firewall, version: '1' };
  const malformed = [
    ...[null, {}, 'rules', [null], [1], [[]]].map(rules => result => ({ ...result, rules })),
    ...[{ phase: cache }, { kind: 'managed' }, { id: Number('1'.repeat(32)) }, { id: undefined }]
      .map(change => result => ({ ...result, ...change })),
    ...[{ phase: cache }, { kind: 'managed' }].map(change => () => ({ ...empty, ...change })),
    () => null, () => [],
  ];
  for (const make of malformed) {
    hooks.onRead = (phase, result) => phase === firewall ? make(result) : result;
    const result = await run('apply');
    assert.equal(result.code, 1);
    assert.equal(result.stdout.trim(), 'http_request_firewall_custom invalid entry point');
    assert.deepEqual(writes(), []);
  }
});

test('an empty entry point reads the same with rules omitted or an explicit empty list', async t => {
  await t.test('explicit empty firewall rules', async t => {
    const { run, hooks, writes } = await fixture(t, { ...golden, [firewall]: [] });
    hooks.onRead = (phase, result) => phase === firewall ? { ...result, rules: [] } : result;
    const verify = await run('verify');
    assert.equal(verify.code, 0);
    assert.equal(verify.stdout + verify.stderr, '');
    assert.deepEqual(writes(), []);
  });
  for (const phase of [cache, response]) {
    await t.test('existing empty ' + phase + ' entry point gets rules added, not a new ruleset', async t => {
      const { run, rulesets, writes } = await fixture(t, { ...golden, [phase]: [] });
      const { id } = rulesets.get(phase);
      assert.equal((await run('apply')).code, 0);
      const changes = writes();
      assert.equal(changes.length, golden[phase].length);
      assert.ok(changes.every(call => call.method === 'POST' && call.path.endsWith('/rulesets/' + id + '/rules')));
      assert.deepEqual(rulesets.get(phase).rules.map(rule => rule.ref), golden[phase].map(rule => rule.ref));
      assert.equal((await run('verify')).code, 0);
    });
  }
});
