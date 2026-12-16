import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { createSecureServer } from 'node:http2';
import { stagingGateHeader } from '../../src/hosting/headers.mjs';

export const second = 'https://second.invalid';
const incomplete = () => new Error('Redirect proof incomplete');

// Minimal DER for an ephemeral self-signed P-256 certificate. Only the
// fixture browser trusts this listener's SPKI. No key or cert file.
function der(tag, ...parts) {
  const bytes = Buffer.concat(parts.map(part => Buffer.from(part)));
  const n = bytes.length;
  const length = n < 128 ? [n] : n < 256 ? [129, n] : [130, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), bytes]);
}

export function identity(host = 'fixture.invalid') {
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const pin = createHash('sha256').update(spki).digest('base64');
  const signature = der(48, der(6, Buffer.from('2a8648ce3d040302', 'hex')));
  const name = der(48, der(49, der(48, der(6, [85, 4, 3]), der(12, host))));
  const validity = der(48, der(23, '240101000000Z'), der(23, '491231235959Z'));
  const tbs = der(48, der(2, [1]), signature, name, validity, name, spki);
  const bytes = der(48, tbs, signature, der(3, [0], sign('sha256', tbs, key)));
  const cert = '-----BEGIN CERTIFICATE-----\n' + bytes.toString('base64') + '\n-----END CERTIFICATE-----\n';
  return { cert, key, pin };
}

export async function withSites(sites, run) {
  const servers = [];
  const sockets = new Set();
  const pins = [];
  const rules = [];
  try {
    for (const [origin, handler] of Object.entries(sites)) {
      if (!/^https:\/\/[a-z0-9.-]+$/.test(origin)) throw incomplete();
      const { cert, key, pin } = identity();
      const pem = key.export({ type: 'pkcs8', format: 'pem' });
      const listener = createSecureServer({ key: pem, cert }, (request, response) => {
        response.on('error', () => response.destroy());
        request.on('error', () => response.destroy());
        if (request.headers[':authority'] !== origin.slice(8)) return response.destroy();
        try { handler(request, response); } catch { response.destroy(); }
      });
      servers.push(listener);
      listener.on('connection', socket => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      pins.push(pin);
      rules.push('MAP ' + origin.slice(8) + ':443 127.0.0.1:' + listener.address().port);
    }
    rules.push('MAP * ~NOTFOUND');
    return await run(['--host-resolver-rules=' + rules.join(', '), '--ignore-certificate-errors-spki-list=' + pins.join(',')]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(listener => new Promise(resolve => listener.close(resolve))));
  }
}

export function receipts(gate) {
  const counts = [0, 0];
  let clean = true;
  return {
    receive(index, raw, url) {
      counts[index]++;
      let matches = 0;
      try {
        clean &&= typeof url === 'string' && !url.includes(gate) && !/[a-f0-9]{64}/i.test(url);
        for (let i = 0; i < raw.length; i += 2) {
          const field = raw[i].toLowerCase() === stagingGateHeader.toLowerCase();
          if (field) matches++;
          if (field && !index) clean &&= raw[i + 1] === gate;
          else clean &&= !raw[i].includes(gate) && !raw[i + 1].includes(gate);
        }
        clean &&= matches === (index ? 0 : 1);
      } finally {
        raw.fill('');
      }
    },
    prove(pauses, complete) {
      if (!clean || counts.some(n => n !== 1) || pauses.length !== 2 || pauses.some(n => n !== 1) || !complete) {
        throw incomplete();
      }
      return { first: counts[0], second: counts[1], intercepted: 2, clean, complete };
    },
  };
}

export async function redirectFixture(visit) {
  const bytes = randomBytes(32);
  const gate = bytes.toString('hex');
  bytes.fill(0);
  const proof = receipts(gate);
  const sites = {
    'https://staging.ironafs.org': (req, res) => {
      proof.receive(0, req.rawHeaders, req.url);
      res.writeHead(302, { location: second + '/' }).end();
    },
    [second]: (req, res) => {
      proof.receive(1, req.rawHeaders, req.url);
      res.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="icon" href="data:,">done');
    },
  };
  // Include any late receipts through browser exit and listener disposal.
  const result = await withSites(sites, options => visit(gate, options));
  return proof.prove(result.pauses, result.complete);
}
