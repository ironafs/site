import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { zoneRules } from '../../src/hosting/headers.mjs';
import { applyResponseRules, cacheDecision, compresses, startZoneProxy } from '../fixtures/zone-proxy.mjs';
import contract from '../fixtures/hosting-contract.json' with { type: 'json' };

const staging = 'staging.ironafs.org';
const www = 'www.ironafs.org';
const policy = '/privacy/analytics-policy';
const original = { 'Cache-Control': 'upstream', 'X-Frame-Options': 'upstream', 'X-Robots-Tag': 'upstream' };
const security = value => ({ ...original, ...contract.security, 'Cache-Control': value });

function checkRules(rules, id, hostname) {
  const other = hostname === staging ? www : staging;
  const hosts = [hostname, other, 'prefix.' + hostname, hostname + '.example'];
  for (const host of hosts) {
    for (const path of [policy, policy + '/', '/other']) {
      assert.equal(cacheDecision(rules, host, path), id === 'Z4' && host === hostname && path === policy ? 'bypass' : 'lookup', host + path);
      for (const status of [200, 307, 308, 404, 429]) {
        let expected = original;
        if (host === hostname) {
          if (id === 'Z1' && status === 404) expected = security('no-store, no-transform');
          if (id === 'Z2' && [307, 308].includes(status)) expected = security('no-cache');
          if (id === 'Z3' && (status !== 429 || path !== policy)) expected = { ...original, 'X-Robots-Tag': 'noindex' };
        }
        const upstream = new Headers(original);
        upstream.append('cache-control', 'another upstream value');
        const result = applyResponseRules(rules, host, path, status, upstream);
        const headers = new Headers(expected);
        if (expected['Cache-Control'] === original['Cache-Control']) headers.append('cache-control', 'another upstream value');
        assert.deepEqual([...result], [...headers], host + path + ' ' + status);
      }
    }
  }
}

for (const [id, hostname] of [
  ['Z1', staging], ['Z2', staging], ['Z3', staging], ['Z4', staging],
  ['Z1', www], ['Z2', www], ['Z4', www],
]) {
  test(id + ' on ' + hostname + ' matches only the independent host, path and status cases', () => {
    const variant = zoneRules.filter(rule => rule.id === id && rule.hosts.includes(hostname));
    assert.equal(variant.length, 1);
    checkRules(variant, id, hostname);
  });

  test(id + ' on ' + hostname + ' fails its own cases under rule mutations', () => {
    const variant = zoneRules.find(rule => rule.id === id && rule.hosts.includes(hostname));
    const mutations = [
      ['removed', []],
      ['additional host', [{ ...variant, hosts: [hostname, hostname === staging ? www : staging] }]],
      ['hostname suffix', [{ ...variant, hosts: [hostname, 'prefix.' + hostname] }]],
      ['hostname prefix', [{ ...variant, hosts: [hostname, hostname + '.example'] }]],
      ['changed predicate', [{ ...variant, when: { path: '/other', statuses: [200] } }]],
    ];
    if (id === 'Z2') mutations.push(['missing 308', [{ ...variant, when: { statuses: [307] } }]]);
    if (id === 'Z3') {
      mutations.push(['no exception', [{ ...variant, when: {} }]]);
      mutations.push(['skip every policy response', [{ ...variant, when: { except: { path: policy } } }]]);
      mutations.push(['skip every 429', [{ ...variant, when: { except: { statuses: [429] } } }]]);
    }
    if (id === 'Z4') mutations.push(['no cache bypass', [{ ...variant, action: {} }]]);
    for (const [name, rules] of mutations) {
      if (variant.phase === 'request' && name === 'changed predicate') rules[0].when = { path: '/other' };
      assert.throws(() => checkRules(rules, id, hostname), assert.AssertionError, name);
    }
  });
}

test('there are exactly four staging rules and three www copies', () => {
  assert.equal(zoneRules.length, 7);
  assert.equal(zoneRules.some(rule => rule.phase === 'firewall'), false);
  assert.equal(zoneRules.some(rule => rule.id === 'Z3' && rule.hosts.includes(www)), false);
});

test('the proxy itself logs both Z4 variants and detects removal of either bypass', async t => {
  const upstream = createServer((request, response) => response.end()).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const expected = [staging, www].flatMap(host => [
    { host, path: policy, method: 'GET', decision: 'bypass' },
    { host, path: '/', method: 'GET', decision: 'lookup' },
  ]);
  async function logFor(rules) {
    const proxy = await startZoneProxy('http://127.0.0.1:' + upstream.address().port, rules);
    try {
      for (const { host, path } of expected) {
        const status = await new Promise((resolve, reject) => {
          get('http://' + proxy.connect + path, { headers: { Host: host } }, reply => {
            reply.resume();
            reply.once('end', () => resolve(reply.statusCode));
            reply.once('error', reject);
          }).once('error', reject);
        });
        assert.equal(status, 200);
      }
      return proxy.decisions;
    } finally {
      await new Promise(resolve => proxy.server.close(resolve));
    }
  }
  assert.deepEqual(await logFor(zoneRules), expected);
  for (const host of [staging, www]) {
    const mutation = zoneRules.map(rule => rule.id === 'Z4' && rule.hosts.includes(host) ? { ...rule, action: {} } : rule);
    const decisions = await logFor(mutation);
    assert.throws(() => assert.deepEqual(decisions, expected), assert.AssertionError);
    assert.deepEqual(decisions, expected.map(entry => entry.host === host ? { ...entry, decision: 'lookup' } : entry));
  }
});

test('the proxy compresses only a page GET that offers gzip and is not marked no-transform', () => {
  const page = { method: 'GET', status: 200, offer: 'gzip', type: 'text/html; charset=utf-8', cache: 'no-cache' };
  for (const [change, expected] of [
    [{}, true], [{ offer: 'gzip, deflate, br, zstd' }, true], [{ type: 'text/html' }, true],
    [{ offer: 'identity' }, false], [{ offer: undefined }, false], [{ method: 'HEAD' }, false],
    [{ status: 304 }, false], [{ status: 404 }, false], [{ type: 'text/plain' }, false],
    [{ cache: 'no-cache, no-transform' }, false],
  ]) {
    const { method, status, offer, type, cache } = { ...page, ...change };
    const headers = new Headers({ 'Content-Type': type, 'Cache-Control': cache });
    const request = { method, headers: offer === undefined ? {} : { 'accept-encoding': offer } };
    assert.equal(compresses(request, status, headers), expected, JSON.stringify(change));
  }
});
