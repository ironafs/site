import { consoleLines } from '../content/expected.mjs';
import { test, expect } from '@playwright/test';
import { graphicsWorker, pauseHero, phoneInputs, watchHero, settle } from './util.mjs';

const LINES = consoleLines;
const TRAY_TOP = 1.22;
const noWebgl = () => test.info().project.name === 'chromium-nowebgl';
const hero = page => page.locator('#hero');
const posterOpacity = page => page.locator('img.hero-poster, .hero-poster img').first().evaluate(el => Number(getComputedStyle(el).opacity));

test.beforeEach(() => {
  test.skip(noWebgl() && !test.info().title.includes('[no-webgl]'), 'the no-WebGL project runs only the no-WebGL test');
  test.skip(!noWebgl() && test.info().title.includes('[no-webgl]'), 'needs the project without WebGL');
});

test('the canvas appears only after load, owns data-phase and sets data-scene', async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    window.addEventListener('load', () => { window.__canvasAtLoad = document.querySelectorAll('#hero canvas').length; });
  });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await phoneInputs(page);
  await page.goto('/?test'); // ?test: no frame-rate floor (software GL is far below it), so the scene lives to its drop
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  expect(await page.evaluate(() => window.__canvasAtLoad)).toBe(0);
  const canvas = page.locator('#hero canvas.hero-canvas');
  await expect(canvas).toHaveCount(1);
  await expect(canvas).toHaveAttribute('aria-hidden', 'true');
  await expect(hero(page)).toHaveAttribute('data-phase', 'drop', { timeout: 60_000 }); // only the scene writes drop: it owns the phase while live
  expect(errors).toEqual([]);
});

test('a first visit shows the cold plate while awaiting the first scene frame', async ({ page }) => {
  let releaseScene;
  const waiting = new Promise(resolve => { releaseScene = resolve; });
  let held = 0, released = 0;
  await page.route('**/_astro/scene.*.js', async route => {
    held++;
    await waiting;
    await route.continue();
    released++;
  });
  await phoneInputs(page);
  const opening = hero(page).locator('.hero-opening');
  try {
    await page.goto('/?test', { waitUntil: 'domcontentloaded' });
    await expect.poll(() => held).toBeGreaterThan(0);
    await expect(opening).toBeVisible();
    const width = await opening.evaluate(async el => {
      const image = new Image();
      image.src = getComputedStyle(el).backgroundImage.slice(5, -2);
      await image.decode();
      return image.naturalWidth;
    });
    expect(width).toBeGreaterThan(0);
    expect(await hero(page).getAttribute('data-scene')).toBeNull();
  } finally {
    releaseScene();
  }
  await expect.poll(() => released).toBe(held);
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 20_000 });
});

test('replay on a return visit plays the intro: a new scene from the chip, the poster hidden', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ironafs-intro-seen', '1'));
  await phoneInputs(page);
  await page.goto('/?test'); // no frame-rate floor: the scene must outlive its first 2 s on software GL
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 }); // the finished state
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled');
  await page.evaluate(() => { window.__old = document.querySelector('#hero canvas.hero-canvas'); });
  await page.locator('#replay').click();
  await expect(hero(page)).toHaveAttribute('data-phase', 'chip', { timeout: 15_000 });
  expect(await page.evaluate(() => document.querySelector('#hero canvas.hero-canvas') !== window.__old)).toBe(true);
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  await expect.poll(() => posterOpacity(page)).toBeLessThan(1);
});

test('replay while a scene is live disposes the old scene: one canvas, the old context released', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await phoneInputs(page);
  await page.goto('/?test'); // no frame-rate floor: the scene must outlive its first 2 s on software GL
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  await page.evaluate(() => { window.__old = document.querySelector('#hero canvas.hero-canvas'); });
  await page.locator('#replay').click();
  await expect.poll(() => page.evaluate(() => {
    const now = document.querySelector('#hero canvas.hero-canvas');
    return !!now && now !== window.__old;
  }), { timeout: 15_000 }).toBe(true);
  await expect(page.locator('#hero canvas')).toHaveCount(1);
  expect(await page.evaluate(() => ({ connected: window.__old.isConnected, lost: window.__old.getContext('webgl2').isContextLost() }))).toEqual({ connected: false, lost: true });
  await expect(hero(page)).toHaveAttribute('data-scene', 'live');
  expect(errors).toEqual([]);
});

