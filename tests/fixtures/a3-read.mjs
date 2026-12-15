import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { inspect } from 'node:util';
import { readCommand, readSession } from '../../tools/a3/read.mjs';
import { digest, terminal } from './a3.mjs';
import { identity } from './a3-redirect.mjs';
import { sha, temp } from './deploy.mjs';
import golden from './staging-wrangler.json' with { type: 'json' };

const zone = '9'.repeat(32);
const account = '8'.repeat(32);
export const version = '12345678-1234-4234-8234-123456789abc';
export const nextVersion = version.replace('1', '2');
export const route = { id: '1'.repeat(32), pattern: 'staging.ironafs.org/*', script: golden.name, request_limit_fail_open: false };
export const other = { ...route, id: '2'.repeat(32), pattern: 'other.ironafs.org/*', script: 'other' };
export const routes = '/client/v4/zones/' + zone + '/workers/routes';
const pages = routes + '?page=';
export const script = '/client/v4/accounts/' + account + '/workers/scripts/' + golden.name;
const module = { name: 'index.js', type: 'application/javascript+module', bytes: Buffer.from('export default {}\r\n') };
const settings = { bindings: [{ type: 'assets', name: 'ASSETS' }], assets: golden.assets };
export const dry = { sha, entry: module.name, settings,
  modules: [{ name: module.name, type: module.type, digest: digest(module.bytes) }] };

function contentReply(response, { entry, version, modules }) {
  if (version !== undefined) response.setHeader('CF-Worker-Version-Id', version);
  response.setHeader('CF-Entrypoint', entry);
  response.setHeader('Content-Type', 'multipart/form-data; boundary=fixture');
  for (const { name, type, bytes } of modules) {
    response.write('--fixture\r\nContent-Disposition: form-data; name="' + name + '"; filename="' + name + '"\r\n');
    response.write('Content-Type: ' + type + '\r\n\r\n');
    response.write(bytes);
    response.write('\r\n');
  }
  response.end('--fixture--\r\n');
}

// Substitute the socket destination only in this test process. The client
// must still construct the real origin, method, headers and request path.
export async function fixture(t) {
  const base = temp(t);
  const session = await readSession({ base });
  t.after(() => session.close());
  const calls = [];
  const messages = [];
  const state = {
    read: 'synthetic-read-only', routes: [other], size: 2,
    deployments: [{ id: version, versions: [{ version_id: version, percentage: 100 }] }],
    metadata: { id: version, annotations: { 'workers/tag': sha, 'workers/message': sha }, settings: structuredClone(settings) },
    content: { version, entry: module.name, modules: [{ ...module, bytes: Buffer.from(module.bytes) }] },
  };
  const hostname = 'api.cloudflare.com';
  const { key, cert } = identity(hostname);
  let unexpected = 0;
  const server = https.createServer({ key: key.export({ type: 'pkcs8', format: 'pem' }), cert }, (request, response) => {
    const auth = request.headersDistinct.authorization;
    if (request.method !== 'GET' || request.headers.host !== hostname ||
        auth?.length !== 1 || auth[0] !== 'Bearer ' + state.read ||
        request.url.includes(state.read) || request.rawHeaders.filter(s => s.includes(state.read)).length !== 1 ||
        request.headers['content-length'] || request.headers['transfer-encoding']) {
      unexpected++;
      return response.destroy();
    }
    const path = request.url;
    calls.push(path);
    if (state.respond?.(path, response)) return;
    const reply = { success: true, errors: [] };
    if (path === routes || path.startsWith(pages)) {
      const page = path === routes ? 1 : Number(path.slice(pages.length));
      reply.messages = [];
      if (state.unpaginated) reply.result = state.routes;
      else {
        const total = state.routes.length;
        reply.result = state.routes.slice((page - 1) * state.size, page * state.size);
        reply.result_info = { page, count: reply.result.length, total_count: total, total_pages: Math.ceil(total / state.size) || 1 };
      }
      state.page?.(reply, page);
    } else if (path === script + '/deployments') reply.result = { deployments: state.deployments };
    else if (path === script + '/versions/' + state.metadata.id) reply.result = state.metadata;
    else if (path === script + '/content') {
      state.change?.();
      return contentReply(response, state.content);
    } else return response.writeHead(404).end();
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const forbid = () => { unexpected++; throw new Error('Unexpected transport or output'); };
  for (const [object, method] of [[childProcess, 'spawn'], [childProcess, 'execFile'], [http, 'request'],
    [globalThis, 'fetch'], [console, 'log'], [console, 'error']]) t.mock.method(object, method, forbid);
  const request = https.request;
  t.mock.method(https, 'request', (url, options) => {
    if (url.origin !== 'https://' + hostname || url.username || url.password || url.hash ||
        options.method !== 'GET' || options.rejectUnauthorized !== true || options.agent !== false) forbid();
    return request(url, { ...options, hostname: '127.0.0.1', port: server.address().port, servername: hostname,
      ca: cert, headers: { Host: hostname, ...options.headers } });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(unexpected, 0);
  });

  const run = async (verb, mode = 'same') => {
    const answers = verb === 'routes' ? [zone, mode] : [account];
    if (state.read !== undefined) answers.push(state.read);
    const tty = terminal(...answers);
    let result, failure;
    try {
      result = await readCommand([verb], { ...tty, base, dry: () => dry, observe: message => messages.push(message) });
      return result;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      state.output = tty.output.text;
      const output = inspect([result, failure, state.output, messages], { depth: null });
      for (const secret of [zone, account, state.read]) if (secret) assert.ok(!output.includes(secret));
      assert.equal(tty.input.isRaw, false);
      assert.match(state.output, /Read token > /);
      assert.doesNotMatch(state.output, /deploy|wrangler/i);
    }
  };
  return { state, run, calls, session, messages };
}
