// Scoped HTTPS CONNECT broker for the agy namespace, with no host TCP listener.
import { spawn } from 'node:child_process';
import { resolve4 } from 'node:dns/promises';
import { once } from 'node:events';
import { chmod } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { BlockList, createConnection, createServer, isIPv4 } from 'node:net';
import { fileURLToPath } from 'node:url';

const targets = new Set(['oauth2.googleapis.com', 'daily-cloudcode-pa.googleapis.com']);
const signInTargets = new Set([...targets, 'accounts.google.com', 'www.googleapis.com', 'people.googleapis.com']);
const forbidden = new BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) forbidden.addSubnet(address, bits);

export function isPublicV4(address) {
  return isIPv4(address) && !forbidden.check(address);
}

function pipeTogether(left, right) {
  for (const [stream, peer] of [[left, right], [right, left]]) {
    stream.on('error', () => peer.destroy());
    stream.once('close', () => peer.destroy());
    stream.setTimeout(120_000, () => stream.destroy());
  }
  left.pipe(right);
  right.pipe(left);
}

export async function startLocalEgress(socketPath, purpose = 'inference') {
  if (purpose !== 'inference' && purpose !== 'sign-in') throw new Error('Invalid agy egress purpose.');
  const allowed = purpose === 'sign-in' ? signInTargets : targets;
  const sockets = new Set();
  let closed = false;
  const server = httpServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 5000 }, (_req, res) => {
    res.writeHead(405, { connection: 'close' }).end();
  });
  server.on('connection', socket => {
    if (sockets.size >= 16) return socket.destroy();
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
  });
  server.on('connect', (request, socket, head) => {
    const host = request.url?.match(/^([a-z0-9.-]+):443$/)?.[1];
    if (!host || !allowed.has(host) || request.headers['proxy-authorization']) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.pause();
    void (async () => {
      const addresses = await resolve4(host);
      if (closed || socket.destroyed) return;
      if (!addresses.length || !addresses.every(isPublicV4)) throw new Error('Unusable public DNS result');
      const upstream = createConnection({ host: addresses[0], port: 443, family: 4 });
      upstream.setTimeout(5000, () => upstream.destroy());
      socket.once('close', () => upstream.destroy());
      await once(upstream, 'connect');
      if (closed || socket.destroyed) return upstream.destroy();
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      pipeTogether(socket, upstream);
      socket.resume();
    })().catch(() => socket.destroy());
  });
  server.timeout = 5000;
  server.listen(socketPath);
  await once(server, 'listening');
  try { await chmod(socketPath, 0o600); }
  catch (error) { server.close(); throw error; }
  return async () => {
    closed = true;
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  };
}

// Inside the isolated network namespace only. This is the sole loopback listener exposed to stock agy.
async function inside(command, args) {
  const server = createServer(socket => pipeTogether(socket, createConnection('/run/pi-bridge/egress.sock')));
  server.maxConnections = 16;
  server.listen(18443, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(command, args, { stdio: 'inherit' });
  try {
    const [status] = await once(child, 'exit');
    process.exitCode = status ?? 1;
  } finally { server.close(); }
  // Active connections belong only to this invocation and die with the PID namespace.
  process.exit(process.exitCode);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, command, ...args] = process.argv.slice(2);
  if (mode !== 'inside' || !command?.startsWith('/')) throw new Error('Private namespace entry only.');
  await inside(command, args);
}
