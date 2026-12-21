#!/usr/bin/env node
/**
 * P46-R4：主循环 wait 的 `console` 事件夹具。
 *
 * 钉住：wait 在 owner-code 之后、其它事件之前取控制台收件箱；取走后清
 * mainWaitingSince / mainWakeAt、写 mainLastEventAt；一次取最多 10 条；控制台
 * 消息优先于 request/command；取完才轮到其它事件；收件箱消费状态落盘。
 * 不启动 DSH/桥接，不读真实角色数据。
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
import { appendConsoleMessage, readConsoleInbox } from '../src/subsystems/console-inbox.js';
import { createCommand, dispatchCommand } from '../src/subsystems/commands.js';
import { createForgetRequest } from '../src/subsystems/memory-forget.js';
import { sendMailbox } from '../src/subsystems/mailbox.js';
import { appendShortMemory } from '../src/memory-write-service.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-subsystems-wait-'));
// P74-R6：可注入假时钟（wait 不再因 timeoutMs 到点返回；空闲用例推进假时钟后由测试端断开）。
const clock = { t: Date.now() };
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

try {
  const mainToken = issuePrincipalToken(tmp, 'main');
  const routes = createSubsystemRoutes({
    readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
    readCurrentCharacter: () => ({ id: 'c1', name: '测试' }),
    currentCharacterDir: () => tmp,
    principalFor: (key, token) => principalForKey(key, token, { characterDir: tmp }),
    getCfg: () => ({ subsystems: { main: { enabled: true } } }),
    log: () => {},
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; await new Promise((resolve) => setImmediate(resolve)); },
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const last = () => responses[responses.length - 1];
  const waitUrl = { searchParams: new URLSearchParams({ key: 'subsystem:main' }) };
  const waitOnce = async (timeoutMs = 5000) => {
    await routes.subsystem({
      method: 'POST',
      headers: { 'x-agent-token': mainToken },
      body: { key: 'subsystem:main', action: 'wait', timeoutMs },
    }, {}, waitUrl, sendJson);
    return last();
  };
  /** 空闲 wait：推进若干拍后由客户端断开；返回期间产生了几条响应（R6：应为 0）。 */
  const idleWait = async (timeoutMs = 5000, polls = 6) => {
    const beforeCount = responses.length;
    const req = new EventEmitter();
    req.method = 'POST';
    req.headers = { 'x-agent-token': mainToken };
    req.body = { key: 'subsystem:main', action: 'wait', timeoutMs };
    const done = routes.subsystem(req, {}, waitUrl, sendJson);
    for (let i = 0; i < polls; i += 1) await new Promise((resolve) => setImmediate(resolve));
    req.emit('close');
    await done;
    return responses.length - beforeCount;
  };
  const state = () => readSubsystemState(tmp, 'c1');
  const hasRecent = (response, label) => ok(
    typeof response.body.recent === 'string' && response.body.recent.includes('【最近记忆】'),
    label,
    JSON.stringify(response.body).slice(0, 300),
  );

  // P52-R4：wait 所有 ok:true 分支都带 recent；夹具覆盖四个面。
  const tSeed = Date.now() - 10 * 60_000;
  for (const [i, item] of [
    { key: 'private:10001', kind: 'private', text: 'wait 夹具：主人私聊' },
    { key: 'console', kind: 'console', text: 'wait 夹具：控制台' },
    { key: 'bili', kind: 'bili', text: 'wait 夹具：B站 活动' },
    { key: 'group:9', kind: 'group', text: 'wait 夹具：群聊' },
  ].entries()) {
    appendShortMemory(tmp, { ...item, at: new Date(tSeed + i * 60_000).toISOString() }, { now: tSeed + i * 60_000 });
  }

  // 1) 单条：event=console、messages 形状、状态清理。
  const T0 = Date.now();
  const atIso = new Date(T0).toISOString();
  appendConsoleMessage(tmp, { id: 'cm-w1', at: atIso, text: '【主人在控制台说话】2026-12-02 20:10\n你好\n（回话用 home_console_say）' }, { now: T0 });
  const first = await waitOnce();
  ok(first.status === 200, 'wait 返回 200');
  ok(first.body.event === 'console', 'wait 返回 console 事件', JSON.stringify(first.body));
  ok(Array.isArray(first.body.messages) && first.body.messages.length === 1, 'messages 一条');
  ok(first.body.messages[0].id === 'cm-w1', 'messages 带 id');
  ok(first.body.messages[0].at === atIso, 'messages 带 at');
  ok(first.body.messages[0].text.includes('你好'), 'messages 带正文');
  ok(!('consumedAt' in first.body.messages[0]), '不对主循环暴露 consumedAt');
  ok(/home_console_say/.test(String(first.body.hint)), 'hint 说明用 home_console_say 回');
  ok(/home_subsystem\(wait\)/.test(String(first.body.hint)), 'hint 要求回完继续 wait');
  ok(/不要再用正文/.test(String(first.body.hint)), 'hint 禁止正文收尾');
  ok(/asThought/.test(String(first.body.hint)), 'hint 说明 asThought');
  ok(Number(first.body.waitingMs) >= 0, 'waitingMs 是数字');
  ok(state().mainWaitingSince === 0, '取走后清 mainWaitingSince');
  ok(Number(state().mainLastEventAt) > 0, '取走后写 mainLastEventAt');
  ok(Number(state().mainWakeAt) === 0, '取走后清 mainWakeAt（不留 manual 事件）');
  ok(readConsoleInbox(tmp).items.find((item) => item.id === 'cm-w1')?.consumedAt > 0, '收件箱标记已消费');
  hasRecent(first, 'console 分支带 recent');
  ok(first.body.recent.includes('wait 夹具：控制台'), 'recent 含刚发生的事');
  ok(!first.body.recent.includes('wait 夹具：主人私聊') && !first.body.recent.includes('wait 夹具：B站 活动') && !first.body.recent.includes('wait 夹具：群聊'), 'P74-R3：主循环 recent 默认只内围（不自动灌私聊/群/B站）');

  // 2) 一次最多 10 条；剩下 2 条下一轮取。
  for (let i = 0; i < 12; i += 1) {
    appendConsoleMessage(tmp, { id: `cm-batch-${i}`, at: Date.now(), text: `第 ${i} 条` });
  }
  const batch = await waitOnce();
  ok(batch.body.event === 'console' && batch.body.messages.length === 10, `一次最多 10 条（${batch.body.messages?.length}）`);
  ok(batch.body.messages[0].id === 'cm-batch-0' && batch.body.messages[9].id === 'cm-batch-9', '按时间升序取');
  hasRecent(batch, 'console 批量分支带 recent');
  const rest = await waitOnce();
  ok(rest.body.event === 'console' && rest.body.messages.length === 2, '第二轮取剩下 2 条');
  ok(rest.body.messages[0].id === 'cm-batch-10' && rest.body.messages[1].id === 'cm-batch-11', '剩下的是最后两条');
  hasRecent(rest, 'console 剩余分支带 recent');

  // 3) 优先级：控制台消息先于 request / command。
  const request = addInnerRequest(tmp, { from: 'work', kind: 'inner', changes: { feelings: { happy: 1 } }, reason: 'test' });
  ok(request.ok !== false, '测试请求已写入');
  appendConsoleMessage(tmp, { id: 'cm-priority', at: Date.now(), text: '先回我' });
  const priority = await waitOnce();
  ok(priority.body.event === 'console' && priority.body.messages[0].id === 'cm-priority', 'console 优先于 request', JSON.stringify(priority.body));
  hasRecent(priority, 'console 优先分支带 recent');
  const afterPriority = await waitOnce();
  ok(afterPriority.body.event === 'request', '取完 console 才轮到 request', JSON.stringify(afterPriority.body));
  hasRecent(afterPriority, 'request 分支带 recent');

  // 4) owner-code 仍在 console 之前（只有取完码才轮到控制台）。
  addOwnerCode(tmp, { code: '123456', kind: 'plan', commandId: 'cmd-owner' });
  appendConsoleMessage(tmp, { id: 'cm-after-code', at: Date.now(), text: '等码处理完再说' });
  const code = await waitOnce();
  ok(code.body.event === 'owner-code', 'owner-code 优先于 console', JSON.stringify(code.body));
  ok(readConsoleInbox(tmp).items.find((item) => item.id === 'cm-after-code')?.consumedAt === 0, '码事件没顺带取走 console');
  hasRecent(code, 'owner-code 分支带 recent');

  // 5) 消费掉码后回到 console；空箱不影响其它事件。
  const codeId = listOwnerCodes(tmp)[0]?.id;
  ok(Boolean(codeId), '能找到未消费的主人码');
  consumeOwnerCode(tmp, codeId);
  const drain = await waitOnce();
  ok(drain.body.event === 'console' && drain.body.messages[0].id === 'cm-after-code', '码之后取到 console', JSON.stringify(drain.body));
  hasRecent(drain, 'console 恢复分支带 recent');

  // ── P52-R4：其余 wait 分支也都带 recent（command/memory-forget/mailbox/memory/heartbeat/manual/timeout）──
  resolveInnerRequest(tmp, request.request.id, { status: 'applied', by: 'main', note: 'test' });
  const created = createCommand(tmp, { target: 'main', kind: 'task', goal: 'wait 夹具命令' }, { by: 'main', characterId: 'c1' });
  ok(created.ok !== false, '测试命令已写入');
  dispatchCommand(tmp, created.command.id, { by: 'main' });
  const command = await waitOnce();
  ok(command.body.event === 'command', 'command 分支可达', JSON.stringify(command.body));
  hasRecent(command, 'command 分支带 recent');

  createForgetRequest(tmp, { memoryId: 'key-fixture', title: 'wait 夹具遗忘', requestedBy: 'owner' });
  const forget = await waitOnce();
  ok(forget.body.event === 'memory-forget', 'memory-forget 分支可达', JSON.stringify(forget.body));
  hasRecent(forget, 'memory-forget 分支带 recent');

  sendMailbox(tmp, { from: 'qq', to: 'main', kind: 'note', text: 'wait 夹具信箱' });
  const mail = await waitOnce();
  ok(mail.body.event === 'mailbox', 'mailbox 分支可达', JSON.stringify(mail.body));
  ok(Array.isArray(mail.body.messages) && mail.body.messages[0].text.includes('wait 夹具信箱'), 'mailbox 保持原字段');
  hasRecent(mail, 'mailbox 分支带 recent');
  ok(Array.isArray(mail.body.messages) && typeof mail.body.recent === 'string' && mail.body.recent.includes('【最近记忆】'),
    'mailbox 与 recent 同一帧');
  ok(Number(state().mainSeenMailboxAt) > 0, 'mainSeenMailboxAt 不丢');

  // ── P74-R6：被退场的旧 wait 返回源不再返回（memory/heartbeat/timeout/无类型 manual）──
  // 心跳到期 + memory revision 写入（bili 来源）：推进假时钟 8 拍也应零响应；断开后清理等待状态。
  patchSubsystemState(tmp, 'c1', (next) => {
    next.mainHeartbeatMs = 60_000;
    next.mainLastHeartbeatAt = clock.t - 61_000;
    return next;
  });
  const statsBeforeR6 = state().mainWaitStats ?? {};
  appendShortMemory(tmp, {
    key: 'private:10001', kind: 'private', text: 'wait 夹具记忆更新',
    at: new Date(clock.t).toISOString(),
  }, { source: 'bili' });
  const idleFrames = await idleWait(1, 8);
  ok(idleFrames === 0, '心跳到期 + memory revision：wait 不返回任何帧（不再有 memory/heartbeat/timeout）', String(idleFrames));
  ok(Number(state().mainWaitingSince) === 0 && state().mainWaitEventDriven === false, '断开后清 mainWaitingSince/mainWaitEventDriven');
  const statsAfterR6 = state().mainWaitStats ?? {};
  ok(Number(statsAfterR6.calls) === Number(statsBeforeR6.calls ?? 0) + 1, '空闲 wait 仍记 calls');
  ok(Number(statsAfterR6.wakes ?? 0) === Number(statsBeforeR6.wakes ?? 0), '心跳/记忆不记 wakes');
  ok(Number(statsAfterR6.timeouts ?? 0) === 0, '到点不记 timeouts（R6：不再有 timeout 帧）');

  // 旧 manual 伪唤醒（reason=heartbeat）不返回；陈旧 mainWakeAt 也不返回，且只清水位、不记 manual。
  patchSubsystemState(tmp, 'c1', (next) => {
    next.mainHeartbeatMs = 600_000;
    next.mainLastHeartbeatAt = clock.t;
    next.mainWakeAt = clock.t - 60_000;
    next.mainWakeReason = 'manual';
    return next;
  });
  const statsBeforeStale = state().mainWaitStats ?? {};
  ok(await idleWait(5000, 4) === 0, '陈旧 mainWakeAt（manual）不误报也不返回');
  ok(Number(state().mainWakeAt) === 0, '陈旧 mainWakeAt 被清除');
  const statsAfterStale = state().mainWaitStats ?? {};
  ok(Number(statsAfterStale.manualWakes ?? 0) === Number(statsBeforeStale.manualWakes ?? 0), '陈旧唤醒不记 manualWakes');
  ok(Number(statsAfterStale.wakes ?? 0) === Number(statsBeforeStale.wakes ?? 0), '陈旧唤醒不记 wakes');

  patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.t; next.mainWakeReason = 'heartbeat'; return next; });
  ok(await idleWait(5000, 4) === 0, 'reason=heartbeat 的 mainWakeAt poke 不返回');
  ok(Number(state().mainWakeAt) === 0, '非法 poke 被清水位');

  // 合法 poke → 有类型事件：主人立刻唤醒(manual) → owner-wake；到点计划(plan) → alarm。
  patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.t; next.mainWakeReason = 'manual'; return next; });
  const ownerWake = await waitOnce();
  ok(ownerWake.body.event === 'owner-wake', 'owner-wake 分支可达（不再是无类型 manual）', JSON.stringify(ownerWake.body));
  hasRecent(ownerWake, 'owner-wake 分支带 recent');
  ok(ownerWake.body.hint.includes('立刻唤醒'), 'owner-wake hint 说明主人唤醒');
  patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.t; next.mainWakeReason = 'plan'; return next; });
  const alarmEvent = await waitOnce();
  ok(alarmEvent.body.event === 'alarm', 'alarm 分支可达（plan-alarms 到点）', JSON.stringify(alarmEvent.body));
  hasRecent(alarmEvent, 'alarm 分支带 recent');

  // 原字段不丢失：command 仍带 commands。
  ok(Array.isArray(command.body.commands), 'command 原字段 commands 保留');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-subsystems-wait 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-subsystems-wait：console 事件优先/状态清理/批量上限/消费落盘');