test('a failure while building the scene falls back to the poster and a complete console, no page error', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const watch = await watchHero(page);
  await page.addInitScript(() => {
    window.__framebufferThrows = 0;
    const create = WebGL2RenderingContext.prototype.createFramebuffer;
    WebGL2RenderingContext.prototype.createFramebuffer = function (...args) {
      if (!this.canvas.matches('#hero canvas.hero-canvas')) return create.apply(this, args);
      window.__framebufferThrows++;
      throw new Error('boom');
    };
  });
  await phoneInputs(page);
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => window.__framebufferThrows), { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled', { timeout: 15_000 });
  expect((await watch.read()).events).toEqual(['scene-end:true']);
  await page.waitForTimeout(500);
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await expect(hero(page)).not.toHaveAttribute('data-scene', /.*/);
  await expect.poll(() => posterOpacity(page)).toBe(1);
  expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
  expect(errors).toEqual([]);
});

test('a first visit whose scene chunk fails to load: the poster, a complete console, cooled, no page error', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const watch = await watchHero(page);
  let aborted = 0;
  await page.route(/\/_astro\/scene\.[^/]*\.js$/, async route => {
    await route.abort();
    aborted++;
  });
  await phoneInputs(page);
  await page.goto('/');
  await expect.poll(() => aborted, { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled', { timeout: 15_000 });
  expect((await watch.read()).events).toEqual(['scene-end:true']);
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await expect(hero(page)).not.toHaveAttribute('data-scene', /.*/);
  await expect(hero(page)).not.toHaveAttribute('data-await-melt', /.*/);
  await expect.poll(() => posterOpacity(page)).toBe(1);
  expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
  expect(errors).toEqual([]);
});

test('a first visit whose scene never arrives: after the watchdog the poster and a complete console, and the late scene never starts', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const held = [];
  const watch = await watchHero(page);
  await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => { held.push(route); }); // never answered (until the end)
  await phoneInputs(page);
  try {
    await page.goto('/');
    await expect(hero(page)).toHaveAttribute('data-await-melt', '');
    await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(hero(page)).toHaveAttribute('data-phase', 'cooled', { timeout: 30_000 }); // the 12 s watchdog
    await expect.poll(() => posterOpacity(page)).toBe(1);
    expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
    expect((await watch.read()).events).toEqual(['scene-end:false']);
  } finally {
    for (const route of held) await route.continue(); // the chunk arrives late
  }
  await page.waitForTimeout(4000);
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await expect(hero(page)).not.toHaveAttribute('data-scene', /.*/);
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled');
  expect((await watch.read()).events).toEqual(['scene-end:false']);
  expect((await watch.read()).seen).toBeNull();
  expect(errors).toEqual([]);
});

test('a return visit starts the scene at the finished state: cooled at once, embers on, the console complete and never typed', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(() => {
    localStorage.setItem('ironafs-intro-seen', '1');
    window.__phases = [];
    window.__typed = 0;
    window.__posterAtCanvas = null;
    window.addEventListener('DOMContentLoaded', () => {
      const h = document.getElementById('hero');
      new MutationObserver(records => {
        for (const r of records) {
          if (r.type === 'attributes' && window.__phases.at(-1) !== h.dataset.phase) window.__phases.push(h.dataset.phase);
          for (const node of r.addedNodes ?? []) {
            if (node.nodeName === 'CANVAS') window.__posterAtCanvas = getComputedStyle(h.querySelector('img.hero-poster, .hero-poster img')).opacity;
          }
        }
      }).observe(h, { attributes: true, attributeFilter: ['data-phase'], childList: true, subtree: true });
      new MutationObserver(() => { window.__typed++; }).observe(document.getElementById('console-typed'), { subtree: true, childList: true, characterData: true });
    });
  });
  await phoneInputs(page);
  await page.goto('/?test');
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  // the poster stayed in place until the canvas had drawn a frame
  expect(await page.evaluate(() => window.__posterAtCanvas)).toBe('1');
  await expect(page.locator('#hero canvas.hero-canvas')).toHaveCount(1);
  expect(Number(await hero(page).getAttribute('data-t-cooled'))).toBeLessThan(0.2);
  await expect.poll(async () => JSON.parse(await hero(page).getAttribute('data-embers'))[0]).toBeGreaterThan(0.5);
  expect(await hero(page).getAttribute('data-pool')).toBe('0');
  const bases = JSON.parse(await hero(page).getAttribute('data-base'));
  expect(bases).toHaveLength(7);
  for (const y of bases) expect(Math.abs(y - TRAY_TOP)).toBeLessThanOrEqual(0.01);
  await page.waitForTimeout(1500);
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled');
  expect(await page.evaluate(() => window.__phases.filter(p => p !== 'cooled'))).toEqual([]);
  expect(await page.evaluate(() => window.__typed)).toBe(0);
  expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
  await expect.poll(() => posterOpacity(page)).toBe(0);
  expect(errors).toEqual([]);
});

