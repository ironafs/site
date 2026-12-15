import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { stagingGateKeyPattern, zoneRules } from '../src/hosting/headers.mjs';

const staging = 'staging.ironafs.org';
const phases = {
  firewall: 'http_request_firewall_custom',
  request: 'http_request_cache_settings',
  response: 'http_response_headers_transform',
};
const managed = new Map([['Z1', 'response'], ['Z2', 'response'], ['Z3', 'response'], ['Z4', 'request'], ['Z5', 'firewall']]
  .map(([id, phase]) => ['ironafs-staging-' + id.toLowerCase(), phases[phase]]));
const retired = new Map();
const ownedRefs = [...managed.keys(), ...retired.keys()];
const fields = ['ref', 'description', 'expression', 'action', 'action_parameters', 'enabled'];
const idPattern = /^[0-9a-f]{32}$/;
const safeId = rule => typeof rule.id === 'string' && idPattern.test(rule.id) ? rule.id : '<unprintable>';
const descriptionPrefix = 'IronAFS staging ';
const apiOrigin = 'https://api.cloudflare.com';

function predicates({ path, statuses, except, missingHeaderMatch }, key) {
  const conditions = [];
  if (path) conditions.push('http.request.uri.path eq ' + JSON.stringify(path));
  if (statuses?.length === 1) conditions.push('http.response.code eq ' + statuses[0]);
  else if (statuses) conditions.push('http.response.code in {' + statuses.join(' ') + '}');
  if (except) conditions.push('not (' + predicates(except, key).join(' and ') + ')');
  if (missingHeaderMatch) {
    conditions.push('not any(http.request.headers[' + JSON.stringify(missingHeaderMatch.toLowerCase()) + '][*] eq ' + JSON.stringify(key) + ')');
  }
  return conditions;
}

export function renderRules(key) {
  if (managed.has('ironafs-staging-z5') && !stagingGateKeyPattern.test(key ?? '')) throw new Error('Invalid staging gate key');
  const byPhase = Object.fromEntries(Object.values(phases).map(phase => [phase, []]));
  for (const rule of zoneRules.filter(rule => rule.hosts.includes(staging))) {
    const ref = 'ironafs-staging-' + rule.id.toLowerCase();
    if (!managed.has(ref)) continue;
    const phase = phases[rule.phase];
    if (managed.get(ref) !== phase || rule.hosts.length !== 1) throw new Error('Invalid managed rule definition');
    const host = 'http.host eq ' + JSON.stringify(rule.hosts[0]);
    const rendered = {
      ref, description: descriptionPrefix + rule.id,
      expression: '(' + [host, ...predicates(rule.when, key)].join(' and ') + ')',
      enabled: true,
    };
    if (rule.action.block) rendered.action = 'block';
    else if (rule.action.cache === 'bypass') {
      rendered.action = 'set_cache_settings';
      rendered.action_parameters = { cache: false };
    } else {
      rendered.action = 'rewrite';
      rendered.action_parameters = { headers: Object.fromEntries(Object.entries(rule.action.set)
        .map(([name, value]) => [name, { operation: 'set', value }])) };
    }
    byPhase[phase].push(rendered);
  }
  if (Object.values(byPhase).flat().length !== managed.size) throw new Error('Incomplete managed rule definitions');
  return byPhase;
}

class RulesError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

function cloudflare(zone, token, base) {
  const url = new URL(base);
  const loopback = ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.origin !== apiOrigin && !loopback) || url.href !== url.origin + '/') throw new RulesError('Invalid Rulesets API origin');
  return async (phase, suffix, method = 'GET', data) => {
    let response;
    let body;
    try {
      response = await fetch(url.origin + '/client/v4/zones/' + zone + '/rulesets' + suffix, {
        method, redirect: 'manual', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: data && JSON.stringify(data),
      });
      body = await response.json();
    } catch {
      throw new RulesError(phase + ' API response failed' + (response ? ' (HTTP ' + response.status + ')' : ''));
    }
    const codes = Array.isArray(body?.errors) ? body.errors.map(error => error?.code).filter(Number.isSafeInteger) : [];
    if (method === 'GET' && response.status === 404 && body?.success === false &&
      body.errors?.length === 1 && codes.length === 1 && codes[0] === 10003) return null;
    if (!response.ok || body?.success !== true) {
      throw new RulesError(phase + ' API call failed (HTTP ' + response.status +
        (codes.length ? ', code ' + codes.join(', ') : '') + ')');
    }
    return body.result;
  };
}

const owned = ref => managed.has(ref) || retired.has(ref);
const foreignRules = rules => rules.filter(rule => !owned(rule.ref));
const differs = (current, desired) => fields.filter(field => !isDeepStrictEqual(
  field === 'enabled' && !Object.hasOwn(current, field) ? true : current[field], desired[field]));

