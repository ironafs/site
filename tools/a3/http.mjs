import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import contract from '../../tests/fixtures/hosting-contract.json' with { type: 'json' };
import { candidateProbes, headerValues, spoofed } from '../check-live.mjs';
import { ordinaryFile } from '../deploy/deploy.mjs';
import { checked, digest, workspace } from './candidate.mjs';
import { child, evidence, headerEvidence, operation, probeReply, publicResult, staging, withInputs } from './private.mjs';
import { exchange } from './session.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const { cache, classes, policy, security } = contract;
const check = ok => { if (!ok) throw new Error('Observation unavailable'); };
const marker = 'X-IronAFS-A3-Marker';
const rate = 'X-IronAFS-A3-Rate';
const countries = ['US', 'non-US'];
const modeFor = country => country === 'US' ? 'opt-out' : 'opt-in';
const utc = () => new Date().toISOString();
const both = ['GET', 'HEAD'];
const verbs = ['contract', 'm1', 'm2', 'm3', 'm4', 'm8', 'rate', 'country', 'z4-control',
  'marker', 'absent', 'present', 'restored', 'misses', 'ten', 'fresh-pair'];

// The controller's existing read session spans exit changes. Compare only
// fingerprints here. No raw UUID, Ray, gate or location enters the record.
export function httpComparison() {
  let control;
  let absent;
  return message => {
    const { observation, sha, values, country, ...other } = message;
    evidence({ sha });
    check(!Object.keys(other).length && Array.isArray(values) &&
      values.every(v => typeof v === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(v)));
    if (observation === 'marker') {
      check(control?.sha === sha && values.length === 3 && control.count < 12 &&
        countries[control.count / 3 % 2] === country);
      for (const value of values) control.ids.add(value);
      control.count += 3;
      const distinct = control.ids.size;
      const count = control.count;
      if (distinct !== count || count === 12) control = undefined;
      return { distinct, count };
    }
    check(country === undefined);
    if (observation === 'reset') {
      check(!values.length);
      control = undefined;
      absent = undefined;
      return true;
    }
    if (observation === 'z4-control') {
      check(!values.length);
      control = { sha, ids: new Set(), count: 0 };
      return true;
    }
    if (observation === 'absent') {
      check(values.length === 2);
      absent = { sha, values };
      return true;
    }
    // Consume the miss pair before the first GET. A lost or failed
    // observation cannot be replaced by a subsequent cache hit.
    check(observation === 'present' && !values.length && absent?.sha === sha);
    const pair = absent.values;
    absent = undefined;
    return pair;
  };
}

async function full(context, inputs) {
  const { repo, cwd, assets, keyless, country, signal, execute = child } = context;
  const args = [ordinaryFile(repo, 'tools/check-live.mjs'), staging, '--staging', '--candidate', assets];
  if (!keyless) args.push('--header-env', 'STAGING_GATE_KEY');
  if (country) args.push('--expect-country', country);
  return execute({ role: 'checker', args, cwd, inputs, keyless, signal, timeout: 300_000 }, ({ code, stdout }) => {
    const lines = stdout.toString().trimEnd().split('\n');
    const mode = lines.filter(line => line.startsWith('policy mode:')).length === 1 &&
      /^policy mode: (opt-in|opt-out)$/.exec(lines.at(-1))?.[1];
    const failed = ![0, 3].includes(code) || (mode && country && mode !== modeFor(country));
    return { checker: code, exit: failed ? 1 : code === 3 || !mode ? 3 : 0, ...(mode ? evidence({ mode }) : {}) };
  });
}