// At rest, on the 1440x900 laptop, "IronAFS" spans at least 60% of the window (the
// mockup's framing; it was 53% with the camera 20% further back), and it sits between the console and the status pill.
test('the word at rest spans at least 60% of a 1440x900 window, between the console and the status pill', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem('ironafs-intro-seen', '1'));
  await phoneInputs(page);
  await page.goto('/?test');
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  await expect.poll(async () => JSON.parse((await hero(page).getAttribute('data-letters')) ?? '[]').length).toBe(7);
  const m = await page.evaluate(() => {
    const letters = JSON.parse(document.getElementById('hero').dataset.letters);
    return {
      left: Math.min(...letters.map(b => b[0])), right: Math.max(...letters.map(b => b[2])),
      top: Math.min(...letters.map(b => b[1])), bottom: Math.max(...letters.map(b => b[3])),
      term: document.querySelector('.term').getBoundingClientRect().bottom,
      status: document.querySelector('.hero .pill').getBoundingClientRect().top,
    };
  });
  expect((m.right - m.left) / 1440, `the word is ${Math.round(m.right - m.left)} px wide`).toBeGreaterThanOrEqual(0.6);
  expect(m.top, 'below the console').toBeGreaterThan(m.term);
  expect(m.bottom, 'above the status pill').toBeLessThanOrEqual(m.status);
});

test('reduced motion on a return visit keeps the poster: no canvas, no scene', async ({ page }) => {
  const watch = await watchHero(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('ironafs-intro-seen', '1'));
  await page.goto('/');
  await page.waitForTimeout(3000);
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await expect(hero(page)).not.toHaveAttribute('data-scene', /.*/);
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled');
  expect(await posterOpacity(page)).toBe(1);
  expect((await watch.poster({ seen: '1' })).probes).toBe(0);
});

test('replay starts the scene on a return visit, but not under reduced motion', async ({ page, browser }) => {
  await page.addInitScript(() => localStorage.setItem('ironafs-intro-seen', '1'));
  await phoneInputs(page);
  await page.goto('/?test'); // no frame-rate floor: the scene must outlive its first 2 s on software GL
  await page.locator('#replay').click();
  await expect(hero(page)).toHaveAttribute('data-phase', 'chip', { timeout: 15_000 });
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  await expect(page.locator('#hero canvas.hero-canvas')).toHaveCount(1);

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: test.info().project.use.viewport, reducedMotion: 'reduce' });
  const reduced = await context.newPage();
  const watch = await watchHero(reduced);
  await reduced.goto('/');
  expect((await watch.poster()).probes).toBe(0);
  await reduced.locator('#replay').click();
  await reduced.waitForTimeout(3000);
  await expect(reduced.locator('#hero canvas')).toHaveCount(0);
  await expect(reduced.locator('#hero')).not.toHaveAttribute('data-scene', /.*/);
  expect((await watch.poster({ events: ['replay'], instant: true })).probes).toBe(0);
  await context.close();
});

