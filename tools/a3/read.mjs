import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { evidence, operation, readGet, withInputs } from './private.mjs';
import { exchange, hold, listen } from './session.mjs';
import { httpComparison } from './http.mjs';
import { dryBundle } from './candidate.mjs';

const script = 'ironafs-site-staging';
const pattern = 'staging.ironafs.org/*';
const check = ok => { if (!ok) throw new Error('Read incomplete'); };

function validate({ mode, routes, ...extra }) {
  check(['empty', 'present', 'same', 'add', 'gone'].includes(mode) && !Object.keys(extra).length && Array.isArray(routes));
  const ids = new Set();
  for (const route of routes) {
    const { id, script: target, pattern: match, request_limit_fail_open: open, ...unknown } = route;
    check(!Object.keys(unknown).length && typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && !ids.has(id));
    ids.add(id);
    check(typeof match === 'string' && /^[a-z0-9.-]+\.ironafs\.org\/[a-z0-9_./-]*\*?$/.test(match) &&
      typeof target === 'string' && /^[a-z0-9-]{1,63}$/.test(target) && (open === undefined || typeof open === 'boolean'));
    if (match.startsWith('staging.ironafs.org/') || target === script) check(match === pattern && target === script && open !== true);
  }
  check(routes.filter(route => route.pattern === pattern).length <= 1);
}

function comparison() {
  const compareHttp = httpComparison();
  let baseline;
  const others = routes => routes.filter(route => route.pattern !== pattern);
  return message => {
    if (Object.hasOwn(message, 'observation')) return compareHttp(message);
    validate(message);
    const { mode, routes } = message;
    const present = routes.some(route => route.pattern === pattern);
    const delta = baseline ? routes.length - baseline.length : 0;
    if (!baseline) check(mode === (present ? 'present' : 'empty'));
    else if (mode === 'same') check(same(routes, baseline));
    else if (mode === 'add') check(present && delta === 1 && same(others(routes), baseline));
    else check(mode === 'gone' && !present && delta === -1 && same(others(baseline), routes));
    baseline = routes;
    return { count: routes.length, delta, present };
  };
}

export const readSession = options => listen('read', comparison(), options);
export async function submitRoutes(message, options) {
  validate(message);
  const { count, delta, present } = await exchange('read', message, options);
  check(count === message.routes.length && [-1, 0, 1].includes(delta) && typeof present === 'boolean');
  return { count, delta, installed: present };
}

function json({ headers, body }, routes = false) {
  const reply = JSON.parse(body);
  if (routes) {
    check(!headers.link);
    check(Object.keys(reply).every(key => ['success', 'errors', 'messages', 'result', 'result_info'].includes(key)));
  }
  const { success, result, result_info: info, errors, next } = reply;
  check(success === true && (errors === undefined || (Array.isArray(errors) && !errors.length)) &&
    !next && !info?.cursor && !info?.cursors?.after);
  return { result, info };
}

async function routePages(get, zone) {
  const path = '/client/v4/zones/' + zone + '/workers/routes';
  const pages = [];
  let total, count, received = 0;
  for (let page = 1; ; page++) {
    const { result, info } = await get(page === 1 ? path : path + '?page=' + page, reply => json(reply, true));
    check(Array.isArray(result));
    if (page === 1 && info === undefined) return { paginated: false, pages: [result] };
    check(info?.page === page);
    if (page === 1) {
      total = info.total_count;
      count = info.total_pages;
      check(Number.isSafeInteger(total) && total >= 0 && Number.isSafeInteger(count) && count > 0);
    }
    check(info.total_count === total && info.total_pages === count);
    check(info.count === undefined || info.count === result.length);
    check(result.length || (total === 0 && count === 1));
    received += result.length;
    pages.push(result);
    if (page === count) break;
    check(received < total);
  }
  check(received === total);
  return { paginated: true, pages };
}

function complete(reply) {
  const { result, info } = json(reply);
  if (info !== undefined) {
    const list = result.deployments;
    check(Array.isArray(list) && info.total_count === list.length && (info.page ?? 1) === 1 &&
      (info.total_pages === undefined || (Number.isSafeInteger(info.total_pages) && info.total_pages === 1)) &&
      (info.count === undefined || info.count === list.length));
  }
  return result;
}

