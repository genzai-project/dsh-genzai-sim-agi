#!/usr/bin/env node
/** 第十四刀：/bridge 控制面已迁出 index；action 透传、SnowLuma 结构化失败不变。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridgeHandler } from '../lib/routes/bridge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, '..');
const index = fs.readFileSync(path.join(plugin, 'lib', 'index.js'), 'utf8');
const register = fs.readFileSync(path.join(plugin, 'lib', 'routes', 'register.js'), 'utf8');
assert.ok(!index.includes('function handleBridge'), 'index.js 仍定义 handleBridge');
assert.ok(register.includes('createBridgeHandler'), 'register 未装配 createBridgeHandler');

const calls = [];
const json = (res, status, body) => { calls.push({ status, body }); res.statusCode = status; res.body = body; };
const readBody = async (req) => req.body ?? '';
const saved = [];
const bridgeStatusResult = { running: true, port: 3100 };

const handler = createBridgeHandler({
  json, readBody,
  bridgeStatus: async () => bridgeStatusResult,
  startBridge: async (opts) => { calls.push({ startBridge: opts }); return { ok: true, message: 'started' }; },
  stopBridge: async () => ({ ok: true }),
  restartBridge: async (opts) => { calls.push({ restartBridge: opts }); return { ok: true }; },
  startComponent: async (id) => ({ ok: true, id }),
  runLaunchAction: async (action, body) => ({ ok: true, action, body }),
  launchSnowLuma: async () => ({ ok: true, message: 'snow' }),
  watchStartupCompletion: () => { calls.push({ watchStartupCompletion: true }); },
  findSnowLumaInstall: () => ({ ok: false, tried: [{ path: 'C:/nope', ok: false }] }),
  normalizeSnowLumaInstall: (picked) => (String(picked).includes('ok') ? { root: picked, launcher: 'launcher.bat' } : null),
  snowLumaMissingReport: ({ picked, tried }) => ({ code: 'SNOWLUMA_NOT_FOUND', title: '未找到', error: `找不到 ${picked || ''}`, hint: '先安装', tried }),
  saveQqConfig: (patch) => { saved.push(patch); },
  currentDshUrl: () => 'http://127.0.0.1:6520',
  bridgeStaleReason: () => '',
  startSchedulerNow: () => ({ running: true }),
  platformStartState: () => ({ qq: false }),
  callBridge: async (suffix, opts) => ({ ok: true, status: 200, data: { suffix, opts } }),
  refreshBiliToQq: async () => ({ ok: true, refreshed: true }),
});

function res() { return { statusCode: 200, body: null, headers: {} }; }
async function invoke(req) {
  calls.length = 0;
  const r = res();
  await handler(req, r);
  const records = calls.splice(0, calls.length);
  return {
    r,
    records,
    responses: records.filter((x) => x.status !== undefined),
    started: records.filter((x) => x.startBridge),
    watched: records.filter((x) => x.watchStartupCompletion),
  };
}

// GET / status
{
  const { r } = await invoke({ method: 'GET' });
  assert.deepEqual(r.body.status, bridgeStatusResult);
  const { r: r2 } = await invoke({ method: 'POST', body: JSON.stringify({ action: 'status' }) });
  assert.deepEqual(r2.body.status, bridgeStatusResult);
}

// 未知 action
{
  const { responses } = await invoke({ method: 'POST', body: JSON.stringify({ action: 'nope' }) });
  assert.equal(responses[0].status, 400);
}

// start / stop / restart
{
  const { r, started } = await invoke({ method: 'POST', body: JSON.stringify({ action: 'start' }) });
  assert.deepEqual(started[0].startBridge, { dshWebUrl: 'http://127.0.0.1:6520' });
  assert.equal(r.body.message, 'started');
}

// detect-snowluma：用户选的路径只验证该路径
{
  const { r, responses } = await invoke({ method: 'POST', body: JSON.stringify({ action: 'detect-snowluma', path: 'C:/bad' }) });
  assert.equal(responses[0].body.ok, false);
  assert.equal(responses[0].body.code, 'SNOWLUMA_NOT_FOUND');
  assert.equal(r.body.ok, false);
  assert.equal(saved.length, 0);
  const { r: r2 } = await invoke({ method: 'POST', body: JSON.stringify({ action: 'detect-snowluma', path: 'C:/ok' }) });
  assert.equal(r2.body.ok, true);
  assert.deepEqual(saved.pop(), { snowluma: { launcherPath: 'C:/ok', allowLaunch: true } });
}

// refresh-bili
{
  const { r } = await invoke({ method: 'POST', body: JSON.stringify({ action: 'refresh-bili' }) });
  assert.equal(r.body.refreshed, true);
}

// start-all：启动 + 弹窗
{
  const { r, watched } = await invoke({ method: 'POST', body: JSON.stringify({ action: 'start-all' }) });
  assert.equal(r.body.pending, true);
  assert.equal(r.body.scheduler.running, true);
  assert.equal(watched.length, 1);
}

assert.throws(() => createBridgeHandler({ json, readBody }), /缺少依赖/);

console.log('✓ test-bridge-control-route');
