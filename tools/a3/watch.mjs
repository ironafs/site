import { isDeepStrictEqual as same } from 'node:util';
import { apiGet, choice, publicResult } from './private.mjs';

const minute = 60_000;
const window = 30 * minute;
const workflows = ['ci', 'deploy-staging'];
const check = ok => { if (!ok) throw new Error('Watch incomplete'); };
const id = value => Number.isSafeInteger(value) && value > 0;
const states = ['requested', 'pending', 'queued', 'waiting', 'in_progress', 'cancelling', 'completed'];
const terminal = item => item.status === 'completed';
const identity = run => run.id + '.' + run.run_attempt;

function time(utc) {
  check(typeof utc === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(utc));
  const ms = Date.parse(utc);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === utc.replace(/(:\d\d)Z$/, '$1.000Z'));
  return ms;
}

function stateOf(row) {
  check(states.includes(row.status));
  if (terminal(row)) check(typeof row.conclusion === 'string' &&
    ['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure'].includes(row.conclusion));
  return { status: row.status, conclusion: terminal(row) ? row.conclusion : null };
}

function projectRun(run) {
  const workflow = workflows.find(name => run.path === '.github/workflows/' + name + '.yml');
  check(workflow && id(run.id) && id(run.run_attempt) && typeof run.event === 'string' && /^[a-z_]+$/.test(run.event));
  const created = time(run.created_at);
  const updated = time(run.updated_at);
  check(updated >= created);
  return { workflow, id: run.id, run_attempt: run.run_attempt, event: run.event, created, updated, ...stateOf(run) };
}

function projectJob(row) {
  check(id(row.id) && id(row.run_id) && id(row.run_attempt) && typeof row.name === 'string');
  return { id: row.id, run: row.run_id, attempt: row.run_attempt, eligible: row.name === 'eligible', ...stateOf(row) };
}

function page(body, field, project) {
  const items = body[field];
  check(Array.isArray(items) && Number.isSafeInteger(body.total_count) && body.total_count >= 0 && body.total_count < 1000);
  return { count: body.total_count, items: items.map(project) };
}

// One allowance shared by every drain in this watch. A
// conditional response never gives back a locally debited request.
export function budget() {
  return { remaining: null, reset: 0, retry: 0 };
}

function open(allowance, now) {
  if (allowance.reset && now >= allowance.reset) {
    allowance.remaining = null;
    allowance.reset = 0;
  }
  return now >= allowance.retry;
}

function limits(allowance, { status, headers }, now) {
  const remaining = headers['x-ratelimit-remaining'];
  const reset = headers['x-ratelimit-reset'];
  const retry = headers['retry-after'];
  const throttle = status === 403 || status === 429 || retry !== undefined;
  if (throttle) allowance.retry = Math.max(now + minute, /^\d{1,8}$/.test(retry) ?
    now + Number(retry) * 1000 : Date.parse(retry) || 0);
  check(/^\d{1,9}$/.test(remaining) && /^\d{1,12}$/.test(reset) && Number(reset) * 1000 > now);
  allowance.remaining = Math.min(allowance.remaining ?? Infinity, Number(remaining));
  allowance.reset = Math.max(allowance.reset, Number(reset) * 1000);
  check(!throttle);
}

