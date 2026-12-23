import { expect, test } from '@playwright/test';
import { consent } from '../../src/content/privacy.ts';
import { policyPath } from '../../src/hosting/policy.mjs';
import { mockTag } from '../fixtures/analytics.mjs';
import { banner, choose, dialog, holdAnalytics, openNotice, policyStatus, savedChoice, settings, tagUrl, watchRequests } from './analytics.mjs';

for (const [host, mode] of [
  ['staging.ironafs.org', 'opt-in'], ['staging.ironafs.org', 'opt-out'],
  ['www.ironafs.org', 'opt-in'], ['www.ironafs.org', 'opt-out'],
  ['127.0.0.1', 'opt-in'],
]) {
  const title = host + ' follows the ' + mode + ' server response and the saved choice';
  const visit = async (page, context, baseURL, gate) => {
    const staging = host === 'staging.ironafs.org';
    const production = host === 'www.ironafs.org';
    const defaultOn = mode === 'opt-out';
    const prefix = production ? 'ironafs' : 'ironafs_nonprod';
    const activeDomain = production ? '.ironafs.org' : host;
    const url = 'http://' + host + ':' + new URL(baseURL).port;
    const active = [prefix + '_ga', prefix + '_ga_RZM2LM714L'];
    const exactDomain = '.' + host;
    const oldDomainCookies = [
      { name: '_ga', domain: exactDomain },
      { name: '_ga_RZM2LM714L', domain: '.ironafs.org' },
      { name: 'ironafs_ga_RZM2LM714L', domain: exactDomain },
      { name: 'ironafs_ga_RZM2LM714L', domain: '.ironafs.org' },
    ];
    const seedDomain = cookies => context.addCookies(cookies.map(cookie => ({
      ...cookie, value: 'old-domain', path: '/',
    })));
    const current = () => context.cookies(url);
    const shape = cookies => cookies.map(({ domain, name, value }) => [name, domain, value]).sort();
    const external = gate?.external ?? await watchRequests(page, url, mockTag, { serverPolicy: true });
    const checkActivity = async loads => {
      if (staging) {
        expect(external).toEqual([]);
        expect((await current()).filter(cookie => cookie.name.startsWith('ironafs_nonprod_'))).toEqual([]);
        if (gate) {
          const seeded = oldDomainCookies.map(cookie => ({ ...cookie, value: 'old-domain' }));
          expect(shape((await current()).filter(cookie => cookie.value === 'old-domain'))).toEqual(shape(seeded));
        }
      } else {
        await expect.poll(() => external).toEqual(Array(loads).fill(tagUrl));
      }
    };
    if (staging) await seedDomain(oldDomainCookies);

    const navigate = options => page.goto(url + '/privacy/?policy=' + mode, options);
    const [policy] = await Promise.all([
      page.waitForResponse(url + policyPath),
      gate ? gate.hold(navigate, true) : navigate(),
    ]);
    expect(await policy.serverAddr()).toEqual({ ipAddress: '127.0.0.1', port: Number(new URL(baseURL).port) });
    expect(policy.status()).toBe(200);
    expect(await policy.text()).toBe(JSON.stringify({ mode }));
    await expect(banner(page).locator('[data-analytics-notice-status]')).toHaveText(defaultOn ? consent.defaultOn : consent.notice);
    await expect(policyStatus(page)).toHaveText(defaultOn ? consent.status.defaultOn : consent.status.undecided);
    expect(await savedChoice(page)).toBeNull();
    if (gate) {
      if (defaultOn && !staging) {
        await gate.load('waiting');
        await gate.one();
      } else {
        await gate.load();
        await gate.drain();
      }
    }
    await checkActivity(defaultOn ? 1 : 0);

    await openNotice(page);
    await dialog(page).locator('summary').click();
    await expect(dialog(page).locator('tbody th code')).toHaveText(active);
    await choose(page, consent.allow);
    await expect(policyStatus(page)).toHaveText(consent.status.granted);
    const grant = await savedChoice(page);
    expect(grant).toMatchObject({ value: 'granted', expires: expect.any(Number) });
    if (gate) {
      if (staging) await gate.drain();
      else if (defaultOn) await gate.checkOne();
      else await gate.one();
    }
    await checkActivity(1);
    if (!staging) {
      await expect.poll(async () => shape((await current()).filter(cookie => cookie.value === 'mock')))
        .toEqual(active.map(name => [name, activeDomain, 'mock']).sort());
    }

    if (production) {
      await seedDomain(oldDomainCookies.filter(cookie => cookie.name.startsWith('_ga')));
      await context.addCookies(active.map(name => ({ name, value: 'kept-after-reload', domain: activeDomain, path: '/' })));
    }
    if (gate) await gate.hold(options => page.reload(options));
    else await page.reload();
    await expect(policyStatus(page)).toHaveText(consent.status.granted);
    expect(await savedChoice(page)).toEqual(grant);
    if (gate) {
      if (staging) {
        await gate.load();
        await gate.drain();
      } else {
        await gate.load('waiting');
        await gate.one({ timeout: true });
      }
    }
    await checkActivity(2);
    if (production) {
      await expect.poll(async () => shape(await current()))
        .toEqual(active.map(name => [name, activeDomain, 'kept-after-reload']).sort());
      await seedDomain(oldDomainCookies);
      expect((await current()).some(cookie => cookie.domain === exactDomain && cookie.value === 'old-domain')).toBe(true);
      expect((await current()).some(cookie => cookie.domain === '.ironafs.org' && cookie.value === 'old-domain')).toBe(true);
    } else {
      await context.addCookies(['ironafs_ga', '_ga_other'].map(name => ({ name, value: 'old-host', url })));
    }

    await settings(page).click();
    if (staging) await choose(page, consent.decline);
    else if (gate) {
      await gate.hold(() => Promise.all([page.waitForEvent('domcontentloaded'), choose(page, consent.decline)]));
      await gate.load();
    } else await Promise.all([page.waitForEvent('load'), choose(page, consent.decline)]);
    await expect(policyStatus(page)).toHaveText(consent.status.denied);
    if (gate) await gate.drain();
    expect(await savedChoice(page)).toEqual({ value: 'denied' });
    expect(shape(await current())).toEqual(staging ? shape(oldDomainCookies.map(cookie => ({ ...cookie, value: 'old-domain' }))) : []);
    await checkActivity(2);
  };

  for (const delivery of ['native', 'idle', 'timer']) {
    const native = delivery === 'native';
    test(native ? title : title + ' (' + delivery + ')', { tag: '@analytics-delay' }, async ({ page, context, baseURL }) => {
      const url = 'http://' + host + ':' + new URL(baseURL).port;
      if (native) return visit(page, context, baseURL);
      const gate = await holdAnalytics(page, url, delivery, { serverPolicy: true });
      try {
        await visit(page, context, baseURL, gate);
      } finally {
        await gate.close();
      }
    });
  }
}