function excludesStaging(expression) {
  const clauses = [];
  let depth = 0;
  let start = 0;
  let outer = expression.startsWith('(');
  // Consume complete quoted strings before looking for logical operators.
  const tokens = /\br(#*)"[\s\S]*?"\1|\br#*"|"(?:[^"\\]|\\[\s\S])*"|["()]|\b(?:and|or|xor)\b|&&|\|\||\^\^/gi;
  for (const match of expression.matchAll(tokens)) {
    const [raw, hashes] = match;
    const { index } = match;
    const token = raw.toLowerCase();
    if (hashes !== undefined || (token.startsWith('"') && token !== '"')) continue;
    if (token === '"' || token.startsWith('r')) return false;
    if (token === '(') depth++;
    else if (token === ')') {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && outer) {
        // A pair enclosing the entire expression may hide its top-level operators.
        if (index === expression.length - 1) return excludesStaging(expression.slice(1, -1).trim());
        outer = false;
      }
    } else if (depth === 0) {
      if (token !== 'and' && token !== '&&') return false;
      clauses.push(expression.slice(start, index).trim());
      start = index + token.length;
    }
  }
  if (depth !== 0) return false;
  if (clauses.length) {
    clauses.push(expression.slice(start).trim());
    return clauses.some(excludesStaging);
  }
  const host = /^http\.host\s+eq\s+"([a-z0-9.-]+)"$/i.exec(expression);
  return host !== null && host[1].toLowerCase() !== staging;
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function assertPrecedenceIsResolvable(phase, rule, desired) {
  if (phase === phases.firewall) {
    if (rule.action === 'skip') throw new RulesError(phase + ' ' + safeId(rule) + ' foreign skip', 2);
    return;
  }
  if (rule.enabled === false) return;
  const expression = typeof rule.expression === 'string' ? rule.expression.trim() : '';
  if (excludesStaging(expression)) return;
  const unresolved = () => { throw new RulesError(phase + ' ' + safeId(rule) + ' unresolved precedence', 2); };
  const matching = desired.filter(item => item.expression === expression || item.expression.slice(1, -1) === expression);
  if (phase === phases.request) {
    const parameters = rule.action_parameters;
    if (rule.action !== 'set_cache_settings' || !isRecord(parameters) ||
      !matching.some(item => Object.keys(parameters).every(key => Object.hasOwn(item.action_parameters, key)))) unresolved();
    return;
  }
  const headers = rule.action_parameters?.headers;
  if (rule.action !== 'rewrite' || !isRecord(headers)) unresolved();
  const names = Object.keys(headers).map(name => name.toLowerCase());
  const modified = matching
    .flatMap(item => Object.keys(item.action_parameters.headers).map(name => name.toLowerCase()));
  const controlled = new Set(['set-cookie', 'location', 'content-type', 'allow',
    ...desired.flatMap(item => Object.keys(item.action_parameters.headers).map(name => name.toLowerCase()))]);
  // A later set supersedes a known overlapping rewrite only for requests on which it runs.
  if (names.some(name => controlled.has(name) && !modified.includes(name))) unresolved();
}

function inspect(phase, state, desired, log, notice = false) {
  const refs = new Set();
  for (const rule of state.rules) {
    const ref = ownedRefs.find(ref => ref === rule.ref);
    if (ref !== undefined) {
      if ((managed.get(ref) ?? retired.get(ref)) !== phase || refs.has(ref)) {
        throw new RulesError(phase + ' ' + ref + ' invalid identity', 2);
      }
      if (safeId(rule) === '<unprintable>') throw new RulesError(phase + ' ' + ref + ' invalid rule id');
      refs.add(ref);
    } else {
      if (!rule.ref && typeof rule.description === 'string' && rule.description.startsWith(descriptionPrefix)) {
        throw new RulesError(phase + ' ' + safeId(rule) + ' missing managed ref', 2);
      }
      if (notice) log(phase + ' foreign rule ' + safeId(rule));
      assertPrecedenceIsResolvable(phase, rule, desired);
    }
  }
}

function ordered(phase, rules, desired) {
  const active = rules.filter(rule => !retired.has(rule.ref));
  const present = desired.filter(want => active.some(rule => rule.ref === want.ref));
  const block = phase === phases.firewall ? active.slice(0, present.length) : active.slice(active.length - present.length);
  return present.every((want, i) => want.ref === block[i].ref && want.ref === desired[i].ref);
}

function planPhase(phase, state, desired, log) {
  const add = [];
  const change = [];
  const remove = state.rules.filter(rule => retired.has(rule.ref));
  const move = !ordered(phase, state.rules, desired);
  for (const want of desired) {
    const current = state.rules.find(rule => rule.ref === want.ref);
    if (!current) {
      add.push(want);
      log(phase + ' ' + want.ref + ' add');
      continue;
    }
    const different = differs(current, want);
    if (different.length) {
      change.push(want);
      log(phase + ' ' + want.ref + ' change ' + different.join(', '));
    }
    if (move) log(phase + ' ' + want.ref + ' move (order)');
  }
  for (const ref of retired.keys()) if (remove.some(rule => rule.ref === ref)) log(phase + ' ' + ref + ' retire');
  return { move, changed: Boolean(add.length || change.length || remove.length || move), change, remove };
}

async function readPhase(api, phase) {
  const result = await api(phase, '/phases/' + phase + '/entrypoint');
  if (result === null) return { rules: [] };
  if (!result || !idPattern.test(result.id ?? '') || !Array.isArray(result.rules) ||
    result.rules.some(rule => !rule || typeof rule !== 'object')) throw new RulesError(phase + ' invalid entry point');
  return result;
}

async function applyPhase(api, phase, state, desired, plan) {
  if (!plan.changed) return;
  if (!state.id) {
    await api(phase, '', 'POST', { name: 'IronAFS staging', kind: 'zone', phase, rules: desired });
    return;
  }
  const path = '/' + state.id + '/rules';
  const rules = [...state.rules];
  for (const rule of plan.remove) {
    await api(phase, path + '/' + rule.id, 'DELETE');
    rules.splice(rules.indexOf(rule), 1);
  }
  for (const want of desired) {
    const index = rules.findIndex(rule => rule.ref === want.ref);
    const current = rules[index];
    const first = phase === phases.firewall;
    if (!current) {
      const position = { index: first ? 1 : rules.length + 1 };
      await api(phase, path, 'POST', { ...want, position });
      rules.splice(position.index - 1, 0, want);
    } else {
      const end = first ? 0 : rules.length - 1;
      const move = plan.move && index !== end;
      if (!move && !plan.change.includes(want)) continue;
      const position = move ? { index: end + 1 } : undefined;
      await api(phase, path + '/' + current.id, 'PATCH', { ...want, position });
      if (move) {
        rules.splice(index, 1);
        rules.splice(end, 0, want);
      }
    }
  }
}

function preserveForeign(phase, before, after) {
  let cursor = 0;
  for (const rule of before) {
    const index = after.findIndex((candidate, i) => i >= cursor && candidate.id === rule.id);
    if (index < 0 || after[index].version !== rule.version) {
      throw new RulesError(phase + ' foreign rule changed or moved ' + safeId(rule));
    }
    cursor = index + 1;
  }
}

export async function zoneRulesCommand(args, { env = process.env, log = console.log } = {}) {
  try {
    const [command, flag, zone, ...extra] = args;
    if (!['plan', 'apply', 'verify'].includes(command) || flag !== '--zone' ||
      !idPattern.test(zone ?? '') || extra.length) throw new RulesError('Usage: zone-rules.mjs plan|apply|verify --zone ZONE_ID');
    if (managed.has('ironafs-staging-z5') && !stagingGateKeyPattern.test(env.STAGING_GATE_KEY ?? '')) {
      throw new RulesError('Invalid staging gate key');
    }
    if (!env.CLOUDFLARE_ZONE_RULES_TOKEN) throw new RulesError('Zone rules token is required');
    const desired = renderRules(env.STAGING_GATE_KEY);
    const api = cloudflare(zone, env.CLOUDFLARE_ZONE_RULES_TOKEN, env.ZONE_RULES_API_URL ?? apiOrigin);
    const initial = new Map();
    let changed = false;
    for (const phase of Object.keys(desired)) initial.set(phase, await readPhase(api, phase));
    for (const [phase, wants] of Object.entries(desired)) {
      const state = initial.get(phase);
      inspect(phase, state, wants, log, true);
      changed = planPhase(phase, state, wants, log).changed || changed;
    }
    if (command !== 'apply') return changed ? 1 : 0;

    const refreshed = new Map();
    for (const [phase, wants] of Object.entries(desired)) {
      const state = await readPhase(api, phase);
      inspect(phase, state, wants, log);
      preserveForeign(phase, foreignRules(initial.get(phase).rules), foreignRules(state.rules));
      refreshed.set(phase, state);
      await applyPhase(api, phase, state, wants, planPhase(phase, state, wants, log));
    }
    changed = false;
    for (const [phase, wants] of Object.entries(desired)) {
      const state = await readPhase(api, phase);
      try { inspect(phase, state, wants, log); }
      catch (error) {
        if (error instanceof RulesError) throw new RulesError(error.message);
        throw error;
      }
      preserveForeign(phase, foreignRules(refreshed.get(phase).rules), foreignRules(state.rules));
      changed = planPhase(phase, state, wants, log).changed || changed;
    }
    return changed ? 1 : 0;
  } catch (error) {
    log(error instanceof RulesError ? error.message : 'Zone rules check failed');
    return error instanceof RulesError ? error.code : 1;
  }
}

export { apiOrigin, inspect, managed, phases, planPhase, retired };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await zoneRulesCommand(process.argv.slice(2));
}
