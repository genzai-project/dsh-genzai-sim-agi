// @domain voice-pet
// @fast
/**
 * P71-S7：看窗口好奇/被发现/装睡 + 自主生活（flash 链）+ 离开/回来（R27–R30）。
 *
 * 覆盖（全假依赖/临时目录，不碰真实 data）：
 *  - 设置默认值/开关/节奏夹紧（pet-config）；页面/菜单露出；
 *  - 好奇纯状态机（idle/watching/curious/sleeping、冷却、被发现、装睡、超时、闸门、禁用、隐私）；
 *  - 好奇接线（brain）：同一应用稳定 8 分钟→question 表情；被发现（光标靠近/互动/切窗）→装睡；
 *    安静/专注/全屏/锁屏/工作/画画/忙/自己找事/主动开口/离开/菜单/拖拽/链/飞行/隐藏/指令/相位不触发；
 *  - 自主生活：默认停手 20 分钟后真会出现；离开 45 分钟后低频；闸门；只用既有链/动作；
 *    flash 不可用降级；whale 不做；失败/被顶掉不算真做过；每天/每小时上限；
 *  - 离开/回来：离开不自言自语；回来用 S6 主动开口额度讲真实 ack 过的动作；无内容安静；不写持久记忆；
 *  - 互锁：好奇不再触发主动开口、生活与主动开口互相让位、心情表情不盖掉好奇/生活；
 *  - pet-state/pet-api 只读 autonomy 白名单；隐私（标题不进状态/日志/事件）；源码接线与文档契约。
 *
 * 运行：node scripts/test-pet-s7.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const eq = (actual, expected, label) => ok(actual === expected, label, `（实际 ${JSON.stringify(actual)}）`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const dirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function iso(ms) { return new Date(ms).toISOString(); }

const {
  DEFAULT_PET_SETTINGS, normalizePetSettings, writePetSettings,
} = await import('../plugins/dsh-genzai-sim-agi/lib/pet-config.js');
const {
  createPetBrainService, autonomySettings, curiositySettings, lifeSettings,
  HOME_PET_ACTIONS, POSE_MOTIONS, petStateNeedsPush,
} = await import('../plugins/dsh-genzai-sim-agi/lib/pet-brain.js');
const { computePetState, publicPetState, normalizeAutonomyState } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-state.js');
const { createPetApiService } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-api.js');
const autonomy = await import('../plugins/dsh-genzai-sim-agi/lib/pet-autonomy.js');
const chainCoreImport = await import('../plugins/dsh-genzai-sim-agi/pet-app/src/chain-core.js');
const chainCore = chainCoreImport.default || chainCoreImport;
const lineModule = await import('../plugins/dsh-genzai-sim-agi/lib/pet-lines.js');
const { renderLine } = lineModule;

const {
  CURIOSITY_DEFAULTS, LIFE_DEFAULTS, LIFE_ACTIONS,
  createCuriosityState, stepCuriosityState, curiosityView,
  pickLifeAction, lifeMotionFor, summarizeLifeForReturn, cleanAppName,
} = autonomy;

const brainSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-brain.js'), 'utf8');
const autoSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-autonomy.js'), 'utf8');
const configSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-config.js'), 'utf8');
const stateSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-state.js'), 'utf8');
const apiSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-api.js'), 'utf8');
const linesSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-lines.js'), 'utf8');
const mainSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'main.js'), 'utf8');
const menuSrc = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'menu.js'), 'utf8');
const pageSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8');
const petDoc = fs.readFileSync(path.join(ROOT, 'docs', 'PET.md'), 'utf8');
const capDoc = fs.readFileSync(path.join(ROOT, 'docs', 'CAPABILITY-MAP.md'), 'utf8');
const fileMap = fs.readFileSync(path.join(ROOT, 'docs', 'FILE-MAP.md'), 'utf8');

/** 基础设置：主动开口默认关、所有会说话的自主项关掉，只开 curious/life，便于隔离验证。 */
function baseSettings(extra = {}) {
  const base = {
    quiet: { enabled: false, from: '23:00', to: '08:00' },
    talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    eyes: { summaryIntervalMs: 60000, showTitle: false },
    autonomy: {
      enabled: true, morningGreeting: false, desktopSensing: false, sitReminder: false,
      drinkReminder: false, eyeReminder: false, lateNightReminder: false, rememberMoments: false,
      innerMood: true, curious: true, life: true,
    },
  };
  const merged = { ...base, ...extra };
  merged.autonomy = { ...base.autonomy, ...(extra.autonomy || {}) };
  merged.talk = { ...base.talk, ...(extra.talk || {}) };
  merged.quiet = { ...base.quiet, ...(extra.quiet || {}) };
  return merged;
}

/** 真·默认设置（只关安静时段，避免测试时钟落在安静时段）：主动开口/好奇/生活/关心都是默认开。 */
function defaultSettings() {
  return normalizePetSettings({ quiet: { enabled: false, from: '23:00', to: '08:00' } });
}

/**
 * 假依赖 harness：
 *  - desk：app/changedAt/fullscreen/focus/locked/title（title 只用来证明 brain 不碰它）；
 *  - report：idleMs/form/formFlashAvailable/menuOpen/dragging/chainActive/flying/visible/cursorNear/stale；
 *  - clock：可推进的假时钟；random：确定性生活挑选。
 */
function harness({
  dir, clockRef, settings = null, app = 'code', changedAt = null, fullscreen = false, focus = false,
  locked = false, title = '', report = {}, sup = null, random = () => 0, running = true,
} = {}) {
  if (settings) writePetSettings(dir, settings);
  const deskState = {
    app, changedAt: changedAt === null ? clockRef.t : changedAt, fullscreen, focus, locked, title,
  };
  const reportState = { idleMs: 0, form: 'pro', formFlashAvailable: false, ...report };
  const pushes = [];
  let chatCalls = 0;
  const supNow = sup || {
    ok: true, ready: true, character: { id: 'c1', name: '小鲸鱼' },
    main: { running: true, waiting: true }, work: {}, paint: {},
  };
  const desktop = {
    stateForPage: () => ({
      ok: true, focus: deskState.focus === true, locked: deskState.locked === true,
      last: deskState.app
        ? {
          app: deskState.app, changedAt: iso(deskState.changedAt), fullscreen: deskState.fullscreen === true,
          ...(deskState.title ? { title: deskState.title } : {}),
        }
        : null,
    }),
    desktopBriefSnapshot: () => ({ ok: false, code: 'PET_FOREGROUND_EMPTY' }),
  };
  const petApi = {
    setPhase: () => {},
    setPetState: (state) => { pushes.push(state); },
    menuReport: () => ({
      idleMs: reportState.idleMs, backend: 'frame', form: reportState.form,
      formFlashAvailable: reportState.formFlashAvailable === true,
      menuOpen: reportState.menuOpen === true, dragging: reportState.dragging === true,
      chainActive: reportState.chainActive === true, flying: reportState.flying === true,
      visible: reportState.visible !== false, cursorNear: reportState.cursorNear === true,
      stale: reportState.stale === true, at: clockRef.t,
    }),
  };
  const chat = {
    emit: () => {},
    roleInfo: () => ({ id: 'c1', name: '小鲸鱼', dir: '' }),
    status: () => ({ chat: { lastUserAt: 0, lastAssistantAt: 0 } }),
    memoryCandidates: () => [],
    chat: () => { chatCalls += 1; return { ok: true, text: '不该被调用' }; },
  };
  const brain = createPetBrainService({
    stateDir: dir,
    petRuntime: { status: () => ({ running, installed: true, position: { x: 10, y: 20 } }) },
    petChat: chat,
    petDesktop: desktop,
    gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => supNow, mainStatus: () => supNow.main }),
    getPetApi: () => petApi,
    innerRefreshMs: 0,
    now: () => clockRef.t,
    random,
    pluginLog: () => {},
    desktopDir: '',
  });
  return { brain, desktop, deskState, reportState, sup: supNow, pushes, petApi, chat, chatCalls: () => chatCalls };
}

