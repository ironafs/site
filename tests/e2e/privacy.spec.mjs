import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readFile } from 'node:fs/promises';
import { consent, privacy } from '../../src/content/privacy.ts';
import { analyticsCookieNames, choiceKey, cookieDays, grantDays, legacyCookieNames, measurementId, noticeKey, nonProductionPrefix } from '../../src/data/analytics.ts';
import { policyPath } from '../../src/hosting/policy.mjs';
import { delayedTag, mockTag, probePath } from '../fixtures/analytics.mjs';
import { banner, choose, dialog, holdAnalytics, openNotice, policyStatus, savedChoice, settings, tagUrl, watchRequests } from './analytics.mjs';
import { mockVisibility, returnVisit } from './util.mjs';

for (const [width, height] of [[390, 844], [360, 740], [430, 900], [1440, 900], [1728, 1000]]) {
  test(`notice stays at the viewport bottom and clears the footer at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    const notice = page.locator('[data-analytics-banner]');
    await expect(notice).toBeVisible();
    for (const atEnd of [false, true]) {
      if (atEnd) await page.evaluate(() => scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
      await expect.poll(() => notice.evaluate(el => ({ position: getComputedStyle(el).position, bottom: Math.round(el.getBoundingClientRect().bottom) })))
        .toEqual({ position: 'fixed', bottom: height });
    }
    const lastLink = page.locator('#site-footer a').last();
    await expect(lastLink).toBeInViewport();
    const boxes = await Promise.all([lastLink.boundingBox(), notice.boundingBox()]);
    expect(boxes[0].y + boxes[0].height).toBeLessThanOrEqual(boxes[1].y + 1);
    await expect(page.locator('html')).toHaveClass(/analytics-notice-visible/);
  });
}

const analyticsOrigins = ['https://www.googletagmanager.com', 'https://www.google-analytics.com', 'https://region1.google-analytics.com'];
const localCookieNames = legacyCookieNames.map(name => nonProductionPrefix + name);
const grantLifetime = grantDays * 86400000;
// The notice's reveal (privacy.css) has played to its end: its steps are animations with delays, so on a busy main
// thread (the hero's scene compiling on software GL) they finish later than any fixed timeout would allow. The
// cookie's slow rusting loops for ever: only the animations that end are waited for.
const revealed = notice => notice.evaluate(el => Promise.all(el.getAnimations({ subtree: true })
  .filter(animation => animation.effect.getComputedTiming().endTime !== Infinity)
  .map(animation => animation.finished)));

test('fresh pages make no requests outside the site and Decline persists', async ({ page, baseURL }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const external = await watchRequests(page, baseURL);
  await page.goto('/');
  await expect(banner(page)).toBeVisible();
  expect(external).toEqual([]);
  await page.goto('/privacy/');
  await openNotice(page);
  await choose(page, consent.decline);
  expect(await savedChoice(page)).toEqual({ value: 'denied' });
  await page.goto('/trademarks');
  await expect(banner(page)).toBeHidden();
  await expect(settings(page)).toBeVisible();
  expect(external).toEqual([]);
  expect(await page.evaluate(() => document.cookie)).not.toMatch(/(?:^|;\s*)_ga(?:=|_)/);
});

test('opening or closing preferences does not consent and focus returns', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  await expect(banner(page).getByRole('button')).toHaveCount(4);
  const manage = await openNotice(page);
  const close = dialog(page).getByRole('button', { name: consent.closePreferences });
  const save = dialog(page).getByRole('button', { name: consent.save, exact: true });
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(save).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toBeHidden();
  await expect(manage).toBeFocused();
  expect(await savedChoice(page)).toBeNull();
  expect(external).toEqual([]);
});

test('Close dismisses the notice for this tab without saving a choice', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  await banner(page).getByRole('button', { name: consent.closeNotice }).click();
  await expect(banner(page)).toBeHidden();
  expect(await page.evaluate(key => sessionStorage.getItem(key), noticeKey)).toBe('1');
  await page.reload();
  await expect(banner(page)).toBeHidden();
  await settings(page).click();
  await expect(dialog(page).getByRole('switch')).not.toBeChecked();
  expect(await savedChoice(page)).toBeNull();
  expect(external).toEqual([]);
});

test('the switch applies on Save choices and closing discards edits', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  await openNotice(page);
  const toggle = dialog(page).getByRole('switch');
  await toggle.check();
  await choose(page, consent.closePreferences);
  expect(await savedChoice(page)).toBeNull();
  expect(external).toEqual([]);
  await openNotice(page);
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await choose(page, consent.save);
  await expect.poll(() => external).toEqual([tagUrl]);
  await settings(page).click();
  await expect(toggle).toBeChecked();
  await choose(page, consent.closePreferences);
  expect((await savedChoice(page)).value).toBe('granted');
  expect(external).toEqual([tagUrl]);
});

test('the backdrop closes on a click while a drag from inside preserves edits', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  const manage = await openNotice(page);
  const box = await dialog(page).boundingBox();
  const toggle = dialog(page).getByRole('switch');
  await toggle.check();
  await page.mouse.move(box.x + box.width / 2, box.y + 5);
  await page.mouse.down();
  await page.mouse.move(1, 1);
  await page.mouse.up();
  await expect(dialog(page)).toBeVisible();
  await expect(toggle).toBeChecked();
  await page.mouse.click(1, 1);
  await expect(dialog(page)).toBeHidden();
  await expect(manage).toBeFocused();
  expect(await savedChoice(page)).toBeNull();
  expect(external).toEqual([]);
});

test('notice and policy describe the choices, events and cookie lifetimes', async ({ page, baseURL }) => {
  await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  await expect(banner(page)).toContainText(consent.notice);
  await expect(page.locator('main')).toContainText(privacy.analytics.paragraphs[0]);
  await expect(page.locator('main time')).toHaveAttribute('datetime', privacy.reviewDate);
  await expect(page.locator('main code')).toHaveText('keys off');
  await openNotice(page);
  await expect(dialog(page)).toContainText(consent.purpose);
  await dialog(page).locator('summary').click();
  for (const name of localCookieNames) {
    await expect(dialog(page).getByRole('row', { name: `${name} ${consent.cookieTable.lifetime}` })).toBeVisible();
  }
  const policyLink = dialog(page).getByRole('link', { name: consent.policyLink });
  await expect(policyLink).toHaveAttribute('href', '/privacy/#analytics');
  await policyLink.click();
  await expect(dialog(page)).toBeHidden();
  await expect(page.locator('#analytics')).toBeFocused();
});

test('Allow queues cleaned page fields before starting the configured GA stream with ads denied', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/?example=private-value#private-fragment');
  await openNotice(page);
  expect(external).toEqual([]);
  await choose(page, consent.allow);
  await expect.poll(() => external).toEqual([tagUrl]);
  expect(external.every(url => analyticsOrigins.includes(new URL(url).origin))).toBe(true);
  const commands = await page.evaluate(() => window.dataLayer.map(args => Array.from(args)));
  const cookieSettings = { cookie_expires: cookieDays * 86400, cookie_update: false, cookie_path: '/', cookie_prefix: nonProductionPrefix, cookie_domain: 'none' };
  expect(commands).toEqual([
    ['set', { page_location: baseURL + '/privacy/', page_referrer: '', ...cookieSettings }],
    ['consent', 'default', { analytics_storage: 'denied', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' }],
    ['consent', 'update', { analytics_storage: 'granted' }],
    ['js', expect.any(Date)],
    ['config', measurementId, {
      allow_google_signals: false, allow_ad_personalization_signals: false, ...cookieSettings,
    }],
  ]);
  expect(JSON.stringify(commands)).not.toMatch(/private-value|private-fragment/);
  const choice = await savedChoice(page);
  const remaining = choice.expires - await page.evaluate(() => Date.now());
  expect(choice.value).toBe('granted');
  expect(remaining).toBeLessThanOrEqual(grantLifetime - 60000);
  expect(remaining).toBeGreaterThan(grantLifetime - 120000);
  await page.reload();
  await expect.poll(() => external).toEqual([tagUrl, tagUrl]);
  await expect(banner(page)).toBeHidden();
});

for (const choice of ['granted', 'denied', 'undecided', 'gpc']) {
  test(`startup removes legacy cookies while ${choice}`, async ({ page, context, baseURL }) => {
    const external = await watchRequests(page, baseURL);
    const existing = choice === 'granted' ? [...localCookieNames, ...analyticsCookieNames, 'unrelated'] : ['unrelated'];
    await context.addCookies([...legacyCookieNames, ...localCookieNames, ...analyticsCookieNames, 'unrelated'].map(name => ({
      name, value: 'test', url: baseURL,
      expires: Math.floor(Date.now() / 1000) + (legacyCookieNames.includes(name) ? 390 : 29) * 86400,
    })));
    await page.addInitScript(({ choice, choiceKey }) => {
      if (choice === 'gpc') Object.defineProperty(navigator, 'globalPrivacyControl', { value: true });
      if (choice !== 'undecided') {
        const value = choice === 'denied' ? 'denied' : 'granted';
        localStorage.setItem(choiceKey, JSON.stringify({ value, expires: Date.now() + 86400000 }));
      }
    }, { choice, choiceKey });
    await page.goto('/privacy/');
    const names = async () => (await context.cookies(baseURL)).map(cookie => cookie.name).sort();
    await expect.poll(names).toEqual(existing.sort());
    if (choice === 'granted') {
      await expect.poll(() => external).toEqual([tagUrl]);
      await page.reload();
      await expect.poll(() => external).toEqual([tagUrl, tagUrl]);
      await expect.poll(names).toEqual(existing);
    } else {
      expect(external).toEqual([]);
    }
  });
}

test('withdrawing removes GA cookies and unloads the tag', async ({ page, context, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  await openNotice(page);
  await choose(page, consent.allow);
  await expect.poll(() => external).toEqual([tagUrl]);
  await context.addCookies([...legacyCookieNames, ...localCookieNames, ...analyticsCookieNames, 'unrelated'].map(name => ({ name, value: 'test', url: baseURL })));
  await settings(page).click();
  await Promise.all([page.waitForEvent('load'), choose(page, consent.decline)]);
  expect(external).toEqual([tagUrl]);
  await expect(page.locator('script[src*="googletagmanager"]')).toHaveCount(0);
  expect((await context.cookies()).map(cookie => cookie.name)).toEqual(['unrelated']);
  await expect(policyStatus(page)).toHaveText(consent.status.denied);
});

test('a denial in another tab stops a previously allowed page', async ({ page, context, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  await openNotice(page);
  await choose(page, consent.allow);
  await expect.poll(() => external).toEqual([tagUrl]);
  const other = await context.newPage();
  const otherExternal = await watchRequests(other, baseURL);
  await other.goto('/privacy/');
  await expect.poll(() => otherExternal).toEqual([tagUrl]);
  await settings(other).click();
  await Promise.all([page.waitForEvent('load'), other.waitForEvent('load'), choose(other, consent.decline)]);
  await expect(policyStatus(page)).toHaveText(consent.status.denied);
  await expect(page.locator('script[src*="googletagmanager"]')).toHaveCount(0);
  expect(external).toEqual([tagUrl]);
});

test('expired permission asks again, and unrecognized choices stay off', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.addInitScript(key => localStorage.setItem(key, location.search ? '{invalid' : '{"value":"granted","expires":1}'), choiceKey);
  for (const path of ['/privacy/', '/privacy/?invalid']) {
    await page.goto(path);
    await expect(banner(page)).toBeVisible();
    expect(external).toEqual([]);
  }
});

test('Global Privacy Control overrides a grant and saves a denial when the signal disappears', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.addInitScript(key => {
    if (!location.search) return;
    Object.defineProperty(navigator, 'globalPrivacyControl', { value: true });
    localStorage.setItem(key, JSON.stringify({ value: 'granted', expires: Date.now() + 86400000 }));
  }, choiceKey);
  await page.goto('/privacy/?gpc');
  await expect(policyStatus(page)).toHaveText(consent.status.gpc);
  await expect(banner(page)).toBeHidden();
  await settings(page).click();
  await expect(dialog(page).getByRole('button', { name: consent.allow, exact: true })).toBeDisabled();
  await expect(dialog(page).getByRole('button', { name: consent.decline, exact: true })).toBeDisabled();
  await expect(dialog(page).getByRole('switch')).toBeDisabled();
  expect(await savedChoice(page)).toEqual({ value: 'denied' });
  await page.goto('/privacy/');
  await expect(policyStatus(page)).toHaveText(consent.status.denied);
  expect(external).toEqual([]);
});

test('without a configured ID the controls stay hidden and analytics stays inactive', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.route('**/privacy/', async route => {
    const html = await readFile(new URL('../../dist/privacy/index.html', import.meta.url), 'utf8');
    await route.fulfill({ contentType: 'text/html', body: html.replace(/ data-measurement-id="[^"]+"/, '') });
  });
  await page.goto('/privacy/');
  await expect(policyStatus(page)).toHaveText(consent.status.inactive);
  await expect(banner(page)).toBeHidden();
  await expect(settings(page)).toBeHidden();
  expect(external).toEqual([]);
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('the policy is readable and consent controls stay out of the tab order', async ({ page, baseURL }) => {
    const external = await watchRequests(page, baseURL);
    await page.goto('/privacy/');
    await expect(page.getByRole('heading', { name: privacy.title, level: 1 })).toBeVisible();
    await expect(page.locator('#analytics')).toBeVisible();
    await expect(banner(page)).toBeHidden();
    await expect(settings(page)).toBeHidden();
    expect(external).toEqual([]);
  });
});

for (const scheme of ['light', 'dark']) {
  test(`privacy and its modal pass axe at phone and desktop sizes in ${scheme}`, async ({ page, baseURL }) => {
    await watchRequests(page, baseURL);
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/privacy/');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      await openNotice(page);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    }
  });
}

test('notice, footer and preference controls stay usable on short and enlarged screens', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  for (const [width, height] of [[390, 844], [844, 390], [180, 640]]) {
    await page.setViewportSize({ width, height });
    await settings(page).scrollIntoViewIfNeeded();
    await settings(page).click();
    const modal = dialog(page);
    await expect(modal.getByRole('switch')).toBeVisible();
    await expect(modal.getByRole('button', { name: consent.save })).toBeVisible();
    await expect.poll(() => modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await choose(page, consent.closePreferences);
    await expect(settings(page)).toBeFocused();
  }
  expect(external).toEqual([]);
});

test('footer settings appear with site policies and open preferences', async ({ page }) => {
  await page.goto('/');
  await expect(settings(page)).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Site policies' }).getByRole('button', { name: consent.settings })).toBeVisible();
  await settings(page).click();
  await expect(dialog(page)).toBeVisible();
});


test('regional default waits for the policy and direct opt-out persists', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  let answer;
  const waiting = new Promise(resolve => { answer = resolve; });
  await page.route('**/privacy/analytics-policy', async route => {
    await waiting;
    await route.fulfill({ json: { mode: 'opt-out' } });
  });
  await page.goto('/privacy/', { waitUntil: 'domcontentloaded' });
  await expect(banner(page)).toContainText(consent.pending);
  expect(external).toEqual([]);
  answer();
  await expect.poll(() => external).toEqual([tagUrl]);
  await expect(banner(page)).toContainText(consent.defaultOn);
  await banner(page).getByRole('button', { name: consent.decline }).click();
  await expect(banner(page)).toContainText('Analytics is off.');
  expect(await savedChoice(page)).toEqual({ value: 'denied' });
});

test('policy failure stays opt-in and direct choices are equally available', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.route('**/privacy/analytics-policy', route => route.abort());
  await page.goto('/privacy/');
  await expect(banner(page)).toContainText(consent.notice);
  await expect(banner(page).getByRole('button', { name: consent.allow })).toBeVisible();
  await banner(page).getByRole('button', { name: consent.decline }).click();
  // the acknowledgement is in the notice, hidden, from the start: it must be shown, and the choice saved
  await expect(banner(page).locator('[data-analytics-noted]')).toBeVisible();
  await expect(banner(page).locator('[data-analytics-noted]')).toHaveText('Analytics is off.');
  expect(await savedChoice(page)).toEqual({ value: 'denied' });
  expect(external).toEqual([]);
});

for (const [label, response] of [
  ['rate limiting', { status: 429, json: { mode: 'opt-out' } }],
  ['the wrong media type', { contentType: 'text/application/json', body: '{"mode":"opt-out"}' }],
  ['an extra key', { json: { mode: 'opt-out', extra: true } }],
  ['duplicate mode members', { contentType: 'application/json', body: '{"mode":"opt-in","mode":"opt-out"}' }],
  ['JSON whitespace', { contentType: 'application/json', body: '{"mode": "opt-out"}' }],
]) {
  test('the policy stays off for ' + label, async ({ page, baseURL }) => {
    const external = await watchRequests(page, baseURL);
    await page.route('**/privacy/analytics-policy', route => route.fulfill(response));
    await page.goto('/privacy/');
    await expect(policyStatus(page)).toHaveText(consent.status.undecided);
    expect(external).toEqual([]);
    await openNotice(page);
    await choose(page, consent.allow);
    await expect.poll(() => external).toEqual([tagUrl]);
  });
}

test('a redirected policy fails closed without requesting the target', async ({ page, request, baseURL }) => {
  const external = await watchRequests(page, baseURL, undefined, { serverPolicy: true });
  const url = `${baseURL}/privacy/?policy=redirect`;
  const redirect = await request.get('/privacy/analytics-policy', { headers: { Referer: url }, maxRedirects: 0 });
  expect(redirect.status()).toBe(307);
  expect(redirect.headers().location).toBe('/privacy/policy-target');
  let calls = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/privacy/policy-target') calls++;
  });
  const [policyRequest] = await Promise.all([
    page.waitForRequest('**/privacy/analytics-policy'),
    page.goto(url),
  ]);
  expect(await policyRequest.headerValue('referer')).toBe(url);
  await expect(policyStatus(page)).toHaveText(consent.status.undecided);
  expect(calls).toBe(0);
  expect(external).toEqual([]);
});

test('GPC prevents the regional default from loading analytics', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-out' } }));
  await page.addInitScript(() => Object.defineProperty(navigator, 'globalPrivacyControl', { value: true }));
  await page.goto('/privacy/');
  await expect(policyStatus(page)).toHaveText(consent.status.gpc);
  expect(external).toEqual([]);
  expect(await savedChoice(page)).toEqual({ value: 'denied' });
});

test('notice actions fit and remain equally prominent across widths and themes', async ({ page, baseURL }) => {
  await watchRequests(page, baseURL);
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    for (const width of [390, 1440, 1728]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/privacy/');
      const allow = banner(page).getByRole('button', { name: consent.allow });
      const decline = banner(page).getByRole('button', { name: consent.decline });
      await expect(allow).toBeVisible();
      const [a, d] = await Promise.all([allow.boundingBox(), decline.boundingBox()]);
      expect(a.height).toBeGreaterThanOrEqual(44);
      expect(d.height).toBeGreaterThanOrEqual(44);
      expect(a.height).toBe(d.height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  }
});

for (const width of [360, 390, 430]) {
  test(`compact notice fits and keeps its controls usable at ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 800 });
    await watchRequests(page, baseURL);
    await page.goto('/');
    const notice = banner(page);
    const prompt = notice.locator('.analytics-prompt');
    await expect(prompt).toBeVisible();
    await revealed(notice);
    expect(await prompt.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const controls = notice.locator('button:visible');
    await expect(controls).toHaveCount(4);
    const boxes = await controls.evaluateAll(els => els.map(el => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height, left: r.left, right: r.right };
    }));
    expect(boxes).toHaveLength(4);
    for (const box of boxes) {
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(width);
    }
    expect(boxes[0].width).toBeCloseTo(boxes[1].width, 0);
    expect((await notice.boundingBox()).height).toBeLessThan(240);
  });
}

