#!/usr/bin/env node
/** 第十三刀：DSH 模型/强度/跟随/修复 handler 已迁出 index；错误码与桥接映射不变。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDshHandlers } from '../lib/routes/dsh.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const index = fs.readFileSync(path.join(plugin, 'lib', 'index.js'), 'utf8');
for (const name of ['handleDshRepair', 'proxyDshModel', 'proxyDshEffort', 'proxyDshFollowDefault']) {
  assert.ok(!index.includes(`function ${name}`), `index.js 仍定义 ${name}`);
}

const calls = [];
const json = (res, status, body) => { calls.push({ status, body }); res.statusCode = status; res.body = body; };
const readBody = async (req) => req.body ?? '';
let bridgeResult = { ok: true, status: 200, data: { models: ['a'] } };

const handlers = createDshHandlers({
  json, readBody, QQBOT_ROOT: path.join(os.tmpdir(), 'genzai-dsh-root'),
  callBridge: async (suffix, opts) => {
    calls.push({ bridge: suffix, opts });
    return bridgeResult;
  },
});

function res() { return { statusCode: 200, body: null, headers: {} }; }
async function invoke(fn, req) {
  calls.length = 0;
  const r = res();
  await fn(req, r);
  const records = calls.splice(0, calls.length);
  return {
    r,
    records,
    responses: records.filter((x) => x.status !== undefined),
    bridges: records.filter((x) => x.bridge),
  };
}

// dshModel：POST 透传 + GET 透传
{
  const { r, bridges } = await invoke(handlers.dshModel, { method: 'POST', body: JSON.stringify({ model: 'x' }) });
  assert.equal(bridges[0].bridge, '/api/dsh/model');
  assert.equal(bridges[0].opts.method, 'POST');
  assert.deepEqual(bridges[0].opts.body, { model: 'x' });
  assert.equal(r.body.models[0], 'a');
}
{
  const { responses } = await invoke(handlers.dshModel, { method: 'PUT' });
  assert.equal(responses[0].status, 405);
  assert.equal(responses[0].body.code, 'DSH_MODEL_METHOD');
}
{
  bridgeResult = { ok: false, status: 502, error: 'down' };
  const { responses } = await invoke(handlers.dshModel, { method: 'GET' });
  // R34：桥接没启动是预期状态，GET 返回 200 + offline（不再 502 被脱敏成「服务器内部错误」）。
  assert.equal(responses[0].status, 200);
  assert.equal(responses[0].body.offline, true);
  assert.deepEqual(responses[0].body.models, []);
  assert.ok(responses[0].body.hint);
  const write = await invoke(handlers.dshModel, { method: 'POST', body: JSON.stringify({ model: 'x' }) });
  assert.equal(write.responses[0].status, 502, '写操作仍要报桥接不可用');
  assert.equal(write.responses[0].body.code, 'DSH_MODEL_BRIDGE');
  assert.ok(write.responses[0].body.hint);
  bridgeResult = { ok: true, status: 200, data: {} };
}

// R34：模型目录缓存——成功读到时落盘，桥接不可用时用缓存降级（offline），不假装实时。
{
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-model-cache-'));
  const cached = createDshHandlers({
    json, readBody, QQBOT_ROOT: path.join(os.tmpdir(), 'genzai-dsh-root'), STATE_DIR: stateDir,
    callBridge: async () => bridgeResult,
  });
  bridgeResult = { ok: true, status: 200, data: { models: [{ provider: 'p', model: 'm' }], providers: ['p'], options: ['low'], labels: {} } };
  await invoke(cached.dshModel, { method: 'GET' });
  bridgeResult = { ok: false, status: 502, error: 'down' };
  const down = await invoke(cached.dshModel, { method: 'GET' });
  assert.equal(down.responses[0].status, 200, '有缓存时离线应返回 200');
  assert.equal(down.responses[0].body.offline, true);
  assert.equal(down.responses[0].body.models[0].model, 'm');
  assert.ok(down.responses[0].body.cachedAt, '离线降级要带缓存时间');
  assert.ok(!JSON.stringify(down.responses[0].body).includes('secret'), '缓存响应不能带密钥');
  fs.rmSync(stateDir, { recursive: true, force: true });
  bridgeResult = { ok: true, status: 200, data: {} };
}

// dshEffort / dshFollowDefault：只接受 POST
for (const [name, code] of [['dshEffort', 'DSH_EFFORT_METHOD'], ['dshFollowDefault', 'DSH_FOLLOW_METHOD']]) {
  const wrong = await invoke(handlers[name], { method: 'GET' });
  assert.equal(wrong.responses[0].status, 405);
  assert.equal(wrong.responses[0].body.code, code);
  const good = await invoke(handlers[name], { method: 'POST', body: '{}' });
  assert.equal(good.bridges[0].bridge.startsWith('/api/dsh/'), true);
}

// dshRepair：方法 / profile / 缺脚本
{
  const wrong = await invoke(handlers.dshRepair, { method: 'GET' });
  assert.equal(wrong.responses[0].status, 405);
  const bad = await invoke(handlers.dshRepair, { method: 'POST', body: JSON.stringify({ profile: '../x' }) });
  assert.equal(bad.responses[0].status, 400);
  assert.equal(bad.responses[0].body.code, 'DSH_REPAIR_PROFILE');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-dsh-repair-'));
  const local = createDshHandlers({ json, readBody, callBridge: async () => bridgeResult, QQBOT_ROOT: root });
  const missing = await invoke(local.dshRepair, { method: 'POST', body: '{}' });
  assert.equal(missing.responses[0].status, 400);
  assert.equal(missing.responses[0].body.code, 'DSH_REPAIR_SCRIPT_MISSING');
  fs.rmSync(root, { recursive: true, force: true });
}

assert.throws(() => createDshHandlers({ json, readBody }), /缺少依赖/);

console.log('✓ test-dsh-routes');
