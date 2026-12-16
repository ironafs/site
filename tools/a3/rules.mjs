import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { apiOrigin, inspect, managed, phases, planPhase, renderRules, retired } from '../zone-rules.mjs';
import { apiGet, checkReflection, child, evidence, operation, withInputs } from './private.mjs';
import { exchange, hold, listen } from './session.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const tool = fileURLToPath(new URL('../zone-rules.mjs', import.meta.url));
const z5 = 'ironafs-staging-z5';
const order = Object.values(phases);
const refs = [5, 4, 1, 2, 3].map(n => 'ironafs-staging-z' + n);
const check = ok => { if (!ok) throw new Error('Rules observation incomplete'); };
const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const version = value => typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value);
const exact = (row, fields) => same(Object.keys(row).sort(), fields.sort());
const noAbsentPhase = 'no absent phase';
const managedRefsInstalled = 'managed refs already installed';

function printableNumber(field, value, min, max) {
  try {
    const checked = evidence({ [field]: value })[field];
    if (checked >= min && checked <= max) return checked;
  } catch {}
  return '<unprintable>';
}

const count = value => printableNumber('count', value, 0, 1000);
const phaseLabel = phase => 'phase ' + (order.includes(phase) ? phase : '<unprintable>');

function validate(message) {
  if (message.verb === 'reset') return check(exact(message, ['verb']));
  const { verb, removing, receipt, ...extra } = message;
  check(['inspect', 'plan', 'apply', 'installed', 'verify'].includes(verb) && typeof removing === 'boolean' &&
    !Object.keys(extra).length && Array.isArray(receipt) && receipt.length === 3);
  for (const phase of receipt) {
    if (phase === null) continue;
    check(exact(phase, ['id', 'version', 'rules']) && id(phase.id) && version(phase.version) && Array.isArray(phase.rules));
    for (const rule of phase.rules) {
      check(exact(rule, ['id', 'version', 'ref']) && id(rule.id) && version(rule.version) &&
        (rule.ref === null || refs.includes(rule.ref)));
    }
  }
}

const owned = receipt => receipt.flatMap(p => p?.rules.filter(r => r.ref) ?? []);
const foreign = p => p?.rules.filter(r => !r.ref) ?? [];
const complete = (receipt, removing) => same(owned(receipt).map(r => r.ref), refs.slice(Number(removing)));

function comparison() {
  let baseline;
  let planned = false;
  let pending = false;
  let retirement;
  return message => {
    validate(message);
    const { verb, receipt, removing } = message;
    if (verb === 'reset') {
      planned = false;
      return true;
    }
    if (!baseline) {
      if (removing) check(verb === 'plan' && complete(receipt, false));
      else {
        check(verb === 'inspect');
        if (!receipt.includes(null)) return noAbsentPhase;
        if (owned(receipt).length) return managedRefsInstalled;
      }
      baseline = receipt;
      retirement = removing;
    }
    check(removing === retirement);
    if (pending && ['installed', 'plan'].includes(verb)) {
      // A failed apply may have installed a prefix. Only a new explicit
      // plan can authorise finishing it. Existing identities cannot move.
      for (const [i, before] of baseline.entries()) {
        const after = receipt[i];
        check(same(foreign(before), foreign(after)) && (!before || before.id === after?.id));
        const old = before?.rules.filter(rule => rule.ref && !(removing && rule.ref === z5)) ?? [];
        const kept = after?.rules.filter(rule => rule.ref && !(removing && rule.ref === z5)) ?? [];
        check(same(old, kept.slice(0, old.length)));
        if (same(before?.rules, after?.rules)) check(same(before, after));
        if (removing && i !== 0) check(same(before, after));
      }
      check(removing ? complete(receipt, true) || same(baseline, receipt) :
        same(owned(receipt).map(rule => rule.ref), refs.slice(0, owned(receipt).length)));
      if (verb === 'installed') check(complete(receipt, removing));
      baseline = receipt;
      pending = false;
    } else {
      check(!pending && verb !== 'installed' && same(baseline, receipt));
    }
    if (verb === 'apply') {
      check(planned);
      pending = true;
    }
    if (verb === 'verify') check(complete(receipt, removing));
    planned = verb === 'plan' && !complete(receipt, removing);
    return true;
  };
}

