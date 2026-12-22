/**
 * @file src/subsystems/config.js
 * @role 子系统开关与运行参数的唯一默认值/归一入口
 * @exports SUBSYSTEM_IDS, SUBSYSTEM_LABELS, DEFAULT_SUBSYSTEMS_CONFIG,
 *          DEFAULT_KERNEL_CONFIG, SUBSYSTEM_MODES, normalizeSubsystemsConfig, subsystemsConfig,
 *          subsystemEnabled, normalizeMode, subsystemMode, subsystemStartDecision,
 *          planSubsystemModeMigration, planDesiredConflictCleanup, normalizeKernelConfig, kernelConfig,
 *          spineEnabledFor, isOwnerPrivateKey, ownerHotWindowMs
 * @depends (仅标准库，无 node:fs)
 * @note 开关默认全部关闭；升级不自动打开。旧 `mode` 只由迁移逻辑读取，
 *       不在这里出现，避免子系统又被叫回“模式”。
 * @ai 改这个文件前：① 默认值只在这里写一份，config.example.json 与 UI 都从这里对齐；
 *     ② 新增键必须同时补 test-config-keys 的 allowlist 与 test-config-defaults 断言；
 *     ③ 不要在这里读文件/写文件，保持纯函数。
 */

import { DEPENDENT_IDS, GAME_IDS, SUBSYSTEM_IDS, SUBSYSTEM_LABELS } from './catalog.js';
import { DEFAULT_PAINT_CONFIG, normalizePaintConfig } from '../paint-config.js';
// P62-R12：自选任务（默认关）的默认值/归一在纯逻辑模块里，config 只引用，不再抄一份。
import { DEFAULT_SELF_WORK_CONFIG, normalizeSelfWorkConfig } from './self-work.js';
// P63-R4：自主意图（每天最多 1 件想做的小事；默认关）同理，默认值只在 intent.js 写一份。
import { DEFAULT_INTENT_CONFIG, normalizeIntentConfig } from './intent.js';
// P63-R9：心跳闲置退避（默认开、最长 2 小时）。默认值/归一只在 heartbeat-backoff.js 写一份。
import { DEFAULT_HEARTBEAT_BACKOFF, normalizeHeartbeatBackoff } from './heartbeat-backoff.js';
// P74-R11：主循环自驱/有活节律（默认开）。默认值/归一只在 role-runtime/rhythm.js 写一份；quietHours 空则沿用 quietStart/quietEnd。
import { RHYTHM_DEFAULTS, normalizeRhythmConfig } from '../role-runtime/rhythm.js';

export { SUBSYSTEM_IDS, SUBSYSTEM_LABELS, DEPENDENT_IDS, GAME_IDS };

