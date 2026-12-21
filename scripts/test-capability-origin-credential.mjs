#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S2 G2 修复测试：生产来源 resolveOrigin（回合来源可信标记）与异步 credentials.resolve 的 credentialPresence。
 *  - 纯映射：唤醒理由 / wait 事件 → owner|spontaneous|external|system（只可证实 owner 才 owner，未知一律 external）；
 *  - 标记：begin 才能写 owner；injected 只降不升；缺失/损坏/过期/清掉 → external；新回合可按本次来源重写（无静态污染）；
 *  - 生产 resolver 工厂 + 能力服务：owner 可付费（execute 1）；外部注入/外部回合/未知/过期 → PAID_NOT_ALLOWED 且 execute 零增量；
 *    默认（没注入 resolver）→ external；本地免费不受影响；
 *  - credentialPresence async：真值→健康 ready + 状态面 configured:true；缺失/异常→unconfigured；只回布尔、值不泄漏；
 *  - 生产接线静态断言（lib/index.js 不默认 owner、async credentialPresence、true await resolve；宿主/桥接可信写入点）。
 * 数据根只用 os.tmpdir() 的 genzai-cap-* 临时目录，结束清理；零真实付费/网络调用。
 * 运行：node scripts/test-capability-origin-credential.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAIN_TURN_ORIGIN_TTL_MS, mainTurnOriginPath, originForWakeReason, originForWaitEvent, resolveMainTurnOrigin,
  beginMainTurn, noteMainTurnInjected, clearMainTurnOrigin, ensureMainTurnStart, createProductionOriginResolver,
} from '../src/subsystems/main-turn-origin.js';
import { appendConsoleMessage, takeConsoleMessages } from '../src/subsystems/console-inbox.js';
import { createCapabilityService } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js';
import { makeManifest, makeSpyHooks, freeSpeakManifest, paidImageManifest, IMAGE_REF } from './fixtures/capabilities/fake-adapters.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0; let passed = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); } }
const roots = [];
function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-cap-'));
  if (!path.resolve(dir).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()) || !path.basename(dir).startsWith('genzai-cap-')) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir); return dir;
}
const READY = () => ({ state: 'ready', reasons: [] });
const T0 = Date.parse('2026-12-19T04:00:00Z');

