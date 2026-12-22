import { test, expect, chromium } from '@playwright/test';
import { SOFTWARE_GL } from '../../src/scripts/hero/webgl.ts';
import { phoneInputs, warmUp } from './util.mjs';

// The runtime budgets. The phone budgets run on chromium-phone, the
// profile they are written for: CDP 4x CPU slowdown and Fast 4G, a first visit (no intro-seen flag), the 3D included.
// The story pictures' byte budget runs on chromium-desktop, the 1440 profile. The sizes of the files themselves are
// tests/build/sizes.test.mjs.
//
// Two modes:
// - By default (CI, every local run) the projects' software GL (SwiftShader) draws. LCP, CLS and the pictures are
//   measured here.
// - BUDGET_HW=1 selects the host's GPU (Metal on macOS, ANGLE on Vulkan elsewhere). Software GL puts the GPU's
//   work on the CPU and makes long tasks and tap times depend on the runner. The hardware gate requires one
//   passing measurement each for LCP/CLS, long tasks and the two taps, all with the real scene.
const HW = !!process.env.BUDGET_HW;
const HW_LAUNCH = { args: process.platform === 'darwin' ? ['--use-angle=metal'] : ['--use-angle=vulkan', '--enable-gpu', '--ignore-gpu-blocklist'] };
if (HW) test.use({ launchOptions: HW_LAUNCH });

/**
 * A cold browser for a hardware measurement: a browser process launched for this test alone, with an
 * empty profile (no shader cache on disk), where only warmUp runs before the timed visit: /404 and the generic page,
 * never the hero. A shared browser could already hold the scene's compiled shaders.
 * `firstVisit()` records the open pages and navigations so the gate can show the visit was isolated.
 */
const cold = [];
test.afterEach(async () => { while (cold.length) await cold.pop().close().catch(() => {}); });
async function coldPage(info) {
  const browser = await chromium.launch(HW_LAUNCH);
  cold.push(browser);
  await warmUp(browser, info.project.use, { webgl: true });
  const { baseURL, viewport, isMobile, hasTouch } = info.project.use;
  const context = await browser.newContext({ baseURL, viewport, isMobile, hasTouch });
  const navigations = [];
  context.on('request', r => {
    if (!r.isNavigationRequest()) return;
    const url = new URL(r.url());
    navigations.push(url.pathname + url.search);
  });
  const page = await context.newPage();
  const firstVisit = () => {
    const pages = browser.contexts().flatMap(c => c.pages()).length;
    info.annotations.push({ type: 'cold browser', description: `its own process (chromium ${browser.version()}); before the timed visit only the /404 and generic warm-up; pages open: ${pages}; navigations: ${navigations.join(' ')}` });
    expect(pages, 'the timed page is the cold browser\'s only page').toBe(1);
    expect(navigations[0], 'its first navigation is the site').toBe('/');
    expect(navigations, 'only the timed visit').toEqual(['/']);
  };
  return { browser, page, firstVisit };
}

const phone = info => info.project.name === 'chromium-phone';
const desktop = info => info.project.name === 'chromium-desktop';

/** The story's pictures (the art masters' builds), not the hero's poster: their files are named after the masters. */
const STORY_ART = /\/_astro\/(chip|forge|drops|rust|rust-only)\.[^/]*\.(avif|webp|png|jpe?g)$/;
const STORY_PICTURES = ['chip', 'drops', 'forge'];
// The GPUs the hardware gate knows, as whole words: an Apple M-series chip, NVIDIA, AMD, Intel's integrated and Arc
// graphics, and the phone GPUs. A masked value ("Apple GPU", "WebKit WebGL") names no device and matches none. A GPU
// not listed fails with its renderer string printed: add it here deliberately.
const HARDWARE_GPU = /\b(?:apple m\d+|nvidia|geforce|quadro|rtx|amd|radeon|intel(?:\(r\))?\s+(?:iris|uhd|hd graphics|arc)|adreno|mali|powervr)\b/i;

/**
 * Whether `renderer` (the hero's unmasked renderer string; heroRenderer never falls back to gl.RENDERER) positively
 * names a hardware GPU: it contains a known device or vendor token and is not software GL. Anything else fails, an
 * unknown or masked value included: the long-task budget is measured on hardware or not at all.
 */
function isHardwareRenderer(renderer) {
  const r = String(renderer ?? '');
  return HARDWARE_GPU.test(r) && !SOFTWARE_GL.test(r);
}

