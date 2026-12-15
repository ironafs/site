import { expect, test } from '@playwright/test';
import { consent } from '../../src/content/privacy.ts';
import { mockTag } from '../fixtures/analytics.mjs';
import { banner, choose, dialog, openNotice, settings, tagUrl, watchRequests } from './analytics.mjs';

for (const [host, prefix, activeDomain] of [
  ['staging.ironafs.org', 'ironafs_nonprod', 'staging.ironafs.org'],
  ['www.ironafs.org', 'ironafs', '.ironafs.org'],
]) {
  test(host + ' discloses, scopes and clears analytics cookies according to its plan', async ({ page, context, baseURL }) => {
    const production = host === 'www.ironafs.org';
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
    const external = await watchRequests(page, url, mockTag);
    if (!production) await seedDomain(oldDomainCookies);

    await page.goto(url + '/privacy/');
    await expect(banner(page)).toContainText(consent.notice);
    await openNotice(page);
    await dialog(page).locator('summary').click();
    await expect(dialog(page).locator('tbody th code')).toHaveText(active);
    expect(external).toEqual([]);
    await choose(page, consent.allow);
    await expect.poll(async () => shape((await current()).filter(cookie => cookie.value === 'mock')))
      .toEqual(active.map(name => [name, activeDomain, 'mock']).sort());

    if (production) {
      // A saved grant leaves the active cookies alone and strips the two exact legacy names.
      await seedDomain(oldDomainCookies.filter(cookie => cookie.name.startsWith('_ga')));
      await context.addCookies(active.map(name => ({ name, value: 'kept-after-reload', domain: activeDomain, path: '/' })));
      await page.reload();
      await expect.poll(() => external).toEqual([tagUrl, tagUrl]);
      await expect.poll(async () => shape(await current()))
        .toEqual(active.map(name => [name, activeDomain, 'kept-after-reload']).sort());
      await seedDomain(oldDomainCookies);
      expect((await current()).some(cookie => cookie.domain === exactDomain && cookie.value === 'old-domain')).toBe(true);
      expect((await current()).some(cookie => cookie.domain === '.ironafs.org' && cookie.value === 'old-domain')).toBe(true);
    } else {
      await context.addCookies(['ironafs_ga', '_ga_other'].map(name => ({ name, value: 'old-host', url })));
      expect(shape((await current()).filter(cookie => cookie.value === 'old-domain')))
        .toEqual(shape(oldDomainCookies.map(cookie => ({ ...cookie, value: 'old-domain' }))));
    }

    await settings(page).click();
    await Promise.all([page.waitForEvent('load'), choose(page, consent.decline)]);
    await expect(page.locator('main [data-analytics-status]')).toHaveText(consent.status.denied);
    expect(shape(await current())).toEqual(production ? [] : shape(oldDomainCookies.map(cookie => ({ ...cookie, value: 'old-domain' }))));
    expect(external).toEqual(production ? [tagUrl, tagUrl] : [tagUrl]);
  });
}
