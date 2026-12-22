import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { HERO_CHUNK_PREFIXES, requireHeroFiles } from '../../tools/bundle-size.mjs';
import { consoleLines } from '../content/expected.mjs';

export const widths = [360, 390, 430, 768, 1024, 1280, 1440, 1920];

/** The most a frame may take before a sweep counts the page as stuck: far slower than any page that still draws. */
const FRAME_MS = 2000;

/**
 * Gives the running test time for `frames` more frames (requestAnimationFrame callbacks) on top of its budget: a
 * sweep that waits for frames at every position takes as long as its frames do, a few milliseconds each on a GPU and
 * up to a second each under software rendering on a 2-core runner. Call it before the sweep, with the frames it waits
 * for; the test still fails if the page stops drawing.
 */
export function allowFrames(frames) {
  test.setTimeout(test.info().timeout + frames * FRAME_MS);
}

/** Abort and record every request that leaves `baseURL`'s origin. Returns the list (empty when clean). */
export async function blockExternal(page, baseURL) {
  const origin = new URL(baseURL).origin;
  const external = [];
  await page.route(/^[a-z][a-z0-9+.-]*:/i, route => {
    const url = route.request().url();
    if (url.startsWith('data:') || url.startsWith('blob:') || new URL(url).origin === origin) return route.fallback();
    external.push(url);
    return route.abort('blockedbyclient');
  });
  return external;
}

/**
 * Scrolls `root` (a selector) through the viewport, from its top entering to its bottom leaving, `step` of the
 * viewport's height at a time, and returns the text lines never seen whole: every line box of every text node under
 * it that is rendered (not display: none, not in a closed <details>), except those under `skip`. A line counts as
 * seen when, at some scroll position, its box lies inside the viewport, its effective opacity (the product over its
 * ancestors) is at least 0.95, and the topmost element at its centre that is not fully transparent is the text's own
 * element or inside it (on top: not under the header, a later card or a clipping parent). Lines are keyed by text node and line index, so a line
 * shown at one scroll position and another line of the same paragraph at another both count.
 */
export async function unseenLines(page, root, { step = 0.04, skip = '.sr-only' } = {}) {
  // its positions, a frame each
  allowFrames(2 * await page.evaluate(({ root, step }) => Math.ceil((document.querySelector(root).offsetHeight + innerHeight) / (innerHeight * step)) + 2, { root, step }));
  return page.evaluate(async ({ root, step, skip }) => {
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const el = document.querySelector(root);
    const nodes = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!node.textContent.trim() || (skip && parent.closest(skip))) continue;
      if (!parent.checkVisibility()) continue;
      // screen-reader-only text (a 1 px clipped box, as #why's percentage in the enhancement)
      const box = parent.getBoundingClientRect();
      if (box.width <= 1 && box.height <= 1) continue;
      nodes.push(node);
    }
    const seen = new Map(nodes.map(node => [node, new Set()]));
    const lineCount = new Map(nodes.map(node => [node, 0]));
    const start = el.getBoundingClientRect().top + scrollY - innerHeight;
    const end = start + el.offsetHeight + innerHeight;
    const range = document.createRange();
    for (let s = start; s <= end + 1; s += innerHeight * step) {
      scrollTo({ top: s, behavior: 'instant' });
      await frame();
      for (const node of nodes) {
        range.selectNodeContents(node);
        // one box per line: the fragments on one line (a pre-wrap line's hanging space is its own fragment) united
        const rects = [];
        for (const r of range.getClientRects()) {
          if (r.width <= 0 || r.height <= 0) continue;
          const line = rects.find(l => Math.abs(l.top - r.top) < 2);
          if (!line) { rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }); continue; }
          line.left = Math.min(line.left, r.left); line.right = Math.max(line.right, r.right); line.bottom = Math.max(line.bottom, r.bottom);
        }
        lineCount.set(node, Math.max(lineCount.get(node), rects.length));
        if (seen.get(node).size >= rects.length && rects.length) continue;
        let opacity = 1;
        for (let a = node.parentElement; a && a !== document.documentElement; a = a.parentElement) opacity *= Number(getComputedStyle(a).opacity);
        if (opacity < 0.95) continue;
        rects.forEach((r, i) => {
          if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) return;
          // the topmost element there that can be seen: a fully transparent one (a readout value not shown yet) covers nothing
          const hit = document.elementsFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2).find(e => {
            for (let a = e; a && a !== document.documentElement; a = a.parentElement) if (Number(getComputedStyle(a).opacity) < 0.02) return false;
            return true;
          });
          if (hit && node.parentElement.contains(hit)) seen.get(node).add(i);
        });
      }
    }
    return nodes.filter(node => seen.get(node).size < Math.max(1, lineCount.get(node)))
      .map(node => `${node.parentElement.className || node.parentElement.tagName}: ${node.textContent.trim().slice(0, 50)} (${seen.get(node).size}/${lineCount.get(node)} lines)`);
  }, { root, step, skip });
}

