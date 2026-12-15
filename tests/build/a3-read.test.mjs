import assert from 'node:assert/strict';
import https from 'node:https';
import test from 'node:test';
import * as privateApi from '../../tools/a3/private.mjs';
import { readCommand, readSession, submitRoutes } from '../../tools/a3/read.mjs';
import { refused, sessionTests, terminal } from '../fixtures/a3.mjs';
import { dry, fixture, nextVersion, other, route, routes, script, version } from '../fixtures/a3-read.mjs';
import { sha } from '../fixtures/deploy.mjs';

sessionTests('read', readSession, submitRoutes);

const secondPage = routes + '?page=2';
const deployments = script + '/deployments';
const metadata = script + '/versions/' + version;
const content = script + '/content';

test('each client prompts privately and uses authenticated GETs only for the fixed endpoints', async t => {
  const { run, state, calls, messages } = await fixture(t);
  state.routes.push(route);
  state.size = 1;
  assert.deepEqual(await run('routes', 'present'), { count: 2, installed: true, delta: 0 });
  state.read += '-active';
  assert.deepEqual(await run('active'), { version, sha, percentage: 100 });
  state.read += '-bundle';
  assert.deepEqual(await run('bundle'), { version, sha, percentage: 100, modules: dry.modules });
  assert.deepEqual(calls, [routes, secondPage, routes, secondPage, deployments, metadata,
    deployments, metadata, content, deployments, metadata]);
  assert.deepEqual(messages, [{ mode: 'present', routes: [other, route] }]);
});

