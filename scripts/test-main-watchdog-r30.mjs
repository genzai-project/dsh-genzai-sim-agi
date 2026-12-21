#!/usr/bin/env node
// @domain main
/**
 * test-main-watchdog-r30.mjs —— P74 真机 R30 修复回归：主循环旧“卡住自动 safe steer”退场 + 软提醒退场 + 等待返回刷新进展时钟。
 * 时间线复现：turn 11:02 开始 → 多次事件化 wait（共 13+ 分钟）→ rhythm/console 事件返回后 2 秒内 tick，
 * 旧配置 kernel.autoSteerStuck=true → 零自动 sessions.prompt/零 steer/零 turn-stuck；
 * 真正非等待长静默也不自动提醒；手动“收一下”/手动 restart/显式开启的自动 restart 仍可用；等待中/返回后 lastProgressAt 已刷新。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { appendConsoleMessage } from '../src/subsystems/console-inbox.js';
import { normalizeKernelConfig } from '../src/subsystems/config.js';
import { STUCK_STEER_TEXT, planTurnRecovery } from '../src/subsystems/turn-watchdog.js';

let passed = 0, failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (a, b, label) => ok(a === b, label, `（实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}）`);
const MIN = 60_000;

// 1) 配置兼容：默认 autoSteerStuck=false；旧配置显式 true 仍能读回（结构兼容），但 supervisor 硬停用。
eq(normalizeKernelConfig(null).autoSteerStuck, false, '默认 kernel.autoSteerStuck=false（旧自动 safe steer 退场）');
eq(normalizeKernelConfig({ autoSteerStuck: true }).autoSteerStuck, true, '旧配置 autoSteerStuck:true 仍可读回（兼容，不改结构）');
eq(normalizeKernelConfig(null).autoRestartStuck, false, 'autoRestartStuck 默认仍关');
// 纯函数契约保持（手动/显式档位）：autoSteerStuck:false 不再自动 safe；显式 autoRestartStuck 仍可在恢复窗口后 restart。
{
  const now = 1_000_000;
  const off = planTurnRecovery({ stuck: true, now, stuckEpisodeAt: 0, autoSteerStuck: false, autoRestartStuck: false });
  ok(off.action === 'none' && off.episodeAt === now, '纯函数：autoSteerStuck=false 不再自动 safe（只记 episode）');
  const rs = planTurnRecovery({ stuck: true, now: now + 6 * MIN, stuckEpisodeAt: now, autoSteerStuck: false, autoRestartStuck: true, stuckRecoverMs: 300000 });
  eq(rs.action, 'restart', '纯函数：显式 autoRestartStuck=true 仍按恢复窗口 restart');
  const ms = planTurnRecovery({ stuck: true, now, stuckEpisodeAt: 0, autoSteerStuck: false, manualMode: 'safe' });
  eq(ms.action, 'safe', '纯函数：手动 safe 仍生效');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-watchdog-r30-'));
const ch = { id: 'char-r30', name: '测试', dir: tmp };
const prompts = [];
const cancels = [];
const known = new Set();
const cfg = {
  ownerQQ: '10001', timezone: 'Asia/Shanghai',
  subsystems: { main: { enabled: true, mode: 'always' } },
  // 旧配置里显式 autoSteerStuck:true（真机旧 state/kernel 配置）也必须不再自动提醒。
  kernel: { residentMain: true, autoSteerStuck: true, autoRestartStuck: false, stuckTurnMs: 720000, stuckRecoverMs: 300000, softTurnLimitMs: 7200000 },
  dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
};
try {
  const ctx = {
    get(name) {
      if (name === 'workspaceController') return { create: async () => ({ workspaceId: 'ws-r30' }), rename: async () => ({}), archiveSession: async () => ({}) };
      if (name === 'sessionController') return {
        inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
        create: async ({ sessionId }) => { known.add(sessionId); return {}; },
        rename: async () => ({}),
        selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
        prompt: async (req) => { prompts.push(req); return { ok: true }; },
        cancel: async (id) => { cancels.push(id); return { ok: true }; },
      };
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx, dshHome: tmp, workRoot: tmp, readQqConfig: () => ({ config: cfg }), readCurrentCharacter: () => ch,
    characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }), pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }), startBridge: null, getSchedulerStatus: () => ({ running: false }),
    tokenBudget: { snapshot: () => ({ usage: { main: { cost: 0, tokens: 0 }, total: { cost: 0, tokens: 0 } }, limits: { main: { cny: null, tokens: null }, total: { cny: null, tokens: null } } }) },
    innerStateService: { snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }), appendHandoffThought: () => ({ ok: true }) },
  });
  await sup.reconcile();
  const sid = sup.status().main.sessionId;
  ok(Boolean(sid), '测试主循环已启动（假会话）');
  const stateOf = () => readSubsystemState(tmp, ch.id);
  const auditText = () => { try { return fs.readFileSync(path.join(tmp, 'subsystems', 'audit.jsonl'), 'utf8'); } catch { return ''; } };
  prompts.length = 0;

  // ── 2) 真实时间线：turn 13+ 分钟前开始；多次事件化 wait 返回后立即 tick；旧 autoSteerStuck=true ──
  const T0 = Date.now() - 16 * MIN;
  sup.observeSessionEvent({ id: sid }, { type: 'turn/start' });
  sup.mainAlias().turn.startedAt = T0; // turn 在 16 分钟前开始（常驻同一回合）
  patchSubsystemState(tmp, ch.id, (s) => {
    s.kernel = { ...(s.kernel || {}), turnStartedAt: T0, lastProgressAt: T0, stuckEpisodeAt: 0 };
    s.mainWaitMode = 'events';
    s.mainWaitingSince = 0;
    s.mainWaitEventDriven = false;
    s.mainWaitStats = { day: '2026-12-19', calls: 3, wakes: 3, bySource: { console: 1, rhythm: 2 }, lastWaitMs: 439373, lastWakeSource: 'rhythm' };
    return s;
  });
  const beforeStaleTick = prompts.length;
  // (a) 旧代码的真实误触发条件：wait 刚返回（waiting=false）+ lastProgressAt/turnStartedAt stale → 若还有自动 safe 就会发 steer。
  const legacy = await sup.maybeRecoverStuckTurn({ now: Date.now() });
  ok(legacy.action !== 'safe' && legacy.mode !== 'safe', 'wait 返回瞬间 tick：不再自动 safe steer（旧配置 autoSteerStuck:true 也硬停用）', JSON.stringify(legacy));
  eq(prompts.length, beforeStaleTick, '零自动 sessions.prompt（没有“你好像卡住了…”）');
  ok(!/"mode":"safe"/.test(auditText()), '没有自动 turn-stuck/safe 审计');
  ok(!JSON.stringify(prompts).includes('先收一下'), '没有旧 STUCK_STEER_TEXT 投递');

  // (b) 真正非等待长静默（stale 30 分钟、非 wait、autoSteerStuck:true）也不自动提醒（旧自动提醒整体退场）。
  patchSubsystemState(tmp, ch.id, (s) => { s.kernel = { ...(s.kernel || {}), lastProgressAt: Date.now() - 30 * MIN, turnStartedAt: Date.now() - 30 * MIN }; return s; });
  sup.mainAlias().turn.startedAt = Date.now() - 30 * MIN;
  const silent = await sup.maybeRecoverStuckTurn({ now: Date.now() });
  ok(silent.action !== 'safe' && prompts.length === beforeStaleTick, '真正非等待长静默：也不发旧自动 safe 提醒（仅观测）', JSON.stringify(silent));
  ok(!/"mode":"safe"/.test(auditText()), '长静默同样没有 turn-stuck/safe');

  // ── 3) 等待返回刷新 kernel.lastProgressAt：真实桥接 wait（假时钟）返回 console 事件 ──
  const mainToken = issuePrincipalToken(tmp, 'main');
  const clock = { t: Date.now() };
  const routes = createSubsystemRoutes({
    readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
    readCurrentCharacter: () => ({ id: ch.id, name: ch.name }),
    currentCharacterDir: () => tmp,
    principalFor: (key, token) => principalForKey(key, token, { characterDir: tmp }),
    getCfg: () => cfg, log: () => {},
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; await new Promise((resolve) => setImmediate(resolve)); },
    waitPollMs: 500,
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const startWait = () => {
    const req = new EventEmitter();
    req.method = 'POST'; req.headers = { 'x-agent-token': mainToken };
    req.body = { key: 'subsystem:main', action: 'wait', timeoutMs: 300000 };
    const done = routes.subsystem(req, {}, { searchParams: new URLSearchParams({ key: 'subsystem:main' }) }, sendJson);
    return { req, done };
  };
  // 第一次 wait：进入后 2 分钟返回 console 事件
  {
    const h = startWait();
    for (let i = 0; i < 10 && !(Number(stateOf().mainWaitingSince) > 0); i += 1) await new Promise((r) => setImmediate(r));
    const waitEnteredAt = Number(stateOf().mainWaitingSince);
    ok(waitEnteredAt > 0 && waitEnteredAt <= clock.t && Number(stateOf().kernel?.lastProgressAt) === waitEnteredAt, '进入 wait：mainWaitingSince 与 kernel.lastProgressAt 同步刷新为 startedAt');
    clock.t += 2 * MIN;
    appendConsoleMessage(tmp, { id: 'cm-r30-1', at: clock.t, text: 'R30 夹具：两分钟后的控制台事件' });
    await h.done;
    const r = responses[responses.length - 1];
    eq(r?.body?.event, 'console', '第一次事件化 wait 返回 console');
    eq(Number(stateOf().kernel?.lastProgressAt), clock.t, 'wait 返回事件时 kernel.lastProgressAt 刷新为返回时刻（不是旧的 bootstrap/turn 时刻）');
    eq(Number(stateOf().mainWaitingSince), 0, '返回后 mainWaitingSince 清零（旧看门狗的诱因仍在，但进展时钟已新）');
    eq(stateOf().mainWaitEventDriven, false, '返回后 mainWaitEventDriven=false');
  }
  // 返回后 2 秒 tick（真机 11:15:22.499 返回 → 11:15:24.551 tick）：不应判卡住
  {
    const r = await sup.maybeRecoverStuckTurn({ now: clock.t + 2000 });
    ok(r.stuck === false && r.action === 'none', 'wait 返回后 2 秒 tick：不再因 stale lastProgressAt/turnStartedAt 判卡住', JSON.stringify(r));
    eq(prompts.length, beforeStaleTick, '返回后 tick：零 prompt/零 steer');
  }
  // 第二次 wait：再过 11 分钟（累计 13 分钟）返回：进展时钟再次刷新，turn.startedAt 仍是 16+ 分钟前
  {
    const h = startWait();
    for (let i = 0; i < 10 && !(Number(stateOf().mainWaitingSince) > 0); i += 1) await new Promise((r) => setImmediate(r));
    { const entered2 = Number(stateOf().mainWaitingSince); ok(entered2 > 0 && entered2 <= clock.t && Number(stateOf().kernel?.lastProgressAt) === entered2, '第二次 wait 进入：mainWaitingSince 与 lastProgressAt=startedAt'); }
    clock.t += 11 * MIN;
    appendConsoleMessage(tmp, { id: 'cm-r30-2', at: clock.t, text: 'R30 夹具：累计 13 分钟后的第二个事件' });
    await h.done;
    eq(Number(stateOf().kernel?.lastProgressAt), clock.t, '第二次 wait 返回（跨多个 wait call 累计 13+ 分钟）：lastProgressAt 再次刷新');
    ok(Number(stateOf().kernel?.lastProgressAt) > Number(stateOf().kernel?.turnStartedAt || 0), 'lastProgressAt 已越过旧 turnStartedAt（常驻 turn 不累计假 idle）');
    const r = await sup.maybeRecoverStuckTurn({ now: clock.t + 2000 });
    ok(r.stuck === false && r.action === 'none' && prompts.length === beforeStaleTick, '第二次返回后 tick：零自动提醒/零 turn-stuck');
    ok(!/"mode":"safe"/.test(auditText()), '整条 13+ 分钟时间线：审计无自动 turn-stuck/safe');
  }
  // 主循环真实活动（assistant 事件）也刷新进展时钟
  {
    patchSubsystemState(tmp, ch.id, (s) => { s.kernel = { ...(s.kernel || {}), lastProgressAt: Date.now() - 30 * MIN }; return s; });
    sup.observeSessionEvent({ id: sid }, { type: 'assistant/message' });
    ok(Number(stateOf().kernel?.lastProgressAt) > Date.now() - 5000, '会话真实活动（assistant/message）刷新 kernel.lastProgressAt');
  }
  // 客户端断开/取消清理等待状态也刷新进展时钟
  {
    const h = startWait();
    for (let i = 0; i < 10 && !(Number(stateOf().mainWaitingSince) > 0); i += 1) await new Promise((r) => setImmediate(r));
    clock.t += 5 * MIN;
    h.req.emit('close');
    await h.done;
    eq(Number(stateOf().kernel?.lastProgressAt), clock.t, '等待断开（取消）清理时 kernel.lastProgressAt 刷新');
    eq(Number(stateOf().mainWaitingSince), 0, '断开后 mainWaitingSince=0');
  }

  // ── 4) 旧 2 小时软提醒对主循环退场（不 steer）──
  {
    sup.mainAlias().turn.active = true;
    sup.mainAlias().turn.startedAt = Date.now() - 3 * 3600_000;
    prompts.length = 0;
    const before = auditText();
    const result = await sup.enforceSoftTurnLimit();
    ok(result === false && prompts.length === 0, '旧 2h 软提醒（写交接/收尾）不再对主循环发（恒 false、零 prompt）', JSON.stringify(result));
    ok(!/main-soft-nudge/.test(auditText().slice(before.length)), '没有 main-soft-nudge 审计');
  }

  // ── 5) 手动恢复仍可用：manual safe “收一下” 仍发一次；手动 restart 仍 cancel+resume；显式 autoRestart 仍可用 ──
  {
    prompts.length = 0; cancels.length = 0;
    sup.mainAlias().turn.active = true;
    sup.mainAlias().turn.startedAt = Date.now() - 30 * MIN;
    patchSubsystemState(tmp, ch.id, (s) => {
      s.mainWaitingSince = 0; s.mainWaitEventDriven = false;
      s.kernel = { ...(s.kernel || {}), lastProgressAt: Date.now() - 30 * MIN, turnStartedAt: Date.now() - 30 * MIN, stuckEpisodeAt: 0 };
      s.mainRecoverRequest = { mode: 'safe', at: Date.now(), by: 'owner' };
      return s;
    });
    const manualSafe = await sup.maybeRecoverStuckTurn({ now: Date.now() });
    ok(manualSafe.action === 'safe' && manualSafe.mode === 'safe' && manualSafe.reason === 'manual-safe', '手动“收一下”（mainRecoverRequest manual safe）仍发', JSON.stringify(manualSafe));
    ok(prompts.length === 1 && prompts[0].mode === 'steer' && JSON.stringify(prompts[0].content).includes('先收一下'), '手动 safe 仍用 steer 投 STUCK_STEER_TEXT');
    eq(stateOf().mainRecoverRequest, null, '手动 safe 执行后清请求');
    ok(/"mode":"safe"/.test(auditText()) && /"reason":"manual-safe"/.test(auditText()), '手动 safe 记 turn-stuck/manual-safe 审计');

    // 手动 restart
    cancels.length = 0;
    sup.mainAlias().turn.active = true;
    sup.mainAlias().turn.startedAt = Date.now() - 30 * MIN;
    patchSubsystemState(tmp, ch.id, (s) => {
      s.kernel = { ...(s.kernel || {}), lastProgressAt: Date.now() - 30 * MIN, turnStartedAt: Date.now() - 30 * MIN, stuckEpisodeAt: 0 };
      s.mainRecoverRequest = { mode: 'restart', at: Date.now(), by: 'owner' };
      return s;
    });
    const manualRestart = await sup.maybeRecoverStuckTurn({ now: Date.now() });
    ok(manualRestart.action === 'restart' && cancels.length >= 1, '手动 restart 仍 cancel 当前回合并排 resume', JSON.stringify(manualRestart));

    // 显式开启 autoRestartStuck（默认关）：autoSteerStuck 仍硬停用，但恢复窗口后 restart 按原契约
    cfg.kernel.autoRestartStuck = true;
    prompts.length = 0; cancels.length = 0;
    sup.mainAlias().turn.active = true;
    sup.mainAlias().turn.startedAt = Date.now() - 30 * MIN;
    patchSubsystemState(tmp, ch.id, (s) => {
      s.mainRecoverRequest = null;
      s.kernel = { ...(s.kernel || {}), lastProgressAt: Date.now() - 30 * MIN, turnStartedAt: Date.now() - 30 * MIN, stuckEpisodeAt: Date.now() - 10 * MIN };
      return s;
    });
    const autoRestart = await sup.maybeRecoverStuckTurn({ now: Date.now() });
    ok(autoRestart.action === 'restart' && autoRestart.mode === 'restart' && autoRestart.reason === 'auto-restart', '显式 autoRestartStuck=true：恢复窗口后仍自动 restart（默认关、原契约）', JSON.stringify(autoRestart));
    ok(!JSON.stringify(prompts).includes(STUCK_STEER_TEXT), '显式 autoRestart 时也没有旧 safe steer 文案');
    cfg.kernel.autoRestartStuck = false;
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-main-watchdog-r30 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-main-watchdog-r30 通过（${passed} 项断言）`);