/** axe's serious and critical findings on the page as it is now (WCAG 2.2 AA tags), as strings. */
export async function axeSerious(page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  return violations.filter(v => v.impact === 'serious' || v.impact === 'critical')
    .map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(' | ')}`);
}

// The story's sections and their content (story-base.spec.mjs; layout-v2.spec.mjs).
// The hero is #hero (`#top` is the document's top, which the HTML spec resolves).
export const order = ['hero', 'why', 'numbers', 'cost', 'platforms', 'what', 'design', 'rust', 'rust-cards', 'speed', 'status', 'built', 'follow'];
/** The scroll story's sections, #why to #status. */
export const storySections = order.slice(1, order.indexOf('status') + 1);
// Content includes text and blocks that carry no p or heading of their own (the Android panels, file-client
// rules, #cost cards including their padding, #status's forge picture below the text, and the examples'
// one panel, whose padding is part of the panel).
export const content = 'h2, h3, h4, p, li, dt, dd, .val, .big, figcaption, pre, #rust .android-card, #rust-cards .rust-context, #cost .scard, #status .forge';

/** Every problem with every content element under `root` (scrolled into view one by one), as strings.
 *  `frames: false` reads each element straight after its scroll, without waiting for frames: with JavaScript
 *  disabled Chromium runs no page callbacks (rAF, timers) for an evaluate, and nothing scroll-driven is on then. */
export async function hiddenContent(page, selector, { frames = true } = {}) {
  return page.evaluate(async ({ selector, content, frames }) => {
    const frame = () => frames ? new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))) : Promise.resolve();
    const name = el => `${el.closest('section[id]')?.id ?? '?'} ${el.tagName.toLowerCase()} "${el.textContent.trim().slice(0, 40)}"`;
    const problems = [];
    // #design's step counter belongs to the pinned tabs alone and is hidden without them (story-how.spec.mjs checks it)
    const els = [...document.querySelectorAll(selector)].flatMap(root => [...root.querySelectorAll(content)])
      .filter(el => !el.closest('details:not([open])') || el.closest('summary'))
      .filter(el => !el.matches('#design .step-progress'));
    for (const el of els) {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      await frame();
      let opacity = 1;
      for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
        const cs = getComputedStyle(a);
        opacity *= Number(cs.opacity);
        if (cs.display === 'none') problems.push(`${name(el)}: display none on ${a.tagName.toLowerCase()}.${a.className}`);
        if (cs.visibility === 'hidden') problems.push(`${name(el)}: visibility hidden on ${a.tagName.toLowerCase()}.${a.className}`);
      }
      if (opacity < 0.95) problems.push(`${name(el)}: opacity ${opacity.toFixed(2)}`);
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) { problems.push(`${name(el)}: empty box`); continue; }
      for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
        const b = a.getBoundingClientRect();
        if (r.left < b.left - 1 || r.right > b.right + 1 || r.top < b.top - 1 || r.bottom > b.bottom + 1) {
          problems.push(`${name(el)}: clipped by ${a.tagName.toLowerCase()}.${a.className}`);
        }
      }
      const x = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
      const y = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
      // An inline or inline-block link's padding (a 44 px phone tap target) can reach over an adjacent line.
      // Where it paints nothing, it is looked through: a foreign link with no background, border,
      // box or text shadow, outline, filter or backdrop filter (each can paint outside the text), and only at a point
      // in its padding, outside its text (with 3 px for the underline). Its text, or anything it paints, still covers.
      const unpainted = h => {
        const cs = getComputedStyle(h);
        return (cs.display === 'inline' || cs.display === 'inline-block')
          && cs.backgroundColor === 'rgba(0, 0, 0, 0)' && cs.backgroundImage === 'none'
          && cs.boxShadow === 'none' && cs.outlineStyle === 'none' && cs.textShadow === 'none'
          && cs.filter === 'none' && (cs.backdropFilter ?? 'none') === 'none' && (cs.webkitBackdropFilter ?? 'none') === 'none'
          && ['Top', 'Right', 'Bottom', 'Left'].every(side => cs[`border${side}Style`] === 'none' || parseFloat(cs[`border${side}Width`]) === 0);
      };
      const inText = h => {
        const range = document.createRange();
        range.selectNodeContents(h);
        return [...range.getClientRects()].some(t => x >= t.left - 3 && x <= t.right + 3 && y >= t.top - 3 && y <= t.bottom + 3);
      };
      const see = h => !(h.tagName === 'A' && !h.contains(el) && unpainted(h) && !inText(h));
      const hit = document.elementsFromPoint(x, y).find(see);
      if (!hit || !(hit === el || el.contains(hit))) problems.push(`${name(el)}: covered by ${hit ? `${hit.tagName.toLowerCase()}.${hit.className}` : 'nothing'}`);
    }
    return { count: els.length, problems };
  }, { selector, content, frames });
}

