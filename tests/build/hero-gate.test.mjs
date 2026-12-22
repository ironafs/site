// SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com>
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { phoneGraphics } from '../../src/scripts/phone-graphics.ts';
import { probePhoneGraphics } from '../../src/scripts/hero/webgl.ts';
import { phoneAllowsScene } from '../../src/scripts/hero/tier.ts';

const throws = Symbol('throw');

// A decision reads each available hint once, even when another hint already rules out the scene.
function check(input, expected, label) {
  const reads = [];
  const nav = {};
  const connection = {};
  function hint(target, key, value) {
    Object.defineProperty(target, key, {
      get() {
        reads.push(key);
        if (value === throws) throw new Error(key);
        return value;
      },
    });
  }
  const missing = Object.hasOwn(input, 'connection');
  hint(nav, 'connection', missing ? input.connection : connection);
  hint(connection, 'saveData', input.saveData);
  hint(connection, 'effectiveType', input.effectiveType);
  hint(nav, 'deviceMemory', input.deviceMemory);
  hint(nav, 'hardwareConcurrency', input.hardwareConcurrency);
  assert.equal(phoneAllowsScene(nav), expected, label);
  const network = missing ? [] : ['saveData', 'effectiveType'];
  assert.deepEqual(reads, ['connection', ...network, 'deviceMemory', 'hardwareConcurrency'], label);
}