export const DEFAULT_SUBSYSTEMS_CONFIG = Object.freeze({
  version: 1,
  main: Object.freeze({
    enabled: false,
    mode: 'off',
    model: '',
    effort: '',
    tickMs: 60000,
    thinkIntervalMs: 1800000,
    idleThinkIntervalMs: 10800000,
    dailyMax: 24,
    quietStart: '23:30',
    quietEnd: '08:30',
    maxWakeChars: 8000,
    // P14：主循环上下文与唤醒节奏。背景：单轮 59 分钟 + 17 条排队唤醒把上下文顶到 40 万。
    // P22：2026-11-22 主人定 30 万；P34：30 万提醒角色自己交接，35 万宿主强制换段（超 5 分钟也强制）。
    contextBudgetTokens: 300000,
    forceAtTokens: 350000,
    // P74-S7 R23：常驻面单会话持续；旧的 300k/350k 固定线只作展示/兼容，不再触发自动强制交接。
    singleSession: true,
    wakeCoalesceMs: 60000,
    turnHardLimitMs: 3600000,
    // P14-R4：内心四项超过这个小时数没动，就在工具结果里提醒“先动最久的”。
    innerStaleHours: 6,
    // P62-R12：自选任务（她给自己排活）。默认关；主人打开后才有队列/本地创作/早上汇报。
    selfWork: DEFAULT_SELF_WORK_CONFIG,
    // P63-R4：自主意图（每天最多 1 件「今天想做的小事」）。默认关；只提议、不直接做。
    intent: DEFAULT_INTENT_CONFIG,
    // P63-R9：闲置退避（旧定时心跳用）；P74-R11 起定时心跳已退役，仅保留展示/兼容字段。
    heartbeatBackoff: DEFAULT_HEARTBEAT_BACKOFF,
    // P74-R11：主循环自驱/有活节律（默认开）。self 默认 30 分钟（5–720），active 默认 7.5 分钟（5–10），
    // 状态心跳 45 秒（零模型），真实事件冷却 5 分钟；quietHours 空则沿用上面的 quietStart/quietEnd。
    rhythm: RHYTHM_DEFAULTS,
  }),
  qq: Object.freeze({
    enabled: false,
    mode: 'off',
    model: '',
    effort: '',
    preset: 'qq-chat-v2',
    maxWakeChars: 60000,
    // P39：常驻子系统也有上下文寿命；默认 30 万提醒 / 35 万强制。
    contextBudgetTokens: 300000,
    forceAtTokens: 350000,
    handoffEnabled: true,
    singleSession: true,
  }),
  // P73：微信面与 QQ 同构（默认关、默认只对白名单生效）。
  wechat: Object.freeze({
    enabled: false,
    mode: 'off',
    model: '',
    effort: '',
    preset: 'genzai-wechat',
    maxWakeChars: 60000,
    contextBudgetTokens: 300000,
    forceAtTokens: 350000,
    handoffEnabled: true,
    singleSession: true,
  }),
  bili: Object.freeze({
    enabled: false,
    mode: 'off',
    model: '',
    effort: '',
    preset: 'genzai-bili',
    workspaceTitle: 'GENZAI-B站',
    share: Object.freeze({ viaMain: true, autoApprove: true }),
    contextBudgetTokens: 300000,
    forceAtTokens: 350000,
    handoffEnabled: true,
    singleSession: true,
  }),
  work: Object.freeze({
    enabled: false,
    mode: 'off',
    model: '',
    effort: '',
    preset: 'genzai-work',
    maxConcurrent: 1,
    allowedRoots: Object.freeze(['_work']),
    includeSecretCard: false,
    codeTtlMs: 300000,
    maxFiles: 20,
    maxCommands: 10,
    commandTimeoutMs: 120000,
    taskTimeoutMs: 1800000,
  }),
  paint: {
    ...DEFAULT_PAINT_CONFIG,
    mode: 'off',
    contextBudgetTokens: 300000,
    forceAtTokens: 350000,
    handoffEnabled: true,
    singleSession: true,
  },
  // P80-S6：第七个子系统「游戏」（默认关）。同一个游戏一个常驻会话，同一时间只活跃一个；
  // autoStartOnDetect 只在 enabled=true 时生效（enabled=false 一律不启，见 subsystemStartDecision）。
  game: Object.freeze({
    enabled: false,
    mode: 'off',
    model: '',
    effort: '',
    preset: 'genzai-game-mc',
    presetByGame: Object.freeze({ mc: 'genzai-game-mc', mindustry: 'genzai-game-mindustry' }),
    // allowedGames：允许接哪几个游戏（顺序即页面卡片顺序）。
    allowedGames: Object.freeze([...GAME_IDS]),
    // activePriority：两个都在跑时先保谁；同一时间仍只活跃一个（切换前先停旧）。
    activePriority: Object.freeze([...GAME_IDS]),
    autoStartOnDetect: true,
    // 单局上限 180 分钟（到点先复盘再停）；空闲 10 分钟自动停。
    maxSessionMinutes: 180,
    idleStopMinutes: 10,
    recapOnClose: true,
    contextBudgetTokens: 300000,
    forceAtTokens: 350000,
    handoffEnabled: true,
    singleSession: true,
  }),
  // P54-R2：命令回收阈值。running + 有结果 + 空闲超过阈值 → done(reclaimed)。
  // 只收「有结果」的单；work 一任务一会话，默认 0 = 永不自动收。
  commands: Object.freeze({
    reclaim: Object.freeze({
      enabled: true,
      qqMs: 1800000,
      wechatMs: 1800000,
      biliMs: 1800000,
      mainMs: 3600000,
      paintMs: 5400000,
      workMs: 0,
      intervalMs: 60000,
      by: 'auto',
    }),
  }),
});

/**
 * P45 内核开关。R3 开主循环常驻；R4 开 QQ 主人私聊 steer + QQ 脊梁（仅 owner private）；
 * R5 开 B站 脊梁 + 按需启停（真机仍关着 B站 总开关，R8/R10 再验）。
 * 只放“开关与节奏”，运行态（phase/tasks/recoveryCount）在 state.json 的 kernel 段。
 */
