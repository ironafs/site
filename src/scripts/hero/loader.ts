// Automatic starts wait for load and idle. Check each new start before downloading the scene so a phone
// that needs the poster can keep it without paying for three.js.
import type { HeroScene, Phase, StartAt, Tier } from './scene';
import { phoneGraphics } from '../phone-graphics';
import { heroPaused, setHeroPaused } from './pause';
import { MIN_FPS, phoneAllowsScene, tierFor } from './tier';
import { hasPhoneWebGL2, hasWebGL2 } from './webgl';

export { MIN_FPS, tierFor };

type Live = { scene: HeroScene | null; canvas: HTMLCanvasElement; released: boolean };
type Kind = 'first' | 'return' | 'replay' | 'resume';

const IDLE_TIMEOUT_MS = 1500;
/**
 * The console waits at most this long for the page load (an image that never answers), and then this long again
 * for the intro scene's first frame (a chunk request that never answers, a compile that hangs); past either, the
 * intro is given up: the poster returns, the console completes, and the late scene never starts. Only time with
 * the page shown and the hero on screen counts: no frame can be drawn otherwise. The intro needs 6.8 s before the
 * melt; this covers loading and compiling on a slow phone.
 */
export const WATCHDOG_MS = 12_000;

/**
 * A one-shot timer of `ms` that counts only while the tab is shown and its target is on screen, so a background tab
 * or a page scrolled past the hero never runs it out. arm() starts it over; disarm() stops it; watch() moves it to
 * another target (the scene's canvas, once there is one: the render loop runs only while the canvas is on screen).
 */
function visibleTimer(target: Element, ms: number, onFire: () => void): { arm(): void; disarm(): void; watch(el: Element): void } {
  let armed = false;
  let onScreen = true; // until the observer's first report
  let left = ms;
  let since = 0;
  let timer = 0;
  function pause() {
    if (!timer) return;
    window.clearTimeout(timer);
    timer = 0;
    left -= performance.now() - since;
  }
  function sync() {
    pause();
    if (!armed || !onScreen || document.hidden) return;
    since = performance.now();
    timer = window.setTimeout(() => {
      timer = 0;
      armed = false;
      onFire();
    }, Math.max(0, left));
  }
  const observer = new IntersectionObserver(entries => {
    const last = entries[entries.length - 1];
    if (last.target !== target) return; // a queued report for a canvas we have stopped watching
    onScreen = last.isIntersecting;
    sync();
  });
  observer.observe(target);
  document.addEventListener('visibilitychange', sync);
  return {
    arm() { pause(); armed = true; left = ms; sync(); },
    disarm() { armed = false; sync(); },
    watch(el) {
      if (el === target) return;
      observer.unobserve(target);
      target = el;
      observer.observe(el); // its first report comes at once and sets onScreen
    },
  };
}

