// SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com>
// SPDX-License-Identifier: GPL-3.0-or-later

import type { Graphics } from './hero/webgl';

const TIMEOUT_MS = 6000;
type Job = {
  callers: Set<(answer: Graphics) => void>;
  deadline: number;
  timer?: number;
  stop?(): void;
};

// Share only unfinished work. A later start needs a fresh answer.
let active: Job | undefined;

function finish(job: Job, answer: Graphics = 'unknown'): void {
  if (active !== job) return;
  active = undefined;
  window.clearTimeout(job.timer);
  job.stop?.();
  job.stop = undefined;
  for (const settle of job.callers) settle(answer);
  job.callers.clear();
}

function start(job: Job): void {
  try {
    job.timer = window.setTimeout(() => finish(job), TIMEOUT_MS);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const worker = new Worker(new URL('./hero/probe-worker.ts', import.meta.url), { type: 'module' });
    // Even a partial setup must release the worker and any listeners already attached.
    job.stop = () => {
      listeners.abort();
      worker.terminate();
    };
    worker.addEventListener('message', ({ data }) => {
      // A definite refusal can save a slow main-thread probe even if the timer is late.
      finish(job, data === 'accelerated' || data === 'software-or-none' ? data : 'unknown');
    }, options);
    worker.addEventListener('messageerror', () => finish(job), options);
    worker.addEventListener('error', event => {
      if (active !== job) return;
      event.preventDefault();
      console.warn('IronAFS graphics worker failed.');
      finish(job);
    }, options);
  } catch {
    finish(job);
  }
}

export function phoneGraphics(signal?: AbortSignal): Promise<Graphics> {
  if (signal?.aborted) return Promise.resolve('unknown');
  if (!('WebGL2RenderingContext' in window)) return Promise.resolve('software-or-none');
  const now = performance.now();
  if (active && now >= active.deadline) finish(active);
  const first = !active;
  const job: Job = active ??= { callers: new Set(), deadline: now + TIMEOUT_MS };
  return new Promise(resolve => {
    function settle(answer: Graphics) {
      signal?.removeEventListener('abort', abort);
      resolve(answer);
    }
    function abort() {
      job.callers.delete(settle);
      if (!job.callers.size) finish(job);
      settle('unknown');
    }
    job.callers.add(settle);
    signal?.addEventListener('abort', abort, { once: true });
    if (first) start(job);
  });
}
