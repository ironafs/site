import { consoleLines } from '../content/expected.mjs';
import { test, expect } from '@playwright/test';
import { phoneInputs, watchHero, settle, withoutScene } from './util.mjs';

// The phone tier: lighter effects, a frame-rate fallback, and reduced motion keeping the poster.
// Run on the phone projects. ?test shows the limits (data-limits) and turns the frame-rate watchdog off (software
// GL is far below 30 fps); ?test&fps=30 turns it on.
const LINES = consoleLines;
const hero = page => page.locator('#hero');
const posterOpacity = page => page.locator('img.hero-poster, .hero-poster img').first().evaluate(el => Number(getComputedStyle(el).opacity));

test.beforeEach(() => {
  test.skip(test.info().project.name !== 'chromium-phone', 'the phone tier runs on the chromium phone profile');
});

test.describe('the limits', () => {
  test.use({ deviceScaleFactor: 3 });
  test('pixel ratio <= 1.5, embers <= 120, fire <= 400, no haze pass, a 1024 shadow map', async ({ page }) => {
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await phoneInputs(page);
    await page.goto('/?test');
    expect(await page.evaluate(() => devicePixelRatio)).toBe(3);
    await expect(hero(page)).toHaveAttribute('data-limits', /.+/, { timeout: 30_000 });
    const limits = JSON.parse(await hero(page).getAttribute('data-limits'));
    expect(limits.tier).toBe('phone');
    expect(limits.dpr).toBeLessThanOrEqual(1.5);
    expect(limits.embers).toBeLessThanOrEqual(120);
    expect(limits.fire).toBeLessThanOrEqual(400);
    expect(limits.haze).toBe(false);
    expect(limits.shadow).toBe(1024);
    expect(await hero(page).getAttribute('data-fps-floor'), 'phones keep the 30 fps floor').toBe('30');
    expect(errors).toEqual([]);
  });
});

test('a coarse pointer is a phone even on a wide screen (tierFor)', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width: 1100, height: 800 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await phoneInputs(page);
  await page.goto('/?test');
  await expectTierQueries(page, 1100, true);
  await expect(page.locator('#hero')).toHaveAttribute('data-limits', /.+/, { timeout: 30_000 });
  expect(JSON.parse(await page.locator('#hero').getAttribute('data-limits')).tier).toBe('phone');
  await context.close();
});

// A device below its floor, made certain: a floor no display reaches (?test&fps=1000), so the watchdog's verdict never
// depends on the host. No CPU throttling: the 40x startup throttle it used to carry made the first
// frame late enough on a loaded 2-core runner that the loader's 12 s load watchdog (loader.ts WATCHDOG_MS) ended the
// intro first, and the test then failed on `live` (CI runs 44861742608 and 44861720720); the forced floor alone
// guarantees a result below it.
test('the frame-rate watchdog: a scene below its floor stops, the poster shows and the console completes', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(() => {
    window.__live = null;
    window.__ended = null;
    window.addEventListener('DOMContentLoaded', () => {
      const h = document.getElementById('hero');
      new MutationObserver(() => {
        if (h.dataset.scene === 'live' && window.__live === null) window.__live = performance.now();
        if (window.__live !== null && window.__ended === null && h.dataset.scene !== 'live') window.__ended = performance.now();
      }).observe(h, { attributes: true, attributeFilter: ['data-scene'] });
    });
  });
  await phoneInputs(page);
  await page.goto('/?test&fps=1000');
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled', { timeout: 60_000 });
  const { live, ended } = await page.evaluate(() => ({ live: window.__live, ended: window.__ended }));
  expect(live, 'the scene went live (the watchdog, not the load watchdog, ended it)').not.toBeNull();
  expect(ended, 'the scene ended').not.toBeNull();
  // the 2 s window opens once the idle warm-up compile has resolved (a link hitch there is no verdict on the frame
  // rate): at most the idle wait (1 s) + the compile's cap (3 s, scene.ts WARM_TIMEOUT_MS) + the window (2 s), and
  // the timer slack of a busy main thread
  expect(ended - live, 'the scene stopped within 8 s of its first frame (the warm-up compile and the 2 s window)').toBeLessThan(8000);
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await expect(hero(page)).not.toHaveAttribute('data-scene', /.*/);
  await expect.poll(() => posterOpacity(page)).toBe(1);
  await expect(page.locator('#console-typed .line')).toHaveCount(LINES.length);
  expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
  expect(errors).toEqual([]);
});

