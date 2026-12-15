import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { evidence, operation, profileGet, withInputs } from './private.mjs';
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

function complete({ success, result, result_info: info, errors, next }) {
  check(success === true && !errors?.length && !next);
  if (info !== undefined) {
    const list = Array.isArray(result) ? result : result.deployments;
    check(Array.isArray(list) && info.total_count === list.length && (info.page ?? 1) === 1 &&
      (info.total_pages ?? 1) <= 1 && !info.cursor && !info.cursors?.after);
  }
  return result;
}

async function active(get) {
  const { deployment, version } = await get('/deployments', reply => {
    const { deployments } = complete(reply);
    check(Array.isArray(deployments) && deployments.length);
    // Wrangler selects the first deployment. Require an unambiguous
    // newest-first order when the endpoint includes older deployments.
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

async function readWorker(verb, account, { profile, dry = dryBundle }) {
  const prefix = '/client/v4/accounts/' + account + '/workers/scripts/' + script;
  const get = (path, parse) => profileGet(profile, prefix + path, parse);
  const expected = verb === 'bundle' ? await dry() : undefined;
  const before = await active(get);
  const { version, sha } = before;
  if (verb === 'active') return { version, sha, percentage: 100 };
  check(sha === expected.sha && same(before.settings, expected.settings));
  const modules = await get('/content', ({ content }) => {
    // Require independent version evidence on the content response itself.
    check(content.version === version && content.entry === expected.entry && Array.isArray(content.modules));
    try {
      const result = content.modules.map(({ name, type, bytes }) => {
        check(Buffer.isBuffer(bytes));
        return { name, type, digest: createHash('sha256').update(bytes).digest('base64') };
      }).sort((a, b) => a.name.localeCompare(b.name));
      check(result.length && same(result, expected.modules));
      return result;
    } finally {
      for (const item of content.modules) if (Buffer.isBuffer(item?.bytes)) item.bytes.fill(0);
    }
  });
  check(same(before, await active(get)));
  return { version, sha, modules, percentage: 100 };
}

export function readCommand(args, options = {}) {
  return operation(async signal => {
    const [verb] = args;
    check(args.length === 1);
    if (verb === 'session') return hold(readSession, { ...options, signal });
    // Wrangler 4.173.1 does not export the authenticated route and
    // version-bound content transport. There is no CLI profile override.
    check(options.profile?.signedIn === true);
    if (verb === 'routes') {
      return withInputs(['zone', 'routes'], ({ zone, routes: mode }) =>
        profileGet(options.profile, '/client/v4/zones/' + zone + '/workers/routes', reply =>
          submitRoutes({ mode, routes: complete(reply) }, { ...options, secrets: [zone], signal })), { ...options, signal });
    }
    check(verb === 'active' || verb === 'bundle');
    return withInputs(['account'], ({ account }) => readWorker(verb, account, options), { ...options, signal });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await readCommand(process.argv.slice(2)))); }
  catch {
    console.error('Read unavailable. Wrangler 4.173.1 lacks authenticated route and version-bound content reads.');
    process.exitCode = 1;
  }
}