/** Keeps the CSS and console fallbacks active without starting either WebGL2 scene. */
export const withoutScene = page => page.addInitScript(() => {
  delete window.WebGL2RenderingContext;
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    return type === 'webgl2' ? null : getContext.call(this, type, ...rest);
  };
});

// #design's connectors (story-how.spec.mjs; layout-v2.spec.mjs).
/** Whether the story's enhancement is on in this page (mode.ts's storyEnhanced()). */
export const enhanced = page => page.evaluate(() => CSS.supports('animation-timeline: view()')
  && matchMedia('(scripting: enabled) and (prefers-reduced-motion: no-preference) and (min-width: 761px) and (min-height: 620px)').matches
  && !document.documentElement.classList.contains('static'));

/** Scrolls to `f` (0..1) of #design's pinned scroll: its top at the viewport's top to its bottom at the bottom. */
export async function pinnedAt(page, f) {
  // A fit check above #design can switch to flow after a viewport resize and move the target.
  await expect.poll(() => page.evaluate(async f => {
    const section = document.getElementById('design');
    const target = () => section.getBoundingClientRect().top + scrollY + f * (section.offsetHeight - innerHeight);
    scrollTo({ top: target(), behavior: 'instant' });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return Math.abs(scrollY - target());
  }, f), { message: `scroll to ${f * 100}% of #design`, timeout: 20_000 }).toBeLessThanOrEqual(1);
}

export const settle = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));

export const probePath = /^\/_astro\/probe-worker-[\w-]+\.js$/;

/** Only the emitted module worker is under test. Native jobs still run the actual script. */
export async function graphicsWorker(page, mode = 'accelerated') {
  if (process.env.BUDGET_HW) return;
  const requests = [], responses = [];
  page.context().on('request', r => {
    if (probePath.test(new URL(r.url()).pathname)) requests.push(r.url());
  });
  page.context().on('response', r => {
    if (probePath.test(new URL(r.url()).pathname)) responses.push({ url: r.url(), status: r.status(), type: r.headers()['content-type'] });
  });
  await page.addInitScript(({ mode, pattern }) => {
    const path = new RegExp(pattern);
    const jobs = [], send = [];
    const Native = window.Worker;
    const violations = [];
    document.addEventListener('securitypolicyviolation', e => violations.push(e.violatedDirective));
    const Worker = new Proxy(Native, {
      construct(target, args, receiver) {
        const url = new URL(args[0], document.baseURI);
        if (args[1]?.type !== 'module' || url.origin !== location.origin || !path.test(url.pathname) || url.search || url.hash) {
          return Reflect.construct(target, args, receiver);
        }
        const job = { at: document.readyState, built: false, answers: [], prevented: 0, terminated: 0, late: 0 };
        const index = jobs.push(job) - 1;
        const action = mode;
        if (action === 'throw') throw new Error('worker unavailable');
        if (action === 'native') {
          const worker = Reflect.construct(target, args, receiver);
          job.built = true;
          worker.addEventListener('message', event => job.answers.push(event.data));
          const terminate = worker.terminate;
          worker.terminate = function () { job.terminated++; return terminate.call(this); };
          return worker;
        }

        const worker = new EventTarget();
        let saved;
        const add = worker.addEventListener;
        worker.addEventListener = function (name, listener, ...rest) {
          if (name === 'message') saved = listener;
          return add.call(this, name, listener, ...rest);
        };
        for (const name of ['message', 'error', 'messageerror']) {
          let current;
          Object.defineProperty(worker, 'on' + name, {
            get: () => current,
            set(listener) {
              if (current) worker.removeEventListener(name, current);
              if (listener) worker.addEventListener(name, listener);
              current = listener;
            },
          });
        }
        job.built = true;
        worker.terminate = () => { job.terminated++; };
        send[index] = answer => {
          const event = answer === 'error' ? new ErrorEvent('error', { cancelable: true, message: 'private test detail' })
            : new MessageEvent(answer === 'messageerror' ? 'messageerror' : 'message', { data: answer });
          if (job.terminated) {
            // Exercise the callback even after the listener has been removed.
            saved.call(worker, event);
            job.late++;
          } else {
            job.answers.push(answer);
            worker.dispatchEvent(event);
            if (event.defaultPrevented) job.prevented++;
          }
        };
        if (action !== 'hold') setTimeout(() => send[index](action), 0);
        return worker;
      },
    });
    window.Worker = Worker;
    window.__graphics = {
      jobs, violations,
      next(value) {
        mode = value;
        if (value === 'missing') delete window.Worker;
        else window.Worker = Worker;
      },
      reply(answer, index = send.length - 1) { send[index](answer); },
    };
  }, { mode, pattern: probePath.source });
  const read = () => page.evaluate(() => window.__graphics.jobs);
  return {
    requests, responses, read,
    next: value => page.evaluate(value => window.__graphics.next(value), value),
    reply: (answer, index) => page.evaluate(([answer, index]) => window.__graphics.reply(answer, index), [answer, index]),
    async done(count) {
      await expect.poll(async () => (await read()).map(job => job.terminated)).toEqual(Array(count).fill(1));
      return read();
    },
  };
}