test('a healthy frame rate keeps the scene (the watchdog does not fire on a device that holds its floor)', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  test.setTimeout(150_000);
  // a floor the machine holds: ~90 fps on a laptop, but under 10 fps on a 2-core CI runner (software GL)
  await phoneInputs(page);
  await page.goto('/?test&fps=1');
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 30_000 });
  await expect.poll(async () => Number(await hero(page).getAttribute('data-t')), { timeout: 100_000 }).toBeGreaterThan(4); // past the 2 s window
  await expect(hero(page)).toHaveAttribute('data-scene', 'live');
  await expect(page.locator('#hero canvas.hero-canvas')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('reduced motion on a first visit: no canvas, no scene code, the poster and a complete console', async ({ page }) => {
  const watch = await watchHero(page);
  const errors = [];
  const requests = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('request', r => requests.push(r.url()));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/?test');
  await page.waitForTimeout(4000);
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await expect(hero(page)).not.toHaveAttribute('data-scene', /.*/);
  expect(requests.filter(u => /three|scene|stage/i.test(u))).toEqual([]);
  expect((await watch.poster()).probes).toBe(0);
  await expect.poll(() => posterOpacity(page)).toBe(1);
  expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
  expect(errors).toEqual([]);
});

const seenVisit = page => page.addInitScript(() => localStorage.setItem('ironafs-intro-seen', '1'));
const weak = { deviceMemory: 2 };
const change = (page, inputs) => page.evaluate(inputs => { window.__changePhone(inputs); }, inputs);

async function expectTierQueries(page, width, touch) {
  expect(await page.evaluate(() => [
    matchMedia('(max-width: 899px)').matches, matchMedia('(pointer: coarse)').matches,
  ])).toEqual([width <= 899, touch]);
}

async function expectWait(page, opening = true) {
  await expect(hero(page)).toHaveAttribute('data-await-melt', '');
  if (opening) await expect(hero(page)).toHaveAttribute('data-phase', 'chip');
  await expect(page.locator('#console-typed')).toHaveText('');
  await expect(page.locator('#console-typed .caret')).toHaveCount(1);
}

test('a capable first visit requests the hero only after load and idle', async ({ page }) => {
  await phoneInputs(page);
  const watch = await watchHero(page);
  await watch.idle('/?test', () => expectWait(page));
  const state = await watch.live('chip');
  expect(state.probes).toBe(1);
  expect(state.phone.acquired).toBe(1);
  expect(state.events).toEqual([]);
  expect(state.seen).toBeNull();
  await expectWait(page, false);
});

test('a weak first visit types once and stays on the poster past the visible deadline', async ({ page }) => {
  await phoneInputs(page, weak);
  const watch = await watchHero(page);
  await watch.idle('/', () => expectWait(page));
  const start = await watch.read();
  expect(start.attempts).toEqual([]);
  expect(start.probes).toBe(0);
  expect(start.events).toEqual(['no-scene']);
  expect(start.seen).toBeNull();
  const refused = { typed: true, waits: 1, events: ['no-scene'] };
  await watch.poster(refused);
  await expect(hero(page)).toBeInViewport();
  expect(await page.evaluate(() => document.hidden)).toBe(false);
  await page.waitForTimeout(12_500);
  await expect(hero(page)).toBeInViewport();
  expect((await watch.poster(refused)).probes).toBe(0);
});

for (const visit of ['first', 'return']) {
  test('the ' + visit + ' visit samples changed hints at idle even with ?test', async ({ page }) => {
    if (visit === 'return') await seenVisit(page);
    await phoneInputs(page);
    const watch = await watchHero(page);
    await watch.idle('/?test', async () => {
      if (visit === 'first') await expectWait(page);
      await change(page, { saveData: true });
    });
    const state = await watch.read();
    expect(state.probes).toBe(0);
    expect(state.attempts).toEqual([]);
    expect(state.phone.reads.filter(key => key === 'saveData')).toHaveLength(1);
    await watch.poster(visit === 'first' ? { typed: true, waits: 1, events: ['no-scene'] } : { seen: '1' });
  });
}

// Give each row its own storage and HTTP cache. A return starts cooled, so always wait for the real idle callback.
async function returns(browser, cases, { admit = false, probes = admit ? 1 : 0, width = 390, touch = true } = {}) {
  test.setTimeout(45_000 * cases.length + 30_000);
  for (const inputs of cases) {
    await test.step(JSON.stringify(inputs), async () => {
      const context = await browser.newContext({
        baseURL: test.info().project.use.baseURL, viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch,
      });
      try {
        const page = await context.newPage();
        await seenVisit(page);
        await phoneInputs(page, inputs);
        const watch = await watchHero(page);
        await watch.idle('/?test', () => expectTierQueries(page, width, touch));
        const state = await watch.read();
        expect(state.probes).toBe(probes);
        const gl = state.phone;
        expect(gl.acquired).toBe(['null', 'throw'].includes(inputs.context) ? 0 : probes);
        if (inputs.context === 'null') expect(gl.returnedNull).toBe(true);
        if (inputs.context === 'lost') expect(gl.alreadyLost).toBe(true);
        if (inputs.renderer === 'native') expect(gl.swiftShader).toBe(true);
        if (!admit) expect(state.attempts).toEqual([]);
        const result = admit ? await watch.live('cooled') : await watch.poster({ seen: '1' });
        expect(result.events).toEqual([]);
        expect(result.seen).toBe('1');
        expect(result.writes).toBe(0);
        expect(result.waits).toBe(0);
        if (!touch && width >= 900) {
          expect(gl.reads).toEqual([]);
          expect(gl.debug).toBe(0);
          expect(JSON.parse(await hero(page).getAttribute('data-limits')).tier).toBe('desktop');
          await expect(hero(page)).toHaveAttribute('data-fps-floor', '24');
        } else {
          const faults = Object.keys(inputs).filter(key => inputs[key] === 'throw');
          expect(gl.faults).toEqual(faults);
          if (!admit && !probes) {
            const network = Object.hasOwn(inputs, 'connection') ? [] : ['saveData', 'effectiveType'];
            expect(gl.reads).toEqual(['connection', ...network, 'deviceMemory', 'hardwareConcurrency']);
          }
          if (inputs.debug || inputs.renderer === 'throw' || (!admit && inputs.renderer)) {
            expect(gl.debug).toBe(1);
            expect(gl.parameters).toBe(inputs.debug ? 0 : 1);
          }
        }
      } finally {
        await context.close();
      }
    });
  }
}

// The entries are expected outcomes, independent of the runtime predicate.
const compute = [];
for (const [deviceMemory, allowed] of [[2, 'PPPP'], [4, 'PPGG'], [8, 'PGGG'], ['absent', 'PGGG']]) {
  [2, 4, 8, 'absent'].forEach((hardwareConcurrency, i) => {
    compute.push({ deviceMemory, hardwareConcurrency, admit: allowed[i] === 'G' });
  });
}
for (const admit of [false, true]) {
  test(admit ? 'strong or uncorroborated compute hints allow a return' : 'weak compute hints refuse a return before WebGL', async ({ browser }) => {
    const rows = compute.filter(row => row.admit === admit).map(({ deviceMemory, hardwareConcurrency }) => ({ deviceMemory, hardwareConcurrency }));
    const edges = admit ? [[4, 5], [4.5, 3], [2.5, 8]] : [[0.5, 8], [2.5, 3], [4, 3]];
    for (const [deviceMemory, hardwareConcurrency] of edges) rows.push({ deviceMemory, hardwareConcurrency });
    await returns(browser, rows, { admit });
  });
}

test('data saving and both slow networks refuse fast phones before WebGL', async ({ browser }) => {
  await returns(browser, [{ saveData: true }, { effectiveType: 'slow-2g' }, { effectiveType: '2g' }]);
});

const independent = [
  ['connection', null, weak],
  ['saveData', 'true', { effectiveType: '2g' }],
  ['effectiveType', '2G', { saveData: true }],
  ['deviceMemory', '2', { hardwareConcurrency: 2 }],
  ['hardwareConcurrency', 1.5, weak],
];
test('absent, invalid and throwing hints leave each independent veto intact', async ({ browser }) => {
  const cases = independent.flatMap(([key, invalid, veto]) =>
    ['absent', invalid, 'throw'].map(value => ({ [key]: value, ...veto })));
  await returns(browser, cases);
});

test('missing and invalid hints alone allow a return', async ({ browser }) => {
  const cases = independent.flatMap(([key, invalid]) => ['absent', invalid].map(value => ({ [key]: value })));
  cases.push({ effectiveType: '3g' }, { saveData: 1 }, { deviceMemory: false }, { hardwareConcurrency: '2' });
  await returns(browser, cases, { admit: true });
});

test('each throwing hint is reached and ignored on an otherwise capable phone', async ({ browser }) => {
  await returns(browser, independent.map(([key]) => ({ [key]: 'throw' })), { admit: true });
});

test('the native SwiftShader probe refuses a return', async ({ browser }) => {
  await returns(browser, [{ renderer: 'native' }], { probes: 1 });
});

test('software renderer names win even alongside hardware', async ({ browser }) => {
  const names = ['NVIDIA sWiFtShAdEr', 'LlVmPiPe', 'sOfTpIpE', 'Adreno SoFtWaRe', 'Microsoft BaSiC ReNdEr Driver'];
  await returns(browser, names.map(renderer => ({ renderer })), { probes: 1 });
});

test('masked, empty, unknown and non-string renderers allow working WebGL', async ({ browser }) => {
  await returns(browser, [
    { deviceMemory: 'absent', hardwareConcurrency: 4, renderer: 'WebKit WebGL' },
    { renderer: '' }, { renderer: '  ' }, { renderer: 'unknown' }, { renderer: 'absent' },
    { renderer: ['SwiftShader'] }, { renderer: null }, { renderer: 'Apple M4' },
  ], { admit: true });
});

test('missing, invalid and throwing debug information is queried and ignored', async ({ browser }) => {
  await returns(browser, [{ debug: 'absent' }, { debug: 'invalid' }, { debug: 'throw' }, { renderer: 'throw' }], { admit: true });
});

test('null and throwing contexts and a throwing release keep the poster', async ({ browser }) => {
  await returns(browser, [{ context: 'null' }, { context: 'throw' }, { loss: 'throw' }], { probes: 1 });
});

test('a probe lost before the renderer check keeps the poster', async ({ browser }) => {
  await returns(browser, [{ context: 'lost' }], { probes: 1 });
});

test('coarse 1100 and fine 899 both check phone hints', async ({ browser }) => {
  await returns(browser, [weak], { width: 1100 });
  await returns(browser, [weak], { width: 899, touch: false });
});

test('fine 900 ignores all phone hints and draws on native software GL', async ({ browser }) => {
  await returns(browser, [{ ...weak, saveData: true, renderer: 'native' }], { admit: true, width: 900, touch: false });
});

for (const action of ['Replay', 'Resume']) {
  test(action + ' from a refused return rechecks a now capable phone', async ({ page }) => {
    await seenVisit(page);
    await phoneInputs(page, weak);
    const watch = await watchHero(page);
    await watch.idle('/?test');
    expect((await watch.read()).probes).toBe(0);
    await watch.poster({ seen: '1' });
    const replay = action === 'Replay';
    if (!replay) await page.locator('#hero-pause').click();
    await change(page, { deviceMemory: 8 });
    await page.locator(replay ? '#replay' : '#hero-pause').click();
    const state = await watch.live(replay ? 'chip' : 'cooled');
    expect(state.phone.reads.filter(key => key === 'deviceMemory')).toHaveLength(2);
    expect(state.probes).toBe(1);
    expect(state.events).toEqual(replay ? ['replay'] : ['pause:true', 'pause:false']);
    expect(state.seen).toBe('1');
    if (replay) await expectWait(page, false);
    else {
      expect(state.waits).toBe(0);
      expect(state.writes).toBe(0);
    }
  });
}

async function refuseLiveReplay(page, watch, before) {
  await page.evaluate(() => {
    const old = document.querySelector('#hero canvas.hero-canvas');
    const gl = old.getContext('webgl2');
    window.__oldReleased = () => !old.isConnected && gl.isContextLost();
  });
  await page.locator('#replay').click();
  expect(await page.evaluate(() => window.__oldReleased())).toBe(true);
  await settle(page);
  const state = await watch.read();
  expect(state.probes).toBe(before.probes);
  expect(state.phone.reads.filter(key => key === 'deviceMemory').length).toBe(
    before.phone.reads.filter(key => key === 'deviceMemory').length + 1);
  await watch.poster({ before, events: ['replay'], typed: true });
}

test('Replay retires a live return when the phone becomes weak', async ({ page }) => {
  await seenVisit(page);
  await phoneInputs(page);
  const watch = await watchHero(page);
  await watch.idle('/?test');
  const before = await watch.live('cooled');
  await change(page, weak);
  await refuseLiveReplay(page, watch, before);
});

test('Replay resamples the tier after a fine pointer crosses from 900 to 899', async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: test.info().project.use.baseURL, viewport: { width: 900, height: 844 }, hasTouch: false, isMobile: false,
  });
  try {
    const page = await context.newPage();
    await seenVisit(page);
    await phoneInputs(page, weak);
    const watch = await watchHero(page);
    await watch.idle('/?test', () => expectTierQueries(page, 900, false));
    const before = await watch.live('cooled');
    expect(before.phone.reads).toEqual([]);
    await page.setViewportSize({ width: 899, height: 844 });
    await expectTierQueries(page, 899, false);
    await refuseLiveReplay(page, watch, before);
  } finally {
    await context.close();
  }
});

test('without the WebGL2 constructor the first visit types directly', async ({ page }) => {
  await withoutScene(page);
  const watch = await watchHero(page);
  await page.goto('/');
  expect(await page.evaluate(() => 'WebGL2RenderingContext' in window)).toBe(false);
  expect((await watch.poster({ typed: true })).probes).toBe(0);
});

test('reduction before idle completes the wait and leaves the automatic start cancelled', async ({ page }) => {
  const watch = await watchHero(page);
  await watch.idle('/', async () => {
    await expectWait(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(hero(page)).toHaveAttribute('data-phase', 'cooled');
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const state = await watch.poster({ instant: true, waits: 1, events: ['scene-end:true'] });
  expect(state.probes).toBe(0);
});
