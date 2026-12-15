import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { command, root, server } from '../fixtures/deploy.mjs';
import * as api from '../../tools/a3/private.mjs';

const key = randomBytes(32).toString('hex');
const old = randomBytes(32).toString('hex');
const account = randomBytes(16).toString('hex');
const credential = randomBytes(30).toString('base64url');
const staging = 'https://staging.ironafs.org';
const clean = value => [key, old, account, credential].every(secret => !inspect(value, { depth: null }).includes(secret));
const refused = error => clean(error) && error.message === 'Private operation stopped';

function terminal(...answers) {
  const input = new EventEmitter();
  const output = { isTTY: true, text: '', write(text) { this.text += text; } };
  const buffers = [];
  const raw = [];
  Object.assign(input, {
    isTTY: true, isRaw: false,
    setRawMode(on) { raw.push(on); this.isRaw = on; },
    pause() { this.paused = true; },
    resume() {
      assert.ok(this.isRaw);
      this.paused = false;
      const answer = answers.shift();
      if (answer === undefined) return;
      queueMicrotask(() => {
        if (typeof answer === 'function') return answer(input);
        const bytes = Buffer.from(answer);
        buffers.push(bytes);
        input.emit('data', bytes);
      });
    },
  });
  return {
    input, output, timeout: 500,
    check(prompts = 1) {
      assert.deepEqual(raw, Array(prompts).fill([true, false]).flat());
      assert.ok(input.paused && !input.isRaw);
      assert.deepEqual(input.eventNames(), []);
      assert.ok(buffers.every(bytes => bytes.every(byte => byte === 0)));
      assert.ok(clean(output.text));
    },
  };
}

test('switches are an exact pair, including bootstrap and initial unset', () => {
  for (const [deploy, bootstrap, state] of [
    ['off', 'closed', 'Off'], ['off', 'open', 'Open'], ['on', 'closed', 'On'],
  ]) assert.equal(api.switchState(deploy, bootstrap), state);
  assert.equal(api.switchState(undefined, undefined, true), 'Unset');
  for (const args of [['on', 'open'], ['OFF', 'closed'], ['off', 'closed '], [], ['off'], [key, old]]) {
    assert.throws(() => api.switchState(...args), refused);
  }
});

test('no echo, one prompt per private input, wiped on return', async () => {
  const tty = terminal(key + '\r', account + '\n', account + '\r', credential + '\r');
  let held;
  const ok = await api.withInputs(['gate', 'account', 'zone', 'deploy'], inputs => {
    held = inputs;
    return inputs.gate === key && inputs.account === account && inputs.zone === account && inputs.deploy === credential;
  }, tty);
  assert.equal(ok, true);
  assert.deepEqual(Object.keys(held), []);
  tty.check(4);
});

for (const [name, answer] of [
  ['short', key.slice(1)], ['long', key + '0'], ['uppercase', 'A' + key.slice(1)], ['leading space', ' ' + key],
  ['non-hex', 'g' + key.slice(1)], ['second line', key + '\n' + old], ['empty', ''], ['overflow', 'x'.repeat(4097)],
]) {
  test('gate rejected before network access for ' + name, async () => {
    const tty = terminal(answer + '\r');
    let called = false;
    await assert.rejects(api.withInputs(['gate'], () => { called = true; }, tty), refused);
    assert.equal(called, false);
    tty.check();
  });
}

test('invalid private ids and credentials never reach the operation', async () => {
  for (const field of ['account', 'zone', 'rules', 'deploy']) {
    const tty = terminal(credential + ' ' + key + '\n');
    await assert.rejects(api.withInputs([field], () => true, tty), refused);
    tty.check();
  }
});