test('the test hook shows the scene clock and phase times only with ?test', async ({ page }) => {
  await phoneInputs(page);
  await page.goto('/?test');
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  await expect.poll(async () => Number(await hero(page).getAttribute('data-t'))).toBeGreaterThan(0.3);
  expect(await hero(page).getAttribute('data-t-chip')).not.toBeNull();
  await page.close(); // one software-GL scene at a time
  const plain = await page.context().newPage();
  await phoneInputs(plain);
  await plain.goto('/');
  await expect(plain.locator('#hero')).toHaveAttribute('data-scene', 'live', { timeout: 30_000 });
  expect(await plain.locator('#hero').evaluate(el => el.getAttributeNames().filter(n => n === 'data-t' || n.startsWith('data-t-')))).toEqual([]);
});

test('WEBGL_lose_context mid-intro: poster back, console complete, cooled', async ({ page }) => {
  const errors = [];
  const watch = await watchHero(page);
  page.on('pageerror', e => errors.push(String(e)));
  await phoneInputs(page);
  await page.goto('/?test'); // no frame-rate floor: the scene must outlive its first 2 s on software GL
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => {
    const gl = document.querySelector('#hero canvas.hero-canvas').getContext('webgl2');
    gl.getExtension('WEBGL_lose_context').loseContext();
    return gl.isContextLost();
  })).toBe(true);
  await expect(hero(page)).not.toHaveAttribute('data-scene', /.*/);
  expect((await watch.read()).events).toEqual(['scene-end:true']);
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled');
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await expect.poll(() => posterOpacity(page)).toBe(1);
  expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
  await page.waitForTimeout(1500);
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled');
  expect(errors).toEqual([]);
});

test('the render loop stops while the hero is scrolled out of view', async ({ page }) => {
  // the scene's own frames (each sets data-t through the ?test hook), not every animation frame on the page: the
  // header's scroll handling draws frames of its own while a slow page finishes its smooth scroll
  await page.addInitScript(() => {
    window.__raf = 0;
    window.addEventListener('DOMContentLoaded', () => {
      new MutationObserver(() => { window.__raf++; }).observe(document.getElementById('hero'), { attributes: true, attributeFilter: ['data-t'] });
    });
  });
  await phoneInputs(page);
  await page.goto('/?test'); // no frame-rate floor: the scene must outlive its first 2 s on software GL
  await expect(hero(page)).toHaveAttribute('data-scene', 'live', { timeout: 15_000 });
  const count = async ms => {
    const before = await page.evaluate(() => window.__raf);
    await page.waitForTimeout(ms);
    return (await page.evaluate(() => window.__raf)) - before;
  };
  // software GL under a loaded test run can manage only a frame or two a second: poll, never one fixed window
  await expect.poll(() => count(1500), { timeout: 15_000 }).toBeGreaterThan(1);
  // past the hero's pin (the hand-off's tall scroll on desktop, the hero itself elsewhere), not only the hero's stage
  await page.evaluate(() => window.scrollTo({ top: document.querySelector('.hero-pin').offsetHeight + 600, behavior: 'instant' }));
  await page.waitForTimeout(3000); // a frame already under way may finish (a slow runner draws one in ~1 s)
  await expect.poll(() => count(1500), { timeout: 20_000 }).toBe(0); // and it stays stopped: a quiet 1.5 s window
  const where = () => page.evaluate(() => { const r = document.querySelector('#hero canvas').getBoundingClientRect(); return `scrollY ${scrollY}, canvas ${Math.round(r.top)}..${Math.round(r.bottom)} of ${innerHeight}`; });
  expect(await count(1500), await where()).toBe(0);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await expect.poll(() => count(1500), { timeout: 15_000 }).toBeGreaterThan(1);
});

