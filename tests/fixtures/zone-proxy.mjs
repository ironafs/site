import { once } from 'node:events';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { zoneRules } from '../../src/hosting/headers.mjs';

function conditionMatches(condition, path, status) {
  return (condition.path === undefined || condition.path === path) &&
    (condition.statuses === undefined || condition.statuses.includes(status));
}

function matches(rule, phase, host, path, status) {
  return rule.phase === phase && rule.hosts.includes(host) &&
    conditionMatches(rule.when, path, status) &&
    !(rule.when.except && conditionMatches(rule.when.except, path, status));
}

export function cacheDecision(rules, host, path) {
  return rules.some(rule => matches(rule, 'request', host, path) && rule.action.cache === 'bypass') ? 'bypass' : 'lookup';
}

export function applyResponseRules(rules, host, path, status, upstream) {
  const headers = new Headers(upstream);
  for (const rule of rules) {
    if (!matches(rule, 'response', host, path, status)) continue;
    for (const [name, value] of Object.entries(rule.action.set)) headers.set(name, value);
  }
  return headers;
}

// What the edge was measured to do: compress a page for a client that offers gzip, unless no-transform forbids it.
export const compresses = (request, status, headers) => request.method === 'GET' && status === 200 &&
  /\bgzip\b/.test(request.headers['accept-encoding'] ?? '') && /^text\/html\b/i.test(headers.get('Content-Type') ?? '') &&
  !/\bno-transform\b/.test(headers.get('Cache-Control') ?? '');

export async function startZoneProxy(upstream, rules = zoneRules) {
  const decisions = [];
  const server = createServer(async (request, response) => {
    const host = request.headers.host?.split(':')[0].toLowerCase();
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname;
    decisions.push({ host, path, method: request.method, decision: cacheDecision(rules, host, path) });
    try {
      const headers = new Headers();
      for (const name of ['CF-IPCountry', 'X-Forwarded-For']) {
        const value = request.headers[name.toLowerCase()];
        if (value !== undefined) headers.set(name, value);
      }
      const reply = await fetch(upstream + path + url.search, { method: request.method, headers, redirect: 'manual' });
      const modified = applyResponseRules(rules, host, path, reply.status, reply.headers);
      // Fetch delivers a decoded stream. Let the proxy's HTTP server select its own framing.
      for (const name of ['Connection', 'Content-Encoding', 'Content-Length', 'Transfer-Encoding']) modified.delete(name);
      const compress = compresses(request, reply.status, modified);
      if (compress) modified.set('Content-Encoding', 'gzip');
      response.writeHead(reply.status, [...modified].flat());
      const body = Buffer.from(await reply.arrayBuffer());
      response.end(request.method === 'HEAD' ? undefined : compress ? gzipSync(body) : body);
    } catch (error) {
      if (response.headersSent) response.destroy(error);
      else response.writeHead(502).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, connect: '127.0.0.1:' + server.address().port, decisions };
}