test('pipes, existing raw mode and debugging refuse input', async () => {
  for (const [side, patch] of [['input', { isTTY: false }], ['output', { isTTY: false }], ['input', { isRaw: true }]]) {
    const tty = terminal(key + '\n');
    Object.assign(tty[side], patch);
    await assert.rejects(api.withInputs(['gate'], () => true, tty), refused);
    assert.equal(tty.output.text, '');
  }
  for (const name of ['DEBUG', 'PWDEBUG', 'NODE_OPTIONS', 'NODE_DEBUG', 'SSLKEYLOGFILE', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
    assert.throws(() => api.assertPrivate({ [name]: old }, []), refused);
  }
  assert.throws(() => api.assertPrivate({}, ['--inspect']), refused);
  api.assertPrivate({}, []);
});

for (const [name, interrupt] of [
  ['cancel', '\x03'], ['EOF', input => input.emit('end')], ['error', input => input.emit('error', { detail: key })],
  ['timeout', undefined], ['signal', () => process.emit('SIGINT')],
]) {
  test('restores the terminal on ' + name, async () => {
    const tty = terminal(interrupt);
    const before = process.listenerCount('SIGINT');
    await assert.rejects(api.operation(signal => api.withInputs(['gate'], () => true, { ...tty, timeout: 30, signal })), refused);
    tty.check();
    assert.equal(process.listenerCount('SIGINT'), before);
  });
}

test('exceptions lose their payload and release temporary input on both paths', async () => {
  const tty = terminal(key + '\r');
  let held;
  await assert.rejects(api.withInputs(['gate'], inputs => {
    held = inputs;
    throw { body: key, message: old, cause: credential };
  }, tty), refused);
  tty.check();
  assert.equal(Object.keys(held).length, 0);
});

test('wire evidence preserves order and duplicates, withholds unapproved names, values and bodies', () => {
  const report = api.headerEvidence([
    'cache-control', 'no-store', 'Cache-Control', old, 'Location', '/privacy/',
    'Location', '/?signed=' + key, 'Set-Cookie', credential, 'X-' + old, key,
    'X-Robots-Tag', 'noindex', 'CF-Cache-Status', 'HIT', 'Age', '0',
  ], ['/privacy/']);
  assert.ok(clean(report));
  assert.deepEqual(report.fields, [
    ['cache-control', 'no-store'], ['Cache-Control', '[withheld]'], ['Location', '/privacy/'],
    ['Location', '[withheld]'], ['Set-Cookie', '[withheld]'], ['[withheld]', '[withheld]'],
    ['X-Robots-Tag', 'noindex'], ['CF-Cache-Status', 'HIT'], ['Age', '0'],
  ]);
  assert.equal(report.withheld, 4);
  assert.equal(report.counts['Content-Type'], 0);
  assert.equal(report.counts.Location, 2);
  assert.throws(() => api.headerEvidence(['Location']), refused);
  assert.throws(() => api.headerEvidence(['Location', '/' + old], ['/' + old]), refused);
});

test('report fields accept only public observations, even when rule text and ids reflect earlier inputs', () => {
  const sha = '7'.repeat(40);
  const version = '12345678-1234-1234-1234-123456789abc';
  const row = { sha, version, count: 1, status: 404, ok: true, mode: 'opt-in' };
  assert.deepEqual(api.evidence(row), row);
  for (const item of [
    { sha: key }, { version: old }, { version: version + credential }, { version: account }, { count: key },
    { status: 700 }, { ok: key }, { mode: old }, { body: old }, { expression: 'any(' + key + ')' },
    { [old]: true }, { error: { message: key } }, { id: account }, { location: '/?s=' + credential },
  ]) assert.throws(() => api.evidence(item), refused);
});

test('exact HTTPS authority, no inherited gate field, no reflected request data', () => {
  const headers = { 'x-IronAFs-staging': old, 'X-IRONAFS-STAGING': old, Accept: '*/*' };
  const result = api.gateHeaders({ url: staging + '/', headers }, key);
  assert.ok(result.length === 2 && result[1].name === 'X-IronAFS-Staging' && result[1].value === key);
  const other = 'https://second.invalid';
  const unkeyed = api.gateHeaders({ url: other + '/', headers }, key, [other]);
  assert.ok(clean(unkeyed));
  assert.deepEqual(unkeyed, [{ name: 'Accept', value: '*/*' }]);
  for (const patch of [
    { url: staging + ':444/' }, { url: staging + '.invalid/' }, { url: 'https://a@staging.ironafs.org/' },
    { url: 'http://staging.ironafs.org/' }, { url: 'garbage' }, { url: staging + '/?' + key },
    { url: other + '/?' + old }, { body: key }, { headers: { Cookie: old } }, { headers: { [key]: '1' } },
    { url: other + '/%25' + key.charCodeAt(0).toString(16) + key.slice(1) }, { headers: { foo: 'a\r\nb' } },
  ]) assert.throws(() => api.gateHeaders({ url: staging + '/', headers, ...patch }, key, [other]), refused);
  assert.throws(() => api.gateHeaders({ url: staging + '/', headers }, 'x'), refused);
});

test('a real redirect never carries a gate to a secondary server', async t => {
  let secondary = 0;
  const other = await server(t, (_, response) => { secondary++; response.end(); });
  let received = false;
  const origin = await server(t, (request, response) => {
    received = request.headers['x-ironafs-staging'] === key;
    response.writeHead(302, { Location: other + '/' + old }).end(key);
  });
  await api.withReply(origin + '/', { gate: key, origin }, reply => {
    assert.equal(reply.status, 302);
    assert.ok(clean(api.headerEvidence(reply.rawHeaders)));
  });
  assert.ok(received);
  assert.equal(secondary, 0);
});

function directory(t) {
  mkdirSync(join(root, 'scratch'), { recursive: true });
  const path = mkdtempSync(join(root, 'scratch/private-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const digest = value => createHash('sha256').update(value).digest('base64url');
for (const [role, inputs, names] of [
  ['checker', { gate: key }, ['STAGING_GATE_KEY']],
  ['rules', { rules: credential, gate: key }, ['CLOUDFLARE_ZONE_RULES_TOKEN', 'STAGING_GATE_KEY']],
  ['rules', { rules: credential }, ['CLOUDFLARE_ZONE_RULES_TOKEN']],
  ['wrangler', { deploy: credential, account }, ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']],
  ['dry', {}, []], ['public', {}, []],
]) {
  test('child isolation for ' + role + ' with ' + names.length + ' inputs', async t => {
    const cwd = directory(t);
    const script = join(cwd, 'probe.mjs');
    writeFileSync(script, [
      "import { createHash } from 'node:crypto';",
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.HOME + '/state', 'transient');",
      "const hash = value => createHash('sha256').update(value).digest('base64url');",
      "const names = Object.keys(process.env).filter(n => process.platform !== 'darwin' || n !== '__CF_USER_TEXT_ENCODING').sort();",
      "console.log(JSON.stringify({names, args: process.argv.slice(2).map(hash),",
      "  metrics: process.env.WRANGLER_SEND_METRICS, values: names.map(n => hash(process.env[n]))}));",
    ].join('\n'));
    const args = [script, ...(role === 'checker' ? [staging, '--staging'] : ['verify'])];
    let held;
    const result = await api.child({ role, args, cwd, inputs, temp: cwd }, ({ code, stdout }) => {
      held = stdout;
      assert.equal(code, 0);
      return JSON.parse(stdout);
    });
    assert.ok(clean(result));
    assert.deepEqual(result.args, args.slice(1).map(digest));
    const metrics = ['wrangler', 'dry'].includes(role);
    assert.deepEqual(result.names, ['PATH', 'HOME', ...names, ...(metrics ? ['WRANGLER_SEND_METRICS'] : [])].sort());
    assert.equal(result.metrics, metrics ? 'false' : undefined);
    for (const [i, value] of Object.values(inputs).entries()) assert.equal(result.values[result.names.indexOf(names[i])], digest(value));
    assert.ok(held.every(byte => byte === 0));
    assert.deepEqual(readdirSync(cwd), ['probe.mjs']);
  });
}

test('child refuses mixed roles, invalid inputs, unapproved origins and secrets in arguments before spawn', async t => {
  const cwd = directory(t);
  const script = join(cwd, 'probe.mjs');
  writeFileSync(script, "import { writeFileSync } from 'node:fs'; writeFileSync('ran', 'x')");
  for (const [role, inputs, arg] of [
    ['checker', { gate: key }, staging + '.invalid'], ['checker', { gate: key }, 'http://staging.ironafs.org'],
    ['rules', { rules: credential }, credential], ['public', {}, old], ['checker', { gate: old.slice(1) }, staging],
    ['wrangler', { deploy: credential, account, gate: key }, 'deploy'], ['public', { gate: key }, 'build'],
    ['dry', { deploy: credential }, 'deploy'], ['public', {}, '--inspect'], ['rules', { rules: credential }, '--trace-warnings'],
  ]) {
    await assert.rejects(api.child({ role, args: [script, arg], inputs, cwd, temp: cwd }, () => true), refused);
  }
  assert.equal(existsSync(join(cwd, 'ran')), false);
});

for (const mode of ['error', 'timeout', 'interrupt', 'exception', 'overflow']) {
  test('child ' + mode + ' suppresses output and removes the disposable home', async t => {
    const cwd = directory(t);
    const script = join(cwd, 'probe.mjs');
    writeFileSync(script, [
      "const reflected = process.env.STAGING_GATE_KEY;",
      "process.stdout.write(reflected); process.stderr.write(reflected);",
      mode === 'error' ? 'process.exitCode = 7;' :
        mode === 'overflow' ? "process.stdout.write('x'.repeat(2000000));" :
        mode === 'exception' ? '' : 'setInterval(() => {}, 1000);',
    ].join('\n'));
    const cancel = new AbortController();
    if (mode === 'interrupt') setTimeout(() => cancel.abort(), 100);
    const run = api.child({ role: 'checker', args: [script, staging, '--staging'], cwd, inputs: { gate: key },
      temp: cwd, timeout: 500, signal: cancel.signal }, ({ code, stdout }) => {
      if (mode === 'exception') throw { message: stdout.toString(), body: old };
      return { code };
    });
    if (mode === 'error') assert.deepEqual(await run, { code: 7 });
    else await assert.rejects(run, refused);
    assert.deepEqual(readdirSync(cwd), ['probe.mjs']);
  });
}

test('the checker requires a gate or an explicit keyless selection and rejects raw parser results', async t => {
  const cwd = directory(t);
  const script = join(cwd, 'probe.mjs');
  writeFileSync(script, "process.stdout.write(process.env.STAGING_GATE_KEY ?? 'empty')");
  const options = { role: 'checker', args: [script, staging, '--staging'], temp: cwd, cwd };
  await assert.rejects(api.child(options, () => true), refused);
  const noGate = { ...options, keyless: true };
  assert.ok(await api.child(noGate, ({ stdout }) => stdout.toString() === 'empty'));
  await assert.rejects(api.child({ ...noGate, inputs: { gate: key } }, () => true), refused);
  await assert.rejects(api.child({ ...options, inputs: { gate: key } }, ({ stdout }) => ({ report: stdout.toString() })), refused);
  assert.deepEqual(readdirSync(cwd), ['probe.mjs']);
});

test('executable arguments and nested outputs cannot carry a reflected gate', async t => {
  const cwd = directory(t);
  const script = join(cwd, 'probe.mjs');
  writeFileSync(script, "process.stdout.write('ready')");
  await assert.rejects(api.child({ role: 'public', cwd, temp: cwd, args: [script] }, () => ({ report: [old] })), refused);
  await assert.rejects(api.child({ role: 'public', cwd, temp: cwd, args: [script] }, () => ({ [key]: true })), refused);
});

test('private output is suppressed even when a child and parser both fail', async t => {
  const cwd = directory(t);
  const script = join(cwd, 'probe.mjs');
  writeFileSync(script, [
    "process.stdout.write(process.env.STAGING_GATE_KEY);",
    "process.stderr.write(process.env.STAGING_GATE_KEY);",
    "process.exitCode = 1;",
  ].join('\n'));
  const source = [
    "import { child } from './tools/a3/private.mjs';",
    "import { randomBytes } from 'node:crypto';",
    "const [cwd, script] = process.argv.slice(1);",
    "const inputs = { gate: randomBytes(32).toString('hex') };",
    "const args = [script, 'https://staging.ironafs.org', '--staging'];",
    "let parsed = false;",
    "try { await child({ role: 'checker', args, inputs, cwd, temp: cwd }, ({ code, stdout }) => {",
    "  parsed = code === 1 && stdout.toString() === inputs.gate;",
    "  throw { message: inputs.gate };",
    "}); } catch (error) { if (parsed && error.message === 'Private operation stopped') process.exitCode = 7; }",
  ].join('\n');
  const result = await command(process.execPath, ['--input-type=module', '-e', source, cwd, script],
    { cwd: root, env: { PATH: process.env.PATH } });
  assert.equal(result.code, 7);
  assert.ok(!result.stdout && !result.stderr);
  assert.deepEqual(readdirSync(cwd), ['probe.mjs']);
});

test('inherited properties and private bytes cannot escape the child boundary', async t => {
  const cwd = directory(t);
  const script = join(cwd, 'probe.mjs');
  writeFileSync(script, "process.stdout.write('ready')");
  const options = { role: 'public', args: [script], cwd, temp: cwd };
  await assert.rejects(api.child({ ...options, inputs: Object.create({ gate: key }) }, () => true), refused);
  await assert.rejects(api.child(options, () => ({ bytes: Buffer.from(old) })), refused);
  assert.deepEqual(readdirSync(cwd), ['probe.mjs']);
});

test('truncated inputs and a terminal that fails to enter raw mode cannot expose the prompt', async () => {
  const tty = terminal(key.slice(0, 12));
  await assert.rejects(api.withInputs(['gate'], () => true, { ...tty, timeout: 30 }), refused);
  tty.check();
  const broken = terminal(key + '\r');
  broken.input.setRawMode = () => {};
  await assert.rejects(api.withInputs(['gate'], () => true, broken), refused);
  assert.ok(!broken.output.text.trim());
});

test('debugging or inherited browser flags stop private operation setup', () => {
  for (const name of ['PW_CHROMIUM_ATTACH_TO_OTHER', 'PLAYWRIGHT_CHROMIUM_USE_HEADLESS_NEW',
    'NODE_REDIRECT_WARNINGS', 'NODE_DEBUG_NATIVE', 'NODE_V8_COVERAGE', 'NODE_USE_ENV_PROXY']) {
    assert.throws(() => api.assertPrivate({ [name]: '1' }, []), refused);
  }
});