export const pauseHero = page => page.addInitScript(() => sessionStorage.setItem('ironafs-hero-paused', '1'));
export const returnVisit = page => page.addInitScript(() => localStorage.setItem('ironafs-intro-seen', '1'));
export const phoneChecks = state => state.phone.reads.filter(key => key === 'deviceMemory').length;

export function mockVisibility(page, initialHidden = false) {
  return page.addInitScript(hidden => {
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
    window.__hide = value => {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  }, initialHidden);
}

export async function expectTierQueries(page, width, touch) {
  expect(await page.evaluate(() => [
    matchMedia('(max-width: 899px)').matches, matchMedia('(pointer: coarse)').matches,
  ])).toEqual([width <= 899, touch]);
}

/**
 * Give a scene test a capable phone only at its target width or on touch. An explicit case can also supply
 * weak inputs on a desktop to prove the loader ignores them. Keep the renderer and the scene's own GL untouched.
 */
export async function phoneInputs(page, options, mode = 'accelerated') {
  if (process.env.BUDGET_HW || (!options && page.viewportSize().width > 899 && !test.info().project.use.hasTouch)) return;
  const worker = await graphicsWorker(page, mode);
  await page.addInitScript(overrides => {
    const inputs = {
      connection: 'present', saveData: false, effectiveType: '4g', deviceMemory: 8, hardwareConcurrency: 8,
      renderer: 'Adreno 740', ...overrides,
    };
    window.__changePhone = changes => Object.assign(inputs, changes);
    const counts = window.__phone = {
      reads: [], faults: [], probes: 0, acquired: 0, releases: 0, unavailable: 0, losses: 0, lost: 0,
      debug: 0, parameters: 0, generic: 0,
    };
    function fail(key) {
      counts.faults.push(key);
      throw new Error('unavailable ' + key);
    }
    // An own getter returning undefined shadows even a hint the browser supplies on the prototype.
    const connection = {};
    for (const key of ['connection', 'saveData', 'effectiveType', 'deviceMemory', 'hardwareConcurrency']) {
      const target = key === 'saveData' || key === 'effectiveType' ? connection : navigator;
      Object.defineProperty(target, key, {
        configurable: true,
        get() {
          counts.reads.push(key);
          const value = inputs[key];
          if (value === 'throw') fail(key);
          if (value === 'absent') return undefined;
          return key === 'connection' && value === 'present' ? connection : value;
        },
      });
    }

    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (type !== 'webgl2' || this.isConnected || this.classList.contains('hero-canvas')) {
        return getContext.call(this, type, ...args);
      }
      counts.probes++;
      if (inputs.context === 'throw') fail('context');
      if (inputs.context === 'null') {
        counts.returnedNull = true;
        return null;
      }
      const gl = getContext.call(this, type, ...args);
      if (!gl) return gl;
      counts.acquired++;
      const extension = gl.getExtension;
      const parameter = gl.getParameter;
      const debug = 'WEBGL_debug_renderer_info';
      const token = 0x9246; // UNMASKED_RENDERER_WEBGL
      if (inputs.context === 'lost') {
        gl.getExtension('WEBGL_lose_context').loseContext();
        counts.alreadyLost = gl.isContextLost();
      }
      if (inputs.renderer === 'native') {
        const info = gl.getExtension(debug);
        counts.swiftShader = !!info && /swiftshader/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
      }
      gl.getParameter = function (name, ...rest) {
        counts.parameters++;
        if (name === this.RENDERER) counts.generic++;
        if (name === token) {
          if (inputs.renderer === 'throw') fail('renderer');
          if (inputs.renderer === 'absent') return undefined;
          if (inputs.renderer !== 'native') return inputs.renderer;
        }
        return parameter.call(this, name, ...rest);
      };
      let wrapped = false;
      gl.getExtension = function (name, ...rest) {
        if (name === debug) {
          counts.debug++;
          if (inputs.debug === 'absent') return null;
          if (inputs.debug === 'throw') fail('debug');
          if (inputs.debug === 'invalid') return { UNMASKED_RENDERER_WEBGL: String(token) };
          if (inputs.renderer !== 'native') return { UNMASKED_RENDERER_WEBGL: token };
        }
        const ext = extension.call(this, name, ...rest);
        if (name === 'WEBGL_lose_context') {
          counts.releases++;
          if (!ext) counts.unavailable++;
        }
        if (name === 'WEBGL_lose_context' && ext && !wrapped) {
          const lose = ext.loseContext;
          wrapped = true;
          ext.loseContext = function (...args) {
            counts.losses++;
            lose.apply(this, args);
            if (gl.isContextLost()) counts.lost++;
            if (inputs.loss === 'throw') fail('loss');
          };
        }
        return ext;
      };
      return gl;
    };
  }, options);
  const change = inputs => page.evaluate(inputs => { window.__changePhone(inputs); }, inputs);
  return { ...worker, change };
}

