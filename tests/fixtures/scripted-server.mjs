import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import { allFiles, dist, read } from '../build/lib.mjs';
import contract from './hosting-contract.json' with { type: 'json' };

export const spoofed = [
  { 'CF-IPCountry': 'US' },
  { 'CF-IPCountry': 'DE' },
  { 'X-Forwarded-For': '81.2.69.142' },
];

export const isSpoofed = (request, headers) => Object.entries(headers)
  .every(([name, value]) => request.headers[name.toLowerCase()] === value);

function routes(candidate) {
  const files = (candidate ? readdirSync(candidate, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(candidate, join(entry.parentPath, entry.name))) : allFiles()).sort();
  const cases = [];
  const add = (id, path, extra = {}) => cases.push({ id, path, ...extra });
  const addFile = (id, file) => add(id, '/' + file, { bytes: readFileSync(join(candidate ?? dist, file)) });
  for (const file of files.filter(file => /(^|\/)index\.html$/.test(file))) {
    const path = '/' + file.slice(0, -'index.html'.length);
    add('C1', path, { file });
    if (path !== '/') add('C2', path.slice(0, -1), { location: path });
  }
  add('C3', '/404.html');
  add('C4', '/404');
  addFile('C5', files.find(file => file.startsWith('_astro/')));
  add('C6', '/_astro/hosting-probe-missing.js');
  add('C7', '/hosting-probe-missing/');
  for (const extension of contract.weekExtensions) {
    for (const file of files.filter(file => !file.startsWith('_astro/') && file !== 'site.webmanifest' && extname(file) === '.' + extension)) {
      addFile('C8', file);
    }
  }
  addFile('C9', 'site.webmanifest');
  addFile('C10', 'intro-gate.js');
  add('C11', contract.policy.path);
  add('C12', contract.policy.path);
  return cases;
}

export const scriptedRoutes = routes;

export function replyFor(probe, method, host, country, readPage = read) {
  const values = contract.classes[probe.id];
  const headers = { ...contract.security, 'Cache-Control': contract.cache[values.cache] };
  if (probe.location || values.location) headers.Location = probe.location || values.location;
  if (values.type) headers['Content-Type'] = values.type;
  if (probe.id === 'C1') Object.assign(headers, { 'Content-Type': 'text/html; charset=utf-8', Vary: contract.pageVary });
  if (values.allow) headers.Allow = values.allow;
  if (host === 'staging.ironafs.org') headers[contract.classes.C14.header] = contract.classes.C14.value;
  let body = '';
  if (method !== 'HEAD') {
    if (values.body === 'page') body = readPage(probe.file);
    if (values.body === '404') body = readPage('404.html');
    if (values.body === 'policy') body = contract.policy.bodies[country];
  }
  if (method === 'GET' && probe.bytes) body = Buffer.from(probe.bytes);
  return { status: values.status, headers, body };
}

export async function startScriptedServer({ change = () => {}, stream, country = 'non-US', candidate, staging = false, compress = true } = {}) {
  const cases = routes(candidate);
  const readPage = candidate ? file => readFileSync(join(candidate, file), 'utf8') : read;
  const requests = [];
  const server = createServer((request, response) => {
    request.socket.on('error', error => {
      if (!['EPIPE', 'ECONNRESET'].includes(error.code)) throw error;
    });
    const { method } = request;
    const host = request.headers.host?.split(':')[0];
    const probe = cases.find(probe => probe.path === request.url && (probe.id === 'C12') === ['POST', 'PUT'].includes(method));
    if (!probe) { response.writeHead(500).end(); return; }
    requests.push({
      method, path: probe.path, host, accept: request.headers.accept,
      userAgent: request.headers['user-agent'], acceptEncoding: request.headers['accept-encoding'],
    });
    const answer = replyFor(probe, method, staging ? 'staging.ironafs.org' : host, country, readPage);
    change(probe, request, answer);
    // The edge compresses a page for a client that offers gzip. A test that sets an encoding itself keeps its own bytes.
    if (compress && probe.id === 'C1' && method === 'GET' && request.headers['accept-encoding'] === 'gzip' &&
      !('Content-Encoding' in answer.headers)) {
      answer.headers['Content-Encoding'] = 'gzip';
      answer.body = gzipSync(answer.body);
    }
    if (stream?.(probe, request, response, answer)) return;
    const fields = Object.entries(answer.headers).flatMap(([name, values]) => [values].flat().map(value => [name, value]));
    if (method === 'HEAD' && answer.body) {
      // Node's HTTP response suppresses HEAD bodies. Write the deliberately broken reply to the wire.
      request.socket.end([
        'HTTP/1.1 ' + answer.status + ' Fixture', ...fields.map(([name, value]) => name + ': ' + value),
        'Connection: close', '', answer.body,
      ].join('\r\n'));
      return;
    }
    response.writeHead(answer.status, [...fields.flat(), 'Content-Length', Buffer.byteLength(answer.body)]);
    response.end(answer.body);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, connect: '127.0.0.1:' + server.address().port, requests };
}