export const DEFAULT_KERNEL_CONFIG = Object.freeze({
  residentMain: true,
  steerQq: true,
  spinePrompt: true,
  spinePlatforms: Object.freeze(['main', 'qq', 'wechat', 'bili', 'paint', 'work', 'game']),
  ondemand: true,
  turnStopping: false,
  heartbeatMs: 300000,
  turnStoppingMaxSteers: 3,
  softTurnLimitMs: 7200000,
  spinHeartbeats: 6,
  // P54-R2：卡住回合。12 分钟没进展算卡住（仅观测/手动恢复用）。
  // P74-R30：旧自动 safe steer（“先收一下当前回合…写交接结束”）默认关，且 supervisor 对主循环自动路径硬停用
  //          （旧配置 autoSteerStuck:true 也不再自动发）；autoRestartStuck 默认关，显式开启的可选自动重启仍按原契约。
  stuckTurnMs: 720000,
  stuckRecoverMs: 300000,
  autoSteerStuck: false,
  autoRestartStuck: false,
});

/** 子系统三态：关闭 / 按需 / 常开。 */
export const SUBSYSTEM_MODES = Object.freeze(['off', 'ondemand', 'always']);

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function bool(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback;
}

function int(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function text(value, fallback = '') {
  const s = String(value ?? '').trim();
  return s || fallback;
}

function clock(value, fallback) {
  const s = String(value ?? '').trim();
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(s) ? s : fallback;
}

function effort(value) {
  const s = String(value ?? '').trim();
  return ['low', 'high', 'max'].includes(s) ? s : '';
}

/**
 * P54-R2：回收阈值毫秒选项。0 = 关闭该 target 的自动回收（work 默认），
 * 非 0 一律钳到 [60s, 7 天]：太短会误收，太长等于没开。
 */
function reclaimMs(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.min(604800000, Math.max(60000, Math.round(n)));
}

function stringList(value, fallback) {
  if (!Array.isArray(value)) return fallback.slice();
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))];
}

/**
 * P80-S6：gameId 列表（allowedGames / activePriority）。
 * 只收 catalog 认可的 mc / mindustry，去重保序；空/全不合法时回默认（不变成“什么都不允许”）。
 */
function gameIdList(value, fallback) {
  if (!Array.isArray(value)) return fallback.slice();
  const list = [...new Set(value
    .map((item) => String(item ?? '').trim().toLowerCase())
    .filter((item) => GAME_IDS.includes(item)))];
  return list.length ? list : fallback.slice();
}

/**
 * P39：常驻子系统的上下文寿命三项。强制线不能低于提醒线；关掉开关就只提醒不换会话。
 * @param {object} src
 * @param {{contextBudgetTokens:number, forceAtTokens:number, handoffEnabled:boolean}} d
 */
function normalizeContextLimits(src, d) {
  const budget = int(src?.contextBudgetTokens, d.contextBudgetTokens, 20000, 1000000);
  const forceAt = Math.max(budget, int(src?.forceAtTokens, d.forceAtTokens, 20000, 2000000));
  return {
    contextBudgetTokens: budget,
    forceAtTokens: forceAt,
    handoffEnabled: bool(src?.handoffEnabled, d.handoffEnabled),
    singleSession: bool(src?.singleSession, d.singleSession !== false),
  };
}

/**
 * 把任意输入收敛成可安全落盘的 subsystems 配置。
 * 未知键原样保留（便于后续版本加字段时旧代码不丢数据）。
 */