/** Watch the built hero from before navigation. A failed request and even a preload never used both count. */
export async function watchHero(page) {
  const paths = new Set([...requireHeroFiles()].map(file => '/_astro/' + file));
  const requests = [];
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => {
    const path = decodeURIComponent(new URL(request.url()).pathname);
    if (paths.has(path)) requests.push(path);
  });
  await page.addInitScript(({ files, full }) => {
    const h = {
      resources: [], events: [], canvases: 0, live: 0, waits: 0, probes: 0, writes: 0, seenWrites: 0,
      rows: 0, firstRows: 0, prefixes: [], early: false, hidden: false, earlySeen: false, nested: 0,
    };
    const record = (url, into = h.resources) => {
      if (!url) return;
      const path = decodeURIComponent(new URL(url, document.baseURI).pathname);
      if (files.includes(path)) into.push(path);
    };
    const selector = 'script[src], link[rel~="modulepreload"], link[rel~="preload"]';
    const inspect = el => {
      if (el.matches(selector)) record(el.src || el.href);
    };
    new PerformanceObserver(list => list.getEntries().forEach(entry => record(entry.name))).observe({ entryTypes: ['resource'] });
    new MutationObserver(records => {
      for (const r of records) {
        if (r.type === 'attributes') {
          inspect(r.target);
          if (r.target.id === 'hero' && r.oldValue === null) {
            if (r.attributeName === 'data-scene') {
              h.live++;
              h.phaseAtFrame = r.target.dataset.phase;
            }
            if (r.attributeName === 'data-await-melt') {
              h.waits++;
              h.waitStarted = performance.now();
            }
          }
        }
        for (const node of r.addedNodes) {
          if (node.nodeType !== 1) continue;
          inspect(node);
          node.querySelectorAll(selector).forEach(inspect);
          if (r.target.closest?.('#hero')) h.canvases += Number(node.matches('canvas')) + node.querySelectorAll('canvas').length;
        }
      }
    }).observe(document, {
      subtree: true, childList: true, attributeOldValue: true,
      attributeFilter: ['href', 'src', 'rel', 'data-scene', 'data-await-melt'],
    });
    // These events do not bubble. Check the wait synchronously, before the console's listener can run.
    let replay;
    for (const name of ['replay', 'pause', 'no-scene', 'melt', 'scene-end']) {
      document.addEventListener('hero:' + name, event => {
        if (event.target.id !== 'hero') return;
        if (name === 'replay') replay = event;
        if (name === 'pause' && !event.detail.paused && replay?.eventPhase === Event.AT_TARGET) h.nested++;
        const detail = event.detail?.seen ?? event.detail?.paused;
        h.events.push(detail === undefined ? name : name + ':' + detail);
        if (name === 'no-scene') h.waitAtRefusal = event.target.hasAttribute('data-await-melt');
      }, true);
    }
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (type === 'webgl2' && !this.isConnected && !this.classList.contains('hero-canvas')) h.probes++;
      return getContext.call(this, type, ...args);
    };

    // Parsing is complete at interactive, before the deferred scripts can clear or rewrite the transcript.
    document.addEventListener('readystatechange', () => {
      if (document.readyState !== 'interactive') return;
      const hero = document.getElementById('hero');
      const typed = document.getElementById('console-typed');
      const poster = hero.querySelector('.hero-poster');
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, ...args) {
        if (this === localStorage && key === 'ironafs-intro-seen') {
          h.seenWrites++;
          if (hero.dataset.phase !== 'cooled' || typed.textContent !== full) h.earlySeen = true;
        }
        return setItem.call(this, key, ...args);
      };
      new MutationObserver(records => {
        h.writes += records.length;
        for (const r of records) {
          if (r.target !== typed) continue;
          for (const row of r.addedNodes) {
            if (!row.querySelector?.('.msg')) continue; // the waiting caret has no message
            h.rows++;
            if (!r.previousSibling) h.firstRows++;
          }
        }
        const text = typed.textContent;
        if (text && h.prefixes.at(-1) !== text.length) {
          h.prefixes.push(full.startsWith(text) ? text.length : -1);
          if (text.length < full.length && (hero.dataset.phase !== 'chip' || document.documentElement.dataset.intro !== 'typing')) h.early = true;
        }
      }).observe(typed, { childList: true, characterData: true, subtree: true });
      // On Replay the return poster may still be fading out. It must not begin to reappear during typing.
      let opacity = document.documentElement.dataset.intro === 'play' ? 0 : 1;
      function frame() {
        const next = Number(getComputedStyle(poster).opacity);
        if (hero.dataset.phase === 'chip' || document.documentElement.dataset.intro === 'play') {
          if (next > opacity) h.early = true;
          if (next === 0 && typed.textContent.length) h.hidden = true;
        }
        opacity = next;
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    window.__readHero = () => {
      const resources = h.resources.slice();
      document.querySelectorAll(selector).forEach(el => record(el.src || el.href, resources));
      performance.getEntriesByType('resource').forEach(entry => record(entry.name, resources));
      return { ...h, resources, phone: window.__phone, jobs: window.__graphics?.jobs ?? [], seen: localStorage.getItem('ironafs-intro-seen') };
    };
  }, { files: [...paths], full: consoleLines.join('') });

  let prior = 0;
  async function read() {
    const state = await page.evaluate(() => window.__readHero());
    state.workers = state.jobs.length - prior;
    if (state.phone) {
      const { acquired, releases, unavailable, losses, lost, generic } = state.phone;
      expect(releases, 'one release attempt for each acquired probe').toBe(acquired);
      expect(losses, 'each available loss extension was used').toBe(acquired - unavailable);
      expect(lost, 'the probe contexts were lost').toBe(losses);
      expect(generic, 'never fall back to the generic renderer').toBe(0);
    }
    // The synthetic null and throw can stop getContext before the passive observer sees it.
    return { ...state, probes: state.phone?.probes ?? state.probes, attempts: [...requests, ...state.resources] };
  }

  // An automatic start can join the logo's job. For isolated counts let that job finish first.
  async function settled() {
    await expect.poll(async () => (await read()).jobs.every(job => !job.built || job.terminated === 1)).toBe(true);
    await settle(page);
  }
  async function isolate() {
    await settled();
    prior = (await read()).jobs.length;
  }

  /** Hold only the loader's callback, after the browser has really delivered it. */
  async function releaseIdle(url, before = async () => {}, join = false) {
    await page.addInitScript(() => {
      const idle = window.requestIdleCallback;
      window.requestIdleCallback = function (callback, options) {
        if (options?.timeout !== 1500) return idle.apply(this, arguments);
        window.__idleAt = document.readyState;
        return idle.call(this, deadline => {
          window.__releaseIdle = () => {
            delete window.__releaseIdle;
            callback(deadline);
            window.__idleDone = true;
          };
        }, options);
      };
    });
    try {
      await page.goto(url);
      await page.waitForFunction(() => !!window.__releaseIdle);
      expect(await page.evaluate(() => window.__idleAt)).toBe('complete');
      const start = await read();
      expect(start.attempts).toEqual([]);
      expect(start.probes).toBe(0);
      expect(start.phone?.reads ?? []).toEqual([]);
      expect(start.canvases).toBe(0);
      if (!join) await isolate();
      await before();
    } finally {
      await page.evaluate(() => window.__releaseIdle?.());
    }
    expect(await page.evaluate(() => window.__idleDone)).toBe(true);
  }

  async function idle(url, before) {
    await releaseIdle(url, before);
    await settled();
  }

  async function live(phase, count = 1) {
    const hero = page.locator('#hero');
    await expect(hero).toHaveAttribute('data-scene', 'live', { timeout: 30_000 });
    if (phase === 'cooled') await expect(hero).toHaveAttribute('data-phase', phase);
    await expect(hero.locator('canvas')).toHaveCount(1);
    await expect(hero.locator('canvas.hero-canvas')).toBeVisible();
    for (const prefix of HERO_CHUNK_PREFIXES) {
      expect(requests.some(path => path.startsWith('/_astro/' + prefix)), prefix + ' requested').toBe(true);
    }
    const state = await read();
    expect(state.canvases).toBe(count);
    expect(state.live).toBe(count);
    expect(state.phaseAtFrame).toBe(phase);
    expect(errors).toEqual([]);
    return state;
  }

  async function poster({ events = [], seen = null, typed = false, instant = false, expired = false, waits = 0, before } = {}) {
    const hero = page.locator('#hero');
    await expect(hero).toHaveAttribute('data-phase', 'cooled', { timeout: 20_000 });
    const image = hero.locator('img.hero-poster, .hero-poster img').first();
    await image.evaluate(img => img.decode());
    await expect(image).toBeVisible();
    await expect(image).toHaveCSS('opacity', '1');
    await settle(page);
    await expect(hero.locator('canvas')).toHaveCount(0);
    await expect(hero).not.toHaveAttribute('data-scene', /.*/);
    await expect(hero).not.toHaveAttribute('data-await-melt', /.*/);
    expect(await page.locator('#console-typed .line').evaluateAll(lines => lines.map(line => line.textContent))).toEqual(consoleLines);
    const state = await read();
    expect(state.attempts).toEqual(before?.attempts ?? []);
    expect(state.canvases).toBe(before?.canvases ?? 0);
    expect(state.live).toBe(before?.live ?? 0);
    expect(state.waits).toBe(waits);
    expect(state.events).toEqual(events);
    expect(state.nested).toBe(events.includes('replay') && events.includes('pause:false') ? 1 : 0);
    if (events.includes('no-scene')) expect(state.waitAtRefusal).toBe(false);
    expect(state.seen).toBe(typed || instant ? '1' : seen);
    expect(state.earlySeen).toBe(false);
    expect(state.seenWrites).toBe(typed || instant ? 1 : 0);
    if (typed) {
      expect(state.firstRows).toBe(1);
      expect(state.rows).toBe(consoleLines.length);
      expect(state.prefixes).toEqual(Array.from({ length: consoleLines.join('').length }, (_, i) => i + 1));
      expect(state.hidden).toBe(true);
      expect(state.early).toBe(false);
    } else if (instant || expired) {
      expect(state.prefixes).toEqual([consoleLines.join('').length]);
    } else {
      expect(state.writes).toBe(0);
      await expect(page.locator('html')).not.toHaveAttribute('data-intro', /.*/);
    }
    expect(errors).toEqual([]);
    return state;
  }
  return { read, idle, releaseIdle, isolate, settled, live, poster };
}

