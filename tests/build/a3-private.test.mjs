import assert from 'node:assert/strict';
import processes from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { join, relative } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { command, root, server, temp } from '../fixtures/deploy.mjs';
import * as api from '../../tools/a3/private.mjs';

const key = randomBytes(32).toString('hex');
const old = randomBytes(32).toString('hex');
const account = randomBytes(16).toString('hex');
const credential = randomBytes(30).toString('base64url');
const staging = 'https://staging.ironafs.org';
const clean = value => [key, old, account, credential].every(secret => !inspect(value, { depth: null }).includes(secret));
const refused = error => clean(error) && error.message === 'Private operation stopped';

// The Node test runner adds its own flags. Model a plain invocation in
// this test process and supply unexpected flags only in the refusal test.
const runnerArgs = process.execArgv;
test.before(() => { process.execArgv = []; });
test.after(() => { process.execArgv = runnerArgs; });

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

test('private input accepts one trailing line ending across chunk boundaries', async () => {
  for (const parts of [[key + '\n'], [key + '\r\n'], [key, '\r\n'], [key + '\r', '\n'], [key, '\n']]) {
    const chunks = parts.map(part => Buffer.from(part));
    const tty = terminal(input => {
      for (const chunk of chunks) input.emit('data', chunk);
    });
    assert.ok(await api.withInputs(['gate'], inputs => inputs.gate === key, tty));
    assert.ok(chunks.every(chunk => chunk.every(byte => byte === 0)));
    tty.check();
  }
});

test('private input refuses controls and extra data after a line ending', async () => {
  for (const parts of [['\t\n'], ['\r\nx'], ['\n\n'], ['\r\r\n'], ['\r', '\nx'], ['\n', 'x']]) {
    const tty = terminal(input => {
      input.emit('data', Buffer.from(key));
      for (const part of parts) input.emit('data', Buffer.from(part));
    });
    await assert.rejects(api.withInputs(['gate'], () => true, tty), refused);
    tty.check();
  }
});

for (const [name, field, value, result] of [
  ['current gate', 'gate', key, inputs => inputs.gate],
  ['old gate', 'gate', key, () => ({ nested: [old] })],
  ['account', 'account', account, inputs => ({ id: inputs.account })],
  ['zone', 'zone', account, inputs => ({ [inputs.zone]: true })],
  ['deploy', 'deploy', credential, inputs => [inputs.deploy]],
  ['rules', 'rules', credential, inputs => inputs.rules],
  ['buffer', 'gate', key, () => Buffer.from('bytes')],
  ['input object', 'account', account, inputs => inputs],
]) {
  test('withInputs rejects ' + name + ' in a result', async () => {
    const tty = terminal(value + '\r');
    let called = false;
    await assert.rejects(api.withInputs([field], inputs => {
      called = true;
      return result(inputs);
    }, tty), refused);
    assert.ok(called);
    tty.check();
  });
}