export function watcher({ off, origin = 'https://api.github.com', clock = Date.now, signal, allowance = budget() }) {
  check(Number.isSafeInteger(off) && off <= clock() && off >= window);
  const since = off - window;
  const cache = new Map();
  const older = new Set();
  let previous;
  let quietSince = off;
  let lastScan = -Infinity;
  let estimate = 4;
  let reserve = 0;
  let requests = 0;
  let busy = false;

  async function get(path, project) {
    check(open(allowance, clock()) && !signal?.aborted && requests < 1000);
    if (allowance.remaining !== null) {
      check(allowance.remaining > reserve);
      allowance.remaining--;
    }
    requests++;
    const cached = cache.get(path);
    let received = false;
    try {
      const result = await apiGet(origin, '/repos/ironafs/site' + path, { etag: cached?.etag, signal }, response => {
        received = true;
        limits(allowance, response, clock());
        const etag = response.headers.etag;
        if (response.status === 304) {
          check(cached && (!etag || etag === cached.etag));
          return cached;
        }
        check(response.status === 200 && typeof etag === 'string' && /^(?:W\/)?"[!#-~]{1,200}"$/.test(etag));
        const value = project(response.json());
        if (value.items && /rel="?next\b/i.test(response.headers.link ?? '')) {
          const index = Number(new URL(path, origin).searchParams.get('page'));
          check(value.items.length === 100 && index * 100 < value.count);
        }
        return { etag, value };
      });
      cache.set(path, result);
      return result.value;
    } catch (error) {
      if (allowance.remaining === null) {
        // A missing response gives no reset time. Wait one poll interval
        // before trying again, while still refusing invalid limit headers.
        if (received) allowance.remaining = 0;
        else allowance.retry = Math.max(allowance.retry, clock() + 10 * minute);
      }
      throw error;
    }
  }

  async function pages(path, field, project) {
    const all = [];
    let total;
    do {
      const url = path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + (1 + all.length / 100);
      const { count, items } = await get(url, body => page(body, field, project));
      total ??= count;
      check(total === count && items.length === Math.min(100, total - all.length));
      all.push(...items);
    } while (all.length < total);
    check(new Set(all.map(item => item.id)).size === all.length);
    return all;
  }

  async function list() {
    const runs = new Map();
    for (const workflow of workflows) {
      const path = '/actions/workflows/' + workflow + '.yml/runs?created=' +
        encodeURIComponent('>=' + new Date(since).toISOString());
      for (const run of await pages(path, 'workflow_runs', projectRun)) {
        check(run.workflow === workflow && run.created >= since && !runs.has(run.id));
        runs.set(run.id, run);
      }
    }
    for (const number of older) {
      if (runs.has(number)) continue;
      const run = await get('/actions/runs/' + number, projectRun);
      check(run.id === number && run.created < since);
      runs.set(number, run);
    }
    return runs;
  }

  async function inspect(runs) {
    const attempts = new Map();
    const outstanding = [];
    const counts = { runs: {}, jobs: {} };
    const count = (group, state) => { group[state] = (group[state] ?? 0) + 1; };
    for (const run of runs.values()) {
      const prior = previous?.runs.get(run.id);
      check(!prior || (prior.workflow === run.workflow && prior.created === run.created && prior.run_attempt <= run.run_attempt));
      let current = run;
      for (;;) {
        const key = identity(current);
        const path = '/actions/runs/' + run.id + '/attempts/' + current.run_attempt;
        const previousAttempt = previous?.attempts.get(key);
        const unresolved = previousAttempt?.jobs.some(item => !terminal(item));
        const inWindow = !terminal(current) || current.updated >= since || unresolved;
        if (!inWindow && current !== run && !previousAttempt) break;
        let jobs = [];
        if (inWindow) {
          const verified = terminal(current) && previousAttempt && !unresolved && same(previousAttempt.run, current);
          jobs = verified ? previousAttempt.jobs : await pages(path + '/jobs', 'jobs', projectJob);
          if (!verified && jobs.length > 100) check(same(jobs, await pages(path + '/jobs', 'jobs', projectJob)));
          check(jobs.every(item => item.run === run.id && item.attempt === current.run_attempt));
          if (terminal(current)) check(jobs.length);
          for (const item of previousAttempt?.jobs ?? []) check(jobs.some(j => j.id === item.id));
        }
        count(counts.runs, current.status);
        if (!terminal(current)) outstanding.push({ run: key, status: current.status });
        for (const job of jobs) {
          count(counts.jobs, job.status);
          if (!terminal(job)) outstanding.push({ run: key, job: job.id, status: job.status, eligible: job.eligible });
        }
        attempts.set(key, { run: current, jobs });
        if (current.run_attempt === 1 || (!inWindow && !previousAttempt)) break;
        const number = current.run_attempt - 1;
        current = await get('/actions/runs/' + run.id + '/attempts/' + number, projectRun);
        check(current.id === run.id && current.run_attempt === number && current.workflow === run.workflow);
      }
    }
    for (const key of previous?.attempts.keys() ?? []) check(attempts.has(key));
    return { attempts, outstanding, counts };
  }

  function reconcile(attempts, events) {
    const upstream = new Set();
    const downstream = new Set();
    for (const [key, { run }] of attempts) {
      if (run.workflow === 'ci' && terminal(run)) upstream.add(key);
      if (run.workflow === 'deploy-staging' && run.event === 'workflow_run' && run.run_attempt === 1) downstream.add(key);
    }
    for (const pair of events) {
      const [source, target, ...extra] = pair.split('=');
      check(!extra.length && upstream.delete(source) && downstream.delete(target));
    }
    return [...upstream, ...downstream];
  }

  async function scan(phase, { older: ids = [], events = [], clear = false } = {}) {
    const now = clock();
    const report = fields => publicResult({ off, quietSince, requests, remaining: allowance.remaining,
      reset: allowance.reset, retry: allowance.retry, complete: false, ready: false, ...fields });
    check(!busy && ['start', 'poll', 'final'].includes(phase));
    busy = true;
    requests = 0;
    try {
      check((phase === 'start') === !previous && ids.every(id) && Array.isArray(events));
      if (clear !== true) quietSince = now;
      for (const number of ids) older.add(number);
      if (phase !== 'start' && now - lastScan < 10 * minute) return report({ wait: true });
      reserve = phase === 'poll' ? estimate : 0;
      const minimum = Math.max(4 + older.size * 2, reserve);
      if (!open(allowance, now) || (allowance.remaining !== null && allowance.remaining < minimum + reserve)) {
        return report({ wait: true });
      }
      lastScan = now;
      const runs = await list();
      const { attempts, outstanding, counts } = await inspect(runs);
      // Revalidate every page after the job reads. A shift between pages
      // must never make an unfinished run disappear from a scan.
      check(same(runs, await list()));
      const unmatched = reconcile(attempts, events);
      const empty = !outstanding.length && !unmatched.length && clear === true;
      const end = clock();
      check(end >= now && !signal?.aborted);
      const correlations = new Set(events);
      if (!empty || (previous && (!previous.empty || !same(attempts, previous.attempts) ||
        !same(previous.correlations, correlations)))) quietSince = end;
      if (!previous) {
        for (const { run } of attempts.values()) quietSince = Math.max(quietSince, run.updated);
      }
      previous = { runs, attempts, empty, correlations };
      estimate = requests;
      const observed = Array.from(attempts, ([key, { run }]) => ({
        run: key, workflow: run.workflow, status: run.status, conclusion: run.conclusion,
        manual: run.event === 'workflow_dispatch',
      }));
      return report({ complete: true, empty, unmatched, outstanding, counts, runs: observed, started: now, ended: end,
        ready: phase === 'final' && empty && end - quietSince >= window });
    } catch {
      quietSince = clock();
      return report({});
    } finally {
      busy = false;
    }
  }
  return { scan };
}

export async function watchCommand(options) {
  const allowance = budget();
  const ask = field => choice(field, { ...options, timeout: 24 * 3600_000 });
  const split = text => text === 'none' ? [] : text.split(',');
  let watch;
  let phase = 'start';
  while (phase !== 'finish') {
    if (phase === 'start' && !watch) watch = watcher({ ...options, off: time(await ask('off')), allowance });
    const older = split(await ask('older')).map(Number);
    const events = split(await ask('events'));
    const clear = await ask('views') === 'clear';
    const result = await watch.scan(phase, { older, events, clear });
    console.log(JSON.stringify(result));
    phase = await ask('watch');
    if (phase === 'start' && result.ready) watch = undefined;
  }
  return { finished: true };
}