try {
  console.log('## 1. 纯映射：唤醒理由 / wait 事件（保守白名单）');
  {
    ok(originForWakeReason('manual') === 'owner', 'manual（主人立刻唤醒/手动唤醒）→ owner');
    for (const r of ['self', 'intent', 'rhythm-self', 'rhythm-active', 'rhythm-other']) ok(originForWakeReason(r) === 'spontaneous', `${r} → spontaneous`);
    for (const r of ['plan', 'alarm', 'startup', 'watchdog', 'resume', 'offline-resume', 'lease']) ok(originForWakeReason(r) === 'system', `${r} → system`);
    for (const r of ['request', 'command', 'mailbox', 'memory-forget', 'owner-code', 'console', '', 'unknown-reason', null]) ok(originForWakeReason(r) === 'external', `唤醒理由 ${JSON.stringify(r)} → external（无法证明主人发起）`);
    ok(originForWaitEvent('owner-wake', {}) === 'owner', 'wait: owner-wake → owner');
    ok(originForWaitEvent('rhythm', {}) === 'spontaneous', 'wait: rhythm → spontaneous');
    ok(originForWaitEvent('alarm', {}) === 'system', 'wait: alarm → system');
    for (const ev of ['request', 'command', 'memory-forget', 'mailbox', 'owner-code', 'lease', 'error', '', 'unknown']) ok(originForWaitEvent(ev, {}) === 'external', `wait: ${ev || '(空)'} → external`);
    ok(originForWaitEvent('console', { messages: [{ origin: 'owner' }, { origin: 'owner' }] }) === 'owner', 'wait: console 整批 origin=owner → owner');
    ok(originForWaitEvent('console', { messages: [{ origin: 'owner' }, { origin: 'external' }] }) === 'external', 'wait: console 混入 external → external（就低）');
    ok(originForWaitEvent('console', { messages: [{ origin: 'owner' }, {}] }) === 'external', 'wait: console 有缺 origin 的旧条目 → external');
    ok(originForWaitEvent('console', { messages: [{ origin: 'system' }] }) === 'system', 'wait: console 整批 system → system');
    ok(originForWaitEvent('console', { messages: [{ origin: 'spontaneous' }] }) === 'spontaneous', 'wait: console 整批 spontaneous → spontaneous');
    ok(originForWaitEvent('console', { messages: [] }) === 'external', 'wait: console 空批 → external');
  }

  console.log('## 2. 回合来源标记生命周期（缺失/损坏/过期→external；只降不升；新回合重写）');
  {
    const charDir = tempRoot();
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 }) === 'external', '无标记（未开始/未知）→ external');
    ok(resolveMainTurnOrigin({ characterDir: '', now: T0 }) === 'external', '无角色目录 → external');

    beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'console', now: T0 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 10 }) === 'owner', 'begin owner（主人控制台/手机主人私聊）→ owner');
    ok(JSON.parse(fs.readFileSync(mainTurnOriginPath(charDir), 'utf8')).origin === 'owner', '标记文件写入 owner');
    ok(!fs.readFileSync(mainTurnOriginPath(charDir), 'utf8').includes('prompt'), '标记文件不含正文/密钥，只含来源元数据');

    noteMainTurnInjected({ characterDir: charDir, origin: 'external', reason: 'wait:mailbox', now: T0 + 20 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 30 }) === 'external', 'owner 回合内注入 QQ/信箱等 external 事件 → 降级 external（当回合不能付费）');
    noteMainTurnInjected({ characterDir: charDir, origin: 'owner', reason: 'console-steer', now: T0 + 40 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 50 }) === 'external', '非 owner 回合内主人插话（injected owner）→ 不升级（仍 external）');

    beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'console', now: T0 + 60 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 70 }) === 'owner', '下一个新回合由 owner prompt 开始 → 重新写 owner（无上一轮污染）');
    noteMainTurnInjected({ characterDir: charDir, origin: 'system', reason: 'pet', now: T0 + 80 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 90 }) === 'system', 'owner 回合内注入 system（桌宠后台/看门狗）→ 降级 system');
    beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'console', now: T0 + 100 });
    noteMainTurnInjected({ characterDir: charDir, origin: 'spontaneous', reason: 'wait:rhythm', now: T0 + 110 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 120 }) === 'spontaneous', 'owner 回合内注入 spontaneous（节律/自选）→ 降级 spontaneous');

    beginMainTurn({ characterDir: charDir, origin: 'external', reason: 'wake:request', now: T0 + 200 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 210 }) === 'external', '新回合来源 external → external（覆盖旧 owner/system）');
    beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'x', now: T0 + 300, ttlMs: 1000 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 1300 }) === 'external', '标记过期 → external');
    beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'x', now: T0 + 400 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 400 + MAIN_TURN_ORIGIN_TTL_MS + 1 }) === 'external', '默认 TTL(30 分钟) 过期 → external');
    beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'x', now: T0 + 500 });
    clearMainTurnOrigin({ characterDir: charDir });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 510 }) === 'external', 'clearMainTurnOrigin（turn/end/stop）→ external');
    noteMainTurnInjected({ characterDir: charDir, origin: 'owner', reason: 'late-owner', now: T0 + 520 });
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 530 }) === 'external', '无有效标记时 injected owner 也不升级（只写 external）');
    beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'x', now: T0 + 600 });
    fs.writeFileSync(mainTurnOriginPath(charDir), '{broken json');
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 610 }) === 'external', '损坏标记文件 → external');
    fs.writeFileSync(mainTurnOriginPath(charDir), JSON.stringify({ schemaVersion: 1, origin: 'owner', expiresAt: T0 + 999999 }));
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 620 }) === 'owner', '合法标记可读（形状校验通过）');
    fs.writeFileSync(mainTurnOriginPath(charDir), JSON.stringify({ schemaVersion: 1, origin: 'god-mode', expiresAt: T0 + 999999 }));
    ok(resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 630 }) === 'external', '非法 origin 值 → external');

    // turn/start：无标记写入 external；已有合法 owner 标记保留
    clearMainTurnOrigin({ characterDir: charDir });
    const m1 = ensureMainTurnStart({ characterDir: charDir, now: T0 + 700 });
    ok(m1 && m1.origin === 'external' && resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 710 }) === 'external', 'turn/start 到达但无标记（被未知路径直接 prompt）→ 写 external');
    beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'console', now: T0 + 800 });
    const m2 = ensureMainTurnStart({ characterDir: charDir, now: T0 + 810 });
    ok(m2 && m2.origin === 'owner' && resolveMainTurnOrigin({ characterDir: charDir, now: T0 + 820 }) === 'owner', 'turn/start 时已有合法 owner 标记 → 保留');

    // 生产 resolver 工厂
    const rOwner = createProductionOriginResolver({ readCurrentCharacter: () => ({ dir: charDir }), now: () => T0 + 830 });
    ok(rOwner() === 'owner', '生产 resolver 工厂：读当前角色目录标记 → owner');
    noteMainTurnInjected({ characterDir: charDir, origin: 'external', reason: 'wait:request', now: T0 + 840 });
    ok(rOwner() === 'external', '生产 resolver：外部事件注入后 → external');
    ok(createProductionOriginResolver({ readCurrentCharacter: () => null, now: () => T0 })() === 'external', '生产 resolver：无当前角色 → external');
    ok(createProductionOriginResolver({ readCurrentCharacter: () => { throw new Error('boom'); }, now: () => T0 })() === 'external', '生产 resolver：读角色异常 → external（不抛）');
  }

  console.log('## 3. 生产路径能力服务：owner 可付费；external/不确定/过期/清空 → PAID_NOT_ALLOWED 零请求；默认 external');
  const paidAdapter = (overrides = {}) => {
    const spy = makeSpyHooks({
      health: READY,
      estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }),
      execute: () => ({ status: 'succeeded', result: { media: [IMAGE_REF], revisedPrompt: 'fake' } }),
      settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }),
      ...overrides,
    });
    return { adapter: { manifest: paidImageManifest(), hooks: spy.hooks }, calls: spy.calls };
  };
  const newPaidService = async ({ dataHome, charDir, clock, adapter, extra = {} }) => {
    const svc = createCapabilityService({
      dataHome, adapters: [adapter.adapter], rejected: [], autoTick: false, now: () => clock.now, tzOffsetMinutes: 480, pluginLog: () => {},
      ...(charDir ? { resolveOrigin: createProductionOriginResolver({ readCurrentCharacter: () => ({ dir: charDir }), now: () => clock.now }) } : {}),
      ...extra,
    });
    await svc.ensureReady();
    await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 }, paidAdapters: { 'cloud.fake.image': { enabled: true } } });
    return svc;
  };
  {
    const dataHome = tempRoot(); const charDir = tempRoot(); const clock = { now: T0 };
    const paid = paidAdapter();
    const svc = await newPaidService({ dataHome, charDir, clock, adapter: paid });
    try {
      const args = (key) => ({ action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', idempotencyKey: key });
      const ctx = { scope: 'main', session: 'sess-prod' };
      // 未标记（如回合开始前/未知路径）→ external → 付费被拒零调用
      const n0 = await svc.invoke('run', args('prod-key-0000'), ctx);
      ok(n0.ok === false && n0.error.code === 'CAPABILITY_PAID_NOT_ALLOWED' && paid.calls.execute === 0, '生产路径：无来源标记 → external → PAID_NOT_ALLOWED，execute 零调用');
      // 主人控制台/手机主人私聊：deliverConsole(origin owner) → beginMainTurn(owner) → owner
      beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'console', now: clock.now });
      const n1 = await svc.invoke('run', args('prod-key-0001'), ctx);
      ok(n1.ok === true && n1.status === 'succeeded' && n1.usage.settledCostMicros === 200000 && paid.calls.execute === 1, '生产路径：可信 owner 回合 → 付费成功并结算，execute=1');
      // QQ 外部请求经 wait 返回进入同一回合 → 降级 external；即便参数硬塞 origin:owner 也没用（被 strict 拒）
      noteMainTurnInjected({ characterDir: charDir, origin: originForWaitEvent('request', {}), reason: 'wait:request', now: clock.now + 10 });
      const n2 = await svc.invoke('run', args('prod-key-0002'), ctx);
      ok(n2.ok === false && n2.error.code === 'CAPABILITY_PAID_NOT_ALLOWED' && paid.calls.execute === 1, '生产路径：owner 回合被外部事件注入 → external → 付费被拒且 execute 零增量');
      const injectedOwner = await svc.invoke('run', { ...args('prod-key-0003'), origin: 'owner' }, ctx);
      ok(injectedOwner.ok === false && injectedOwner.error.code === 'CAPABILITY_INVALID_ARGS' && paid.calls.execute === 1, '生产路径：外部注入后模型硬塞 origin:owner → INVALID_ARGS，零调用');
      // 外部事件开的新回合 → external
      beginMainTurn({ characterDir: charDir, origin: originForWakeReason('mailbox'), reason: 'wake:mailbox', now: clock.now + 20 });
      const n3 = await svc.invoke('run', args('prod-key-0004'), ctx);
      ok(n3.ok === false && n3.error.code === 'CAPABILITY_PAID_NOT_ALLOWED' && paid.calls.execute === 1, '生产路径：信箱/他人转交开启的新回合 → external → 拒绝');
      // 主人新一回合（新的 owner prompt）→ 重新 owner，不受上一轮 external 污染
      beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'console', now: clock.now + 30 });
      const n4 = await svc.invoke('run', args('prod-key-0005'), ctx);
      ok(n4.ok === true && paid.calls.execute === 2, '生产路径：之后新的主人回合 → 重新 owner 可付费（无静态字段污染）');
      // 节律/自选新回合 → spontaneous（付费需一次性授权 → 拒）
      beginMainTurn({ characterDir: charDir, origin: 'spontaneous', reason: 'wake:rhythm', now: clock.now + 40 });
      const n5 = await svc.invoke('run', args('prod-key-0006'), ctx);
      ok(n5.ok === false && n5.error.code === 'CAPABILITY_PAID_NOT_ALLOWED' && paid.calls.execute === 2, '生产路径：节律/自选回合 → spontaneous → 付费拒绝');
      // 系统后台新回合 → system（无授权 → 付费拒）
      beginMainTurn({ characterDir: charDir, origin: 'system', reason: 'pet', now: clock.now + 50 });
      const n6 = await svc.invoke('run', args('prod-key-0007'), ctx);
      ok(n6.ok === false && n6.error.code === 'CAPABILITY_PAID_NOT_ALLOWED' && paid.calls.execute === 2, '生产路径：桌宠后台/系统回合 → system → 付费拒绝（本地免费仍可）');
      // 本地免费适配器在 external 回合仍可按既有权限用（来源只闸付费）
      // 回合结束清标记 → 之后查询/工具调用 → external
      beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'console', now: clock.now + 60 });
      clearMainTurnOrigin({ characterDir: charDir });
      const n7 = await svc.invoke('run', args('prod-key-0008'), ctx);
      ok(n7.ok === false && n7.error.code === 'CAPABILITY_PAID_NOT_ALLOWED' && paid.calls.execute === 2, '生产路径：turn/end 清标记后 → external → 拒绝');
      // 过期
      beginMainTurn({ characterDir: charDir, origin: 'owner', reason: 'console', now: clock.now });
      clock.now += MAIN_TURN_ORIGIN_TTL_MS + 1000;
      const n8 = await svc.invoke('run', args('prod-key-0009'), ctx);
      ok(n8.ok === false && n8.error.code === 'CAPABILITY_PAID_NOT_ALLOWED' && paid.calls.execute === 2, '生产路径：owner 标记过期（无 turn/end 的崩溃/丢失事件）→ external → 拒绝');
      ok(paid.calls.execute === 2, '所有非 owner 路径 execute 零增量（总共只执行 owner 两笔）');
    } finally { svc.close(); }
  }
  {
    // 没有注入 resolveOrigin 的服务 → 默认 external（fail-closed）：付费拒；免费仍可
    const dataHome = tempRoot(); const clock = { now: T0 };
    const paid = paidAdapter();
    const svc = await newPaidService({ dataHome, clock, adapter: paid });
    try {
      const r = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, { scope: 'main', session: 's' });
      ok(r.ok === false && r.error.code === 'CAPABILITY_PAID_NOT_ALLOWED' && paid.calls.execute === 0, '服务未注入来源解析器 → 默认 external（不再默认 owner）→ 付费拒绝、零调用');
    } finally { svc.close(); }
    const freeSpy = makeSpyHooks({ health: READY });
    const svc2 = createCapabilityService({ dataHome: tempRoot(), adapters: [{ manifest: freeSpeakManifest(), hooks: freeSpy.hooks }], rejected: [], autoTick: false, pluginLog: () => {} });
    await svc2.ensureReady();
    try {
      const r = await svc2.invoke('run', { action: 'run', capability: 'speak', params: { text: 'hi' } }, { scope: 'main', session: 's' });
      ok(r.ok === true && r.usage.settledCostMicros === 0 && freeSpy.calls.execute === 1, '默认 external 来源下本地免费适配器仍可正常执行（不写金额账本）');
      ok(JSON.stringify(r).includes('"origin":"external"') || JSON.stringify(r).includes('"origin": "external"'), '免费调用 trace.origin=external（不冒充 owner）');
    } finally { svc2.close(); }
  }

  console.log('## 4. console-inbox 可信 origin 字段（wait 返回 console 判定用）');
  {
    const charDir = tempRoot();
    const a = appendConsoleMessage(charDir, { id: 'm-owner', at: T0, text: '主人在控制台说', origin: 'owner' }, { now: T0 });
    const b = appendConsoleMessage(charDir, { id: 'm-ext', at: T0 + 1, text: '外部来源', origin: 'external' }, { now: T0 + 1 });
    const c = appendConsoleMessage(charDir, { id: 'm-legacy', at: T0 + 2, text: '旧条目无 origin' }, { now: T0 + 2 });
    const d = appendConsoleMessage(charDir, { id: 'm-bad', at: T0 + 3, text: '非法 origin 被丢弃', origin: 'god-mode' }, { now: T0 + 3 });
    ok(a.ok === true && a.entry.origin === 'owner' && b.entry.origin === 'external', 'append 带合法 origin（owner/external）保留');
    ok(c.ok === true && !('origin' in c.entry), 'append 不传 origin → 不写该字段（旧条目形状兼容）');
    ok(d.ok === true && !('origin' in d.entry), '非法 origin 值被忽略（不写）');
    const taken = takeConsoleMessages(charDir, { limit: 10, now: T0 + 10 });
    const byId = Object.fromEntries(taken.messages.map((m) => [m.id, m]));
    ok(byId['m-owner']?.origin === 'owner' && byId['m-ext']?.origin === 'external' && !('origin' in (byId['m-legacy'] || {})) && !('origin' in (byId['m-bad'] || {})), 'take 读回：合法 origin 保留，旧/非法条目无 origin（后续映射为 external）');
    ok(originForWaitEvent('console', { messages: taken.messages }) === 'external', '一批 console 混有 owner+external/未知 → external（就低）');
  }

  console.log('## 5. credentialPresence 异步真值/缺失/异常（不泄密）');
  {
    const sentinel = 'fixture-credential-SENTINEL-0001';
    const credAdapter = (credentialPresence, extra = {}) => {
      const spy = makeSpyHooks({
        estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }),
        execute: () => ({ status: 'succeeded', result: { media: [IMAGE_REF] } }),
        settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }),
      });
      // 不传 health → 走 manifest.health.checks（credentials → FAKE_IMAGE_API_KEY）。
      return { adapter: { manifest: paidImageManifest(), hooks: spy.hooks }, calls: spy.calls };
    };
    // (a) async true，真的 await 到 Promise 解析后的非空值 → ready + configured:true
    {
      let awaited = false;
      const paid = credAdapter();
      const svc = createCapabilityService({
        dataHome: tempRoot(), adapters: [paid.adapter], rejected: [], autoTick: false, pluginLog: () => {},
        credentialPresence: async (ref) => { await new Promise((r) => setTimeout(r, 5)); awaited = true; return ref === 'FAKE_IMAGE_API_KEY' ? sentinel : ''; },
      });
      await svc.ensureReady(); await svc.refreshHealth({ force: true });
      const health = svc.registry.get('cloud.fake.image').health;
      ok(awaited === true && health.state === 'ready' && health.reasons.length === 0, '异步 credentialPresence 真值（Promise 解析到非空）→ 健康 ready（不再误判未配置）');
      const report = await svc.statusReport();
      const pub = report.adapters.find((a) => a.id === 'cloud.fake.image');
      ok(pub.secrets[0].ref === 'FAKE_IMAGE_API_KEY' && pub.secrets[0].configured === true && !('value' in pub.secrets[0]), '状态面：凭据引用名 + configured:true（只布尔，无值字段）');
      ok(!JSON.stringify(report).includes(sentinel), '状态面/健康/错误均不含凭据值（脱敏）');
      svc.close();
    }
    // (b) async false（空值）→ unconfigured + MISSING_CREDENTIAL；configured:false
    {
      const paid = credAdapter();
      const svc = createCapabilityService({ dataHome: tempRoot(), adapters: [paid.adapter], rejected: [], autoTick: false, pluginLog: () => {}, credentialPresence: async () => { await Promise.resolve(); return ''; } });
      await svc.ensureReady(); await svc.refreshHealth({ force: true });
      const health = svc.registry.get('cloud.fake.image').health;
      ok(health.state === 'unconfigured' && health.reasons.some((r) => r.code === 'MISSING_CREDENTIAL'), '异步 credentialPresence 返回空 → unconfigured + MISSING_CREDENTIAL');
      const report = await svc.statusReport();
      ok(report.adapters.find((a) => a.id === 'cloud.fake.image').secrets[0].configured === false, '状态面 configured:false（缺失）');
      svc.close();
    }
    // (c) async throw → 当未配置，不抛、不泄密
    {
      const paid = credAdapter();
      const svc = createCapabilityService({ dataHome: tempRoot(), adapters: [paid.adapter], rejected: [], autoTick: false, pluginLog: () => {}, credentialPresence: async () => { throw new Error(`credentials backend failed: ${sentinel}`); } });
      await svc.ensureReady(); await svc.refreshHealth({ force: true });
      const health = svc.registry.get('cloud.fake.image').health;
      ok(health.state === 'unconfigured' && health.reasons.some((r) => r.code === 'MISSING_CREDENTIAL'), '异步 credentialPresence 抛错 → 当未配置（unconfigured），不冒 ready');
      const report = await svc.statusReport();
      ok(report.adapters.find((a) => a.id === 'cloud.fake.image').secrets[0].configured === false && !JSON.stringify(report).includes(sentinel), '凭据服务异常：configured:false，异常文本/值不进状态面');
      svc.close();
    }
    // (d) 走 resolveCredential 回退（同步/异步）也 await，只回布尔
    {
      const paid = credAdapter();
      const svc = createCapabilityService({ dataHome: tempRoot(), adapters: [paid.adapter], rejected: [], autoTick: false, pluginLog: () => {}, resolveCredential: async (ref) => (ref === 'FAKE_IMAGE_API_KEY' ? sentinel : null) });
      await svc.ensureReady(); await svc.refreshHealth({ force: true });
      const health = svc.registry.get('cloud.fake.image').health;
      ok(health.state === 'ready', 'resolveCredential 返回 Promise 非空值 → 同样 await → ready');
      ok(!JSON.stringify(await svc.statusReport()).includes(sentinel), 'resolveCredential 路径值不泄漏');
      svc.close();
    }
    // (e) 可选凭据 required:false 缺失不影响 ready
    {
      const m = makeManifest({ id: 'local.fake.opt', capability: 'speak', secrets: [{ ref: 'OPTIONAL_REF', purpose: 'optional fixture', required: false }], checks: [{ id: 'optcred', kind: 'credentials', target: 'OPTIONAL_REF', hint: '可选凭据缺失', required: false }] });
      const spy = makeSpyHooks({ estimate: () => ({ ok: true, quantity: 1, unit: 'request', estimateMicros: 0 }) });
      const svc = createCapabilityService({ dataHome: tempRoot(), adapters: [{ manifest: m, hooks: spy.hooks }], rejected: [], autoTick: false, pluginLog: () => {}, credentialPresence: async () => false });
      await svc.ensureReady(); await svc.refreshHealth({ force: true });
      ok(svc.registry.get('local.fake.opt').health.state === 'ready', 'required:false 的凭据检查失败不阻断 ready');
      svc.close();
    }
  }

  console.log('## 6. 生产接线静态断言（lib/index.js 不再默认 owner / async credentials；宿主与桥接可信写入）');
  {
    const idx = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'index.js'), 'utf8');
    ok(/resolveOrigin:\s*createProductionOriginResolver\(\{\s*readCurrentCharacter\s*\}\)/.test(idx), 'lib/index.js：createCapabilityService 注入 resolveOrigin=createProductionOriginResolver({readCurrentCharacter})');
    ok(/credentialPresence:\s*async\s*\(ref\)\s*=>/.test(idx) && /typeof creds\.resolve === 'function' \? await creds\.resolve\(ref\)/.test(idx), 'lib/index.js：credentialPresence 是 async 并 await creds.resolve(ref)');
    ok(!/typeof v\.then !== 'function'/.test(idx), 'lib/index.js：已移除同步判断 Promise 的旧写法（不再误判 false）');
    ok(idx.includes('createProductionOriginResolver') && idx.includes("from '../../../src/subsystems/main-turn-origin.js'"), 'lib/index.js 引入 main-turn-origin（src 纯/文件模块）');
    const svcSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'service.js'), 'utf8');
    ok(/let origin = 'external';\s*\n\s*try \{\s*\n\s*if \(typeof options\.resolveOrigin === 'function'\)/.test(svcSrc), 'service.js：originOf 默认 external（fail-closed），不再默认 owner');
    ok(/async function credentialConfigured\(ref\)/.test(svcSrc) && /await options\.credentialPresence\(ref\)/.test(svcSrc) && /await credentialConfigured\(ref\)/.test(svcSrc), 'service.js：credentialConfigured/健康检查统一 await 异步 credentialPresence');
    ok(/secrets: await Promise\.all/.test(svcSrc) && /adapters: await Promise\.all\(sortedRegistry\(\)\.map\(\(e\) => publicAdapter/.test(svcSrc), 'service.js：statusReport 的 secrets.configured 也走异步真值');
    const mc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems', 'supervisor', 'main-control.js'), 'utf8');
    ok(mc.includes("import { beginMainTurn, noteMainTurnInjected, clearMainTurnOrigin, originForWakeReason }") && mc.includes('async function deliverConsole(text, { block = \'\', parts = null, inboxId = \'\', characterId = \'\', origin = \'external\' } = {})'), 'main-control.js：deliverConsole 收可信 origin 参数（缺省 external）');
    ok(mc.includes('origin: safeOrigin') && /beginMainTurn\(\{ characterDir: chDir, origin: safeOrigin, reason: 'console' \}\)/.test(mc) && /if \(turnWasActive\) noteMainTurnInjected/.test(mc), 'main-control.js：新回合 begin / 活跃回合 steer 只降不升');
    ok((mc.match(/beginMainTurn\(\{ characterDir: chDir/g) || []).length >= 5 && mc.includes('origin: \'spontaneous\', reason: \'wake:self\'') && mc.includes('origin: \'spontaneous\', reason: \'wake:rhythm\''), 'main-control.js：各可信 prompt 路径（自选/节律/唤醒/恢复/console）在 prompt 前写来源');
    ok(mc.includes("clearMainTurnOrigin({ characterDir: current.dir })") && /noteMainTurnInjected\(\{ characterDir: chDir, origin: originForWakeReason\(itemForKernel\.reason\)/.test(mc), 'main-control.js：停止时清标记；wake steer 按理由映射来源');
    const ml = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems', 'supervisor', 'main-loop.js'), 'utf8');
    ok(ml.includes('ensureMainTurnStart({ characterDir: runtime.main.chDir })') && ml.includes('clearMainTurnOrigin({ characterDir: runtime.main.chDir })'), 'main-loop.js：turn/start 无标记写 external；turn/end 清标记');
    ok((ml.match(/beginMainTurn\(\{ characterDir: chDir, origin: originForWakeReason\('resume'\)/g) || []).length === 2, 'main-loop.js：两处恢复/续接 prompt 前写 system 来源');
    const rec = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems', 'supervisor', 'reconcile.js'), 'utf8');
    ok(rec.includes("noteMainTurnInjected({ characterDir: runtime.main.chDir, origin: 'system', reason: 'stuck-steer' })"), 'reconcile.js：看门狗 steer 按 system 只降级');
    const cc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'console-chat-service.js'), 'utf8');
    ok(/origin:\s*'owner'/.test(cc) && /deliverConsole\(block, \{ parts, inboxId, characterId, origin: 'owner' \}\)/.test(cc), 'console-chat-service.js：电脑控制台/手机主人私聊显式传 owner（收件箱+deliverConsole）');
    const mg = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'mobile-groups.js'), 'utf8');
    ok(mg.includes("const turnOrigin = fromRole === 'owner' ? 'owner' : (fromRole === 'system' ? 'system' : 'external')") && /origin: turnOrigin/.test(mg), 'mobile-groups.js：手机群只有 fromRole=owner 算 owner，其它角色/system 非主人');
    const pb = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'pet-brain.js'), 'utf8');
    ok((pb.match(/origin: 'system'/g) || []).length >= 4, 'pet-brain.js：桌宠互动/电脑任务/恢复投递全部标 system');
    const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'routes', 'subsystems.js'), 'utf8');
    ok(bridge.includes("import { noteMainTurnInjected, originForWaitEvent } from '../../subsystems/main-turn-origin.js'") && /noteMainTurnInjected\(\{ characterDir: chDir, origin: originForWaitEvent\(event, payload\)/.test(bridge), 'bridge waitForMainEvent：sendJson 统一按事件可信来源降级回合标记');
    ok(/\.\.\.\(item\.origin \? \{ origin: item\.origin \} : \{\}\)/.test(bridge), 'bridge wait 返回 console 消息时带上 origin（供就低映射）');
    const inbox = fs.readFileSync(path.join(ROOT, 'src', 'subsystems', 'console-inbox.js'), 'utf8');
    ok(/MAIN_TURN_ORIGINS\.includes\(origin\) \? \{ origin \}/.test(inbox) && /MAIN_TURN_ORIGINS\.includes\(item\?\.origin\) \? \{ origin: item\.origin \}/.test(inbox), 'console-inbox：可选 origin 字段（白名单、旧条目兼容）');
  }
} catch (error) {
  failures += 1;
  console.error('❌ 未捕获异常：', error?.stack || error);
} finally {
  for (const dir of roots) { try { if (path.resolve(dir).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()) && path.basename(dir).startsWith('genzai-cap-')) fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}
console.log(failures ? `\n❌ test-capability-origin-credential：${passed} passed, ${failures} failed` : `\n✅ test-capability-origin-credential 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