/** Gives the main thread back (to paint, to type the console, to take a touch) before the next heavy step. */
function yieldToMain(): Promise<void> {
  const scheduler = (window as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  return scheduler?.yield ? scheduler.yield() : new Promise(resolve => window.setTimeout(resolve));
}

function onLoad(callback: () => void): void {
  if (document.readyState === 'complete') callback();
  else window.addEventListener('load', callback, { once: true });
}

function whenIdle(callback: () => void): void {
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(callback, { timeout: IDLE_TIMEOUT_MS });
  else window.setTimeout(callback, 200);
}

/**
 * While a scene is live it owns #hero[data-phase] and, from its first drawn frame, sets #hero[data-scene="live"]
 * (the poster gives way to the canvas). When an intro scene is on its way, #hero[data-await-melt] tells the
 * console to wait for hero:melt. Refusing an intro the console is waiting for fires hero:no-scene so it can type
 * on its own. A failed intro build fires hero:scene-end so the console completes at once.
 *
 * Every start takes a token before it can wait. A later start or a fallback invalidates the token so a stale
 * callback cannot start or take over a newer scene.
 */
export function startHeroWhenIdle(hero: HTMLElement): void {
  const art = hero.querySelector<HTMLElement>('.hero-art') ?? hero;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const testHook = new URLSearchParams(window.location.search).has('test'); // the spec hook, never otherwise
  let current: Live | null = null;
  let pending: Live | null = null;
  let checking: AbortController | null = null;
  let token = 0;
  let replaying = false;
  // the intro gave no frame in time: nothing still loading may start, and the visitor has not seen the intro
  const watchdog = visibleTimer(hero, WATCHDOG_MS, () => {
    if (current) release(current, false);
    fallBack(false);
  });

  /** A build can be waiting for a frame or between parts. Detach its canvas now, even if the tab is hidden. */
  function nextToken(): number {
    const mine = ++token;
    const previous = checking;
    checking = null;
    previous?.abort();
    if (pending) release(pending, false);
    return mine;
  }

  function clearScene(): void {
    watchdog.disarm();
    watchdog.watch(hero);
    delete hero.dataset.scene;
    delete hero.dataset.awaitMelt;
  }

  /** Complete the console at once. A timeout must not mark the intro seen. */
  function fallBack(seen = true): void {
    nextToken();
    clearScene();
    hero.dataset.phase = 'cooled';
    hero.dispatchEvent(new CustomEvent('hero:scene-end', { detail: { seen } }));
  }

  /** An installed scene disposes now. An unfinished build frees its renderer at its next token check. */
  function release(live: Live, notify = true): void {
    if (live.released) return;
    live.released = true;
    live.canvas.remove();
    const wasCurrent = current === live;
    if (wasCurrent || pending === live) watchdog.watch(hero);
    if (pending === live) pending = null;
    if (wasCurrent) {
      current = null;
      delete hero.dataset.scene; // no drawn scene is on the stage any more (a replay's comes with its first frame)
    }
    live.scene?.dispose(); // idempotent; its onEnd comes back here and returns at once
    if (wasCurrent && notify) fallBack();
  }

  /** An intro scene is on its way: the console waits for its melt, and the watchdog counts from now. */
  function awaitIntro(): void {
    hero.dataset.awaitMelt = '';
    watchdog.arm();
  }

  async function run(startAt: StartAt, mine: number, tier: Tier): Promise<void> {
    const awaited = startAt === 'intro'; // the console is waiting for this scene's melt
    // The page load had its own WATCHDOG_MS; the scene's chunks, build and first frame get theirs from here.
    if (awaited) watchdog.arm();
    const started = performance.now();
    // ?test: when the chunks and fonts were in, the scene built, the first frame drawn (ms from the run's start)
    const stamps: Record<string, number> = {};
    const stamp = (name: string) => { if (testHook) { stamps[name] = Math.round(performance.now() - started); hero.dataset.timings = JSON.stringify(stamps); } };
    let mod: typeof import('./scene');
    let recessed: typeof import('./recessed');
    try {
      [mod, recessed] = await Promise.all([import('./scene'), import('./recessed')]);
      if (mine !== token) return;
      await recessed.preloadLabelFonts();
      if (mine !== token) return;
      stamp('loaded');
    } catch {
      if (mine === token && awaited) fallBack(); // the chunk failed to load: the poster and a complete console
      return;
    }
    // The chunk's evaluation and the scene's build are each long on a phone: never one task
    await yieldToMain();
    if (mine !== token) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'hero-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const live: Live = { scene: null, canvas, released: false };
    pending = live;
    art.prepend(canvas);
    // Context creation is synchronous. Give pending input a frame to run and another to present its result.
    if (!document.hidden) {
      await new Promise<void>(resolve => {
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)));
      });
    }
    if (mine !== token) return;
    watchdog.watch(canvas); // the first frame can come only while the canvas itself is on screen
    // Software GL (the specs) is far below 30 fps: under ?test the watch is off unless ?test&fps=<n> asks for it.
    const fpsParam = new URLSearchParams(window.location.search).get('fps');
    const minFps = testHook ? Number(fpsParam) || 0 : MIN_FPS[tier];
    if (testHook) hero.dataset.fpsFloor = String(MIN_FPS[tier]); // the floor a visitor gets on this tier
    let scene: HeroScene | null = null;
    try {
      scene = await mod.createScene(canvas, {
        tier,
        minFps,
        startAt,
        onPhase: (phase: Phase, t: number) => {
          if (current !== live || mine !== token) return;
          hero.dataset.phase = phase;
          if (testHook) hero.dataset[`t${phase[0].toUpperCase()}${phase.slice(1)}`] = t.toFixed(3);
          if (phase === 'melt') {
            delete hero.dataset.awaitMelt;
            hero.dispatchEvent(new CustomEvent('hero:melt')); // the console types now
          }
        },
        modules: [recessed.createRecessedStage(testHook ? hero : undefined)],
        onEnd: () => {
          const building = pending === live && mine === token;
          release(live);
          // the scene ended before it was installed (its context lost during the build): abandon the build now
          // (the run token), and an awaited intro falls back at once instead of waiting for the watchdog
          if (building) {
            if (awaited) fallBack();
            else nextToken();
          }
        },
        onFirstFrame: () => {
          if (current !== live || mine !== token) return;
          if (awaited) watchdog.disarm();
          hero.dataset.scene = 'live';
          stamp('frame');
          if (testHook) hero.dataset.firstFrameMs = String(Math.round(performance.now() - started));
        },
        // ?test: the scene clock, and data-frames, a count of drawn frames (the Rust word's spec checks it holds)
        onTick: testHook ? t => {
          if (current !== live || mine !== token) return;
          hero.dataset.t = t.toFixed(3);
          hero.dataset.frames = String(Number(hero.dataset.frames || 0) + 1);
        } : undefined,
        // The build runs a task per part; between parts a replay, reduced motion or the watchdog may
        // have moved on (the token): the build is then abandoned and frees what it made.
        pause: async () => {
          await yieldToMain();
          if (mine !== token) throw new Error('IronAFS hero: build abandoned');
        },
      });
    } catch {
      scene = null;
    }
    if (mine !== token || pending !== live) { // a newer run (or a fallback) owns the hero now
      scene?.dispose();
      return;
    }
    if (!scene) {
      release(live, false);
      if (awaited) fallBack(); // a scene that cannot start leaves the poster and a complete console
      return;
    }
    pending = null;
    live.scene = scene;
    current = live;
    stamp('built');
    try {
      scene.setPaused(heroPaused(window));
      scene.start();
    } catch (error) {
      console.warn('IronAFS hero: the 3D scene failed to start; showing the poster instead.', error);
      release(live); // a scene that throws as it starts ends like any other: the poster and a complete console
    }
  }

  // Pause keeps an installed frame unless the console is waiting for the melt. Reduced motion always ends the scene.
  function interrupt(reduced: boolean): void {
    const waiting = hero.dataset.awaitMelt !== undefined;
    if (current) {
      if (reduced || waiting) release(current);
      else current.scene?.setPaused(true);
    } else if (waiting) fallBack();
    else nextToken();
  }

  const still = () => motion.matches || heroPaused(window);
  function canStart(mine: number): boolean {
    if (mine !== token) return false;
    if (!still()) return true;
    interrupt(motion.matches);
    return false;
  }

  function decide(kind: Kind, mine: number, tier: Tier, allowed: boolean, waitedReplay: boolean): void {
    // A getter or the probe can run other code. Check again before changing the wait or starting the imports.
    if (!canStart(mine)) return;
    if (!allowed) {
      clearScene();
      // A synchronous Replay refusal lets the click itself start typing.
      if (kind === 'first' || waitedReplay) hero.dispatchEvent(new CustomEvent('hero:no-scene'));
      return;
    }
    if (kind === 'replay' && !waitedReplay) awaitIntro();
    void run(kind === 'first' || kind === 'replay' ? 'intro' : 'finished', mine, tier);
  }

  function attempt(kind: Kind, mine: number): void {
    if (!canStart(mine)) return;
    const tier = tierFor(window);
    if (tier === 'desktop') return decide(kind, mine, tier, hasWebGL2(), false);
    if (!phoneAllowsScene(navigator)) return decide(kind, mine, tier, false, false);
    if (!canStart(mine)) return;

    // Replay's click checks for the wait as soon as its event returns.
    const waitedReplay = kind === 'replay';
    if (waitedReplay) awaitIntro();
    const controller = new AbortController();
    checking = controller;
    void phoneGraphics(controller.signal).then(answer => {
      if (checking === controller) checking = null;
      if (!canStart(mine)) return;
      // Both the viewport and the cheap hints can change while the worker runs.
      const tier = tierFor(window);
      if (tier === 'desktop') return decide(kind, mine, tier, hasWebGL2(), waitedReplay);
      if (answer === 'software-or-none' || !phoneAllowsScene(navigator)) {
        return decide(kind, mine, tier, false, waitedReplay);
      }
      if (!canStart(mine)) return;
      decide(kind, mine, tier, answer === 'accelerated' || hasPhoneWebGL2(), waitedReplay);
    });
  }

  // Read the head mark before the console rewrites it. Without the constructor the first visit can type
  // immediately. Otherwise mark the wait now so the watchdog covers a page load that never completes.
  const first = document.documentElement.dataset.intro === 'play';
  if (!still() && (!first || 'WebGL2RenderingContext' in window)) {
    const mine = nextToken();
    if (first) awaitIntro();
    onLoad(() => whenIdle(() => attempt(first ? 'first' : 'return', mine)));
  }

  hero.addEventListener('hero:replay', () => {
    if (motion.matches) return;
    if (heroPaused(window)) {
      // Unpausing dispatches hero:pause synchronously. Replay owns the start, even with a frame on screen.
      replaying = true;
      try {
        setHeroPaused(document, false);
      } finally {
        replaying = false;
      }
    }
    const mine = nextToken();
    if (current) release(current, false);
    attempt('replay', mine);
  });

  hero.addEventListener('hero:pause', event => {
    const paused = (event as CustomEvent<{ paused: boolean }>).detail.paused;
    if (paused) {
      interrupt(false);
      return;
    }
    if (replaying) return;
    if (current) current.scene?.setPaused(false);
    else if (!motion.matches) attempt('resume', nextToken());
  });

  motion.addEventListener('change', () => {
    if (motion.matches) interrupt(true);
  });
}