async function noWebglVisit(page) {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  expect(await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'))).toBe(false);
  expect(await page.evaluate(() => document.createElement('canvas').getContext('webgl2'))).toBeNull();
  const watch = await watchHero(page);
  const constructor = await page.evaluate(() => 'WebGL2RenderingContext' in window);
  if (constructor) await watch.idle('/');
  else await page.goto('/');
  await expect(hero(page)).toHaveAttribute('data-phase', 'cooled', { timeout: 12_000 });
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await expect(hero(page)).not.toHaveAttribute('data-scene', /.*/);
  await expect.poll(() => posterOpacity(page)).toBe(1);
  expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
  await watch.poster({ typed: true, waits: constructor ? 1 : 0, events: constructor ? ['no-scene'] : [] });
  expect(errors).toEqual([]);
}

test('[no-webgl] without WebGL the poster stays, no page errors', async ({ page }) => {
  await noWebglVisit(page);
});

test('[no-webgl] a 390px first visit types once and keeps the poster', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const worker = await graphicsWorker(page, 'native');
  await noWebglVisit(page);
  await expect(page.locator('#site-header .rl')).toHaveAttribute('data-rust', 'static-rust');
  await expect(page.locator('#site-header canvas')).toHaveCount(0);
  expect((await worker.read()).every(job => job.terminated === 1)).toBe(true);
});

const decisions = state => state.phone.reads.filter(key => key === 'deviceMemory').length;

async function pausedPoster(page, capable) {
  await pauseHero(page);
  await phoneInputs(page, { deviceMemory: capable ? 8 : 2 });
  const watch = await watchHero(page);
  await page.goto('/?test');
  await expect(page.locator('html')).toHaveAttribute('data-hero-paused', '');
  await expect(page.locator('html')).not.toHaveAttribute('data-intro', /.*/);
  await page.waitForTimeout(1800); // beyond the automatic start's idle timeout
  await watch.isolate();
  const start = await watch.poster();
  expect(start.probes).toBe(0);
  expect(start.phone.reads).toEqual([]);
  return watch;
}

// The scene queues its successor before drawing. Count the request even if dispose cancels it in the same task.
async function pausedScene(page) {
  await phoneInputs(page);
  const watch = await watchHero(page);
  await page.addInitScript(() => {
    localStorage.setItem('ironafs-intro-seen', '1');
    const request = window.requestAnimationFrame;
    const calls = new WeakMap();
    const frames = () => Number(document.getElementById('hero')?.dataset.frames || 0);
    let tick;
    window.requestAnimationFrame = function (callback) {
      const count = calls.get(callback) ?? { requests: 0, ticks: 0 };
      calls.set(callback, count);
      count.requests++;
      return request.call(this, function (now) {
        const before = frames();
        callback.call(this, now);
        if (frames() > before && !tick) tick = callback;
        if (callback === tick) count.ticks++;
      });
    };
    window.__ticks = () => calls.get(tick)?.ticks ?? 0;
    document.addEventListener('hero:pause', event => {
      if (!event.detail.paused) return;
      const count = calls.get(tick);
      const { requests, ticks } = count;
      const paused = frames();
      const canvas = document.querySelector('#hero canvas.hero-canvas');
      const gl = canvas.getContext('webgl2');
      window.__oldScene = () => ({
        requests: count.requests - requests, ticks: count.ticks - ticks, frames: frames() - paused,
        same: canvas === document.querySelector('#hero canvas.hero-canvas'),
        connected: canvas.isConnected, lost: gl.isContextLost(),
      });
    }, true);
  });
  await watch.idle('/?test');
  await watch.live('cooled');
  await expect(page.locator('#hero canvas')).toBeInViewport();
  await expect.poll(() => page.evaluate(() => window.__ticks()), { timeout: 30_000 }).toBeGreaterThan(2);
  await page.locator('#hero-pause').click();
  await expect(page.locator('html')).toHaveAttribute('data-hero-paused', '');
  await settle(page);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.__oldScene())).toEqual({
    requests: 0, ticks: 0, frames: 0, same: true, connected: true, lost: false,
  });
  const before = await watch.read();
  expect(before.events).toEqual(['pause:true']);
  expect(before.probes).toBe(0);
  expect(before.workers).toBe(1);
  expect(decisions(before)).toBe(2);
  expect(before.seen).toBe('1');
  return { watch, before };
}

