import { consoleLines } from '../content/expected.mjs';
import { test, expect } from '@playwright/test';
import { readdirSync } from 'node:fs';
import { graphicsWorker, pauseHero, phoneInputs, watchHero, settle, withoutScene } from './util.mjs';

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
const passes = state => state.phone.reads.filter(key => key === 'deviceMemory').length;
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
  expect(state.probes).toBe(0);
  expect(state.phone.acquired).toBe(0);
  expect(state.workers).toBe(1);
  expect(passes(state)).toBe(2);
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
  expect(start.workers).toBe(0);
  expect(passes(start)).toBe(1);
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
    expect(state.workers).toBe(0);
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
        const desktop = !touch && width >= 900;
        const worker = await phoneInputs(page, inputs, desktop ? 'native' : 'unknown');
        const watch = await watchHero(page);
        await watch.idle('/?test', () => expectTierQueries(page, width, touch));
        const state = await watch.read();
        expect(state.probes).toBe(probes);
        expect(state.workers).toBe(desktop ? 0 : probes);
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
        if (desktop) {
          expect(state.jobs).toEqual([]);
          expect(worker.requests).toEqual([]);
          await expect(page.locator('#site-header .rl-canvas')).toBeVisible();
          await expect(page.locator('#site-header .rl')).toHaveAttribute('data-rust', /rusting|rusted/);
          expect(gl.reads).toEqual([]);
          expect(gl.debug).toBe(0);
          expect(JSON.parse(await hero(page).getAttribute('data-limits')).tier).toBe('desktop');
          await expect(hero(page)).toHaveAttribute('data-fps-floor', '24');
        } else {
          const faults = Object.keys(inputs).filter(key => inputs[key] === 'throw');
          const hints = ['connection', 'saveData', 'effectiveType', 'deviceMemory', 'hardwareConcurrency'];
          const pass = Object.hasOwn(inputs, 'connection') ? hints.filter(k => !['saveData', 'effectiveType'].includes(k)) : hints;
          expect(gl.reads).toEqual(probes ? [...pass, ...pass] : pass);
          expect(gl.faults).toEqual(probes ? [...faults.filter(k => hints.includes(k)), ...faults] : faults);
          if (probes) expect(state.jobs.at(-1).answers).toEqual(['unknown']);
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
    expect(passes(state)).toBe(3);
    expect(state.workers).toBe(1);
    expect(state.probes).toBe(0);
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
  expect(state.workers).toBe(before.workers);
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
  expect(before.probes).toBe(0);
  expect(before.workers).toBe(1);
  expect(passes(before)).toBe(2);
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
  const worker = await graphicsWorker(page, 'native');
  await withoutScene(page);
  const watch = await watchHero(page);
  await page.goto('/');
  expect(await page.evaluate(() => 'WebGL2RenderingContext' in window)).toBe(false);
  expect((await watch.poster({ typed: true })).probes).toBe(0);
  expect(await worker.read()).toEqual([]);
  expect(worker.requests).toEqual([]);
  await expect(page.locator('#site-header .rl')).toHaveAttribute('data-rust', 'static-rust');
  await expect(page.locator('#site-header canvas')).toHaveCount(0);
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

const software = 'software-or-none';
const accelerated = 'accelerated';

async function pending(page, watch, intro, events) {
  await settle(page);
  const state = await watch.read();
  expect(state.probes).toBe(0);
  expect(state.attempts).toEqual([]);
  expect(state.canvases).toBe(0);
  expect(state.live).toBe(0);
  expect(state.events).toEqual(events);
  expect(state.seenWrites).toBe(0);
  if (intro) await expectWait(page);
  else {
    expect(state.writes).toBe(0);
    expect(state.waits).toBe(0);
    await expect(hero(page)).toHaveAttribute('data-phase', 'cooled');
    expect(await page.locator('#console-typed .line').allTextContents()).toEqual(LINES);
  }
  return state;
}

async function admitted(page, watch, intro, events) {
  const state = await watch.live(intro ? 'chip' : 'cooled');
  await expect(hero(page)).toHaveAttribute('data-fps-floor', '30');
  expect(state.events).toEqual(events);
  expect(state.probes).toBe(0);
  expect(state.waits).toBe(Number(intro));
  if (intro) {
    await expectWait(page, false);
    await expect.poll(async () => (await watch.read()).seenWrites, { timeout: 150_000 }).toBe(1);
    const end = await watch.read();
    expect(end.events).toEqual([...events, 'melt']);
    expect(end.firstRows).toBe(1);
    expect(end.rows).toBe(LINES.length);
    expect(end.prefixes).toEqual(Array.from({ length: LINES.join('').length }, (_, i) => i + 1));
    expect(end.seen).toBe('1');
    await expect(hero(page)).not.toHaveAttribute('data-await-melt', /.*/);
    await watch.live('chip');
  } else expect(state.writes).toBe(0);
  return state;
}

for (const start of ['first', 'return', 'Replay', 'paused Replay', 'poster resume']) {
  for (const answer of [accelerated, software]) {
    test(start + ' waits for ' + answer + ' before deciding', async ({ page }) => {
      test.setTimeout(200_000);
      const paused = start === 'paused Replay' || start === 'poster resume';
      const replay = start.endsWith('Replay');
      const intro = start === 'first' || replay;
      const seen = !paused && start !== 'first';
      if (seen) await seenVisit(page);
      if (paused) await pauseHero(page);
      const worker = await phoneInputs(page, {}, software);
      const watch = await watchHero(page);
      const begin = async () => {
        await worker.next('hold');
        if (replay || paused) await page.locator(replay ? '#replay' : '#hero-pause').click();
      };
      if (paused) {
        await page.goto('/?test');
        await watch.isolate();
        await begin();
      } else await watch.releaseIdle('/?test', begin);
      const events = [...replay ? ['replay'] : [], ...paused ? ['pause:false'] : []];
      const held = await pending(page, watch, intro, events);
      expect(held.seen).toBe(seen ? '1' : null);
      expect(held.nested).toBe(Number(replay && paused));
      expect(passes(held)).toBe(1);
      expect(held.workers).toBe(1);
      expect(held.jobs.map(job => job.terminated)).toEqual([1, 0]);
      await worker.reply(answer);
      await worker.done(2);
      const state = answer === accelerated ? await admitted(page, watch, intro, events)
        : await watch.poster({
          events: intro ? [...events, 'no-scene'] : events, typed: intro, waits: Number(intro), seen: seen ? '1' : null,
        });
      expect(passes(state)).toBe(answer === accelerated ? 2 : 1);
      expect(state.probes).toBe(0);
      expect(state.workers).toBe(1);
      expect(state.seen).toBe(seen || (intro && answer === software) ? '1' : null);
    });
  }
}

for (const action of ['Replay', 'Resume']) {
  test(action + ' asks again after a software return', async ({ page }) => {
    await seenVisit(page);
    const worker = await phoneInputs(page, {}, software);
    const watch = await watchHero(page);
    await watch.idle('/?test');
    expect((await watch.read()).workers).toBe(1);
    const refused = await watch.poster({ seen: '1' });
    expect(passes(refused)).toBe(1);
    expect(refused.probes).toBe(0);
    await worker.next(accelerated);
    const replay = action === 'Replay';
    if (!replay) await page.locator('#hero-pause').click();
    await page.locator(replay ? '#replay' : '#hero-pause').click();
    const jobs = await worker.done(3);
    expect(jobs.map(j => j.answers)).toEqual([[software], [software], [accelerated]]);
    const state = await watch.live(replay ? 'chip' : 'cooled');
    expect(passes(state)).toBe(3);
    expect(state.probes).toBe(0);
    expect(state.events).toEqual(replay ? ['replay'] : ['pause:true', 'pause:false']);
    expect(state.seen).toBe('1');
    await expect(hero(page)).toHaveAttribute('data-fps-floor', '30');
    await expect(page.locator('#site-header .rl')).toHaveAttribute('data-rust', 'static-rust');
  });
}

test('a software Replay releases the live scene before asking again', async ({ page }) => {
  await seenVisit(page);
  const worker = await phoneInputs(page);
  const watch = await watchHero(page);
  await watch.idle('/?test');
  const before = await watch.live('cooled');
  expect(before.workers).toBe(1);
  await worker.next('hold');
  await page.evaluate(() => {
    const old = document.querySelector('#hero canvas');
    const gl = old.getContext('webgl2');
    document.getElementById('replay').click();
    window.__released = !old.isConnected && gl.isContextLost();
  });
  expect(await page.evaluate(() => window.__released)).toBe(true);
  await expectWait(page);
  expect((await watch.read()).attempts).toEqual(before.attempts);
  await worker.reply(software);
  const jobs = await worker.done(3);
  expect(jobs.map(j => j.answers)).toEqual([[accelerated], [accelerated], [software]]);
  const state = await watch.poster({ before, waits: 1, events: ['replay', 'no-scene'], typed: true });
  expect(state.probes).toBe(0);
  expect(passes(state)).toBe(3);
  await expect(page.locator('#site-header .rl-canvas')).toBeVisible();
});

for (const action of ['pause and resume', 'two Replays']) {
  test('the logo keeps one shared check through ' + action, async ({ page }) => {
    await seenVisit(page);
    const worker = await phoneInputs(page, {}, 'hold');
    const watch = await watchHero(page);
    await watch.releaseIdle('/?test', async () => {
      expect((await worker.read()).length).toBe(1);
      await expect(page.locator('#site-header .rl')).toHaveAttribute('data-rust', 'waiting');
    }, true);
    const replay = action === 'two Replays';
    const events = replay ? ['replay', 'replay'] : ['pause:true', 'pause:false'];
    expect(passes(await pending(page, watch, false, []))).toBe(1);
    const button = page.locator(replay ? '#replay' : '#hero-pause');
    for (let i = 0; i < 2; i++) {
      await button.click();
      const state = await pending(page, watch, replay, events.slice(0, i + 1));
      expect(passes(state)).toBe(replay ? i + 2 : i + 1);
      expect(state.jobs.map(j => j.terminated)).toEqual([0]);
    }
    await worker.reply(replay ? software : accelerated);
    await worker.done(1);
    const state = replay ? await watch.poster({ typed: true, waits: 1, events: [...events, 'no-scene'] })
      : await admitted(page, watch, false, events);
    expect(passes(state)).toBe(3);
    expect(state.jobs).toHaveLength(1);
    await expect(page.locator('#site-header .rl')).toHaveAttribute('data-rust', replay ? 'static-rust' : /rusting|rusted/);
  });
}

for (const held of [true, false]) {
  test('a cheap veto is independent of a ' + (held ? 'pending' : 'finished') + ' logo check', async ({ page }) => {
    const worker = await phoneInputs(page, weak, held ? 'hold' : accelerated);
    const watch = await watchHero(page);
    await watch.releaseIdle('/?test', async () => {}, held);
    const state = await watch.read();
    expect(state.events).toEqual(['no-scene']);
    expect(passes(state)).toBe(1);
    expect(state.probes).toBe(0);
    expect(state.jobs.map(j => j.terminated)).toEqual([held ? 0 : 1]);
    if (held) await worker.reply(accelerated);
    await worker.done(1);
    await watch.poster({ typed: true, waits: 1, events: ['no-scene'] });
    await expect(page.locator('#site-header .rl-canvas')).toBeVisible();
  });
}

for (const fault of ['missing', 'throw', 'error', 'messageerror', 'boolean', 'object', 'string', 'silence',
  'no OffscreenCanvas', 'unknown with software', 'unknown with hardware']) {
  test('phone graphics fallback: ' + fault, async ({ page }) => {
    test.setTimeout(90_000);
    const capable = fault === 'unknown with hardware', silent = fault === 'silence';
    if (silent) await page.clock.install();
    const worker = await phoneInputs(page, { renderer: capable ? 'Adreno 740' : 'SwiftShader' }, software);
    const watch = await watchHero(page);
    const warnings = [];
    page.on('console', msg => {
      if (msg.type() === 'warning' && /graphics worker|private test detail/i.test(msg.text())) {
        warnings.push([msg.text(), msg.args().length]);
      }
    });
    let hits = 0;
    if (fault === 'no OffscreenCanvas') {
      await page.route(/\/_astro\/probe-worker-[\w-]+\.js$/, async route => {
        const response = await route.fetch();
        hits++;
        await route.fulfill({ response, body: 'delete self.OffscreenCanvas;\n' + await response.text() });
      });
    }
    const answer = ({ boolean: true, object: { value: accelerated }, string: 'yes', silence: 'hold',
      'no OffscreenCanvas': 'native' })[fault] ?? (fault.startsWith('unknown') ? 'unknown' : fault);
    await watch.releaseIdle('/?test', async () => {
      await worker.next(answer);
      if (silent) await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 500)));
      if (fault === 'missing') expect(await page.evaluate(() => 'Worker' in window)).toBe(false);
    });
    const missing = fault === 'missing';
    if (silent) {
      try {
        await page.clock.fastForward(5999);
        const held = await watch.read();
        expect(held.probes).toBe(0);
        expect(held.attempts).toEqual([]);
        expect(held.events).toEqual([]);
        expect(held.jobs.at(-1).terminated).toBe(0);
        await page.clock.fastForward(1);
        expect((await watch.read()).probes).toBe(1);
      } finally { await page.clock.resume(); }
    }
    await expect.poll(async () => (await watch.read()).probes).toBe(1);
    const state = await watch.read();
    expect(passes(state)).toBe(2);
    expect(state.phone.acquired).toBe(1);
    expect(state.phone.losses).toBe(1);
    expect(state.workers).toBe(missing ? 0 : 1);
    expect(state.jobs).toHaveLength(missing ? 1 : 2);
    if (!missing) {
      const last = state.jobs.at(-1);
      expect(last.built).toBe(fault !== 'throw');
      expect(last.terminated).toBe(Number(last.built));
      expect(last.prevented).toBe(Number(fault === 'error'));
      expect(last.answers).toEqual(!last.built || silent ? [] : [answer === 'native' ? 'unknown' : answer]);
    }
    if (fault === 'no OffscreenCanvas') expect(hits).toBe(1);
    if (silent) {
      await worker.reply(accelerated);
      expect((await worker.read()).at(-1).late).toBe(1);
    }
    const final = capable ? await watch.live('chip') : await watch.poster({ typed: true, waits: 1, events: ['no-scene'] });
    expect(final.probes).toBe(1);
    expect(passes(final)).toBe(2);
    expect(warnings).toEqual(fault === 'error' ? [['IronAFS graphics worker failed.', 1]] : []);
    if (fault === 'error') {
      await worker.next(accelerated);
      await page.locator('#replay').click();
      await worker.done(3);
      const live = await watch.live('chip');
      expect(live.probes).toBe(1);
      expect(live.events).toEqual(['no-scene', 'replay']);
    }
  });
}

