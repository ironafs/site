import test from 'node:test';
import assert from 'node:assert/strict';
import contract from '../fixtures/hosting-contract.json' with { type: 'json' };
import { cookiePlan } from '../../src/data/analytics.ts';
import { cache, manifestType, pageVary, policyHeaders, securityHeaders, weekExtensions } from '../../src/hosting/headers.mjs';
import { acceptedPolicy, policyBodies, policyPath } from '../../src/hosting/policy.mjs';
import { canLoadTag } from '../../src/scripts/analytics-consent.ts';
import worker from '../../worker/index.mjs';

const { policy } = contract;
const exactHeaders = (status, extra) => {
  assert.equal(status, extra.status);
  return new Headers({ ...contract.security, 'Cache-Control': contract.cache.policy, ...extra.headers });
};

test('hosting header and policy values match the independent contract', () => {
  assert.deepEqual(securityHeaders, contract.security);
  assert.deepEqual(cache, contract.cache);
  assert.deepEqual([contract.classes.C1.cache, cache.revalidate], ['revalidate', 'no-cache']);
  assert.deepEqual([contract.classes.C4.cache, cache.notFoundPage], ['notFoundPage', 'no-cache, no-transform']);
  assert.deepEqual(weekExtensions, contract.weekExtensions);
  assert.equal(manifestType, contract.manifestType);
  assert.equal(pageVary, contract.pageVary);
  assert.deepEqual(policyHeaders, { ...contract.security, 'Cache-Control': contract.cache.policy });
  assert.deepEqual(policyBodies, policy.bodies);
  assert.equal(policyPath, policy.path);
});

for (const [country, headers, expected] of [
  ['US', {}, 'US'],
  ...['GB', 'XX', 'T1', '', undefined].map(country => [country, {}, 'non-US']),
  ['DE', { 'CF-IPCountry': 'US' }, 'non-US'],
]) {
  test(`Worker GET and HEAD use request.cf.country ${JSON.stringify(country)}`, async () => {
    for (const method of ['GET', 'HEAD']) {
      const request = new Request('http://localhost' + policy.path, { method, headers });
      request.cf = { country };
      const response = await worker.fetch(request, {});
      assert.deepEqual([...response.headers], [...exactHeaders(response.status, {
        status: contract.classes.C11.status, headers: { 'Content-Type': policy.mediaType },
      })]);
      assert.equal(response.headers.has('Set-Cookie'), false);
      if (method === 'HEAD') assert.equal(response.body, null);
      assert.equal(await response.text(), method === 'HEAD' ? '' : policy.bodies[expected]);
    }
  });
}

test('Worker uses opt-in without cf, serves C12, and delegates other paths unchanged', async () => {
  const request = new Request('http://localhost' + policy.path);
  assert.equal(await (await worker.fetch(request, {})).text(), policy.bodies['non-US']);
  for (const method of ['POST', 'PUT']) {
    const response = await worker.fetch(new Request(request, { method }), {});
    assert.deepEqual([...response.headers], [...exactHeaders(response.status, {
      status: contract.classes.C12.status, headers: { Allow: policy.allow },
    })]);
    assert.equal(response.body, null);
    assert.equal(await response.text(), '');
  }
  for (const path of ['/', policy.path + '/', policy.path + '-suffix']) {
    const input = new Request('http://localhost' + path, { method: 'POST' });
    const asset = new Response('asset');
    assert.equal(await worker.fetch(input, { ASSETS: { fetch(request) {
      assert.equal(request, input);
      return asset;
    } } }), asset);
  }
});

test('only the production and loopback hostnames can load the analytics tag', () => {
  for (const host of ['www.ironafs.org', '127.0.0.1', 'localhost']) assert.equal(canLoadTag(host), true, host);
  for (const host of ['staging.ironafs.org', 'ironafs.org', 'www.ironafs.org.example', '']) {
    assert.equal(canLoadTag(host), false, host);
  }
});

const productionNames = ['ironafs_ga', 'ironafs_ga_RZM2LM714L'];
const nonProductionNames = ['ironafs_nonprod_ga', 'ironafs_nonprod_ga_RZM2LM714L'];
const legacyNames = ['_ga', '_ga_RZM2LM714L'];
const cookieSettings = { cookie_expires: 2592000, cookie_update: false, cookie_path: '/' };

test('the production cookie plan preserves settings, name predicates, and all three ordered expiries', () => {
  const { clearsWhenDisabled, ...plan } = cookiePlan('www.ironafs.org');
  assert.deepEqual(plan, {
    settings: { ...cookieSettings, cookie_prefix: 'ironafs' },
    names: productionNames, legacyNames, domains: [null, 'www.ironafs.org', 'ironafs.org'],
  });
  for (const name of [...legacyNames, '_ga_other', ...productionNames]) assert.equal(clearsWhenDisabled(name), true, name);
  for (const name of ['ironafs_ga_other', '_gax', ...nonProductionNames]) assert.equal(clearsWhenDisabled(name), false, name);
});

for (const hostname of ['staging.ironafs.org', '127.0.0.1', 'localhost', 'example.org']) {
  test(`the cookie plan on ${hostname} retains Domain cookies and clears both prefixes host-only`, () => {
    const { clearsWhenDisabled, ...plan } = cookiePlan(hostname);
    assert.deepEqual(plan, {
      settings: { ...cookieSettings, cookie_prefix: 'ironafs_nonprod', cookie_domain: 'none' },
      names: nonProductionNames, legacyNames, domains: [null],
    });
    for (const name of [...legacyNames, '_ga_other', ...productionNames, ...nonProductionNames]) {
      assert.equal(clearsWhenDisabled(name), true, name);
    }
    for (const name of ['ironafs_ga_other', 'ironafs_nonprod_ga_other', '_gax']) assert.equal(clearsWhenDisabled(name), false, name);
  });
}

test('browser policy acceptance requires status 200, the JSON media type, and exact bytes', async () => {
  const answer = (body, status = 200, type = 'application/json') =>
    new Response(body, { status, headers: { 'Content-Type': type } });
  for (const [country, body] of Object.entries(policy.bodies)) {
    assert.equal(await acceptedPolicy(answer(body, 200, 'Application/JSON; charset=utf-8')), country === 'US' ? 'opt-out' : 'opt-in');
  }
  for (const response of [
    answer(policy.bodies.US, 201),
    answer(null, 204),
    answer(policy.bodies.US, 200, 'text/application/json'),
    answer(policy.bodies.US, 200, 'application/jsonp'),
    answer('{"mode":"opt-out","extra":true}'),
    answer('{"mode":123}'),
    answer('{"mode":"unknown"}'),
    answer('{"mode":"opt-in","mode":"opt-out"}'),
    answer(' {"mode":"opt-out"}'),
    answer('{"mode": "opt-out"}'),
    answer('{"mode":"opt-out"}\n'),
    answer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(policy.bodies.US)])),
  ]) assert.equal(await acceptedPolicy(response), null);
});

test('browser policy acceptance rejects a combined Content-Type field', async () => {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  headers.append('Content-Type', 'text/html');
  assert.equal(await acceptedPolicy(new Response(policy.bodies.US, { headers })), null);
});