test('private transport refuses other origins and paths before dispatch and filters reflected results', async t => {
  const { calls, state } = await fixture(t);
  const get = (path, use = () => true) => privateApi.readGet(path, { read: state.read }, use);
  for (const path of ['https://second.invalid/', '//second.invalid/', 'http://api.cloudflare.com' + deployments,
    '@second.invalid' + deployments, routes + '/', routes + '?extra=value', routes + '?page=', routes + '?page=0',
    routes + '?page=01', secondPage + '&extra=value', script + '/settings', script + '/versions/' + version + '/..']) {
    await assert.rejects(get(path), refused);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(get(deployments, () => ({ nested: [state.read] })), refused);
  assert.deepEqual(calls, [deployments]);
});

for (const [fault, read] of [
  ['missing value', undefined],
  ['non-string', 1234567],
  ['overlong value', 'x'.repeat(4097)],
  ['CRLF', 'invalid\r\nvalue'],
  ['whitespace', 'invalid value'],
  ['printable non-bearer characters', 'invalid:value!'],
  ['gate key', 'a'.repeat(64)],
]) {
  test('readGet refuses ' + fault + ' before dispatch', async t => {
    await fixture(t);
    await assert.rejects(privateApi.readGet(deployments, { read }, () => true), refused);
    assert.equal(https.request.mock.callCount(), 0);
  });
}

test('readGet refuses an aborted signal before dispatch', async t => {
  const { state } = await fixture(t);
  const options = { read: state.read, signal: AbortSignal.abort() };
  await assert.rejects(privateApi.readGet(deployments, options, () => true), refused);
  assert.equal(https.request.mock.callCount(), 0);
});

test('readGet rejects a chunked response with trailers', async t => {
  const { state, calls } = await fixture(t);
  state.respond = (_, reply) => {
    reply.writeHead(200, { 'Transfer-Encoding': 'chunked', Trailer: 'X-Extra' });
    reply.write('{}');
    reply.addTrailers({ 'X-Extra': 'extra' });
    return reply.end();
  };
  await assert.rejects(privateApi.readGet(deployments, { read: state.read }, () => true), refused);
  assert.deepEqual(calls, [deployments]);
});

for (const verb of ['routes', 'active', 'bundle']) {
  test(verb + ' refuses an absent, empty or malformed read token without fallback', async t => {
    const { run, calls, state } = await fixture(t);
    for (state.read of [undefined, '', 'invalid input', 'a'.repeat(64)]) {
      await assert.rejects(run(verb, 'empty'), refused);
      assert.match(state.output, /read token.*required/i);
    }
    assert.equal(calls.length, 0);
  });
}

for (const [verb, path, expected] of [
  ['routes', routes, [routes]],
  ['active', deployments, [deployments]],
  ['active', metadata, [deployments, metadata]],
  ['bundle', content, [deployments, metadata, content]],
]) {
  for (const status of [401, 403]) {
    test(verb + ' stops on ' + status + ' at ' + path.split('/').at(-1) + ' without echo or fallback', async t => {
      const { run, state, calls, messages } = await fixture(t);
      state.respond = (url, reply) => {
        if (url !== path) return;
        reply.statusCode = status;
        // A valid success body must not override the HTTP denial.
        reply.setHeader('X-Error', 'Rejected ' + state.read);
      };
      await assert.rejects(run(verb, 'empty'), refused);
      assert.match(state.output, /read token.*(expired|refused|rejected)/i);
      assert.deepEqual(calls, expected);
      assert.equal(messages.length, 0);
    });
  }
}

test('an expired token reflected in an API error stays private', async t => {
  const { run, state, calls } = await fixture(t);
  state.respond = (_, reply) => reply.writeHead(401).end(JSON.stringify({
    success: false, errors: [{ message: 'Expired ' + state.read }],
  }));
  await assert.rejects(run('active'), refused);
  assert.match(state.output, /read token.*expired/i);
  assert.deepEqual(calls, [deployments]);
});

for (const location of ['https://second.invalid/', 'https://api.cloudflare.com' + deployments]) {
  test('rejects redirect to ' + new URL(location).hostname + ' without following it', async t => {
    const { run, state, calls } = await fixture(t);
    state.respond = (_, reply) => {
      reply.statusCode = 302;
      reply.setHeader('Location', location);
    };
    await assert.rejects(run('active'), refused);
    assert.deepEqual(calls, [deployments]);
  });
}

test('reflected read token cannot become a route message or a version request', async t => {
  const { run, state, calls, messages } = await fixture(t);
  state.routes = [{ ...other, script: state.read }];
  await assert.rejects(run('routes', 'empty'), refused);
  assert.equal(messages.length, 0);
  state.read = nextVersion;
  state.deployments[0].versions[0].version_id = nextVersion;
  await assert.rejects(run('active'), refused);
  assert.equal(calls.at(-1), deployments);
});

test('a reflected zone id is refused before the route message crosses IPC', async t => {
  const { state, run, calls, messages } = await fixture(t);
  const zone = routes.split('/')[4];
  state.routes = [{ ...other, id: zone }];
  await assert.rejects(run('routes', 'empty'), refused);
  assert.deepEqual(calls, [routes, routes]);
  assert.equal(messages.length, 0);
});

test('a private value in a constructed request path stops before dispatch', async t => {
  const { state, run, calls } = await fixture(t);
  state.read = '8'.repeat(32);
  await assert.rejects(run('active'), refused);
  assert.equal(calls.length, 0);
});

test('API errors on HTTP success cannot supply a route baseline', async t => {
  const { run, state, messages } = await fixture(t);
  state.page = reply => { reply.success = false; };
  await assert.rejects(run('routes', 'empty'), refused);
  state.page = reply => { reply.errors = [{ message: state.read }]; };
  await assert.rejects(run('routes', 'empty'), refused);
  assert.equal(messages.length, 0);
});

test('routes accept the documented unpaginated envelope', async t => {
  const { run, state, calls, messages } = await fixture(t);
  state.unpaginated = true;
  assert.deepEqual(await run('routes', 'empty'), { count: 1, installed: false, delta: 0 });
  assert.deepEqual(calls, [routes, routes]);
  assert.deepEqual(messages, [{ mode: 'empty', routes: [other] }]);
});

test('routes read the documented unpaginated reply twice and still enforce the zone', async t => {
  const { run, state, calls, messages } = await fixture(t);
  state.unpaginated = true;
  const example = { id: '023e105f4ecef8ad9ca31a8372d0c353', pattern: 'example.com/*', script: 'my-workers-script' };
  state.routes = [example];
  await assert.rejects(run('routes', 'empty'), refused);
  assert.match(state.output, /Route comparison failed/);
  assert.deepEqual(calls, [routes, routes]);
  assert.equal(messages.length, 0);

  state.routes = [{ ...example, pattern: other.pattern }];
  assert.deepEqual(await run('routes', 'empty'), { count: 1, installed: false, delta: 0 });
  assert.deepEqual(calls, [routes, routes, routes, routes]);
  assert.deepEqual(messages, [{ mode: 'empty', routes: state.routes }]);
});

test('routes reject a changed script on the second unpaginated read before IPC', async t => {
  const { run, state, calls, messages } = await fixture(t);
  state.unpaginated = true;
  state.page = reply => {
    if (calls.length === 2) reply.result = [{ ...other, script: 'changed' }];
  };
  await assert.rejects(run('routes', 'empty'), refused);
  assert.deepEqual(calls, [routes, routes]);
  assert.equal(messages.length, 0);
});

test('unpaginated routes reject a Link response header before IPC', async t => {
  const { run, state, calls, messages } = await fixture(t);
  state.unpaginated = true;
  state.respond = (_, reply) => { reply.setHeader('Link', '<' + secondPage + '>; rel="next"'); };
  await assert.rejects(run('routes', 'empty'), refused);
  assert.deepEqual(calls, [routes]);
  assert.equal(messages.length, 0);
});

for (const [fault, change] of [
  ['a non-array result', reply => { reply.result = other; }],
  ['duplicate ids', reply => { reply.result = [other, other]; }],
  ['a next link', reply => { reply.next = 'more'; }],
  ['an unknown top-level key', reply => { reply.has_more = false; }],
]) {
  test('unpaginated routes reject ' + fault + ' before IPC', async t => {
    const { run, state, messages } = await fixture(t);
    state.unpaginated = true;
    state.page = change;
    await assert.rejects(run('routes', 'empty'), refused);
    assert.equal(messages.length, 0);
  });
}

for (const unpaginated of [true, false]) {
  test('routes reject identical lists with pagination only on pass ' + (unpaginated ? 2 : 1), async t => {
    const { run, state, calls, messages } = await fixture(t);
    state.unpaginated = unpaginated;
    state.page = () => { state.unpaginated = !unpaginated; };
    await assert.rejects(run('routes', 'empty'), refused);
    assert.deepEqual(calls, [routes, routes]);
    assert.equal(messages.length, 0);
  });
}

const third = { ...other, id: '3'.repeat(32), pattern: 'third.ironafs.org/*' };
for (const [fault, change] of [
  ['missing pagination on page two', (reply, page) => { if (page === 2) delete reply.result_info; }],
  ['null pagination', reply => { reply.result_info = null; }],
  ['missing page number', reply => { delete reply.result_info.page; }],
  ['missing page count', reply => { delete reply.result_info.total_pages; }],
  ['truncation', reply => { reply.result_info.total_count = 4; }],
  ['skipped page', (reply, page) => { if (page === 2) reply.result_info.page = 3; }],
  ['repeated page', (reply, page) => { if (page === 2) reply.result_info.page = 1; }],
  ['duplicate id across pages', (reply, page) => { if (page === 2) reply.result[0] = { ...third, id: other.id }; }],
  ['changing total', (reply, page) => { if (page === 2) reply.result_info.total_count++; }],
  ['changing page count', (reply, page) => { if (page === 2) reply.result_info.total_pages++; }],
  ['non-integer page count', reply => { reply.result_info.total_pages = 1.5; }],
  ['missing total', reply => { delete reply.result_info.total_count; }],
  ['wrong page length', reply => { reply.result_info.count++; }],
  ['cursor', reply => { reply.result_info.cursors = { after: 'more' }; }],
  ['missing page data', (reply, page) => {
    if (page === 2) { reply.result = []; reply.result_info.count = 0; }
    reply.result_info.total_count = 2;
  }],
]) {
  test('routes reject ' + fault + ' before IPC', async t => {
    const { run, state, messages } = await fixture(t);
    state.routes = [other, third, route];
    state.size = 1;
    state.page = change;
    await assert.rejects(run('routes', 'present'), refused);
    assert.equal(messages.length, 0);
  });
}

test('a torn addition at unchanged counts cannot replace the baseline', async t => {
  const { run, state, messages, calls } = await fixture(t);
  await run('routes', 'empty');
  state.routes.push(route);
  state.size = 1;
  let pass = 0;
  state.page = (reply, page) => {
    if (page === 1) pass++;
    if (pass === 2 && page === 2) reply.result[0] = { ...route, id: third.id };
  };
  await assert.rejects(run('routes', 'add'), refused);
  assert.deepEqual(calls, [routes, routes, routes, secondPage, routes, secondPage]);
  assert.equal(messages.length, 1);
  state.routes.pop();
  assert.equal((await run('routes')).delta, 0);
});

test('two passes must agree on page count even for the same complete list', async t => {
  const { run, state, messages } = await fixture(t);
  state.routes.push(route);
  state.page = () => { state.size = 1; };
  await assert.rejects(run('routes', 'present'), refused);
  assert.equal(messages.length, 0);
});

test('the confirming pass must agree on every field even with identical route ids', async t => {
  const { run, state, messages } = await fixture(t);
  let pass = 0;
  state.page = reply => {
    if (++pass === 2) reply.result[0] = { ...other, request_limit_fail_open: true };
  };
  await assert.rejects(run('routes', 'empty'), refused);
  assert.equal(messages.length, 0);
});

test('route session binds one addition, exact equality and removal to complete receipts', async t => {
  const { run, state } = await fixture(t);
  await assert.rejects(run('routes'), refused);
  await run('routes', 'empty');
  await run('routes');
  state.routes.push(route);
  assert.equal((await run('routes', 'add')).delta, 1);
  assert.equal((await run('routes')).delta, 0);
  state.routes.pop();
  assert.equal((await run('routes', 'gone')).delta, -1);
});

for (const mode of ['empty', 'present', 'add', 'gone']) {
  test('route validation rejects staging Worker on another host in ' + mode, async t => {
    const { state, run, messages } = await fixture(t);
    if (mode === 'add') await run('routes', 'empty');
    if (mode === 'gone') {
      state.routes.push(route);
      await run('routes', 'present');
      state.routes.pop();
    }
    state.routes[0] = { ...other, script: route.script };
    if (mode === 'present' || mode === 'add') state.routes.push(route);
    const sent = messages.length;
    await assert.rejects(run('routes', mode), refused);
    assert.equal(messages.length, sent);
  });
}

for (const [fault, initial, invalid] of [
  ['wildcard', 'empty', [{ ...other, pattern: '*.ironafs.org/*' }]],
  ['null script', 'empty', [{ ...other, script: null }]],
  ['bypass', 'present', [{ ...route, script: null }]],
  ['target', 'present', [{ ...route, script: 'changed' }]],
  ['staging subpath', 'empty', [{ ...other, pattern: 'staging.ironafs.org/private/*' }]],
  ['fail open', 'present', [{ ...route, request_limit_fail_open: true }]],
  ['duplicate pattern', 'present', [route, { ...route, id: '3'.repeat(32) }]],
]) {
  for (const mode of [initial, 'add']) {
    test('route validation rejects ' + fault + ' in ' + mode, async t => {
      const { state, run, messages } = await fixture(t);
      state.routes = [];
      if (mode === 'add') await run('routes', 'empty');
      state.routes = invalid;
      const sent = messages.length;
      await assert.rejects(run('routes', mode), refused);
      // A rejected comparison would already have sent the invalid list.
      assert.equal(messages.length, sent);
    });
  }
}

for (const fault of ['replacement', 'other field', 'other route', 'lost']) {
  test('route comparison rejects ' + fault, async t => {
    const { state, run, session } = await fixture(t);
    state.routes.push({ ...route });
    await run('routes', 'present');
    const current = state.routes[1];
    if (fault === 'replacement') current.id = '3'.repeat(32);
    if (fault === 'other field') delete current.request_limit_fail_open;
    if (fault === 'other route') state.routes.shift();
    if (fault === 'lost') await session.close();
    await assert.rejects(run('routes'), refused);
    if (fault === 'lost') {
      assert.match(state.output, /local read session/i);
      assert.doesNotMatch(state.output, /token permissions/i);
    }
  });
}

test('bundle identifies a local dry run failure before any API read', async t => {
  const { state, calls } = await fixture(t);
  const tty = terminal(script.split('/')[4], state.read);
  const dry = () => { throw new Error('Missing dry bundle'); };
  await assert.rejects(readCommand(['bundle'], { ...tty, dry }), refused);
  assert.match(tty.output.text, /local dry run/i);
  assert.doesNotMatch(tty.output.text, /token permissions/i);
  assert.equal(calls.length, 0);
});

const singlePage = { page: 1, total_pages: 1, count: 1, total_count: 1 };
function workerReply(state, path, fields) {
  state.respond = (url, reply) => {
    if (url !== path) return;
    const result = path === deployments ? { deployments: state.deployments } : state.metadata;
    return reply.end(JSON.stringify({ success: true, result, ...fields }));
  };
}

test('deployments accept a complete page with or without optional counts', async t => {
  const { run, state } = await fixture(t);
  for (const info of [singlePage, { total_count: 1 }]) {
    workerReply(state, deployments, { result_info: info });
    assert.equal((await run('active')).version, version);
  }
});

test('version metadata rejects pagination on a single object', async t => {
  const { run, state } = await fixture(t);
  workerReply(state, metadata, { result_info: singlePage });
  await assert.rejects(run('active'), refused);
});

for (const [endpoint, path] of [['deployments', deployments], ['version metadata', metadata]]) {
  for (const [fault, fields] of [
    ['multiple pages', { result_info: { ...singlePage, total_pages: 2 } }],
    ['truncation', { result_info: { ...singlePage, total_count: 2 } }],
    ['wrong page', { result_info: { ...singlePage, page: 2 } }],
    ['next link', { next: 'more' }],
    ['cursor', { result_info: { ...singlePage, cursor: 'more' } }],
    ['after cursor', { result_info: { ...singlePage, cursors: { after: 'more' } } }],
  ]) {
    test(endpoint + ' rejects ' + fault, async t => {
      const { run, state, calls } = await fixture(t);
      // Give complete() a valid list so only the named pagination fault can reject the response.
      if (path === metadata) state.metadata.deployments = state.deployments;
      workerReply(state, path, fields);
      await assert.rejects(run('active'), refused);
      assert.equal(calls.at(-1), path);
    });
  }
}

for (const change of [{ count: 2 }, ...[0, -1, 0.5, false, '', null].map(total_pages => ({ total_pages }))]) {
  test('deployments reject invalid ' + JSON.stringify(change), async t => {
    const { run, state } = await fixture(t);
    workerReply(state, deployments, { result_info: { ...singlePage, ...change } });
    await assert.rejects(run('active'), refused);
  });
}

for (const fault of ['split', 'percentage', 'active changed', 'message', 'tag', 'metadata version', 'wrong version',
  'unbound', 'ambiguous version', 'entry', 'name', 'type', 'missing module', 'extra module', 'same size', 'settings', 'bindings', 'lookup']) {
  test('bundle rejects ' + fault, async t => {
    const { run, state, calls } = await fixture(t);
    const { metadata, content, deployments } = state;
    if (fault === 'split') deployments[0].versions.push({ version_id: nextVersion, percentage: 1 });
    if (fault === 'percentage') deployments[0].versions[0].percentage = 99;
    if (fault === 'active changed') state.change = () => {
      deployments[0] = { id: version.replace('1', '3'), versions: [{ version_id: nextVersion, percentage: 100 }] };
      metadata.id = nextVersion;
    };
    if (fault === 'message') metadata.annotations['workers/message'] = 'b'.repeat(40);
    if (fault === 'tag') metadata.annotations['workers/tag'] = metadata.annotations['workers/message'] = 'b'.repeat(40);
    if (fault === 'metadata version') state.respond = (path, reply) => {
      if (path.includes('/versions/')) return reply.end(JSON.stringify({ success: true, result: { ...metadata, id: nextVersion } }));
    };
    if (fault === 'wrong version') content.version = nextVersion;
    if (fault === 'unbound') delete content.version;
    if (fault === 'ambiguous version') content.version = [version, version];
    if (fault === 'entry') content.entry = 'wrong.js';
    if (fault === 'name') content.modules[0].name = 'wrong.js';
    if (fault === 'type') content.modules[0].type = 'text/plain';
    if (fault === 'missing module') content.modules = [];
    if (fault === 'extra module') content.modules.push({ ...content.modules[0], name: 'other.js' });
    if (fault === 'same size') content.modules[0].bytes[0] ^= 1;
    if (fault === 'settings') metadata.settings.assets.binding = 'OTHER';
    if (fault === 'bindings') metadata.settings.bindings.pop();
    if (fault === 'lookup') state.respond = (path, reply) => {
      if (path.endsWith('/content')) reply.statusCode = 404;
    };
    await assert.rejects(run('bundle'), refused);
    if (fault === 'unbound') assert.match(state.output, /bundle inconclusive.*version/i);
    if (fault === 'active changed') {
      assert.equal(calls.at(-1), script + '/versions/' + nextVersion);
      assert.equal((await run('active')).version, nextVersion);
    }
  });
}

test('an unordered deployment history cannot identify the active version', async t => {
  const { run, state } = await fixture(t);
  state.deployments[0].created_on = '2026-12-15T01:00:00Z';
  state.deployments.push({ id: nextVersion, created_on: '2026-12-15T02:00:00Z', versions: [] });
  await assert.rejects(run('active'), refused);
});

test('verified older deployment history does not contribute traffic to the active version', async t => {
  const { run, state } = await fixture(t);
  state.deployments[0].created_on = '2026-12-15T02:00:00Z';
  state.deployments.push({ id: nextVersion, created_on: '2026-12-15T01:00:00Z', versions: [] });
  assert.equal((await run('active')).version, version);
});
