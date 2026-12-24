import { defineConfig } from '@playwright/test';

const port = Number(process.env.PORT || 4321);
// A request that Playwright's router misses, such as one sent while a page is left, must not leave the machine.
const offline = 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1';
const chromium = {
  browserName: 'chromium',
  launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-proxy-server', '--host-resolver-rules=' + offline] },
};
const testIgnore = ['cookie-hosts.spec.mjs'];

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 2,
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: {
    command: 'node tests/e2e/serve.mjs',
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
  },
  projects: [
    // No WebGL at all: runs only the hero-shell and rustword specs' [no-webgl] tests (they skip everything else here).
    {
      name: 'chromium-nowebgl',
      testMatch: ['hero-shell.spec.mjs', 'rustword.spec.mjs'],
      testIgnore,
      use: { browserName: 'chromium', launchOptions: { args: ['--disable-gpu', '--disable-webgl'] }, viewport: { width: 1440, height: 900 } },
    },
    { name: 'chromium-desktop', testIgnore, use: { ...chromium, viewport: { width: 1440, height: 900 } } },
    { name: 'webkit-desktop', testIgnore, use: { browserName: 'webkit', viewport: { width: 1440, height: 900 } } },
    { name: 'chromium-phone', testIgnore, use: { ...chromium, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: 'webkit-phone', testIgnore, use: { browserName: 'webkit', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    {
      name: 'chromium-hosts',
      testMatch: ['cookie-hosts.spec.mjs'],
      use: {
        ...chromium,
        viewport: { width: 1440, height: 900 },
        launchOptions: { args: [...chromium.launchOptions.args, '--host-resolver-rules=MAP *.ironafs.org 127.0.0.1, ' + offline] },
      },
    },
  ],
});
