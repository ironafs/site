import { expect } from '@playwright/test';
import { consent } from '../../src/content/privacy.ts';
import { choiceKey } from '../../src/data/analytics.ts';
import { policyPath } from '../../src/hosting/policy.mjs';
import { collectors, mockTag, probePath, tagUrl } from '../fixtures/analytics.mjs';

export { tagUrl };
export const banner = page => page.locator('[data-analytics-banner]');
export const dialog = page => page.getByRole('dialog', { name: consent.heading });
export const policyStatus = page => page.locator('main [data-analytics-status]');
export const savedChoice = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), choiceKey);
export const settings = page => page.locator('#site-footer').getByRole('button', { name: consent.settings });

const expectedMeasurementId = 'G-RZM2LM714L';
const cookieMaxAge = 2592000;

export function expectedCookies(hostname) {
  const production = hostname === 'www.ironafs.org';
  const prefix = production ? 'ironafs' : 'ironafs_nonprod';
  const names = [prefix + '_ga', prefix + '_ga_' + expectedMeasurementId.slice(2)];
  const domain = production ? '.ironafs.org' : hostname;
  return { production, prefix, names, domain, maxAge: cookieMaxAge };
}

export async function watchRequests(page, baseURL, tagScript = '/* GA test tag */', { serverPolicy = false, routed } = {}) {
  const localOrigin = new URL(baseURL).origin;
  const external = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (['http:', 'https:'].includes(url.protocol) && url.origin !== localOrigin) external.push(url.href);
  });
  if (!serverPolicy) {
    await page.route('**/privacy/analytics-policy', route => route.fulfill({ json: { mode: 'opt-in' } }));
  }
  // Exercise the browser's CSP and the site's actual loader without sending test visits to Google.
  await page.route(/^https?:\/\//, route => {
    const url = new URL(route.request().url());
    if (url.origin === localOrigin) return route.fallback();
    routed?.push(url.href);
    if (url.href === tagUrl) return route.fulfill({ contentType: 'text/javascript', body: tagScript });
    if (routed && url.pathname === probePath + 'script' && url.origin === new URL(tagUrl).origin) {
      return route.fulfill({ contentType: 'text/javascript', body: '/* analytics probe */' });
    }
    if (routed && url.pathname.startsWith(probePath) && collectors.includes(url.origin)) {
      if (url.pathname === probePath + 'image') {
        return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
      }
      return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' } });
    }
    return route.abort();
  });
  return external;
}

export async function openNotice(page) {
  const manage = banner(page).getByRole('button', { name: consent.manage });
  await manage.click();
  await expect(dialog(page)).toBeVisible();
  return manage;
}

export async function choose(page, button) {
  await dialog(page).getByRole('button', { name: button, exact: true }).click();
}

