#!/usr/bin/env node
// P38-R4：画画 MCP 独立接口契约（令牌/回环/JSON/成功失败透传/host.json）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createPaintApiService } from '../lib/paint-api.js';

// P62-R2：STATE 放系统临时目录（不再写项目内 _work/P38；跑完自动清）。
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-paint-api-'));
process.on('exit', () => { try { fs.rmSync(STATE, { recursive: true, force: true }); } catch {} });

function makeRes() {
  return {
    status: 0, body: null, headers: null,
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
function makeApi({ generate, resolveCommandOwner = null } = {}) {
  const calls = [];
  const service = {
    status: async () => ({ service: { gateway: { ok: true } }, queue: { running: 0 }, outputs: [], references: [] }),
    generate: generate || (async (input) => {
      calls.push(input);
      return { kind: input.kind || 'text2img', model: 'm1', ms: 12, files: ['D:\\out\\cat.png'] };
    }),
  };
  const api = createPaintApiService({
    service, stateDir: STATE, currentDshUrl: () => 'http://127.0.0.1:7209', pluginLog: () => {}, version: '1.0.9',
    ...(typeof resolveCommandOwner === 'function' ? { resolveCommandOwner } : {}),
  });
  return { api, calls };
}
function auth(api, extra = {}) {
  return { 'content-type': 'application/json', 'x-paint-token': api.token(), ...extra };
}

// 1) 令牌 + 回环
{
  const { api } = makeApi();
  let res = makeRes();
  await api.handle(makeReq({ method: 'GET' }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/health'));
  assert.equal(res.status, 401, '无令牌拒绝');
  res = makeRes();
  await api.handle(makeReq({ method: 'GET', headers: auth(api) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/health'));
  assert.equal(res.status, 200);
  assert.equal(res.body.name, 'genzai-paint');
  res = makeRes();
  await api.handle(makeReq({ method: 'GET', host: '10.0.0.2:7209', headers: auth(api) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/health'));
  assert.equal(res.status, 403, '非回环拒绝');
}

// 2) 写操作必须 JSON
{
  const { api } = makeApi();
  const res = makeRes();
  await api.handle(makeReq({ headers: { 'x-paint-token': api.token() } }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/generate'));
  assert.equal(res.status, 415);
}

// 3) status / generate 透传
{
  const { api, calls } = makeApi();
  let res = makeRes();
  await api.handle(makeReq({ method: 'GET', headers: auth(api) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/status'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.service.gateway.ok, true);

  res = makeRes();
  await api.handle(makeReq({
    headers: auth(api),
    body: JSON.stringify({ kind: 'edit', prompt: '改亮一点', images: ['D:\\inbox\\a.png'], model: 'm1', size: '1024x1024', count: 2, seed: 7, scale: 2, params: { steps: 8 }, commandId: 'cmd-1' }),
  }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/generate'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.files[0], 'D:\\out\\cat.png');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'edit');
  assert.equal(calls[0].prompt, '改亮一点');
  assert.deepEqual(calls[0].images, ['D:\\inbox\\a.png']);
  assert.equal(calls[0].commandId, 'cmd-1');
}

// 4) 失败带 code/hint，不 500
{
  const { api } = makeApi({
    generate: async () => { const e = new Error('显存不够'); e.code = 'PAINT_OOM'; e.hint = '降一档再试'; throw e; },
  });
  const res = makeRes();
  await api.handle(makeReq({ headers: auth(api), body: JSON.stringify({ kind: 'text2img', prompt: '猫' }) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/generate'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'PAINT_OOM');
  assert.equal(res.body.hint, '降一档再试');
}

// 5) 坏 JSON / 未知路径
{
  const { api } = makeApi();
  let res = makeRes();
  await api.handle(makeReq({ headers: auth(api), body: '{bad' }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/generate'));
  assert.equal(res.status, 400);
  res = makeRes();
  await api.handle(makeReq({ method: 'GET', headers: auth(api) }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/nope'));
  assert.equal(res.status, 404);
}

// 6) host.json
{
  const { api } = makeApi();
  api.writeHostFile(true);
  assert.equal(fs.existsSync(api.hostFile), true);
  const payload = JSON.parse(fs.readFileSync(api.hostFile, 'utf8'));
  assert.equal(payload.token, api.token());
  assert.equal(payload.baseUrl, 'http://127.0.0.1:7209');
  assert.equal(payload.api, api.prefix);
  assert.equal(payload.version, 1);
}

// 7) P58-R12：按 commandId 反查任务归属（宿主注入；MCP 请求体不可信）
{
  const { api, calls } = makeApi({
    resolveCommandOwner: (id) => (id === 'cmd-owner-1' ? { characterId: 'char-a', characterName: '角色甲' } : null),
  });
  const res = makeRes();
  await api.handle(makeReq({
    headers: auth(api),
    // 请求体自带 characterId 也不认，只认宿主反查结果。
    body: JSON.stringify({ kind: 'image', prompt: '猫', commandId: 'cmd-owner-1', characterId: 'char-fake' }),
  }), res, new URL('http://127.0.0.1:7209' + api.prefix + '/generate'));
  assert.equal(res.status, 200);
  assert.equal(calls[0].characterId, 'char-a');
  assert.equal(calls[0].characterName, '角色甲');

  const unknown = makeApi({});
  const res2 = makeRes();
  await unknown.api.handle(makeReq({
    headers: auth(unknown.api),
    body: JSON.stringify({ kind: 'image', prompt: '猫', commandId: 'cmd-nope' }),
  }), res2, new URL('http://127.0.0.1:7209' + unknown.api.prefix + '/generate'));
  assert.equal(res2.status, 200);
  assert.equal(unknown.calls[0].characterId, '');
  assert.equal(unknown.calls[0].characterName, '');
}

console.log('✅ test-paint-api：24 项通过');
