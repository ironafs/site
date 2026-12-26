import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { zoneRules } from '../src/hosting/headers.mjs';

const staging = 'staging.ironafs.org';
const phases = {
  firewall: 'http_request_firewall_custom',
  request: 'http_request_cache_settings',
  response: 'http_response_headers_transform',
};
const managed = new Map([['Z1', 'response'], ['Z2', 'response'], ['Z3', 'response'], ['Z4', 'request']]
  .map(([id, phase]) => ['ironafs-staging-' + id.toLowerCase(), phases[phase]]));
const retired = new Map([['ironafs-staging-z5', phases.firewall]]);
const stagingScope = { host: staging, key: 'staging', descriptionPrefix: 'IronAFS staging ', managed, retired };
const wwwScope = {
  host: 'www.ironafs.org', key: 'www', descriptionPrefix: 'IronAFS www ', retired: new Map(),
  managed: new Map([['ironafs-www-z1', phases.response], ['ironafs-www-z2', phases.response], ['ironafs-www-z4', phases.request]]),
};
const fields = ['ref', 'description', 'expression', 'action', 'action_parameters', 'enabled'];
const idPattern = /^[0-9a-f]{32}$/;
const safeId = rule => typeof rule.id === 'string' && idPattern.test(rule.id) ? rule.id : '<unprintable>';
const apiOrigin = 'https://api.cloudflare.com';
const absent = Symbol('absent entry point');

function predicates({ path, statuses, except }) {
  const conditions = [];
  if (path) conditions.push('http.request.uri.path eq ' + JSON.stringify(path));
  if (statuses?.length === 1) conditions.push('http.response.code eq ' + statuses[0]);
  else if (statuses) conditions.push('http.response.code in {' + statuses.join(' ') + '}');
  if (except) conditions.push('not (' + predicates(except).join(' and ') + ')');
  return conditions;
}

export function renderRules(scope = stagingScope) {
  const byPhase = Object.fromEntries(Object.values(phases).map(phase => [phase, []]));
  for (const rule of zoneRules.filter(rule => rule.hosts.includes(scope.host))) {
    const ref = 'ironafs-' + scope.key + '-' + rule.id.toLowerCase();
    if (!scope.managed.has(ref)) continue;
    const phase = phases[rule.phase];
    if (scope.managed.get(ref) !== phase || rule.hosts.length !== 1) throw new Error('Invalid managed rule definition');
    const host = 'http.host eq ' + JSON.stringify(rule.hosts[0]);
    const rendered = {
      ref, description: scope.descriptionPrefix + rule.id,
      expression: '(' + [host, ...predicates(rule.when)].join(' and ') + ')',
      enabled: true,
    };
    if (rule.action.cache === 'bypass') {
      rendered.action = 'set_cache_settings';
      rendered.action_parameters = { cache: false };
    } else {
      rendered.action = 'rewrite';
      rendered.action_parameters = { headers: Object.fromEntries(Object.entries(rule.action.set)
        .map(([name, value]) => [name, { operation: 'set', value }])) };
    }
    byPhase[phase].push(rendered);
  }
  if (Object.values(byPhase).flat().length !== scope.managed.size) throw new Error('Incomplete managed rule definitions');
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
      body.errors?.length === 1 && codes.length === 1 && codes[0] === 10003) return absent;
    if (!response.ok || body?.success !== true) {
      throw new RulesError(phase + ' API call failed (HTTP ' + response.status +
        (codes.length ? ', code ' + codes.join(', ') : '') + ')');
    }
    return body.result;
  };
}

const ownedPhase = (scope, ref) => scope.managed.get(ref) ?? scope.retired.get(ref);
const foreignRules = (rules, scope) => rules.filter(rule => !ownedPhase(scope, rule.ref));
const differs = (current, desired) => fields.filter(field => !isDeepStrictEqual(
  field === 'enabled' && !Object.hasOwn(current, field) ? true : current[field], desired[field]));

function excludesHost(expression, hostname) {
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
        if (index === expression.length - 1) return excludesHost(expression.slice(1, -1).trim(), hostname);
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
    return clauses.some(clause => excludesHost(clause, hostname));
  }
  const host = /^http\.host\s+eq\s+"([a-z0-9.-]+)"$/i.exec(expression);
  return host !== null && host[1].toLowerCase() !== hostname;
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function assertPrecedenceIsResolvable(phase, rule, desired, scope) {
  if (phase === phases.firewall) {
    if (rule.action === 'skip') throw new RulesError(phase + ' ' + safeId(rule) + ' foreign skip', 2);
    return;
  }
  if (rule.enabled === false) return;
  const expression = typeof rule.expression === 'string' ? rule.expression.trim() : '';
  if (excludesHost(expression, scope.host)) return;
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
  const controlled = new Set(['set-cookie', 'location', 'content-type', 'allow', 'x-robots-tag', 'vary',
    ...desired.flatMap(item => Object.keys(item.action_parameters.headers).map(name => name.toLowerCase()))]);
  // A later set supersedes a known overlapping rewrite only for requests on which it runs.
  if (names.some(name => controlled.has(name) && !modified.includes(name))) unresolved();
}

