// @domain release
// P77-S2：新发行版更新接口 /api/release-update 路由契约（旧 /api/updates 保留到 S11），状态/动作/拒绝的 HTTP 映射。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOps2Handlers } from '../plugins/dsh-genzai-sim-agi/lib/routes/ops2.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
const ok = (cond, label, extra = '') => {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
};
function makeRes() {
  const state = { status: 0, body: null };
  return { state, res: { writeHead(status) { state.status = status; }, end(body) { try { state.body = JSON.parse(body); } catch { state.body = body; } }, setHeader() {} } };
}
async function call(handler, method, body) {
  const { state, res } = makeRes();
  const req = { method, url: '/', headers: {} };
  const readBody = async () => (body === undefined ? '' : JSON.stringify(body));
  await handler(req, res, readBody);
  return state;
}
const calls = [];
const responses = {
  check: { state: 'available', code: 'UPDATE_AVAILABLE', ok: true },
  download: { state: 'staged', code: 'UPDATE_PENDING_RESTART', ok: true },
  cancel: { state: 'idle', code: 'UPDATE_CANCELLED', ok: true },
  rollback: { state: 'staged', code: 'UPDATE_ROLLBACK_PENDING_RESTART', ok: true },
};
const fake = {
  status: () => ({ ok: true, state: 'unconfigured', code: 'UPDATE_UNCONFIGURED', install: { kind: 'distribution' } }),
  check: async () => { calls.push(['check']); return responses.check; },
  download: async () => { calls.push(['download']); return responses.download; },
  cancel: async () => { calls.push(['cancel']); return responses.cancel; },
  rollback: async ({ txn } = {}) => { calls.push(['rollback', txn]); return responses.rollback; },
};
let currentBody = '';
const deps = {
  json: (res, status, body) => { res.writeHead(status); res.end(JSON.stringify(body)); },
  readBody: async () => currentBody,
  platforms: {}, updates: {}, readUnified: () => ({}), saveUnified: () => {}, tokenBudget: {}, releaseUpdates: fake,
};
const handlers = createOps2Handlers(deps);
ok(typeof handlers.releaseUpdate === 'function', 'createOps2Handlers 暴露 releaseUpdate handler');
ok(typeof handlers.updates === 'function', '旧 updates handler 仍保留');
const post = async (body) => {
  currentBody = typeof body === 'string' ? body : JSON.stringify(body);
  const { state, res } = makeRes();
  await handlers.releaseUpdate({ method: 'POST', url: '/', headers: {} }, res, deps.readBody);
  return { status: state.status, body: state.body };
};
{
  const { state, res } = makeRes();
  await handlers.releaseUpdate({ method: 'GET', url: '/', headers: {} }, res, async () => '');
  ok(state.status === 200 && state.body.state === 'unconfigured', 'GET /release-update → 200 状态（无源为 unconfigured）');
}
{
  let out = await post({ action: 'check' });
  ok(out.status === 200 && out.body.state === 'available' && calls.some((c) => c[0] === 'check'), 'POST check → 200 available');
  calls.length = 0;
  out = await post({ action: 'download' });
  ok(out.status === 200 && out.body.state === 'staged' && calls[0]?.[0] === 'download', 'POST download → 200 staged');
  calls.length = 0;
  out = await post({ action: 'apply' });
  ok(out.status === 200 && out.body.state === 'staged' && calls[0]?.[0] === 'download', 'POST apply 兼容别名走同一 download');
  calls.length = 0;
  out = await post({ action: 'cancel' });
  ok(out.status === 200 && out.body.state === 'idle' && calls[0]?.[0] === 'cancel', 'POST cancel → 200 idle/取消');
  calls.length = 0;
  out = await post({ action: 'rollback', txn: 'rel-abc' });
  ok(out.status === 200 && calls[0]?.[0] === 'rollback' && calls[0]?.[1] === 'rel-abc', 'POST rollback 按 txn 透传');
  out = await post({ action: 'rollback', id: 'rel-id' });
  ok(calls.at(-1)?.[1] === 'rel-id', 'POST rollback 兼容 id 字段');
  // 拒绝类：dev-workspace / unknown / unconfigured → 409（检查仍返回 200）。
  responses.download = { state: 'dev-workspace', code: 'UPDATE_DEV_WORKSPACE', ok: true };
  out = await post({ action: 'apply' });
  ok(out.status === 409 && out.body.code === 'UPDATE_DEV_WORKSPACE', '开发工作区 apply → 409/UPDATE_DEV_WORKSPACE');
  responses.download = { state: 'blocked', code: 'UPDATE_INSTALL_UNKNOWN', ok: true };
  out = await post({ action: 'download' });
  ok(out.status === 409 && out.body.code === 'UPDATE_INSTALL_UNKNOWN', '无凭证目录 download → 409/UPDATE_INSTALL_UNKNOWN');
  responses.download = { state: 'unconfigured', code: 'UPDATE_UNCONFIGURED', ok: true };
  out = await post({ action: 'download' });
  ok(out.status === 409 && out.body.code === 'UPDATE_UNCONFIGURED', '未配置源 download → 409/UPDATE_UNCONFIGURED');
  responses.download = { state: 'failed-verify', code: 'UPDATE_SHA256_MISMATCH', error: 'x', hint: 'y', ok: true };
  out = await post({ action: 'download' });
  ok(out.status === 200 && out.body.state === 'failed-verify', '校验失败 → 200 状态 failed-verify（由 state/code 驱动 UI）');
  responses.rollback = { state: 'dev-workspace', code: 'UPDATE_DEV_WORKSPACE', ok: true };
  out = await post({ action: 'rollback' });
  ok(out.status === 409 && out.body.code === 'UPDATE_DEV_WORKSPACE', '开发工作区 rollback → 409/UPDATE_DEV_WORKSPACE');
  responses.rollback = { state: 'staged', code: 'UPDATE_ROLLBACK_PENDING_RESTART', ok: true };
  out = await post({ action: 'nope' });
  ok(out.status === 400 && out.body.code === 'UPDATE_UNKNOWN_ACTION', '未知 action → 400 UPDATE_UNKNOWN_ACTION');
  out = await post('{not-json');
  ok(out.status === 400 && out.body.code === 'UPDATE_BAD_JSON', '非法 JSON → 400 UPDATE_BAD_JSON');
  {
    const { state, res } = makeRes();
    await handlers.releaseUpdate({ method: 'PUT', url: '/', headers: {} }, res, async () => '');
    ok(state.status === 405 && state.body.code === 'UPDATE_METHOD', 'PUT → 405 UPDATE_METHOD');
  }
  {
    const { state, res } = makeRes();
    currentBody = '[]';
    await handlers.releaseUpdate({ method: 'POST', url: '/', headers: {} }, res, deps.readBody);
    ok(state.status === 400 && state.body.code === 'UPDATE_BAD_JSON', '非对象 JSON → 400');
  }
}
{
  const noService = createOps2Handlers({ ...deps, releaseUpdates: null });
  const { state, res } = makeRes();
  await noService.releaseUpdate({ method: 'GET', url: '/', headers: {} }, res, async () => '');
  ok(state.status === 503 && state.body.code === 'UPDATE_ENGINE_UNAVAILABLE', '未装配服务 → 503 UPDATE_ENGINE_UNAVAILABLE（不静默 404）');
}
{
  const failing = { ...fake, check: async () => { throw new Error('/absolute/path secret detail'); } };
  const h = createOps2Handlers({ ...deps, releaseUpdates: failing });
  const { state, res } = makeRes();
  currentBody = '{"action":"check"}';
  await h.releaseUpdate({ method: 'POST', url: '/', headers: {} }, res, deps.readBody);
  ok(state.status === 500 && state.body.code === 'UPDATE_INTERNAL' && !JSON.stringify(state.body).includes('/absolute/path'), '内部异常脱敏为 UPDATE_INTERNAL，不回显路径');
}
{
  const api = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'api.js'), 'utf8');
  const register = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'register.js'), 'utf8');
  const index = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'index.js'), 'utf8');
  ok(/exact\('release-update',\s*h\.releaseUpdate\)/.test(api), 'api.js 注册 exact release-update');
  ok(api.includes("exact('updates', h.updates)"), 'api.js 保留旧 updates 路由');
  ok(register.includes('releaseUpdate: ops2Handlers.releaseUpdate'), 'register.js 把新 handler 接入 API 表');
  ok(index.includes('createReleaseUpdateService') && index.includes('releaseUpdates') && index.includes('recoverOnStartup'), 'index.js 装配新服务并做启动恢复');
  ok(index.includes("config?.updates?.releaseSource"), 'index.js 从统一配置读官方发布源（不接受请求体任意 URL）');
  ok(index.includes('log: pluginLog') && /createReleaseUpdateService\(\{[\s\S]{0,500}log: pluginLog/.test(index), 'index.js 日志注入键为 log');
  const store = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'store.js'), 'utf8');
  ok(store.includes("releaseSource: 'github:genzai-project/dsh-genzai-sim-agi'"), '默认配置 releaseSource 指向官方仓库 GitHub Release（单一真源在 store.js）');
}
console.log(`✅ test-release-update-api：${passed} 项通过`);