export const rulesSession = options => listen('rules', comparison(), options);
export async function submitRules(message, options, diagnose = check) {
  let verdict;
  try {
    validate(message);
    verdict = await exchange('rules', message, options);
  } catch {
    diagnose(false, 'session');
  }
  if (verdict === noAbsentPhase && message.verb === 'inspect') {
    diagnose(false, noAbsentPhase + ' (present: ' + count(message.receipt.filter(p => p !== null).length) + ')');
  }
  if (verdict === managedRefsInstalled && message.verb === 'inspect') {
    diagnose(false, managedRefsInstalled + ' (count: ' + count(owned(message.receipt).length) + ')');
  }
  diagnose(verdict === true, 'session');
}

async function discover({ zone, rules, gate }, { signal, origin = apiOrigin, render = renderRules }, removing, diagnose) {
  const desired = render(gate);
  const get = (suffix, label, parse) => apiGet(origin, '/client/v4/zones/' + zone + '/rulesets' + suffix,
    { rules, signal }, ({ status, headers, json }) => {
      let body;
      const invalid = () => {
        if (label === 'list' && status === 200) return 'list: malformed body';
        const code = Array.isArray(body?.errors) ? body.errors[0]?.code : undefined;
        return label + ': status ' + printableNumber('status', status, 100, 599) +
          ' code ' + printableNumber('count', code, 1, 99999999);
      };
      try { body = json(); }
      catch { diagnose(false, invalid); }
      diagnose(!headers.link, label + ': Link header');
      if (status === 404) {
        diagnose(body?.success === false && Array.isArray(body.errors) && body.errors.length === 1 &&
          body.errors[0]?.code === 10003 && body.result == null, invalid);
        return parse(null, invalid);
      }
      diagnose(status === 200 && body?.success === true && Array.isArray(body.errors) && !body.errors.length &&
        body.result != null, invalid);
      const info = body.result_info;
      if (info) {
        diagnose(Array.isArray(body.result) && info.total_count === body.result.length &&
          !info.cursors?.after && !info.cursor && (info.total_pages ?? 1) === 1 && (info.page ?? 1) === 1,
          label + ': pagination present');
      }
      return parse(body.result, invalid);
    });
  const listed = await get('', 'list', (result, invalid) => {
    diagnose(Array.isArray(result), invalid);
    return result.filter(row => {
      diagnose(id(row?.id) && typeof row.phase === 'string' && typeof row.kind === 'string', invalid);
      return row.kind === 'zone' && order.includes(row.phase);
    }).map(({ phase, id, version }) => ({ phase, id, version }));
  });
  const receipt = [];
  const lines = [];
  const changes = [];
  const seen = new Set();
  for (const phase of order) {
    const label = phaseLabel(phase);
    const disagreement = label + ': list and entry point disagree';
    const conflict = label + ': foreign conflict';
    const entries = listed.filter(entry => entry.phase === phase);
    diagnose(entries.length <= 1, disagreement);
    const [entry] = entries;
    receipt.push(await get('/phases/' + phase + '/entrypoint', label, (state, invalid) => {
      if (state === null) diagnose(!entry, disagreement);
      else {
        diagnose(Array.isArray(state.rules), invalid);
        diagnose(entry && state.id === entry.id && state.version === entry.version && state.kind === 'zone' &&
          state.phase === phase, disagreement);
      }
      const current = state ?? { rules: [] };
      const wants = desired[phase];
      const invalidRules = () => label + ': invalid rule id or version (count: ' +
        count(current.rules.filter(rule => !id(rule?.id) || !version(rule?.version)).length) + ')';
      try { inspect(phase, current, wants, line => lines.push(line), true); }
      catch (error) {
        if (error.code === 1) diagnose(false, invalidRules);
        if (error.code === 2 && / (foreign skip|unresolved precedence|missing managed ref)$/.test(error.message)) {
          diagnose(false, conflict);
        }
        throw error;
      }
      const projected = current.rules.map(rule => {
        diagnose(id(rule.id), invalidRules);
        diagnose(!seen.has(rule.id), label + ': duplicate rule ids (count: ' + count(1) + ')');
        diagnose(version(rule.version), invalidRules);
        seen.add(rule.id);
        return { id: rule.id, version: rule.version, ref: refs.includes(rule.ref) ? rule.ref : null };
      });
      if (removing && phase === phases.firewall) {
        if (projected.some(r => r.ref === z5)) {
          diagnose(projected[0].ref === z5, conflict);
          changes.push(phase + ' ' + z5 + ' retire');
        }
      } else {
        const plan = planPhase(phase, current, wants, line => changes.push(line));
        diagnose(!plan.move && !plan.change.length && !plan.remove.length && (!removing || !plan.changed), conflict);
      }
      lines.push(...changes.filter(line => line.startsWith(phase + ' ')));
      return state && { id: state.id, version: state.version, rules: projected };
    }));
  }
  return { receipt, lines, changes };
}

