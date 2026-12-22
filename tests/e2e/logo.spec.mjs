import { test, expect } from '@playwright/test';
import { withoutScene } from './util.mjs';

// The header wordmark rusts: "AFS" is bare steel
// on load and rust covers it in about two seconds; hovering the logo burns the rust off, and it creeps back after;
// reduced motion shows the finished, rusted wordmark at once. Rust is a pixel whose red exceeds its blue by more than 40.
// ready() also keeps AFS's pixels as mounted (window.__mounted, read by mounted()): the start, before the first frame.
async function ready(page, { theme, path = '/' } = {}) {
  // the header is under test, not the hero: no 3D scene competing for the CPU (menu.spec.mjs does the same)
  await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => route.abort());
  await page.addInitScript(theme => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', e => window.__violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    // Set the header's theme as it is parsed, before the module script mounts it.
    if (theme) new MutationObserver((_, observer) => {
      const logo = document.querySelector('#site-header [data-rust-logo]');
      if (logo) { logo.dataset.theme = theme; logo.classList.replace('rl-dark', `rl-${theme}`); observer.disconnect(); }
    }).observe(document, { childList: true, subtree: true });
    // data-rust="mounted" is set as the canvas goes in; this runs once that task has drawn AFS at its start (rust 0)
    // and before the first frame moves it: the start itself, however late a test gets to read the canvas
    window.__mounted = null;
    new MutationObserver((_, observer) => {
      const logo = document.querySelector('#site-header [data-rust-logo]');
      if (logo?.dataset.rust !== 'mounted') return;
      observer.disconnect();
      const canvas = logo.querySelector('.rl-canvas');
      const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let n = 0, rust = 0, lightness = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 128) continue;
        n++;
        if (d[i] - d[i + 2] > 40) rust++;
        lightness += (d[i] + d[i + 1] + d[i + 2]) / 3;
      }
      window.__mounted = { n, rust: rust / n, light: lightness / n };
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-rust'] });
  }, theme);
  await page.goto(path);
}

/** The share of AFS's opaque pixels that are rust, and their mean brightness. */
const afs = page => page.evaluate(() => {
  const canvas = document.querySelector('#site-header .rl-canvas');
  if (!canvas) return null;
  const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let n = 0, rust = 0, light = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 128) continue;
    n++;
    if (d[i] - d[i + 2] > 40) rust++;
    light += (d[i] + d[i + 1] + d[i + 2]) / 3;
  }
  return { n, rust: rust / n, light: light / n };
});
/** AFS as mounted (ready()): its share of rust and mean brightness at the start. */
const mounted = page => page.waitForFunction(() => window.__mounted).then(handle => handle.jsonValue());

test('AFS starts as steel and is rust after 2.5 s, with no CSP violation', async ({ page }) => {
  await ready(page);
  const logo = page.locator('#site-header [data-rust-logo]');
  await expect(logo).toHaveAttribute('data-rust', /rusting|rusted/);
  const first = await mounted(page);
  expect(first.n, 'AFS is drawn').toBeGreaterThan(200);
  expect(first.rust, 'bare steel at the start').toBeLessThan(0.3);
  await page.waitForTimeout(2500);
  expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
  expect(await page.evaluate(() => window.__violations)).toEqual([]);
});

test('hovering the logo burns the rust off within 1.5 s, and it rusts back after', async ({ page, isMobile }) => {
  test.skip(isMobile, 'hover is a pointer device thing');
  await ready(page);
  await expect(page.locator('#site-header [data-rust-logo]')).toHaveAttribute('data-rust', 'rusted', { timeout: 6000 });
  // read once before the hover (as the 404 test does): a canvas's first read is a GPU readback, seconds long on
  // software GL, and it must not take up the 1.5 s
  expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
  await page.locator('#site-header .brand').hover();
  await expect.poll(async () => (await afs(page)).rust, { timeout: 1500, intervals: [100] }).toBeLessThanOrEqual(0.05);
  await page.mouse.move(700, 600);
  await expect.poll(async () => (await afs(page)).rust, { timeout: 5000 }).toBeGreaterThanOrEqual(0.95);
});

