/**
 * @file lib/net-probe.js
 * @role 本地端口探活（只连 127.0.0.1，不发请求）
 * @exports portOpen
 */
import net from 'node:net';

export function portOpen(port, timeout = 600) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}