export function normalizeSubsystemsConfig(raw) {
  const src = plainObject(raw);
  const main = plainObject(src.main);
  const qq = plainObject(src.qq);
  const wechat = plainObject(src.wechat);
  const bili = plainObject(src.bili);
  const work = plainObject(src.work);
  const paint = plainObject(src.paint);
  const game = plainObject(src.game);
  // 显式读点（config-key 门禁按完整链识别）：完整配置进来时读 subsystems.game.presetByGame.*，
  // 直接传子系统块时回退 src.game.*。
  const gamePresetMc = src?.subsystems?.game?.presetByGame?.mc ?? src?.game?.presetByGame?.mc;
  const gamePresetMindustry = src?.subsystems?.game?.presetByGame?.mindustry ?? src?.game?.presetByGame?.mindustry;
  const share = plainObject(bili.share);
  const commands = plainObject(src.commands);
  const reclaim = plainObject(commands.reclaim);
  const d = DEFAULT_SUBSYSTEMS_CONFIG;
  const dr = d.commands.reclaim;
  const mainBudget = int(main.contextBudgetTokens, d.main.contextBudgetTokens, 20000, 1000000);
  // 强制线不能低于提醒线，否则一提醒就强制，失去“先让角色自己写交接”的缓冲。
  const mainForceAt = Math.max(mainBudget, int(main.forceAtTokens, d.main.forceAtTokens, 20000, 2000000));

  const normalized = {
    ...src,
    version: 1,
    main: {
      ...main,
      enabled: bool(main.enabled, d.main.enabled),
      mode: normalizeMode(main.mode, bool(main.enabled, d.main.enabled)),
      model: text(main.model, d.main.model),
      effort: effort(main.effort),
      tickMs: int(main.tickMs, d.main.tickMs, 5000, 300000),
      thinkIntervalMs: int(main.thinkIntervalMs, d.main.thinkIntervalMs, 60000, 21600000),
      idleThinkIntervalMs: int(main.idleThinkIntervalMs, d.main.idleThinkIntervalMs, 600000, 86400000),
      dailyMax: int(main.dailyMax, d.main.dailyMax, 0, 96),
      quietStart: clock(main.quietStart, d.main.quietStart),
      quietEnd: clock(main.quietEnd, d.main.quietEnd),
      maxWakeChars: int(main.maxWakeChars, d.main.maxWakeChars, 2000, 30000),
      contextBudgetTokens: mainBudget,
      forceAtTokens: mainForceAt,
      singleSession: bool(main.singleSession, d.main.singleSession !== false),
      wakeCoalesceMs: int(main.wakeCoalesceMs, d.main.wakeCoalesceMs, 5000, 600000),
      turnHardLimitMs: int(main.turnHardLimitMs, d.main.turnHardLimitMs, 600000, 14400000),
      innerStaleHours: int(main.innerStaleHours, d.main.innerStaleHours, 1, 168),
      // P62-R12：自选任务（默认关）。白名单种类/预算/汇报小时都在 normalizeSelfWorkConfig 收口。
      selfWork: normalizeSelfWorkConfig(main.selfWork),
      // P63-R4：自主意图（默认关）。小时/上限/字数/空闲/冷却都在 normalizeIntentConfig 收口。
      intent: normalizeIntentConfig(main.intent),
      // P63-R9：心跳闲置退避（默认开、最长 2 小时）；范围/兜底在 normalizeHeartbeatBackoff 收口。
      // P74-R11：仅展示/兼容旧配置，不再驱动任何唤醒。
      heartbeatBackoff: normalizeHeartbeatBackoff(main.heartbeatBackoff),
      // P74-R11：节律配置（坏值回默认/fail-safe；范围 5–720 / 5–10 / 30–60 秒 / 冷却 0–24h）。
      rhythm: normalizeRhythmConfig(main.rhythm),
    },
    qq: {
      ...qq,
      enabled: bool(qq.enabled, d.qq.enabled),
      mode: normalizeMode(qq.mode, bool(qq.enabled, d.qq.enabled)),
      model: text(qq.model, d.qq.model),
      effort: effort(qq.effort),
      preset: text(qq.preset, d.qq.preset),
      maxWakeChars: int(qq.maxWakeChars, d.qq.maxWakeChars, 4000, 80000),
      ...normalizeContextLimits(qq, d.qq),
    },
    wechat: {
      ...wechat,
      enabled: bool(wechat.enabled, d.wechat.enabled),
      mode: normalizeMode(wechat.mode, bool(wechat.enabled, d.wechat.enabled)),
      model: text(wechat.model, d.wechat.model),
      effort: effort(wechat.effort),
      preset: text(wechat.preset, d.wechat.preset),
      maxWakeChars: int(wechat.maxWakeChars, d.wechat.maxWakeChars, 4000, 80000),
      ...normalizeContextLimits(wechat, d.wechat),
    },
    bili: {
      ...bili,
      enabled: bool(bili.enabled, d.bili.enabled),
      mode: normalizeMode(bili.mode, bool(bili.enabled, d.bili.enabled)),
      model: text(bili.model, d.bili.model),
      effort: effort(bili.effort),
      preset: text(bili.preset, d.bili.preset),
      workspaceTitle: text(
        bili.workspaceTitle === 'GENZAI · B站' || bili.workspaceTitle === 'B站生物钟'
          ? 'GENZAI-B站'
          : bili.workspaceTitle,
        d.bili.workspaceTitle,
      ),
      ...normalizeContextLimits(bili, d.bili),
      share: {
        ...share,
        viaMain: bool(share.viaMain, d.bili.share.viaMain),
        autoApprove: bool(share.autoApprove, d.bili.share.autoApprove),
      },
    },
    work: {
      ...work,
      enabled: bool(work.enabled, d.work.enabled),
      mode: normalizeMode(work.mode, bool(work.enabled, d.work.enabled)),
      model: text(work.model, d.work.model),
      effort: effort(work.effort),
      preset: text(work.preset, d.work.preset),
      maxConcurrent: int(work.maxConcurrent, d.work.maxConcurrent, 1, 3),
      allowedRoots: stringList(work.allowedRoots, d.work.allowedRoots),
      includeSecretCard: bool(work.includeSecretCard, d.work.includeSecretCard),
      codeTtlMs: int(work.codeTtlMs, d.work.codeTtlMs, 60000, 900000),
      maxFiles: int(work.maxFiles, d.work.maxFiles, 1, 100),
      maxCommands: int(work.maxCommands, d.work.maxCommands, 1, 50),
      commandTimeoutMs: int(work.commandTimeoutMs, d.work.commandTimeoutMs, 5000, 600000),
      taskTimeoutMs: int(work.taskTimeoutMs, d.work.taskTimeoutMs, 60000, 7200000),
    },
    paint: {
      ...normalizePaintConfig(paint),
      ...normalizeContextLimits(paint, d.paint),
      mode: normalizeMode(paint.mode, bool(paint.enabled, d.paint.enabled)),
    },
    game: {
      ...game,
      enabled: bool(game.enabled, d.game.enabled),
      mode: normalizeMode(game.mode, bool(game.enabled, d.game.enabled)),
      model: text(game.model, d.game.model),
      effort: effort(game.effort),
      preset: text(game.preset, d.game.preset),
      presetByGame: {
        mc: text(gamePresetMc, d.game.presetByGame.mc),
        mindustry: text(gamePresetMindustry, d.game.presetByGame.mindustry),
      },
      allowedGames: gameIdList(game.allowedGames, d.game.allowedGames),
      activePriority: gameIdList(game.activePriority, d.game.activePriority),
      autoStartOnDetect: bool(game.autoStartOnDetect, d.game.autoStartOnDetect),
      maxSessionMinutes: int(game.maxSessionMinutes, d.game.maxSessionMinutes, 15, 720),
      idleStopMinutes: int(game.idleStopMinutes, d.game.idleStopMinutes, 1, 120),
      recapOnClose: bool(game.recapOnClose, d.game.recapOnClose),
      ...normalizeContextLimits(game, d.game),
    },
    // P54-R2：命令回收阈值。0 = 关闭该 target 的自动回收（work 默认 0）。
    commands: {
      ...commands,
      reclaim: {
        ...reclaim,
        enabled: bool(reclaim.enabled, dr.enabled),
        qqMs: reclaimMs(reclaim.qqMs, dr.qqMs),
        wechatMs: reclaimMs(reclaim.wechatMs, dr.wechatMs),
        biliMs: reclaimMs(reclaim.biliMs, dr.biliMs),
        mainMs: reclaimMs(reclaim.mainMs, dr.mainMs),
        paintMs: reclaimMs(reclaim.paintMs, dr.paintMs),
        workMs: reclaimMs(reclaim.workMs, dr.workMs),
        intervalMs: int(reclaim.intervalMs, dr.intervalMs, 5000, 3600000),
        by: text(reclaim.by, dr.by),
      },
    },
  };
  // 主循环是所有依赖它的子系统的审批者；任何一个在跑，主循环就必须在线。
  // 反过来，主人想关主循环时必须先关掉依赖它的子系统。
  if (DEPENDENT_IDS.some((id) => normalized[id]?.enabled === true)) {
    normalized.main.enabled = true;
    // 主循环被依赖系统拉起来时，三态至少是 always；off 不能配上“已开启的子系统”。
    if (normalized.main.mode === 'off') normalized.main.mode = 'always';
  }
  return normalized;
}