test('reduced motion: the rusted wordmark at once, still, and hover changes nothing', async ({ page, isMobile }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await ready(page);
  const logo = page.locator('#site-header [data-rust-logo]');
  await expect(logo).toHaveAttribute('data-rust', 'still');
  expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
  const cell = () => page.locator('#site-header .rl-cell').innerHTML();
  const before = await cell();
  if (!isMobile) await page.locator('#site-header .brand').hover();
  await page.waitForTimeout(600);
  expect(await cell(), 'the cell does not turn').toBe(before);
  expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
});

test('light theme: gunmetal steel, darker than the dark theme\'s', async ({ page }) => {
  await ready(page, { theme: 'light' });
  await expect(page.locator('#site-header [data-rust-logo]')).toHaveAttribute('data-rust', /rusting|rusted/);
  const first = await mounted(page);
  expect(first.rust).toBeLessThan(0.3);
  expect(first.light, 'gunmetal').toBeLessThan(110);
});

test('the header keeps its height and the logo its size', async ({ page }) => {
  await ready(page);
  await expect(page.locator('#site-header [data-rust-logo]')).toHaveAttribute('data-rust', /rusting|rusted/);
  const m = await page.evaluate(() => ({
    header: document.querySelector('#site-header .header-inner').getBoundingClientRect().height,
    logo: document.querySelector('#site-header [data-rust-logo]').getBoundingClientRect().width,
    vw: innerWidth,
  }));
  expect(m.header).toBe(m.vw >= 900 ? 64 : 56);
  expect(Math.abs(m.logo - (m.vw >= 900 ? 134 : 117)), `the logo is ${m.logo} px wide`).toBeLessThanOrEqual(6);
});

// The same wordmark, larger, on the 404 page. It follows the visitor's theme. (The home page shows one logo, the
// header's: #follow has none.)
const afsIn = (page, selector) => page.evaluate(sel => {
  const canvas = document.querySelector(`${sel} .rl-canvas`);
  if (!canvas) return null;
  const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let n = 0, rust = 0, light = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 128) continue;
    n++;
    if (d[i] - d[i + 2] > 40) rust++;
    light += (d[i] + d[i + 1] + d[i + 2]) / 3;
  }
  return { n, rust: rust / n, light: light / n };
}, selector);

for (const [name, path, selector] of [['404', '/no-such-page', '.not-found']]) {
  test(`${name}: AFS rusts in 2.5 s and hovering burns it off within 1.5 s, with no CSP violation`, async ({ page, isMobile }) => {
    await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => route.abort());
    await page.addInitScript(() => {
      window.__violations = [];
      document.addEventListener('securitypolicyviolation', e => window.__violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    await page.goto(path);
    const logo = page.locator(`${selector} [data-rust-logo]`);
    await logo.scrollIntoViewIfNeeded();
    await expect(logo).toHaveAttribute('data-rust', /rusting|rusted/);
    const first = await afsIn(page, selector);
    expect(first.n, 'AFS is drawn, larger than the header\'s').toBeGreaterThan(1000);
    expect(first.rust, 'bare steel at the start').toBeLessThan(0.3);
    await page.waitForTimeout(2500);
    expect((await afsIn(page, selector)).rust).toBeGreaterThanOrEqual(0.95);
    if (!isMobile) {
      await logo.hover();
      await expect.poll(async () => (await afsIn(page, selector)).rust, { timeout: 1500, intervals: [100] }).toBeLessThanOrEqual(0.05);
    }
    expect(await page.evaluate(() => window.__violations)).toEqual([]);
  });

  test(`${name}: the logo follows the theme (gunmetal in light, steel in dark)`, async ({ page }) => {
    await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => route.abort());
    const resolved = {};
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' }); // still: the finished, rusted mark
      await page.goto('about:blank'); // a fresh document for each scheme
      await page.goto(path);
      const logo = page.locator(`${selector} [data-rust-logo]`);
      await logo.scrollIntoViewIfNeeded();
      await expect(logo).toHaveAttribute('data-rust', 'still');
      resolved[scheme] = await page.evaluate(sel => {
        // the steel "Ir" and "n" are text with a gradient: read the theme from the class the script resolved
        return document.querySelector(`${sel} [data-rust-logo]`).classList.contains('rl-light') ? 'light' : 'dark';
      }, selector);
    }
    expect(resolved).toEqual({ light: 'light', dark: 'dark' });
  });

  test(`${name}: reduced motion shows the rusted wordmark at once`, async ({ page }) => {
    await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => route.abort());
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(path);
    const logo = page.locator(`${selector} [data-rust-logo]`);
    await logo.scrollIntoViewIfNeeded();
    await expect(logo).toHaveAttribute('data-rust', 'still');
    expect((await afsIn(page, selector)).rust).toBeGreaterThanOrEqual(0.95);
  });
}

