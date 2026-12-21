#!/usr/bin/env node
/** B5：控制台 listen/error 生命周期（不真开端口）。 */
import assert from 'node:assert/strict';
import { listenConsole } from '../src/bridge/console-listen.js';

function fakeHttp() {
  const server = {
    listenArgs: null,
    handlers: {},
    handler: null,
    listen(port, host, cb) {
      this.listenArgs = { port, host };
      cb();
      return this;
    },
    on(event, fn) { this.handlers[event] = fn; return this; },
  };
  return {
    createServer(handler) { server.handler = handler; return server; },
    server,
  };
}

// 1) 成功：listen 127.0.0.1 + 端口正确 + log
{
  const { createServer, server } = fakeHttp();
  const http = { createServer };
  const logs = [];
  const exits = [];
  const handler = () => {};
  const returned = listenConsole({
    http, port: 3123, handleRequest: handler,
    log: (m) => logs.push(m), errorLog: (m) => logs.push(m), exit: (c) => exits.push(c),
  });
  assert.equal(returned, server);
  assert.equal(server.handler, handler);
  assert.deepEqual(server.listenArgs, { port: 3123, host: '127.0.0.1' });
  assert.ok(logs.some((line) => line.includes('http://127.0.0.1:3123')));
  assert.deepEqual(exits, []);
}

// 2) EADDRINUSE → exit 2；其它错误 → exit 1
{
  const { createServer, server } = fakeHttp();
  const logs = [];
  const exits = [];
  listenConsole({
    http: { createServer }, port: 3100, handleRequest: () => {},
    log: (m) => logs.push(m), errorLog: (m) => logs.push(m), exit: (c) => exits.push(c),
  });
  server.handlers.error({ code: 'EADDRINUSE', message: 'in use' });
  assert.deepEqual(exits, [2]);
  assert.ok(logs.some((line) => line.includes('已被占用')));
  server.handlers.error({ code: 'EACCES', message: 'denied' });
  assert.deepEqual(exits, [2, 1]);
}

// 3) 缺依赖显式抛错
assert.throws(() => listenConsole({ http: {}, port: 1, handleRequest: () => {} }), /缺少 http/);
assert.throws(() => listenConsole({ http: { createServer: () => ({ listen() {}, on() {} }) }, port: 1 }), /缺少 handleRequest/);

console.log('✓ test-bridge-console-listen');