for (const [failure, status] of [['403', 403], ['429', 429], ['5xx', 503], ['timeout', undefined]]) {
  test('www policy ' + failure + ' requires a grant and GPC overrides it', async ({ page, baseURL }) => {
    const url = 'http://www.ironafs.org:' + new URL(baseURL).port;
    const external = await watchRequests(page, url, mockTag, { serverPolicy: true });
    const policy = url + policyPath;
    let policyRequests = 0;
    let started;
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    await page.route(policy, async route => {
      policyRequests++;
      if (status === undefined) {
        started = performance.now();
        await delayed;
        await route.fulfill({ json: { mode: 'opt-out' } }).catch(() => {});
      } else {
        await route.fulfill({ status, json: { mode: 'opt-out' } });
      }
    });

    try {
      if (status === undefined) {
        await page.goto(url + '/privacy/', { waitUntil: 'domcontentloaded' });
        await expect(policyStatus(page)).toHaveText(consent.status.pending);
      } else {
        const [response] = await Promise.all([page.waitForResponse(policy), page.goto(url + '/privacy/')]);
        expect(response.status()).toBe(status);
      }
      await expect(policyStatus(page)).toHaveText(consent.status.undecided);
      if (status === undefined) expect(performance.now() - started).toBeGreaterThan(2000);
      expect(await savedChoice(page)).toBeNull();
      expect(external).toEqual([]);

      await openNotice(page);
      await choose(page, consent.allow);
      await expect(policyStatus(page)).toHaveText(consent.status.granted);
      expect(await savedChoice(page)).toMatchObject({ value: 'granted', expires: expect.any(Number) });
      await expect.poll(() => external).toEqual([tagUrl]);

      await page.addInitScript(() => Object.defineProperty(navigator, 'globalPrivacyControl', { value: true }));
      await page.reload();
      await expect(policyStatus(page)).toHaveText(consent.status.gpc);
      await settings(page).click();
      await expect(dialog(page).getByRole('button', { name: consent.allow, exact: true })).toBeDisabled();
      expect(await savedChoice(page)).toEqual({ value: 'denied' });
      expect(policyRequests).toBe(1);
      expect(external).toEqual([tagUrl]);
    } finally {
      release();
    }
  });
}