test('the home page has one logo, the header\'s: #follow has none', async ({ page }) => {
  await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => route.abort());
  await page.goto('/');
  await expect(page.locator('#site-header [data-rust-logo]')).toHaveCount(1);
  await expect(page.locator('#follow [data-rust-logo]')).toHaveCount(0);
  await expect(page.locator('main [data-rust-logo]')).toHaveCount(0);
});

// : the auto-themed logos follow a theme change in the same document: the palette class,
// the steel on the canvas, and still one animation loop (its ?test frame counter keeps its rate).
for (const [name, path, selector] of [['404', '/no-such-page?test', '.not-found']]) {
  test(`${name}: a live theme change dark -> light -> dark re-themes the logo (class and pixels), with one loop`, async ({ page }) => {
    await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => route.abort());
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(path);
    const logo = page.locator(`${selector} [data-rust-logo]`);
    await logo.scrollIntoViewIfNeeded();
    await expect(logo).toHaveAttribute('data-rust', /rusting|rusted/);
    await expect(logo).toHaveClass(/\brl-dark\b/);
    // burn the rust off (the hover handler; dispatched, so phones run it too) so the canvas shows its bare steel
    await logo.dispatchEvent('pointerenter');
    await expect.poll(async () => (await afsIn(page, selector)).rust, { timeout: 3000 }).toBeLessThanOrEqual(0.05);
    const steel = async () => (await afsIn(page, selector)).light;
    const rate = async () => {
      const frames = () => logo.evaluate(el => Number(el.dataset.frames || 0));
      const a = await frames();
      await page.waitForTimeout(1000);
      return (await frames()) - a;
    };
    expect(await steel(), 'dark: bright steel').toBeGreaterThan(140);
    const before = await rate();
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await expect(logo).toHaveClass(new RegExp(`\\brl-${scheme}\\b`));
      await expect(logo).not.toHaveClass(new RegExp(`\\brl-${scheme === 'light' ? 'dark' : 'light'}\\b`));
      if (scheme === 'light') await expect.poll(steel, { message: 'light: gunmetal' }).toBeLessThan(110);
      else await expect.poll(steel, { message: 'dark: steel again' }).toBeGreaterThan(140);
    }
    const after = await rate();
    expect(before, 'the loop runs').toBeGreaterThan(5);
    expect(after, `one loop: ${before} frames/s before, ${after} after`).toBeLessThan(before * 1.5);
    expect(await logo.locator('.rl-canvas').count()).toBe(1);
    expect(await logo.locator('.rl-cell > defs').count()).toBe(1);
  });
}

test('the header logo (theme="dark") keeps its steel through a live theme change', async ({ page }) => {
  await page.route(/\/_astro\/scene\.[^/]*\.js$/, route => route.abort());
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  const logo = page.locator('#site-header [data-rust-logo]');
  await expect(logo).toHaveAttribute('data-rust', /rusting|rusted/);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(300);
  await expect(logo).toHaveClass(/\brl-dark\b/);
  await expect(logo).not.toHaveClass(/\brl-light\b/);
});

