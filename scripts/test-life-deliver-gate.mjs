#!/usr/bin/env node
// @domain config-security,bridge,qq
/**
 * P75-R4 / D5-BP74-02：/api/socialV2/deliver 的生命闸门（睡眠冻结发送）。
 * 真实 route-assembly + 真实 owner-delivery handler；lifeGate / 发送 / 网图全部是假实现与 os.tmpdir() 夹具，
 * 不读真实 data/config，不发真实消息。
 * 预期：睡眠时 send / resend / image → 403 LIFE_SLEEPING 且无发送、无交付记录；action=list 与 GET /deliveries 不被误伤；
 * 醒着时原主人私聊交付与鉴权/总闸/限频限制不变。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridgeRouteMap } from '../src/bridge/route-assembly.js';
import { createOwnerDeliveryRoutes } from '../src/bridge/routes/owner-delivery.js';
import { lifeSleepingDenial } from '../src/life-gate.js';
import {
  inspectItem, listPending, recordDelivery, recordFailure, findDelivered,
  rateCheck, commitSendTime, recentRecords, readDeliveryState,
} from '../src/owner-delivery-store.js';

let checks = 0;
const ok = (cond, label, extra = '') => {
  checks += 1;
  assert.ok(cond, `${label}${extra ? ` (${extra})` : ''}`);
};
const eq = (a, b, label) => { checks += 1; assert.deepEqual(a, b, label); };

const group = new Proxy({}, { get: () => () => {} });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-life-deliver-'));
try {
  const charDir = path.join(tmp, 'characters', 'char-life');
  const paintRoot = path.join(tmp, 'paint');
  const workRoot = path.join(tmp, '_work');
  const outsideRoot = path.join(tmp, 'outside');
  for (const dir of [charDir, paintRoot, workRoot, outsideRoot, path.join(tmp, 'data'), path.join(charDir, 'subsystems')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
  const ownerPng = path.join(paintRoot, 'life-ref.png');
  const webPng = path.join(tmp, 'web-image.png');
  fs.writeFileSync(ownerPng, PNG);
  fs.writeFileSync(webPng, PNG);
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(charDir, 'subsystems', 'commands.json'), JSON.stringify({
    version: 1, seq: 1,
    items: [{
      id: 'cmd-20261219-0001', target: 'paint', state: 'done', goal: '测试交付', updatedAt: nowIso,
      result: { ok: true, summary: '出图', artifacts: [ownerPng] },
    }],
  }, null, 2));

  const cfg = {
    ownerQQ: '10001',
    socialV2: {
      delivery: { enabled: true, maxPer10Min: 10, maxPerHour: 20, webImageEnabled: true },
      tools: { sendFile: true },
    },
    subsystems: { paint: { outputDir: paintRoot } },
  };

  const state = { sleeping: true };
  const lifeCalls = [];
  const sent = [];
  let webCalls = 0;
  let capabilityGate = { ok: true };
  let sendImpl = async ({ kind, filePath, name }) => {
    sent.push({ kind, filePath, name });
    return { messageId: `mid-${sent.length}`, via: kind === 'image' ? 'image' : 'file' };
  };
  // 与 console-boot 的 lifeGate 同语义的假实现：睡眠时一律返回标准 403 LIFE_SLEEPING 拒绝体。
  const lifeGate = async (req, url) => {
    const body = req && typeof req === 'object' && req.__body ? req.__body : {};
    lifeCalls.push({ action: String(body.action ?? ''), path: String(url?.pathname ?? '') });
    if (!state.sleeping) return null;
    return lifeSleepingDenial('QQ/微信/子系统对外发送或派单');
  };

  const ownerDeliveryRoutes = createOwnerDeliveryRoutes({
    getCfg: () => cfg,
    readBody: async (req) => (req && req.__body ? req.__body : {}),
    log: () => {},
    appendActivity: () => {},
    principalFor: (key, token) => (token === 'tok-qq' && key === 'private:10001' ? { id: 'qq', kind: 'qq', key } : null),
    requireCapability: () => capabilityGate,
    toolEnabled: () => cfg.socialV2.tools.sendFile !== false,
    currentCharacterDir: () => charDir,
    characterDirForKey: () => charDir,
    workspaceRoot: () => tmp,
    listPending, inspectItem, recordDelivery, recordFailure: recordFailure, findDelivered,
    rateCheck, commitSendTime, recentRecords,
    fetchWebImage: async () => { webCalls += 1; return { ok: true, path: webPng, ext: '.png', bytes: PNG.length }; },
    deleteTempFile: () => {},
    sendAttachment: (args) => sendImpl(args),
    isConnectionError: () => false,
    lifeGate,
  });
  const routeDeps = {
    ownerDeliveryRoutes,
    lifeGate: async () => { throw new Error('route-assembly 不应在 handler 之前吞掉 action=list'); },
  };
  for (const key of [
    'biliRoutes', 'adminRoutes', 'roleRoutes', 'presetRoutes', 'planAlarmRoutes', 'dshModelRoutes',
    'socialV1Routes', 'slangRoutes', 'voiceRoutes', 'voiceSendRoutes', 'consoleHandlers',
    'socialV2InfoRoutes', 'socialV2AdminRoutes', 'socialV2SessionRoutes', 'socialV2ReadRoutes',
    'socialV2GroupRoutes', 'socialV2SendRoutes', 'socialV2StickerTools', 'socialV2StickerSend',
    'socialV2ObserveRoutes', 'socialV2WaitRoutes', 'socialV2HomeToolRoutes', 'socialV2QqNoteRoutes',
    'socialV2TokenRoutes', 'subsystemRoutes', 'socialV2MemoryRoutes', 'socialV2SlangToolRoutes',
    'lifecycleRoutes', 'notificationRoutes', 'imageRoutes', 'sendRoutes', 'memoryCardRoutes',
    'stickerAdminRoutes', 'wechatToolRoutes', 'wechatControlRoutes', 'wechatOverviewRoutes',
    'wechatNoteRoutes',
  ]) routeDeps[key] = group;
  routeDeps.tokenHandler = () => {};
  const routes = createBridgeRouteMap(routeDeps);

  function callRoute(method, pathname, req) {
    const matched = routes.match(method, pathname);
    ok(Boolean(matched && typeof matched.handler === 'function'), `route-assembly 装配了 ${method} ${pathname}`);
    return new Promise((resolve) => {
      matched.handler(req, {}, new URL(`http://127.0.0.1${pathname}`), (data, status) => resolve({ data, status: status || 200 }));
    });
  }
  const callDeliver = (body, { token = 'tok-qq', method = 'POST' } = {}) => callRoute(method, '/api/socialV2/deliver', {
    method, headers: token === null ? {} : { 'x-agent-token': token }, __body: body,
  });
  const callDeliveries = (method = 'GET', body = {}) => callRoute(method, '/api/socialV2/deliveries', {
    method, headers: {}, __body: body,
  });
  const delivered = () => (readDeliveryState(charDir).delivered || []);

  // ── 1) 睡眠：只读 list 与 GET /deliveries 不被误伤 ───────────────────────────────────────
  const list1 = await callDeliver({ key: 'private:10001', action: 'list' });
  ok(list1.status === 200 && list1.data.ok === true && list1.data.count === 1, '睡眠中 action=list 正常返回待交付清单', JSON.stringify(list1.data).slice(0, 240));
  eq(lifeCalls.length, 0, 'action=list 不触发 lifeGate（只读不拦）');
  const itemId = list1.data.items[0].item;
  const consoles = await callDeliveries('GET');
  ok(consoles.status === 200 && consoles.data.ok === true && consoles.data.enabled === true, '睡眠中 GET /api/socialV2/deliveries 正常');
  eq(lifeCalls.length, 0, 'GET /deliveries 不触发 lifeGate');

  // ── 2) 睡眠：send / resend / image 全部 403 LIFE_SLEEPING，无发送、无交付记录、无网图抓取 ──────
  for (const [label, body] of [
    ['send', { key: 'private:10001', action: 'send', item: itemId }],
    ['resend', { key: 'private:10001', action: 'resend', item: itemId }],
    ['image', { key: 'private:10001', action: 'image', url: 'https://example.invalid/a.png' }],
  ]) {
    const before = lifeCalls.length;
    const r = await callDeliver(body);
    ok(r.status === 403 && r.data && r.data.code === 'LIFE_SLEEPING', `睡眠中 ${label} → 403 LIFE_SLEEPING`, JSON.stringify(r));
    ok(lifeCalls.length === before + 1 && lifeCalls[lifeCalls.length - 1].action === label, `睡眠中 ${label} 确实经过 handler 的 lifeGate`);
  }
  eq(sent.length, 0, '睡眠中 send/resend/image 均未调用发送');
  eq(webCalls, 0, '睡眠中 image 未抓取网图（闸门先于副作用）');
  eq(delivered().length, 0, '睡眠中 send/resend/image 均未产生交付记录');

  // 未知 action 不是发送动作：不应被 lifeGate 拦成 LIFE_SLEEPING（仍走原 400 DELIVERY_ACTION）
  {
    const before = lifeCalls.length;
    const r = await callDeliver({ key: 'private:10001', action: 'drop' });
    ok(r.status === 400 && r.data && r.data.code === 'DELIVERY_ACTION', '未知 action 仍走原 400，不被生命闸门改写');
    eq(lifeCalls.length, before, '未知 action 不触发 lifeGate');
  }

  // ── 3) 睡眠时原鉴权/总闸/能力限制保持原顺序与错误码（lifeGate 不被调用） ───────────────────
  {
    const before = lifeCalls.length;
    const badToken = await callDeliver({ key: 'private:10001', action: 'send', item: itemId }, { token: 'bad' });
    ok(badToken.status === 403 && badToken.data.code === 'DELIVERY_PRINCIPAL', '睡眠中无效令牌仍 403 DELIVERY_PRINCIPAL');
    const wrongKey = await callDeliver({ key: 'group:123456', action: 'send', item: itemId });
    ok(wrongKey.status === 403 && wrongKey.data.code === 'DELIVERY_OWNER_ONLY', '睡眠中非主人私聊 key 仍 403 DELIVERY_OWNER_ONLY');
    cfg.socialV2.delivery.enabled = false;
    const disabled = await callDeliver({ key: 'private:10001', action: 'send', item: itemId });
    ok(disabled.status === 403 && disabled.data.code === 'DELIVERY_DISABLED', '睡眠中交付总闸关闭仍 403 DELIVERY_DISABLED');
    cfg.socialV2.delivery.enabled = true;
    cfg.socialV2.tools.sendFile = false;
    const toolOff = await callDeliver({ key: 'private:10001', action: 'send', item: itemId });
    ok(toolOff.status === 403 && toolOff.data.code === 'DELIVERY_DISABLED', '睡眠中 sendFile 工具关仍 403 DELIVERY_DISABLED');
    cfg.socialV2.tools.sendFile = true;
    capabilityGate = { ok: false, status: 403, code: 'SUBSYSTEM_CAPABILITY', error: 'no cap' };
    const noCap = await callDeliver({ key: 'private:10001', action: 'send', item: itemId });
    ok(noCap.status === 403 && noCap.data.code === 'SUBSYSTEM_CAPABILITY', '睡眠中缺 qq.send 能力仍 403 SUBSYSTEM_CAPABILITY');
    capabilityGate = { ok: true };
    eq(lifeCalls.length, before, '鉴权/总闸/能力失败在 lifeGate 之前返回（不泄露睡眠态）');
  }

  // ── 4) 醒着：原主人私聊交付/重发/网图正常，list 与 GET 仍正常 ─────────────────────────────
  state.sleeping = false;
  {
    const listA = await callDeliver({ key: 'private:10001', action: 'list' });
    ok(listA.status === 200 && listA.data.count === 1, '醒着 list 正常');
    const send = await callDeliver({ key: 'private:10001', action: 'send', item: itemId });
    ok(send.status === 200 && send.data.ok === true, '醒着 send 成功');
    eq(sent.length, 1, '醒着 send 调用发送一次');
    ok(delivered().some((d) => d.itemId === send.data.item.item), '醒着 send 落交付记录');
    const resend = await callDeliver({ key: 'private:10001', action: 'resend', item: itemId });
    ok(resend.status === 200 && resend.data.ok === true && sent.length === 2, '醒着重发成功且再调用发送一次');
    const image = await callDeliver({ key: 'private:10001', action: 'image', url: 'https://example.invalid/a.png' });
    ok(image.status === 200 && image.data.ok === true && webCalls === 1 && sent.length === 3, '醒着网图发送成功');
    const listB = await callDeliver({ key: 'private:10001', action: 'list' });
    ok(listB.status === 200 && listB.data.count === 0, '发完后 list 显示剩余 0');
    const consoleAwake = await callDeliveries('GET');
    ok(consoleAwake.status === 200 && consoleAwake.data.recent.length >= 1, '醒着控制台读数包含最近交付');
  }

  // ── 5) 再次睡眠：已有历史的 resend 也被冻结，无新增发送/记录 ──────────────────────────────
  state.sleeping = true;
  {
    const sentBefore = sent.length;
    const deliveredBefore = delivered().length;
    const resend = await callDeliver({ key: 'private:10001', action: 'resend', item: itemId });
    ok(resend.status === 403 && resend.data.code === 'LIFE_SLEEPING', '有历史记录的 resend 在睡眠中仍 403 LIFE_SLEEPING');
    eq(sent.length, sentBefore, '睡眠 resend 不调用发送');
    eq(delivered().length, deliveredBefore, '睡眠 resend 不改交付记录');
  }

  // ── 6) 静态接线：console-boot 把同一 routeLifeGate 投给 ownerDeliveryRoutes；route-assembly 不整条拦 /deliver ──
  {
    const cb = fs.readFileSync('src/bridge/console-boot.js', 'utf8');
    ok(/import\s*\{[^}]*\blifeSleepingDenial\b[^}]*\}\s*from\s*'\.\.\/life-gate\.js'/.test(cb),
      'console-boot 实际 import 了 lifeSleepingDenial（此前缺失会被 catch 吞成 ReferenceError → 闸门静默失效）');
    ok(/createOwnerDeliveryRoutes\(\{[\s\S]*?\blifeGate\b/.test(cb), 'console-boot 给 createOwnerDeliveryRoutes 注入了 lifeGate');
    ok(/createBridgeRouteMap\(\{[\s\S]*?\blifeGate: async \(req, url\) => routeLifeGate\(req, url\)/.test(cb), 'console-boot 的路由级 lifeGate 与交付共用 routeLifeGate');
    ok(/const routeLifeGate = async \(req, url\) =>/.test(cb) && /isLifeSleeping\(dir\)/.test(cb) && /lifeSleepingDenial/.test(cb), 'routeLifeGate 读目标 key/角色目录 life.json 并返回统一 LIFE_SLEEPING 拒绝体');

    // 假 ownerDelivery + 假 lifeGate：POST /api/socialV2/deliver 交给 handler 按 action 过闸，不在路由层一刀切（list 不被误伤）
    let fakeDeliverCalls = 0;
    let fakeGateCalls = 0;
    const fakeRoutes = createBridgeRouteMap({
      ...Object.fromEntries([...Object.keys(routeDeps)].map((k) => [k, group])),
      ownerDeliveryRoutes: {
        agentDeliver: (req, res, url, sendJson) => { fakeDeliverCalls += 1; sendJson({ ok: true, via: 'fake-owner-delivery' }); },
        consoleDeliveries: (req, res, url, sendJson) => sendJson({ ok: true }),
      },
      lifeGate: async () => { fakeGateCalls += 1; return lifeSleepingDenial('route-level'); },
      tokenHandler: () => {},
    });
    const matched = fakeRoutes.match('POST', '/api/socialV2/deliver');
    await new Promise((resolve) => {
      matched.handler({ method: 'POST', headers: {}, __body: { action: 'list' } }, {}, new URL('http://127.0.0.1/api/socialV2/deliver'), (data) => {
        ok(data && data.via === 'fake-owner-delivery', '路由层未用 blanket 出站闸拦截 /api/socialV2/deliver（交给 handler 按 action 判定）');
        resolve();
      });
    });
    ok(fakeDeliverCalls === 1 && fakeGateCalls === 0, '假 ownerDelivery 被调用一次、路由级假 lifeGate 调用 0 次');
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`✅ test-life-deliver-gate 通过（${checks} 项断言）`);