/** Every connector endpoint that is off its box's named edge by more than 2 px, for every scene, as strings. */
export const endpointProblems = page => page.evaluate(() => {
  const out = [];
  for (const scene of document.querySelectorAll('#design .scene')) {
    const wires = JSON.parse(scene.dataset.wires);
    const paths = [...scene.querySelectorAll('svg.wires path.connector')];
    if (paths.length !== wires.length) { out.push(`${scene.dataset.os}: ${paths.length} paths for ${wires.length} wires`); continue; }
    // The path's user units to viewport pixels, as the boxes are measured: the SVG as drawn (its client rect) over
    // its own size in user units. Under CSS zoom the two differ by the zoom factor. Not getScreenCTM(): WebKit's
    // leaves CSS zoom out (2026-11-22: a = 1 at zoom 1.25, while the drawn lines were 1.25x), Chromium's has it.
    const svgEl = scene.querySelector('svg.wires');
    const drawn = svgEl.getBoundingClientRect();
    const sx = drawn.width / svgEl.width.baseVal.value, sy = drawn.height / svgEl.height.baseVal.value;
    paths.forEach((path, j) => {
      const nums = path.getAttribute('d').match(/-?\d+(\.\d+)?/g).map(Number);
      const pts = [];
      for (let k = 0; k < nums.length; k += 2) pts.push([drawn.left + nums[k] * sx, drawn.top + nums[k + 1] * sy]);
      const [from, fromSide, to, toSide] = wires[j];
      for (const [[x, y], id, side] of [[pts[0], from, fromSide], [pts[pts.length - 1], to, toSide]]) {
        const r = document.getElementById(id).getBoundingClientRect();
        const edge = { t: [y, r.top], b: [y, r.bottom], l: [x, r.left], r: [x, r.right] }[side];
        const along = side === 't' || side === 'b' ? [x, r.left, r.right] : [y, r.top, r.bottom];
        const ok = Math.abs(edge[0] - edge[1]) <= 2 && along[0] >= along[1] - 2 && along[0] <= along[2] + 2;
        if (!ok) out.push(`${scene.dataset.os} wire ${j} ${id}.${side}: (${x.toFixed(1)}, ${y.toFixed(1)}) vs box ${[r.left, r.top, r.right, r.bottom].map(v => v.toFixed(1))}`);
      }
    });
  }
  return out;
});