async function run(verb, inputs, options, diagnose) {
  const { removing, signal, execute = child } = options;
  try { checkReflection(inputs.rules, [inputs.zone, ...(inputs.gate ? [inputs.gate] : [])]); }
  catch { diagnose(false, 'input'); }
  const local = { ...options, secrets: Object.values(inputs) };
  let { receipt, lines, changes } = await discover(inputs, options, removing, diagnose);
  const submit = verb => submitRules({ verb, removing, receipt }, local, diagnose);
  let exit = 0;
  if (verb === 'inspect') await submit(verb);
  else {
    if (verb === 'apply') await submit(verb);
    const { zone, ...credentials } = inputs;
    exit = await execute({ role: 'rules', args: [tool, verb, '--zone', zone], cwd: root, inputs: credentials, signal },
      ({ code, stdout }) => {
        const expected = verb === 'apply' ? [...lines, ...changes] : lines;
        check(code === Number(verb === 'plan' && !!changes.length) &&
          stdout.equals(Buffer.from(expected.map(line => line + '\n').join(''))));
        return code;
      });
    if (verb === 'apply') {
      const after = await discover(inputs, options, removing, diagnose);
      check(!after.changes.length);
      receipt = after.receipt;
      await submit('installed');
    } else await submit(verb);
  }
  return { exit, changes, phases: receipt.map((p, i) => ({
    phase: order[i], ...(p ? { status: 200 } : { status: 404, code: 10003 }),
    count: p?.rules.length ?? 0, refs: p?.rules.map(r => r.ref).filter(Boolean) ?? [],
    managed: p?.rules.filter(rule => rule.ref) ?? [],
    ...(order[i] === phases.request ? { bypass: !!p?.rules.some(rule => rule.ref === 'ironafs-staging-z4') } : {}),
    equal: verb === 'apply' || !changes.some(line => line.startsWith(order[i] + ' ')),
  })) };
}

export function rulesCommand(args, options = {}, report = () => {}) {
  const diagnose = (ok, label) => {
    if (!ok) report(typeof label === 'function' ? label() : label);
    check(ok);
  };
  return operation(async signal => {
    const [verb] = args;
    check(args.length === 1);
    if (verb === 'session') {
      try { return await hold(rulesSession, { ...options, signal }); }
      catch { diagnose(false, 'session'); }
    }
    check(['inspect', 'plan', 'apply', 'verify'].includes(verb));
    if (verb !== 'apply') await submitRules({ verb: 'reset' }, { ...options, signal }, diagnose);
    const removing = options.retired ?? retired.has(z5);
    if (options.retired === undefined) check(removing !== managed.has(z5));
    const names = ['zone', 'rules', ...(removing ? [] : ['gate'])];
    return withInputs(names, inputs => run(verb, inputs, { ...options, signal, removing }, diagnose), { ...options, signal });
  });
}

export async function rulesMain(args, options, { log = console.log, error = console.error } = {}) {
  let reason = 'unknown';
  try {
    const result = await rulesCommand(args, options, label => { reason = label; });
    log(JSON.stringify(result));
    return result.exit ?? 0;
  } catch {
    error('Rules observation incomplete');
    error('reason: ' + reason);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await rulesMain(process.argv.slice(2));
}
