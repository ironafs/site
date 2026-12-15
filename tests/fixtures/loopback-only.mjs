import { Socket } from 'node:net';

// Wrangler's banner can check the registry even in local mode. Block outbound sockets
// before the CLI loads, including those opened by its bundled HTTP client.
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  // Node treats a string that cannot be a non-negative port as an IPC path.
  const isPath = typeof first === 'string' && !(Number(first) >= 0);
  let host;
  if (first !== null && typeof first === 'object') host = first.host;
  else if (!isPath && typeof second === 'string') host = second;
  if (!['127.0.0.1', '::1', 'localhost'].includes(host ?? 'localhost')) {
    throw new Error('Wrangler harness permits only loopback connections');
  }
  return connect.apply(this, args);
};