function plan({ verb, assets, files, sha }) {
  const probes = candidateProbes(assets);
  const byId = id => probes.find(p => p.id === id);
  const batch = [];
  const add = (probe, methods = both, extra = {}) => {
    check(probe);
    for (const method of methods) batch.push({ ...probe, method, ...extra });
  };
  const get = (probe, extra) => add(probe, ['GET'], extra);
  const visit = probe => {
    add(probe, probe.id === 'C12' ? ['POST', 'PUT'] : both);
    if (probe.id === 'C11') spoofed.forEach((headers, i) => get(probe, { headers, spoof: ['US', 'DE', 'forwarded'][i] }));
  };
  const options = marked => add(byId('C12'), ['OPTIONS'], { marked,
    headers: marked ? { 'X-IronAFS-A3-Probe': 'rate' } : {} });
  const missing = path => ({ ...byId(path.startsWith('/_astro/') ? 'C6' : 'C7'), path });
  const x = 'a3-' + sha + '.txt';

  switch (verb) {
    case 'contract': get(byId('C5')); break;
    case 'm1': add(byId('C7')); break;
    case 'm2': add(byId('C6')); break;
    case 'm3': add(probes.find(p => p.id === 'C2' && p.path === '/privacy')); break;
    case 'm4':
      probes.forEach(visit);
      for (const file of files) {
        if (!file.startsWith('_astro/') && file !== 'intro-gate.js' && /\.(js|css)$/.test(file)) {
          add({ ...byId('C10'), path: '/' + file });
        }
      }
      break;
    case 'm8':
      for (const path of ['/_headers', '/wrangler.jsonc']) get(missing(path));
      break;
    case 'country': visit(byId('C11')); break;
    case 'fresh-pair':
      get(byId('C11'));
      get(byId('C11'), { headers: spoofed[0], spoof: 'US' });
      break;
    case 'rate':
      for (let i = 0; i < 2; i++) {
        options(false);
        options(true);
        get(byId('C11'));
      }
      break;
    case 'z4-control':
      for (let i = 0; i < 4; i++) get(probes.find(p => p.id === 'C1' && p.path === '/privacy/'));
      break;
    case 'marker': add(byId('C11'), ['GET', 'GET', 'HEAD']); break;
    case 'restored':
    case 'absent':
    case 'present':
      if (verb === 'restored') {
        add(byId('C11'));
        options(false);
        options(true);
      }
      for (const path of ['/' + x, '/_astro/' + x]) {
        if (verb === 'present') {
          check(!files.has(path.slice(1)));
          get({ ...byId(path.startsWith('/_astro/') ? 'C5' : 'C8'), path, bytes: Buffer.from('IronAFS ' + sha + '\n') });
        } else get(missing(path));
      }
      break;
    case 'misses':
      for (const method of both) for (const hashed of [false, true]) for (const navigation of [false, true]) {
        const headers = navigation ? { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } :
          { Accept: '*/*', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'script' };
        for (let i = 0; i < 10; i++) {
          const path = hashed ? '/_astro/a3-' + randomUUID() + '.js' : '/a3-' + randomUUID() + '/';
          add(missing(path), [method], { navigation, headers });
        }
      }
      check(new Set(batch.map(p => p.path)).size === 80);
      break;
    case 'ten': for (let i = 0; i < 10; i++) get(byId('C11')); break;
  }

  for (const probe of batch) {
    const file = probe.path.slice(1);
    if (['C6', 'C7'].includes(probe.id) && file !== '_headers') check(!files.has(file) && !files.has(file + 'index.html'));
    if (probe.body === '404') probe.bytes = readFileSync(ordinaryFile(assets, '404.html'));
    if (['C5', 'C8', 'C9', 'C10'].includes(probe.id) && !probe.bytes) {
      probe.bytes = readFileSync(ordinaryFile(assets, file));
    }
  }
  return batch;
}

function observe({ status, rawHeaders, body }, probe, context, state) {
  const { method, path, location, marked, spoof, navigation } = probe;
  const { country, verb } = context;
  const values = name => headerValues(rawHeaders, name);
  const field = (name, expected) => same(values(name), expected === undefined ? [] : [expected]);
  const limited = path === policy.path && status === classes.C13.status;
  const fixture = verb === 'rate' && marked;
  const id = limited ? 'C13' : probe.id;
  let ok = field('Location', location) && field('Set-Cookie') &&
    field(classes.C14.header, limited ? undefined : classes.C14.value);
  let bodyOK = method !== 'HEAD' || body.length === 0;
  let uncertain = false;
  let mode;
  if (path === policy.path) {
    const states = values('CF-Cache-Status');
    ok &&= field('Age') && states.length <= 1 && states.every(s => ['DYNAMIC', 'BYPASS', 'MISS'].includes(s));
  }
  if (limited) {
    if (fixture && field(rate, '1')) bodyOK &&= !body.length;
    else uncertain = true;
  } else {
    ok &&= !fixture && status === probe.status && field('Cache-Control', cache[probe.cache]) &&
      Object.entries(security).every(([name, value]) => field(name, value)) &&
      (!probe.type || field('Content-Type', probe.type)) && (!probe.allow || field('Allow', probe.allow));
    if (method !== 'HEAD') {
      if (probe.bytes) bodyOK &&= body.equals(probe.bytes);
      else if (probe.markers) bodyOK &&= probe.markers.every(text => body.includes(text));
      else if (probe.body === 'empty') bodyOK &&= body.length === 0;
      else if (probe.body === 'policy') {
        const actual = countries.find(key => body.equals(Buffer.from(policy.bodies[key])));
        if (actual) mode = modeFor(actual);
        bodyOK &&= !!actual && (!country || actual === country) && (!state.mode || state.mode === mode);
        if (mode && status === 200) state.mode ??= mode;
      }
    }
  }
  if (!fixture) ok &&= field(rate);
  if (verb === 'marker' && !limited) {
    const ids = values(marker);
    if (ids.length === 1 && /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(ids[0])) {
      state.values.push(digest(ids[0]));
    } else uncertain = true;
  } else ok &&= field(marker);
  if (['absent', 'present'].includes(verb)) {
    const rays = values('CF-Ray');
    const edge = rays.length === 1 && /^[a-f\d]{16,32}-([A-Z]{3})$/.exec(rays[0])?.[1];
    if (edge) state.values.push(digest(edge));
    else uncertain = true;
  }
  if (!ok || !bodyOK) state.exit = 1;
  else if (uncertain && !state.exit) state.exit = 3;
  const shape = headerEvidence(rawHeaders, location ? [location] : []);
  let index = state.shapes.findIndex(s => same(s.fields, shape.fields));
  if (index < 0) index = state.shapes.push({ ...shape, count: 0 }) - 1;
  state.shapes[index].count++;
  return { path, method, id, shape: index, body: bodyOK, ...evidence({ status, ok: !!(ok && bodyOK && !uncertain) }),
    ...(mode ? { mode } : {}), ...(marked !== undefined ? { marked } : {}), ...(spoof ? { spoof } : {}),
    ...(navigation !== undefined ? { navigation } : {}),
    ...(verb === 'present' ? { expected: digest(probe.bytes), observed: digest(body) } : {}) };
}