// The generic warm-up page: text in several sizes and weights, gradients, rounded corners, shadows,
// a blur, a mask, a backdrop filter and a picture, so the rasterizer's common shaders are compiled; with `webgl`, a
// WebGL2 context that clears once, so the GPU process and the GL backend are up. No three.js and none of the hero's
// shaders: their compilation is part of a first visit, and the timed visit pays it.
const WARM_PAGE = `<!doctype html><meta charset="utf-8"><title>warm-up</title>
<style>
  body { margin: 0; padding: 24px; font: 16px/1.5 system-ui, sans-serif; color: #ddd; background: linear-gradient(160deg, #222, #111); }
  h1 { font: 700 56px/1.1 Georgia, serif; } p { max-width: 60ch; } code { font: 14px ui-monospace, monospace; }
  .card { margin: 16px 0; padding: 16px; border: 1px solid #444; border-radius: 16px; box-shadow: 0 18px 50px #000a;
          background: radial-gradient(90% 100% at 0 0, #3a1a0c, #1a1a1a); }
  .blur { filter: blur(3px); opacity: 0.5; } .mask { mask-image: linear-gradient(#000, transparent); }
  .glass { backdrop-filter: blur(12px); background: #ffffff10; }
</style>
<h1>Warm-up page</h1><p>Generic text, <b>bold</b>, <i>italic</i> and <code>monospace</code>, so the first paint of the
timed visit is not the browser's first paint.</p>
<div class="card glass"><p class="blur">A blurred line.</p><p class="mask">A masked line.</p>
<img alt="" width="64" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='40'%3E%3Crect width='64' height='40' fill='%23d8662a'/%3E%3C/svg%3E"></div>
<canvas width="64" height="64"></canvas>`;

