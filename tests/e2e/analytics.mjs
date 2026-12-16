import { expect } from '@playwright/test';
import { consent } from '../../src/content/privacy.ts';
import { choiceKey } from '../../src/data/analytics.ts';
import { tagUrl } from '../fixtures/analytics.mjs';

export { tagUrl };
export const banner = page => page.locator('[data-analytics-banner]');
export const dialog = page => page.getByRole('dialog', { name: consent.heading });
export const policyStatus = page => page.locator('main [data-analytics-status]');
export const savedChoice = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), choiceKey);
export const settings = page => page.locator('#site-footer').getByRole('button', { name: consent.settings });

export async function watchRequests(page, baseURL, tagScript = '/* GA test tag */', { serverPolicy = false } = {}) {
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
    const url = route.request().url();
    if (new URL(url).origin === localOrigin) return route.fallback();
    if (url === tagUrl) return route.fulfill({ contentType: 'text/javascript', body: tagScript });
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