/** 从整份 QQ 配置里取归一后的 subsystems；缺省时返回默认值。 */
export function subsystemsConfig(config) {
  return normalizeSubsystemsConfig(config?.subsystems);
}

/**
 * P74-S7 R23：常驻面是否仍启用“按固定 token 线自动强制交接”。
 * 新默认 singleSession=true → 恒 false（即使旧 config 显式写了 300000/350000）；
 * 只有显式 singleSession:false 且未关 handoffEnabled 才恢复旧行为（回退开关）。手动 handoff/重置不经过这里。
 * @test-only P79-S6：只有 test-context-p74 用它断言旧配置映射；保留（回退开关的规格说明）。
 */
export function autoHandoffEnabled(faceCfg = {}) {
  return faceCfg && typeof faceCfg === 'object' && faceCfg.singleSession === false && faceCfg.handoffEnabled !== false;
}

/**
 * P45：三态归一。旧配置只有 enabled；false→off、true→always。
 * 显式合法 mode 优先（ondemand 是新值，旧读取路径不会出现）。
 */
export function normalizeMode(value, enabled = false) {
  const mode = String(value ?? '').trim();
  // P45-R10-fix：显式三态优先；只修 R5–R7 遗留的矛盾组合 enabled=true + mode=off。
  // - enabled=true + mode=off：主人点了开启，但旧三态迁移没写 mode → 按开关修成 always。
  // - enabled=false + mode=ondemand/always：三态是闸门，保留（主人可能用参数中心设了按需）。
  // - 没有 mode：旧 enabled false→off / true→always。
  if (SUBSYSTEM_MODES.includes(mode)) {
    if (mode === 'off' && enabled === true) return 'always';
    return mode;
  }
  return enabled === true ? 'always' : 'off';
}

