import { server } from './deploy.mjs';

export const firewall = 'http_request_firewall_custom';
export const cache = 'http_request_cache_settings';
export const response = 'http_response_headers_transform';
export const phases = [firewall, cache, response];
export const zone = '9'.repeat(32);
export const ruleId = value => value.toString(16).padStart(32, '0');

// REST call shapes from the hosting contract, reviewed 2026-12-14.
// Reference: https://developers.cloudflare.com/ruleset-engine/rulesets-api/
// The entry-point missing status/code pair is subject to the staging rehearsal.
export async function rulesetsFixture(t, initial = {}) {
  const rulesets = new Map();
  const calls = [];
  const reads = new Map();
  let nextId = 10;
  const stored = rule => ({ id: ruleId(nextId++), version: '1', ...structuredClone(rule) });
  for (const [phase, rules] of Object.entries(initial)) {
    rulesets.set(phase, { id: ruleId(nextId++), kind: 'zone', version: '1', phase, rules: rules.map(stored) });
  }
  const state = { rulesets, calls, reads, stored, beforeCall: () => {}, onRead: (_, result) => result };
  const path = '/client/v4/zones/' + zone + '/rulesets';
  const base = await server(t, async (req, res) => {
    const send = (status, result) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    const ok = ruleset => send(200, { success: true, result: ruleset, errors: [] });
    const fail = (status, code, message = 'fixture API failure') => send(status, { success: false, errors: [{ code, message }] });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const call = { method: req.method, path: req.url, body, auth: req.headers.authorization };
    calls.push(call);
    const injected = state.beforeCall(call, state);
    if (typeof injected === 'function') return injected(res);
    if (injected) return fail(...injected);
    if (req.method === 'GET' && req.url === path) {
      return ok([...rulesets.values()].map(({ id, kind, phase, version }) => ({ id, kind, phase, version })));
    }
    if (req.method === 'GET' && req.url.startsWith(path + '/phases/') && req.url.endsWith('/entrypoint')) {
      const phase = req.url.slice((path + '/phases/').length, -'/entrypoint'.length);
      reads.set(phase, (reads.get(phase) ?? 0) + 1);
      if (!rulesets.has(phase)) return fail(404, 10003);
      // Observed: an entry point with no rules has no `rules` field.
      const { rules, ...rest } = structuredClone(rulesets.get(phase));
      return ok(state.onRead(phase, rules.length ? { ...rest, rules } : rest, reads.get(phase)));
    }
    if (req.method === 'POST' && req.url === path && !rulesets.has(body?.phase)) {
      const ruleset = { id: ruleId(nextId++), kind: 'zone', version: '1', phase: body.phase, rules: body.rules.map(stored) };
      rulesets.set(body.phase, ruleset);
      return ok(ruleset);
    }
    const suffix = req.url.startsWith(path) ? req.url.slice(path.length) : '';
    const [, id, target] = /^\/([0-9a-f]{32})\/rules(?:\/([0-9a-f]{32}))?$/.exec(suffix) ?? [];
    const ruleset = [...rulesets.values()].find(item => item.id === id);
    if (ruleset) {
      const { rules } = ruleset;
      const index = rules.findIndex(rule => rule.id === target);
      if (req.method === 'DELETE' && index >= 0) {
        rules.splice(index, 1);
        return ok(ruleset);
      }
      const { position, ...payload } = body ?? {};
      const within = last => Number.isInteger(position?.index) && position.index >= 1 && position.index <= last;
      if (req.method === 'POST' && !target && within(rules.length + 1)) {
        rules.splice(position.index - 1, 0, stored(payload));
        return ok(ruleset);
      }
      if (req.method === 'PATCH' && index >= 0 && (position === undefined || within(rules.length))) {
        const old = rules.splice(index, 1)[0];
        const same = Object.entries(payload).every(([key, value]) => JSON.stringify(value) === JSON.stringify(old[key]));
        rules.splice(position ? position.index - 1 : index, 0, {
          ...payload, id: old.id, version: same ? old.version : String(Number(old.version) + 1),
        });
        return ok(ruleset);
      }
    }
    return fail(500, 123456, JSON.stringify(call));
  });
  return { ...state, base, hooks: state, env: {
    PATH: process.env.PATH, ZONE_RULES_API_URL: base,
    CLOUDFLARE_ZONE_RULES_TOKEN: 'synthetic-zone-token',
  } };
}
