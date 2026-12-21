#!/usr/bin/env node
/**
 * test-local-text-route.mjs —— P76-S3：/local-text 路由契约（原 P37 Ollama 路由已退役）。
 * 只测纯 handler + 假 textCenter：不跑真实脚本/模型/启动服务，不写真实数据。
 * 钉住：GET 返回 DSH 真源状态；主人写操作鉴权；refresh/test/assignments/launcher/launcher-run；
 *       旧 settings/sync/start-service 返回 410 LOCAL_TEXT_LEGACY_RETIRED；错误脱敏。
 */
import assert from 'node:assert/strict';
import { createLocalTextHandler } from '../lib/routes/local-text.js';

let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }

function fakeCenter(overrides = {}) {
  const calls = [];
  const state = { ok: true, source: 'dsh', catalog: { ok: true, providers: [{ id: 'qwen4-kvmem' }], models: [], default: null }, assignments: {}, roles: [], background: [] };
  const base = {
    async getPageState() { calls.push(['getPageState']); return state; },
    async probe() { calls.push(['probe']); return { ...state, checkedAt: 'probe' }; },
    async test(body) { calls.push(['test', body]); return { ok: true, provider: body.provider, model: body.model, ms: 5, text: '正常' }; },
    async assign(body) { calls.push(['assign', body]); return { ok: true, assignments: body.textAssignments }; },
    async saveLauncher(body) { calls.push(['saveLauncher', body]); return { ok: true, config: { enabled: body.enabled === true, executable: body.executable || '', args: body.args || [] } }; },
    async runLauncher(body) { calls.push(['runLauncher', body]); return body.confirm === true ? { ok: true, started: true, ms: 3 } : { ok: false, code: 'QWEN4_LAUNCH_CONFIRM_REQUIRED', error: '需要主人确认' }; },
  };
  return { calls, center: { ...base, ...overrides }, state };
}

function makeHandler({ center = fakeCenter().center, body = '{}', readBodyImpl = null } = {}) {
  const res = { status: 0, body: null };
  const handler = createLocalTextHandler({
    json: (target, status, data) => { target.status = status; target.body = data; },
    readBody: readBodyImpl || (async () => body),
    textCenter: center, localText: null, pluginLog: () => {},
  });
  return { handler, res };
}
const req = (method = 'GET', headers = {}) => ({ method, headers });