/** 某个子系统的三态；未知 id 返回 off。 */
export function subsystemMode(config, id) {
  const key = String(id ?? '').trim();
  if (!SUBSYSTEM_IDS.includes(key)) return 'off';
  return normalizeMode(subsystemsConfig(config)[key]?.mode, subsystemsConfig(config)[key]?.enabled === true);
}

/**
 * P45：主循环请求 start 前的纯判定。off 绝对，返回代码闸门码不重试；
 * ondemand/always 允许，具体启停仍由宿主 supervisor 执行。
 */
export function subsystemStartDecision(config, id) {
  const key = String(id ?? '').trim();
  if (!SUBSYSTEM_IDS.includes(key)) return { ok: false, code: 'SUBSYSTEM_UNKNOWN', error: `未知子系统：${key}` };
  const mode = subsystemMode(config, key);
  if (mode === 'off') {
    return { ok: false, code: 'SUBSYSTEM_SWITCH_OFF', error: `${key} 被主人关着；不自动启动`, mode };
  }
  return { ok: true, mode, autostart: mode === 'ondemand' };
}

/**
 * P45 三态迁移 dry-run：只算，不写 user config。
 * @param {object} rawSubsystems config.subsystems 原文
 * @returns {{dryRun:true, changed:boolean, entries:Array, changes:Array}}
 */
export function planSubsystemModeMigration(rawSubsystems = {}, { now = new Date().toISOString() } = {}) {
  const src = plainObject(rawSubsystems);
  const entries = SUBSYSTEM_IDS.map((id) => {
    const item = plainObject(src[id]);
    const enabled = bool(item.enabled, DEFAULT_SUBSYSTEMS_CONFIG[id]?.enabled === true);
    const from = String(item.mode ?? '').trim();
    const to = normalizeMode(from, enabled);
    return {
      id,
      enabled,
      enabledTo: to !== 'off',
      from: from || '(none)',
      to,
      action: from === to ? 'keep' : 'set',
      reason: from === to ? '已是三态' : enabled ? 'enabled=true → always' : 'enabled=false → off',
    };
  });
  const changes = entries.filter((entry) => entry.action !== 'keep');
  return { dryRun: true, changed: changes.length > 0, at: now, entries, changes };
}

/**
 * P45：desired.json 与真实开关冲突清理（dry-run）。只清“desired=true 但子系统 off”的旧意图，
 * 不把 off 改成开，也不动 desired=false 的条目。
 * @param {{desired?:object, subsystems?:object}} input desired 文件对象 + config.subsystems 原文
 */
