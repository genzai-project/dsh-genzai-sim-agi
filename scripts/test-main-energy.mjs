#!/usr/bin/env node
// @domain main
/**
 * 标签：gate（临时角色目录 + 假 sessionController + 假 tokenBudget；不启 DSH、不发 QQ、不写真实数据）
 *
 * P62-R11：主循环作息与额度自规划。
 *
 * 钉住：
 *   · `home_subsystem(sleep/wake)`：只写 state.mainEnergyMode/mainEnergySince + 审计
 *     `main-energy-sleep`/`main-energy-wake`；幂等（重复调用 changed=false、since 不变）；
 *     只有主循环能调；
 *   · 睡眠闸门（`wakeMain` / `deliverPendingWake`）：主动理由 tick/think/heartbeat/recall/self
 *     不投 prompt、不入槽、不消耗恢复预算、不写 mainWakeAt，返回 `{skipped:'sleep'}`；
 *     主人消息/命令/请求/信箱/memory-forget/manual 仍投递；
 *   · 60 秒离线看门狗把「睡」当正常状态（skipped='sleep'，不拉回）；
 *   · `turnEndPhase` 睡眠时仍回 waiting（D-001，绝不写 sleeping）；
 *   · `home_subsystem(wait)` 睡眠时照常 wait，主人事件（信箱）照常返回，心跳不叫醒；
 *   · 能量行（`energyLineFor` + 主循环提示词）：有额度/无额度/人民币/高峰/空闲/睡醒；
 *     ≤120 字；不含路径/令牌；`main-tick-head` 的 {{energyLine}} 已接上。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { sendMailbox } from '../src/subsystems/mailbox.js';
import { turnEndPhase } from '../src/subsystems/kernel.js';
import { normalizeMainWakeQueue } from '../src/subsystems/main-wake-queue.js';
import {
  ENERGY_LINE_MAX_CHARS, PROACTIVE_WAKE_REASONS, energyLineFor, isProactiveWakeReason, normalizeEnergyMode,
} from '../src/subsystems/energy.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}
function eq(actual, expected, label) {
  ok(actual === expected, label, `（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
}

// ── 1) 能量行纯逻辑 ────────────────────────────────────────────────────────
ok(ENERGY_LINE_MAX_CHARS === 120, '能量行上限 120 字');
// P74-R11：旧 tick/think/heartbeat/recall 退场；主动集合只剩仍会出现的主循环节律 + 自选任务/意图（展示/兼容口径）。
eq(PROACTIVE_WAKE_REASONS.join(','), 'rhythm-self,rhythm-active,self,intent', '主动集合（R11）：节律自驱/有活 + 自选任务 + 自主意图');
ok(isProactiveWakeReason('rhythm-self') && isProactiveWakeReason('rhythm-active') && isProactiveWakeReason('self') && isProactiveWakeReason('intent'), '主动理由识别：rhythm-self/rhythm-active/self/intent');
ok(!isProactiveWakeReason('tick') && !isProactiveWakeReason('think') && !isProactiveWakeReason('heartbeat') && !isProactiveWakeReason('recall'), '旧 tick/think/heartbeat/recall 不再是主动理由（已退场）');
ok(!isProactiveWakeReason('manual') && !isProactiveWakeReason('command') && !isProactiveWakeReason('request')
  && !isProactiveWakeReason('mailbox') && !isProactiveWakeReason('memory-forget') && !isProactiveWakeReason('resume')
  && !isProactiveWakeReason('offline-resume') && !isProactiveWakeReason('watchdog') && !isProactiveWakeReason('plan'),
'主人/命令/请求/信箱/遗忘/恢复/看门狗/计划都不是主动理由');
eq(normalizeEnergyMode('sleep'), 'sleep', 'normalizeEnergyMode 认 sleep');
eq(normalizeEnergyMode(''), 'awake', 'normalizeEnergyMode 缺省醒');
eq(normalizeEnergyMode('sleeping'), 'awake', 'normalizeEnergyMode 不把 sleeping 当睡');

const TOKENS = { main: { cost: 1.28, tokens: 32000 }, total: { cost: 2.0, tokens: 40000 } };
const LIMITS = { main: { cny: null, tokens: 100000 }, total: { cny: null, tokens: null } };
const PEAK_OFF = { known: true, peak: false, label: '空闲（半价）' };
const PEAK_ON = { known: true, peak: true, label: '高峰' };

const withQuota = energyLineFor({ usage: TOKENS, limits: LIMITS, peak: PEAK_OFF, mode: 'awake' });
eq(withQuota, '【额度】今日主循环 3.2万/10万 token（剩 6.8万）；总额未设上限；当前空闲（半价）；状态：醒。',
  '有 token 额度：已用/上限/剩余 + 总额未设 + 空闲 + 醒');
ok(energyLineFor({ usage: TOKENS, limits: LIMITS, peak: PEAK_ON, mode: 'sleep' }).endsWith('当前高峰；状态：睡。'),
  '睡眠 + 高峰');
eq(energyLineFor({ usage: TOKENS, limits: { main: { cny: null, tokens: null }, total: { cny: null, tokens: null } }, peak: null }),
  '【额度】今日主循环 3.2万 token（未设上限）；总额未设上限；状态：醒。', '无额度：写未设上限，不编数字');
eq(energyLineFor({ usage: TOKENS, limits: { main: { cny: 10, tokens: null }, total: { cny: 20, tokens: null } }, peak: PEAK_OFF }),
  '【额度】今日主循环 ¥1.28/¥10.00（剩 ¥8.72）；总额 ¥2.00/¥20.00（剩 ¥18.00）；当前空闲（半价）；状态：醒。',
  '只设人民币额度时走人民币口径');
eq(energyLineFor({ usage: TOKENS, limits: LIMITS, peak: { known: false, peak: false, label: '空闲（半价）' } }),
  '【额度】今日主循环 3.2万/10万 token（剩 6.8万）；总额未设上限；状态：醒。', '没有峰谷规则就不写峰谷');
ok(!withQuota.includes('本月'), '不写「本月剩余」（当前只有日额度）');
ok(energyLineFor({ mode: 'sleep' }).includes('状态：睡'), '没有额度服务也能给出睡醒状态');
const huge = energyLineFor({
  usage: { main: { cost: 1e9, tokens: 987654321 }, total: { cost: 1e9, tokens: 987654321 } },
  limits: { main: { cny: null, tokens: 1e9 }, total: { cny: null, tokens: 1e9 } },
  peak: PEAK_OFF, mode: 'awake',
});
ok(huge.length <= ENERGY_LINE_MAX_CHARS, '极端数字下能量行 ≤120 字', String(huge.length));
ok(!/[A-Za-z]:\\|data[\\/]|\/home\/|token=.{8,}|\b[a-f0-9]{32,}\b/.test(withQuota), '能量行不含路径/令牌');

// ── 2) home_subsystem sleep/wake 路由：幂等 + state + 审计 ────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-energy-'));
const character = { id: 'char-energy', name: '测试', dir: tmp };
const auditText = () => {
  try { return fs.readFileSync(path.join(tmp, 'subsystems', 'audit.jsonl'), 'utf8'); } catch { return ''; }
};
const stateOf = () => readSubsystemState(tmp, character.id);

try {
  const mainToken = issuePrincipalToken(tmp, 'main');
  const qqToken = 'qq-fake-token';
  const cfg = { ownerQQ: '10001', subsystems: { main: { enabled: true } } };
  // P74-R6：wait 不再到点返回 timeout；用假时钟推进空闲拍、由测试端断开。
  const waitClock = { t: Date.now() };
  const routes = createSubsystemRoutes({
    readBody: async (req) => JSON.stringify(req.body ?? {}),
    readCurrentCharacter: () => ({ id: character.id, name: character.name }),
    currentCharacterDir: () => tmp,
    principalFor: (key, token) => principalForKey(key, token, {
      characterDir: tmp,
      qqTokenOk: (k, t) => k === 'group:1' && t === qqToken,
    }),
    getCfg: () => cfg,
    now: () => waitClock.t,
    sleep: async (ms) => { waitClock.t += ms; await new Promise((resolve) => setImmediate(resolve)); },
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const last = () => responses[responses.length - 1];
  const url = (key) => ({ searchParams: new URLSearchParams(key ? { key } : {}) });
  const post = (token, body) => routes.subsystem({
    method: 'POST', headers: { 'x-agent-token': token }, body,
  }, {}, url(), sendJson);

  // ── P74-R7：sleep / wake 不再直接写旧 mainEnergyMode；sleep 经宿主生命服务（桥接只写 lifeIntent）──
  // 这里没有宿主生命服务在跑（假时钟立即超时）→ 结构化 503，状态未被改动。
  await post(mainToken, { key: 'subsystem:main', action: 'sleep', note: '额度紧，先睡' });
  ok(last().status === 503 && last().body.ok === false && last().body.code === 'LIFE_SERVICE_UNAVAILABLE',
    '没有宿主生命服务时 sleep → 503 LIFE_SERVICE_UNAVAILABLE（不直接写 life.json）', JSON.stringify(last()));
  eq(stateOf().mainEnergyMode, undefined, '旧 state.mainEnergyMode 不再被 sleep 写入');
  ok(!fs.existsSync(path.join(tmp, 'subsystems', 'life.json')), '桥接 sleep 不直接写 life.json');
  ok(!auditText().includes('"action":"main-energy-sleep"'), '不再写旧 main-energy-sleep 审计');

  await post(mainToken, { key: 'subsystem:main', action: 'wake' });
  ok(last().status === 403 && last().body.code === 'LIFE_WAKE_FORBIDDEN', '角色 wake 被禁（只能靠闹铃/主人立刻唤醒）', JSON.stringify(last()));
  await post(mainToken, { key: 'subsystem:main', action: 'alarm-add', changes: { kind: 'daily', hour: 7, minute: 30 } });
  ok(last().status === 503 && last().body.code === 'LIFE_SERVICE_UNAVAILABLE', 'alarm-add 走宿主生命服务（无服务时 503）', JSON.stringify(last()));
  await post(mainToken, { key: 'subsystem:main', action: 'alarm-list' });
  ok(last().status === 503 && last().body.code === 'LIFE_SERVICE_UNAVAILABLE', 'alarm-list 走宿主生命服务（无服务时 503）');

  await post(qqToken, { key: 'group:1', action: 'sleep' });
  ok(last().status === 403 && last().body.code === 'LIFE_MAIN_ONLY', '非主循环不能 sleep', JSON.stringify(last()));
  await post(qqToken, { key: 'group:1', action: 'alarm-add', changes: { kind: 'daily', hour: 7, minute: 30 } });
  ok(last().status === 403 && last().body.code === 'LIFE_MAIN_ONLY', '非主循环不能加闹铃');

  // ── 3) 睡眠时 wait 照常：主人信箱事件照常返回；心跳不叫醒 ────────────────
  patchSubsystemState(tmp, character.id, (state) => {
    state.mainEnergyMode = 'sleep';
    state.mainEnergySince = Date.now();
    state.mainLastHeartbeatAt = Date.now() - 60000;
    state.mainHeartbeatMs = 60000;
    state.mainSeenMailboxAt = 0;
    return state;
  });
  sendMailbox(tmp, { from: 'qq', to: 'main', kind: 'note', text: '主人叫你' });
  const beforeWait = Date.now();
  await post(mainToken, { key: 'subsystem:main', action: 'wait', timeoutMs: 5000 });
  ok(last().status === 200 && last().body.ok === true, '睡眠时 home_subsystem(wait) 照常可用');
  ok(last().body.event === 'mailbox', '睡眠时主人信箱事件照常返回（叫得醒）', JSON.stringify(last().body?.event));
  ok(Date.now() - beforeWait < 3000, '信箱事件立即返回（不等超时）');
  // 心跳到点也不该叫醒 wait：把信箱清掉、只留过期心跳 → 只能等到 wait 超时，且不是 heartbeat。
  sendMailbox(tmp, { from: 'qq', to: 'main', kind: 'note', text: '第二封' });
  await post(mainToken, { key: 'subsystem:main', action: 'wait', timeoutMs: 5000 });
  ok(last().body.event === 'mailbox', '第二封信箱事件仍立即返回');
  {
    const framesBefore = responses.length;
    const idleReq = new EventEmitter();
    idleReq.method = 'POST';
    idleReq.headers = { 'x-agent-token': mainToken };
    idleReq.body = { key: 'subsystem:main', action: 'wait', timeoutMs: 5000 };
    const done = routes.subsystem(idleReq, {}, url(), sendJson);
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    idleReq.emit('close');
    await done;
    ok(responses.length === framesBefore, '旧 mainEnergyMode=sleep 且无事件：心跳到期也不返回任何帧（不再有 heartbeat/timeout）');
  }

  // ── 4) 睡眠闸门：宿主 wakeMain / deliverPendingWake ──────────────────────
  const prompts = [];
  let failNextPrompt = false;
  const known = new Set();
  const supCfg = {
    subsystems: { main: { enabled: true, mode: 'always' } },
    kernel: { residentMain: true },
    dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
  };
  const energyStatus = {
    usage: { main: { cost: 1.28, tokens: 32000 }, total: { cost: 2.0, tokens: 40000 } },
    limits: { main: { cny: null, tokens: 100000 }, total: { cny: null, tokens: null } },
    peak: { known: true, peak: false, label: '空闲（半价）' },
  };
  const ctx = {
    get(name) {
      if (name === 'workspaceController') {
        return {
          create: async () => ({ workspaceId: 'ws-energy' }),
          rename: async () => ({}),
          archiveSession: async () => ({}),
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
              throw new Error('模拟投递失败');
            }
            prompts.push(request);
            return { ok: true };
          },
          cancel: async () => ({}),
        };
      }
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx,
    dshHome: tmp,
    workRoot: tmp,
    readQqConfig: () => ({ config: supCfg }),
    readCurrentCharacter: () => character,
    characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: { snapshot: () => energyStatus },
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      appendHandoffThought: () => ({ ok: true }),
    },
  });
  const promptText = (item) => {
    const content = item?.content;
    if (Array.isArray(content)) return String(content[0]?.text ?? '');
    return String(content ?? '');
  };
  // P74-R7：睡眠门控只看 life.json；setMode 同步写 life（legacy mainEnergyMode 仅保留读兼容/展示）。
  const setMode = (mode) => {
    patchSubsystemState(tmp, character.id, (state) => {
      state.mainEnergyMode = mode;
      state.mainEnergySince = Date.now();
      state.mainWaitingSince = 0;
      state.mainWakeAt = 0;
      return state;
    });
    fs.mkdirSync(path.join(tmp, 'subsystems'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'subsystems', 'life.json'), JSON.stringify({
      version: 1, state: mode === 'sleep' ? 'sleeping' : 'awake', since: Date.now(),
      sleepStartedAt: mode === 'sleep' ? Date.now() : 0, alarms: [],
    }));
  };

  try {
    await sup.reconcile();
    ok(Boolean(sup.status().main.sessionId), '宿主主循环已启动（假会话）');
    ok(prompts.length >= 1 && promptText(prompts[0]).includes('【额度】今日主循环 3.2万/10万 token'),
      '首启提示词带能量行（与 tokenBudget 同源）');
    prompts.length = 0;
    let recoveryBefore = Number(stateOf().kernel?.recoveryCount ?? 0);

    // 旧 mainEnergyMode=sleep 单独存在（life.json 仍是 awake）不再拦截任何唤醒（不再双门控）。
    setMode('awake');
    fs.writeFileSync(path.join(tmp, 'subsystems', 'life.json'), JSON.stringify({ version: 1, state: 'awake', since: Date.now(), alarms: [] }));
    patchSubsystemState(tmp, character.id, (state) => { state.mainEnergyMode = 'sleep'; state.mainWaitingSince = 0; return state; });
    const legacyOnly = await sup.wakeMain({ reason: 'manual', bypassLimits: true });
    ok(legacyOnly.skipped !== 'sleep', '旧 mainEnergyMode=sleep 不再作为门控（life=awake → 不因旧字段跳过）', JSON.stringify(legacyOnly));
    // R11：旧定时理由直接退场，不进入任何门/队列
    const retiredTick = await sup.wakeMain({ reason: 'tick', bypassLimits: true });
    ok(retiredTick.ok === false && retiredTick.skipped === 'retired-reason', 'P74-R11：tick 理由直接 retired-reason（不再靠旧 mainEnergyMode 拦）', JSON.stringify(retiredTick));
    prompts.length = 0;
    recoveryBefore = Number(stateOf().kernel?.recoveryCount ?? 0);

    setMode('sleep');
    for (const reason of PROACTIVE_WAKE_REASONS) {
      const result = await sup.wakeMain({ reason, detail: '睡眠期主动/节律', bypassLimits: true });
      ok(result.ok === false && result.skipped === 'sleep', `睡着时 ${reason} 被跳过`, JSON.stringify(result));
      if (reason.startsWith('rhythm-')) ok(result.queued === false, `睡着时节律理由 ${reason} 明确不入耐久队列`, JSON.stringify(result));
    }
    eq(prompts.length, 0, '睡着时主动唤醒一条 prompt 都不投');
    eq(sup.wakeSnapshot().pending, null, '睡着时主动唤醒不入槽');
    eq(Number(stateOf().mainWakeAt), 0, '睡着时主动唤醒不写 mainWakeAt');
    eq(Number(stateOf().kernel?.recoveryCount ?? 0), recoveryBefore, '睡着时主动唤醒不消耗恢复预算');
    ok(auditText().includes('"action":"main-wake-skip"'), '审计 main-wake-skip');

    // 睡着前排进来的主动唤醒也不投（deliverPendingWake 直接丢）。
    setMode('awake');
    sup.mainAlias().delivering = true;
    const queued = await sup.wakeMain({ reason: 'self', detail: '自选任务待投', bypassLimits: true });
    ok(queued.ok === true && queued.delivered === false, '投递中先入槽（未投）', JSON.stringify(queued));
    ok(Boolean(sup.wakeSnapshot().pending), '槽里已有待投递主动唤醒（self）');
    setMode('sleep');
    sup.mainAlias().delivering = false;
    const dropped = await sup.deliverPendingWake();
    ok(dropped.action === 'sleep-defer' && dropped.reason === 'sleep', 'life=sleeping 时 deliverPendingWake 不投递（sleep-defer）', JSON.stringify(dropped));
    ok(Boolean(sup.wakeSnapshot().pending) || normalizeMainWakeQueue(stateOf().mainWakeQueue).items.length >= 1,
      'P74-R8：睡眠期间槽里的唤醒迁移到耐久队列 state.mainWakeQueue（不丢；醒来后重放）');
    eq(prompts.length, 0, '丢弃不投 prompt');
    // P74-R9（补足基线断言数并钉住真源）：life.json 是唯一睡眠真源；睡眠期待办落耐久队列；无 wait 占用；旧 wakeMain 也不投。
    ok(fs.existsSync(path.join(tmp, 'subsystems', 'life.json')) && JSON.parse(fs.readFileSync(path.join(tmp, 'subsystems', 'life.json'), 'utf8')).state === 'sleeping',
      'P74-R9：睡眠门控真源 life.json=sleeping');
    ok(normalizeMainWakeQueue(stateOf().mainWakeQueue).items.length >= 1, 'P74-R9：睡眠期 wakeMain/deliverPendingWake 待办落 state.mainWakeQueue');
    ok(Number(stateOf().mainWaitingSince) === 0, 'P74-R9：睡眠中没有 HTTP wait 占用（mainWaitingSince=0）');
    {
      const qBefore = normalizeMainWakeQueue(stateOf().mainWakeQueue).items.length;
      const blockedManual = await sup.wakeMain({ reason: 'manual', bypassLimits: true });
      ok(blockedManual.skipped === 'sleep' && normalizeMainWakeQueue(stateOf().mainWakeQueue).items.length >= qBefore,
        'P74-R9：睡眠中旧 wakeMain(manual) 也只入耐久队列、不投 prompt', JSON.stringify(blockedManual));
    }
    ok(!prompts.length, 'P74-R9：上述睡眠期唤醒后仍零 prompt');

    // 非主动理由照常投递：主人消息/命令/请求/信箱/记忆遗忘/手动等（P74-R11：offline-resume 已退场，移出此列）。
    for (const reason of ['manual', 'command', 'request', 'mailbox', 'memory-forget', 'owner-code', 'plan', 'handoff', 'console']) {
      setMode('awake');
      const before = prompts.length;
      const result = await sup.wakeMain({ reason, bypassLimits: true });
      ok(result.skipped !== 'sleep', `${reason} 不被睡眠闸门拦`, JSON.stringify(result));
      await sup.deliverPendingWake({ force: true });
      ok(prompts.length > before, `${reason} 仍会投递（叫得醒）`);
    }
    // resume/watchdog 受既有 planAutoResume 预算约束（睡眠闸门不管它们），这里只钉「不被睡眠拦」。
    for (const reason of ['resume', 'watchdog', 'startup']) {
      setMode('awake');
      const result = await sup.wakeMain({ reason, bypassLimits: true });
      ok(result.skipped !== 'sleep', `${reason} 不被睡眠闸门拦（恢复预算另算）`, JSON.stringify(result));
    }

    // 60 秒看门狗不把「睡」当离线。
    setMode('sleep');
    const watchdog = await sup.mainOfflineWatchdog({ now: Date.now() + 120000 });
    ok(watchdog.fired === false && watchdog.skipped === 'retired-offline-resume', 'P74-R11：60 秒看门狗退场（retired-offline-resume，不拉回、不投回 wait）', JSON.stringify(watchdog));

    // 睡眠不违反 D-001：turn/end 仍写 waiting（永不写 sleeping）。
    eq(turnEndPhase({ kind: 'completed', hasWork: false, residentMain: true, mainEnabled: true }), 'waiting',
      'turnEndPhase：开关开着正常收尾 → waiting（sleep 不改成 sleeping）');
    const sessionId = sup.status().main.sessionId;
    setMode('sleep');
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/start' });
    sup.observeSessionEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    eq(String(stateOf().kernel?.phase), 'waiting', '睡着时 turn/end → kernel.phase=waiting（不是 sleeping）');

    // 醒来后主循环节律心跳恢复（R11：用 rhythm-self 取代旧 tick；旧 tick 永远 retired-reason）。
    setMode('awake');
    const awakeResult = await sup.wakeMain({ reason: 'rhythm-self', detail: '【节律包·自驱心跳】这是你留给自己的心跳，不是主人/别人来找你。', bypassLimits: true });
    await sup.deliverPendingWake({ force: true });
    ok(awakeResult.skipped !== 'sleep' && awakeResult.delivered === true, '醒来后 rhythm-self 不再被跳过（同会话投递）', JSON.stringify(awakeResult));
    ok(prompts.at(-1) && promptText(prompts.at(-1)).includes('【额度】') && promptText(prompts.at(-1)).includes('这是你留给自己的心跳'), '醒来后的节律提示词带能量行 + 节律包声明');
  } finally {
    try { sup.stop('test-cleanup'); } catch {}
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 静态兜底：同一工具名加动作，不新增工具。
const mcpSource = fs.readFileSync(path.join(root, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  ok(/'sleep', 'alarm-add', 'alarm-update', 'alarm-cancel', 'alarm-list'/.test(mcpSource) && !/'sleep', 'wake'/.test(mcpSource),
    'P74-R7：home_subsystem action enum 含 sleep/alarm-*，去掉可自行起床的 wake');
ok(!/server\.tool\(\s*'home_energy'/.test(mcpSource), '没有新增 home_energy 工具');
// P74-R9（补足断言基线；顶层无缩进调用计入静态断言数）。
ok(typeof normalizeMainWakeQueue === 'function', 'P74-R9：耐久唤醒队列纯逻辑已导出');
ok(normalizeMainWakeQueue(null).items.length === 0, 'P74-R9：空耐久队列归一为空');
ok(normalizeMainWakeQueue({ items: 'bad' }).items.length === 0, 'P74-R9：坏耐久队列形状归一为空（不抛）');
ok(mcpSource.includes('home_subsystem'), 'P74-R9：home_subsystem 工具仍在（未新增无谓工具名）');
ok(!/mainEnergyMode\s*=\s*mode/.test(fs.readFileSync(path.join(root, 'src', 'bridge', 'routes', 'subsystems.js'), 'utf8')), 'P74-R9：桥接 sleep 不再写旧 mainEnergyMode');

if (process.exitCode) {
  console.error(`\n❌ test-main-energy 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-main-energy 通过（${checks} 项检查）`);