/**
 * Warm the rasterizer on the 404 page and generic content so cold shader compilation does not dominate LCP.
 * Phone logos can check WebGL on the 404 page. No hero scene loads there. A separate context keeps the
 * measured visit free of storage and cached requests.
 */
export async function warmUp(browser, use, { webgl = false } = {}) {
  const context = await browser.newContext({ baseURL: use.baseURL, viewport: use.viewport, isMobile: use.isMobile, hasTouch: use.hasTouch });
  const page = await context.newPage();
  const scene = [];
  page.on('request', r => { if (/\/_astro\/(scene|stage|letters|ShaderPass)\./.test(r.url())) scene.push(r.url()); });
  await page.goto('/404');
  await page.waitForFunction(() => performance.getEntriesByType('paint').length > 0);
  await page.setContent(WARM_PAGE);
  const cleared = await page.evaluate(webgl => new Promise(resolve => {
    let ok = !webgl;
    if (webgl) {
      const gl = document.querySelector('canvas').getContext('webgl2');
      if (gl) {
        gl.clearColor(0.85, 0.4, 0.16, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const px = new Uint8Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        ok = px[0] > 200;
      }
    }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(ok)));
  }), webgl);
  if (!cleared) throw new Error('warmUp: the WebGL2 clear did not run');
  if (scene.length) throw new Error(`warmUp loaded the hero's scene code: ${scene.join(', ')}`);
  await context.close();
}