test('the native phone worker serves JavaScript and refuses SwiftShader without a DOM probe', async ({ page }) => {
  const worker = await phoneInputs(page, { renderer: 'native' }, 'native');
  const watch = await watchHero(page);
  await watch.idle('/?test');
  const state = await watch.read();
  expect(state.probes).toBe(0);
  expect(passes(state)).toBe(1);
  expect(state.workers).toBe(1);
  const files = readdirSync(new URL('../../dist/_astro/', import.meta.url)).filter(f => /^probe-worker-[\w-]+\.js$/.test(f));
  expect(files).toHaveLength(1);
  const url = new URL('/_astro/' + files[0], page.url()).href;
  expect(worker.requests.length).toBeGreaterThan(0);
  for (const request of worker.requests) expect(request).toBe(url);
  expect(worker.responses).toHaveLength(worker.requests.length);
  for (const response of worker.responses) {
    expect(response.url).toBe(url);
    expect(response.status).toBe(200);
    expect(response.type).toMatch(/javascript/);
  }
  const jobs = await worker.done(2);
  for (const job of jobs) expect(job.answers).toEqual([software]);
  await watch.poster({ typed: true, waits: 1, events: ['no-scene'] });
  expect(await page.evaluate(() => window.__graphics.violations)).toEqual([]);
});