for (const width of [1440, 1728]) {
  test(`compact desktop privacy notice at ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 1000 });
    await watchRequests(page, baseURL);
    await page.goto('/');
    const notice = banner(page);
    const allow = notice.getByRole('button', { name: consent.allow });
    const decline = notice.getByRole('button', { name: consent.decline });
    await expect(notice).toBeVisible();
    await revealed(notice);
    await expect(allow).toBeVisible();
    await expect(notice.getByRole('button', { name: consent.closeNotice })).toBeVisible();
    expect((await notice.boundingBox()).height).toBeLessThanOrEqual(64);
    const [a, d] = await Promise.all([allow.boundingBox(), decline.boundingBox()]);
    expect(a.width).toBe(d.width);
    expect(a.height).toBe(d.height);
    expect(await allow.evaluate(el => getComputedStyle(el).fontWeight)).toBe(await decline.evaluate(el => getComputedStyle(el).fontWeight));
  });
}

// The notice's sentences are body text: 15 CSS px at least (the site's body-text floor), on phones and desktops.
for (const width of [390, 1440]) {
  test(`the notice's text is at least 15 px at ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 900 });
    await watchRequests(page, baseURL);
    await page.goto('/');
    const sizes = await banner(page).locator('p').evaluateAll(els => els.filter(el => el.getClientRects().length).map(el => parseFloat(getComputedStyle(el).fontSize)));
    expect(sizes.length).toBeGreaterThanOrEqual(2);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
  });
}


test('command choices have equal appearance in normal, hover, focus and active states', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-in' } }));
  await page.goto('/');
  const allow = banner(page).getByRole('button', { name: consent.allow });
  const decline = banner(page).getByRole('button', { name: consent.decline });
  const style = el => el.evaluate(node => { const s = getComputedStyle(node); const cursor = getComputedStyle(node, '::after'); return [s.backgroundImage, s.color, s.borderColor, s.boxShadow, s.transform, s.textDecorationLine, s.outlineColor, s.outlineStyle, s.outlineWidth, cursor.content, cursor.visibility, cursor.animationName]; });
  expect(await style(allow)).toEqual(await style(decline));
  await allow.hover(); const hover = await style(allow);
  await decline.hover(); expect(await style(decline)).toEqual(hover);
  expect(hover[5]).toBe('none');
  expect(hover[10]).toBe('visible');
  expect(hover[11]).toBe('none');
  await page.mouse.down(); const active = await style(decline); await page.mouse.move(0, 0); await page.mouse.up();
  await allow.hover(); await page.mouse.down(); expect(await style(allow)).toEqual(active); await page.mouse.move(0, 0); await page.mouse.up();
  await page.mouse.move(0, 0);
  await allow.focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
  const focus = await style(allow);
  expect(focus[7]).not.toBe('none');
  await page.keyboard.press('Tab'); expect(await style(decline)).toEqual(focus);
});

test('wide desktop notice reveals in order, keeps its size and ends visible', async ({ page }) => {
  test.skip(page.viewportSize().width < 1101, 'wide desktop notice');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-in' } }));
  await page.goto('/');
  const notice = banner(page);
  await expect(notice).toBeVisible();
  const result = await notice.evaluate(el => {
    const nodes = ['.analytics-typed', '.analytics-output', '.analytics-state', '[data-notice-allow]', '[data-notice-decline]', '[data-analytics-settings]', '[data-analytics-dismiss]'].map(selector => el.querySelector(selector));
    const animations = nodes.map(node => node.getAnimations().find(animation => animation.effect.target === node));
    const timing = animations.map(animation => animation.effect.getTiming());
    animations.forEach(animation => { animation.pause(); animation.currentTime = 0; });
    const start = el.getBoundingClientRect().height;
    const hidden = nodes.slice(1).map(node => getComputedStyle(node).visibility);
    animations.forEach(animation => { animation.currentTime = animation.effect.getComputedTiming().endTime; });
    return { timing, start, end: el.getBoundingClientRect().height, hidden, visible: nodes.map(node => [getComputedStyle(node).visibility, getComputedStyle(node).opacity]) };
  });
  expect(result.timing.map(t => t.delay)).toEqual([0, 550, 1150, 1950, 1950, 2950, 2950]);
  expect(result.timing[3]).toEqual(result.timing[4]);
  expect(result.hidden).toEqual(Array(6).fill('hidden'));
  expect(result.visible).toEqual(Array(7).fill(['visible', '1']));
  expect(result.start).toBe(result.end);
});

test('phone and tablet notice controls are visible immediately', async ({ page }) => {
  test.skip(!test.info().project.use.hasTouch, 'compact notice');
  await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-in' } }));
  for (const [width, height] of [[180, 460], [320, 650], [390, 699], [768, 1024], [1024, 768]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    const notice = banner(page);
    await expect(notice).toBeVisible();
    const styles = await notice.evaluate(el => ['.analytics-typed', '.analytics-output', '[data-notice-allow]', '[data-notice-decline]'].map(selector => {
      const style = getComputedStyle(el.querySelector(selector));
      return [style.animationName, style.visibility, style.opacity];
    }));
    expect(styles).toEqual(Array(4).fill(['none', 'visible', '1']));
    expect(await notice.locator('[data-analytics-settings]').evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    })).toBe(1);
    expect(await notice.evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }
});

test('reduced motion shows every notice element without animation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-in' } }));
  await page.goto('/');
  const styles = await banner(page).evaluate(el => ['.analytics-typed', '.analytics-output', '.analytics-state', '[data-notice-allow]', '[data-notice-decline]', '[data-analytics-settings]', '[data-analytics-dismiss]'].map(selector => {
    const s = getComputedStyle(el.querySelector(selector)); return [s.animationName, s.visibility, s.opacity];
  }));
  expect(styles).toEqual(Array(7).fill(['none', 'visible', '1']));
});

test('allow echoes its state then closes; reduced motion leaves the prompt static', async ({ page, baseURL }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const external = await watchRequests(page, baseURL);
  await page.goto('/');
  await expect(banner(page)).toContainText(consent.notice);
  expect(await banner(page).locator('.analytics-prompt').evaluate(el => getComputedStyle(el).animationName)).toBe('none');
  await banner(page).getByRole('button', { name: consent.allow }).click();
  await expect(banner(page).locator('[data-analytics-noted]')).toHaveText(consent.enabled);
  await expect.poll(() => external).toEqual([tagUrl]);
  await expect(banner(page)).toBeHidden();
});

