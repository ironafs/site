import { cpSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cache, manifestType, pageVary, securityHeaders, weekExtensions } from '../src/hosting/headers.mjs';
import { policyPath } from '../src/hosting/policy.mjs';
import { assetInventory } from './deploy/files.mjs';

function literalRule(file) {
  const extension = extname(file).slice(1);
  let path = '/' + file;
  let value;
  if (file === '404.html') path = '/404';
  else if (/(^|\/)index\.html$/.test(file)) path = path.slice(0, -'index.html'.length);
  if (path !== '/' + file) value = file === '404.html' ? cache.notFoundPage : cache.revalidate;
  else if (['js', 'css'].includes(extension)) value = cache.revalidate;
  else if (weekExtensions.includes(extension)) value = cache.week;
  else throw new Error('No cache rule for ' + file);

  // Only the wildcard rules below use pattern syntax.
  if (/[\s*:#]/.test(path)) throw new Error('Asset path cannot be represented as a literal _headers rule: ' + path);
  const headers = { 'Cache-Control': value };
  if (path === '/site.webmanifest') headers['Content-Type'] = manifestType;
  if (path.endsWith('/')) headers.Vary = pageVary;
  return [path, headers];
}

export function validateHeaders(rules) {
  if (rules.length > 90) throw new Error('_headers exceeds 90 rules');
  const matches = (pattern, path) => pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : pattern === path;
  const cachePaths = rules.filter(([, values]) => 'Cache-Control' in values).map(([path]) => path);
  for (const [i, path] of cachePaths.entries()) {
    if (cachePaths.slice(0, i).some(other => matches(other, path) || matches(path, other))) {
      throw new Error('Cache-Control rules overlap at ' + path);
    }
  }
  return rules.map(([path, values]) => {
    if (path.startsWith('/_astro/') && path !== '/_astro/*') throw new Error('Hashed asset has a literal rule: ' + path);
    const lines = [path, ...Object.entries(values).map(([name, value]) => '  ' + name + ': ' + value)];
    if (lines.some(line => line.length > 2000)) throw new Error('_headers line exceeds 2,000 characters');
    return lines.join('\n');
  }).join('\n') + '\n';
}

export function assembleCloudflare(source, target, manifest) {
  const inventory = readdirSync(source, { recursive: true, withFileTypes: true })
    .filter(entry => {
      if (entry.name.startsWith('.')) throw new Error('The Cloudflare build cannot include dot-files');
      return !entry.isDirectory();
    })
    .map(entry => {
      if (!entry.isFile()) throw new Error('Expected an ordinary build file: ' + entry.name);
      return relative(source, join(entry.parentPath, entry.name));
    }).sort();
  if (inventory.some(file => file === '_headers' || ('/' + file).startsWith(policyPath + '/') ||
    '/' + file === policyPath || '/' + file === policyPath + '.html')) {
    throw new Error('The ordinary build contains a hosting-only path');
  }
  const rules = validateHeaders([
    ['/*', securityHeaders],
    ['/_astro/*', { 'Cache-Control': cache.immutable }],
    ...inventory.filter(file => !file.startsWith('_astro/')).map(literalRule),
  ]);
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true });
  writeFileSync(join(target, '_headers'), rules);
  writeFileSync(manifest, JSON.stringify(assetInventory(target), null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assembleCloudflare(resolve('dist'), resolve('dist-cloudflare'), resolve('inventory.json'));
}