async function active(get) {
  const { deployment, version } = await get('/deployments', reply => {
    const { deployments } = complete(reply);
    check(Array.isArray(deployments) && deployments.length);
    // Require an unambiguous newest-first order if history is included.
    for (let i = 1; i < deployments.length; i++) {
      const times = [deployments[i - 1], deployments[i]].map(({ created_on }) => {
        check(typeof created_on === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(created_on));
        return Date.parse(created_on);
      });
      check(times[0] > times[1]);
    }
    const [{ id, versions }] = deployments;
    check(Array.isArray(versions) && versions.length === 1 && versions[0].percentage === 100);
    return { deployment: evidence({ version: id }).version, ...evidence({ version: versions[0].version_id }) };
  });
  return get('/versions/' + version, reply => {
    const { id, annotations, settings } = complete(reply);
    const sha = annotations['workers/tag'];
    check(id === version && sha === annotations['workers/message']);
    return { deployment, ...evidence({ version, sha }), settings };
  });
}

async function modulesFrom({ headers, body }, version, expected, unbound) {
  // P14 requires explicit evidence on this response, even if the two
  // deployment reads agree. Never infer a version from an ETag or digest.
  const binding = headers['cf-worker-version-id'];
  if (binding?.length !== 1 || binding[0] !== version) unbound();
  const entry = headers['cf-entrypoint'];
  const type = headers['content-type'];
  check(entry?.length === 1 && entry[0] === expected.entry && type?.length === 1 && /^multipart\/form-data;/i.test(type[0]));
  const form = await new Response(body, { headers: { 'Content-Type': type[0] } }).formData();
  const modules = [];
  for (const [name, file] of form) {
    check(file instanceof File && file.name === name);
    const bytes = Buffer.from(await file.arrayBuffer());
    try {
      modules.push({ name, type: file.type, digest: createHash('sha256').update(bytes).digest('base64') });
    } finally {
      bytes.fill(0);
    }
  }
  modules.sort((a, b) => a.name.localeCompare(b.name));
  check(modules.length && same(modules, expected.modules));
  return modules;
}

async function readWorker(verb, account, request, unbound, expected) {
  const prefix = '/client/v4/accounts/' + account + '/workers/scripts/' + script;
  const get = (path, parse) => request(prefix + path, parse);
  const before = await active(get);
  const { version, sha } = before;
  if (verb === 'active') return { version, sha, percentage: 100 };
  check(sha === expected.sha && same(before.settings, expected.settings));
  const modules = await get('/content', reply => modulesFrom(reply, version, expected, unbound));
  check(same(before, await active(get)));
  return { version, sha, modules, percentage: 100 };
}

export function readCommand(args, options = {}) {
  let refusal = 'Read unavailable.';
  return operation(async signal => {
    const [verb] = args;
    check(args.length === 1);
    if (verb === 'session') return hold(readSession, { ...options, signal });
    check(['routes', 'active', 'bundle'].includes(verb));
    const fields = verb === 'routes' ? ['zone', 'routes', 'read'] : ['account', 'read'];
    refusal = 'Read refused. Valid inputs and a read token are required.';
    return withInputs(fields, async ({ zone, routes: mode, account, read }) => {
      let expected;
      if (verb === 'bundle') {
        refusal = 'Bundle inconclusive. Check the local dry run.';
        const { dry = dryBundle } = options;
        expected = await dry();
      }
      refusal = 'Read inconclusive. Check the read token permissions and the evidence.';
      const denied = () => { refusal = 'Read token expired or rejected. Stop the read.'; };
      const get = (path, parse) => readGet(path, { read, signal, denied }, parse);
      if (verb === 'routes') {
        const first = await routePages(get, zone);
        check(same(first, await routePages(get, zone)));
        refusal = 'Route comparison failed. Check the local read session and baseline.';
        return submitRoutes({ mode, routes: first.pages.flat() }, { ...options, secrets: [zone, read], signal });
      }
      const unbound = () => {
        refusal = 'Bundle inconclusive. Content is not bound to the active version.';
        throw new Error(refusal);
      };
      return readWorker(verb, account, get, unbound, expected);
    }, { ...options, signal });
  }).catch(error => {
    (options.output ?? process.stderr).write(refusal + '\n');
    throw error;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await readCommand(process.argv.slice(2)))); }
  catch { process.exitCode = 1; }
}