test('notice controls remain visible when animations are cancelled', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-in' } }));
  await page.goto('/');
  const notice = page.locator('[data-analytics-banner]');
  await expect(notice).toBeVisible();
  await revealed(notice);
  await expect(notice.getByRole('button')).toHaveCount(4);
  await notice.evaluate(el => el.getAnimations({ subtree: true }).forEach(animation => animation.cancel()));
  for (const name of [consent.allow, consent.decline, consent.manage, consent.closeNotice]) {
    await expect(notice.getByRole('button', { name })).toBeVisible();
  }
  await notice.getByRole('button', { name: consent.decline }).click();
  // the acknowledgement is in the notice, hidden, from the start: it must be shown, and the choice saved
  await expect(notice.locator('[data-analytics-noted]')).toBeVisible();
  await expect(notice.locator('[data-analytics-noted]')).toHaveText('Analytics is off.');
  expect(await savedChoice(page)).toEqual({ value: 'denied' });
});

const blockStorage = () => {
  window.__nativeLocalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
  for (const name of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(window, name, { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
  }
};

test('Decline with storage blocked disables the US default in place instead of reloading into it', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-out' } }));
  let loads = 0;
  page.on('load', () => { loads += 1; });
  await page.goto('/privacy/');
  await expect.poll(() => external).toEqual([tagUrl]);
  await expect(banner(page)).toContainText(consent.defaultOn);
  await page.evaluate(blockStorage);
  await page.evaluate(() => { window.__sameDocument = true; });
  await banner(page).getByRole('button', { name: consent.decline }).click();
  await expect(banner(page)).toContainText('Analytics is off.');
  // The acknowledgement's reload delay is 1 s.
  await page.waitForTimeout(2500);
  expect(loads).toBe(1);
  expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
  expect(external).toEqual([tagUrl]);
  await expect(page.locator('script[src*="googletagmanager"]')).toHaveCount(0);
  expect(await page.evaluate(id => window[`ga-disable-${id}`], measurementId)).toBe(true);
  const commands = await page.evaluate(() => window.dataLayer.map(args => Array.from(args)));
  expect(commands.at(-1)).toEqual(['consent', 'update', { analytics_storage: 'denied' }]);
  await expect(policyStatus(page)).toHaveText(consent.status.denied);
});

test('a policy request that hangs leaves analytics off after 3 s and a late opt-out is ignored', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  let answer;
  const late = new Promise(resolve => { answer = resolve; });
  await page.route('**/privacy/analytics-policy', async route => {
    await late;
    await route.fulfill({ json: { mode: 'opt-out' } }).catch(() => {});
  });
  await page.goto('/privacy/', { waitUntil: 'domcontentloaded' });
  const start = Date.now();
  await expect(banner(page)).toContainText(consent.pending);
  await expect(banner(page)).toContainText(consent.notice, { timeout: 4500 });
  expect(Date.now() - start).toBeGreaterThan(2000);
  await expect(policyStatus(page)).toHaveText(consent.status.undecided);
  answer();
  await page.waitForTimeout(1000);
  expect(external).toEqual([]);
  await expect(policyStatus(page)).toHaveText(consent.status.undecided);
});

test('the switch shows the saved choice and Save without a change keeps it', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.goto('/privacy/');
  await openNotice(page);
  await choose(page, consent.allow);
  await expect.poll(() => external).toEqual([tagUrl]);
  const saved = await savedChoice(page);
  await settings(page).click();
  await expect(dialog(page).getByRole('switch')).toBeChecked();
  await choose(page, consent.save);
  await expect(dialog(page)).toBeHidden();
  expect(await savedChoice(page)).toEqual(saved);
  expect(external).toEqual([tagUrl]);
});

test('under the US default the switch shows analytics on and Save without a change saves nothing', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL);
  await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-out' } }));
  await page.goto('/privacy/');
  await expect.poll(() => external).toEqual([tagUrl]);
  await settings(page).click();
  await expect(dialog(page).getByRole('switch')).toBeChecked();
  await choose(page, consent.save);
  await expect(dialog(page)).toBeHidden();
  expect(await savedChoice(page)).toBeNull();
});

const pairStyle = el => el.evaluate(node => {
  const s = getComputedStyle(node);
  const r = node.getBoundingClientRect();
  return { style: [s.backgroundImage, s.backgroundColor, s.color, s.borderColor, s.borderStyle, s.borderWidth, s.boxShadow, s.fontWeight, s.fontSize, s.opacity], width: Math.round(r.width), height: Math.round(r.height), top: Math.round(r.top), bottom: r.bottom };
});