/** 4x CPU and Fast 4G (as intro.spec.mjs's LCP tests): 150 ms latency, 1.6 Mbit/s down, 750 kbit/s up. */
async function phoneProfile(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 });
  return cdp;
}

/** Records LCP, layout shifts (without recent input), long tasks and when the hero scene went live. */
const observe = () => {
  const perf = window.__perf = { lcp: [], cls: 0, long: [], live: 0, inputs: [] };
  const role = el => !el ? '?' : el.id === 'headline' && el.closest('#hero .hero-copy') ? 'hero h1'
    : el.matches('#hero .hero-copy p.subline') ? 'hero subline'
    : el.matches('#hero .hero-art .hero-opening') ? 'hero opening' : el.tagName;
  const drain = [];
  const watch = (type, record) => {
    const observer = new PerformanceObserver(list => list.getEntries().forEach(record));
    observer.observe({ type, buffered: true });
    drain.push(() => observer.takeRecords().forEach(record));
  };
  watch('largest-contentful-paint', e => perf.lcp.push({ tag: e.element?.tagName ?? '?', role: role(e.element), t: e.startTime }));
  watch('layout-shift', e => { if (!e.hadRecentInput) perf.cls += e.value; });
  watch('longtask', e => perf.long.push({ start: e.startTime, duration: e.duration }));
  watch('first-input', e => perf.inputs.push(e.name));
  // Scrolling can end the LCP search without producing a first-input entry.
  for (const type of ['wheel', 'touchstart']) addEventListener(type, () => perf.inputs.push(type), { capture: true, passive: true });
  // A task spanning the cutoff can finish before its observer callback runs.
  window.__readPerf = () => {
    for (const read of drain) read();
    return perf;
  };
  new MutationObserver(() => {
    if (!perf.live && document.getElementById('hero')?.dataset.scene === 'live') perf.live = performance.now();
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-scene'] });
};

async function requireObservers(page, ...types) {
  const supported = await page.evaluate(() => PerformanceObserver.supportedEntryTypes);
  expect(supported, 'the browser supports the measured entries').toEqual(expect.arrayContaining(types));
}

/** first-input is reported even when a tap is below the event observer's 16 ms threshold. */
const watchMenuEvents = () => {
  window.__events = [];
  window.__taps = [];
  addEventListener('pointerdown', e => { if (e.target.closest?.('#menu-button')) window.__taps.push(e.timeStamp); }, true);
  const record = entries => {
    for (const e of entries) if (e.target?.closest?.('#menu-button')) window.__events.push({ name: e.name, type: e.entryType, start: e.startTime, duration: e.duration });
  };
  const events = new PerformanceObserver(list => record(list.getEntries()));
  const first = new PerformanceObserver(list => record(list.getEntries()));
  events.observe({ type: 'event', durationThreshold: 16, buffered: true });
  first.observe({ type: 'first-input', buffered: true });
  window.__readMenu = () => {
    record(events.takeRecords());
    record(first.takeRecords());
    return { events: window.__events, taps: window.__taps };
  };
};

async function measuredTap(page) {
  await expect(page.locator('#menu')).toHaveJSProperty('open', true);
  await requireObservers(page, 'event', 'first-input');
  // The dialog can be open while the browser is still waiting to present the tap's first paint.
  await page.waitForFunction(() => window.__events.some(e => e.type === 'first-input'), null, { timeout: 10_000 });
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const { events, taps } = await page.evaluate(() => window.__readMenu());
  expect(taps, 'one pointerdown on the menu button').toHaveLength(1);
  expect(Number.isFinite(taps[0]), 'finite pointerdown time').toBe(true);
  expect(events.filter(e => e.type === 'first-input'), 'the tap was measured (its first-input entry)').toHaveLength(1);
  for (const e of events) {
    expect(Number.isFinite(e.start) && Number.isFinite(e.duration), e.name).toBe(true);
    expect(e.duration, e.name).toBeGreaterThanOrEqual(0);
  }
  return { events, tapAt: taps[0] };
}

async function tapMenuAtRest(page, info, requireLive = false) {
  await phoneProfile(page);
  await page.addInitScript(watchMenuEvents);
  await page.goto('/');
  await page.waitForSelector('html[data-menu-ready]');
  // The console sets this after the hero loader starts. The server-rendered hero is already cooled.
  await expect(page.locator('html')).toHaveAttribute('data-intro', 'typing');
  const hero = page.locator(requireLive ? '#hero[data-scene="live"]' : '#hero');
  await expect(hero).toHaveAttribute('data-phase', 'cooled', { timeout: 60_000 });
  await page.locator('#menu-button').tap();
  const { events } = await measuredTap(page);
  const durations = events.map(e => `${e.name} (${e.type}) ${e.duration} ms`).join(', ');
  console.log(`menu tap: ${durations}`);
  info.annotations.push({ type: 'menu tap', description: durations });
  return events;
}

/** The renderer string of the hero's own WebGL context (its canvas returns the context it already has). */
const heroRenderer = page => page.evaluate(() => {
  const gl = document.querySelector('#hero canvas.hero-canvas')?.getContext('webgl2');
  if (!gl || gl.isContextLost()) return '';
  // the unmasked renderer only: gl.RENDERER is a generic string ("WebKit WebGL") that names no device
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? '') : '';
});

function requireHardware(renderer, info) {
  info.annotations.push({ type: 'renderer', description: renderer });
  expect(isHardwareRenderer(renderer), `a known hardware GPU (add a new one to HARDWARE_GPU deliberately); renderer: "${renderer}"`).toBe(true);
}

test('the hardware-renderer rule accepts only a named hardware GPU', () => {
  for (const ok of ['ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Max, Unspecified Version)',
    'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)']) {
    expect(isHardwareRenderer(ok), ok).toBe(true);
  }
  for (const bad of ['', '   ', null, undefined, 'WebKit WebGL', 'WebKit', 'Mozilla', 'Google Inc.', 'Apple GPU', 'Generic Renderer',
    'ANGLE (Unknown, Unknown, Unknown)', 'WebGL', 'unidentified renderer',
    'ANGLE (NVIDIA GeForce RTX 3060, SwiftShader)', 'Apple M4 software', 'AMD Radeon llvmpipe', 'Adreno 740 softpipe', 'Intel Iris Basic Render Driver',
    'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver)', 'llvmpipe (LLVM 15.0.7, 256 bits)', 'Microsoft Basic Render Driver']) {
    expect(isHardwareRenderer(bad), String(bad)).toBe(false);
  }
});

test.describe('phone profile (chromium-phone, 4x CPU, Fast 4G, first visit, 3D included)', () => {
  test.beforeEach(({}, info) => test.skip(!phone(info), 'the phone budgets: chromium-phone'));

  // Only software GL needs a capable phone fixture and the clock hook to keep the scene running below the frame-rate floor.
  test('LCP within 2000 ms for the hero, CLS within 0.05: a first visit with no input, through the whole intro', async ({ page: softwarePage, browser }, info) => {
    test.setTimeout(120_000);
    const visit = HW ? await coldPage(info) : null;
    const page = visit?.page ?? softwarePage;
    if (!HW) {
      await warmUp(browser, info.project.use, { webgl: true });
      await phoneInputs(page);
    }
    await page.addInitScript(observe);
    await phoneProfile(page);
    await page.goto(HW ? '/' : '/?test');
    await requireObservers(page, 'largest-contentful-paint', 'layout-shift', 'first-input');
    // The poster starts cooled. Wait for a drawn frame before timing the end of the intro.
    const hero = page.locator('#hero');
    await expect(hero).toHaveAttribute('data-scene', 'live', { timeout: 60_000 });
    await expect(hero).toHaveAttribute('data-phase', 'cooled', { timeout: 60_000 });
    await page.waitForTimeout(2000);
    await expect(hero).toHaveAttribute('data-scene', 'live');
    const perf = await page.evaluate(() => window.__readPerf());
    expect(perf.inputs, 'input would end the LCP search early').toEqual([]);
    expect(perf.lcp.length, 'the browser reported an LCP candidate').toBeGreaterThan(0);
    const lcp = perf.lcp.at(-1);
    const values = `LCP ${lcp.role} at ${Math.round(lcp.t)} ms (${perf.lcp.length} entries); CLS ${perf.cls.toFixed(4)}; the scene live at ${Math.round(perf.live)} ms`;
    console.log(`phone budgets: ${values}`);
    info.annotations.push({ type: 'phone budgets', description: values });
    if (visit) {
      const renderer = await heroRenderer(page);
      console.log(`LCP/CLS renderer: ${renderer}`);
      requireHardware(renderer, info);
      visit.firstVisit();
      await visit.browser.close();
    }
    expect([perf.live, lcp.t, perf.cls].every(Number.isFinite), 'finite scene, LCP and CLS readings').toBe(true);
    expect(perf.live, 'the 3D was included: the scene drew').toBeGreaterThan(0);
    expect(['hero opening', 'hero h1', 'hero subline'], 'the opening artwork or headline copy is the largest paint through the intro').toContain(lcp.role);
    expect(lcp.t, 'LCP').toBeGreaterThan(0);
    expect(lcp.t, 'LCP').toBeLessThanOrEqual(2000);
    expect(perf.cls, 'CLS').toBeGreaterThanOrEqual(0);
    expect(perf.cls, 'CLS').toBeLessThanOrEqual(0.05);
  });

  // The menu must work on the poster too. Only the live hardware visit has a timing budget.
  test('at rest after the intro, a tap on #menu-button opens the dialog and is measured', async ({ page }, info) => {
    test.setTimeout(90_000);
    await tapMenuAtRest(page, info);
  });

  test('hardware GL: at rest after the intro, a tap on #menu-button paints the open dialog within 150 ms', async ({}, info) => {
    test.skip(!HW, 'measured with the host GPU only (BUDGET_HW=1): software GL tap times vary with the runner');
    test.setTimeout(90_000);
    const { browser, page, firstVisit } = await coldPage(info);
    const events = await tapMenuAtRest(page, info, true);
    const renderer = await heroRenderer(page);
    console.log(`menu tap renderer: ${renderer}`);
    requireHardware(renderer, info);
    firstVisit();
    await browser.close();
    for (const e of events) expect(e.duration, e.name).toBeLessThanOrEqual(150);
  });

  test('hardware GL: a tap on #menu-button while the scene is being built paints the dialog within 150 ms', async ({}, info) => {
    test.skip(!HW, 'measured with the host GPU only (BUDGET_HW=1): software GL blocks the main thread on the GPU');
    const { browser, page, firstVisit } = await coldPage(info);
    await phoneProfile(page);
    await page.addInitScript(watchMenuEvents);
    await page.addInitScript(observe);
    // The canvas can arrive before goto returns. Measure the button in the same task that sees the insertion.
    let tapped = null;
    await page.exposeBinding('__buildStarted', ({ page }, x, y) => { tapped ??= page.touchscreen.tap(x, y); });
    await page.addInitScript(() => {
      window.__built = 0;
      document.addEventListener('DOMContentLoaded', () => new MutationObserver((_, observer) => {
        if (!document.querySelector('#hero canvas.hero-canvas')) return;
        observer.disconnect();
        window.__built = performance.now();
        const box = document.getElementById('menu-button').getBoundingClientRect();
        window.__buildStarted(box.x + box.width / 2, box.y + box.height / 2);
      }).observe(document.querySelector('#hero .hero-art'), { childList: true }));
    });
    await page.goto('/');
    await page.waitForFunction(() => window.__built > 0, null, { timeout: 30_000 });
    await expect.poll(() => tapped !== null).toBe(true);
    await tapped;
    await expect(page.locator('#hero')).toHaveAttribute('data-scene', 'live', { timeout: 30_000 });
    const { events, tapAt } = await measuredTap(page);
    const { built, live } = await page.evaluate(() => ({ built: window.__built, live: window.__perf.live }));
    const timings = `build from ${Math.round(built)} ms, tap at ${Math.round(tapAt)} ms, live at ${Math.round(live)} ms; ${events.map(e => `${e.name} (${e.type}) ${e.duration} ms at ${Math.round(e.start)}`).join(', ')}`;
    console.log(`menu tap during the build: ${timings}`);
    info.annotations.push({ type: 'menu tap during the build', description: timings });
    expect([built, live].every(Number.isFinite), 'finite build and first frame times').toBe(true);
    expect(tapAt, 'the tap came during the build').toBeGreaterThan(built);
    expect(tapAt, 'the tap came before the scene\'s first frame').toBeLessThan(live);
    const renderer = await heroRenderer(page);
    console.log(`menu tap during the build renderer: ${renderer}`);
    requireHardware(renderer, info);
    firstVisit();
    await browser.close();
    for (const e of events) expect(e.duration, e.name).toBeLessThanOrEqual(150);
  });

  test('hardware GL: long-task time over 50 ms within 200 ms in the first 10 s, the 3D included', async ({}, info) => {
    test.skip(!HW, 'measured with the host GPU only (BUDGET_HW=1, tools/ci-local.mjs --hardware): under software GL the main thread waits on the emulated GPU');
    const { browser, page, firstVisit } = await coldPage(info);
    await page.addInitScript(observe);
    await phoneProfile(page);
    await page.goto('/');
    await requireObservers(page, 'longtask');
    await page.waitForFunction(() => performance.now() >= 10_000, null, { timeout: 20_000, polling: 500 });
    const perf = await page.evaluate(() => window.__readPerf());
    expect(Number.isFinite(perf.live), 'finite first frame time').toBe(true);
    expect(perf.long.every(t => Number.isFinite(t.start) && t.start >= 0 && Number.isFinite(t.duration) && t.duration >= 0),
      'finite, non-negative long task times').toBe(true);
    const renderer = await heroRenderer(page);
    const blocking = perf.long.filter(t => t.start < 10_000).reduce((sum, t) => sum + Math.max(0, Math.min(t.start + t.duration, 10_000) - t.start - 50), 0);
    const tasks = perf.long.map(t => `${Math.round(t.duration)} at ${Math.round(t.start)}`).join(', ');
    for (const [type, description] of [['browser', `${browser.browserType().name()} ${browser.version()}`],
      ['long-task time', `${Math.round(blocking)} ms (${tasks})`], ['scene live', `${Math.round(perf.live)} ms`]]) info.annotations.push({ type, description });
    console.log(`phone budgets: long-task time over 50 ms ${Math.round(blocking)} ms (${tasks}); the scene live at ${Math.round(perf.live)} ms; renderer ${renderer}`);
    expect(perf.live, 'the 3D is included: the scene\'s first frame within the first 10 s').toBeGreaterThan(0);
    expect(perf.live).toBeLessThanOrEqual(10_000);
    requireHardware(renderer, info);
    firstVisit();
    await browser.close();
    expect(Number.isFinite(blocking), 'finite long-task total').toBe(true);
    expect(blocking, 'long-task time over 50 ms in the first 10 s').toBeLessThanOrEqual(200);
  });

  test('the story pictures are lazy, and none is requested before the load event', async ({ page }) => {
    await phoneProfile(page);
    await page.goto('/', { waitUntil: 'load' });
    const pictures = await page.evaluate(() => [...document.querySelectorAll('main .story picture img')].map(img => ({
      name: new URL(img.src).pathname.split('/').at(-1).split('.')[0],
      loading: img.loading,
    })));
    expect(pictures.map(({ name }) => name).sort()).toEqual(STORY_PICTURES);
    for (const { name, loading } of pictures) expect(loading, name).toBe('lazy');
    await page.waitForTimeout(2000);
    const early = await page.evaluate(art => {
      const load = performance.getEntriesByType('navigation')[0].loadEventStart;
      return performance.getEntriesByType('resource').filter(r => new RegExp(art).test(new URL(r.name).pathname) && r.startTime < load)
        .map(r => `${new URL(r.name).pathname} at ${Math.round(r.startTime)} ms (load ${Math.round(load)} ms)`);
    }, STORY_ART.source);
    expect(early).toEqual([]);
  });
});

test('1440 profile: after scrolling the whole page, the story pictures transferred at most 300 KB', async ({ page }, info) => {
  test.skip(!desktop(info), 'the 1440 profile: chromium-desktop');
  await page.goto('/');
  await page.evaluate(async () => {
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    for (let top = 0; top < document.documentElement.scrollHeight; top += innerHeight / 2) {
      scrollTo({ top, behavior: 'instant' });
      await frame();
    }
  });
  await page.waitForLoadState('networkidle');
  const art = await page.evaluate(art => performance.getEntriesByType('resource')
    .filter(r => new RegExp(art).test(new URL(r.name).pathname))
    .map(r => ({ file: new URL(r.name).pathname, bytes: r.transferSize })), STORY_ART.source);
  const total = art.reduce((sum, a) => sum + a.bytes, 0);
  console.log(`story pictures at 1440: ${(total / 1024).toFixed(1)} KB (${art.map(a => `${a.file.replace('/_astro/', '')} ${(a.bytes / 1024).toFixed(1)}`).join(', ')})`);
  for (const name of STORY_PICTURES) expect(art.some(a => a.file.startsWith(`/_astro/${name}.`)), name).toBe(true);
  expect(art.filter(a => /\/_astro\/rust(?:-only)?\./.test(a.file))).toEqual([]);
  for (const a of art) expect(a.bytes, `${a.file} was transferred (not 0 bytes)`).toBeGreaterThan(0);
  expect(total).toBeLessThanOrEqual(300 * 1024);
});
