// R4 主循环 tick：命令变化会叫醒；计划闹钟可绕过主循环静默/日上限；主循环自己的
// 静默和每日上限会拦住普通叫醒。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../lib/subsystems/supervisor.js';
import { buildMainTickPrompt } from '../lib/subsystems/main-runtime.js';
import { appendShortMemory } from '../../../src/memory-write-service.js';
import { createCommand } from '../../../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 从提示词里抠出「最近记忆」块（P58-R7 断言用）。 */
function recentBlockOf(text) {
  const start = String(text ?? '').indexOf('【最近记忆】');
  if (start < 0) return '';
  const tail = '要全文用 home_memory_deep(layer="short", roundId="…")';
  const end = String(text).indexOf(tail, start);
  return end > start ? String(text).slice(start, end + tail.length) : String(text).slice(start);
}

/** 状态卡里这次的最近记忆窗口（wide/narrow）。 */
function statusRecentMode(sup) {
  try { return String(sup.status()?.main?.recentWindow?.mode ?? ''); } catch { return ''; }
}

function makeCtx() {
  const calls = [];
  const existingIds = new Set();
  let promptAttempts = 0;
  const sessionController = {
    inspect: async (id) => { calls.push(['inspect', id]); if (!existingIds.has(id)) throw new Error('not found'); },
    create: async (params) => { calls.push(['create', params]); existingIds.add(params.sessionId); },
    prompt: async (params, signal) => {
      calls.push(['prompt', params, signal]);
      promptAttempts += 1;
      if (promptAttempts === 1) {
        const error = new Error('prompt rejected');
        error.code = 'session/agent-busy';
        throw error;
      }
      return { ok: true };
    },
    cancel: async (params) => { calls.push(['cancel', params]); },
  };
  const workspaceController = {
    create: async ({ path: dir }) => { calls.push(['workspace', dir]); return { created: true, workspace: { workspaceId: 'ws-1' } }; },
    rename: async () => {},
    archiveSession: async () => {},
  };
  return { calls, get: (name) => (name === 'sessionController' ? sessionController : name === 'workspaceController' ? workspaceController : null) };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-tick-'));
try {
  let config = {
    admin: { displayName: '主人' },
    ownerQQ: '10001',
    // P58-R3：本文件测的是「tickMain 投递」这条老路径；P45 起主循环默认常驻（residentMain=true），
    // tickMain 会直接 skip。这里显式关掉常驻，测的还是 tick，不是常驻心跳。
    kernel: { residentMain: false },
    subsystems: {
      main: { enabled: true, dailyMax: 24, thinkIntervalMs: 60000, tickMs: 15000, quietStart: '23:30', quietEnd: '08:30', wakeCoalesceMs: 5000 },
      qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false },
    },
  };
  const ctx = makeCtx();
  const supervisor = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    readQqConfig: () => ({ config }),
    readCurrentCharacter: () => ({ id: 'c1', name: '测试', dir: tmp }),
    characterPaths: () => ({ dir: tmp }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    tokenBudget: { block: async () => ({ blocked: false }) },
    innerStateService: {
      snapshot: () => ({ ok: true, state: { plans: { short: [{ id: 'p1', text: '浇花', status: 'open', importance: 5 }], medium: [], long: [] }, emotions: { base: {}, custom: [] }, feelings: { base: {}, custom: [] } } }),
      action: () => ({ ok: true }),
    },
    getSchedulerStatus: () => ({ running: false }),
  });

  const first = await supervisor.reconcile();
  ok(first.main.running === true, '主循环启动');
  const bootstrapCount = ctx.calls.filter(([kind]) => kind === 'prompt').length;
  ok(bootstrapCount === 2, '启动时首次 busy、重试成功（2 次投递）');
  const bootstrapCall = ctx.calls.find(([kind]) => kind === 'prompt');
  ok(typeof bootstrapCall?.[2]?.throwIfAborted === 'function', 'prompt 必须传 AbortSignal（DSH 0.2.x 会调用 throwIfAborted）');
  ok(typeof bootstrapCall?.[1]?.requestId === 'string' && bootstrapCall[1].requestId.length > 8, 'prompt 必须带 requestId（DSH SessionPromptRequest 必填）');
  const firstSession = first.main.sessionId;
  config = { ...config, subsystems: { ...config.subsystems, main: { ...config.subsystems.main, enabled: false } } };
  await supervisor.reconcile();
  config = { ...config, subsystems: { ...config.subsystems, main: { ...config.subsystems.main, enabled: true } } };
  const secondStart = await supervisor.reconcile();
  // P14-R2：关→开是**沿用**同一个主会话（不是建新会话）；P14-R7 一个角色只允许一个主循环。
  ok(secondStart.main.sessionId === firstSession, '关→开沿用同一主会话', JSON.stringify(secondStart.main));
  ok(ctx.calls.filter(([kind]) => kind === 'create').length === 1, '关→开不建新会话');

  // 命令表出现活跃命令：等过投递冷却（wakeCoalesceMs=5000）后 tick 应该以 command 叫醒
  // P58-R7：先铺 3 轮刚发生的短时记忆（间隔 40 分钟），窄窗 tick 才有东西可带。
  for (let i = 0; i < 3; i += 1) {
    const at = Date.now() - (i * 40 + 5) * 60 * 1000;
    const written = appendShortMemory(tmp, {
      key: 'console', kind: 'console', source: 'inbound', speaker: '主人',
      text: `刚才聊的第${i + 1}件事：${'把要做的事一条条记下来，别漏了要紧的那件'.slice(0, 36)}`,
      at: new Date(at).toISOString(),
    }, { now: at });
    assert.equal(written.ok, true, `窄窗夹具 ${i + 1} 写入`);
  }
  await sleep(5400);
  const created = createCommand(tmp, { target: 'work', goal: '改一个文件', risk: 'R1' }, { by: 'main', characterId: 'c1' });
  ok(created.ok === true, '创建命令');
  const commandTick = await supervisor.tickMain();
  ok(commandTick.delivered === true && commandTick.reason === 'command', '命令变化叫醒主循环', JSON.stringify(commandTick));
  const lastPrompt = ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.content?.[0]?.text ?? '';
  ok(lastPrompt.includes('命令表有变化'), '命令唤醒提示词');
  ok(lastPrompt.includes('【会话令牌】'), '唤醒提示词带令牌');
  // P58-R7：连着聊 → 窄窗（最近记忆 ≤300、tick 总长 ≤1200）。
  const narrowRecent = recentBlockOf(lastPrompt);
  ok(narrowRecent.length > 0, '连着聊的 tick 带最近记忆');
  ok(narrowRecent.length <= 300, `窄窗最近记忆 ≤300 字（${narrowRecent.length}）`);
  ok(lastPrompt.length <= 1200, `窄窗 tick 总长 ≤1200（${lastPrompt.length}）`);
  ok(statusRecentMode(supervisor) === 'narrow', '状态卡显示这次是窄窗', statusRecentMode(supervisor));

  // 计划闹钟：可以绕过主循环自己的静默/日上限
  await sleep(5400);
  const planWake = await supervisor.wakeMain({ reason: 'plan', detail: '记得浇花', bypassLimits: true });
  ok(planWake.delivered === true, '计划闹钟叫醒主循环');
  ok(String(ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.content?.[0]?.text ?? '').includes('计划闹钟'), '计划闹钟提示词');

  // 静默只压“主动想一次”；手动叫醒不受影响（主循环是心脏）
  config = { ...config, subsystems: { ...config.subsystems, main: { ...config.subsystems.main, quietStart: '00:00', quietEnd: '23:59' } } };
  const quiet = await supervisor.wakeMain({ reason: 'think' });
  ok(quiet.skipped === 'quiet', '静默时段拦住主动想', JSON.stringify(quiet));
  const manualWake = await supervisor.wakeMain({ reason: 'manual' });
  ok(manualWake.delivered === true, '手动叫醒不受静默影响', JSON.stringify(manualWake));

  // dailyMax 已废弃：即使配置 dailyMax=1，普通 tick 也不再被拦。
  // 静默窗口设成 start===end（=不静默），否则这条断言会依赖“跑测试时是白天还是深夜”。
  config = { ...config, subsystems: { ...config.subsystems, main: { ...config.subsystems.main, quietStart: '00:00', quietEnd: '00:00', dailyMax: 1 } } };
  await sleep(5400);
  const tickWake = await supervisor.wakeMain({ reason: 'tick' });
  ok(tickWake.delivered === true, 'dailyMax 不再拦主循环', JSON.stringify(tickWake));
  await sleep(5400);
  const planBypass = await supervisor.wakeMain({ reason: 'plan', detail: '计划闹钟', bypassLimits: true });
  ok(planBypass.delivered === true, '计划闹钟仍可叫醒');

  const status = supervisor.status();
  ok(status.main.promptCountToday >= 3, '状态显示醒次数');
  ok(status.main.activeCommands >= 1, '状态显示活跃命令');
  ok(status.main.dailyMaxIgnored === true, '状态标明 dailyMax 已忽略');
  ok(status.main.heartbeatMs === 300000, '默认心跳 300 秒');

  // ── P58-R7：久别场景 → 宽窗最近记忆（1500 字量级），tick 总长 ≤2400 ──────
  // 1) 铺 20 轮短时记忆（每轮隔 40 分钟、标题 50 字），够把宽窗填满。
  const memNow = Date.now();
  for (let i = 0; i < 20; i += 1) {
    const at = memNow - (i * 40 + 60) * 60 * 1000;
    const title = `第${String(i + 1).padStart(2, '0')}轮：${'海边散步和晚饭的细节全都记在这里'.slice(0, 30)}${'。'}`;
    const written = appendShortMemory(tmp, {
      key: 'console', kind: 'console', source: 'inbound', speaker: '主人',
      text: title.repeat(2), at: new Date(at).toISOString(),
    }, { now: at });
    ok(written.ok === true, `夹具短时记忆 ${i + 1} 写入`, written.error ?? '');
  }
  // 2) 把时钟拨到 3 小时后（= 久别），再叫醒一次：窗口应按间隔走宽窗。
  const realDateNow = Date.now;
  const SHIFT_MS = 3 * 60 * 60 * 1000;
  Date.now = () => realDateNow() + SHIFT_MS;
  try {
    const wideWake = await supervisor.wakeMain({ reason: 'tick' });
    ok(wideWake.delivered === true, '久别后 tick 投递成功', JSON.stringify(wideWake));
    const widePrompt = ctx.calls.filter(([kind]) => kind === 'prompt').at(-1)?.[1]?.content?.[0]?.text ?? '';
    const wideRecent = recentBlockOf(widePrompt);
    ok(wideRecent.length > 0, '久别后 tick 含最近记忆');
    ok(wideRecent.length >= 900, `宽窗最近记忆到 1500 字量级（${wideRecent.length}）`);
    ok(wideRecent.length <= 1500, `宽窗最近记忆 ≤1500（${wideRecent.length}）`);
    ok(widePrompt.length <= 2400, `宽窗 tick 总长 ≤2400（${widePrompt.length}）`);
    ok(statusRecentMode(supervisor) === 'wide', '状态卡显示这次是宽窗', statusRecentMode(supervisor));
    ok(Number(supervisor.status()?.main?.recentWindow?.limitChars) === 1500, '状态卡带宽窗字数上限');
    ok(Number(supervisor.status()?.main?.recentWindow?.maxChars) === 2400, '状态卡带宽窗总长上限');
  } finally {
    Date.now = realDateNow;
  }

  // 3) 宽窗同时有技巧块时：预算优先保技巧块，最近记忆按剩余额度收窄，总长仍 ≤2400。
  const wideWithSkill = buildMainTickPrompt({
    reason: 'tick', detail: '久别回来',
    characterName: '测试', owner: '主人', characterDir: tmp,
    token: 'tok-test', config, commands: [],
    innerSummary: '情绪：平静', recentLimitChars: 1500, recentMaxRounds: 16, maxChars: 2400,
    skillHintBlock: '【技巧 · 用得上】\n- 01 先看天气再出门\n- 02 别在深夜发消息',
    now: memNow - 60 * 60 * 1000,
  });
  ok(wideWithSkill.includes('【最近记忆】'), '宽窗＋技巧块：最近记忆还在');
  ok(wideWithSkill.includes('【技巧 · 用得上】'), '宽窗＋技巧块：技巧块还在（没被尾部截断）');
  ok(wideWithSkill.includes('- 02 别在深夜发消息'), '技巧块最后一条完整保留');
  ok(wideWithSkill.length <= 2400, `宽窗＋技巧块总长 ≤2400（${wideWithSkill.length}）`);
  const withSkillRecent = recentBlockOf(wideWithSkill);
  ok(withSkillRecent.length > 120, `技巧块占额度后最近记忆仍 >120（${withSkillRecent.length}）`);
  ok(withSkillRecent.length < 1500, `技巧块占额度后最近记忆不超过宽窗上限（${withSkillRecent.length}）`);
  // 技巧块哪怕很长，也只砍最近记忆的额度，不会反过来砍技巧。
  const hugeSkill = `【技巧 · 用得上】\n${'技'.repeat(380)}`;
  const hugeSkillTick = buildMainTickPrompt({
    reason: 'tick', characterName: '测试', owner: '主人', characterDir: tmp,
    token: 'tok-test', config, commands: [], recentLimitChars: 1500, recentMaxRounds: 16,
    maxChars: 2400, skillHintBlock: hugeSkill, now: memNow - 60 * 60 * 1000,
  });
  ok(hugeSkillTick.length <= 2400, `超长技巧块 tick ≤2400（${hugeSkillTick.length}）`);
  ok(hugeSkillTick.trimEnd().endsWith('技'.repeat(20)), '超长技巧块整块保留在末尾');
  // 没有任何最近记忆时：技巧块照旧，总长 ≤1200（窄窗）。
  const emptyTick = buildMainTickPrompt({
    reason: 'tick', characterName: '测试', owner: '主人', characterDir: path.join(tmp, 'no-such-dir'),
    token: 'tok-test', config, commands: [], recentLimitChars: 300, maxRounds: 6, maxChars: 1200,
    skillHintBlock: '【技巧 · 用得上】\n- 01 测试', now: memNow,
  });
  ok(emptyTick.includes('【技巧 · 用得上】') && emptyTick.length <= 1200, '没有回忆时技巧块不受影响');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystem-main-tick 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-main-tick 通过');
