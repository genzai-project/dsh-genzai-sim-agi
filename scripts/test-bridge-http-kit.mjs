#!/usr/bin/env node
/** 桥接 HTTP kit：JSON 响应 + 请求体读取（1MB/30s/空对象/非法 JSON/数组）。 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { sendJsonResponse, readJsonBody } from '../src/bridge/http-kit.js';

function fakeRes() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
    end(body = '') { this.body += body; },
  };
}
function fakeReq(body = '', headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.pause = () => {};
  if (body !== null) {
    process.nextTick(() => {
      if (body) req.emit('data', Buffer.from(body));
      req.emit('end');
    });
  }
  return req;
}

{
  const res = fakeRes();
  sendJsonResponse(res, { ok: true, value: 1 }, 201);
  assert.equal(res.statusCode, 201);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(JSON.parse(res.body), { ok: true, value: 1 });
}

assert.deepEqual(await readJsonBody(fakeReq('')), {});
assert.deepEqual(await readJsonBody(fakeReq('{"a":1}')), { a: 1 });

await assert.rejects(() => readJsonBody(fakeReq('not-json')), (e) => e.statusCode === 400 && /合法 JSON/.test(e.message));
await assert.rejects(() => readJsonBody(fakeReq('[1,2]')), (e) => e.statusCode === 400 && /JSON 对象/.test(e.message));
await assert.rejects(
  () => readJsonBody(fakeReq('{}', { 'content-length': String(1_000_001) })),
  (e) => e.statusCode === 413,
);
await assert.rejects(
  () => readJsonBody(fakeReq(null), { timeoutMs: 20 }),
  (e) => e.statusCode === 400 && /超时/.test(e.message),
);

console.log('✓ test-bridge-http-kit');
