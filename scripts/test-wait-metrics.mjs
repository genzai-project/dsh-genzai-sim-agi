#!/usr/bin/env node
/**
 * 标签：gate（临时角色目录 + 假桥接路由 + 可注入假时钟；不发 QQ、不启 DSH、不真等）
 *
 * P54-R2 wait / 唤醒指标（state.mainWaitStats）；P74-R6 更新为新事件语义：
 *   · 进入 wait → calls++，并写 mainWaitTimeoutMs（仅兼容观测，不再是返回期限）；
 *   · 每次真实事件返回按事件名分账：wakes/bySource/lastWakeSource/lastWaitMs；owner-wake 归 manual 桶；
 *   · 空闲到点不再返回 timeout（timeouts 保持 0）；memory revision / heartbeat due / 非法 poke 不计 wakes；
 *   · lease 回执（等待租约回退）不计 wakes/timeouts；error 只计 errors；
 *   · memory-forget 归到 forget；跨天归零；
 *   · 指标写失败绝不影响 wait 本身（真实事件仍照常返回）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { addInnerRequest, resolveInnerRequest } from '../src/subsystems/requests.js';
import { addOwnerCode, consumeOwnerCode, listOwnerCodes } from '../src/subsystems/owner-codes.js';
import { appendConsoleMessage } from '../src/subsystems/console-inbox.js';
import { createCommand, dispatchCommand } from '../src/subsystems/commands.js';
import { createForgetRequest, updateForgetRequest } from '../src/subsystems/memory-forget.js';
import { sendMailbox } from '../src/subsystems/mailbox.js';
import { appendShortMemory } from '../src/memory-write-service.js';
import { applyWaitStat, localDayString, normalizeWaitStats, waitStatsForDay } from '../src/subsystems/wait-stats.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-wait-metrics-'));
let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

let activeDir = tmp;
const mainToken = issuePrincipalToken(tmp, 'main');
const clock = { t: Date.now() };
const routes = createSubsystemRoutes({
  readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
  readCurrentCharacter: () => ({ id: 'c1', name: '测试' }),
  currentCharacterDir: () => activeDir,
  principalFor: (key, token) => principalForKey(key, token, { characterDir: tmp }),
  getCfg: () => ({ subsystems: { main: { enabled: true } } }),
  log: () => {},
  now: () => clock.t,
  sleep: async (ms) => { clock.t += ms; await new Promise((resolve) => setImmediate(resolve)); },
  waitPollMs: 500,
});
const responses = [];
const sendJson = (body, status = 200) => responses.push({ body, status });
const last = () => responses[responses.length - 1];
const waitUrl = { searchParams: new URLSearchParams({ key: 'subsystem:main' }) };
const waitReq = (timeoutMs = 5000, plain = true) => {
  const req = plain ? { method: 'POST', headers: { 'x-agent-token': mainToken }, body: { key: 'subsystem:main', action: 'wait', timeoutMs } } : new EventEmitter();
  if (!plain) {
    req.method = 'POST';
    req.headers = { 'x-agent-token': mainToken };
    req.body = { key: 'subsystem:main', action: 'wait', timeoutMs };
  }
  return req;
};
const waitOnce = async (timeoutMs = 5000) => {
  await routes.subsystem(waitReq(timeoutMs), {}, waitUrl, sendJson);
  return last();
};
/** 空闲 wait：让假时钟推进若干拍（到点/心跳/记忆都不应返回），随后客户端断开；返回期间是否产生过响应。 */
const idleWait = async (timeoutMs = 5000, polls = 8) => {
  const before = responses.length;
  const req = waitReq(timeoutMs, false);
  const done = routes.subsystem(req, {}, waitUrl, sendJson);
  for (let i = 0; i < polls; i += 1) await new Promise((resolve) => setImmediate(resolve));
  req.emit('close');
  await done;
  return responses.length - before;
};
const state = () => readSubsystemState(tmp, 'c1');
const stats = () => state().mainWaitStats ?? {};
const quietHeartbeat = () => patchSubsystemState(tmp, 'c1', (next) => {
  next.mainHeartbeatMs = 600000;
  next.mainLastHeartbeatAt = clock.t;
  return next;
});