async function measure(context, inputs) {
  const { verb, sha, country, signal, fixture, keyless, repo, dir, receipt } = context;
  const batch = plan(context);
  const totals = { attempted: 0, completed: 0, policy: 0 };
  const state = { sha, verb, exit: 0, rows: [], shapes: [], values: [], totals, start: utc() };
  if (country) state.country = country;
  const compare = (observation = verb) => exchange('read', { observation, sha, values: observation === 'reset' ? [] : state.values,
    ...(observation === 'marker' ? { country } : {}) }, { base: context.base, signal, secrets: Object.values(inputs) });
  if (['z4-control', 'absent', 'restored'].includes(verb)) check(await compare('reset') === true);
  const baseline = verb === 'present' ? await compare() : undefined;
  if (['contract', 'country'].includes(verb)) Object.assign(state, await full(context, inputs));
  if (!state.exit) for (const probe of batch) {
    const time = utc();
    totals.attempted++;
    totals[probe.method] = (totals[probe.method] ?? 0) + 1;
    if (probe.path === policy.path) totals.policy++;
    try {
      const row = await probeReply(probe.path, {
        ...inputs, keyless, method: probe.method, extra: probe.headers, signal, fixture,
      }, reply => observe(reply, probe, context, state));
      state.rows.push({ time, ...row });
      totals.completed++;
    } catch {
      state.exit ||= 3;
      break;
    }
    // The contract batch must compare successful spoofs after a limited
    // baseline and give a later error precedence over a warning.
    if (state.exit === 1 || (state.exit && !['m4', 'country'].includes(verb))) break;
  }
  if (!state.exit && ['z4-control', 'marker', 'absent'].includes(verb)) {
    const result = await compare();
    if (verb === 'marker') {
      state.distinct = result.distinct;
      check([3, 6, 9, 12].includes(result.count));
      if (result.distinct !== result.count) state.exit = 1;
    } else check(result === true);
  }
  if (verb === 'marker' && state.exit) check(await compare('reset') === true);
  if (baseline) {
    state.edgeEqual = same(state.values, baseline);
    if (!state.edgeEqual) state.exit ||= 3;
  }
  delete state.values;
  check(same(checked(repo, dir), receipt));
  return { ...state, end: utc() };
}

export function httpCommand(args, options = {}) {
  return operation(async signal => {
    const [verb, option] = args;
    check(verbs.includes(verb));
    const keyless = option === '--keyless';
    const country = ['country', 'marker'].includes(verb) ? option : undefined;
    if (['country', 'marker'].includes(verb)) check(args.length === 2 && countries.includes(country));
    else check(args.length === 1 || (args.length === 2 && keyless && ['contract', 'fresh-pair'].includes(verb)));
    const repo = options.repo ?? root;
    const dir = workspace(repo);
    const receipt = checked(repo, dir);
    const cwd = join(dir, 'candidate');
    const assets = join(cwd, 'assets');
    const files = new Set(JSON.parse(readFileSync(ordinaryFile(dir, 'inventory/inventory.json'))).map(item => item.path));
    const context = { ...options, signal, repo, dir, receipt, sha: receipt.identity.sha, cwd, assets, files,
      verb, keyless, country: verb === 'fresh-pair' ? 'non-US' : country };
    return withInputs(keyless ? [] : ['gate'], inputs => measure(context, inputs), context);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await httpCommand(process.argv.slice(2));
    console.log(JSON.stringify(publicResult(result)));
    process.exitCode = result.exit;
  } catch { console.error('HTTP observation incomplete'); process.exitCode = 3; }
}