// Keep the real load event and the browser's policy fetch. Only the image
// holding load and the callbacks that could start the tag wait for the test.
export async function holdAnalytics(page, baseURL, delivery, {
  serverPolicy = false, sharedClock = false, webkitRedirect = false,
} = {}) {
  const { origin, host, hostname } = new URL(baseURL);
  const external = await watchRequests(page, origin, mockTag, { serverPolicy });
  const tags = [];
  const policies = [];
  const documents = [];
  const errors = [];
  const expectedErrors = webkitRedirect ? [`/${host}${policyPath} due to access control checks.`] : [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url() === tagUrl) tags.push(request);
    if (request.url() === origin + policyPath) policies.push(request);
  });
  // WebKit can report a navigation request twice when the URL has a fragment.
  // Count each document response once.
  page.on('response', response => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents.push(response);
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (!sharedClock) {
    const now = Date.now();
    await page.clock.install({ time: now - 60000 });
    await page.clock.pauseAt(now);
  }
  await page.addInitScript(({ delivery, policyPath, tagUrl }) => {
    document.addEventListener('DOMContentLoaded', () => {
      const image = new Image(1, 1);
      image.loading = 'eager';
      image.src = '/privacy/load-' + Math.random() + '.svg';
      document.body.append(image);
    }, { once: true });

    const state = window.__analytics = { jobs: [], inserted: [], fetches: [], loaded: false };
    const fetch = window.fetch;
    window.fetch = function (input, init) {
      if (new URL(input.url ?? input, location.href).pathname === policyPath) {
        const { cache, credentials, redirect, signal } = init ?? {};
        state.fetches.push({ cache, credentials, redirect, signal: signal instanceof AbortSignal });
      }
      return fetch.apply(this, arguments);
    };

    // A script or connection hint can be removed again before the next assertion.
    const selector = 'script[src],link[href]';
    const record = node => {
      if (node.matches('script[src]') && new URL(node.src).origin !== location.origin) state.inserted.push(node.src);
      if (node.matches('link[href]') && new URL(node.href).origin !== location.origin
        && /preconnect|dns-prefetch|prefetch|preload|prerender/i.test(node.rel)) state.inserted.push(node.href);
    };
    new MutationObserver(records => {
      for (const change of records) {
        if (change.type === 'attributes') record(change.target);
        for (const node of change.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.matches(selector)) record(node);
          node.querySelectorAll(selector).forEach(record);
        }
      }
    }).observe(document, { subtree: true, childList: true, attributeFilter: ['src', 'href', 'rel'] });
    document.addEventListener('load', event => {
      if (event.target.src === tagUrl) state.loaded = true;
    }, true);

    // Keep cancelled callbacks callable. A browser may already have queued
    // their delivery when permission changes.
    const register = (kind, callback, options) => {
      const id = 10000 + state.jobs.length;
      state.jobs.push({ id, kind, callback, options, at: Date.now(), cancelled: false });
      return id;
    };
    const cancel = (id, method) => {
      const job = state.jobs.find(job => job.id === id);
      if (job) job.cancelled = job.cancelled ? [job.cancelled, method] : method;
      return !!job;
    };
    window.requestIdleCallback = delivery === 'idle' ? (callback, options) => register('idle', callback, options) : undefined;
    window.cancelIdleCallback = id => cancel(id, 'cancelIdleCallback');
    const schedule = window.setTimeout;
    const clear = window.clearTimeout;
    window.setTimeout = function (callback, ms) {
      if (ms === 200) return register('timer', callback, ms);
      return schedule.apply(this, arguments);
    };
    window.clearTimeout = function (id) {
      if (!cancel(id, 'clearTimeout')) clear.call(this, id);
    };
  }, { delivery, policyPath, tagUrl });

  let image;
  const pattern = origin + '/privacy/load-*.svg';
  await page.route(pattern, route => { image = route; });
  const release = async () => {
    const held = image;
    image = undefined;
    await held.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    await page.waitForLoadState('load');
    expect(await page.evaluate(() => document.readyState)).toBe('complete');
  };
  const close = async () => {
    await image?.abort().catch(() => {});
    await page.unroute(pattern);
  };

  const { production, prefix, names, domain } = expectedCookies(hostname);
  const cookies = async () => (await page.context().cookies())
    .filter(cookie => names.includes(cookie.name) || cookie.value === 'mock')
    .map(({ name, value, domain, path, expires }) => ({ name, value, domain, path, expires }))
    .sort((a, b) => a.name.localeCompare(b.name));

  let visits = 0;
  let checks = 0;
  let starts = 0;
  let before;
  let registrations;
  async function hold(navigate, policy = false) {
    before = await cookies();
    registrations = [];
    visits++;
    if (policy) checks++;
    await navigate({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => !!image).toBe(true);
    expect(image.request().resourceType()).toBe('image');
    expect(await page.evaluate(() => document.readyState)).toBe('interactive');
    await expect(settings(page)).toBeVisible();
    await expect(settings(page)).toBeEnabled();
    expect(documents).toHaveLength(visits);
    if (policy) await expect.poll(() => policies.length).toBe(checks);
    expect(policies).toHaveLength(checks);
    expect(await page.evaluate(() => window.__analytics.fetches)).toEqual(policy ? [
      { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: true },
    ] : []);
    if (policy) {
      const request = policies.at(-1);
      expect(request.method()).toBe('GET');
      expect(await request.headerValue('cookie')).toBeNull();
      // WebKit hides the request cookie. Mock routes can still be pending,
      // and a refused redirect may have no response for Playwright to inspect.
      const response = serverPolicy ? await request.response() : null;
      if (response) expect(await response.headerValue('x-test-cookie')).toBe('absent');
    }
    if (webkitRedirect) await expect.poll(() => errors).toEqual(expectedErrors);
    await jobs([]);
  }

  async function jobs(expected) {
    const log = await page.evaluate(() => window.__analytics.jobs.map(({ callback, ...job }) => job));
    expect(log).toHaveLength(expected.length);
    const current = log.map(({ cancelled, ...registration }) => registration);
    expect(current.slice(0, registrations.length)).toEqual(registrations);
    registrations = current;
    for (const [index, state] of expected.entries()) {
      const method = delivery === 'idle' ? 'cancelIdleCallback' : 'clearTimeout';
      expect(log[index]).toEqual({
        id: 10000 + index, at: expect.any(Number), kind: delivery,
        options: delivery === 'idle' ? { timeout: 1500 } : 200,
        cancelled: state === 'cancelled' ? method : false,
      });
    }
  }

  const attempts = () => {
    expect(external).toEqual(Array(starts).fill(tagUrl));
    expect(documents).toHaveLength(visits);
    expect(policies).toHaveLength(checks);
    expect(errors).toEqual(expectedErrors);
  };
  async function zero(...expected) {
    expect(await page.evaluate(() => 'dataLayer' in window), 'queue before delivery').toBe(false);
    expect(await page.evaluate(() => window.__analytics.inserted)).toEqual([]);
    await expect(page.locator('script[src*="googletagmanager"]')).toHaveCount(0);
    // Withdrawal can clear the previous document's cookies during navigation.
    for (const cookie of await cookies()) {
      if (cookie.value === 'mock') expect(before).toContainEqual(cookie);
    }
    attempts();
    await jobs(expected);
  }
  async function load(...expected) {
    await zero();
    await release();
    await zero(...expected);
  }

  const fire = (index, didTimeout) => page.evaluate(({ index, didTimeout }) => {
    const job = window.__analytics.jobs[index];
    if (job.kind === 'idle') job.callback({ didTimeout, timeRemaining: () => didTimeout ? 0 : 40 });
    else job.callback();
  }, { index, didTimeout });

  async function drain(cancelled = 0) {
    const expected = Array(cancelled).fill('cancelled');
    await zero(...expected);
    for (const timeout of [false, true]) {
      if (timeout) await page.clock.fastForward(1600);
      for (let i = 0; i < cancelled; i++) await fire(i, timeout);
      await zero(...expected);
    }
  }

  async function checkOne() {
    attempts();
    await jobs(registrations.map((_, index) => index === registrations.length - 1 ? 'waiting' : 'cancelled'));
    expect(tags).toHaveLength(starts);
    expect(await tags.at(-1).headerValue('referer')).toBeNull();
    const result = await page.evaluate(id => ({
      disabled: window['ga-disable-' + id],
      commands: window.dataLayer.map(args => Array.from(args)),
      inserted: window.__analytics.inserted,
      scripts: Array.from(document.querySelectorAll('script[src*="googletagmanager"]'),
        tag => [tag.src, tag.async, tag.referrerPolicy]),
      referrer: document.referrer,
    }), expectedMeasurementId);
    expect(result.disabled).toBe(false);
    expect(result.inserted).toEqual([tagUrl]);
    expect(result.scripts).toEqual([[tagUrl, true, 'no-referrer']]);
    const cookieSettings = {
      cookie_expires: cookieMaxAge, cookie_update: false, cookie_path: '/', cookie_prefix: prefix,
      ...(!production && { cookie_domain: 'none' }),
    };
    const fields = { page_location: origin + '/privacy/', page_referrer: /^https?:/.test(result.referrer) ? origin + '/' : '' };
    expect(result.commands).toEqual([
      ['set', { ...fields, ...cookieSettings }],
      ['consent', 'default', { analytics_storage: 'denied', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' }],
      ['consent', 'update', { analytics_storage: 'granted' }],
      ['js', expect.any(Date)],
      ['config', expectedMeasurementId, {
        allow_google_signals: false, allow_ad_personalization_signals: false, ...cookieSettings,
      }],
    ]);
    expect(Number.isFinite(result.commands[3][1].getTime())).toBe(true);
    expect(JSON.stringify(result.commands)).not.toMatch(/private-(value|fragment|source)/);
    const active = await cookies();
    if (before.length) expect(active).toEqual(before);
    else {
      expect(active.map(({ expires, ...cookie }) => cookie)).toEqual(names.map(name => ({
        name, domain, path: '/', value: 'mock',
      })));
      for (const cookie of active) {
        expect(cookie.expires).toBeGreaterThan(Date.now() / 1000);
        expect(cookie.expires).toBeLessThanOrEqual(Date.now() / 1000 + cookieMaxAge + 1);
      }
    }
  }

  async function one({ cancelled = 0, timeout = false } = {}) {
    const expected = [...Array(cancelled).fill('cancelled'), 'waiting'];
    await zero(...expected);
    if (timeout) await page.clock.fastForward(1600);
    else if (delivery === 'timer') await page.clock.fastForward(200);
    for (let i = 0; i < cancelled; i++) await fire(i, timeout);
    await zero(...expected);
    await fire(cancelled, timeout);
    starts++;
    await expect.poll(() => page.evaluate(() => window.__analytics.loaded)).toBe(true);
    await checkOne();
    await page.clock.fastForward(1600);
    await fire(cancelled, !timeout);
    await jobs(expected);
    await checkOne();
  }
  return { external, documents, delivery, hold, close, load, zero, drain, fire, one, checkOne, attempts };
}
