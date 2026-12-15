import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const maxFiles = 20_000;
const maxSize = 25 * 1024 * 1024;
const forbidden = new Set(['_worker.js', '_routes.json', '_redirects']);

function walk(root, visit, directory = '') {
  const current = join(root, directory);
  for (const name of readdirSync(current).sort()) {
    const path = directory ? directory + '/' + name : name;
    const absolute = join(root, path);
    const stat = lstatSync(absolute);
    if (visit(path, absolute, stat) && stat.isDirectory()) walk(root, visit, path);
  }
}

const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

export function assetInventory(root) {
  if (!lstatSync(root).isDirectory()) throw new Error('Expected an assets directory');
  const files = [];
  const directories = new Set();
  walk(root, (path, _absolute, stat) => {
    const name = path.split('/').at(-1);
    if (name.startsWith('.') || forbidden.has(name) || (!stat.isDirectory() && !stat.isFile())) {
      throw new Error('Unapproved entry in assets');
    }
    if (stat.isDirectory()) directories.add(path);
    else {
      if (stat.size > maxSize || files.length >= maxFiles) throw new Error('Asset size or count limit exceeded');
      files.push({ path, size: stat.size });
      for (let slash = path.lastIndexOf('/'); slash >= 0; slash = path.lastIndexOf('/', slash - 1)) {
        directories.delete(path.slice(0, slash));
      }
    }
    return true;
  });
  if (directories.size) throw new Error('Assets contain an empty directory');
  if (!files.some(file => file.path === '_headers')) throw new Error('Assets are missing _headers');
  return files.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path))
    .map(file => ({ ...file, sha256: sha256(join(root, file.path)) }));
}

export function verifyInventory(root, manifest) {
  const actual = assetInventory(root);
  const entries = JSON.parse(readFileSync(manifest, 'utf8'));
  const mismatch = () => { throw new Error('Assets differ from the inventory'); };
  if (!Array.isArray(entries) || entries.length !== actual.length) mismatch();
  const expected = new Map();
  for (const entry of entries) {
    if (!entry || Object.keys(entry).length !== 3 || typeof entry.path !== 'string' || expected.has(entry.path)) mismatch();
    expected.set(entry.path, entry);
  }
  for (const { path, size, sha256 } of actual) {
    const entry = expected.get(path);
    if (entry?.size !== size || entry.sha256 !== sha256) mismatch();
  }
}

export function snapshot(root, except) {
  if (!lstatSync(root).isDirectory()) throw new Error('Expected an input directory');
  const entries = [];
  walk(root, (path, absolute, stat) => {
    if (path === except) return false;
    if (stat.isDirectory()) entries.push([path, 'directory']);
    else if (stat.isFile()) entries.push([path, 'file', stat.size, sha256(absolute)]);
    else if (stat.isSymbolicLink()) entries.push([path, 'link', stat.size, readlinkSync(absolute)]);
    else throw new Error('Unsupported deployment input type');
    return true;
  });
  return JSON.stringify(entries);
}