test.describe('phone starts', () => {
  test.beforeEach(() => {
    test.skip(test.info().project.name !== 'chromium-phone', 'start ownership on the Chromium phone');
    test.setTimeout(120_000);
  });

  test('Resume from a paused poster refuses a weak phone without typing', async ({ page }) => {
    const watch = await pausedPoster(page, false);
    await page.locator('#hero-pause').click();
    await settle(page);
    const state = await watch.read();
    expect(state.probes).toBe(0);
    expect(state.workers).toBe(0);
    expect(decisions(state)).toBe(1);
    await watch.poster({ events: ['pause:false'] });
  });

  for (const capable of [false, true]) {
    test(capable ? 'paused Replay probes once and starts only the intro' : 'paused Replay on a weak phone types once without starting a scene', async ({ page }) => {
      const watch = await pausedPoster(page, capable);
      await page.locator('#replay').click();
      await watch.settled();
      const state = await watch.read();
      expect(state.probes).toBe(0);
      expect(state.workers).toBe(capable ? 1 : 0);
      expect(decisions(state)).toBe(capable ? 2 : 1);
      const events = ['replay', 'pause:false'];
      expect(state.events).toEqual(events);
      expect(state.nested).toBe(1);
      await expect(page.locator('html')).not.toHaveAttribute('data-hero-paused', /.*/);
      if (capable) {
        const live = await watch.live('chip');
        expect(live.events).toEqual(events);
        expect(live.waits).toBe(1);
        await expect(hero(page)).toHaveAttribute('data-await-melt', '');
        await expect(page.locator('#console-typed')).toHaveText('');
      } else {
        await watch.poster({ events, typed: true });
      }
    });
  }

  test('a refused Replay cancels the held automatic start', async ({ page }) => {
    await phoneInputs(page, { deviceMemory: 2 });
    const watch = await watchHero(page);
    await watch.idle('/?test', async () => {
      await expect(hero(page)).toHaveAttribute('data-await-melt', '');
      await page.locator('#replay').click();
      await page.evaluate(() => { window.__changePhone({ deviceMemory: 8 }); });
    });
    const state = await watch.read();
    expect(state.probes).toBe(0);
    expect(state.workers).toBe(0);
    expect(decisions(state)).toBe(1);
    await watch.poster({ waits: 1, events: ['replay'], typed: true });
  });

  test('a refused Replay at the first build yield releases the abandoned context', async ({ page }) => {
    await phoneInputs(page);
    const watch = await watchHero(page);
    await page.addInitScript(() => {
      localStorage.setItem('ironafs-intro-seen', '1');
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        const gl = getContext.call(this, type, ...args);
        if (!window.__abandoned && type === 'webgl2' && gl && this.matches('#hero canvas.hero-canvas')) {
          window.__abandoned = () => !this.isConnected && gl.isContextLost();
          queueMicrotask(() => {
            window.__changePhone({ deviceMemory: 2 });
            document.getElementById('replay').click();
            window.__detached = !this.isConnected;
          });
        }
        return gl;
      };
    });
    await watch.idle('/?test');
    await expect.poll(() => page.evaluate(() => window.__abandoned?.()), { timeout: 30_000 }).toBe(true);
    const state = await watch.read();
    expect(state.probes).toBe(0);
    expect(state.workers).toBe(1);
    expect(await page.evaluate(() => window.__detached)).toBe(true);
    expect(decisions(state)).toBe(3);
    expect(state.canvases).toBe(1);
    expect(state.live).toBe(0);
    await watch.poster({ before: state, typed: true, events: ['replay'] });
  });

  for (const capable of [false, true]) {
    test(capable ? 'Replay replaces a paused scene without requeuing its tick' : 'refused Replay retires a paused scene without requeuing its tick', async ({ page }) => {
      const { watch, before } = await pausedScene(page);
      if (!capable) await page.evaluate(() => { window.__changePhone({ deviceMemory: 2 }); });
      await page.locator('#replay').click();
      const old = await page.evaluate(() => window.__oldScene());
      expect(old.requests).toBe(0);
      expect(old).toMatchObject({ ticks: 0, same: false, connected: false, lost: true });
      const events = ['pause:true', 'replay', 'pause:false'];
      const state = capable ? await watch.live('chip', 2) : await watch.poster({ before, events, typed: true });
      expect(state.events).toEqual(events);
      expect(state.nested).toBe(1);
      expect(decisions(state) - decisions(before)).toBe(capable ? 2 : 1);
      expect(state.workers - before.workers).toBe(capable ? 1 : 0);
      expect(state.probes - before.probes).toBe(0);
      if (capable) await expect(hero(page)).toHaveAttribute('data-await-melt', '');
      expect(await page.evaluate(() => window.__oldScene())).toMatchObject({ requests: 0, ticks: 0, same: false });
    });
  }

  test('Resume keeps a paused scene and its tick even after a weak hint', async ({ page }) => {
    const { watch, before } = await pausedScene(page);
    await page.evaluate(() => { window.__changePhone({ deviceMemory: 2 }); });
    await page.locator('#hero-pause').click();
    await expect.poll(() => page.evaluate(() => window.__oldScene().ticks), { timeout: 30_000 }).toBeGreaterThan(1);
    const old = await page.evaluate(() => window.__oldScene());
    expect(old).toMatchObject({ same: true, connected: true, lost: false });
    expect(old.frames).toBeGreaterThan(1);
    const state = await watch.live('cooled');
    expect(state.events).toEqual(['pause:true', 'pause:false']);
    expect(state.jobs).toEqual(before.jobs);
    expect(state.phone).toEqual(before.phone);
    expect(state.attempts).toEqual(before.attempts);
    expect(state.writes).toBe(0);
    expect(state.seen).toBe(before.seen);
    expect(state.waits).toBe(0);
    expect(await page.locator('#console-typed .line').evaluateAll(els => els.map(el => el.textContent))).toEqual(LINES);
  });
  async function hold(page, first) {
    if (!first) await page.addInitScript(() => localStorage.setItem('ironafs-intro-seen', '1'));
    const worker = await phoneInputs(page, {}, 'software-or-none');
    const watch = await watchHero(page);
    await watch.releaseIdle('/?test', () => worker.next('hold'));
    await settle(page);
    const state = await watch.read();
    expect(state.probes).toBe(0);
    expect(state.jobs.map(j => j.terminated)).toEqual([1, 0]);
    expect(state.attempts).toEqual([]);
    expect(state.canvases).toBe(0);
    expect(state.events).toEqual([]);
    expect(decisions(state)).toBe(1);
    expect(state.waits).toBe(Number(first));
    return { watch, worker };
  }

  for (const visit of ['first', 'return']) for (const action of ['Replay', 'pause', 'reduce']) {
    test(action + ' cancels a pending ' + visit + ' check', async ({ page }) => {
      const first = visit === 'first';
      const { watch, worker } = await hold(page, first);
      const events = [];
      if (action === 'Replay') {
        await page.locator('#replay').click();
        expect((await worker.read()).map(job => job.terminated)).toEqual([1, 1, 0]);
        await worker.reply('accelerated', 1);
        await settle(page);
        await expect(hero(page)).toHaveAttribute('data-await-melt', '');
        await expect(page.locator('#console-typed .caret')).toHaveCount(1);
        await expect(page.locator('#console-typed')).toHaveText('');
        const held = await watch.read();
        expect(held.events).toEqual(['replay']);
        expect(held.attempts).toEqual([]);
        expect(held.seenWrites).toBe(0);
        await worker.reply('software-or-none');
        await worker.done(3);
        await worker.reply('accelerated', 1);
        events.push('replay', 'no-scene');
      } else {
        if (action === 'pause') {
          await page.locator('#hero-pause').click();
          events.push('pause:true');
        } else await page.emulateMedia({ reducedMotion: 'reduce' });
        await worker.done(2);
        if (first) events.push('scene-end:true');
        if (action === 'reduce') await page.emulateMedia({ reducedMotion: 'no-preference' });
        await worker.reply('accelerated', 1);
      }
      const replay = action === 'Replay';
      const state = await watch.poster({
        events, waits: Number(first || replay), seen: first ? null : '1', instant: first && !replay, typed: replay,
      });
      expect(state.jobs[1].late).toBe(replay ? 2 : 1);
      expect(state.jobs).toHaveLength(replay ? 3 : 2);
      expect(state.probes).toBe(0);
      expect(decisions(state)).toBe(replay ? 2 : 1);
    });
  }

  for (const answer of ['accelerated', 'unknown']) {
    test('saveData changing during a check vetoes ' + answer, async ({ page }) => {
      const { watch, worker } = await hold(page, true);
      await page.evaluate(() => { window.__changePhone({ saveData: true }); });
      await worker.reply(answer);
      await worker.done(2);
      const state = await watch.poster({ waits: 1, typed: true, events: ['no-scene'] });
      expect(state.probes).toBe(0);
      expect(decisions(state)).toBe(2);
      expect(state.phone.reads.filter(k => k === 'saveData')).toHaveLength(2);
    });
  }

  test('fine 899 becomes desktop at 900 while software is pending', async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: test.info().project.use.baseURL, viewport: { width: 899, height: 844 }, hasTouch: false, isMobile: false,
    });
    try {
      const page = await context.newPage();
      const { watch, worker } = await hold(page, false);
      const tier = () => page.evaluate(() => [matchMedia('(max-width: 899px)').matches, matchMedia('(pointer: coarse)').matches]);
      expect(await tier()).toEqual([true, false]);
      await page.setViewportSize({ width: 900, height: 844 });
      expect(await tier()).toEqual([false, false]);
      await worker.reply('software-or-none');
      await worker.done(2);
      const state = await watch.live('cooled');
      expect(decisions(state)).toBe(1);
      expect(state.probes).toBe(1);
      expect(state.phone.debug).toBe(0);
      expect(state.events).toEqual([]);
      expect(state.writes).toBe(0);
      expect(state.seen).toBe('1');
      await expect(hero(page)).toHaveAttribute('data-fps-floor', '24');
      await expect(page.locator('#site-header .rl')).toHaveAttribute('data-rust', 'static-rust');
    } finally { await context.close(); }
  });

  for (const admitted of [false, true]) {
    test(admitted ? 'admission gives the held scene a fresh visible deadline' : 'the first visible deadline cancels a held phone check', async ({ page }) => {
      await page.clock.install();
      await page.addInitScript(() => {
        let hidden = false;
        Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
        Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
        window.__hide = value => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); };
      });
      const worker = await phoneInputs(page, {}, 'software-or-none');
      const watch = await watchHero(page);
      const held = [];
      if (admitted) await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => { held.push(route); });
      try {
        await watch.releaseIdle('/?test', async () => {
          await worker.next('hold');
          await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 500)));
          const elapsed = await page.evaluate(() => performance.now() - window.__readHero().waitStarted);
          expect(elapsed).toBeLessThan(10_000);
          await page.clock.fastForward(10_000 - Math.round(elapsed));
        });
        const check = await watch.read();
        expect(check.probes).toBe(0);
        expect(check.jobs.map(j => j.terminated)).toEqual([1, 0]);
        expect(check.attempts).toEqual([]);
        if (admitted) {
          await worker.reply('accelerated');
          await expect.poll(() => held.length).toBe(1);
          await page.clock.fastForward(11_950);
        } else {
          await page.evaluate(() => window.__hide(true));
          await page.clock.fastForward(3000);
          await page.evaluate(() => window.__hide(false));
          await page.clock.fastForward(1950);
        }
        expect((await watch.read()).events).toEqual([]);
        await expect(hero(page)).toHaveAttribute('data-await-melt', '');
        await page.clock.fastForward(100);
        const end = await watch.read();
        expect(end.events).toEqual(['scene-end:false']);
        expect(end.seenWrites).toBe(0);
        expect(end.seen).toBeNull();
        expect(end.prefixes).toEqual([LINES.join('').length]);
        expect(end.jobs.map(j => j.terminated)).toEqual([1, 1]);
        if (!admitted) await worker.reply('accelerated');
      } finally {
        await page.clock.resume();
        for (const route of held) await route.continue();
      }
      await page.waitForTimeout(1000);
      const state = await watch.poster({
        events: ['scene-end:false'], expired: true, waits: 1,
        before: admitted ? { attempts: (await watch.read()).attempts, live: 0, canvases: 0 } : undefined,
      });
      expect(state.probes).toBe(0);
      expect(decisions(state)).toBe(admitted ? 2 : 1);
      if (!admitted) expect(state.jobs[1].late).toBe(1);
    });
  }
});