test('withInputs permits the public confirmation word', async () => {
  const tty = terminal('continue\r');
  assert.equal(await api.withInputs(['confirm'], inputs => inputs.confirm, tty), 'continue');
  tty.check();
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

test('withReply refuses unapproved URLs before dispatch and wipes received chunks', async t => {
  // Keep both transports offline even if a broken guard admits an external URL.
  const chunks = [];
  const request = () => {
    const req = new EventEmitter();
    const chunk = Buffer.from('ok');
    chunks.push(chunk);
    req.end = () => {
      req.emit('response', Object.assign([chunk], { statusCode: 200, complete: true, rawHeaders: [] }));
      req.emit('close');
    };
    return req;
  };
  t.mock.method(http, 'request', request);
  t.mock.method(https, 'request', request);
  syncBuiltinESMExports();
  try {
    const other = 'https://second.invalid';
    const ws = 'ws://127.0.0.1';
    for (const [address, origin] of [
      [other], [other, other], [staging + '.invalid'], [staging + ':8443'],
      ['https://user@staging.ironafs.org'], ['https://:pass@staging.ironafs.org'],
      [staging + '/#section'], ['http://staging.ironafs.org'], [ws, ws],
    ]) {
      await assert.rejects(api.withReply(address, { gate: key, origin }, () => true), refused);
      assert.equal(chunks.length, 0);
    }
    for (const origin of ['http://127.0.0.1', 'https://127.0.0.1']) {
      assert.ok(await api.withReply(origin, { gate: key, origin }, ({ body }) => body.toString() === 'ok'));
    }
    assert.equal(chunks.length, 2);
    assert.ok(chunks.every(chunk => chunk.every(byte => byte === 0)));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const result of ['safe', 'current', 'old', 'buffer', 'exception']) {
  test('withReply filters the result and wipes the body for ' + result, async t => {
    const origin = await server(t, (_, response) => response.end(key));
    let held;
    let matched = false;
    const reply = api.withReply(origin, { gate: key, origin }, ({ body }) => {
      held = body;
      matched = body.toString() === key;
      if (result === 'current') return { value: body.toString() };
      if (result === 'old') return { value: [old] };
      if (result === 'buffer') return body;
      if (result === 'exception') throw { message: key, cause: old };
      return { size: body.length };
    });
    if (result === 'safe') assert.deepEqual(await reply, { size: 64 });
    else assert.ok(await reply.then(() => false, refused));
    assert.ok(matched && held.every(byte => byte === 0));
  });
}

function probe(t) {
  const cwd = temp(t);
  const script = join(cwd, 'probe.mjs');
  writeFileSync(script, "import { writeFileSync } from 'node:fs'; writeFileSync(new URL('ran', import.meta.url), 'x')");
  return { cwd, script };
}

for (const name of ['withInputs', 'withReply', 'child']) {
  test(name + ' refuses unexpected Node flags before use', async t => {
    const { cwd, script } = probe(t);
    const tty = terminal(key + '\r');
    let requests = 0;
    const origin = await server(t, (_, response) => { requests++; response.end(); });
    const run = {
      withInputs: () => api.withInputs(['gate'], () => true, tty),
      withReply: () => api.withReply(origin, { gate: key, origin }, () => true),
      child: () => api.child({ role: 'public', args: [script], cwd, temp: cwd }, () => true),
    };
    process.execArgv.push('--trace-warnings');
    try { await assert.rejects(run[name](), refused); }
    finally { process.execArgv.pop(); }
    assert.equal(tty.output.text, '');
    assert.equal(requests, 0);
    assert.equal(existsSync(join(cwd, 'ran')), false);
  });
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
    const cwd = temp(t);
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
    assert.deepEqual(result.names, ['PATH', 'HOME', 'TMPDIR', ...names, ...(metrics ? ['WRANGLER_SEND_METRICS'] : [])].sort());
    assert.equal(result.values[result.names.indexOf('TMPDIR')], result.values[result.names.indexOf('HOME')]);
    assert.equal(result.metrics, metrics ? 'false' : undefined);
    for (const [i, value] of Object.values(inputs).entries()) assert.equal(result.values[result.names.indexOf(names[i])], digest(value));
    assert.ok(held.every(byte => byte === 0));
    assert.deepEqual(readdirSync(cwd), ['probe.mjs']);
  });
}

for (const [reason, args, gate = key, keyless = false] of [
  ['lookalike', [staging + '.invalid', '--staging']],
  ['downgrade', ['http://staging.ironafs.org', '--staging']],
  ['malformed gate', [staging, '--staging'], old.slice(1)],
  ['--connect', [staging, '--staging', '--connect', '127.0.0.1:443']],
  ['--local', [staging, '--staging', '--local']],
  ['missing --staging', [staging]],
  ['keyless --header-env', [staging, '--staging', '--header-env', 'STAGING_GATE_KEY'], null, true],
]) {
  test('checker refuses ' + reason + ' before spawn', async t => {
    const { cwd, script } = probe(t);
    await assert.rejects(api.child({ role: 'checker', args: [script, ...args], cwd, temp: cwd,
      inputs: keyless ? {} : { gate }, keyless }, () => true), refused);
    assert.equal(existsSync(join(cwd, 'ran')), false);
  });
}

for (const option of ['-r', '-e', '-p', '--print', '--import', '--import=node:path',
  '--experimental-loader', '--loader', '--use-openssl-ca']) {
  test('child refuses the Node option ' + option + ' before spawn', async t => {
    const { cwd, script } = probe(t);
    await assert.rejects(api.child({ role: 'public', args: [script, option], cwd, temp: cwd }, () => true), refused);
    assert.equal(existsSync(join(cwd, 'ran')), false);
  });
}

for (const [role, inputs] of [
  ['checker', { gate: key }], ['rules', { rules: credential }], ['wrangler', { deploy: credential, account }],
  ['dry', {}], ['public', {}],
]) {
  test(role + ' requires an absolute script path first', async t => {
    const { cwd: dir, script } = probe(t);
    const cwd = process.cwd();
    const args = [relative(cwd, script), ...(role === 'checker' ? [staging, '--staging'] : [])];
    await assert.rejects(api.child({ role, inputs, args, cwd, temp: dir }, () => true), refused);
    assert.equal(existsSync(join(dir, 'ran')), false);
  });
}

for (const kind of ['leading option', 'directory', 'symlink', 'missing file']) {
  test('child refuses a ' + kind + ' in place of the script', async t => {
    const { cwd, script } = probe(t);
    const link = join(cwd, 'link.mjs');
    if (kind === 'symlink') symlinkSync(script, link);
    const args = {
      'leading option': ['--no-warnings', script], directory: [cwd], symlink: [link], 'missing file': [join(cwd, 'missing.mjs')],
    };
    await assert.rejects(api.child({ role: 'public', args: args[kind], cwd, temp: cwd }, () => true), refused);
    assert.equal(existsSync(join(cwd, 'ran')), false);
  });
}

test('child refuses mixed roles, invalid inputs and secrets in arguments before spawn', async t => {
  const { cwd, script } = probe(t);
  for (const [role, inputs, arg] of [
    ['rules', { rules: credential }, credential], ['public', {}, old],
    ['wrangler', { deploy: credential, account, gate: key }, 'deploy'], ['public', { gate: key }, 'build'],
    ['dry', { deploy: credential }, 'deploy'], ['public', {}, '--inspect'], ['rules', { rules: credential }, '--trace-warnings'],
  ]) {
    await assert.rejects(api.child({ role, args: [script, arg], inputs, cwd, temp: cwd }, () => true), refused);
  }
  assert.equal(existsSync(join(cwd, 'ran')), false);
});

for (const mode of ['error', 'timeout', 'interrupt', 'exception', 'overflow']) {
  test('child ' + mode + ' suppresses output and removes the disposable home', async t => {
    const cwd = temp(t);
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
  const cwd = temp(t);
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
  const cwd = temp(t);
  const script = join(cwd, 'probe.mjs');
  writeFileSync(script, "process.stdout.write('ready')");
  await assert.rejects(api.child({ role: 'public', cwd, temp: cwd, args: [script] }, () => ({ report: [old] })), refused);
  await assert.rejects(api.child({ role: 'public', cwd, temp: cwd, args: [script] }, () => ({ [key]: true })), refused);
});

const id = 'a' + account.slice(1);
const encoded = value => '%' + value.charCodeAt(0).toString(16) + value.slice(1);
for (const [name, reflected] of [
  ['uppercase id', id.toUpperCase()],
  ['encoded uppercase id', encoded(id.toUpperCase())],
  ['encoded credential', encoded(credential)],
  ['twice encoded credential', encodeURIComponent(encoded(credential))],
]) {
  test('child rejects a reflected ' + name + ' in parsed output', async t => {
    const cwd = temp(t);
    const script = join(cwd, 'probe.mjs');
    writeFileSync(script, "process.stdout.write('ready')");
    let parsed = false;
    const inputs = { account: id, deploy: credential };
    await assert.rejects(api.child({ role: 'wrangler', args: [script], inputs, cwd, temp: cwd }, () => {
      parsed = true;
      return { nested: ['prefix ' + reflected] };
    }), refused);
    assert.ok(parsed);
  });
}

test('private output is suppressed even when a child and parser both fail', async t => {
  const cwd = temp(t);
  const script = join(cwd, 'probe.mjs');
  writeFileSync(script, [
    "process.stdout.write(process.env.STAGING_GATE_KEY);",
    "process.stderr.write(process.env.STAGING_GATE_KEY);",
    "process.exitCode = 1;",
  ].join('\n'));
  const source = [
    `import { child } from ${JSON.stringify(import.meta.resolve('../../tools/a3/private.mjs'))};`,
    "import { randomBytes } from 'node:crypto';",
    "const [cwd, script] = process.argv.slice(2);",
    "const inputs = { gate: randomBytes(32).toString('hex') };",
    "const args = [script, 'https://staging.ironafs.org', '--staging'];",
    "let parsed = false;",
    "try { await child({ role: 'checker', args, inputs, cwd, temp: cwd }, ({ code, stdout }) => {",
    "  parsed = code === 1 && stdout.toString() === inputs.gate;",
    "  throw { message: inputs.gate };",
    "}); } catch (error) { if (parsed && error.message === 'Private operation stopped') process.exitCode = 7; }",
  ].join('\n');
  const runner = join(cwd, 'run.mjs');
  writeFileSync(runner, source);
  const result = await command(process.execPath, [runner, cwd, script], { cwd: root, env: {} });
  assert.equal(result.code, 7);
  assert.ok(!result.stdout && !result.stderr);
  assert.deepEqual(readdirSync(cwd).sort(), ['probe.mjs', 'run.mjs']);
});

test('inherited properties and private bytes cannot escape the child boundary', async t => {
  const cwd = temp(t);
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

for (const name of ['SELENIUM_REMOTE_URL', 'SELENIUM_REMOTE_HEADERS', 'SELENIUM_REMOTE_CAPABILITIES']) {
  test('private operation refuses ' + name, () => {
    assert.throws(() => api.assertPrivate({ [name]: '1' }, []), refused);
  });
}

function intercept(t, modules, method, replacement) {
  for (const module of modules) t.mock.method(module, method, replacement);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

const loopback = 'http://127.0.0.1:8080';
for (const [reason, path, patch] of [
  ['non-loopback fixture', '/', { fixture: 'http://other.invalid:8080' }],
  ['fixture with a path', '/', { fixture: loopback + '/other' }],
  ['unsupported method', '/', { method: 'DELETE' }],
  ['normalized path', '/page/./other', {}],
  ['encoded path', '/page%2f', {}],
  ['double slash', '//other', {}],
  ['double dot', '/a..b', {}],
  ['disallowed header', '/', { extra: { Cookie: 'test' } }],
  ['header control character', '/', { extra: { Accept: 'bad\nvalue' } }],
  ['reflected header', '/', { extra: { Accept: old } }],
  ['gate in keyless mode', '/', { keyless: true }],
]) test('probeReply refuses ' + reason + ' before dispatch', async t => {
  let dispatched = false;
  intercept(t, [http, https], 'request', () => {
    dispatched = true;
    throw new Error('Unexpected request');
  });
  const options = { fixture: loopback, method: 'GET', gate: key, ...patch };
  await assert.rejects(api.probeReply(path, options, () => true), refused);
  assert.equal(dispatched, false);
});

test('probeReply rejects raw trailers before handing off a response', async t => {
  const fixture = await server(t, (_, response) => {
    response.writeHead(200, { Trailer: 'X-Test', 'Transfer-Encoding': 'chunked' });
    response.write('body');
    response.addTrailers({ 'X-Test': 'late' });
    response.end();
  });
  let used = false;
  await assert.rejects(api.probeReply('/', { fixture, method: 'GET', keyless: true }, () => { used = true; }), refused);
  assert.equal(used, false);
});

for (const outcome of ['at limit', 'consumer failure', 'one byte over']) {
  test('wireHead enforces 1 MiB and wipes buffers (' + outcome + ')', async t => {
    const header = Buffer.from('HTTP/1.1 200 OK\r\n\r\n');
    const chunks = [header, Buffer.alloc(1024 * 1024 - header.length, 1)];
    if (outcome === 'one byte over') chunks.push(Buffer.from('x'));
    intercept(t, [net], 'connect', () => Object.assign(new EventEmitter(), {
      readableEnded: true, destroy() {},
      async *[Symbol.asyncIterator]() { yield* chunks; },
    }));
    let held;
    const reply = api.probeReply('/', { fixture: loopback, method: 'HEAD', keyless: true }, ({ body }) => {
      held = body;
      if (outcome === 'consumer failure') throw new Error('Stopped');
      return body.length;
    });
    if (outcome === 'at limit') assert.equal(await reply, chunks[1].length);
    else await assert.rejects(reply, refused);
    if (outcome === 'one byte over') assert.equal(held, undefined);
    else assert.ok(held?.length && held.every(byte => byte === 0));
    assert.ok(chunks.every(chunk => chunk.every(byte => byte === 0)));
  });
}

test('fixture child refuses unapproved Git executables, verbs, flags and paths before spawn', async t => {
  const cwd = temp(t);
  const git = '/usr/bin/git';
  const sha = 'a'.repeat(40);
  const worktree = join(cwd, 'scratch/a3/rate');
  let spawned = false;
  intercept(t, [processes], 'spawn', () => {
    spawned = true;
    throw new Error('Unexpected child');
  });
  for (const [reason, args, command = git, first = git] of [
    ['executable', ['add', '--', 'worker/index.mjs'], process.execPath, process.execPath],
    ['first argument', ['add', '--', 'worker/index.mjs'], git, process.execPath],
    ['verb', ['status']],
    ['worktree flag', ['worktree', 'add', '-B', 'a3-rate', worktree, sha]],
    ['worktree branch', ['worktree', 'add', '-b', 'a3-marker', worktree, sha]],
    ['worktree path', ['worktree', 'add', '-b', 'a3-rate', cwd, sha]],
    ['worktree revision', ['worktree', 'add', '-b', 'a3-rate', worktree, 'HEAD']],
    ['add flag', ['add', '-f', 'worker/index.mjs']],
    ['extra add path', ['add', '--', 'worker/index.mjs', 'wrangler.jsonc']],
    ['fixture filename', ['add', '--', 'public/a3-short.txt']],
    ['rev-list count', ['rev-list', '--parents', '--max-count=2', 'HEAD']],
    ['diff flag', ['diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', sha, sha, '--']],
    ['diff revision', ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', sha, 'HEAD', '--']],
    ['ls-tree path', ['ls-tree', '-z', sha, '--', 'worker/other.mjs']],
    ['ls-tree flag', ['ls-tree', '--long', sha, '--', 'worker/index.mjs']],
    ['log path', ['log', '-1', '--format=%(trailers:key=Assisted-by)', '--', 'tools/a3/private.mjs']],
  ]) {
    await assert.rejects(api.child({ role: 'fixture', cwd, command, args: [first, ...args] }, () => true), refused, reason);
    assert.equal(spawned, false, reason);
  }
});