for (const width of [320, 390, 1440]) {
  test(`preferences show Decline and Allow as one equal pair with Save on its own row at ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await watchRequests(page, baseURL);
    await page.goto('/privacy/');
    await openNotice(page);
    const button = name => dialog(page).getByRole('button', { name, exact: true });
    const [d, a, s] = await Promise.all([consent.decline, consent.allow, consent.save].map(name => pairStyle(button(name))));
    expect(a.style).toEqual(d.style);
    expect([a.width, a.height, a.top]).toEqual([d.width, d.height, d.top]);
    expect(a.height).toBeGreaterThanOrEqual(44);
    expect(s.top).toBeGreaterThanOrEqual(d.bottom);
    expect(await dialog(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

test('under GPC the preferences show both choices locked in the same way', async ({ page, baseURL }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await watchRequests(page, baseURL);
  await page.addInitScript(() => Object.defineProperty(navigator, 'globalPrivacyControl', { value: true }));
  await page.goto('/privacy/');
  await settings(page).click();
  const button = name => dialog(page).getByRole('button', { name, exact: true });
  await expect(button(consent.decline)).toBeDisabled();
  await expect(button(consent.allow)).toBeDisabled();
  await button(consent.allow).hover({ force: true });
  const [d, a] = await Promise.all([pairStyle(button(consent.decline)), pairStyle(button(consent.allow))]);
  expect(a).toEqual(d);
});

const statusIs = (page, key) => expect(policyStatus(page)).toHaveText(consent.status[key]);
const noticeChoice = (page, name) => banner(page).getByRole('button', { name, exact: true }).click();
const noted = page => banner(page).locator('[data-analytics-noted]');
const visible = page => page.evaluate(() => { window.__hide(true); window.__hide(false); });
const transition = (page, type, persisted) => page.evaluate(({ type, persisted }) => {
  window.dispatchEvent(new PageTransitionEvent(type, { persisted }));
}, { type, persisted });
const hide = (page, persisted = true) => transition(page, 'pagehide', persisted);
const restore = page => transition(page, 'pageshow', true);
const preferences = async (page, choice) => {
  await settings(page).click();
  await choose(page, choice);
};

const denial = { value: 'denied' };
const grant = () => ({ value: 'granted', expires: Date.now() + 86400000 });
const change = (page, value) => page.evaluate(({ key, value }) => {
  if (value === 'clear') localStorage.clear();
  else if (value === 'remove') localStorage.removeItem(key);
  else {
    // Another tab's write is independent of this page's failures and write log.
    const setItem = window.__nativeSetItem ?? Storage.prototype.setItem;
    setItem.call(localStorage, key, JSON.stringify(value));
  }
}, { key: choiceKey, value });
const storageEvent = (page, value) => page.evaluate(({ key, value }) => {
  window.dispatchEvent(new StorageEvent('storage', {
    storageArea: localStorage, key: value === 'clear' ? null : key,
    newValue: value === 'clear' ? null : JSON.stringify(value),
  }));
}, { key: choiceKey, value });

// Change the contents without notifying the document until the test delivers
// the event. Only the choice key is affected by a read or write failure.
async function prepareChoices(page, initial, blocked, { expires, failRemovals = false } = {}) {
  if (blocked === 'getter') await page.addInitScript(blockStorage);
  await page.addInitScript(({ key, initial, blocked, expires, failRemovals }) => {
    const state = window.__choices = {
      gpc: initial === 'gpc', reads: blocked === 'reads' ? 'blocked' : 'ok',
      failedReads: 0, failWrites: false, writes: [], events: 0,
    };
    Object.defineProperty(navigator, 'globalPrivacyControl', { get: () => state.gpc });
    if (initial === 'saved' && !localStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify({ value: 'granted', expires: Date.now() + 10000 }));
    }
    if (initial === 'denied') localStorage.setItem(key, JSON.stringify({ value: 'denied' }));
    if (expires !== undefined) {
      localStorage.setItem(key, JSON.stringify({ value: 'granted', expires }));
    }
    const { getItem, setItem, removeItem } = Storage.prototype;
    window.__nativeSetItem = setItem;
    Storage.prototype.getItem = function (name) {
      if (name === key && state.reads !== 'ok') {
        state.failedReads++;
        if (state.reads === 'once') state.reads = 'ok';
        throw new DOMException('blocked', 'SecurityError');
      }
      return getItem.call(this, name);
    };
    Storage.prototype.setItem = function (name, value) {
      if (name === key) {
        state.writes.push(value);
        if (state.failWrites) throw new DOMException('blocked', 'QuotaExceededError');
      }
      return setItem.call(this, name, value);
    };
    if (failRemovals) Storage.prototype.removeItem = function (name) {
      if (name === key) throw new DOMException('blocked', 'SecurityError');
      return removeItem.call(this, name);
    };
    window.addEventListener('storage', event => {
      if (event.key === key || event.key === null) state.events++;
    });
  }, { key: choiceKey, initial, blocked, expires, failRemovals });
}
const writes = page => page.evaluate(() => window.__choices.writes);
const storageMode = (page, options) => page.evaluate(options => Object.assign(window.__choices, options), options);

async function otherTab(page, value, { reload = false } = {}) {
  const other = await page.context().newPage();
  try {
    const { origin } = new URL(page.url());
    const external = await watchRequests(other, origin, mockTag);
    // The writer shares storage but must not set analytics cookies of its own.
    await other.goto(origin + '/robots.txt');
    const events = await page.evaluate(() => window.__choices.events);
    await change(other, value);
    if (!reload) await expect.poll(() => page.evaluate(() => window.__choices.events)).toBe(events + 1);
    expect(external).toEqual([]);
  } finally {
    await other.close();
  }
}

const privatePath = '/privacy/?example=private-value#private-fragment';
function analyticsTest(title, { initial = 'saved', blocked, expiry, failRemovals, respond, redirect, timeout, emptyReferrer = false, opaqueReferrer }, run) {
  for (const delivery of ['idle', 'timer']) {
    test(title + ' (' + delivery + ')', async ({ page, baseURL, browserName }) => {
      // The server supplies a real redirect. WebKit cannot fulfill a route with a 307.
      const gate = await holdAnalytics(page, baseURL, delivery, {
        serverPolicy: redirect, webkitRedirect: redirect && browserName === 'webkit',
      });
      let pending;
      try {
        await mockVisibility(page);
        const expires = expiry === undefined ? undefined : await page.evaluate(() => Date.now()) + expiry;
        await prepareChoices(page, initial, blocked, { expires, failRemovals });
        if (initial === 'pending') {
          await page.route('**' + policyPath, route => { pending = route; });
          // Keep a held answer pending until the test delivers it.
          if (!timeout) await page.addInitScript(() => { AbortSignal.timeout = () => new AbortController().signal; });
        }
        if (initial === 'US') await page.route('**' + policyPath, route => route.fulfill({ json: { mode: 'opt-out' } }));
        if (respond) await page.route('**' + policyPath, respond);
        // Native AbortSignal timeouts run outside the page clock. Drive the
        // supplied delay on that clock while the request itself stays pending.
        if (timeout) await page.addInitScript(() => {
          AbortSignal.timeout = ms => {
            const controller = new AbortController();
            setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms);
            return controller.signal;
          };
        });
        const policy = !blocked && !['saved', 'denied', 'gpc'].includes(initial);
        if (opaqueReferrer) {
          await page.addInitScript(value => Object.defineProperty(document, 'referrer', { value }), opaqueReferrer);
        }
        const referer = emptyReferrer ? undefined : baseURL + '/private-source/?example=private-value';
        const path = redirect ? '/privacy/?policy=redirect' : privatePath;
        await gate.hold(options => page.goto(path, { ...options, referer }), policy);
        expect(await page.evaluate(() => document.referrer)).toBe(opaqueReferrer ?? referer ?? '');
        const status = blocked ? 'unreadable' : { saved: 'granted', US: 'defaultOn', 'opt-in': 'undecided' }[initial] ?? initial;
        await statusIs(page, status);
        if (initial === 'pending') {
          await expect(banner(page)).toContainText(consent.pending);
          await expect.poll(() => !!pending).toBe(true);
        }
        const answer = async mode => {
          // A saved choice can mask the answer. Wait for the policy refresh
          // even when it writes the same status again.
          await policyStatus(page).evaluate(node => {
            window.__answered = false;
            const observer = new MutationObserver(() => { window.__answered = true; observer.disconnect(); });
            observer.observe(node, { childList: true });
          });
          await pending.fulfill({ json: { mode } });
          pending = undefined;
          await expect.poll(() => page.evaluate(() => window.__answered)).toBe(true);
        };
        await gate.zero();
        await run(page, gate, answer);
        gate.attempts();
      } finally {
        await pending?.abort().catch(() => {});
        await gate.close();
      }
    });
  }
}

for (const when of ['before load', 'after load']) {
  analyticsTest('US answer ' + when, { initial: 'pending' }, async (page, gate, answer) => {
    if (when === 'after load') await gate.load();
    await answer('opt-out');
    await statusIs(page, 'defaultOn');
    await expect(banner(page)).toContainText(consent.defaultOn);
    expect(await savedChoice(page)).toBeNull();
    if (when === 'before load') await gate.load('waiting');
    await gate.one({ timeout: when === 'after load' });
  });

  analyticsTest('Allow ' + when, { initial: 'opt-in' }, async (page, gate) => {
    if (when === 'after load') await gate.load();
    await noticeChoice(page, consent.allow);
    expect(await savedChoice(page)).toMatchObject({ value: 'granted', expires: expect.any(Number) });
    await expect(noted(page)).toBeVisible();
    await expect(noted(page)).toHaveText(consent.enabled);
    await statusIs(page, 'granted');
    if (when === 'before load') await gate.load('waiting');
    await gate.zero('waiting');
    await page.clock.fastForward(1000);
    await expect(banner(page)).toBeHidden();
    await visible(page);
    await preferences(page, consent.save);
    await gate.one({ timeout: when === 'before load' });
  });
}

for (const blocked of ['getter', 'reads']) {
  for (const initial of ['US', 'opt-in']) {
    analyticsTest('no regional check with blocked ' + blocked + ' at open (' + initial + ')',
      { initial, blocked }, async (page, gate) => {
        await expect(noticeStatus(page)).toHaveText(consent.notice);
        await expect(banner(page)).toBeVisible();
        for (const name of [consent.allow, consent.decline]) {
          await expect(banner(page).getByRole('button', { name, exact: true })).toBeVisible();
        }
        await openNotice(page);
        await expect(dialog(page).locator('#analytics-state')).toHaveText(consent.status.unreadable);
        await expect(dialog(page).getByRole('switch')).not.toBeChecked();
        await gate.load();
        await gate.drain();
        expect(await page.context().cookies(page.url())).toEqual([]);
      });
  }
}

analyticsTest('the US default stays off on a refusal reload with a blocked getter',
  { initial: 'US' }, async (page, gate) => {
    await gate.load('waiting');
    await gate.one();
    await page.addInitScript(blockStorage);
    await gate.hold(() => Promise.all([
      page.waitForEvent('domcontentloaded'),
      preferences(page, consent.decline),
    ]));
    await statusIs(page, 'unreadable');
    await expect(noticeStatus(page)).toHaveText(consent.notice);
    await expect(banner(page)).toBeVisible();
    await gate.load();
    await gate.drain();
    expect(await page.context().cookies(page.url())).toEqual([]);
  });

for (const read of ['at the answer', 'on return', 'on pagehide']) {
  analyticsTest('unreadable choice while waiting for the US answer ' + read,
    { initial: 'pending' }, async (page, gate, answer) => {
      await gate.load();
      await storageMode(page, { reads: 'once' });
      if (read === 'on return') await visible(page);
      if (read === 'on pagehide') await hide(page);
      if (read !== 'at the answer') {
        expect(await page.evaluate(() => window.__choices.failedReads)).toBe(1);
        await statusIs(page, 'unreadable');
        await expect(noticeStatus(page)).toHaveText(consent.notice);
        await restore(page);
        expect(await savedChoice(page)).toBeNull();
      }
      await answer('opt-out');
      expect(await page.evaluate(() => window.__choices.failedReads)).toBe(1);
      await statusIs(page, 'unreadable');
      await expect(noticeStatus(page)).toHaveText(consent.notice);
      await gate.drain();
      expect(await page.context().cookies(page.url())).toEqual([]);
    });
}

analyticsTest('unreadable choice at the scheduled US start', { initial: 'US' }, async (page, gate) => {
  await gate.load('waiting');
  await storageMode(page, { reads: 'once' });
  await gate.fire(0, false);
  await statusIs(page, 'unreadable');
  await expect(noticeStatus(page)).toHaveText(consent.notice);
  await visible(page);
  expect(await savedChoice(page)).toBeNull();
  await statusIs(page, 'unreadable');
  await gate.drain(1);
  expect(await page.context().cookies(page.url())).toEqual([]);
});

analyticsTest('an unsaved Allow works on the unreadable page only', { initial: 'US', blocked: 'getter' }, async (page, gate) => {
  await gate.load();
  await noticeChoice(page, consent.allow);
  await statusIs(page, 'pageOnly');
  await gate.one();
  await settings(page).click();
  await expect(dialog(page).locator('#analytics-state')).toHaveText(consent.status.pageOnly);
  await gate.hold(options => page.reload(options));
  await statusIs(page, 'unreadable');
  await expect(banner(page)).toBeVisible();
  await expect(noticeStatus(page)).toHaveText(consent.notice);
  await gate.load();
  await gate.drain();
  expect(await page.context().cookies(page.url())).toEqual([]);
});

analyticsTest('a saved grant replaces the page-only Allow', { initial: 'US', blocked: 'reads' }, async (page, gate) => {
  await gate.load();
  await storageMode(page, { failWrites: true });
  await noticeChoice(page, consent.allow);
  await statusIs(page, 'pageOnly');
  await storageMode(page, { reads: 'ok' });
  expect(await savedChoice(page)).toBeNull();
  await visible(page);
  await statusIs(page, 'pageOnly');
  const saved = grant();
  await otherTab(page, saved);
  expect(await savedChoice(page)).toEqual(saved);
  await statusIs(page, 'granted');
  await gate.one();
});

analyticsTest('a saved grant survives a failed read at delivery', {}, async (page, gate) => {
  await gate.load('waiting');
  await storageMode(page, { reads: 'once' });
  await gate.one();
  expect(await page.evaluate(() => window.__choices.failedReads)).toBe(1);
  await statusIs(page, 'granted');
});

for (const offset of [-1, 0]) {
  analyticsTest('grant at the expiry limit ' + (offset ? 'minus 1 ms' : 'exactly'),
    { expiry: grantLifetime + offset }, async (page, gate) => {
      expect(await remainingGrant(page)).toBe(grantLifetime + offset);
      await gate.load('waiting');
      await gate.one();
    });
}

for (const { initial, failRemovals } of [
  { initial: 'opt-in', failRemovals: false },
  { initial: 'US', failRemovals: false },
  { initial: 'US', failRemovals: true },
]) {
  analyticsTest('grant beyond the expiry limit (' + initial + (failRemovals ? ', removal blocked' : '') + ')',
    { initial, expiry: grantLifetime + 1, failRemovals }, async (page, gate) => {
      expect(await savedChoice(page)).toEqual(failRemovals ? { value: 'granted', expires: expect.any(Number) } : null);
      await expect(noticeStatus(page)).toHaveText(initial === 'US' ? consent.defaultOn : consent.notice);
      if (initial === 'US') {
        await gate.load('waiting');
        await gate.one();
      } else {
        await gate.load();
        await page.clock.setSystemTime(await page.evaluate(() => Date.now() + 1));
        await visible(page);
        await statusIs(page, 'undecided');
        await expect(banner(page)).toBeVisible();
        await gate.drain();
      }
    });
}

analyticsTest('a fresh Allow survives a one-second clock step back', { initial: 'opt-in' }, async (page, gate) => {
  await gate.load();
  await noticeChoice(page, consent.allow);
  expect(await remainingGrant(page)).toBe(grantLifetime - 60000);
  await page.clock.setSystemTime(await page.evaluate(() => Date.now() - 1000));
  await visible(page);
  expect(await remainingGrant(page)).toBe(grantLifetime - 59000);
  await statusIs(page, 'granted');
  await gate.one();
});

for (const by of ['another tab', 'restore']) {
  analyticsTest('grant beyond the expiry limit on ' + by, { initial: 'opt-in' }, async (page, gate) => {
    await gate.load();
    const value = { value: 'granted', expires: await page.evaluate(lifetime => Date.now() + lifetime + 1, grantLifetime) };
    if (by === 'another tab') await otherTab(page, value);
    else {
      await hide(page);
      await change(page, value);
      await restore(page);
    }
    expect(await savedChoice(page)).toBeNull();
    await statusIs(page, 'undecided');
    await expect(banner(page)).toBeVisible();
    await gate.drain();
  });
}

analyticsTest('a grant beyond the expiry limit cannot reopen a withdrawn page', { initial: 'US' }, async (page, gate) => {
  await gate.load('waiting');
  await gate.one();
  await storageMode(page, { failWrites: true });
  await preferences(page, consent.decline);
  await statusIs(page, 'denied');
  await change(page, { value: 'granted', expires: await page.evaluate(lifetime => Date.now() + lifetime + 1, grantLifetime) });
  await preferences(page, consent.allow);
  await statusIs(page, 'allowNotSaved');
  await expect(dialog(page).getByRole('switch')).not.toBeChecked();
  expect(await savedChoice(page)).toBeNull();
  await expect(page.locator(`script[src="${tagUrl}"]`)).toHaveCount(0);
  expect(await page.context().cookies(page.url())).toEqual([]);
});

analyticsTest('saved grant with an empty referrer', { emptyReferrer: true }, async (page, gate) => {
  await expect(banner(page)).toBeHidden();
  await gate.load('waiting');
  await gate.one({ timeout: true });
});

analyticsTest('saved grant with an opaque referrer', { opaqueReferrer: 'android-app://example.org/private-source/' }, async (page, gate) => {
  await gate.load('waiting');
  await gate.one();
});

for (const phase of ['load', 'delivery']) {
  const duringLoad = phase === 'load';
  const cancelled = duringLoad ? 0 : 1;
  for (const regrant of [false, true]) {
    analyticsTest((regrant ? 'Decline and regrant' : 'Decline') + ' before ' + phase, {}, async (page, gate) => {
      if (!duringLoad) await gate.load('waiting');
      const url = new URL(page.url()).origin;
      await page.context().addCookies(localCookieNames.map(name => ({ name, value: 'old', url })));
      expect((await page.context().cookies(url)).map(cookie => cookie.name).sort()).toEqual(localCookieNames);
      await preferences(page, consent.decline);
      await statusIs(page, 'denied');
      expect(await savedChoice(page)).toEqual(denial);
      expect(await page.context().cookies(page.url())).toEqual([]);
      expect(await page.evaluate(id => window['ga-disable-' + id], measurementId)).toBe(true);
      await gate.zero(...(duringLoad ? [] : ['cancelled']));
      if (regrant) {
        await preferences(page, consent.allow);
        await statusIs(page, 'granted');
        if (duringLoad) await gate.load('waiting');
        await gate.one({ cancelled });
      } else {
        if (duringLoad) await gate.load();
        await gate.drain(cancelled);
      }
    });
  }

  for (const loss of ['expiry', 'GPC', 'silent denial']) {
    analyticsTest(loss + ' before ' + phase, {}, async (page, gate) => {
      if (!duringLoad) await gate.load('waiting');
      if (loss === 'expiry') await page.clock.setSystemTime((await savedChoice(page)).expires + 1);
      if (loss === 'GPC') await storageMode(page, { gpc: true });
      if (loss === 'silent denial') await change(page, denial);
      await statusIs(page, 'granted');
      if (duringLoad) await gate.load();
      else {
        await gate.zero('waiting');
        await gate.fire(0, true);
      }
      await statusIs(page, loss === 'expiry' ? 'undecided' : loss === 'GPC' ? 'gpc' : 'denied');
      if (loss === 'GPC') {
        expect(await savedChoice(page)).toEqual(denial);
        await settings(page).click();
        await expect(dialog(page).getByRole('switch')).toBeDisabled();
        for (const name of [consent.allow, consent.decline]) {
          await expect(dialog(page).getByRole('button', { name, exact: true })).toBeDisabled();
        }
        await storageMode(page, { gpc: false });
        await visible(page);
        await statusIs(page, 'denied');
      }
      await gate.drain(cancelled);
    });
  }

  for (const back of [false, true]) {
    analyticsTest((back ? 'exit and restore' : 'exit') + ' before ' + phase, {}, async (page, gate) => {
      if (!duringLoad) await gate.load('waiting');
      await hide(page, back);
      await visible(page);
      await transition(page, 'pageshow', false);
      await gate.zero(...(duringLoad ? [] : ['cancelled']));
      if (back) {
        await restore(page);
        if (duringLoad) await gate.load('waiting');
        await gate.one({ cancelled });
        await restore(page);
        await page.clock.fastForward(1600);
        await gate.checkOne();
      } else {
        if (duringLoad) await gate.load();
        await visible(page);
        await gate.drain(cancelled);
      }
    });
  }
}

analyticsTest('expiry timer then regrant', {}, async (page, gate) => {
  await gate.load('waiting');
  await page.clock.fastForward(10001);
  await statusIs(page, 'undecided');
  await gate.zero('cancelled');
  await noticeChoice(page, consent.allow);
  await gate.one({ cancelled: 1 });
});

for (const loss of ['expiry', 'removal']) {
  analyticsTest('US default survives grant ' + loss, { initial: 'US' }, async (page, gate) => {
    await gate.load('waiting');
    await noticeChoice(page, consent.allow);
    await statusIs(page, 'granted');
    await gate.zero('waiting');
    if (loss === 'expiry') {
      await page.clock.setSystemTime((await savedChoice(page)).expires + 1);
      await visible(page);
    } else await otherTab(page, 'remove');
    await statusIs(page, 'defaultOn');
    await gate.one({ timeout: true });
  });
}

for (const [action, value] of [['denies', denial], ['removes', 'remove'], ['clears', 'clear']]) {
  analyticsTest('another tab ' + action + ' a grant', {}, async (page, gate) => {
    await gate.load('waiting');
    await otherTab(page, value);
    await statusIs(page, action === 'denies' ? 'denied' : 'undecided');
    await gate.drain(1);
  });
}

analyticsTest('another tab grants and renews before a stale denial', { initial: 'opt-in' }, async (page, gate) => {
  await gate.load();
  const other = await page.context().newPage();
  const writer = await holdAnalytics(other, page.url(), gate.delivery, { sharedClock: true });
  try {
    await writer.hold(options => other.goto('/privacy/', options), true);
    await statusIs(other, 'undecided');
    await noticeChoice(other, consent.allow);
    await statusIs(page, 'granted');
    await gate.zero('waiting');
    await hide(other);
    await writer.load();
    await writer.drain();
  } finally {
    await writer.close();
    await other.close();
  }
  const renewed = await savedChoice(page);
  renewed.expires += 1000;
  await otherTab(page, renewed);
  await storageEvent(page, denial);
  expect(await savedChoice(page)).toEqual(renewed);
  await statusIs(page, 'granted');
  await gate.one();
});

analyticsTest('US answer while away', { initial: 'pending' }, async (page, gate, answer) => {
  await gate.load();
  await hide(page);
  await answer('opt-out');
  await statusIs(page, 'defaultOn');
  await visible(page);
  await gate.drain();
  await restore(page);
  await gate.one();
});

analyticsTest('a refusal cleared silently before the US answer still holds', { initial: 'pending' }, async (page, gate, answer) => {
  await noticeChoice(page, consent.decline);
  expect(await savedChoice(page)).toEqual(denial);
  await change(page, 'remove');
  await gate.load();
  await answer('opt-out');
  await statusIs(page, 'denied');
  expect(await savedChoice(page)).toBeNull();
  await page.clock.runFor(1000);
  await expect(banner(page)).toBeHidden();
  await gate.drain();
});

analyticsTest('the US answer finds a refusal before its storage event', { initial: 'pending' }, async (page, gate, answer) => {
  await gate.load();
  await change(page, denial);
  await answer('opt-out');
  await statusIs(page, 'denied');
  await expect(banner(page)).toBeHidden();
  await gate.drain();
});

analyticsTest('the regional answer finds a grant before its storage event', { initial: 'pending' }, async (page, gate, answer) => {
  await gate.load();
  await change(page, grant());
  await answer('opt-in');
  await statusIs(page, 'granted');
  await gate.one();
});

for (const held of [false, true]) {
  analyticsTest('blocked Decline with US answer ' + (held ? 'after restore' : 'before load'),
    { initial: held ? 'pending' : 'US' }, async (page, gate, answer) => {
      if (held) await gate.load();
      else await gate.load('waiting');
      await page.evaluate(blockStorage);
      await noticeChoice(page, consent.decline);
      await statusIs(page, 'denied');
      await hide(page);
      await restore(page);
      expect(await policyStatus(page).textContent()).toBe(consent.status.denied);
      if (held) await answer('opt-out');
      await gate.drain(held ? 0 : 1);
      await statusIs(page, 'denied');
      await expect(banner(page)).toBeHidden();
    });
}

for (const blocked of ['getter', 'reads']) {
  analyticsTest('Allow survives restore with blocked ' + blocked, { initial: 'opt-in', blocked }, async (page, gate) => {
    await storageMode(page, { failWrites: true });
    await noticeChoice(page, consent.allow);
    await statusIs(page, 'pageOnly');
    await gate.load('waiting');
    await hide(page);
    await gate.zero('cancelled');
    await restore(page);
    await statusIs(page, 'pageOnly');
    await gate.one({ cancelled: 1 });
  });
}

for (const allowed of [false, true]) {
  analyticsTest('unrelated storage areas after ' + (allowed ? 'Allow' : 'Decline'), { initial: 'opt-in' }, async (page, gate) => {
    await gate.load();
    await page.evaluate(() => {
      Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });
    });
    await noticeChoice(page, allowed ? consent.allow : consent.decline);
    const expected = allowed ? ['waiting'] : [];
    await gate.zero(...expected);
    await page.evaluate(key => {
      for (const storageArea of [sessionStorage, null]) {
        for (const entry of [{ key: null }, { key, newValue: JSON.stringify({ value: 'denied' }) }]) {
          dispatchEvent(new StorageEvent('storage', { storageArea, ...entry }));
        }
      }
    }, choiceKey);
    await statusIs(page, allowed ? 'pageOnly' : 'denied');
    await gate.zero(...expected);
    if (allowed) await gate.one();
    else await gate.drain();
  });
}

async function unreadableChange(page, value, reads) {
  await change(page, value);
  const before = { saved: await savedChoice(page), writes: await writes(page) };
  await storageMode(page, { reads });
  await storageEvent(page, value);
  expect(await page.evaluate(() => window.__choices.failedReads)).toBe(1);
  await statusIs(page, 'denied');
  await expect(banner(page).locator('[data-analytics-notice-status]')).toHaveText(consent.notice);
  await expect(dialog(page).getByRole('switch')).not.toBeChecked();
  expect(await writes(page)).toEqual(before.writes);
  return before;
}

async function stillDenied(page, before) {
  await storageMode(page, { reads: 'ok' });
  await visible(page);
  await statusIs(page, 'denied');
  await choose(page, consent.closePreferences);
  await settings(page).click();
  await expect(dialog(page).getByRole('switch')).not.toBeChecked();
  await statusIs(page, 'denied');
  expect(await writes(page)).toEqual(before.writes);
  expect(await savedChoice(page)).toEqual(before.saved);
}

async function syncGrant(page, by) {
  const value = grant();
  if (by === 'restore') await hide(page);
  await change(page, value);
  if (by === 'restore') await restore(page);
  else await storageEvent(page, value);
}

for (const [initial, phase, reads, event, by] of [
  ['saved', 'load', 'once', 'renewal', 'event'],
  ['US', 'load', 'blocked', 'clear', 'restore'],
  ['saved', 'delivery', 'blocked', 'renewal', 'restore'],
  ['US', 'delivery', 'once', 'denial', 'event'],
  ['opt-in', 'acknowledgement', 'once', 'clear', 'event'],
  ['opt-in', 'acknowledgement', 'blocked', 'denial', 'restore'],
]) {
  analyticsTest('unreadable ' + event + ' during ' + phase, { initial }, async (page, gate) => {
    const acknowledging = phase === 'acknowledgement';
    if (acknowledging) {
      await gate.load();
      await noticeChoice(page, consent.allow);
      await expect(noted(page)).toHaveText(consent.enabled);
      await gate.zero('waiting');
    } else if (phase === 'delivery') await gate.load('waiting');
    await settings(page).click();
    await expect(dialog(page).getByRole('switch')).toBeChecked();
    const value = event === 'clear' ? 'clear' : event === 'denial' ? denial : grant();
    const before = await unreadableChange(page, value, reads);
    if (acknowledging) {
      await expect(noted(page)).toBeVisible();
      await expect(noted(page)).toHaveText(consent.noted);
    }
    if (phase === 'load') await gate.load();
    const cancelled = phase === 'load' ? 0 : 1;
    await gate.drain(cancelled);
    await stillDenied(page, before);
    await gate.zero(...Array(cancelled).fill('cancelled'));
    await syncGrant(page, by);
    await statusIs(page, 'granted');
    await expect(dialog(page).getByRole('switch')).toBeChecked();
    await gate.one({ cancelled });
  });
}

for (const [event, reads, by] of [['renewal', 'blocked', 'event'], ['denial', 'once', 'restore']]) {
  analyticsTest('unreadable ' + event + ' after insertion', {}, async (page, gate) => {
    await gate.load('waiting');
    await gate.one();
    await settings(page).click();
    await expect(dialog(page).getByRole('switch')).toBeChecked();
    const before = await unreadableChange(page, event === 'renewal' ? grant() : denial, reads);
    const removed = async () => {
      expect(await page.evaluate(id => window['ga-disable-' + id], measurementId)).toBe(true);
      expect(await page.context().cookies(page.url())).toEqual([]);
      await expect(page.locator('script[src*="googletagmanager"]')).toHaveCount(0);
      const commands = await page.evaluate(() => window.dataLayer.map(args => Array.from(args)));
      expect(commands).toHaveLength(6);
      expect(commands.at(-1)).toEqual(['consent', 'update', { analytics_storage: 'denied' }]);
      gate.attempts();
    };
    await removed();
    await stillDenied(page, before);
    await page.clock.fastForward(1600);
    await removed();
    await gate.hold(() => Promise.all([page.waitForEvent('domcontentloaded'), syncGrant(page, by)]));
    await statusIs(page, 'granted');
    await gate.load('waiting');
    await gate.one();
  });
}

async function refreshGpc(page, enabled) {
  await storageMode(page, { gpc: enabled });
  await visible(page);
  await statusIs(page, enabled ? 'gpc' : 'denied');
}

async function saveGpcDenial(page) {
  const before = await writes(page);
  await refreshGpc(page, true);
  expect(await savedChoice(page)).toEqual(denial);
  // Another refresh must leave the saved denial alone.
  await visible(page);
  expect(await writes(page)).toHaveLength(before.length + 1);
  await refreshGpc(page, false);
}

for (const [initial, source] of [['saved', 'a saved grant'], ['US', 'the US default']]) {
  analyticsTest('GPC saves a denial after an unreadable change under ' + source, { initial }, async (page, gate) => {
    await gate.load('waiting');
    await settings(page).click();
    const value = initial === 'saved' ? grant() : 'clear';
    const before = await unreadableChange(page, value, 'once');
    expect(before.saved).toEqual(value === 'clear' ? null : value);
    await gate.zero('cancelled');
    await saveGpcDenial(page);
    await hide(page);
    await restore(page);
    await statusIs(page, 'denied');
    await gate.drain(1);
    expect(await page.context().cookies(page.url())).toEqual([]);
  });
}

analyticsTest('GPC saves a failed Decline across reload', {}, async (page, gate) => {
  await gate.load('waiting');
  const saved = await savedChoice(page);
  await storageMode(page, { failWrites: true });
  await preferences(page, consent.decline);
  await statusIs(page, 'denied');
  expect(await writes(page)).toEqual([JSON.stringify(denial)]);
  expect(await savedChoice(page)).toEqual(saved);
  await gate.zero('cancelled');
  await storageMode(page, { failWrites: false });
  await saveGpcDenial(page);
  await gate.drain(1);
  await gate.hold(options => page.reload(options));
  await statusIs(page, 'denied');
  expect(await savedChoice(page)).toEqual(denial);
  await gate.load();
  await gate.drain();
  expect(await page.context().cookies(page.url())).toEqual([]);
});

analyticsTest('GPC holds a denial when reads and writes stay blocked', {}, async (page, gate) => {
  await gate.load('waiting');
  await settings(page).click();
  const saved = grant();
  await unreadableChange(page, saved, 'blocked');
  await storageMode(page, { failWrites: true });
  await refreshGpc(page, true);
  await visible(page);
  await gate.zero('cancelled');
  await refreshGpc(page, false);
  await storageMode(page, { reads: 'ok', failWrites: false });
  expect(await savedChoice(page)).toEqual(saved);
  await storageEvent(page, saved);
  await statusIs(page, 'denied');
  expect(await writes(page)).toContain(JSON.stringify(denial));
  await gate.drain(1);
  expect(await page.context().cookies(page.url())).toEqual([]);
});

for (const action of ['restore', 'clear', 'remove', 'delayed grant', 'new grant', 'clear away', 'unreadable change']) {
  analyticsTest('failed Decline then ' + action, { initial: 'US' }, async (page, gate) => {
    await gate.load('waiting');
    await noticeChoice(page, consent.allow);
    const saved = await savedChoice(page);
    expect(saved.value).toBe('granted');
    await gate.zero('waiting');
    const later = grant();
    if (action === 'delayed grant') await change(page, later);
    await storageMode(page, { failWrites: true });
    await preferences(page, consent.decline);
    expect(await savedChoice(page)).toEqual(action === 'delayed grant' ? later : saved);
    await statusIs(page, 'denied');
    await gate.zero('cancelled');
    await storageMode(page, { failWrites: false });
    if (action === 'clear' || action === 'remove') await otherTab(page, action);
    if (action === 'delayed grant') await storageEvent(page, later);
    if (action === 'new grant') await otherTab(page, later);
    if (action === 'unreadable change') {
      await settings(page).click();
      const before = await unreadableChange(page, later, 'once');
      await stillDenied(page, before);
      await choose(page, consent.closePreferences);
      await storageEvent(page, later);
    }
    await hide(page);
    if (action === 'clear away') await change(page, 'clear');
    await restore(page);
    await statusIs(page, 'denied');
    await gate.drain(1);
    await statusIs(page, 'denied');
    await preferences(page, consent.allow);
    await statusIs(page, 'granted');
    await gate.one({ cancelled: 1 });
  });
}

for (const when of ['before Allow', 'before delivery', 'while away']) {
  analyticsTest('failed Allow with denial ' + when, { initial: 'opt-in' }, async (page, gate) => {
    await gate.load();
    await expect(banner(page)).toBeVisible();
    if (when === 'before Allow') await change(page, denial);
    await storageMode(page, { failWrites: true });
    await noticeChoice(page, consent.allow);
    if (when === 'before Allow') {
      await expect(noted(page)).toBeVisible();
      expect(await noted(page).textContent()).toBe(consent.noted);
    } else {
      await statusIs(page, 'pageOnly');
      expect(await savedChoice(page)).toBeNull();
      await gate.zero('waiting');
      if (when === 'while away') await hide(page);
      const before = await writes(page);
      await change(page, denial);
      expect(await writes(page)).toEqual(before);
      await statusIs(page, 'pageOnly');
      await gate.zero(when === 'while away' ? 'cancelled' : 'waiting');
      if (when === 'while away') await restore(page);
      else await gate.fire(0, false);
    }
    await statusIs(page, 'denied');
    await expect(noted(page)).toHaveText(consent.noted);
    expect(await savedChoice(page)).toEqual(denial);
    const cancelled = when === 'before Allow' ? 0 : 1;
    await gate.drain(cancelled);
    await storageMode(page, { failWrites: false });
    await preferences(page, consent.allow);
    expect((await savedChoice(page)).value).toBe('granted');
    await gate.one({ cancelled });
  });
}

for (const delivery of ['idle', 'timer']) {
  test('one credential-free policy check per fresh document (' + delivery + ')', async ({ page, baseURL, browserName }) => {
    const gate = await holdAnalytics(page, baseURL, delivery, { serverPolicy: true });
    try {
      await page.context().addCookies([{ name: 'policy_test', value: 'present', url: baseURL }]);
      for (const navigate of [options => page.goto(privatePath, options), options => page.reload(options)]) {
        const [policy] = await Promise.all([page.waitForResponse(baseURL + policyPath), gate.hold(navigate, true)]);
        const document = gate.documents.at(-1);
        expect(await document.headerValue('x-test-cookie')).toBe('seeded');
        expect(await policy.headerValue('x-test-cookie')).toBe('absent');
        if (browserName === 'chromium') {
          expect(await document.request().headerValue('cookie')).toContain('policy_test=present');
        }
        await statusIs(page, 'undecided');
        expect(await savedChoice(page)).toBeNull();
        await gate.load();
        await gate.drain();
      }
    } finally {
      await gate.close();
    }
  });
}

for (const initial of ['denied', 'gpc']) {
  analyticsTest('no policy when ' + initial, { initial }, async (page, gate) => {
    await gate.load();
    await gate.drain();
    expect(await savedChoice(page)).toEqual(denial);
  });
}

analyticsTest('clearing the choice after GPC ends shows analytics off', { initial: 'gpc' }, async (page, gate) => {
  await gate.load();
  expect(await savedChoice(page)).toEqual(denial);
  await refreshGpc(page, false);
  await otherTab(page, 'clear');
  await statusIs(page, 'undecided');
  await expect(banner(page)).toBeVisible();
  await expect(noticeStatus(page)).toHaveText(consent.notice);
  await gate.drain();
});

for (const decline of [true, false]) {
  analyticsTest(decline ? 'Decline before late US answer' : 'dismiss before opt-in answer',
    { initial: 'pending' }, async (page, gate, answer) => {
      await noticeChoice(page, decline ? consent.decline : consent.closeNotice);
      await gate.load();
      await answer(decline ? 'opt-out' : 'opt-in');
      await gate.drain();
      await statusIs(page, decline ? 'denied' : 'undecided');
      await expect(banner(page)).toBeHidden();
      expect(await savedChoice(page)).toEqual(decline ? denial : null);
      if (!decline) expect(await page.evaluate(key => sessionStorage.getItem(key), noticeKey)).toBe('1');
    });
}

for (const [failure, options] of [
  ['network error', { respond: route => route.abort() }],
  ['429', { respond: route => route.fulfill({ status: 429, json: { mode: 'opt-out' } }) }],
  ['malformed answer', { respond: route => route.fulfill({ json: { mode: 'opt-out', extra: true } }) }],
  ['redirect', { redirect: true }],
  ['timeout', { initial: 'pending', timeout: true }],
]) {
  analyticsTest('Allow after policy ' + failure, { initial: 'opt-in', ...options }, async (page, gate) => {
    await gate.load();
    if (options.timeout) {
      await page.clock.fastForward(2999);
      await statusIs(page, 'pending');
      await gate.zero();
      await page.clock.fastForward(1);
      await statusIs(page, 'undecided');
    }
    await gate.drain();
    await openNotice(page);
    await choose(page, consent.allow);
    await statusIs(page, 'granted');
    await gate.one();
    if (failure === 'network error') {
      await settings(page).click();
      await gate.hold(() => Promise.all([page.waitForEvent('domcontentloaded'), choose(page, consent.decline)]));
      await statusIs(page, 'denied');
      expect(await page.context().cookies(page.url())).toEqual([]);
      await gate.load();
      await gate.drain();
    }
  });
}

analyticsTest('blocked withdrawal after insertion', { initial: 'pending' }, async (page, gate, answer) => {
  await gate.load();
  await answer('opt-out');
  await statusIs(page, 'defaultOn');
  await gate.one();
  await page.evaluate(blockStorage);
  await noticeChoice(page, consent.decline);
  await expect(noted(page)).toBeVisible();
  await expect(noted(page)).toHaveText(consent.noted);
  await page.clock.fastForward(1600);
  await statusIs(page, 'denied');
  expect(await page.context().cookies(page.url())).toEqual([]);
  await expect(page.locator('script[src*="googletagmanager"]')).toHaveCount(0);
  expect(await page.evaluate(id => window['ga-disable-' + id], measurementId)).toBe(true);
  expect(await page.evaluate(() => Array.from(window.dataLayer.at(-1)))).toEqual(['consent', 'update', { analytics_storage: 'denied' }]);
});

test('Back observes a denial saved while away', async ({ page, baseURL }) => {
  const external = await watchRequests(page, baseURL, mockTag);
  await page.addInitScript(() => {
    window.addEventListener('pageshow', event => { window.__persisted = event.persisted; });
  });
  await page.goto('/privacy/');
  await statusIs(page, 'undecided');
  await page.evaluate(() => { window.__original = true; });
  await page.goto('/robots.txt');
  await change(page, denial);
  await page.goBack();
  await statusIs(page, 'denied');
  await expect.poll(() => page.evaluate(() => typeof window.__persisted)).toBe('boolean');
  expect(await page.evaluate(() => window.__persisted)).toBe(await page.evaluate(() => !!window.__original));
  await expect(banner(page)).toBeHidden();
  expect(external).toEqual([]);
});

const allowNotSaved = 'Analytics stays off on this page because your browser could not save your choice. Reload the page to choose again.';
const addedPolicy = "connect-src 'self'; img-src 'self' data:; script-src 'self'";
const noticeStatus = page => banner(page).locator('[data-analytics-notice-status]');
const disabled = page => page.evaluate(id => window['ga-disable-' + id], measurementId);
const remainingGrant = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)).expires - Date.now(), choiceKey);

async function delayedAnalytics(page, baseURL, {
  initial = 'saved', path = '/privacy/', late = false, pendingPolicy = false, blocked,
} = {}) {
  const routes = [];
  const attempts = [];
  const documents = [];
  page.on('console', message => {
    if (message.text().startsWith('analytics-probe ')) attempts.push(message.text().slice('analytics-probe '.length));
  });
  page.on('domcontentloaded', () => documents.push(page.url()));
  const pageCookies = [];
  page.on('response', response => {
    const request = response.request();
    // Keep a missing report too, so an earlier page's answer cannot stand in for it.
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      pageCookies.push(response.headers()['x-test-cookie'] ?? null);
    }
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (path === '/') await returnVisit(page);
  const now = Date.now();
  await page.clock.install({ time: now - 60000 });
  await page.clock.pauseAt(now);
  await mockVisibility(page);
  await prepareChoices(page, initial, blocked);
  await watchRequests(page, baseURL, delayedTag({ deliveryValue: late ? 'late' : undefined }), { routed: routes, serverPolicy: initial !== 'US' });
  let tag;
  let policy;
  if (late) await page.route(tagUrl, route => { tag = route; });
  if (pendingPolicy) {
    // The page's clock does not hold this timeout, so a slow run would abort the held request.
    await page.addInitScript(() => { AbortSignal.timeout = () => new AbortController().signal; });
    await page.route('**' + policyPath, route => { policy = route; });
  }
  if (initial === 'US') await page.route('**' + policyPath, route => route.fulfill({ json: { mode: 'opt-out' } }));
  await page.goto(path);
  if (blocked === 'getter') await noticeChoice(page, consent.allow);
  if (pendingPolicy) {
    await expect.poll(() => !!policy).toBe(true);
    await noticeChoice(page, consent.allow);
  }
  if (initial === 'US') await expect(noticeStatus(page)).toHaveText(consent.defaultOn);
  await page.clock.runFor(1600);
  const loaded = async () => {
    await expect.poll(() => page.evaluate(() => !!window.__delayedTag)).toBe(true);
    expect((await page.context().cookies(baseURL)).map(cookie => cookie.name).sort()).toEqual(localCookieNames.slice().sort());
  };
  if (late) await expect.poll(() => !!tag).toBe(true);
  else await loaded();

  const hold = (value = 'old') => page.evaluate(value => window.__delayedTag.hold(value), value);
  const reached = value => routes.filter(url => new URL(url).searchParams.get('value') === value)
    .map(url => new URL(url).pathname.slice(probePath.length)).sort();
  const attempted = (kind, value = 'old') => expect.poll(() => attempts).toContain(kind + ' ' + value);
  const noSend = async (wait = 120) => {
    await page.waitForTimeout(wait);
    expect(routes).toEqual([tagUrl]);
  };
  // A busy browser can route the leaving page's beacon well after the next page has loaded.
  const noExitSend = () => noSend(1000);
  const off = async () => {
    expect(await disabled(page)).toBe(true);
    expect(await page.context().cookies(baseURL)).toEqual([]);
    await expect(page.locator(`script[src="${tagUrl}"]`)).toHaveCount(0);
  };
  return { routes, documents, pageCookies, loaded, hold, reached, attempted, noSend, noExitSend, off,
    releaseTag: () => tag.fallback(),
    answerPolicy: () => policy.fulfill({ json: { mode: 'opt-out' } }),
  };
}

const withdraw = async (page, action, reload) => {
  if (action === 'notice') await noticeChoice(page, consent.decline);
  else if (action.startsWith('tab')) await otherTab(page, denial, { reload });
  else if (action === 'Save off') {
    await settings(page).click();
    await dialog(page).getByRole('switch').uncheck();
    await choose(page, consent.save);
  } else await preferences(page, consent.decline);
};

test.describe('analytics withdrawal', () => {
  test.beforeEach(({}, info) => {
    test.skip(!['chromium-desktop', 'webkit-desktop'].includes(info.project.name), 'desktop projects');
  });

  test('a failed read withdraws the running US default in place', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL, { initial: 'US' });
    await gate.hold();
    await storageMode(page, { reads: 'once' });
    await visible(page);
    expect(await page.evaluate(() => window.__choices.failedReads)).toBe(1);
    expect(await savedChoice(page)).toBeNull();
    await statusIs(page, 'unreadable');
    await expect(noticeStatus(page)).toHaveText(consent.notice);
    await expect(page.locator('head meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute('content', addedPolicy);
    await gate.off();
    expect(await page.evaluate(() => Array.from(window.dataLayer.at(-1)))).toEqual(['consent', 'update', { analytics_storage: 'denied' }]);
    await page.clock.runFor(1100);
    await gate.attempted('fetch');
    await gate.attempted('image');
    await gate.attempted('script');
    await gate.noSend();
    expect(gate.documents).toHaveLength(1);
    await storageMode(page, { reads: 'blocked', failWrites: true });
    await noticeChoice(page, consent.allow);
    await expect(noted(page)).toHaveText(consent.status.allowNotSaved);
    await noticeChoice(page, consent.closeNotice);
    await statusIs(page, 'denied');
    await gate.off();
    expect(gate.documents).toHaveLength(1);
  });

  const withdrawals = [
    ['saved withdrawal blocks delayed GA sends', [
      { action: 'notice', initial: 'US' }, { action: 'dialog' }, { action: 'Save off' }, { action: 'tab' },
      { action: 'restore pageshow', lifecycle: 'pageshow' }, { action: 'restore visibility', lifecycle: 'visibilitychange' },
      { action: 'background tab', lifecycle: 'visibilitychange' }, { action: 'prerender', lifecycle: 'prerenderingchange' },
      { action: 'thaw', lifecycle: 'resume' },
      { action: 'GPC', lifecycle: 'visibilitychange' },
    ]],
    ['unsaved withdrawal blocks delayed GA sends in place', [
      { action: 'dialog', unsaved: true }, { action: 'tab', reads: 'once' }, { action: 'tab, storage blocked' },
      { action: 'tab, storage back', initial: 'opt-in', blocked: 'getter', reads: 'blocked' },
      { action: 'grant removed in background', lifecycle: 'visibilitychange' },
      { action: 'expiry' }, { action: 'GPC', unsaved: true, reads: 'blocked', lifecycle: 'visibilitychange' },
    ]],
  ];
  for (const [title, cases] of withdrawals) {
    for (const { action, initial, lifecycle, unsaved, reads, blocked } of cases) {
      test(title + ' (' + action + ')', async ({ page, baseURL }) => {
        const gate = await delayedAnalytics(page, baseURL, { initial, blocked });
        const inPlace = title.startsWith('unsaved');
        const restoring = action.startsWith('restore');
        const background = action.endsWith('background') || action === 'background tab';
        const returning = restoring || background || ['prerender', 'thaw'].includes(action);
        if (returning) {
          if (restoring) await hide(page);
          if (background) await page.evaluate(() => window.__hide(true));
          await change(page, inPlace ? 'remove' : denial);
        }
        if (action === 'expiry') await page.clock.runFor(await remainingGrant(page) - 100);
        await gate.hold();
        if (lifecycle) await page.evaluate(type => {
          // Register after the site and attempt before a later-target listener can see the return.
          window.addEventListener(type, () => {
            if (!document.hidden) window.__delayedTag.send('return');
          }, { capture: true, once: type === 'pageshow' });
        }, lifecycle);
        if (unsaved || reads) await storageMode(page, { failWrites: !!unsaved, ...(reads && { reads }) });
        if (action === 'tab, storage blocked') await page.evaluate(() => {
          Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });
        });
        // A page gets storage events only once it has used the area.
        if (blocked) await page.evaluate(() => Object.defineProperty(window, 'localStorage', window.__nativeLocalStorage).localStorage.length);
        const immediate = !inPlace && action !== 'notice';
        if (action === 'expiry') await page.clock.runFor(100);
        else if (action === 'GPC') {
          await storageMode(page, { gpc: true });
          await page.evaluate(() => window.__hide(false));
        } else if (returning) {
          if (lifecycle === 'pageshow') await restore(page);
          else if (lifecycle === 'visibilitychange') await page.evaluate(() => window.__hide(false));
          else await page.evaluate(type => document.dispatchEvent(new Event(type)), lifecycle);
        } else await withdraw(page, action, immediate);
        if (lifecycle) {
          await gate.attempted('fetch', 'return');
          await gate.noSend();
        }
        if (immediate) await expect.poll(() => gate.documents).toHaveLength(2);

        if (inPlace || action === 'notice') {
          await gate.off();
          await statusIs(page, action === 'expiry' || background ? 'undecided' : action === 'GPC' ? 'gpc' : 'denied');
          if (action === 'notice') {
            await expect(noted(page)).toHaveText(consent.noted);
            await expect(banner(page).locator('[data-analytics-notice-actions]')).toBeHidden();
          }
          await page.clock.runFor(action === 'notice' ? 999 : 1100);
          await gate.attempted('fetch');
          await gate.attempted('image');
          await gate.attempted('script');
          expect(gate.documents).toHaveLength(1);
          await gate.noSend();
          if (action === 'notice') {
            await Promise.all([page.waitForEvent('domcontentloaded'), page.clock.runFor(1)]);
          } else {
            await gate.off();
            await page.goto('/robots.txt');
          }
        }
        await gate.attempted('beacon');
        await gate.noExitSend();
        if (!inPlace) expect(gate.pageCookies.at(-1)).toBe('absent');
        expect(await page.context().cookies(baseURL)).toEqual([]);
        expect(gate.documents).toHaveLength(2);
        if (!inPlace) {
          await gate.off();
          expect(await savedChoice(page)).toEqual(denial);
          await statusIs(page, 'denied');
        }
      });
    }
  }

  test('a refused page that comes back into view reads the choice made while it was away', async ({ page, baseURL }) => {
    await mockVisibility(page);
    await prepareChoices(page, 'denied');
    await watchRequests(page, baseURL);
    await page.goto('/privacy/');
    await statusIs(page, 'denied');
    await hide(page);
    await page.evaluate(() => window.__hide(true));
    await change(page, grant());
    await page.evaluate(() => window.__hide(false));
    await statusIs(page, 'granted');
  });

  for (const lost of ['expired', 'removed', 'refused']) {
    test('a grant lost unnoticed cannot send on exit (' + lost + ')', async ({ page, baseURL }) => {
      const gate = await delayedAnalytics(page, baseURL);
      await gate.hold();
      // Moves the date without running the expiry timer, as after a computer's sleep.
      if (lost === 'expired') await page.clock.setSystemTime(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).expires + 1000, choiceKey));
      else await change(page, lost === 'removed' ? 'remove' : denial);
      await page.goto('/robots.txt');
      await gate.attempted('beacon');
      await gate.noExitSend();
      expect(await page.context().cookies(baseURL)).toEqual([]);
      expect(gate.documents).toHaveLength(2);
    });
  }

  test('a refusal cleared during its acknowledgement does not reload into the US default', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL, { initial: 'US' });
    await gate.hold();
    await noticeChoice(page, consent.decline);
    await expect(noted(page)).toHaveText(consent.noted);
    await otherTab(page, 'clear');
    await page.clock.runFor(1100);
    await gate.attempted('fetch');
    await gate.noExitSend();
    expect(gate.documents).toHaveLength(1);
    await gate.off();
    await statusIs(page, 'undecided');
  });

  test('a failed read at the end of a cleared refusal acknowledgement updates the status', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL, { initial: 'US' });
    await noticeChoice(page, consent.decline);
    await expect(noted(page)).toHaveText(consent.noted);
    await otherTab(page, 'clear');
    await page.clock.runFor(999);
    await statusIs(page, 'undecided');
    await storageMode(page, { reads: 'once' });
    await page.clock.runFor(1);
    await statusIs(page, 'unreadable');
    expect(await page.evaluate(() => window.__choices.failedReads)).toBe(1);
    await gate.off();
    expect(gate.documents).toHaveLength(1);
  });

  test.describe('control', () => {
    // On a busy machine Playwright can miss a beacon sent while the page is left. A beacon that is not sent fails every try.
    test.describe.configure({ retries: 2 });
    for (const expiry of [false, true]) {
      test('eligible delayed sends reach every route (' + (expiry ? 'US default after expiry' : 'no refusal') + ')', async ({ page, baseURL }) => {
        const gate = await delayedAnalytics(page, baseURL, { initial: expiry ? 'US' : 'saved' });
        if (expiry) {
          await noticeChoice(page, consent.allow);
          const expiring = { value: 'granted', expires: await page.evaluate(() => Date.now() + 100) };
          await change(page, expiring);
          await storageEvent(page, expiring);
          await statusIs(page, 'granted');
          await page.clock.runFor(100);
          await statusIs(page, 'defaultOn');
          expect(await disabled(page)).toBe(false);
          await gate.loaded();
        }
        await gate.hold();
        await page.clock.runFor(100);
        await expect.poll(() => gate.reached('old')).toEqual(['fetch', 'image', 'script']);
        await page.goto('/robots.txt');
        await gate.attempted('beacon');
        await expect.poll(() => gate.reached('old')).toEqual(['beacon', 'fetch', 'image', 'script']);
        await page.goto('/privacy/');
        expect(gate.pageCookies.at(-1)).toBe('other');
      });
    }
  });

  for (const blocked of [false, true]) {
    test('late tag delivery cannot send after withdrawal (' + (blocked ? 'blocked storage' : 'notice acknowledgement') + ')', async ({ page, baseURL }) => {
      const gate = await delayedAnalytics(page, baseURL, { initial: 'US', late: true });
      if (blocked) await storageMode(page, { reads: 'blocked', failWrites: true });
      await noticeChoice(page, consent.decline);
      await expect(noted(page)).toHaveText(consent.noted);
      await gate.off();
      await gate.releaseTag();
      await gate.attempted('fetch', 'late');
      await gate.attempted('image', 'late');
      await gate.attempted('script', 'late');
      await gate.noSend();
      await gate.off();
      await gate.hold('late');
      if (blocked) {
        await page.clock.runFor(1100);
        expect(gate.documents).toHaveLength(1);
        await page.goto('/robots.txt');
      } else {
        await Promise.all([page.waitForEvent('domcontentloaded'), page.clock.runFor(1000)]);
      }
      await gate.attempted('beacon', 'late');
      await gate.noExitSend();
    });
  }

  for (const initial of ['US', 'gpc']) {
    test('no tag or queue before insertion (' + initial + ')', async ({ page, baseURL }) => {
      const gate = await holdAnalytics(page, baseURL, 'idle');
      let policyChecks = 0;
      page.on('request', request => { if (new URL(request.url()).pathname === policyPath) policyChecks += 1; });
      try {
        await prepareChoices(page, initial);
        if (initial === 'US') await page.route('**' + policyPath, route => route.fulfill({ json: { mode: 'opt-out' } }));
        await gate.hold(options => page.goto('/privacy/', options), initial === 'US');
        await statusIs(page, initial === 'US' ? 'defaultOn' : 'gpc');
        if (initial === 'US') {
          await gate.load('waiting');
          await noticeChoice(page, consent.decline);
          await gate.drain(1);
        } else {
          await gate.load();
          await gate.drain();
        }
        expect(await disabled(page)).toBe(true);
        expect(await page.context().cookies(baseURL)).toEqual([]);
        await expect(page.locator('head meta[http-equiv="Content-Security-Policy"]')).toHaveCount(0);
        expect(policyChecks).toBe(initial === 'US' ? 1 : 0);
      } finally {
        await gate.close();
      }
    });
  }

  test('sealed US default stays off after an unreadable change and clear', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL, { initial: 'US' });
    await storageMode(page, { reads: 'once' });
    await otherTab(page, denial);
    await statusIs(page, 'denied');
    expect(await page.evaluate(() => window.__choices.failedReads)).toBe(1);
    await gate.hold();
    await otherTab(page, 'clear');
    await settings(page).click();
    await expect(noticeStatus(page)).toHaveText(consent.notice);
    await statusIs(page, 'unreadable');
    await expect(page.locator('#analytics-state')).toHaveText(consent.status.unreadable);
    await expect(dialog(page).getByRole('switch')).not.toBeChecked();
    await page.clock.runFor(1100);
    await gate.attempted('fetch');
    await gate.off();
    await gate.noSend();
    expect(gate.documents).toHaveLength(1);
  });

  for (const { label, action, blocked, readable } of [
    { label: 'saved Allow during acknowledgement', action: 'ack' },
    { label: 'failed write with readable grant', action: 'ack', blocked: 'writes' },
    { label: 'dialog Allow with failed writes', action: 'allow', blocked: 'writes' },
    { label: 'Save on with failed writes', action: 'save', blocked: 'writes' },
    { label: 'dialog Allow with blocked reads', action: 'allow', blocked: 'reads' },
    { label: 'Save on with blocked reads', action: 'save', blocked: 'reads' },
    { label: 'dialog Allow with readable denial', action: 'allow', blocked: 'writes', readable: 'denial' },
    { label: 'notice failure followed by Allow', action: 'notice', blocked: 'writes' },
    { label: 'notice failure with readable denial followed by dismissal', action: 'dismiss', blocked: 'writes', readable: 'denial' },
    { label: 'notice failure followed by Decline', action: 'decline', blocked: 'writes' },
  ]) {
    test('Allow after sealing reloads only with a readable grant (' + label + ')', async ({ page, baseURL }) => {
      const onNotice = ['notice', 'dismiss', 'decline'].includes(action);
      const gate = await delayedAnalytics(page, baseURL, {
        initial: action === 'ack' ? 'US' : 'saved',
        path: onNotice || action === 'ack' ? '/privacy/' : '/',
      });
      const toggle = dialog(page).getByRole('switch');
      const state = page.locator('#analytics-state');
      if (!onNotice) await gate.hold();
      if (action === 'ack') {
        await noticeChoice(page, consent.decline);
        await expect(noted(page)).toHaveText(consent.noted);
        if (blocked) await change(page, grant());
      } else if (readable && !onNotice) {
        await storageMode(page, { reads: 'once' });
        await otherTab(page, denial);
      } else if (onNotice) {
        // Arm the held value at the end of the grant so its timer runs after expiry.
        await page.clock.runFor(await remainingGrant(page) - 100);
        await gate.hold('expiry');
        await page.clock.runFor(100);
        if (readable) await change(page, denial);
      } else {
        await storageMode(page, { failWrites: true });
        await preferences(page, consent.decline);
        await change(page, 'remove');
      }
      await gate.off();
      await storageMode(page, { failWrites: blocked === 'writes', reads: blocked === 'reads' ? 'blocked' : 'ok' });
      if (action !== 'ack') {
        if (onNotice) {
          const notice = banner(page);
          const viewports = [[390, 844], [844, 390], [180, 640]];
          const overflow = () => notice.evaluate(node => [node, document.documentElement]
            .map(element => element.scrollWidth - element.clientWidth));
          const baseline = [];
          for (const [width, height] of viewports) {
            await page.setViewportSize({ width, height });
            baseline.push(await overflow());
          }
          // Too short for the whole notice: the message below the buttons has to be brought into view.
          await page.setViewportSize({ width: 180, height: 240 });
          await noticeChoice(page, consent.allow);
          await expect(noted(page)).toHaveText(allowNotSaved);
          await expect(noted(page)).toBeInViewport({ ratio: 0.5 });
          await expect(banner(page).getByText(allowNotSaved, { exact: true })).toHaveCount(1);
          await expect(noticeStatus(page)).toHaveText(consent.notice);
          await expect(policyStatus(page)).toHaveText(allowNotSaved);
          await page.clock.runFor(1100);
          await expect(noted(page)).toBeVisible();
          for (const [index, [width, height]] of viewports.entries()) {
            await page.setViewportSize({ width, height });
            for (const [element, value] of (await overflow()).entries()) {
              // The notice's fractional width can round to one pixel; the page may already be too wide.
              expect(value).toBeLessThanOrEqual(element ? baseline[index][element] : 1);
            }
            await expect(notice.getByRole('button')).toHaveCount(4);
            for (const control of await notice.getByRole('button').all()) {
              await control.scrollIntoViewIfNeeded();
              await expect(control).toBeInViewport();
            }
          }
          await openNotice(page);
          await expect(state).toHaveText(allowNotSaved);
          await choose(page, consent.closePreferences);
          await expect(noted(page)).toBeVisible();
        } else {
          await settings(page).click();
          if (action === 'save') await toggle.check();
          else {
            // Too short for the whole dialog: with the buttons in view, the status above them is not.
            await page.setViewportSize({ width: 390, height: 260 });
            await dialog(page).getByRole('button', { name: consent.allow, exact: true }).scrollIntoViewIfNeeded();
            await expect(state).not.toBeInViewport();
          }
          await choose(page, action === 'save' ? consent.save : consent.allow);
          await expect(dialog(page)).toBeVisible();
          await expect(toggle).not.toBeChecked();
          await expect(state).toHaveText(allowNotSaved);
          await expect(state).toBeVisible();
          await expect(state).toBeInViewport();
        }
        expect(gate.documents).toHaveLength(1);
        await gate.off();
        await gate.noSend();
        await storageMode(page, { reads: 'ok', failWrites: false });
        if (blocked === 'reads') {
          expect((await savedChoice(page)).value).toBe('granted');
          await change(page, 'remove');
        }
        if (action === 'dismiss') {
          await noticeChoice(page, consent.closeNotice);
          await expect(banner(page)).toBeHidden();
          await expect(state).toHaveText(consent.status.denied);
          expect(await savedChoice(page)).toEqual(denial);
          await gate.noSend();
          return;
        }
        if (action === 'decline') {
          await noticeChoice(page, consent.decline);
          await expect(noted(page)).toHaveText(consent.noted);
          await page.clock.runFor(1000);
          await expect(banner(page)).toBeHidden();
          expect(await savedChoice(page)).toEqual(denial);
          await gate.noSend();
          return;
        }
      }
      if (action === 'ack') await settings(page).click();
      const allow = onNotice ? () => noticeChoice(page, consent.allow) : () => choose(page, consent.allow);
      // The tag's start is scheduled at load: the clock must not move before that.
      await Promise.all([page.waitForEvent('load'), allow()]);
      await gate.attempted('beacon', onNotice ? 'expiry' : 'old');
      await page.clock.runFor(1600);
      await gate.loaded();
      expect(await page.evaluate(() => window.dataLayer.map(args => args[0]))).toEqual(['set', 'consent', 'consent', 'js', 'config']);
      await gate.hold('new');
      await page.clock.runFor(100);
      await expect.poll(() => gate.reached('new')).toEqual(['fetch', 'image', 'script']);
      expect(gate.reached('old')).toEqual([]);
      expect(gate.reached('expiry')).toEqual([]);
      expect(gate.routes.filter(url => url === tagUrl)).toHaveLength(2);
      expect(gate.documents).toHaveLength(2);
    });
  }

  test('Allow during the acknowledgement reloads once when the server is slow', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL, { initial: 'US' });
    await noticeChoice(page, consent.decline);
    await expect(noted(page)).toHaveText(consent.noted);
    await gate.off();
    const reloads = [];
    await page.route('**/privacy/', route => { reloads.push(route); });
    // Playwright cannot run code in a page whose navigation is pending: another tab's write makes the page refresh again.
    await page.evaluate(() => window.addEventListener('storage', () => console.log('refreshed again')));
    await settings(page).click();
    const allowed = choose(page, consent.allow);
    await expect.poll(() => reloads.length).toBe(1);
    // Opened only now: Chromium stalls clicks in a background tab.
    const other = await page.context().newPage();
    await other.goto(baseURL + '/robots.txt');
    await Promise.all([
      page.waitForEvent('console', message => message.text() === 'refreshed again'),
      change(other, grant()),
    ]);
    await page.waitForTimeout(300);
    expect(reloads).toHaveLength(1);
    await Promise.all([page.waitForEvent('load'), reloads[0].continue(), allowed]);
    await page.clock.runFor(1600);
    await gate.loaded();
    expect(gate.documents).toHaveLength(2);
  });

  test('a stopped reload starts again after a new grant in another tab', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL, { initial: 'US' });
    await noticeChoice(page, consent.decline);
    await expect(noted(page)).toHaveText(consent.noted);
    let stopped = 0;
    await page.route('**/privacy/', route => { stopped += 1; return route.abort('aborted'); });
    await settings(page).click();
    await choose(page, consent.allow);
    await expect.poll(() => stopped).toBe(1);
    await gate.off();
    await otherTab(page, denial);
    await page.unroute('**/privacy/');
    await Promise.all([page.waitForEvent('load'), otherTab(page, grant(), { reload: true })]);
    await page.clock.runFor(1600);
    await gate.loaded();
    expect(gate.documents).toHaveLength(2);
  });

  test('failed Allow seals a newly discovered denial before focus changes', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL);
    const focus = [];
    page.on('console', message => {
      if (message.text().startsWith('analytics-focus ')) focus.push(message.text());
    });
    await settings(page).focus();
    await settings(page).click();
    await change(page, denial);
    await storageMode(page, { failWrites: true });
    await dialog(page).evaluate((node, policy) => {
      document.addEventListener('focusin', event => {
        if (event.target.matches('#site-footer [data-analytics-settings]')) console.debug('analytics-focus returned');
      });
      const close = node.close;
      node.close = function () {
        const sealed = document.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content === policy;
        console.debug('analytics-focus', sealed ? 'sealed at close' : 'unsealed at close');
        window.__delayedTag.send('close');
        close.call(this);
      };
    }, addedPolicy);
    const release = Promise.withResolvers();
    await page.route(baseURL + '/privacy/', async route => {
      await release.promise;
      await route.fallback();
    });
    try {
      await dialog(page).getByRole('button', { name: consent.allow, exact: true }).dispatchEvent('click');
      await expect.poll(() => focus.slice(0, 2)).toEqual(['analytics-focus sealed at close', 'analytics-focus returned']);
    } finally {
      release.resolve();
    }
    await expect.poll(() => gate.documents).toHaveLength(2);
    await gate.attempted('fetch', 'close');
    await gate.noExitSend();
    await statusIs(page, 'denied');
    await gate.off();
  });

  test('a grant removed before the regional answer leaves analytics off without a pending status', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL, { initial: 'pending', pendingPolicy: true });
    await otherTab(page, 'remove');
    await statusIs(page, 'undecided');
    await expect(noticeStatus(page)).toHaveText(consent.notice);
    await Promise.all([
      page.waitForEvent('requestfinished', request => new URL(request.url()).pathname === policyPath),
      gate.answerPolicy(),
    ]);
    await page.clock.runFor(1600);
    await statusIs(page, 'undecided');
    await gate.off();
    expect(gate.documents).toHaveLength(1);
  });

  test('a regional answer finds a refusal while away and withdraws in place', async ({ page, baseURL }) => {
    const gate = await delayedAnalytics(page, baseURL, { initial: 'pending', pendingPolicy: true });
    await hide(page);
    await gate.hold();
    // Store the other tab's refusal before its storage event reaches this page.
    await change(page, denial);
    await statusIs(page, 'granted');
    const [answered] = await Promise.all([
      page.waitForEvent('requestfinished', request => new URL(request.url()).pathname === policyPath),
      gate.answerPolicy(),
    ]);
    expect((await answered.response()).ok()).toBe(true);
    await statusIs(page, 'denied');
    await expect(page.locator('head meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute('content', addedPolicy);
    await gate.off();
    await page.clock.runFor(100);
    await gate.attempted('fetch');
    await gate.attempted('image');
    await gate.attempted('script');
    await gate.noExitSend();
    expect(gate.documents).toHaveLength(1);
  });

  for (const path of ['/', '/privacy/', '/trademarks/', '/withdrawal-missing/']) {
    test('site resources still load after sealing (' + path + ')', async ({ page, baseURL }) => {
      const pendingPolicy = path === '/privacy/';
      const gate = await delayedAnalytics(page, baseURL, { path, initial: pendingPolicy ? 'pending' : 'saved', pendingPolicy });
      await storageMode(page, { failWrites: true });
      await settings(page).dispatchEvent('click');
      await choose(page, consent.decline);
      if (pendingPolicy) {
        await policyStatus(page).evaluate(node => {
          window.__answered = false;
          new MutationObserver(() => { window.__answered = true; }).observe(node, { childList: true });
        });
        // The site treats a refused check like a "not US" answer, so require the answer itself.
        const [answered] = await Promise.all([
          page.waitForEvent('requestfinished', request => new URL(request.url()).pathname === policyPath),
          gate.answerPolicy(),
        ]);
        expect((await answered.response()).ok()).toBe(true);
        await expect.poll(() => page.evaluate(() => window.__answered)).toBe(true);
        await statusIs(page, 'denied');
      }
      expect(await page.evaluate(async path => {
        const response = await fetch(path + '?after-withdrawal');
        return [response.ok, await response.json()];
      }, policyPath)).toEqual([true, { mode: 'opt-in' }]);
      expect(await page.evaluate(() => new Promise(resolve => {
        const link = document.querySelector('link[rel="stylesheet"]').cloneNode();
        link.href += '?after-withdrawal';
        link.onload = () => resolve(true);
        link.onerror = () => resolve(false);
        document.head.append(link);
      }))).toBe(true);
      // A preload obeys script-src like the script itself, without running the site's code twice.
      expect(await page.evaluate(() => new Promise(resolve => {
        const link = document.createElement('link');
        link.rel = 'modulepreload';
        link.href = document.querySelector('script[type="module"][src^="/_astro/"]').src + '?after-withdrawal';
        link.onload = () => resolve(true);
        link.onerror = () => resolve(false);
        document.head.append(link);
      }))).toBe(true);
      if (path === '/') {
        const art = page.locator('#status picture img');
        await art.scrollIntoViewIfNeeded();
        await expect.poll(() => art.evaluate(img => ({
          decoded: img.complete && img.naturalWidth > 0,
          local: new URL(img.currentSrc, location.href).origin === location.origin,
        }))).toEqual({ decoded: true, local: true });
        const [response] = await Promise.all([
          page.waitForResponse(response => response.url().startsWith(baseURL + '/_astro/forge.')
            && new URL(response.url()).search === '?after-withdrawal'),
          art.evaluate(async img => {
            const source = new URL(img.currentSrc);
            source.search = '?after-withdrawal';
            const copy = new Image();
            copy.src = source.href;
            await copy.decode();
          }),
        ]);
        expect(response.ok()).toBe(true);
      }
      await expect(page.locator('head meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute('content', addedPolicy);
      await gate.off();
      await gate.noSend();
    });
  }
});