export function planDesiredConflictCleanup({ desired = {}, subsystems = {} } = {}) {
  const targets = plainObject(desired?.targets);
  const normalized = normalizeSubsystemsConfig(subsystems);
  const clear = [];
  for (const [id, entry] of Object.entries(targets)) {
    if (!SUBSYSTEM_IDS.includes(id)) continue;
    if (entry?.desired !== true) continue;
    if (normalized[id]?.mode !== 'off') continue;
    clear.push({
      id,
      at: entry.at ?? '',
      by: entry.by ?? '',
      note: String(entry.note ?? '').slice(0, 80),
      reason: 'desired=true 但子系统 off；清旧意图，不自动打开',
    });
  }
  return { dryRun: true, clear, count: clear.length };
}

/** P45 内核开关归一；未知键保留，默认全关。 */
export function normalizeKernelConfig(raw) {
  const src = plainObject(raw);
  const d = DEFAULT_KERNEL_CONFIG;
  return {
    ...src,
    residentMain: bool(src.residentMain, d.residentMain),
    steerQq: bool(src.steerQq, d.steerQq),
    spinePrompt: bool(src.spinePrompt, d.spinePrompt),
    spinePlatforms: Array.isArray(src.spinePlatforms)
      ? [...new Set(src.spinePlatforms.map((item) => String(item ?? '').trim())
        .filter((item) => ['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'game'].includes(item)))]
      : [...d.spinePlatforms],
    ondemand: bool(src.ondemand, d.ondemand),
    turnStopping: bool(src.turnStopping, d.turnStopping),
    heartbeatMs: int(src.heartbeatMs, d.heartbeatMs, 60000, 3600000),
    turnStoppingMaxSteers: int(src.turnStoppingMaxSteers, d.turnStoppingMaxSteers, 1, 10),
    softTurnLimitMs: int(src.softTurnLimitMs, d.softTurnLimitMs, 600000, 86400000),
    spinHeartbeats: int(src.spinHeartbeats, d.spinHeartbeats, 2, 24),
    // P54-R2：卡住回合检测/恢复。阈值下限 1 分钟，上限 24 小时。
    stuckTurnMs: int(src.stuckTurnMs, d.stuckTurnMs, 60000, 86400000),
    stuckRecoverMs: int(src.stuckRecoverMs, d.stuckRecoverMs, 60000, 86400000),
    autoSteerStuck: bool(src.autoSteerStuck, d.autoSteerStuck),
    autoRestartStuck: bool(src.autoRestartStuck, d.autoRestartStuck),
  };
}

/** 从整份 QQ 配置取内核开关；缺省按 P45-R3 默认（main 常驻 + main 脊梁）。 */
export function kernelConfig(config) {
  return normalizeKernelConfig(config?.kernel);
}

/** P45：某面是否用脊梁布局（R3 main；R4 QQ 只对 owner private）。 */
export function spineEnabledFor(config, platform = 'main') {
  const k = kernelConfig(config);
  return k.spinePrompt === true && k.spinePlatforms.includes(String(platform ?? '').trim());
}

/** P45-R4：只认主人私聊 `private:<ownerQQ>`（P59-R10 起也认 `qq:<uin>:private:<ownerQQ>`）。 */
export function isOwnerPrivateKey(key, config) {
  const ownerQQ = String(config?.ownerQQ ?? '').trim();
  if (!ownerQQ) return false;
  const m = /^(?:qq:\d{5,12}:)?private:(\d+)$/.exec(String(key ?? '').trim());
  return Boolean(m) && m[1] === ownerQQ;
}

/** P45-R4：主人私聊热窗口（默认 3 分钟）；群聊不读。 */
export function ownerHotWindowMs(config) {
  const raw = Number(config?.socialV2?.wake?.ownerHotWindowMs);
  const value = Number.isFinite(raw) ? raw : 180000;
  return Math.min(600000, Math.max(30000, Math.round(value)));
}

/** 某个子系统总开关是否打开；未知 id 返回 false。 */
export function subsystemEnabled(config, id) {
  const key = String(id ?? '').trim();
  if (!SUBSYSTEM_IDS.includes(key)) return false;
  return subsystemsConfig(config)[key].enabled === true;
}