function readAudit(dir) {
  const file = path.join(dir, 'pet', 'audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

/** 生活动作指令：单动作走 kind=pose；链走 kind=chain（homePet pose motion=chain:<id> 会转成链指令）。 */
function isLifeDirective(directive) {
  if (!directive || typeof directive !== 'object') return false;
  if (directive.kind === 'chain') return typeof directive.chain === 'string' && directive.chain.length > 0;
  if (directive.kind === 'pose') return ['fly', 'fly-hover', 'sleep', 'wave', 'eat-rice', 'basin-lift'].includes(directive.motion);
  return false;
}

try {
  // ────────────────────────────────────────────────────────────────────────
  console.log('## 1. 设置默认值 / 开关 / 节奏夹紧（可关、旧设置兼容）');
  {
    ok(DEFAULT_PET_SETTINGS.autonomy.curious === true && DEFAULT_PET_SETTINGS.autonomy.life === true,
      '默认 autonomy.curious=true / autonomy.life=true（主人第 23/24 题：合适时机出现、保守可关）');
    const d = normalizePetSettings({});
    ok(d.curiosity.observeMinutes === 8 && d.curiosity.cooldownMinutes === 40
      && d.curiosity.maxMinutes === 1 && d.curiosity.pretendSleepSeconds === 12,
      'curiosity 节奏默认（观察 8 分/冷却 40 分/最多 1 分/装睡 12 秒）');
    ok(d.life.idleTriggerSeconds === 60 && d.life.minGapMinutes === 20 && d.life.awayMinGapMinutes === 45
      && d.life.perHour === 2 && d.life.awayPerHour === 1 && d.life.maxPerDay === 6
      && d.life.quietAfterMinutes === 10 && d.life.returnTtlMinutes === 15,
      'life 节奏默认（停手 60 秒/间隔 20 分/离开 45 分/2 次每小时/离开 1 次/每天 6 次/让位 10 分/回来 15 分）');
    eq(normalizePetSettings({ autonomy: { curious: false } }).autonomy.curious, false, '看窗口好奇可单独关');
    eq(normalizePetSettings({ autonomy: { life: false } }).autonomy.life, false, '自己找事做可单独关');
    eq(normalizePetSettings({ autonomy: { enabled: false } }).autonomy.enabled, false, '旧自主总开关仍可关');
    const legacy = normalizePetSettings({ autonomy: { enabled: true, sitReminder: true, desktopSensing: true } });
    ok(legacy.autonomy.curious === true && legacy.autonomy.life === true, '旧 settings（没有新键）→ 按默认开补齐');
    ok(normalizePetSettings({ autonomy: { life: 'yes', curious: 0 } }).autonomy.life === true
      && normalizePetSettings({ autonomy: { life: 'yes', curious: 0 } }).autonomy.curious === true,
      '非布尔值不被当成 false（只认显式 false）');
    const clamped = normalizePetSettings({
      curiosity: { observeMinutes: 1, cooldownMinutes: 999, maxMinutes: 99, pretendSleepSeconds: 1 },
      life: { idleTriggerSeconds: 1, minGapMinutes: 999, awayMinGapMinutes: 1, perHour: 99, awayPerHour: 99, maxPerDay: 999, quietAfterMinutes: 0, returnTtlMinutes: 999 },
    });
    ok(clamped.curiosity.observeMinutes === 2 && clamped.curiosity.cooldownMinutes === 180
      && clamped.curiosity.maxMinutes === 5 && clamped.curiosity.pretendSleepSeconds === 5,
      'curiosity 节奏夹紧（2–30/10–180/1–5 分、5–30 秒）');
    ok(clamped.life.idleTriggerSeconds === 30 && clamped.life.minGapMinutes === 120
      && clamped.life.awayMinGapMinutes === 15 && clamped.life.perHour === 6 && clamped.life.awayPerHour === 3
      && clamped.life.maxPerDay === 20 && clamped.life.quietAfterMinutes === 1 && clamped.life.returnTtlMinutes === 60,
      'life 节奏夹紧（30–300 秒/5–120/15–240 分/1–6/1–3/1–20/1–60/1–60）');
    ok(autonomySettings({}).curious === true && autonomySettings({}).life === true
      && autonomySettings({ autonomy: { curious: false } }).curious === false,
      'autonomySettings 读新开关');
    const cs = curiositySettings({});
    ok(cs.observeMs === CURIOSITY_DEFAULTS.observeMs && cs.cooldownMs === CURIOSITY_DEFAULTS.cooldownMs
      && cs.pretendSleepMs === CURIOSITY_DEFAULTS.pretendSleepMs, 'curiositySettings 默认与常量一致');
    const ls = lifeSettings({});
    ok(ls.idleTriggerMs === LIFE_DEFAULTS.idleTriggerMs && ls.minGapMs === LIFE_DEFAULTS.minGapMs
      && ls.awayMinGapMs === LIFE_DEFAULTS.awayMinGapMs && ls.awayMs === 5 * 60 * 1000,
      'lifeSettings 默认与常量一致（离开沿用 5 分钟）');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 2. 好奇纯状态机（观察→好奇→被发现→装睡→待机；冷却/闸门/隐私）');
  {
    const t0 = new Date(2026, 5, 1, 12, 0, 0).getTime();
    let s = createCuriosityState();
    ok(s.phase === 'idle' && s.app === '', '初始 idle、无应用');
    let r = stepCuriosityState(s, { now: t0, enabled: true, app: 'code' });
    ok(r.event === null && r.state.phase === 'watching' && r.state.app === 'code' && r.state.appSince === t0,
      '同一应用开始观察（watching，记开始时间）');
    s = r.state;
    r = stepCuriosityState(s, { now: t0 + 7 * 60000 + 59000, enabled: true, app: 'code' });
    ok(r.event === null && r.state.phase === 'watching', '未满 8 分钟不好奇');
    r = stepCuriosityState(r.state, { now: t0 + 8 * 60000, enabled: true, app: 'code' });
    ok(r.event && r.event.type === 'curious' && r.event.app === 'code' && r.state.phase === 'curious'
      && r.state.count === 1 && r.state.lastTriggerAt === t0 + 8 * 60000, '满 8 分钟 → curious 事件（带应用名）');
    s = r.state;
    // 没被发现：最多 1 分钟后悄悄回待机
    r = stepCuriosityState(s, { now: t0 + 8 * 60000 + 30000, enabled: true, app: 'code' });
    ok(r.event === null && r.state.phase === 'curious', '好奇期间未发现继续好奇（未超时）');
    r = stepCuriosityState(r.state, { now: t0 + 9 * 60000, enabled: true, app: 'code' });
    ok(r.event && r.event.type === 'timeout' && r.state.phase === 'watching', '好奇 1 分钟没人理 → timeout 回 watching');
    // 重新观察需要满 8 分钟，且受 40 分钟冷却
    r = stepCuriosityState(r.state, { now: t0 + 17 * 60000, enabled: true, app: 'code' });
    ok(r.state.phase === 'watching' && r.event === null, '冷却未过（距上次 9 分钟）→ 不重复好奇');
    r = stepCuriosityState(r.state, { now: t0 + 49 * 60000, enabled: true, app: 'code' });
    ok(r.event && r.event.type === 'curious' && r.state.count === 2, '冷却 40 分钟后再满足条件 → 再次 curious');

    // 被发现 → 装睡 → 醒来
    let d = createCuriosityState();
    r = stepCuriosityState(d, { now: t0, enabled: true, app: 'code' });
    r = stepCuriosityState(r.state, { now: t0 + 8 * 60000, enabled: true, app: 'code' });
    ok(r.state.phase === 'curious', '准备：进入 curious');
    r = stepCuriosityState(r.state, {
      now: t0 + 8 * 60000 + 5000, enabled: true, app: 'code', discovered: true, discoveredReason: 'cursor-near',
    });
    ok(r.event && r.event.type === 'caught' && r.event.reason === 'cursor-near' && r.state.phase === 'sleeping'
      && r.state.lastCaughtAt === t0 + 8 * 60000 + 5000, '被发现 → sleeping（记录原因/时间）');
    r = stepCuriosityState(r.state, { now: t0 + 8 * 60000 + 10000, enabled: true, app: 'code' });
    ok(r.event === null && r.state.phase === 'sleeping', '装睡期间保持');
    r = stepCuriosityState(r.state, { now: t0 + 8 * 60000 + 5000 + 12000, enabled: true, app: 'code' });
    ok(r.event && r.event.type === 'wake' && r.state.phase === 'watching' && r.state.appSince === t0 + 8 * 60000 + 17000,
      '装睡 12 秒 → wake 回 watching（重新观察）');

    // 闸门：blocked 直接回 idle 并清掉观察进度；解除后要重新观察
    let b = createCuriosityState();
    r = stepCuriosityState(b, { now: t0, enabled: true, app: 'code' });
    r = stepCuriosityState(r.state, { now: t0 + 4 * 60000, enabled: true, app: 'code' });
    r = stepCuriosityState(r.state, { now: t0 + 4 * 60000 + 1000, enabled: true, app: 'code', blocked: 'quiet' });
    ok(r.event && r.event.type === 'cancelled' && r.event.reason === 'quiet' && r.state.phase === 'idle'
      && r.state.app === '' && r.state.appSince === 0, 'blocked → cancelled 回 idle，清空应用/进度');
    r = stepCuriosityState(r.state, { now: t0 + 5 * 60000, enabled: true, app: 'code' });
    ok(r.state.phase === 'watching' && r.state.appSince === t0 + 5 * 60000
      && stepCuriosityState(r.state, { now: t0 + 12 * 60000, enabled: true, app: 'code' }).event === null,
      '闸门解除后重新累计 8 分钟（不拿旧进度直接好奇）');
    // away 也算 blocked
    r = stepCuriosityState({ ...createCuriosityState(), phase: 'watching', app: 'code', appSince: t0, phaseSince: t0 },
      { now: t0 + 9 * 60000, enabled: true, app: 'code', away: true });
    ok(r.event && r.event.type === 'cancelled' && r.event.reason === 'away', '离开（away）→ 取消好奇');
    // 关开关
    r = stepCuriosityState({ ...createCuriosityState(), phase: 'curious', app: 'code', phaseSince: t0 },
      { now: t0 + 10000, enabled: false, app: 'code' });
    ok(r.event && r.event.type === 'disabled' && r.state.phase === 'idle', '关开关 → disabled 回 idle');
    // 换应用 → 重新计时
    let x = createCuriosityState();
    r = stepCuriosityState(x, { now: t0, enabled: true, app: 'code' });
    r = stepCuriosityState(r.state, { now: t0 + 5 * 60000, enabled: true, app: 'postman' });
    ok(r.state.phase === 'watching' && r.state.app === 'postman' && r.state.appSince === t0 + 5 * 60000,
      '换应用 → appSince 重置');
    // 纯函数不修改入参
    const original = { phase: 'watching', app: 'code', appSince: t0, phaseSince: t0 };
    const snapshot = JSON.stringify(original);
    stepCuriosityState(original, { now: t0 + 9 * 60000, enabled: true, app: 'code' });
    eq(JSON.stringify(original), snapshot, 'stepCuriosityState 不改入参（纯函数）');
    // 隐私：标题字段绝不进状态/视图；应用名清理
    r = stepCuriosityState(createCuriosityState(), {
      now: t0, enabled: true, app: 'code', title: 'TOP-SECRET-TITLE',
    });
    ok(r.state.app === 'code' && !JSON.stringify(r.state).includes('TOP-SECRET-TITLE'),
      '状态只保留应用名（标题不进状态/事件）');
    ok(!JSON.stringify(curiosityView({ phase: 'curious', app: 'code', title: 'TOP-SECRET' })).includes('TOP-SECRET'),
      'curiosityView 不含标题');
    eq(cleanAppName('  a\nb\tc  '), 'a b c', 'cleanAppName 去换行/控制字符');
    eq(cleanAppName('x'.repeat(100)).length, 40, 'cleanAppName 截 40 字');
    // 坏状态/坏输入不抛
    let bad = null;
    try {
      bad = stepCuriosityState({ phase: 'evil', app: 123, count: -5 }, { now: 'oops', enabled: true, app: null });
    } catch (error) { bad = { threw: String(error) }; }
    ok(bad && !bad.threw && bad.state.phase === 'idle' && bad.state.count === 0, '坏状态/坏输入回落 idle 不抛');
    // 可配置节奏
    let fast = stepCuriosityState(createCuriosityState(), { now: t0, enabled: true, app: 'code', config: { observeMs: 1000 } });
    fast = stepCuriosityState(fast.state, { now: t0 + 1000, enabled: true, app: 'code', config: { observeMs: 1000 } });
    ok(fast.event && fast.event.type === 'curious', 'config.observeMs 可调（测试 1 秒）');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 3. 自主生活：只用既有链/动作、权重挑选、离开只挑安静动作、回来摘要');
  {
    const builtinChains = new Set(chainCore.getDefaultChainDoc().chains.map((item) => item.id));
    ok(LIFE_ACTIONS.every((action) => (action.mode === 'chain'
      ? builtinChains.has(action.target)
      : POSE_MOTIONS.includes(action.target))),
    '生活动作目录只引用既有链/既有动作 id（不新增 flash 资产/不改链格式）');
    const flashChains = LIFE_ACTIONS.filter((action) => action.mode === 'chain' && action.needsFlash === true)
      .map((action) => action.target);
    ok(flashChains.includes('desk-corner-rice') && flashChains.includes('wake-greet-sit'),
      'flash 链用 S4 的 desk-corner-rice / wake-greet-sit');
    ok(LIFE_ACTIONS.some((action) => action.mode === 'pose' && action.target === 'eat-rice'),
      '单动作吃白饭复用 S4 的 eat-rice');
    eq(LIFE_ACTIONS.filter((action) => action.key === 'desk-corner-rice')[0].needsFlash, true, 'desk-corner-rice 需要 flash');
    eq(LIFE_ACTIONS.filter((action) => action.key === 'pro-fly-hover')[0].needsFlash, false, 'pro-fly-hover 不需要 flash');

    // flash 不可用 → 永远不选需要 flash 的链/动作
    const noFlash = new Set();
    for (let i = 0; i < 40; i += 1) {
      for (const form of ['pro', 'flash']) {
        const picked = pickLifeAction({ form, flashAvailable: false, away: i % 2 === 0, random: () => i / 40 });
        if (!picked.ok) { noFlash.add('NONE'); continue; }
        if (picked.action.needsFlash === true) noFlash.add(picked.action.key);
        if (picked.action.mode === 'pose' && picked.action.target === 'eat-rice') noFlash.add('eat-rice');
      }
    }
    eq([...noFlash].join(','), '', 'flash 不可用时不选 flash 链/eat-rice（降级到 pro 安全动作）');
    // 当前形态 pro：不选只能 flash 的单动作
    const proPick = pickLifeAction({ form: 'pro', flashAvailable: true, away: false, random: () => 0 });
    ok(proPick.ok && proPick.action.mode === 'pose' ? proPick.action.target !== 'eat-rice' : true,
      '当前 pro 不选 eat-rice 单动作');
    // 当前形态 flash + flash 可用 + random=0 → 首选权重列表里的 desk-corner-rice 链
    const flashPick = pickLifeAction({ form: 'flash', flashAvailable: true, away: true, random: () => 0 });
    ok(flashPick.ok && flashPick.action.key === 'desk-corner-rice' && flashPick.action.mode === 'chain',
      'flash 可用 + 离开 → 按权重可选中 desk-corner-rice（复杂移动走 flash 链）');
    eq(lifeMotionFor(flashPick.action), 'chain:desk-corner-rice', '链路 motion = chain:<id>（S4/S5 既有格式）');
    // 离开时只选 away=true 的动作（不打招呼/不挥手）
    const awayKeys = new Set();
    for (let i = 0; i < 30; i += 1) {
      const p = pickLifeAction({ form: 'flash', flashAvailable: true, away: true, random: () => i / 30 });
      if (p.ok && p.action.away !== true) awayKeys.add(p.action.key);
    }
    eq([...awayKeys].join(','), '', '离开时只挑 away=true 的生活动作（不挥手/不打招呼）');
    // 不连续重复同一个（有其它候选时）
    const repeat = pickLifeAction({ form: 'pro', flashAvailable: false, away: false, lastKey: 'pro-fly-hover', random: () => 0 });
    ok(repeat.ok && repeat.action.key !== 'pro-fly-hover', '有其它候选时不连着做同一件事');
    // 形态未知/鲸鱼 → 不假装能选单动作；链仍按 flash 可用性
    eq(pickLifeAction({ form: 'whale', flashAvailable: true, away: false, random: () => 0 }).action?.mode, 'chain',
      '鲸鱼形态不选需要当前形态的单动作（只可能走链；brain 另会整段拦掉 whale）');
    // 权重/随机非法回退不崩
    let bad = null;
    try { bad = pickLifeAction({ form: 'pro', flashAvailable: false, random: () => Number.NaN }); } catch (error) { bad = { threw: String(error) }; }
    ok(bad && !bad.threw && bad.ok === true, '随机源异常/非法输入不崩');

    // 回来摘要：只用真实做过的短语，去重、限量、截断
    eq(summarizeLifeForReturn([]), '', '没做过动作 → 空（回来安静）');
    eq(summarizeLifeForReturn([{ what: '打了个小盹' }]), '打了个小盹', '单件事直接引用');
    const two = summarizeLifeForReturn([{ what: '打了个小盹' }, { what: '溜达到桌角，飞了一小段，还吃了口白饭' }]);
    ok(two.includes('打了个小盹') && two.includes('桌角') && Array.from(two).length <= 30, '多件事合并且 ≤30 字');
    eq(summarizeLifeForReturn([{ what: '打了个小盹' }, { what: '打了个小盹' }]), '打了个小盹', '重复短语去重');
    eq(summarizeLifeForReturn([{ what: 'A' }, { what: 'B' }, { what: 'C' }], { max: 2 }), 'A，还B', '最多提两件');
    ok(summarizeLifeForReturn([{ what: 'x'.repeat(100) }]).length <= 30, '超长短语截断');
    ok(!summarizeLifeForReturn([{ what: 'a\nb\tc\u0007' }]).includes('\n'), '摘要去控制字符/换行');

    // 模板 {what} 只做文本替换、不执行表达式
    eq(renderLine('刚才我自己{what}。', { what: '打了个小盹' }), '刚才我自己打了个小盹。', 'renderLine 支持 {what}');
    eq(renderLine('{what}{evil}', { what: 'A' }), 'A{evil}', 'renderLine 不执行其它表达式');
    ok(lineModule.AUTONOMY_LINE_KEYS.includes('lifeReturn'), '台词分组含 autonomy.lifeReturn');
    ok(Array.isArray(lineModule.DEFAULT_PET_LINES.autonomy.lifeReturn) && lineModule.DEFAULT_PET_LINES.autonomy.lifeReturn.length >= 2,
      '内置 lifeReturn 模板（不回模型也能讲一句）');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 4. 好奇接线：稳定 8 分钟→question 表情；被发现→装睡；冷却；全部闸门；隐私');
  {
    const dir = tempDir('genzai-s7-curious-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    const clockRef = { t: clock };
    const title = 'TOP-SECRET-TITLE-13800138000';
    const h = harness({
      dir, clockRef, settings: baseSettings({ autonomy: { life: false } }),
      app: 'code', title,
    });
    h.brain.tick();
    eq(h.brain.stateForPage().curiosity.phase, 'watching', '同一应用开始观察');
    // 8 分钟稳定；中途每 2 分钟 tick 一次
    for (let i = 0; i < 3; i += 1) { clockRef.t += 2 * 60000; h.brain.tick(); }
    ok(h.brain.pendingDirective() === null, '前 6 分钟不好奇');
    clockRef.t += 2 * 60000;
    h.brain.tick();
    const curious = h.brain.pendingDirective();
    ok(curious && curious.kind === 'expression' && curious.expression === 'question' && curious.source === 'autonomy',
      '满 8 分钟 → expression question 指令（复用既有表情通道，source=autonomy）');
    ok(h.brain.stateForPage().curiosity.phase === 'curious', '页状态 curious');
    const triggerAt = clockRef.t;
    ok(h.brain.stateForPage().curiosity.app === 'code', '状态只记应用名（进程名）');
    h.brain.ackDirective(curious.id);
    // 隐私：标题没进 brain 状态/审计/状态正文/指令
    const pageText = JSON.stringify(h.brain.stateForPage());
    ok(!pageText.includes(title), 'brain 状态里没有标题正文');
    ok(!h.brain.homePet({ action: 'status' }).text.includes(title), 'home_pet status 正文没有标题正文');
    ok(!JSON.stringify(readAudit(dir)).includes(title) && !JSON.stringify(readAudit(dir)).includes('13800138000'),
      '审计不含标题/敏感内容');
    const auditActions = new Set(readAudit(dir).map((row) => row.action));
    ok(![...auditActions].some((action) => /title|SECRET/.test(action)), '审计只有动作名');
    // 发现：光标靠近 → 装睡（pose sleep）
    h.reportState.cursorNear = true;
    clockRef.t += 2000;
    h.brain.tick();
    const sleep = h.brain.pendingDirective();
    ok(sleep && sleep.kind === 'pose' && sleep.motion === 'sleep' && sleep.source === 'autonomy',
      '光标靠近（被发现）→ pose sleep 装睡指令');
    ok(h.brain.stateForPage().curiosity.phase === 'sleeping' && h.brain.stateForPage().curiosity.lastReason === 'cursor-near',
      '页状态 sleeping + 原因 cursor-near');
    h.brain.ackDirective(sleep.id);
    h.reportState.cursorNear = false;
    // 装睡 12 秒后回 watching；冷却内不再好奇
    clockRef.t += 13000;
    h.brain.tick();
    eq(h.brain.stateForPage().curiosity.phase, 'watching', '装睡 12 秒后回 watching');
    clockRef.t += 8 * 60000;
    h.brain.tick();
    ok(h.brain.pendingDirective() === null, '冷却 40 分钟内同一应用再稳定也不重复好奇');
    // 冷却到点（距首次触发 ≥40 分钟）再满足观察 → 再次好奇
    clockRef.t = triggerAt + 40 * 60000 + 1000;
    h.brain.tick();
    const again = h.brain.pendingDirective();
    ok(again && again.kind === 'expression' && again.expression === 'question',
      '冷却 40 分钟过后（期间重新观察满 8 分钟）→ 可再次好奇');
    if (again) h.brain.ackDirective(again.id);
    // 互动（/action 的 noteInteraction）→ 被发现
    const h2clock = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
    const dir2 = tempDir('genzai-s7-curious-hit-');
    const h2 = harness({ dir: dir2, clockRef: h2clock, settings: baseSettings({ autonomy: { life: false } }), app: 'code' });
    h2.brain.tick();
    h2clock.t += 8 * 60000;
    h2.brain.tick();
    ok(h2.brain.pendingDirective()?.kind === 'expression', '互动场景：先进入好奇');
    h2.brain.noteInteraction('pat');
    h2clock.t += 1000;
    h2.brain.tick();
    ok(h2.brain.pendingDirective()?.kind === 'pose' && h2.brain.pendingDirective()?.motion === 'sleep',
      '主人摸她（互动）→ 被发现 → 装睡');
    // 切窗 → 被发现
    const h3clock = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
    const dir3 = tempDir('genzai-s7-curious-switch-');
    const h3 = harness({ dir: dir3, clockRef: h3clock, settings: baseSettings({ autonomy: { life: false } }), app: 'code' });
    h3.brain.tick();
    h3clock.t += 8 * 60000;
    h3.brain.tick();
    ok(h3.brain.pendingDirective()?.kind === 'expression', '切窗场景：先进入好奇');
    h3.deskState.app = 'postman';
    h3.deskState.changedAt = h3clock.t + 1000;
    h3clock.t += 1000;
    h3.brain.tick();
    ok(h3.brain.pendingDirective()?.kind === 'pose' && h3.brain.pendingDirective()?.motion === 'sleep',
      '切窗（应用变了）→ 被发现 → 装睡');

    // 闸门：每种条件下稳定 9 分钟也不好奇
    const gateCases = [
      ['安静时段', { settings: baseSettings({ quiet: { enabled: true, from: '00:00', to: '23:59' } }) }, () => {}, null],
      ['专注', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.deskState.focus = true; }, null],
      ['全屏', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.deskState.fullscreen = true; }, null],
      ['锁屏', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.deskState.locked = true; }, null],
      ['工作/画画', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.sup.work = { running: true }; }, null],
      ['主循环忙', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.sup.main.turnActive = true; }, null],
      ['相位不是空闲/等待', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.sup.main.activeCommands = 1; }, null],
      ['菜单打开', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.reportState.menuOpen = true; }, null],
      ['拖拽中', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.reportState.dragging = true; }, null],
      ['动作链中', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.reportState.chainActive = true; }, null],
      ['飞行中', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.reportState.flying = true; }, null],
      ['隐藏', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.reportState.visible = false; }, null],
      ['离开', { settings: baseSettings({ autonomy: { life: false } }) }, (hh) => { hh.reportState.idleMs = 10 * 60000; }, null],
      ['关掉看窗口好奇', { settings: baseSettings({ autonomy: { life: false, curious: false } }) }, () => {}, null],
      ['关掉自主总开关', { settings: baseSettings({ autonomy: { life: false, enabled: false } }) }, () => {}, null],
    ];
    for (const [label, options, apply] of gateCases) {
      const gc = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
      const gd = tempDir('genzai-s7-gate-');
      const gh = harness({ dir: gd, clockRef: gc, app: 'code', ...options });
      gh.clock = gc;
      apply(gh);
      gh.brain.tick();
      gc.t += 9 * 60000;
      gh.brain.tick();
      ok(gh.brain.pendingDirective() === null && gh.brain.stateForPage().curiosity.phase !== 'curious',
        `闸门：${label} → 不好奇`);
    }
    // 主循环显式指令占着时不触发；情绪表情也不盖掉好奇
    {
      const cc = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
      const cd = tempDir('genzai-s7-curious-directive-');
      const ch = harness({ dir: cd, clockRef: cc, settings: baseSettings({ autonomy: { life: false } }), app: 'code' });
      ch.brain.tick();
      cc.t += 7 * 60000 + 59000;
      ch.brain.tick();
      const manual = ch.brain.homePet({ action: 'pose', motion: 'wave', source: 'main' });
      cc.t += 1000;
      ch.brain.tick();
      ok(manual.ok && ch.brain.pendingDirective()?.id === manual.directive.id
        && ch.brain.stateForPage().curiosity.phase !== 'curious',
        '主循环指令还没回执时，不好奇顶掉它');
      ch.brain.ackDirective(manual.directive.id);
    }
    // 只读心情不调模型
    eq(h.chatCalls(), 0, '好奇全程不调 petChat 模型（不触发 LLM 闲聊）');
    // 状态推给 pet-state/pet-api（下一轮 buildState 带 autonomy）
    ok(h.pushes.some((state) => state.autonomy && ['watching', 'curious', 'sleeping'].includes(state.autonomy.curious)),
      '好奇相位进入下发给桌宠的 petState.autonomy（只读）');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 5. 自主生活接线：默认能出现、只用既有动作/链、flash 降级、whale 不做、闸门');
  {
    // 默认：停手 60 秒后、启动满 20 分钟 → 真会自己找事
    const dir = tempDir('genzai-s7-life-');
    const clockRef = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
    const h = harness({
      dir, clockRef, settings: defaultSettings(),
      app: '', report: { idleMs: 61000, form: 'pro', formFlashAvailable: false },
    });
    h.brain.tick();
    const firstSpeech = h.brain.pendingDirective();
    ok(firstSpeech && firstSpeech.kind === 'say', '默认设置：停手后普通主动开口先说话（说话优先）');
    if (firstSpeech) h.brain.ackDirective(firstSpeech.id);
    for (let i = 0; i < 3; i += 1) {
      clockRef.t += 5 * 60000;
      h.brain.tick();
      const rare = h.brain.pendingDirective();
      ok(!rare || rare.kind !== 'pose', `未满 20 分钟间隔不找事（第 ${i + 1} 次检查）`);
      if (rare) h.brain.ackDirective(rare.id);
    }
    clockRef.t += 5 * 60000;
    h.brain.tick();
    const life1 = h.brain.pendingDirective();
    ok(isLifeDirective(life1) && life1.source === 'autonomy',
      '默认设置下停手满 20 分钟 → 真会自己找事（走既有 pose/chain 通道，source=autonomy）');
    ok(life1 && !['say', 'look'].includes(life1.kind), '生活动作不靠说话/偷看指令');
    ok(life1 && life1.motion !== 'eat-rice', 'pro + flash 不可用 → 不会发 pro 播不了的 eat-rice');
    h.brain.ackDirective(life1.id);
    ok(h.brain.stateForPage().life.lastAt > 0 && h.brain.stateForPage().life.lastAction !== '',
      '生活动作有状态（最近时间/动作标签）');

    // 主人在用（键鼠不空闲）→ 不自己找事
    {
      const dc = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
      const dd = tempDir('genzai-s7-life-active-');
      const dh = harness({
        dir: dd, clockRef: dc, settings: baseSettings(), app: '',
        report: { idleMs: 1000, form: 'pro', formFlashAvailable: false },
      });
      dh.brain.tick();
      for (let i = 0; i < 12; i += 1) { dc.t += 5 * 60000; dh.brain.tick(); }
      ok(dh.brain.pendingDirective() === null && dh.brain.stateForPage().life.lastSkip === 'user-active',
        '主人在用电脑（键鼠空闲 <60 秒）→ 不自己找事');
    }

    // 各种闸门
    const lifeGates = [
      ['安静时段', { settings: baseSettings({ quiet: { enabled: true, from: '00:00', to: '23:59' } }) }],
      ['专注', { settings: baseSettings() }, (hh) => { hh.deskState.focus = true; }],
      ['全屏', { settings: baseSettings() }, (hh) => { hh.deskState.fullscreen = true; }],
      ['锁屏', { settings: baseSettings() }, (hh) => { hh.deskState.locked = true; }],
      ['工作/画画', { settings: baseSettings() }, (hh) => { hh.sup.paint = { running: true }; }],
      ['主循环忙/任务', { settings: baseSettings() }, (hh) => { hh.sup.main.turnActive = true; }],
      ['菜单打开', { settings: baseSettings() }, (hh) => { hh.reportState.menuOpen = true; }],
      ['拖拽中', { settings: baseSettings() }, (hh) => { hh.reportState.dragging = true; }],
      ['动作链中', { settings: baseSettings() }, (hh) => { hh.reportState.chainActive = true; }],
      ['飞行中', { settings: baseSettings() }, (hh) => { hh.reportState.flying = true; }],
      ['隐藏', { settings: baseSettings() }, (hh) => { hh.reportState.visible = false; }],
      ['关掉自己找事', { settings: baseSettings({ autonomy: { life: false } }) }],
      ['关掉自主总开关', { settings: baseSettings({ autonomy: { enabled: false } }) }],
    ];
    for (const [label, options, apply] of lifeGates) {
      const lc = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
      const ld = tempDir('genzai-s7-lifegate-');
      const lh = harness({
        dir: ld, clockRef: lc, app: '', ...options,
        report: { idleMs: 61000, form: 'pro', formFlashAvailable: false },
      });
      if (apply) apply(lh);
      lh.brain.tick();
      for (let i = 0; i < 5; i += 1) { lc.t += 5 * 60000; lh.brain.tick(); }
      ok(lh.brain.pendingDirective() === null, `生活闸门：${label} → 不自己找事`);
    }

    // 主循环指令占着 → 不找事；回执后下一轮才可能
    {
      const cc = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
      const cd = tempDir('genzai-s7-life-directive-');
      const ch = harness({
        dir: cd, clockRef: cc, settings: baseSettings(), app: '',
        report: { idleMs: 61000, form: 'pro', formFlashAvailable: false },
      });
      const manual = ch.brain.homePet({ action: 'pose', motion: 'wave', source: 'main' });
      ch.brain.ackDirective(manual.directive.id);
      cc.t += 21 * 60000;
      const manual2 = ch.brain.homePet({ action: 'pose', motion: 'wave', source: 'main' });
      ch.brain.tick();
      eq(ch.brain.pendingDirective()?.id, manual2.directive.id, '有主循环指令待执行时，生活动作不顶掉它');
      ch.brain.ackDirective(manual2.directive.id);
    }

    // flash 链：当前 flash + flash 可用 + random=0 → desk-corner-rice（S5 自动换形/结束回 pro 由链自身处理）
    {
      const fc = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
      const fd = tempDir('genzai-s7-life-flash-');
      const fh = harness({
        dir: fd, clockRef: fc, settings: baseSettings(), app: '',
        report: { idleMs: 61000, form: 'flash', formFlashAvailable: true }, random: () => 0,
      });
      fh.brain.tick();
      fc.t += 20 * 60000;
      fh.brain.tick();
      const chainDirective = fh.brain.pendingDirective();
      ok(chainDirective?.kind === 'chain' && chainDirective?.chain === 'desk-corner-rice',
        'flash 可用且空闲 → 选 desk-corner-rice 链（走 S5 自动换形/2D 飞行，结束 returnTo pro）');
      fh.brain.ackDirective(chainDirective.id);
      ok(fh.brain.stateForPage().life.lastAction === '去桌角吃白饭', '动作标签：去桌角吃白饭');
      // 刚找过事 → 主动开口让位（10 分钟）
      writePetSettings(fd, baseSettings({ talk: { proactive: true } }));
      fc.t += 2 * 60000;
      fh.brain.tick();
      eq(fh.brain.stateForPage().proactive.skipped, 'life', '刚自己找过事 → 主动开口让位（skipped=life）');
    }

    // 鲸鱼形态：不做生活动作（隐藏形态）
    {
      const wc = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
      const wd = tempDir('genzai-s7-life-whale-');
      const wh = harness({
        dir: wd, clockRef: wc, settings: baseSettings(), app: '',
        report: { idleMs: 61000, form: 'whale', formFlashAvailable: true }, random: () => 0,
      });
      wh.brain.tick();
      wc.t += 21 * 60000;
      wh.brain.tick();
      ok(wh.brain.pendingDirective() === null && wh.brain.stateForPage().life.lastSkip === 'whale',
        '小鲸鱼形态 → 不做生活动作（whale）');
    }

    // 每天上限
    {
      const dc = { t: new Date(2026, 5, 1, 8, 0, 0).getTime() };
      const dd = tempDir('genzai-s7-life-daily-');
      const dh = harness({
        dir: dd, clockRef: dc,
        settings: baseSettings({ life: { perHour: 6, maxPerDay: 2, minGapMinutes: 5 } }),
        app: '', report: { idleMs: 61000, form: 'pro', formFlashAvailable: false },
      });
      let lifeCount = 0;
      for (let i = 0; i < 40; i += 1) {
        dc.t += 5 * 60000;
        dh.brain.tick();
        const p = dh.brain.pendingDirective();
        if (p && p.source === 'autonomy') { lifeCount += 1; dh.brain.ackDirective(p.id); }
      }
      ok(lifeCount === 2 && dh.brain.stateForPage().life.countToday === 2, `每天最多 2 次（实际 ${lifeCount} 次）`);
      eq(dh.brain.stateForPage().life.lastSkip, 'daily-limit', '到每天上限后跳过原因可见：daily-limit');
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 6. 离开/回来：离开低频不自言自语，回来按 S6 额度讲真做过的动作，无内容安静');
  {
    // 离开 45 分钟才第一次自己找事；离开期间只有动作、没有说话
    const dir = tempDir('genzai-s7-away-');
    const clockRef = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
    const h = harness({
      dir, clockRef, settings: baseSettings({ talk: { proactive: true } }),
      app: '', report: { idleMs: 10 * 60000, form: 'flash', formFlashAvailable: true }, random: () => 0,
    });
    h.brain.tick();
    eq(h.brain.stateForPage().life.phase, 'away', '键鼠空闲 ≥5 分钟 → 离开');
    for (let i = 0; i < 8; i += 1) { clockRef.t += 5 * 60000; h.brain.tick(); }
    ok(h.brain.pendingDirective() === null, '刚离开 40 分钟不乱动');
    clockRef.t += 5 * 60000;
    h.brain.tick();
    const away1 = h.brain.pendingDirective();
    ok(isLifeDirective(away1) && away1.source === 'autonomy', '离开满 45 分钟 → 自己找事（pose/chain 指令）');
    ok(away1?.chain === 'desk-corner-rice', '离开时按权重选安静生活链（desk-corner-rice）');
    ok(!h.brain.stateForPage().life.lastAction.includes('挥手'), '离开时不选“挥手/打招呼”类');
    h.brain.ackDirective(away1.id);
    ok(h.brain.stateForPage().life.awayActionCount === 1, '离开时真实 ack 的动作进离开摘要（仅内存）');
    // 离开期间绝不主动说话（下一轮 5 分钟后仍在离开）
    clockRef.t += 5 * 60000;
    h.brain.tick();
    const awayNext = h.brain.pendingDirective();
    ok(!awayNext || awayNext.kind !== 'say', '离开时不自言自语（不出现 say 指令）');
    if (awayNext) h.brain.ackDirective(awayNext.id);
    ok(h.brain.stateForPage().life.away === true, '离开状态保持');

    // 回来：等她刚做完的事过 10 分钟让位窗，再用 S6 主动开口额度讲一句（真实动作）
    h.reportState.idleMs = 1000;
    clockRef.t += 2 * 60000;
    h.brain.tick();
    eq(h.brain.stateForPage().life.phase, 'idle', '回来（键鼠活跃）→ 离开结束');
    ok(h.brain.stateForPage().life.pendingReturn === true,
      '回来时有真实做过的动作 → 挂起“回来再讲”（等主动开口额度/让位窗）');
    clockRef.t += 3 * 60000;
    h.brain.tick();
    const narrate = h.brain.pendingDirective();
    ok(narrate && narrate.kind === 'say', '回来再讲 → say 指令（走 S6 主动开口通道）');
    ok(narrate && (narrate.text.includes('桌角') || narrate.text.includes('白饭')),
      '回来讲的是她离开时真实做过的动作（不编造）');
    ok(narrate && Array.from(narrate.text).length <= 60, '回来那句 ≤60 字');
    eq(h.brain.stateForPage().autonomy.lastReason, 'lifeReturn', '最近主动原因：lifeReturn');
    const usedAfter = h.brain.stateForPage().proactive.used;
    ok(usedAfter >= 1 && h.brain.stateForPage().life.lastNarratedAt > 0, '回来再讲计入 S6 主动开口额度（proactive.used≥1）');
    h.brain.ackDirective(narrate.id);
    ok(h.brain.stateForPage().life.pendingReturn === false, '讲完清掉挂起（不重复讲）');
    // 不写持久记忆/不改设置
    const petFiles = fs.readdirSync(path.join(dir, 'pet')).sort();
    ok(!petFiles.some((name) => /memory|life.*\.json|autonomy/i.test(name)), '离开/回来不新建持久记忆库（只有既有文件）');
    const settingsNow = JSON.parse(fs.readFileSync(path.join(dir, 'pet', 'settings.json'), 'utf8'));
    ok(settingsNow.curiosity && settingsNow.life, '设置文件里的新节奏段存在（测试写入）');
    ok(settingsNow.autonomy.curious === true && settingsNow.autonomy.life === true, '设置里新开关为真');
  }
  {
    // 无内容就安静：离开期间没做任何事 → 回来不讲（即使主动开口开着）
    const dir = tempDir('genzai-s7-noreturn-');
    const clockRef = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
    const h = harness({ dir, clockRef, settings: baseSettings({ talk: { proactive: true } }), app: '', report: { idleMs: 8 * 60000 } });
    h.brain.tick();
    clockRef.t += 2 * 60000;
    h.reportState.idleMs = 1000;
    h.brain.tick();
    ok(h.brain.stateForPage().life.pendingReturn === false && h.brain.stateForPage().life.lastNarratedAt === 0,
      '离开期间没做过事 → 回来不挂“再讲”');
    const p = h.brain.pendingDirective();
    ok(!p || p.kind !== 'say' || h.brain.stateForPage().autonomy.lastReason !== 'lifeReturn',
      '没有内容时不出现 lifeReturn 的“回来再讲”');
  }
  {
    // 关掉主动开口 → 回来不讲（沿用 S6 开关）
    const dir = tempDir('genzai-s7-noreturn-off-');
    const clockRef = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
    const h = harness({
      dir, clockRef, settings: baseSettings(), app: '',
      report: { idleMs: 10 * 60000, form: 'flash', formFlashAvailable: true }, random: () => 0,
    });
    h.brain.tick();
    clockRef.t += 45 * 60000;
    h.brain.tick();
    const awayLife = h.brain.pendingDirective();
    if (awayLife) h.brain.ackDirective(awayLife.id);
    h.reportState.idleMs = 1000;
    clockRef.t += 2 * 60000;
    h.brain.tick();
    ok(h.brain.stateForPage().life.pendingReturn === false, 'talk.proactive=false → 回来不挂再讲');
    clockRef.t += 30 * 60000;
    h.brain.tick();
    ok(h.brain.pendingDirective() === null, 'talk.proactive=false → 回来也不说话');
  }
  {
    // 失败/被顶掉的动作不算真做过（不编）
    const dir = tempDir('genzai-s7-ack-');
    const clockRef = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
    const h = harness({
      dir, clockRef, settings: baseSettings(), app: '',
      report: { idleMs: 10 * 60000, form: 'flash', formFlashAvailable: true }, random: () => 0,
    });
    h.brain.tick();
    clockRef.t += 45 * 60000;
    h.brain.tick();
    const life = h.brain.pendingDirective();
    ok(isLifeDirective(life), '失败场景：先有生活指令');
    h.brain.ackDirective(life.id, { ok: false, code: 'PET_CHAIN_FORM_MISMATCH' });
    ok(h.brain.stateForPage().life.awayActionCount === 0 && h.brain.stateForPage().life.lastSkip === 'PET_CHAIN_FORM_MISMATCH',
      '回执失败 → 不计入离开摘要（不编“做过了”）');
    // 被别的指令顶掉 → 也不算
    clockRef.t += 61 * 60000;
    h.brain.tick();
    const life2 = h.brain.pendingDirective();
    ok(isLifeDirective(life2), '第二轮生活指令');
    clockRef.t += 6000; // 越过 pose 动作 5 秒冷却，模拟主循环随后下别的指令
    const override = h.brain.homePet({ action: 'pose', motion: 'wave', source: 'main' });
    ok(override.ok, '主循环又发了别的指令');
    h.brain.ackDirective(life2.id);
    ok(h.brain.stateForPage().life.awayActionCount === 0, '被新指令顶掉的生活动作不算真做过');
  }
  {
    // 离开时每小时上限（awayPerHour=1）
    const dir = tempDir('genzai-s7-awayhour-');
    const clockRef = { t: new Date(2026, 5, 1, 14, 0, 0).getTime() };
    const h = harness({
      dir, clockRef, settings: baseSettings(), app: '',
      report: { idleMs: 10 * 60000, form: 'flash', formFlashAvailable: true }, random: () => 0,
    });
    h.brain.tick();
    clockRef.t += 45 * 60000;
    h.brain.tick();
    const first = h.brain.pendingDirective();
    h.brain.ackDirective(first.id);
    const tFirst = clockRef.t;
    clockRef.t = tFirst + 45 * 60000;
    h.brain.tick();
    eq(h.brain.pendingDirective(), null, '离开时一小时内只找一次事（awayPerHour=1）');
    clockRef.t = tFirst + 61 * 60000;
    h.brain.tick();
    const second = h.brain.pendingDirective();
    ok(isLifeDirective(second), '一小时后离开频率恢复可再找一次');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 7. 互锁：好奇/生活/主动开口/心情表情不叠加');
  {
    // 好奇期间不主动开口（skipped=curious）
    const dir = tempDir('genzai-s7-lock1-');
    const clockRef = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
    const h = harness({ dir, clockRef, settings: baseSettings({ autonomy: { life: false } }), app: 'code' });
    h.brain.tick();
    clockRef.t += 8 * 60000;
    h.brain.tick();
    const curious = h.brain.pendingDirective();
    ok(curious?.kind === 'expression', '互锁场景：进入好奇');
    h.brain.ackDirective(curious.id);
    // 打开主动开口后再 tick：好奇/装睡期间应让位
    writePetSettings(dir, baseSettings({ talk: { proactive: true }, autonomy: { life: false } }));
    h.brain.tick();
    eq(h.brain.stateForPage().proactive.skipped, 'curious', '好奇/装睡期间主动开口让位（skipped=curious）');
    ok(h.brain.pendingDirective() === null, '不会在同一时段叠一句主动开口');

    // 生活指令待回执/好奇期不触发主动生活；生活与主动开口互相让位
    const dir2 = tempDir('genzai-s7-lock2-');
    const clock2 = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
    const h2 = harness({
      dir: dir2, clockRef: clock2, settings: baseSettings(), app: '',
      report: { idleMs: 61000, form: 'pro', formFlashAvailable: false }, random: () => 0,
    });
    h2.brain.tick();
    clock2.t += 20 * 60000;
    h2.brain.tick();
    const life = h2.brain.pendingDirective();
    ok(isLifeDirective(life), '互锁场景：生活动作已下发');
    // 还没回执时，心情表情/好奇都不能顶掉它（由生活指令占着）
    equalDirective(h2);
    h2.brain.ackDirective(life.id);
    ok(h2.brain.pendingDirective() === null, '回执后指令槽空出');
  }
  {
    // 心情表情不盖掉好奇/生活
    const dir = tempDir('genzai-s7-lock3-');
    const clockRef = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
    const h = harness({ dir, clockRef, settings: baseSettings(), app: '' , report: { idleMs: 61000, form: 'pro', formFlashAvailable: false } });
    h.brain.tick();
    clockRef.t += 20 * 60000;
    h.brain.tick();
    const life = h.brain.pendingDirective();
    ok(isLifeDirective(life), '心情互锁场景：生活指令下发');
    // 再 tick：生活指令未回执，不该有其它指令来盖
    h.brain.tick();
    eq(h.brain.pendingDirective()?.id, life.id, '生活指令未回执时同一指令保持（不被别的覆盖）');
    h.brain.ackDirective(life.id);
  }
  {
    // 好奇期间生活不触发；好奇超时后再看情况
    const dir = tempDir('genzai-s7-lock4-');
    const clockRef = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
    const h = harness({
      dir, clockRef, settings: baseSettings(), app: 'code',
      report: { idleMs: 61000, form: 'pro', formFlashAvailable: false }, random: () => 0,
    });
    h.brain.tick();
    clockRef.t += 9 * 60000;
    h.brain.tick();
    const curious = h.brain.pendingDirective();
    ok(curious?.kind === 'expression', '生活互锁：先进入好奇（9 分钟，未到 20 分钟生活间隔）');
    h.brain.ackDirective(curious.id);
    clockRef.t += 11 * 60000; // 20 分钟：生活本该到点，但她在好奇（未发现、未超时前）
    h.brain.tick();
    ok(!h.brain.pendingDirective() || h.brain.pendingDirective().kind !== 'pose',
      '好奇期内（已到生活间隔）也不触发生活动作');
    // 好奇超时回 watching 后，生活可接管
    clockRef.t += 2 * 60000;
    h.brain.tick();
    const life = h.brain.pendingDirective();
    ok(isLifeDirective(life) && life.source === 'autonomy', '好奇超时/冷却后 → 生活动作可接管');
  }
  {
    // 主动开口刚说过 → 10 分钟内不立刻生活（让位）
    const dir = tempDir('genzai-s7-lock5-');
    const clockRef = { t: new Date(2026, 5, 1, 12, 0, 0).getTime() };
    const h = harness({
      dir, clockRef, settings: baseSettings({ talk: { proactive: true } }), app: '',
      report: { idleMs: 61000, form: 'pro', formFlashAvailable: false }, random: () => 0,
    });
    // 直接用 homePet 说一句（走主循环通道，不算主动开口额度；手动模拟主动开口最近时间由 maybeProactive 建立）
    // 触发一次普通主动开口（waiting 相位 + 空闲够久）
    h.brain.tick();
    const first = h.brain.pendingDirective();
    ok(first && first.kind === 'say', '主动开口先生效（优先说话）');
    h.brain.ackDirective(first.id);
    clockRef.t += 60 * 1000;
    h.brain.tick();
    eq(h.brain.pendingDirective(), null, '主动开口后 1 分钟不立刻自己找事');
    eq(h.brain.stateForPage().life.lastSkip, 'speech', '跳过原因：speech（说话后让位）');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 8. pet-state / pet-api 只读 autonomy 白名单 + 页面/菜单/文档契约');
  {
    const now = new Date(2026, 5, 1, 12, 0, 0).getTime();
    const state = computePetState({ settings: baseSettings(), now, autonomy: { curious: 'curious', life: 'away' } });
    ok(state.autonomy.curious === 'curious' && state.autonomy.life === 'away', 'computePetState 带 autonomy');
    const pub = publicPetState(state);
    ok(pub.autonomy.curious === 'curious' && pub.autonomy.life === 'away', 'publicPetState 带 autonomy');
    const dirty = normalizeAutonomyState({ curious: 'evil', life: 'rm -rf', title: 'SECRET' });
    ok(dirty.curious === 'idle' && dirty.life === 'idle' && !JSON.stringify(dirty).includes('SECRET'),
      'autonomy 白名单：未知相位回 idle、不夹带未知字段');
    ok(petStateNeedsPush(pub, state) === false, '同一自主相位不重复推');
    const moved = publicPetState(computePetState({ settings: baseSettings(), now, autonomy: { curious: 'sleeping', life: 'away' } }));
    ok(petStateNeedsPush(pub, moved) === true, '自主相位变了要推');

    const token = 'a'.repeat(48);
    const api = createPetApiService({
      chat: { token: () => token }, stateDir: tempDir('genzai-s7-api-'),
      currentDshUrl: () => 'http://127.0.0.1:1', pluginLog: () => {},
    });
    api.setPetState({
      phase: 'idle', mood: 'calm',
      autonomy: { curious: 'sleeping', life: 'away', title: 'SECRET_TITLE', app: 'code', secret: 'x' },
      character: { id: 'c1', name: '小测' },
    });
    const snap = api.petState();
    ok(snap.autonomy.curious === 'sleeping' && snap.autonomy.life === 'away', 'pet-api 保存只读 autonomy');
    ok(!('app' in snap.autonomy) && !('title' in snap.autonomy) && !JSON.stringify(snap).includes('SECRET_TITLE')
      && !JSON.stringify(snap).includes('"secret"'), 'pet-api 只收白名单相位（不收应用/标题/未知字段）');
    api.setPetState({ phase: 'idle', mood: 'calm' });
    ok(api.petState().autonomy.curious === 'idle' && api.petState().autonomy.life === 'idle', '缺 autonomy 回落 idle');
    // 旧字段保持
    ok(api.petState().inner && api.petState().phase === 'idle', '旧 petState 字段保持不变');
  }
  {
    // 页面/菜单露出可关开关与只读节奏/状态
    ok(pageSrc.includes('autonomySettings.curious !== false') && pageSrc.includes('saveAutonomy({ curious:'), '页面：看窗口好奇开关');
    ok(pageSrc.includes('autonomySettings.life !== false') && pageSrc.includes('saveAutonomy({ life:'), '页面：自己找事做开关');
    ok(pageSrc.includes('curiosityInfo') && pageSrc.includes('lifeInfo') && pageSrc.includes('curiositySettings'), '页面：只读好奇/生活状态与节奏');
    ok(menuSrc.includes("checkRow('看窗口好奇'") && menuSrc.includes("checkRow('自己找事做'"), '菜单：两个开关');
    ok(menuSrc.includes('curious: true, life: true') && menuSrc.includes('const curiosity = nested') && menuSrc.includes('const life = nested'),
      '菜单：新开关缺省与节奏读取');
    ok(menuSrc.includes('autonomyState'), '菜单：只读显示她现在的好奇/生活相位');
    // 源码接线
    ok(brainSrc.includes('maybeCuriosity(stamp)') && brainSrc.includes('maybeAutonomyLife(stamp)'), 'brain 接线：好奇/生活');
    ok(brainSrc.includes('autonomy: { curious: curiosity.phase, life: lifePhase() }'), 'brain：把 autonomy 传给 pet-state');
    ok(brainSrc.includes('curiosity: (() =>') && brainSrc.includes('life: {'), 'brain：stateForPage 露出 curiosity/life');
    ok(brainSrc.includes('lastUserSignalAt') && brainSrc.includes('cursorNear'), 'brain：被发现信号（互动/光标靠近）');
    ok(mainSrc.includes('cursorNear = Math.hypot') && mainSrc.includes('cursorNear,') && mainSrc.includes('chainActive:'), 'pet-app：诊断上报光标靠近/链/飞行/可见');
    ok(mainSrc.includes('dragging: dragging === true') && mainSrc.includes('flying: Boolean(flight)'), 'pet-app：上报拖拽/飞行');
    ok(mainSrc.includes('applyAutonomyFromState') && mainSrc.includes('sanitizeAutonomyState') && mainSrc.includes('autonomyState: { ...petAutonomyState }'),
      'pet-app：接收/转发只读 autonomy 相位（菜单只读）');
    ok(apiSrc.includes('cursorNear: src.cursorNear === true') && apiSrc.includes('chainActive: src.chainActive === true')
      && apiSrc.includes('autonomy: normalizeAutonomyState(next.autonomy)'), 'pet-api：新信号/autonomy 白名单');
    ok(stateSrc.includes('normalizeAutonomyState') && stateSrc.includes('CURIOSITY_PHASES'), 'pet-state：normalizeAutonomyState + 好奇相位白名单');
    ok(configSrc.includes('curiosity: {') && configSrc.includes('life: {') && configSrc.includes('curious: true, life: true'),
      'pet-config：新默认值/节奏段');
    ok(linesSrc.includes("lifeReturn") && linesSrc.includes('{what}'), 'pet-lines：回来模板 + {what}');
    // 不新增 home_pet 动作 / 不改 MCP schema
  ok(HOME_PET_ACTIONS.length === 16 && !HOME_PET_ACTIONS.includes('curious') && !HOME_PET_ACTIONS.includes('life') && HOME_PET_ACTIONS.includes('computer'),
    'S7 不新增 home_pet 动作名（S9 加 computer 报任务进度；curious/life 仍不是动作）');
    // 纯逻辑模块零副作用：无定时器/文件/网络
    ok(!/setInterval|setTimeout|setImmediate|fs\.|fetch\(|require\(/.test(autoSrc),
      'pet-autonomy 纯逻辑（无定时器/文件/网络）');
    // 文档契约
    ok(/## 20/.test(petDoc) && /看窗口|好奇/.test(petDoc) && /flash/.test(petDoc) && /离开/.test(petDoc),
      'docs/PET.md 新 §20（好奇/生活/离开回来）');
    ok(capDoc.includes('看窗口好奇') && capDoc.includes('自主生活'), 'CAPABILITY-MAP 记录新能力');
    ok(fileMap.includes('pet-autonomy.js'), 'FILE-MAP 记录新文件');
  }

  console.log(failures === 0 ? '\n✅ test-pet-s7 通过' : `\n❌ test-pet-s7 失败 ${failures} 条`);
  process.exitCode = failures === 0 ? 0 : 1;
} finally {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

/** 断言指令槽在生活指令未回执时保持不变（小工具）。 */
function equalDirective(h) {
  const before = h.brain.pendingDirective();
  h.brain.tick();
  const after = h.brain.pendingDirective();
  ok(before && after && before.id === after.id, '生活指令未回执时一直保持（不被顶掉/清掉）');
  return before && after && before.id === after.id;
}
