import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPrivate, checkReflection, publicResult, withInputs } from './private.mjs';

const check = ok => { if (!ok) throw new Error('Session unavailable'); };
const namespace = createHash('sha256').update(import.meta.url).digest('hex').slice(0, 12);

function endpoint(kind, base = tmpdir()) {
  check(['read', 'rules'].includes(kind));
  const dir = join(base, 'a3-' + namespace);
  const address = join(dir, kind);
  check(Buffer.byteLength(address) < 104);
  return { dir, address };
}

function owned(path, directory) {
  const stat = lstatSync(path);
  check(stat.uid === process.getuid() && (directory ? stat.isDirectory() : stat.isSocket()) &&
    (stat.mode & 0o777) === (directory ? 0o700 : 0o600));
}

function receive(socket, use) {
  let data = '';
  socket.setTimeout(5000, () => socket.destroy());
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    data += chunk;
    if (data.length > 1024 * 1024) socket.destroy();
  });
  socket.once('end', () => {
    try { use(publicResult(JSON.parse(data))); }
    catch { socket.destroy(); }
  });
}

// The listener is only a comparison store. No API access, input prompts
// or raw API responses cross this boundary.
export async function listen(kind, compare, { base, signal, output = process.stderr } = {}) {
  assertPrivate();
  const { dir, address } = endpoint(kind, base);
  check(!signal?.aborted);
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { check(error.code === 'EEXIST'); }
  owned(dir, true);
  const sockets = new Set();
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    receive(socket, value => socket.end(JSON.stringify(publicResult(compare(value)))));
  });
  const done = new Promise(resolve => server.once('close', resolve));
  function close() {
    signal?.removeEventListener('abort', close);
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      server.close();
      try { rmdirSync(dir); } catch (error) { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error; }
    }
    return done;
  }
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, resolve);
    });
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      owned(address, false);
      output.write('Session address in use. Remove a3-' + namespace + '/' + kind +
        ' in the system temporary directory only if no session is listening. Restart with a fresh baseline.\n');
    }
    throw error;
  }
  try {
    chmodSync(address, 0o600);
    owned(address, false);
    check(!signal?.aborted);
    signal?.addEventListener('abort', close, { once: true });
    return { address, close, done };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function exchange(kind, value, { base, signal, observe, secrets = [] } = {}) {
  assertPrivate();
  const { dir, address } = endpoint(kind, base);
  const data = JSON.stringify(publicResult(value, secrets));
  checkReflection(data, secrets);
  owned(dir, true);
  owned(address, false);
  observe?.(value);
  return new Promise((resolve, reject) => {
    const socket = connect({ path: address, signal }, () => socket.end(data));
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('Comparison failed')));
    receive(socket, resolve);
  });
}

export async function hold(start, options) {
  const session = await start(options);
  try {
    return await withInputs(['finish'], () => true, { ...options, timeout: 24 * 3600_000 });
  } finally {
    await session.close();
  }
}