try {
  // ── 0) 纯函数口径 ───────────────────────────────────────────────────────
  const today = localDayString();
  ok(normalizeWaitStats(null).day === today && normalizeWaitStats(null).calls === 0, '空 stats 给当天零值');
  const rolled = applyWaitStat({ day: '2000-01-01', calls: 99, wakes: 9 }, { kind: 'call', now: Date.now() });
  ok(rolled.day === today && rolled.calls === 1 && rolled.wakes === 0, '跨天归零后重新计数');
  const t1 = applyWaitStat(rolled, { kind: 'event', event: 'timeout', waitingMs: 123, now: Date.now() });
  ok(t1.timeouts === 1 && t1.wakes === 0, '纯函数：timeout 不算 wakes（历史口径保留）');
  const t2 = applyWaitStat(t1, { kind: 'event', event: 'error', waitingMs: 1, now: Date.now() });
  ok(t2.errors === 1 && t2.wakes === 0, '纯函数：error 只计 errors');
  const t3 = applyWaitStat(t2, { kind: 'event', event: 'memory-forget', waitingMs: 5, now: Date.now() });
  ok(t3.wakes === 1 && t3.bySource.forget === 1, '纯函数：memory-forget 归到 forget');
  const tLease = applyWaitStat(t3, { kind: 'event', event: 'lease', waitingMs: 7, now: Date.now() });
  ok(tLease.wakes === t3.wakes && tLease.timeouts === t3.timeouts, '纯函数：lease 回执不计 wakes/timeouts');
  const tOwner = applyWaitStat(tLease, { kind: 'event', event: 'owner-wake', waitingMs: 9, now: Date.now() });
  ok(tOwner.wakes === t3.wakes + 1 && tOwner.bySource.manual === 1 && tOwner.manualWakes === 1 && tOwner.lastWakeSource === 'manual', '纯函数：owner-wake 归 manual 桶并计 manualWakes');
  ok(waitStatsForDay({ day: '2000-01-01', calls: 5 }).calls === 0, '只读视图也按当天过滤');

  // ── 1) 进入 wait：calls++ 与 mainWaitTimeoutMs；到点不返回 timeout ────────
  patchSubsystemState(tmp, 'c1', (next) => {
    next.mainHeartbeatMs = 60000;
    next.mainLastHeartbeatAt = clock.t - 61000; // 心跳已到期：旧实现会返回 heartbeat
    return next;
  });
  const idleFrames = await idleWait(1, 10);
  ok(idleFrames === 0, '空闲 wait（timeoutMs=1→夹 5000，心跳到期）不返回任何帧', String(idleFrames));
  ok(stats().day === today, 'wait 指标落当天');
  ok(stats().calls === 1, `进入 wait 记 calls（${stats().calls}）`);
  ok(Number(state().mainWaitTimeoutMs) === 5000, '记 mainWaitTimeoutMs（钳后的兼容 timeoutMs，仅观测）');
  ok(Number(stats().timeouts) === 0 && Number(stats().wakes) === 0, '到点不计 timeout、不叫醒模型');
  ok(Number(stats().lastTimeoutAt) === 0, '到点不写 lastTimeoutAt');
  ok(Number(state().mainWaitingSince) === 0 && state().mainWaitEventDriven === false, '断开后清理等待状态');

  // ── 2) owner-wake：主人立刻唤醒（mainWakeReason=manual）→ manual 桶 ────
  await quietHeartbeat();
  patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.t; next.mainWakeReason = 'manual'; return next; });
  const ownerWake = await waitOnce();
  ok(ownerWake.body.event === 'owner-wake', 'owner-wake 分支可达（不再是无类型 manual）', JSON.stringify(ownerWake.body));
  ok(stats().calls === 2, '第二次 wait calls=2');
  ok(stats().wakes === 1 && stats().bySource.manual === 1, 'owner-wake 计 wakes 与 bySource.manual');
  ok(stats().manualWakes === 1, 'owner-wake 额外计 manualWakes');
  ok(stats().lastWakeSource === 'manual', '记 lastWakeSource=manual');
  ok(Number(stats().lastWaitMs) >= 0, '记 lastWaitMs');

  // ── 3) command ─────────────────────────────────────────────────────────
  await quietHeartbeat();
  const created = createCommand(tmp, { target: 'main', kind: 'task', goal: 'wait 指标夹具' }, { by: 'main', characterId: 'c1' });
  assert.equal(created.ok, true, '建命令失败');
  dispatchCommand(tmp, created.command.id, { by: 'main' });
  const command = await waitOnce();
  ok(command.body.event === 'command', 'command 分支可达', JSON.stringify(command.body));
  ok(stats().bySource.command === 1 && stats().wakes === 2, 'command 计 bySource.command');
  ok(stats().lastWakeSource === 'command', 'lastWakeSource=command');

  // ── 4) console ─────────────────────────────────────────────────────────
  await quietHeartbeat();
  appendConsoleMessage(tmp, { id: 'cm-metric', at: clock.t, text: '指标夹具：控制台' });
  const consoleEvent = await waitOnce();
  ok(consoleEvent.body.event === 'console', 'console 分支可达');
  ok(stats().bySource.console === 1, 'console 计 bySource.console');

  // ── 5) owner-code ──────────────────────────────────────────────────────
  await quietHeartbeat();
  addOwnerCode(tmp, { code: '654321', kind: 'plan', commandId: created.command.id });
  const codeEvent = await waitOnce();
  ok(codeEvent.body.event === 'owner-code', 'owner-code 分支可达');
  ok(stats().bySource['owner-code'] === 1, 'owner-code 计 bySource["owner-code"]');
  const codeId = listOwnerCodes(tmp).find((item) => item.code === '654321')?.id;
  ok(Boolean(codeId), '取到未消费的主人码');
  consumeOwnerCode(tmp, codeId);

  // ── 6) request ─────────────────────────────────────────────────────────
  await quietHeartbeat();
  const request = addInnerRequest(tmp, { from: 'work', kind: 'inner', changes: { feelings: { happy: 1 } }, reason: 'metric' });
  const requestEvent = await waitOnce();
  ok(requestEvent.body.event === 'request', 'request 分支可达');
  ok(stats().bySource.request === 1, 'request 计 bySource.request');
  resolveInnerRequest(tmp, request.request.id, { status: 'applied', by: 'main', note: 'metric' });

  // ── 7) mailbox ─────────────────────────────────────────────────────────
  await quietHeartbeat();
  sendMailbox(tmp, { from: 'qq', to: 'main', kind: 'note', text: 'wait 指标：信箱' });
  const mailEvent = await waitOnce();
  ok(mailEvent.body.event === 'mailbox', 'mailbox 分支可达');
  ok(stats().bySource.mailbox === 1, 'mailbox 计 bySource.mailbox');

  // ── 8) memory-forget ───────────────────────────────────────────────────
  await quietHeartbeat();
  const forgetReq = createForgetRequest(tmp, { memoryId: 'key-metric', title: 'wait 指标遗忘', requestedBy: 'owner' });
  const forgetEvent = await waitOnce();
  ok(forgetEvent.body.event === 'memory-forget', 'memory-forget 分支可达');
  ok(stats().bySource.forget === 1, 'memory-forget 计 bySource.forget（不是 memory-forget）');
  updateForgetRequest(tmp, forgetReq.request?.id || forgetEvent.body.requests[0].id, { status: 'approved' }, { now: clock.t });

  // ── 9) memory revision：不再叫醒 ────────────────────────────────────────
  await quietHeartbeat();
  const wakesBeforeMemory = stats().wakes;
  appendShortMemory(tmp, {
    key: 'private:10001', kind: 'private', text: 'wait 指标记忆更新', at: new Date(clock.t).toISOString(),
  }, { source: 'bili' });
  ok(await idleWait(5000, 6) === 0, 'memory revision 写入不返回帧');
  ok(stats().wakes === wakesBeforeMemory && !(stats().bySource.memory > 0), 'memory 不再计 wakes / bySource.memory');

  // ── 10) heartbeat due：不再叫醒 ─────────────────────────────────────────
  patchSubsystemState(tmp, 'c1', (next) => {
    next.mainHeartbeatMs = 60000;
    next.mainLastHeartbeatAt = clock.t - 61000;
    return next;
  });
  const wakesBeforeHb = stats().wakes;
  ok(await idleWait(5000, 6) === 0, 'heartbeat 到期不返回帧');
  ok(stats().wakes === wakesBeforeHb && !(stats().bySource.heartbeat > 0), 'heartbeat 不再计 wakes / bySource.heartbeat');

  // ── 11) 跨天：旧 day 的统计被清掉 ──────────────────────────────────────
  await quietHeartbeat();
  patchSubsystemState(tmp, 'c1', (next) => {
    next.mainWaitStats = { day: '2000-01-01', calls: 77, wakes: 66, timeouts: 55, manualWakes: 44, bySource: { manual: 9 }, lastWakeSource: 'manual', lastWaitMs: 1, updatedAt: 1 };
    return next;
  });
  const framesAfterRollover = await idleWait(1, 3);
  ok(framesAfterRollover === 0, '跨天后的空闲 wait 不返回帧（不再有 timeout）');
  ok(stats().day === today && stats().calls === 1 && Number(stats().timeouts) === 0,
    `跨天归零：calls=${stats().calls} timeouts=${stats().timeouts}`);
  ok(Number(stats().manualWakes) === 0, '跨天后 manualWakes 归零');

  // ── 12) 指标写失败不影响 wait ──────────────────────────────────────────
  await quietHeartbeat();
  const beforeFail = stats();
  const realRename = fs.renameSync;
  let stateWrites = 0;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('state.json')) {
      stateWrites += 1;
      // 真实事件返回时正常写三次 state：进入 / 清 mainWaitingSince / 记指标。
      // 让第三次（指标）失败：wait 必须照常把事件返回给模型。
      if (stateWrites === 3) throw new Error('simulated state write failure');
    }
    return realRename(from, to);
  };
  let failResponse = null;
  let failed = false;
  try {
    appendConsoleMessage(tmp, { id: 'cm-metric-fail', at: clock.t, text: '指标夹具：写失败也要返回' });
    failResponse = await waitOnce(1);
  } catch (error) {
    failed = true;
    console.error('wait 因指标写失败抛错：', error);
  } finally {
    fs.renameSync = realRename;
  }
  ok(failed === false, '指标写失败不抛错');
  ok(failResponse?.status === 200 && failResponse?.body?.event === 'console',
    '指标写失败时 wait 仍返回真实事件', JSON.stringify(failResponse?.body));
  ok(Number(stats().calls) === Number(beforeFail.calls) + 1, '进入 wait 的 calls 已写入');
  ok(Number(stats().bySource.console ?? 0) === 0, '指标写失败 → 该次 console 不计（不影响 wait）');
  ok(stateWrites === 3, `确认失败点是指标写入（state 写 ${stateWrites} 次）`);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (process.exitCode) {
  console.error(`\n❌ test-wait-metrics 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-wait-metrics 通过（${checks} 项检查）`);