// P selects the poster. G still needs a working graphics context. Cross every cell of both tables.
test('phone admission crosses every compute and network cell', () => {
  const cores = [2, 4, 8, undefined, 1.5, throws];
  const compute = [
    [2,         'PPPPPP'],
    [4,         'PPGGGG'],
    [8,         'PGGGGG'],
    [undefined, 'PGGGGG'],
    ['2',       'PGGGGG'],
    [throws,    'PGGGGG'],
  ];
  const types = ['slow-2g', '2g', '3g', '4g', undefined, '2G', throws];
  const network = [
    [true,      'PPPPPPP'],
    [false,     'PPGGGGG'],
    [undefined, 'PPGGGGG'],
    ['true',    'PPGGGGG'],
    [throws,    'PPGGGGG'],
  ];
  let cases = 0;
  for (const [deviceMemory, byCores] of compute) {
    for (const [i, hardwareConcurrency] of cores.entries()) {
      for (const [saveData, byType] of network) {
        for (const [j, effectiveType] of types.entries()) {
          const label = [deviceMemory, hardwareConcurrency, saveData, effectiveType].map(String).join(', ');
          check({ deviceMemory, hardwareConcurrency, saveData, effectiveType }, byCores[i] === 'G' && byType[j] === 'G', label);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 1260);
});

test('fractional memory and integer core boundaries are exact', () => {
  for (const [deviceMemory, hardwareConcurrency, expected] of [
    [0.25, 8, false], [2, 8, false], [2.01, 8, true], [2.5, 3, false], [4, 4, false],
    [4, 5, true], [4.01, 4, true], [8, 1, false], [8, 2, false], [8, 3, true],
  ]) {
    check({ deviceMemory, hardwareConcurrency }, expected, deviceMemory + ' GiB, ' + hardwareConcurrency + ' cores');
  }
});

test('invalid hints are ignored individually without coercion', () => {
  const invalid = [null, '2', 0, -1, NaN, Infinity, -Infinity, true, false, [2], 2n];
  for (const value of invalid) {
    check({ deviceMemory: value, hardwareConcurrency: 4 }, true, 'memory ' + String(value));
    check({ deviceMemory: value, hardwareConcurrency: 2 }, false, 'two cores');
  }
  for (const value of [...invalid, 0.5, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
    check({ deviceMemory: 4, hardwareConcurrency: value }, true, 'cores ' + String(value));
    check({ deviceMemory: 2, hardwareConcurrency: value }, false, 'two GiB');
  }
  for (const saveData of [null, 1, 'true', {}, [true]]) {
    check({ saveData, effectiveType: '4g' }, true, 'invalid saveData');
    check({ saveData, effectiveType: '2g' }, false, 'slow network');
  }
  for (const effectiveType of [null, 2, '2G', 'slow-2G', '2g ', ' 2g', ['2g']]) {
    check({ effectiveType, saveData: false }, true, 'invalid effectiveType');
    check({ effectiveType, saveData: true }, false, 'data saving');
  }
});

test('an absent, malformed or throwing connection leaves the compute checks intact', () => {
  for (const connection of [undefined, null, false, '4g', 2, throws]) {
    check({ connection, deviceMemory: 8, hardwareConcurrency: 8 }, true, 'capable phone');
    check({ connection, deviceMemory: 2 }, false, 'two GiB');
    check({ connection, hardwareConcurrency: 2 }, false, 'two cores');
    check({ connection, deviceMemory: 4, hardwareConcurrency: 4 }, false, 'both borderline');
  }
  assert.equal(phoneAllowsScene({}), true);
});

// Scope browser globals to one test, including on assertion failure.
function replaceGlobals(values) {
  const saved = new Map();
  for (const [name, value] of Object.entries(values)) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    if (value === undefined) delete globalThis[name];
    else Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

function graphicsClock(t) {
  let now = 0, id = 0;
  const timers = new Map(), workers = [];
  class Worker extends EventTarget {
    constructor(url, options) {
      super();
      assert.match(url.pathname, /\/hero\/probe-worker\.ts$/);
      assert.equal(options.type, 'module');
      this.terminations = 0;
      workers.push(this);
    }
    terminate() { this.terminations++; }
    save() {
      const handlers = [this.onmessage, ...getEventListeners(this, 'message')].filter(Boolean);
      assert.equal(handlers.length, 1);
      return data => handlers[0].call(this, new MessageEvent('message', { data }));
    }
  }
  const restore = replaceGlobals({
    window: globalThis, WebGL2RenderingContext: class {}, Worker,
    performance: { now: () => now },
    setTimeout(callback, ms) {
      timers.set(++id, { callback, at: now + ms });
      return id;
    },
    clearTimeout(key) { timers.delete(key); },
  });
  t.after(restore);
  return {
    workers, timers,
    advance(ms) { now += ms; },
    fire() {
      for (const [key, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(key);
          timer.callback();
        }
      }
    },
    checkFinished() {
      assert.equal(timers.size, 0);
      for (const worker of workers) {
        assert.equal(worker.terminations, 1);
        for (const event of ['message', 'messageerror', 'error']) {
          assert.ok(!worker['on' + event]);
          assert.equal(getEventListeners(worker, event).length, 0);
        }
      }
    },
  };
}

const listeners = controller => getEventListeners(controller.signal, 'abort').length;

test('a pre-aborted caller neither starts nor joins a graphics check', async t => {
  const clock = graphicsClock(t);
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(await phoneGraphics(cancelled.signal), 'unknown');
  assert.equal(clock.workers.length, 0);
  const pending = phoneGraphics();
  assert.equal(await phoneGraphics(cancelled.signal), 'unknown');
  assert.equal(listeners(cancelled), 0);
  assert.equal(clock.workers.length, 1);
  assert.equal(clock.workers[0].terminations, 0);
  clock.workers[0].save()('accelerated');
  assert.equal(await pending, 'accelerated');
  clock.checkFinished();
});

for (const first of ['logo', 'hero']) {
  test(first + ' starts a shared check and only the departing caller settles', async t => {
    const clock = graphicsClock(t);
    const hero = new AbortController();
    let logo, start;
    if (first === 'hero') start = phoneGraphics(hero.signal);
    logo = phoneGraphics();
    if (first === 'logo') start = phoneGraphics(hero.signal);
    assert.notEqual(start, logo);
    assert.equal(clock.workers.length, 1);
    assert.equal(listeners(hero), 1);
    let waiting = true;
    logo.then(() => { waiting = false; });
    hero.abort();
    assert.equal(await start, 'unknown');
    assert.equal(listeners(hero), 0);
    assert.equal(waiting, true);
    assert.equal(clock.workers[0].terminations, 0);
    const replay = new AbortController();
    const joined = phoneGraphics(replay.signal);
    assert.equal(clock.workers.length, 1);
    clock.workers[0].save()('software-or-none');
    clock.checkFinished();
    assert.equal(listeners(replay), 0);
    assert.deepEqual(await Promise.all([logo, joined]), ['software-or-none', 'software-or-none']);
    const fresh = phoneGraphics();
    assert.equal(clock.workers.length, 2);
    clock.workers[1].save()('accelerated');
    assert.equal(await fresh, 'accelerated');
    clock.checkFinished();
  });
}

test('the last departure terminates once and a late reply cannot settle a fresh check', async t => {
  const clock = graphicsClock(t);
  const one = new AbortController(), two = new AbortController();
  const a = phoneGraphics(one.signal), b = phoneGraphics(two.signal);
  const late = clock.workers[0].save();
  one.abort();
  assert.equal(await a, 'unknown');
  assert.equal(clock.workers[0].terminations, 0);
  two.abort();
  assert.equal(await b, 'unknown');
  assert.equal(listeners(one) + listeners(two), 0);
  clock.checkFinished();
  const fresh = phoneGraphics();
  late('accelerated');
  assert.equal(clock.workers[1].terminations, 0);
  clock.workers[1].save()('software-or-none');
  assert.equal(await fresh, 'software-or-none');
  clock.checkFinished();
});

for (const winner of ['reply', 'timer', 'overdue join']) {
  test('graphics expiry when the ' + winner + ' runs first', async t => {
    const clock = graphicsClock(t);
    const first = phoneGraphics();
    clock.advance(5999);
    const second = phoneGraphics();
    const late = clock.workers[0].save();
    assert.equal(clock.workers.length, 1);
    assert.deepEqual([...clock.timers.values()].map(timer => timer.at), [6000]);
    clock.advance(2);
    if (winner === 'reply') {
      late('software-or-none');
      clock.fire();
      assert.deepEqual(await Promise.all([first, second]), ['software-or-none', 'software-or-none']);
    } else {
      let fresh;
      if (winner === 'timer') clock.fire();
      else fresh = phoneGraphics();
      assert.equal(clock.workers.length, fresh ? 2 : 1);
      assert.equal(clock.workers[0].terminations, 1);
      late('software-or-none');
      assert.deepEqual(await Promise.all([first, second]), ['unknown', 'unknown']);
      if (fresh) {
        assert.deepEqual([...clock.timers.values()].map(timer => timer.at), [12001]);
        clock.workers[1].save()('accelerated');
        assert.equal(await fresh, 'accelerated');
      }
    }
    clock.checkFinished();
  });
}

test('worker classifies and releases before returning', () => {
  for (const [variant, expected] of [
    ['accelerated', 'accelerated'], ['masked', 'accelerated'], ['mixed software', 'software-or-none'],
    ['lost', 'software-or-none'], ['debug throws', 'accelerated'], ['parameter throws', 'accelerated'],
    ['no canvas', 'unknown'], ['no method', 'unknown'], ['no webgl2', 'unknown'],
    ['null', 'unknown'], ['allocation throws', 'unknown'], ['context throws', 'unknown'],
    ['no loss extension', 'accelerated'], ['loss throws', 'unknown'],
  ]) {
    const calls = [];
    const gl = {
      isContextLost() { calls.push('lost?'); return variant === 'lost'; },
      getExtension(name) {
        if (name === 'WEBGL_debug_renderer_info') {
          calls.push('debug');
          if (variant === 'debug throws') throw new Error('debug');
          return variant === 'masked' ? null : { UNMASKED_RENDERER_WEBGL: 42 };
        }
        calls.push(name);
        if (variant === 'no loss extension') return null;
        return { loseContext() {
          calls.push('loss');
          if (variant === 'loss throws') throw new Error('loss');
        } };
      },
      getParameter(key) {
        calls.push(key);
        if (variant === 'parameter throws') throw new Error('parameter');
        return variant === 'mixed software' ? 'Adreno with SwiftShader' : 'Adreno';
      },
    };
    class Surface {
      constructor(width, height) {
        calls.push([width, height]);
        if (variant === 'allocation throws') throw new Error('allocation');
      }
      getContext(type) {
        calls.push(type);
        if (variant === 'context throws') throw new Error('context');
        return variant === 'null' ? null : gl;
      }
    }
    if (variant === 'no method') delete Surface.prototype.getContext;
    const restore = replaceGlobals({
      self: globalThis, OffscreenCanvas: variant === 'no canvas' ? undefined : Surface,
      WebGL2RenderingContext: variant === 'no webgl2' ? undefined : class {},
    });
    try {
      assert.equal(probePhoneGraphics(), expected, variant);
      if (['no canvas', 'no method', 'no webgl2'].includes(variant)) {
        assert.ok(!calls.includes('webgl2'), variant);
        continue;
      }
      const trace = [[1, 1]];
      if (variant !== 'allocation throws') trace.push('webgl2');
      if (!['null', 'allocation throws', 'context throws'].includes(variant)) {
        trace.push('lost?');
        if (variant !== 'lost') trace.push('debug');
        if (!['lost', 'masked', 'debug throws'].includes(variant)) trace.push(42);
        trace.push('WEBGL_lose_context');
        if (variant !== 'no loss extension') trace.push('loss');
      }
      assert.deepEqual(calls, trace, variant);
    } finally { restore(); }
  }
});
