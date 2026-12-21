#!/usr/bin/env node
/**
 * P41-R5：控制台「交付」卡的宿主路由（lib/routes/deliveries.js）。
 *  - GET 转发到桥接 /api/socialV2/deliveries（带控制台令牌，由 callBridge 负责）
 *  - POST 只认 send / resend / operator-send；非法 action 不转发
 *  - 桥接失败时把 code/error/hint 透传给页面（不吞成 200）
 * 不启动真实桥接：callBridge 用桩。
 */
import assert from 'node:assert/strict';
import { createDeliveriesHandler } from '../lib/routes/deliveries.js';

let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };
const fakeRes = () => ({
  status: 0, body: '',
  writeHead(code) { this.status = code; },
  end(data) { this.body = String(data ?? ''); },
});
const json = (res, status, data) => { res.status = status; res.body = JSON.stringify(data); };
const readBody = async (req) => req.__body ?? '';

const calls = [];
let bridgeResult = { ok: true, status: 200, data: { ok: true, enabled: true, pending: [], recent: [] } };
const handler = createDeliveriesHandler({
  json, readBody,
  callBridge: async (pathname, opts = {}) => { calls.push({ pathname, ...opts }); return bridgeResult; },
});

// 1) GET 转发
{
  const res = fakeRes();
  await handler({ method: 'GET' }, res);
  ok(res.status === 200, 'GET 200');
  const body = JSON.parse(res.body);
  ok(body.ok === true && body.enabled === true, 'GET 透传桥接数据');
  ok(calls.at(-1).pathname === '/api/socialV2/deliveries', 'GET 打到正确路径');
}

// 2) 桥接失败透传
{
  bridgeResult = { ok: false, status: 502, data: { ok: false, code: 'DELIVERY_BRIDGE', error: '桥接没启动', hint: '先启动桥接' } };
  const res = fakeRes();
  await handler({ method: 'GET' }, res);
  ok(res.status === 502, 'GET 失败保留 502');
  ok(JSON.parse(res.body).code === 'DELIVERY_BRIDGE', 'GET 失败保留 code');
  bridgeResult = { ok: true, status: 200, data: { ok: true, pending: [] } };
}

// 3) 非法方法 / 非法 action 不转发
{
  const before = calls.length;
  const res = fakeRes();
  await handler({ method: 'PUT' }, res);
  ok(res.status === 405 && JSON.parse(res.body).code === 'DELIVERY_METHOD', 'PUT 405');
  const res2 = fakeRes();
  await handler({ method: 'POST', __body: JSON.stringify({ action: 'nuke' }) }, res2);
  ok(res2.status === 400 && JSON.parse(res2.body).code === 'DELIVERY_ACTION', '未知 action 400');
  ok(calls.length === before, '非法请求不转发到桥接');
  const res3 = fakeRes();
  await handler({ method: 'POST', __body: '{bad json' }, res3);
  ok(res3.status === 400 && JSON.parse(res3.body).code === 'DELIVERY_JSON', '坏 JSON 400');
}

// 4) send / resend / operator-send 转发字段
{
  const res = fakeRes();
  await handler({ method: 'POST', __body: JSON.stringify({ action: 'send', item: '2' }) }, res);
  ok(calls.at(-1).body.action === 'send' && calls.at(-1).body.item === '2', 'send 转发 item');
  ok(JSON.parse(res.body).ok === true, 'send 200');

  const res2 = fakeRes();
  await handler({ method: 'POST', __body: JSON.stringify({ action: 'resend', item: 'cmd-x#1' }) }, res2);
  ok(calls.at(-1).body.action === 'resend' && calls.at(-1).body.item === 'cmd-x#1', 'resend 转发 item');

  const res3 = fakeRes();
  await handler({ method: 'POST', __body: JSON.stringify({ action: 'operator-send', path: '<本机路径>' }) }, res3);
  ok(calls.at(-1).body.action === 'operator-send' && calls.at(-1).body.path === '<本机路径>', 'operator-send 转发 path');
}

// 5) 桥接 4xx 原样透传（错误码/提示不能被吞）
{
  bridgeResult = { ok: false, status: 403, data: { ok: false, code: 'DELIVERY_PATH_DENIED', error: '这个位置属于配置/凭据', hint: '换一个文件' } };
  const res = fakeRes();
  await handler({ method: 'POST', __body: JSON.stringify({ action: 'operator-send', path: '<本机路径>' }) }, res);
  ok(res.status === 403 && JSON.parse(res.body).code === 'DELIVERY_PATH_DENIED', '403 透传');
  ok(JSON.parse(res.body).hint === '换一个文件', 'hint 透传');
}

console.log(`\n✓ test-deliveries-api：${pass} 项通过`);
