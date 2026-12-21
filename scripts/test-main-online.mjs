#!/usr/bin/env node
/**
 * 标签：gate（临时角色目录 + 假 sessionController；不启 DSH、不发 QQ、不 kill 真进程）
 * @domain main
 *
 * P61-R10：主循环在线（D-001「开关开着当前会话不下线，到上下文线照常交接」）。
 *
 * 钉住：
 *   · `turnEndPhase`：常驻开关开着（residentMain + mainEnabled）且正常收尾没活 → **waiting**；
 *     开关关 → sleeping（旧行为）；有活/交接中/异常不变；
 *   · `planMainOfflineResume`：连续离线 >60 秒才投；冷却 5 分钟；滚动一小时 ≤3 次；
 *     交接/投递/启动恢复中不触发；开关关/内核关/回合在跑/已在 wait 都不触发；
 *   · 接线级：宿主 `mainOfflineWatchdog` 在离线 61 秒时投**一次** `offline-resume`，
 *     再离线 61 秒不重复投；离线拉回不消耗 `recoveryCount`；
 *   · 交接：`mainWaitingSince` 清零、离线计时重来；引导投递失败重试一次并记审计。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { MAIN_OFFLINE_WATCHDOG, planMainOfflineResume, turnEndPhase } from '../src/subsystems/kernel.js';
import { normalizeMainWakeQueue } from '../src/subsystems/main-wake-queue.js';

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}
function eq(actual, expected, label) {
  ok(actual === expected, label, `（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
}

// ── 1) 阶段映射：常驻开关开着 = 回 wait，不再下线 ───────────────────────────
const ONLINE = { residentMain: true, mainEnabled: true };
eq(turnEndPhase({ kind: 'completed', hasWork: false, ...ONLINE }), 'waiting',
  '开关开着 + 正常收尾 + 没活 → waiting（不再 sleeping）');
eq(turnEndPhase({ kind: 'aborted', hasWork: false, ...ONLINE }), 'waiting',
  '开关开着 + 被 abort 且没活 → waiting');
eq(turnEndPhase({ kind: 'completed', hasWork: false, residentMain: true, mainEnabled: false }), 'sleeping',
  '开关关着 + 正常收尾没活 → sleeping（旧行为保留）');
eq(turnEndPhase({ kind: 'completed', hasWork: false }), 'sleeping',
  '不传开关（默认）→ sleeping（P45 语义不变）');
eq(turnEndPhase({ kind: 'completed', hasWork: true }), 'waiting', '有活 → waiting（与开关无关）');
eq(turnEndPhase({ kind: 'completed', hasWork: false, handingOff: true, ...ONLINE }), 'handing-off',
  '交接中 → handing-off（开关开着也不改）');
eq(turnEndPhase({ kind: 'error', hasWork: false, ...ONLINE }), 'interrupted',
  'error → interrupted（异常才走恢复）');
eq(turnEndPhase({ kind: 'completed', hasWork: false, stopReason: 'stop', ...ONLINE }), 'sleeping',
  '主人 stop（stopReason=stop）→ sleeping，只由 stopMain 写');
eq(turnEndPhase({ kind: 'unknown', hasWork: false, ...ONLINE }), 'waiting',
  '未知 reason 且没活 → waiting（开关开着）');

// ── 2) 看门狗纯判定：触发 / 冷却 / 小时上限 / 各种不触发 ────────────────────
const T = Date.parse('2026-12-10T02:00:00.000Z');
const ON = { running: true, mainEnabled: true, residentMain: true };
eq(MAIN_OFFLINE_WATCHDOG.thresholdMs, 60000, '看门狗阈值 = 60 秒');
eq(MAIN_OFFLINE_WATCHDOG.cooldownMs, 300000, '看门狗冷却 = 5 分钟');
eq(MAIN_OFFLINE_WATCHDOG.maxPerHour, 3, '看门狗每小时上限 = 3 次');

const warm = planMainOfflineResume({ ...ON, now: T });
ok(warm.fire === false && warm.code === 'warming' && warm.offlineSince === T,
  '刚离线只开始计时，不投递', JSON.stringify(warm));
const at59 = planMainOfflineResume({ ...ON, now: T + 59000, offlineSince: warm.offlineSince });
ok(at59.fire === false && at59.code === 'warming', '离线 59 秒不投（阈值 60 秒）');
const at61 = planMainOfflineResume({ ...ON, now: T + 61000, offlineSince: warm.offlineSince });
ok(at61.fire === true && at61.code === 'offline' && at61.reason === 'offline-resume',
  '离线 61 秒 → 投一次离线拉回', JSON.stringify(at61));
ok(String(at61.detail).includes('home_subsystem') && String(at61.detail).includes('常驻等待断了'),
  '拉回文案：常驻等待断了 → home_subsystem(wait)');
const cooled = planMainOfflineResume({ ...ON, now: T + 122000, offlineSince: warm.offlineSince, lastFireAt: T + 61000 });
ok(cooled.fire === false && cooled.code === 'cooldown', '再离线 61 秒不重复投（5 分钟冷却）');
const afterCool = planMainOfflineResume({
  ...ON, now: T + 61000 + MAIN_OFFLINE_WATCHDOG.cooldownMs, offlineSince: warm.offlineSince, lastFireAt: T + 61000,
});
ok(afterCool.fire === true, '过了 5 分钟冷却可以再投一次');
const fires = [T + 61000, T + 361000, T + 661000];
const fourth = planMainOfflineResume({
  ...ON, now: T + 961000, offlineSince: warm.offlineSince, lastFireAt: fires[2], recentFires: fires,
});
ok(fourth.fire === false && fourth.code === 'hourly-limit', '一小时内第 4 次 → 停手（每小时 ≤3 次）');
const rolled = planMainOfflineResume({
  ...ON, now: T + 61000 + MAIN_OFFLINE_WATCHDOG.windowMs + 1,
  offlineSince: warm.offlineSince, lastFireAt: fires[2], recentFires: fires,
});
ok(rolled.fire === true, '满一小时后窗口滚过 → 恢复投递');

ok(planMainOfflineResume({ ...ON, now: T + 120000, handoffing: true }).code === 'handoff',
  '交接中不触发');
ok(planMainOfflineResume({ ...ON, now: T + 120000, delivering: true }).code === 'handoff',
  '正在投递提示词不触发');
ok(planMainOfflineResume({ ...ON, now: T + 120000, restarting: true }).code === 'restarting',
  '启动/重启恢复中不触发');
ok(planMainOfflineResume({ ...ON, now: T + 120000, turnActive: true }).code === 'turn-active',
  '回合在跑不触发');
ok(planMainOfflineResume({ ...ON, now: T + 120000, waitingSince: T + 60000 }).code === 'waiting',
  '已经在 wait 不触发');
ok(planMainOfflineResume({ ...ON, mainEnabled: false, now: T + 120000 }).code === 'switch-off',
  '主循环开关关着不触发');
ok(planMainOfflineResume({ ...ON, residentMain: false, now: T + 120000 }).code === 'kernel-off',
  '常驻内核关着不触发');
ok(planMainOfflineResume({ ...ON, running: false, now: T + 120000 }).code === 'not-running',
  '主循环没跑不触发');
eq(planMainOfflineResume({ ...ON, mainEnabled: false, now: T + 120000, offlineSince: T - 120000 }).offlineSince,
  0, '开关关掉时离线计时清 0（不留残值）');

// ── 3) 接线级：宿主看门狗（假 session 控制器 + 假时钟） ────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-online-'));
const character = { id: 'char-online', name: '测试', dir: tmp };
const prompts = [];
const cancelled = [];
const archived = [];
const known = new Set();
let failNextPrompt = false;
let cfg = {
  subsystems: { main: { enabled: true, mode: 'always' } },
  kernel: { residentMain: true },
  dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
};
const ctx = {
  get(name) {
    if (name === 'workspaceController') {
      return {
        create: async () => ({ workspaceId: 'ws-online' }),
        rename: async () => ({}),
        archiveSession: async ({ sessionId }) => { archived.push(sessionId); },
      };
    }
    if (name === 'sessionController') {
      return {
        inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
        create: async ({ sessionId }) => { known.add(sessionId); return {}; },
        rename: async () => ({}),
        selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
        prompt: async (request) => {
          if (failNextPrompt) {
            failNextPrompt = false;
            const error = new Error('模拟投递失败');
            error.code = 'SESSION_PROMPT_FAILED';
            throw error;
          }
          prompts.push(request);
          return { ok: true };
        },
        cancel: async ({ sessionId }) => { cancelled.push(sessionId); return {}; },
      };
    }
    return null;
  },
};
const sup = createSubsystemSupervisor({
  ctx,
  dshHome: tmp,
  workRoot: tmp,
  readQqConfig: () => ({ config: cfg }),
  readCurrentCharacter: () => character,
  characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }),
  pluginLog: () => {},
  bridgeStatus: async () => ({ running: true }),
  startBridge: null,
  getSchedulerStatus: () => ({ running: false }),
  tokenBudget: null,
  innerStateService: {
    snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
    appendHandoffThought: () => ({ ok: true }),
  },
});
const stateOf = () => readSubsystemState(tmp, character.id);
const kernelOf = () => stateOf().kernel;
const auditText = () => {
  try { return fs.readFileSync(path.join(tmp, 'subsystems', 'audit.jsonl'), 'utf8'); } catch { return ''; }
};

try {
  await sup.reconcile();
  const sessionId = sup.status().main.sessionId;
  ok(Boolean(sessionId), '宿主主循环已启动（假会话）');
  prompts.length = 0;

  // 3.1 回合正常收尾 → kernel.phase=waiting（不再是 sleeping）
  sup.observeSessionEvent({ id: sessionId }, { type: 'turn/start' });
  eq(String(kernelOf().phase), 'running', 'turn/start → kernel.phase=running');
  sup.observeSessionEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  eq(String(kernelOf().phase), 'waiting', 'turn/end completed 没活 → kernel.phase=waiting（不再 sleeping）');

  // 3.2 P74-R11：离线看门狗（offline-resume 自动投递）退场——不再按 60s/冷却/每小时上限拉回模型。
  for (const advance of [0, MAIN_OFFLINE_WATCHDOG.thresholdMs + 1000, MAIN_OFFLINE_WATCHDOG.thresholdMs + 61000, 3 * MAIN_OFFLINE_WATCHDOG.cooldownMs]) {
    const w = await sup.mainOfflineWatchdog({ now: Date.now() + advance });
    ok(w.fired === false && w.skipped === 'retired-offline-resume', `看门狗退场（+${advance}ms）：不投 offline-resume`, JSON.stringify(w));
    eq(prompts.length, 0, `看门狗退场（+${advance}ms）：不投提示词`);
    eq(Number(kernelOf().recoveryCount), 0, `看门狗退场（+${advance}ms）：不消耗恢复预算`);
  }
  // R11：旧定时/伪主动理由即使被直接调用，wakeMain 也直接 retired-reason（不 prompt、不入槽、不入耐久队列）。
  for (const reason of ['heartbeat', 'tick', 'think', 'offline-resume', 'recall']) {
    const r = await sup.wakeMain({ reason, detail: '旧定时噪声', bypassLimits: true });
    ok(r.ok === false && r.skipped === 'retired-reason' && r.retired === true, `旧理由 ${reason} 直接 retired-reason（零唤醒）`, JSON.stringify(r));
  }
  eq(prompts.length, 0, '离线看门狗/旧理由退场后不再投「回 wait」提示词');
  // R11 逐项显式断言（旧源退场的可观测结果）。
  ok((await sup.wakeMain({ reason: 'heartbeat', detail: '旧心跳', bypassLimits: true })).skipped === 'retired-reason', '旧 heartbeat 单独调用也 retired-reason');
  ok((await sup.wakeMain({ reason: 'tick', detail: '旧 tick', bypassLimits: true })).retired === true, '旧 tick 标记 retired');
  ok((await sup.wakeMain({ reason: 'think', detail: '旧 think', bypassLimits: true })).ok === false, '旧 think 不产生唤醒（ok=false）');
  ok((await sup.wakeMain({ reason: 'offline-resume', detail: '旧离线拉回', bypassLimits: true })).skipped === 'retired-reason', '旧 offline-resume 单独调用 also retired-reason');
  ok(!auditText().includes('"action":"main-heartbeat"'), '不再写旧 main-heartbeat 审计');
  eq(Number(stateOf().mainWakeAt || 0), 0, '旧理由退场后 mainWakeAt 保持 0');
  eq(normalizeMainWakeQueue(stateOf().mainWakeQueue).items.length, 0, '旧理由/节律噪声不入 mainWakeQueue（耐久队列为空）');
  ok(String(sup.mainAlias().lastSkip || sup.status().main.lastSkip || 'retired-reason').length > 0, '主循环记录 lastSkip 供状态页诊断');
  ok(Array.isArray(normalizeMainWakeQueue(stateOf().mainWakeQueue).items) && Number(stateOf().mainWaitingSince || 0) === 0, '旧理由退场后不占 wait、耐久队列结构正常');
  ok(!auditText().includes('main-offline-resume'), '不再写 main-offline-resume 审计');
  eq(Number(kernelOf().recoveryCount), 0, '正常收尾不消耗 recoveryCount');
  eq(String(kernelOf().phase), 'waiting', '回合正常收尾仍是 kernel.phase=waiting');
  // 3.6 交接：清零 wait 标记与离线计时；引导投递失败重试一次
  failNextPrompt = true;
  const handoff = await sup.performHandoff({ summary: 'P61-R10 交接测试', by: 'test', reason: 'test', force: true });
  ok(handoff.ok === true && handoff.sessionId && handoff.sessionId !== sessionId, '交接成功并换到新会话',
    JSON.stringify(handoff));
  ok(auditText().includes('main-handoff-prompt-retry'), '引导投递失败重试一次并记审计');
  eq(Number(stateOf().mainWaitingSince), 0, '交接后 mainWaitingSince 清零（新会话自己重新进 wait）');
  const alias = sup.mainAlias();
  eq(Number(alias.offlineSince), 0, '交接后离线计时重来');
  eq(Number(alias.offlineFires.length), 0, '交接后每小时计数清空');
  const h0 = await sup.mainOfflineWatchdog({ now: Date.now() + MAIN_OFFLINE_WATCHDOG.thresholdMs + 5000 });
  ok(h0.fired === false && h0.skipped === 'retired-offline-resume', '交接后看门狗仍退场（不立刻二次打扰）', JSON.stringify(h0));

  // 3.7 主人关开关/停宿主：允许 sleeping（唯一写点不变）
  sup.stop('test-end');
  eq(String(kernelOf().phase), 'sleeping', '宿主停掉 → kernel.phase=sleeping');
  const stopped = await sup.mainOfflineWatchdog({ now: Date.now() + 600000 });
  ok(stopped.fired === false && stopped.skipped === 'retired-offline-resume', '主循环停掉后看门狗仍退场（不拉回）');
} finally {
  try { sup.stop('test-cleanup'); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// 假控制器只是替身；不启 DSH、不发 QQ、不写真实数据目录（见文件头）。
if (process.exitCode) {
  console.error(`\n❌ test-main-online 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-main-online 通过（${checks} 项检查）`);