// A tick can request its successor before publishing data-frames. Keep the requests for each
// callback from the start so the first tick identifies both itself and its pending successor.
async function watchLogo(page, { theme, path = '/?test', pause, hold = false } = {}) {
  await withoutScene(page);
  await page.addInitScript(({ pause, hold }) => {
    const host = () => document.querySelector('#site-header [data-rust-logo]');
    const frames = () => Number(host()?.dataset.frames || 0);
    const svg = () => host().querySelector('.rl-cell');
    const sheen = () => [...host().querySelectorAll('.rl-steel')].map(span => {
      const animation = span.getAnimations().find(a => a.animationName === 'rl-sheen');
      return { state: animation?.playState, time: animation?.currentTime, position: getComputedStyle(span).backgroundPosition };
    });
    const pose = () => ({
      cell: svg().innerHTML, pixels: host().querySelector('.rl-canvas').toDataURL(),
      times: sheen().map(s => s.time), at: document.timeline.currentTime,
    });
    let hidden = false;
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
    const hide = value => {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const request = window.requestAnimationFrame, cancel = window.cancelAnimationFrame;
    const calls = new WeakMap(), pending = new Map();
    let tick, start;
    const counts = () => {
      const count = calls.get(tick);
      return { requests: count?.requests ?? 0, ticks: count?.ticks ?? 0, pending: count?.pending ?? 0, peak: count?.peak ?? 0, frames: frames() };
    };
    const watch = window.__logo = { counts, sheen, hide, samples: [], states: [] };
    new MutationObserver(records => {
      for (const r of records) if (r.target === host()) watch.states.push(r.target.dataset.rust);
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-rust'] });

    // An exit may be delivered a frame after the transform. Save the pose at delivery.
    // Only the initial-intersection test holds back an entry, and only for the header.
    if (hold || pause === 'outside') window.IntersectionObserver = class extends IntersectionObserver {
      constructor(callback, options) {
        super((entries, observer) => {
          const entry = entries.findLast(e => e.target === host());
          if (entry && !entry.isIntersecting && watch.before) watch.before = pose();
          if (!hold || !entry) return callback(entries, observer);
          const rest = entries.filter(e => e !== entry);
          if (rest.length) callback(rest, observer);
          watch.release = () => {
            hold = false;
            for (let i = 0; i < 2; i++) callback([{ target: entry.target, isIntersecting: false }, entry], observer);
          };
        }, options);
      }
    };

    function remove(id) {
      const count = pending.get(id);
      if (count) count.pending--;
      pending.delete(id);
    }
    window.cancelAnimationFrame = function (id) {
      remove(id);
      cancel.call(this, id);
    };
    window.requestAnimationFrame = function (callback) {
      const count = calls.get(callback) ?? { requests: 0, ticks: 0, pending: 0, peak: 0 };
      calls.set(callback, count);
      count.requests++;
      count.peak = Math.max(count.peak, ++count.pending);
      const id = request.call(this, function (now) {
        remove(id);
        const before = frames();
        callback.call(this, now);
        if (frames() > before) tick ??= callback;
        if (callback !== tick) return;
        count.ticks++;
        const cell = svg(), core = cell.querySelector('.rl-core');
        const state = host().dataset.rust;
        watch.samples.push({
          state, pending: count.pending, yaw: cell.querySelector('line').getAttribute('x2'), radius: core.getAttribute('r'),
          filter: getComputedStyle(core).filter, pulse: cell.style.getPropertyValue('--pulse'), sheen: sheen(),
        });
        start ??= now;
        // Suspend inside the frame. A round trip to the runner could miss the whole transition.
        if (pause && !watch.before && state === 'rusting' && now - start >= 700) {
          watch.before = pose();
          if (pause === 'hidden') hide(true);
          else host().style.transform = 'translateY(-200vh)';
        }
        if (watch.resuming && !watch.after) watch.after = pose();
      });
      pending.set(id, count);
      return id;
    };
  }, { pause, hold });
  await ready(page, { theme, path });
  return page.locator('#site-header [data-rust-logo]');
}

// Count even a request cancelled in the same task and a write that leaves the same SVG.
async function quiet(page) {
  const result = await page.evaluate(async () => {
    const { counts, sheen } = window.__logo;
    const host = document.querySelector('#site-header [data-rust-logo]');
    const cell = host.querySelector('.rl-cell');
    let writes = 0;
    const observer = new MutationObserver(records => { writes += records.length; });
    observer.observe(cell, { subtree: true, attributes: true, childList: true });
    const spans = [...host.querySelectorAll('.rl-steel')];
    await Promise.all(spans.flatMap(span => span.getAnimations().map(a => a.ready)));
    observer.takeRecords();
    writes = 0;
    const before = counts(), steel = sheen(), start = performance.now(), at = document.timeline.currentTime;
    let changed = false;
    do {
      await new Promise(requestAnimationFrame);
      if (JSON.stringify(sheen()) !== JSON.stringify(steel)) changed = true;
    } while (performance.now() - start < 1000);
    writes += observer.takeRecords().length;
    observer.disconnect();
    const after = counts();
    return {
      pending: before.pending + after.pending, requests: after.requests - before.requests,
      ticks: after.ticks - before.ticks, frames: after.frames - before.frames,
      writes, changed, steel, sameCell: cell === host.querySelector('.rl-cell'), elapsed: document.timeline.currentTime - at,
    };
  });
  expect(result.pending, 'no logo tick pending at either end of the second').toBe(0);
  expect(result.requests).toBe(0);
  expect(result.ticks).toBe(0);
  expect(result.frames).toBe(0);
  expect(result.sameCell).toBe(true);
  expect(result.writes).toBe(0);
  expect(result.steel).toHaveLength(2);
  for (const s of result.steel) {
    expect(s.state).toBe('paused');
    expect(Number.isFinite(s.time)).toBe(true);
  }
  expect(result.changed, 'both sheen times and positions stayed fixed').toBe(false);
  return result.elapsed;
}

async function moving(page, state) {
  const samples = await page.evaluate(state => window.__logo.samples.filter(s => s.state === state), state);
  expect(samples.length, state).toBeGreaterThan(1);
  expect(samples.some(s => s.pending === 1), 'the tracker saw the next tick').toBe(true);
  expect(new Set(samples.map(s => s.yaw)).size).toBeGreaterThan(1);
  expect(new Set(samples.map(s => s.radius)).size).toBeGreaterThan(1);
  for (const i of [0, 1]) {
    const steel = samples.map(s => s.sheen[i]);
    expect(steel.every(s => s.state === 'running')).toBe(true);
    expect(steel.at(-1).time).toBeGreaterThan(steel[0].time);
    expect(new Set(steel.map(s => s.position)).size).toBeGreaterThan(1);
  }
  const filters = [...new Set(samples.map(s => s.filter))];
  expect(filters, 'the warm halo stays fixed while the core changes size').toHaveLength(1);
  expect(filters[0].match(/drop-shadow\(/g)).toHaveLength(2);
  expect(samples.every(s => !s.pulse), 'no --pulse on the SVG').toBe(true);
  return filters[0];
}

const pointer = (page, event) => page.locator('#site-header .brand').dispatchEvent(event);

test('header stops at rusted and bare', async ({ page }) => {
  const logo = await watchLogo(page);
  await expect(logo).toHaveAttribute('data-rust', 'rusted');
  expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
  const halo = await moving(page, 'rusting');
  await quiet(page);
  await pointer(page, 'pointerenter');
  await expect(logo).toHaveAttribute('data-rust', 'bare');
  expect((await afs(page)).rust).toBeLessThanOrEqual(0.05);
  expect(await moving(page, 'burning')).toBe(halo);
  await quiet(page);
  await pointer(page, 'pointerleave');
  await expect(logo).toHaveAttribute('data-rust', 'rusted');
  await quiet(page);
});

for (const [pause, title] of [
  ['hidden', 'one visible transition resumes without a jump'],
  ['outside', 'the sticky header pauses mid-rust outside the viewport'],
]) {
  test(title, async ({ page }) => {
    const logo = await watchLogo(page, { pause });
    await page.waitForFunction(() => window.__logo.before);
    await expect(logo).toHaveAttribute('data-rust', 'rusting');
    if (pause === 'outside') {
      expect(await logo.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(0);
      await expect(logo).not.toBeInViewport();
    }
    const before = await page.evaluate(() => window.__logo.counts());
    expect(before.ticks).toBeGreaterThan(1);
    expect(before.peak).toBe(1);
    let paused = await quiet(page);

    if (pause === 'outside') {
      // Showing the tab cannot restart a header that is still outside.
      await page.evaluate(() => {
        window.__logo.hide(true);
        window.__logo.hide(false);
      });
      paused += await quiet(page);
    }
    await logo.evaluate((el, pause) => {
      const watch = window.__logo;
      watch.resuming = true;
      if (pause === 'outside') el.style.transform = '';
      else {
        watch.hide(false);
        watch.hide(false);
      }
    }, pause);
    await expect(logo).toBeInViewport();
    await page.waitForFunction(() => window.__logo.after);
    const resumed = await page.evaluate(() => {
      const { before, after } = window.__logo;
      return {
        sameCell: after.cell === before.cell, samePixels: after.pixels === before.pixels,
        deltas: after.times.map((t, i) => t - before.times[i]), elapsed: after.at - before.at,
      };
    });
    expect(resumed.sameCell, 'zero delta on the first resumed tick').toBe(true);
    expect(resumed.samePixels).toBe(true);
    for (const delta of resumed.deltas) {
      expect(Math.round(delta), 'the sheen did not start over').toBeGreaterThanOrEqual(0);
      expect(Math.round(delta), 'the sheen advanced only while visible').toBeLessThanOrEqual(Math.ceil(resumed.elapsed - paused));
    }
    await expect(logo).toHaveAttribute('data-rust', 'rusted');
    expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
    await quiet(page);
    const end = await logo.evaluate(el => {
      const { counts, states, after, sheen } = window.__logo;
      return {
        ...counts(), completions: states.filter(s => s === 'rusted').length,
        turned: el.querySelector('.rl-cell').innerHTML !== after.cell,
        painted: el.querySelector('.rl-canvas').toDataURL() !== after.pixels,
        advanced: sheen().every((s, i) => s.time > after.times[i]),
      };
    });
    expect(end.ticks).toBeGreaterThan(before.ticks + 1);
    expect(end.ticks).toBe(end.frames);
    expect(end.peak).toBe(1);
    expect(end.completions).toBe(1);
    expect(end.turned).toBe(true);
    expect(end.painted).toBe(true);
    expect(end.advanced).toBe(true);
  });
}

test('the header waits for intersection and stays at rest when shown again', async ({ page }) => {
  const logo = await watchLogo(page, { hold: true });
  const first = await mounted(page);
  expect(first.rust).toBeLessThan(0.3);
  await quiet(page);
  expect((await page.evaluate(() => window.__logo.counts())).frames).toBe(0);
  await page.waitForFunction(() => window.__logo.release);
  await page.evaluate(() => window.__logo.release());
  await expect(logo).toHaveAttribute('data-rust', 'rusted');
  const before = await page.evaluate(() => window.__logo.counts());
  expect(before.peak).toBe(1);
  expect(before.requests).toBe(before.ticks);
  await page.evaluate(() => {
    window.__logo.hide(true);
    window.__logo.hide(false);
  });
  await quiet(page);
  expect(await page.evaluate(() => window.__logo.counts())).toEqual(before);
  await page.evaluate(() => window.__logo.hide(true));
  await pointer(page, 'pointerenter');
  await quiet(page);
  expect(await page.evaluate(() => window.__logo.counts())).toEqual(before);
  await page.evaluate(() => window.__logo.hide(false));
  await expect(logo).toHaveAttribute('data-rust', 'bare');
});

test('reversing the header mid-burn and mid-rust keeps one turn and finishes bare', async ({ page }) => {
  const logo = await watchLogo(page);
  await expect(logo).toHaveAttribute('data-rust', 'rusted');
  const states = await logo.evaluate(async host => {
    const link = host.closest('a');
    const frame = () => new Promise(requestAnimationFrame);
    const change = type => {
      const cell = host.querySelector('.rl-cell').innerHTML;
      const times = window.__logo.sheen().map(s => s.time);
      link.dispatchEvent(new PointerEvent(type));
      link.dispatchEvent(new PointerEvent(type));
      if (host.querySelector('.rl-cell').innerHTML !== cell) throw new Error('the turn jumped on reversal');
      if (window.__logo.sheen().some((s, i) => s.time < times[i])) throw new Error('the sheen restarted on reversal');
    };
    // Back at the clamp before the first step, there is nothing to burn.
    change('pointerenter');
    change('pointerleave');
    await frame();
    const result = [host.dataset.rust];
    change('pointerenter');
    const start = await frame();
    let now;
    do { now = await frame(); } while (now - start < 300);
    result.push(host.dataset.rust);
    change('pointerleave');
    await frame();
    result.push(host.dataset.rust);
    change('pointerenter');
    await frame();
    result.push(host.dataset.rust);
    return result;
  });
  expect(states).toEqual(['rusted', 'burning', 'rusting', 'burning']);
  await expect(logo).toHaveAttribute('data-rust', 'bare');
  expect((await afs(page)).rust).toBeLessThanOrEqual(0.05);
  expect((await page.evaluate(() => window.__logo.counts())).peak).toBe(1);
  await quiet(page);
});

test('reduced motion clears a held hover while hidden and ends without a replay', async ({ page }) => {
  const logo = await watchLogo(page);
  await expect(logo).toHaveAttribute('data-rust', 'rusted');
  await pointer(page, 'pointerenter');
  await page.waitForFunction(() => window.__logo.samples.some(s => s.state === 'burning'));
  await page.evaluate(() => window.__logo.hide(true));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(logo).toHaveAttribute('data-rust', 'still');
  expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
  await pointer(page, 'pointerenter');
  const before = await page.evaluate(() => window.__logo.counts());
  await page.evaluate(() => window.__logo.hide(false));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(logo).toHaveAttribute('data-rust', 'rusted');
  await quiet(page);
  expect(await page.evaluate(() => window.__logo.counts())).toEqual(before);
  await pointer(page, 'pointerenter');
  await expect(logo).toHaveAttribute('data-rust', 'bare');
});

test('without intersection support the header stays still across motion changes', async ({ page }) => {
  await page.addInitScript(() => { delete window.IntersectionObserver; });
  const logo = await watchLogo(page);
  await expect(logo).toHaveAttribute('data-rust', 'still');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await quiet(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await pointer(page, 'pointerenter');
  await quiet(page);
  await expect(logo).toHaveAttribute('data-rust', 'still');
  expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
  expect((await page.evaluate(() => window.__logo.counts())).frames).toBe(0);
});

test('an auto-themed header repaints at rest without restarting', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const logo = await watchLogo(page, { theme: 'auto' });
  const edges = () => logo.locator('.rl-cell line[stroke-width="4"]').evaluateAll(lines => lines.map(l => l.getAttribute('stroke')));
  await expect(logo).toHaveAttribute('data-rust', 'rusted');
  expect(await edges()).toEqual(Array(12).fill('#9097a0'));
  const before = await page.evaluate(() => window.__logo.counts());
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(logo).toHaveClass(/\brl-light\b/);
  await expect.poll(edges).toEqual(Array(12).fill('#4a5058'));
  await expect(logo.locator('.rl-canvas')).toHaveCount(1);
  await expect(logo.locator('.rl-cell > defs')).toHaveCount(1);
  await expect.poll(async () => (await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
  await quiet(page);
  expect(await page.evaluate(() => window.__logo.counts())).toEqual(before);
  await pointer(page, 'pointerenter');
  await expect(logo).toHaveAttribute('data-rust', 'bare');
  expect((await afs(page)).light).toBeLessThan(110);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(async () => (await afs(page)).light).toBeGreaterThan(140);
  expect(await edges()).toEqual(Array(12).fill('#9097a0'));
  await quiet(page);
});

test('404: the header rests while the separate bare mark keeps turning', async ({ page }) => {
  const header = await watchLogo(page, { path: '/no-such-page?test' });
  const mark = page.locator('.not-found [data-rust-logo]');
  await expect(header).toHaveAttribute('data-rust', 'rusted');
  await expect(mark).toHaveAttribute('data-rust', 'rusted');
  await mark.dispatchEvent('pointerenter');
  await expect.poll(async () => (await afsIn(page, '.not-found')).rust).toBeLessThanOrEqual(0.05);
  await quiet(page);
  const motion = () => mark.evaluate(el => ({
    yaw: el.querySelector('line').getAttribute('x2'), radius: el.querySelector('.rl-core').getAttribute('r'),
    times: [...el.querySelectorAll('.rl-steel')].map(span => span.getAnimations().find(a => a.animationName === 'rl-sheen')?.currentTime),
  }));
  const before = await motion();
  await expect.poll(async () => {
    const after = await motion();
    return after.yaw !== before.yaw && after.radius !== before.radius && [0, 1].every(i => after.times[i] > before.times[i]);
  }).toBe(true);
  expect((await afsIn(page, '.not-found')).rust).toBeLessThanOrEqual(0.05);
});

// The canvas follows the type: resizing across the header's breakpoint after the logo has mounted rebuilds AFS at
// the new size, so it stays in proportion with "Ir", the cell and "n".
test('after mounting, a resize across the header breakpoint resizes AFS with the rest of the wordmark', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a desktop window resized');
  await page.addInitScript(() => {
    window.__resizeErrors = [];
    window.addEventListener('error', event => {
      if (/ResizeObserver loop/i.test(event.message)) window.__resizeErrors.push(event.message);
    }, true);
  });
  const logo = await watchLogo(page);
  await expect(logo).toHaveAttribute('data-rust', /rusting|rusted/);
  const measure = () => page.evaluate(() => {
    const host = document.querySelector('#site-header [data-rust-logo]');
    const fs = parseFloat(getComputedStyle(host).fontSize);
    return { fs, height: host.querySelector('.rl-canvas').getBoundingClientRect().height };
  });
  const wide = await measure();
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 600, height: 900 });
  await expect.poll(async () => { const m = await measure(); return m.fs !== wide.fs; }).toBe(true);
  // AFS's box is the type's ascent and descent (0.95 + 0.22 em), at the size the type has now
  await expect.poll(async () => { const m = await measure(); return Math.abs(m.height - Math.ceil(m.fs * 1.17)); }).toBeLessThanOrEqual(1);
  await expect(logo).toHaveAttribute('data-rust', 'rusted');
  const narrow = await afs(page);
  const before = await page.evaluate(() => window.__logo.counts());
  await page.setViewportSize(viewport);
  await expect.poll(measure).toEqual(wide);
  await expect.poll(async () => (await afs(page)).n).toBeGreaterThan(narrow.n);
  expect((await afs(page)).rust).toBeGreaterThanOrEqual(0.95);
  await quiet(page);
  expect(await page.evaluate(() => window.__resizeErrors)).toEqual([]);
  expect(await page.evaluate(() => window.__logo.counts())).toEqual(before);
});

test('a font that fails to load leaves the server-rendered wordmark, with no page error', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(() => {
    const load = document.fonts.load.bind(document.fonts);
    window.__fontRejections = 0;
    document.fonts.load = (font, text) => {
      if (!/^700 [\d.]+px "Space Grotesk"$/.test(font)) return load(font, text);
      window.__fontRejections++;
      return Promise.reject(new Error('font blocked'));
    };
  });
  await withoutScene(page);
  await ready(page, { path: '/?test' });
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => window.__fontRejections)).toBe(1);
  await expect(page.locator('#site-header [data-rust-logo] .rl-afs')).toHaveCount(1);
  await expect(page.locator('#site-header [data-rust-logo] .rl-canvas')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a null 2D context leaves the server-rendered wordmark, with no page error', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(() => {
    window.__nullContexts = 0;
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      if (type === '2d' && this.classList.contains('rl-canvas')) {
        window.__nullContexts++;
        return null;
      }
      return getContext.call(this, type, ...rest);
    };
  });
  await withoutScene(page);
  await ready(page, { path: '/?test' });
  await page.waitForFunction(() => window.__nullContexts > 0);
  const logo = page.locator('#site-header [data-rust-logo]');
  await expect(logo.locator('.rl-afs')).toHaveCount(1);
  await expect(logo.locator('.rl-cell .rl-core')).toHaveCount(1);
  await expect(logo.locator('.rl-canvas')).toHaveCount(0);
  await expect(logo).not.toHaveAttribute('data-frames', /./);
  expect(errors).toEqual([]);
});