// 1) GET：只读 DSH 真源状态，兼容旧调用方 checkedAt/legacyService 字段
{
  const { center } = fakeCenter();
  const { handler, res } = makeHandler({ center });
  await handler(req('GET'), res);
  eq(res.status, 200, 'GET 200');
  eq(res.body.ok, true, 'GET ok');
  eq(res.body.source, 'dsh', 'GET 来源为 DSH');
  eq(res.body.catalog.ok, true, 'GET 带 DSH 目录');
  eq(res.body.legacyService.readonly, true, 'GET 标旧服务只读');
  ok(typeof res.body.checkedAt === 'string', 'GET 带 checkedAt');
}
// 2) 未装配 textCenter：503 UNAVAILABLE，不退回旧 Ollama 逻辑
{
  const { handler, res } = makeHandler({ center: null });
  await handler(req('GET'), res);
  eq(res.status, 503, '未装配 GET 503');
  eq(res.body.code, 'CAPABILITY_UNAVAILABLE', '未装配错误码');
  const post = makeHandler({ center: null });
  await post.handler(req('POST', {}), post.res);
  eq(post.res.status, 503, '未装配 POST 503');
}
// 3) 主人鉴权：角色/渠道令牌头一律 403 CONSOLE_ONLY
{
  for (const header of ['x-agent-token', 'x-qq-token', 'x-wechat-token', 'x-local-text-token', 'x-capability-token', 'x-mobile-token', 'x-pet-token']) {
    const { center, calls } = fakeCenter();
    const { handler, res } = makeHandler({ center });
    await handler(req('POST', { [header]: 'fake' }), res);
    eq(res.status, 403, `带 ${header} 的写请求 403`);
    eq(res.body.code, 'CONSOLE_ONLY', '拒绝码 CONSOLE_ONLY');
    eq(calls.length, 0, '被拒请求零业务调用');
  }
}
// 4) refresh/probe
{
  const { center, calls } = fakeCenter();
  const { handler, res } = makeHandler({ center });
  await handler(req('POST', {}), res); // body default '{}' -> action ''
  eq(res.status, 400, '空 action 400');
  const h2 = makeHandler({ center, body: JSON.stringify({ action: 'refresh' }) });
  await h2.handler(req('POST', {}), h2.res);
  eq(h2.res.status, 200, 'refresh 200');
  eq(h2.res.body.checkedAt, 'probe', 'refresh 返回 probe 后状态');
  ok(calls.some(([name]) => name === 'probe'), 'refresh 调用 textCenter.probe');
}
// 5) test 参数透传
{
  const { center, calls } = fakeCenter();
  const { handler, res } = makeHandler({ center, body: JSON.stringify({ action: 'test', provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4', extra: 'ignored' }) });
  await handler(req('POST', {}), res);
  eq(res.status, 200, 'test 200');
  eq(res.body.ok, true, 'test ok');
  const testCall = calls.find(([name]) => name === 'test');
  eq(testCall[1].action, 'test', '透传 action');
  eq(testCall[1].provider, 'qwen4-kvmem', '透传 provider');
  eq(testCall[1].model, 'kvmem-polystrata-qwen4', '透传 model');
}
// 6) assignments：成功原样状态码；失败 400 透传
{
  const { center, calls } = fakeCenter();
  const target = { main: { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' } };
  const { handler, res } = makeHandler({ center, body: JSON.stringify({ action: 'assignments', textAssignments: target }) });
  await handler(req('POST', {}), res);
  eq(res.status, 200, 'assignments 200');
  eq(res.body.ok, true, 'assignments ok');
  eq(calls.find(([name]) => name === 'assign')[1].textAssignments, target, '透传 textAssignments');
  const bad = fakeCenter({ async assign() { return { ok: false, status: 400, code: 'CAPABILITY_INVALID_ARGS', error: '目录里没有', hint: '重选' }; } });
  const h2 = makeHandler({ center: bad.center, body: JSON.stringify({ action: 'assignments', textAssignments: { main: { provider: 'ghost', model: 'x' } } }) });
  await h2.handler(req('POST', {}), h2.res);
  eq(h2.res.status, 400, '无效分配 400');
  eq(h2.res.body.code, 'CAPABILITY_INVALID_ARGS', '无效分配码');
  eq(h2.res.body.hint, '重选', '无效分配 hint 透传');
}
// 7) launcher / launcher-run 确认
{
  const { center } = fakeCenter();
  const h1 = makeHandler({ center, body: JSON.stringify({ action: 'launcher', enabled: true, executable: 'D:/apps/qwen4/server.exe', args: ['--port', '18200'] }) });
  await h1.handler(req('POST', {}), h1.res);
  eq(h1.res.status, 200, 'launcher 保存 200');
  eq(h1.res.body.config.enabled, true, 'launcher 配置保存返回');
  const h2 = makeHandler({ center, body: JSON.stringify({ action: 'launcher-run' }) });
  await h2.handler(req('POST', {}), h2.res);
  eq(h2.res.body.ok, false, 'launcher-run 无 confirm 拒绝');
  eq(h2.res.body.code, 'QWEN4_LAUNCH_CONFIRM_REQUIRED', 'launcher-run 缺确认码');
  const h3 = makeHandler({ center, body: JSON.stringify({ action: 'launcher-run', confirm: true }) });
  await h3.handler(req('POST', {}), h3.res);
  eq(h3.res.body.ok, true, 'launcher-run 显式 confirm 才执行');
}
// 8) 旧动作退役：settings / sync / start-service → 410，不写配置/不执行脚本
{
  for (const action of ['settings', 'sync', 'start-service']) {
    const { center, calls } = fakeCenter();
    const { handler, res } = makeHandler({ center, body: JSON.stringify({ action }) });
    await handler(req('POST', {}), res);
    eq(res.status, 410, `旧 ${action} 返回 410 Gone`);
    eq(res.body.code, 'LOCAL_TEXT_LEGACY_RETIRED', '旧动作退役码');
    ok(String(res.body.error).includes('统一在 DSH 配置'), '退役说明指向 DSH 统一配置');
    eq(calls.length, 0, '旧动作零业务调用');
  }
}
// 9) 方法/请求体/未知动作/内部异常
{
  const { handler, res } = makeHandler({});
  await handler(req('PUT', {}), res);
  eq(res.status, 405, 'PUT 405');
  eq(res.body.code, 'LOCAL_TEXT_METHOD', '方法错误码');
  const badJson = makeHandler({ body: 'not-json' });
  await badJson.handler(req('POST', {}), badJson.res);
  eq(badJson.res.status, 400, '坏 JSON 400');
  eq(badJson.res.body.code, 'LOCAL_TEXT_BODY', '坏 JSON 码');
  const unknown = makeHandler({ body: JSON.stringify({ action: 'sync-other' }) });
  await unknown.handler(req('POST', {}), unknown.res);
  eq(unknown.res.status, 400, '未知动作 400');
  eq(unknown.res.body.code, 'LOCAL_TEXT_ACTION', '未知动作码');
  const throwing = fakeCenter({ async probe() { const e = new Error('内部细节'); e.code = 'CAPABILITY_INTERNAL'; e.hint = '稍后再试'; throw e; } });
  const hThrow = makeHandler({ center: throwing.center, body: JSON.stringify({ action: 'refresh' }) });
  await hThrow.handler(req('POST', {}), hThrow.res);
  eq(hThrow.res.status, 200, '业务异常按旧约定 200+ok:false');
  eq(hThrow.res.body.ok, false, '业务异常 ok:false');
  eq(hThrow.res.body.code, 'CAPABILITY_INTERNAL', '业务异常 code');
  eq(hThrow.res.body.hint, '稍后再试', '业务异常 hint');
}
console.log(`✅ test-local-text-route 通过（${checks} 项断言）`);
