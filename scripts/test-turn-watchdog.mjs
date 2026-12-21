#!/usr/bin/env node
/**
 * 标签：gate（临时角色目录 + 假 sessionController；不启 DSH、不发 QQ、不 kill 真进程）
 *
 * P54-R2：回合卡住检测与恢复（turn-watchdog + 宿主 supervisor）。
 *
 * 钉住：
 *   · 回合没在跑 → 不是 stuck；
 *   · waiting：waitAge > 2×timeout + 60s 才算 stuck（正常长轮询不误杀）；
 *   · 非 waiting：now - max(lastProgressAt, turnStartedAt) > kernel.stuckTurnMs；
 *   · 安全档默认开、只发一次 steer；自动重启默认关；
 *   · episode 每回合一次，turn/end 清 0；
 *   · 手动请求（safe/restart）走同一判定；restart 只 cancel 当前回合，不归档/不删会话。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { patchKernelState, patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import {
  STUCK_STEER_TEXT, WAIT_TIMEOUT_FALLBACK_MS, decideTurnStuck, planTurnRecovery,
  turnRecoverRequestValid, waitStuckThresholdMs,
} from '../src/subsystems/turn-watchdog.js';

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

const MIN = 60_000;
const now = Date.now();

// ── 1) 纯判定：decideTurnStuck ─────────────────────────────────────────────
const inactive = decideTurnStuck({ turnActive: false, waiting: false, now });
ok(inactive.stuck === false && inactive.reason === 'inactive', '回合没跑 → 不是 stuck');

const waitShort = decideTurnStuck({
  turnActive: true, waiting: true, waitingSince: now - 5 * MIN, waitTimeoutMs: 300000, now,
});
ok(waitShort.stuck === false, 'waiting 5 分钟（< 2×300s+60s）不算 stuck');
ok(waitStuckThresholdMs(300000) === 660000, '默认 wait 阈值 = 2×300s + 60s = 660s');
ok(waitStuckThresholdMs(60000) === 180000, 'wait 阈值跟入口 timeoutMs 走（60s → 180s）');

const waitLong = decideTurnStuck({
  turnActive: true, waiting: true, waitingSince: now - 700000, waitTimeoutMs: 300000, now,
});
ok(waitLong.stuck === true && waitLong.reason === 'wait-overrun', 'waiting 超过 2×timeout+60s → stuck');
ok(waitLong.thresholdMs === 660000 && waitLong.idleMs >= 700000, 'stuck 结果带 idle/threshold');

const waitNoSince = decideTurnStuck({ turnActive: true, waiting: true, waitingSince: 0, now });
ok(waitNoSince.stuck === false && waitNoSince.reason === 'no-wait-since', 'waiting 但没起点 → 不判 stuck');

const working = decideTurnStuck({
  turnActive: true, waiting: false, lastProgressAt: now - 11 * MIN, turnStartedAt: now - 40 * MIN,
  stuckTurnMs: 720000, now,
});
ok(working.stuck === false, '有进展（11 分钟 < 12 分钟）不算 stuck');

const stalled = decideTurnStuck({
  turnActive: true, waiting: false, lastProgressAt: now - 13 * MIN, turnStartedAt: now - 40 * MIN,
  stuckTurnMs: 720000, now,
});
ok(stalled.stuck === true && stalled.reason === 'no-progress', '13 分钟无进展（> 12 分钟）→ stuck');

const progressWins = decideTurnStuck({
  turnActive: true, waiting: false, lastProgressAt: now - 60_000, turnStartedAt: now - 60 * MIN,
  stuckTurnMs: 720000, now,
});
ok(progressWins.stuck === false, 'lastProgressAt 比 turnStartedAt 新时以进展为准');

const kernelStartOnly = decideTurnStuck({
  turnActive: true, waiting: false, lastProgressAt: 0, turnStartedAt: 0,
  kernelTurnStartedAt: now - 14 * MIN, stuckTurnMs: 720000, now,
});
ok(kernelStartOnly.stuck === true, '运行时没 startedAt 时回退 kernel.turnStartedAt');
ok(decideTurnStuck({ turnActive: true, waiting: false, now }).reason === 'no-progress-clock',
  '没有任何时间基准 → 不判 stuck');

// ── 2) 纯判定：planTurnRecovery 两档 ───────────────────────────────────────
const firstSafe = planTurnRecovery({ stuck: true, now, stuckEpisodeAt: 0, autoSteerStuck: true });
ok(firstSafe.action === 'safe' && firstSafe.episodeAt === now, '首次卡住 + 安全档开 → 发一次 safe');
ok(STUCK_STEER_TEXT.includes('先收一下当前回合') && STUCK_STEER_TEXT.includes('下一步'),
  'steer 文案按 design（先收一下/下一步）');

const steerOff = planTurnRecovery({ stuck: true, now, stuckEpisodeAt: 0, autoSteerStuck: false });
ok(steerOff.action === 'none' && steerOff.episodeAt === now, '安全档关 → 只记 episode，不动');
ok(planTurnRecovery({ stuck: false, now, stuckEpisodeAt: now - MIN }).episodeAt === 0,
  '没卡住时 episode 归零');

const waitingRecover = planTurnRecovery({
  stuck: true, now, stuckEpisodeAt: now - 2 * MIN, autoSteerStuck: true,
  autoRestartStuck: true, stuckRecoverMs: 300000,
});
ok(waitingRecover.action === 'wait', 'safe 后还在 5 分钟恢复窗内 → 等');

const autoRestart = planTurnRecovery({
  stuck: true, now, stuckEpisodeAt: now - 6 * MIN, autoSteerStuck: true,
  autoRestartStuck: true, stuckRecoverMs: 300000,
});
ok(autoRestart.action === 'restart' && autoRestart.reason === 'auto-restart',
  '恢复窗到了 + autoRestartStuck=true → 重启');

const restartOff = planTurnRecovery({
  stuck: true, now, stuckEpisodeAt: now - 60 * MIN, autoSteerStuck: true,
  autoRestartStuck: false, stuckRecoverMs: 300000,
});
ok(restartOff.action === 'wait', 'autoRestartStuck 默认关：再久也不自动重启');

const manualRestart = planTurnRecovery({ stuck: true, now, stuckEpisodeAt: 0, manualMode: 'restart' });
ok(manualRestart.action === 'restart' && manualRestart.reason === 'manual-restart',
  '手动 restart 可以立即执行（不等 safe 冷却）');

const manualSafeAgain = planTurnRecovery({ stuck: true, now, stuckEpisodeAt: now - MIN, manualMode: 'safe' });
ok(manualSafeAgain.action === 'busy' && manualSafeAgain.reason === 'already-safe',
  '同一回合第二次 safe → busy（每回合只一次）');

ok(turnRecoverRequestValid({ mode: 'safe', at: now }, { now }) === true, '新鲜的恢复请求有效');
ok(turnRecoverRequestValid({ mode: 'safe', at: now - 5 * MIN }, { now }) === false, '过期恢复请求作废');
ok(turnRecoverRequestValid({ mode: 'nope', at: now }, { now }) === false, '非法 mode 的请求作废');

// ── 3) 宿主 supervisor：真跑 safe/restart ─────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-turn-watchdog-'));
const character = { id: 'char-test', name: '测试', dir: tmp };
const cancelled = [];
const archived = [];
const prompts = [];
const known = new Set();
let cfg = {
  subsystems: { main: { enabled: true } },
  dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
};
const ctx = {
  get(name) {
    if (name === 'workspaceController') {
      return {
        create: async () => ({ workspaceId: 'ws-1' }),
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
        prompt: async (request) => { prompts.push(request); return { ok: true }; },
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

const state = () => readSubsystemState(tmp, 'char-test');
const kernelState = () => state().kernel;
const markWaiting = (ageMs, { timeoutMs = 300000 } = {}) => {
  patchSubsystemState(tmp, 'char-test', (next) => {
    next.mainWaitingSince = Date.now() - ageMs;
    next.mainWaitTimeoutMs = timeoutMs;
    return next;
  });
};

try {
  await sup.reconcile();
  const sessionId = sup.status().main.sessionId;
  ok(Boolean(sessionId), '宿主主循环已启动（假会话）');
  prompts.length = 0;

  // 3.1 P74-R30：回合在跑 + 旧 wait 判卡（非事件化）→ 旧自动 safe steer 已对主循环退场（即使 autoSteerStuck=true 也不发）：
  //     只保留真实卡住观测（stuck:true / episode），零 steer、零 turn-stuck/safe 审计。
  sup.observeSessionEvent({ id: sessionId }, { type: 'turn/start' });
  markWaiting(waitStuckThresholdMs(300000) + 1000);
  patchKernelState(tmp, 'char-test', (kernel) => ({ ...kernel, lastProgressAt: Date.now() - 30 * MIN }));
  const safe = await sup.maybeRecoverStuckTurn();
  ok(safe.ok === true && safe.stuck === true && safe.action === 'none' && safe.reason === 'auto-steer-off', '宿主仍观测到 stuck，但不再自动发 safe（auto-steer-off）', JSON.stringify(safe));
  ok(prompts.length === 0, '旧自动 safe steer 不再投递任何 prompt（零 steer）');
  ok(Number(kernelState().stuckEpisodeAt) > 0, '仍写 kernel.stuckEpisodeAt 供观测/显式 autoRestart 用');
  const auditText = () => {
    try { return fs.readFileSync(path.join(tmp, 'subsystems', 'audit.jsonl'), 'utf8'); } catch { return ''; }
  };
  ok(!auditText().includes('"mode":"safe"'), '旧自动路径不写 turn-stuck/safe 审计');

  // 3.2 同一回合再调：只观等，不发 steer
  const twice = await sup.maybeRecoverStuckTurn();
  ok(twice.stuck === true && twice.action === 'wait', '同一回合第二次只等，不发 safe');
  ok(prompts.length === 0, '同一回合零 steer');

  // 3.2b 手动“收一下”（mainRecoverRequest manual safe）仍按原契约发一次 STUCK_STEER_TEXT
  patchSubsystemState(tmp, 'char-test', (next) => { next.mainRecoverRequest = { mode: 'safe', at: Date.now(), by: 'owner' }; return next; });
  const manualSafe = await sup.maybeRecoverStuckTurn();
  ok(manualSafe.ok === true && manualSafe.action === 'safe' && manualSafe.mode === 'safe' && manualSafe.reason === 'manual-safe', '手动 safe（主人“收一下”）仍发', JSON.stringify(manualSafe));
  ok(prompts.length === 1 && prompts[0].mode === 'steer', '手动 safe 用 steer 模式投递一次');
  ok(String(prompts[0]?.content?.[0]?.text ?? '').includes('先收一下'), '手动 safe 投递的文案按 design');
  ok(Number(kernelState().lastProgressAt) > Date.now() - 60_000, '手动 safe 后刷新 lastProgressAt');
  ok(auditText().includes('"mode":"safe"') && auditText().includes('"reason":"manual-safe"'), '手动 safe 审计写 turn-stuck/manual-safe');
  ok(state().mainRecoverRequest === null, '手动 safe 执行后清请求');

  // 3.3 turn/end 清 episode；再判定不是 stuck
  sup.observeSessionEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  ok(Number(kernelState().stuckEpisodeAt) === 0, 'turn/end 清 stuckEpisodeAt');
  patchSubsystemState(tmp, 'char-test', (next) => { next.mainWaitingSince = 0; next.mainWaitTimeoutMs = 0; return next; });
  const idleAgain = await sup.maybeRecoverStuckTurn();
  ok(idleAgain.stuck === false && idleAgain.action === 'none', '回合结束后不再判 stuck');

  // 3.4 自动重启默认关：过了恢复窗也不 cancel
  sup.observeSessionEvent({ id: sessionId }, { type: 'turn/start' });
  markWaiting(waitStuckThresholdMs(300000) + 1000);
  patchKernelState(tmp, 'char-test', (kernel) => ({ ...kernel, stuckEpisodeAt: Date.now() - 60 * MIN }));
  const before = cancelled.length;
  const noRestart = await sup.maybeRecoverStuckTurn();
  ok(noRestart.action === 'wait', 'autoRestartStuck 默认关 → 不自动重启');
  ok(cancelled.length === before, '默认关时没有 cancel 会话');

  // 3.5 手动 restart：cancel 当前回合 + 请求队列 resume，不归档会话
  patchSubsystemState(tmp, 'char-test', (next) => {
    next.mainRecoverRequest = { mode: 'restart', at: Date.now(), by: 'owner' };
    return next;
  });
  const manual = await sup.maybeRecoverStuckTurn();
  ok(manual.action === 'restart' && manual.mode === 'restart', '宿主执行手动 restart');
  ok(cancelled.includes(sessionId), 'restart 只 cancel 当前主循环会话');
  ok(archived.length === 0, 'restart 不归档/不删会话');
  ok(state().mainRecoverRequest === null, '执行后清掉恢复请求');
  ok(auditText().includes('"mode":"restart"'), '审计写 turn-stuck/restart');

  // 3.6 过期的恢复请求被清掉、不执行
  patchSubsystemState(tmp, 'char-test', (next) => {
    next.mainRecoverRequest = { mode: 'restart', at: Date.now() - 5 * MIN, by: 'owner' };
    return next;
  });
  const cancelledBefore = cancelled.length;
  const stale = await sup.maybeRecoverStuckTurn();
  ok(stale.action === 'none' && cancelled.length === cancelledBefore, '过期恢复请求不执行');
  ok(state().mainRecoverRequest === null, '过期恢复请求被清掉');

  // ── 4) 宿主回收节拍：有结果僵尸单 ──────────────────────────────────────
  const { createCommand, commandsPath } = await import('../src/subsystems/commands.js');
  const created = createCommand(tmp, { target: 'qq', kind: 'task', goal: '宿主回收夹具' }, { by: 'main', characterId: 'char-test' });
  assert.equal(created.ok, true, '建回收夹具失败');
  const store = JSON.parse(fs.readFileSync(commandsPath(tmp), 'utf8'));
  const seeded = store.items.find((item) => item.id === created.command.id);
  Object.assign(seeded, {
    state: 'running',
    result: { ok: true, summary: '宿主回收：结果保留' },
    createdAt: new Date(Date.now() - 50 * MIN).toISOString(),
    updatedAt: new Date(Date.now() - 40 * MIN).toISOString(),
  });
  fs.writeFileSync(commandsPath(tmp), `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  const reclaimed = await sup.maybeReclaimCommands({ force: true });
  ok(reclaimed.ok === true && reclaimed.reclaimed === 1, '宿主节拍回收有结果僵尸单', JSON.stringify(reclaimed));
  // 清掉 wait 现场，再看只读块形状
  patchSubsystemState(tmp, 'char-test', (next) => { next.mainWaitingSince = 0; next.mainWaitTimeoutMs = 0; return next; });
  const status = sup.status();
  ok(status.reliability?.commands?.reclaimed24h === 1, 'status.reliability.commands.reclaimed24h 记到 1');
  ok(status.reliability?.commands?.running === 0, 'status.reliability.commands.running 归 0');
  ok(Array.isArray(status.reliability?.recentEvents)
    && status.reliability.recentEvents.some((event) => event.kind === 'command-reclaimed'),
  'status.reliability.recentEvents 含 command-reclaimed');
  ok(status.reliability?.wait?.calls === 0 && status.reliability?.turn?.waiting === false,
    'status.reliability.wait/turn 是只读零值形状');

  // 3.7 主循环停掉后不再判定
  sup.stop('test-end');
  const stopped = await sup.maybeRecoverStuckTurn();
  ok(stopped.ok === false && stopped.skipped === 'not-running', '主循环没跑时跳过卡住检测');
} finally {
  try { sup.stop('test-cleanup'); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (process.exitCode) {
  console.error(`\n❌ test-turn-watchdog 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-turn-watchdog 通过（${checks} 项检查）`);