function inspect(phase, state, desired, log, notice = false, scope = stagingScope) {
  const refs = new Set();
  for (const rule of state.rules) {
    const ref = rule.ref;
    const expectedPhase = ownedPhase(scope, ref);
    if (expectedPhase !== undefined) {
      if (expectedPhase !== phase || refs.has(ref)) {
        throw new RulesError(phase + ' ' + ref + ' invalid identity', 2);
      }
      if (safeId(rule) === '<unprintable>') throw new RulesError(phase + ' ' + ref + ' invalid rule id');
      refs.add(ref);
    } else {
      if (scope === wwwScope && typeof ref === 'string' && ref.startsWith('ironafs-www-')) {
        const label = ref === 'ironafs-www-z3' ? ref : safeId(rule);
        throw new RulesError(phase + ' ' + label + ' invalid identity', 2);
      }
      if (typeof rule.description === 'string' && rule.description.startsWith(scope.descriptionPrefix)) {
        if (!ref) throw new RulesError(phase + ' ' + safeId(rule) + ' missing managed ref', 2);
        if (scope === wwwScope) throw new RulesError(phase + ' ' + safeId(rule) + ' invalid managed ref', 2);
      }
      if (notice && (scope !== wwwScope || !stagingScope.managed.has(ref))) {
        log(phase + ' foreign rule ' + safeId(rule));
      }
      assertPrecedenceIsResolvable(phase, rule, desired, scope);
    }
  }
}

function ordered(rules, desired, scope) {
  const active = rules.filter(rule => !scope.retired.has(rule.ref));
  const present = desired.filter(want => active.some(rule => rule.ref === want.ref));
  const block = active.slice(active.length - present.length);
  return present.every((want, i) => want.ref === block[i].ref && want.ref === desired[i].ref);
}

function planPhase(phase, state, desired, log, scope = stagingScope) {
  const add = [];
  const change = [];
  const remove = state.rules.filter(rule => scope.retired.has(rule.ref));
  const move = !ordered(state.rules, desired, scope);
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
  for (const ref of scope.retired.keys()) if (remove.some(rule => rule.ref === ref)) log(phase + ' ' + ref + ' retire');
  return { move, changed: Boolean(add.length || change.length || remove.length || move), change, remove };
}

async function readPhase(api, phase) {
  const result = await api(phase, '/phases/' + phase + '/entrypoint');
  if (result === absent) return { rules: [] };
  // An entry point whose rules have all been deleted is returned without a `rules` field.
  const rules = isRecord(result) && !Object.hasOwn(result, 'rules') ? [] : result?.rules;
  if (!isRecord(result) || typeof result.id !== 'string' || !idPattern.test(result.id) ||
    result.phase !== phase || result.kind !== 'zone' || !Array.isArray(rules) || !rules.every(isRecord)) {
    throw new RulesError(phase + ' invalid entry point');
  }
  return { ...result, rules };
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
    if (!current) {
      const position = { index: rules.length + 1 };
      await api(phase, path, 'POST', { ...want, position });
      rules.splice(position.index - 1, 0, want);
    } else {
      const end = rules.length - 1;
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
    const [command, flag, zone, target, ...extra] = args;
    if (!['plan', 'apply', 'verify'].includes(command) || flag !== '--zone' ||
      !idPattern.test(zone ?? '') || (target !== undefined && target !== '--www') || extra.length) {
      throw new RulesError('Usage: zone-rules.mjs plan|apply|verify --zone ZONE_ID [--www]');
    }
    if (!env.CLOUDFLARE_ZONE_RULES_TOKEN) throw new RulesError('Zone rules token is required');
    const scope = target === '--www' ? wwwScope : stagingScope;
    const desired = renderRules(scope);
    const stagingDesired = scope === wwwScope ? renderRules() : undefined;
    const api = cloudflare(zone, env.CLOUDFLARE_ZONE_RULES_TOKEN, env.ZONE_RULES_API_URL ?? apiOrigin);

    function inspectPhase(phase, state, notice = false) {
      inspect(phase, state, desired[phase], log, notice, scope);
      if (!stagingDesired) return state;

      const block = stagingDesired[phase];
      inspect(phase, state, block, log);
      const end = state.rules.length - block.length;
      if (end < 0 || state.rules.some(rule => retired.has(rule.ref)) ||
        block.some((want, i) => differs(state.rules[end + i], want).length)) {
        throw new RulesError(phase + ' staging block must be complete, current and last', 2);
      }
      return { ...state, rules: state.rules.slice(0, end) };
    }

    const initial = new Map();
    let changed = false;
    for (const phase of Object.keys(desired)) initial.set(phase, await readPhase(api, phase));
    for (const [phase, wants] of Object.entries(desired)) {
      const prefix = inspectPhase(phase, initial.get(phase), true);
      changed = planPhase(phase, prefix, wants, log, scope).changed || changed;
    }
    if (command !== 'apply') return changed ? 1 : 0;

    const refreshed = new Map();
    for (const [phase, wants] of Object.entries(desired)) {
      const state = await readPhase(api, phase);
      const prefix = inspectPhase(phase, state);
      preserveForeign(phase, foreignRules(initial.get(phase).rules, scope), foreignRules(state.rules, scope));
      refreshed.set(phase, state);
      await applyPhase(api, phase, prefix, wants, planPhase(phase, prefix, wants, log, scope));
    }
    changed = false;
    for (const [phase, wants] of Object.entries(desired)) {
      const state = await readPhase(api, phase);
      let prefix;
      try { prefix = inspectPhase(phase, state); }
      catch (error) {
        if (error instanceof RulesError) throw new RulesError(error.message);
        throw error;
      }
      preserveForeign(phase, foreignRules(refreshed.get(phase).rules, scope), foreignRules(state.rules, scope));
      changed = planPhase(phase, prefix, wants, log, scope).changed || changed;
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
