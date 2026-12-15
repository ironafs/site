import { Socket } from 'node:net';

// Wrangler's banner can check the registry even in local mode. Block outbound sockets
// before the CLI loads, including those opened by its bundled HTTP client.
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === 'object' ? first : { host: args[1] };
  const host = options.host ?? 'localhost';
  if (!options.path && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('Wrangler harness permits only loopback connections');
  }
  return connect.apply(this, args);
};
