#!/usr/bin/env node
/**
 * test-local-text-api.mjs —— P37-R3：MCP 专用本地接口契约。
 *
 * 钉住：令牌、回环、JSON、体积上限、成功/失败透传、host.json 写盘。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createLocalTextApiService } from '../lib/local-text-api.js';

// P62-R2：STATE 放系统临时目录（不再写项目内 _work/P37；跑完自动清）。
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-local-text-api-'));
process.on('exit', () => { try { fs.rmSync(STATE, { recursive: true, force: true }); } catch {} });

function makeRes() {
  return {
    status: 0,
    body: null,
    headers: null,
    writeHead(code, headers) { this.status = code; this.headers = headers; },
    end(text) { try { this.body = JSON.parse(String(text)); } catch { this.body = String(text); } },
  };
}

function makeReq({ method = 'POST', host = '127.0.0.1:7209', headers = {}, body = '' } = {}) {
  const req = Readable.from(body ? [Buffer.from(body, 'utf8')] : []);
  req.method = method;
  req.headers = { host, ...headers };
  return req;
}

function makeApi({ complete } = {}) {
  const calls = [];
  const service = {
    complete: complete || (async (input) => { calls.push(input); return { text: '本地模型正常', model: input.model || 'qwen2.5:7b-instruct', ms: 12, usage: { inputTokens: 1, outputTokens: 2 } }; }),
    status: async () => ({ running: true, models: [] }),
  };
  const api = createLocalTextApiService({
    service, stateDir: STATE, currentDshUrl: () => 'http://127.0.0.1:7209', pluginLog: () => {}, version: '1.0.7',
  });
  return { api, calls };
}

function authHeaders(api, extra = {}) {
  return { 'content-type': 'application/json', 'x-local-text-token': api.token(), ...extra };
}

// 1) 令牌
{
  const { api } = makeApi();
  let res = makeRes();
  await api.handle(makeReq({ method: 'GET' }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/health'));
  assert.equal(res.status, 401);
  res = makeRes();
  await api.handle(makeReq({ method: 'GET', headers: authHeaders(api) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/health'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
}

// 2) 写操作必须 JSON
{
  const { api } = makeApi();
  const res = makeRes();
  await api.handle(makeReq({ headers: { 'x-local-text-token': api.token() } }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/complete'));
  assert.equal(res.status, 415);
}

// 3) 成功：source/text 透传
{
  const { api, calls } = makeApi();
  const res = makeRes();
  const body = JSON.stringify({ source: 'qq', text: '你好', maxTokens: 64 });
  await api.handle(makeReq({ headers: authHeaders(api), body }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/complete'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.text, '本地模型正常');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].source, 'qq');
  assert.equal(calls[0].text, '你好');
  assert.equal(calls[0].maxTokens, 64);
}

// 4) 空 text / 超长
{
  const { api } = makeApi();
  let res = makeRes();
  await api.handle(makeReq({ headers: authHeaders(api), body: JSON.stringify({ source: 'qq', text: '  ' }) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/complete'));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'LOCAL_TEXT_EMPTY_INPUT');
  res = makeRes();
  await api.handle(makeReq({ headers: authHeaders(api), body: JSON.stringify({ source: 'qq', text: 'x'.repeat(6001) }) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/complete'));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'LOCAL_TEXT_TOO_LONG');
}

// 5) 服务错误透传 code/hint
{
  const { api } = makeApi({
    complete: async () => { const error = new Error('排队超时'); error.code = 'LOCAL_TEXT_BUSY'; error.hint = '稍后再试'; throw error; },
  });
  const res = makeRes();
  await api.handle(makeReq({ headers: authHeaders(api), body: JSON.stringify({ source: 'qq', text: '你好' }) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/complete'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'LOCAL_TEXT_BUSY');
  assert.equal(res.body.hint, '稍后再试');
}

// 6) host.json
{
  const { api } = makeApi();
  api.writeHostFile(true);
  const file = api.hostFile;
  assert.equal(fs.existsSync(file), true);
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(payload.token, api.token());
  assert.equal(payload.baseUrl, 'http://127.0.0.1:7209');
  assert.equal(payload.api, api.prefix);
}

console.log('✅ test-local-text-api 通过');
