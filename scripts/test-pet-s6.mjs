// @domain voice-pet
// @fast
/**
 * P71-S6：现有情绪/情感接入 + 互动事件交主循环 + 主动关心 + 记得你们的事（R23–R26）。
 *
 * 覆盖（全假依赖/临时目录，不碰真实 data）：
 *  - inner 只读映射：4 情绪 + 8 情感 → 心情/表情/动作/反应提示/开口倾向；七档带阈值可配置；
 *    坏数据/缺数据/换角色回落；不写回；
 *  - pet-state/pet-api 的只读 inner 字段；pet-stateNeedsPush 随心情签名变化；
 *  - 内心心情 → 自动 expression 指令（只读、降频、可关、失败不刷审计）；
 *  - /pet 互动事件批处理/去重/限流/换角色/隐私/不写 inner-state；进 console-inbox 可被主循环取走；
 *  - 主动关心（喝水/护眼/催睡/久坐）闸门（安静/专注/全屏/工作/忙/离开/开关/20分钟/3次每小时）；
 *    默认设置真的能触发（比现在主动一点但懂分寸）；
 *  - 记得你们的事：只来自真实 pet 聊天历史/key=pet 四层记忆；无候选不编；可关；隐私过滤；
 *  - pet-app 反应按心情改写（白名单纯函数）；页面/菜单/设置契约。
 *
 * 运行：node scripts/test-pet-s6.mjs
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

// 先设临时数据根再动态 import：character-persona / memory-v2 在模块初始化时取数据根，绝不落到真实 data/。
const dataHome = tempDir('genzai-s6-data-');
process.env.GENZAI_DATA_HOME = dataHome;
const CHAR_ID = 'char-s6';
const CHAR_DIR = path.join(dataHome, 'characters', CHAR_ID);
fs.mkdirSync(CHAR_DIR, { recursive: true });
fs.writeFileSync(path.join(CHAR_DIR, 'character.json'), JSON.stringify({ id: CHAR_ID, name: '小测' }));
fs.writeFileSync(path.join(dataHome, 'characters', 'current.json'), JSON.stringify({ id: CHAR_ID, name: '小测', dir: CHAR_DIR }));

const { createPetBrainService, petStateNeedsPush } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-brain.js');
const {
  DEFAULT_PET_SETTINGS, normalizePetSettings, writePetSettings,
} = await import('../plugins/dsh-genzai-sim-agi/lib/pet-config.js');
const petInner = await import('../plugins/dsh-genzai-sim-agi/lib/pet-inner.js');
const petCompanion = await import('../plugins/dsh-genzai-sim-agi/lib/pet-companion.js');
const { computePetState, publicPetState } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-state.js');
const { createPetApiService } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-api.js');
const { createPetChatService } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-chat.js');
const { appendShortTerm, appendLongTerm } = await import('../src/memory-v2.js');
const { readConsoleInbox, takeConsoleMessages, peekConsoleMessages } = await import('../src/subsystems/console-inbox.js');
const moodModule = await import('../src/inner-state.js');
const gestureImport = await import('../plugins/dsh-genzai-sim-agi/pet-app/src/renderer/gesture.js');
const gesture = gestureImport.default || gestureImport;

const { deriveInnerMood, innerForPetState, withoutInnerBehavior, INNER_MOOD_DEFAULTS } = petInner;
const {
  createInteractionBatcher, normalizeInteractionAction, pickMemoryCandidate,
  lateNightDue, COMPANION_DEFAULTS, INTERACTION_LIMITS,
} = petCompanion;

function iso(ms) { return new Date(ms).toISOString(); }

/** 造一份与 innerStateService.snapshot() 同形的只读快照（4 情绪 + 8 情感 + 规划）。 */
function innerSnap({
  happy = 300, anger = 300, sad = 300, fear = 300, love = 0, curiosity = 0,
  characterId = 'c1', name = '小鲸鱼', now = Date.now(), plans = [],
} = {}) {
  const emo = (value) => ({ value, short: 0, long: 0 });
  return {
    ok: true,
    character: { id: characterId, name },
    state: {
      version: 4,
      updatedAt: iso(now),
      plans: { short: plans, medium: [], long: [] },
      emotions: {
        base: { happiness: emo(happy), anger: emo(anger), sadness: emo(sad), fear: emo(fear) },
        custom: [], updatedAt: iso(now),
      },
      feelings: {
        base: { justice: 0, guilt: 0, shame: 0, patriotism: 0, empathy: 0, honesty: 0, love, curiosity },
        custom: [], updatedAt: iso(now),
      },
      thoughts: { pinned: [], stream: [] },
    },
  };
}

function baseSettings(extra = {}) {
  return {
    quiet: { enabled: false, from: '23:00', to: '08:00' },
    talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    autonomy: {
      enabled: true, morningGreeting: true, desktopSensing: true, sitReminder: true,
      drinkReminder: true, eyeReminder: true, lateNightReminder: true, rememberMoments: true, innerMood: true,
    },
    ...extra,
  };
}

/** 写一份能让 live2d 后端认出 8 夸张 + 旧表情的皮肤（P72-S9：当前默认 pro id=genzai-v4，旧 ds-whale-girl 已归档；只为 expression 路由，不碰真实 data）。 */
function writeLive2dSkin(dir) {
  const skinDir = path.join(dir, 'pet', 'skins', 'genzai-v4');
  fs.mkdirSync(skinDir, { recursive: true });
  const skin = {
    schema: 2,
    id: 'genzai-v4',
    name: 's6-test',
    version: '1.0.0',
    license: { name: 'test', commercialUse: false, attribution: 'test' },
    backends: { frame: {}, live2d: { model3: 'test.model3.json' } },
    actions: { idle: { live2d: 'Idle' } },
    expressions: {
      laugh: 'laugh', cry: 'cry', rage: 'rage', faint: 'faint', star: 'star',
      aggrieved: 'aggrieved', speechless: 'speechless', soul: 'soul',
      blush: 'blush', sweat: 'sweat', question: 'question',
    },
    fallback: 'live2d',
  };
  fs.writeFileSync(path.join(skinDir, 'skin.json'), JSON.stringify(skin, null, 2));
}

function harness({
  stateDir, clock, getInnerSnapshot = () => null, petChat = null, supervisor = null,
  desktop = null, idleMs = 0, backend = 'live2d', pushes = null,
} = {}) {
  const sup = supervisor || {
    ok: true, ready: true, character: { id: 'c1', name: '小鲸鱼' },
    main: { running: true, waiting: true }, work: {}, paint: {},
  };
  const desk = desktop || {
    stateForPage: () => ({ ok: true, focus: false, fullscreen: false, last: null }),
    desktopBriefSnapshot: () => ({ ok: false, code: 'PET_FOREGROUND_EMPTY' }),
  };
  const petApi = {
    setPhase: () => {},
    setPetState: (state) => { if (pushes) pushes.push(state); },
    menuReport: () => ({ idleMs, backend, activeSkinId: '', skinId: '' }),
  };
  const chat = petChat || {
    emit: () => {},
    roleInfo: () => ({ id: 'c1', name: '小鲸鱼', dir: '' }),
    status: () => ({ chat: { lastUserAt: 0, lastAssistantAt: 0 } }),
    memoryCandidates: () => [],
  };
  const brain = createPetBrainService({
    stateDir,
    petRuntime: { status: () => ({ running: true, position: { x: 10, y: 20 }, installed: true }) },
    petChat: chat,
    petDesktop: desk,
    gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => sup, mainStatus: () => sup.main }),
    getPetApi: () => petApi,
    getInnerSnapshot,
    innerRefreshMs: 0,
    now: clock,
    pluginLog: () => {},
    desktopDir: '',
  });
  return { brain, sup, petApi, desk, chat };
}

function setClock(clockRef, y, mo, d, h, mi, s = 0) {
  const next = new Date(y, mo, d, h, mi, s).getTime();
  if (clockRef && typeof clockRef === 'object') clockRef.t = next;
  return next;
}

try {
  // ────────────────────────────────────────────────────────────────────────
  console.log('## 1. 默认值 / 新开关（比现在主动一点、仍可关）');
  {
    ok(DEFAULT_PET_SETTINGS.talk.proactive === true, '默认主动开口开（P71 第 24 题：比现在主动一点）');
    const defaults = normalizePetSettings({});
    for (const key of ['drinkReminder', 'eyeReminder', 'lateNightReminder', 'rememberMoments', 'innerMood']) {
      eq(defaults.autonomy[key], true, `默认 autonomy.${key}=true`);
    }
    eq(normalizePetSettings({ autonomy: { drinkReminder: false } }).autonomy.drinkReminder, false, '喝水提醒可单独关');
    eq(normalizePetSettings({ autonomy: { eyeReminder: false } }).autonomy.eyeReminder, false, '护眼提醒可单独关');
    eq(normalizePetSettings({ autonomy: { lateNightReminder: false } }).autonomy.lateNightReminder, false, '催睡提醒可单独关');
    eq(normalizePetSettings({ autonomy: { rememberMoments: false } }).autonomy.rememberMoments, false, '记得你们的事可关');
    eq(normalizePetSettings({ autonomy: { innerMood: false } }).autonomy.innerMood, false, '按心情表现可关');
    eq(normalizePetSettings({ talk: { proactive: false } }).talk.proactive, false, '主动开口总开关仍可关（旧字段兼容）');
    eq(normalizePetSettings({}).autonomy.sitReminder, true, '旧久坐开关默认不变');
    eq(normalizePetSettings({ autonomy: { enabled: false } }).autonomy.enabled, false, '旧自主总开关仍可关');
    const comp = normalizePetSettings({}).companion;
    ok(comp.drinkAfterMinutes === 90 && comp.eyeAfterMinutes === 60 && comp.lateNightBeforeMinutes === 60,
      '关心节奏默认在 settings.companion（喝水90/护眼60/催睡前60 分钟）');
    ok(comp.rememberIdleMinutes === 120 && comp.rememberMinGapMinutes === 180 && comp.rememberMaxPerDay === 2,
      '记得事节奏默认在 settings.companion（未互动120/间隔180/每天2）');
    const compClamped = normalizePetSettings({ companion: { drinkAfterMinutes: 1, eyeAfterMinutes: 999, rememberMaxPerDay: 99 } }).companion;
    ok(compClamped.drinkAfterMinutes === 30 && compClamped.eyeAfterMinutes === 240 && compClamped.rememberMaxPerDay === 5,
      'companion 节奏夹紧（30–240 分钟；每天 1–5）');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 2. inner 只读映射（4 情绪 + 8 情感，七档带，可配置）');
  {
    const now = new Date(2026, 5, 1, 12, 0, 0).getTime();
    const calm = deriveInnerMood(innerSnap({ now }), { now });
    ok(calm.available === true && calm.mood === 'calm' && calm.expression === '' && calm.talkBias === 'normal', '默认值（300/0）→ 平静、不乱演表情');
    eq(calm.labels.happiness, moodModule.emotionBand(300), '情绪带用现有 inner-state 七档（不另造）');
    ok(calm.emotions.happiness && calm.emotions.fear && calm.feelingSummary === undefined, '4 情绪全在；不新建 feelingSummary 字段');

    const happyHigh = deriveInnerMood(innerSnap({ happy: 800, now }), { now });
    ok(happyHigh.mood === 'happy' && happyHigh.expression === 'laugh' && happyHigh.action === 'happy', '快乐 高 → 开心/大笑/开心动作');
    eq(happyHigh.labels.happiness, moodModule.emotionBand(800), '快乐带=七档文案');
    ok(happyHigh.reactions.pat === 'happy' && happyHigh.talkBias === 'more', '快乐高 → 摸头更容易笑、开口倾向 more');
    const happyMid = deriveInnerMood(innerSnap({ happy: 600, now }), { now });
    ok(happyMid.mood === 'calm' && happyMid.expression === '', '快乐 较高（未到高）不触发');

    const angerHigh = deriveInnerMood(innerSnap({ anger: 800, now }), { now });
    ok(angerHigh.mood === 'angry' && angerHigh.expression === 'rage' && angerHigh.action === 'angry', '愤怒 高 → 生气/暴怒/生气动作');
    ok(angerHigh.talkBias === 'less' && angerHigh.reactions.pat === 'angry', '愤怒高 → 少主动搭话、被摸更易气');
    const angerBand5 = deriveInnerMood(innerSnap({ anger: 720, now }), { now });
    ok(angerBand5.mood === 'angry' && angerBand5.expression === 'rage', '愤怒 720（七档「高」）→ 暴怒');

    const sadHigh = deriveInnerMood(innerSnap({ sad: 800, now }), { now });
    ok(sadHigh.mood === 'sad' && sadHigh.expression === 'aggrieved', '悲伤 高 → 难过/委屈巴巴');
    const sadTop = deriveInnerMood(innerSnap({ sad: 950, now }), { now });
    ok(sadTop.mood === 'sad' && sadTop.expression === 'cry', '悲伤 超级高 → 大哭');
    const fearHigh = deriveInnerMood(innerSnap({ fear: 800, now }), { now });
    ok(fearHigh.mood === 'fearful' && fearHigh.expression === 'sweat' && fearHigh.reactions.pat === 'startle', '恐惧 高 → 不安/冒汗、被碰易惊');
    const fearTop = deriveInnerMood(innerSnap({ fear: 950, now }), { now });
    ok(fearTop.mood === 'fearful' && fearTop.expression === 'faint', '恐惧 超级高 → 吓晕');

    const loveHigh = deriveInnerMood(innerSnap({ love: 6, now }), { now });
    ok(loveHigh.mood === 'affectionate' && loveHigh.expression === 'blush' && loveHigh.action === 'shy', '热爱 高 → 亲近/脸红/害羞动作');
    const bothHigh = deriveInnerMood(innerSnap({ love: 6, curiosity: 6, now }), { now });
    ok(bothHigh.mood === 'affectionate' && bothHigh.expression === 'star', '热爱+好奇 高 → 星星眼');
    const curiousHigh = deriveInnerMood(innerSnap({ curiosity: 6, now }), { now });
    ok(curiousHigh.mood === 'curious' && curiousHigh.expression === 'question' && curiousHigh.approach === 'closer', '好奇 高 → 好奇/问号/更愿凑近');

    // 七档带阈值可配置（不是硬编码魔法数）
    const midHappy = innerSnap({ happy: 600, now });
    eq(deriveInnerMood(midHappy, { now }).expression, '', '默认 highBand=5：600 不触发');
    eq(deriveInnerMood(midHappy, { now, config: { highBand: 4 } }).expression, 'laugh', 'highBand=4 可让「较高」触发');
    const loveMid = innerSnap({ love: 4, now });
    eq(deriveInnerMood(loveMid, { now }).expression, 'blush', '默认 feelingHighBand=4：热爱 4（较高）算高');
    eq(deriveInnerMood(loveMid, { now, config: { feelingHighBand: 5 } }).expression, '', '把 feelingHighBand 调到 5 可关掉「较高」');
    ok(INNER_MOOD_DEFAULTS.highBand === 5 && INNER_MOOD_DEFAULTS.feelingHighBand === 4, '默认阈值导出可见（可审计/可单测）');

    // 越界/坏值：clamp 或默认，不抛
    let bad = null;
    try {
      bad = deriveInnerMood(innerSnap({ happy: 5000, anger: -100, sad: 'oops', fear: null, love: 'x', now }), { now });
    } catch (error) { bad = { threw: String(error) }; }
    ok(bad && !bad.threw && bad.available === true, '坏值/越界不抛');
    ok(bad.emotions.happiness.value === 1000 && bad.labels.happiness === '超级高', '5000 clamp 到 1000（超级高）');
    ok(bad.emotions.anger.value === 0 && bad.labels.anger === '极低', '-100 clamp 到 0（极低）');
    ok(bad.emotions.sadness.value === 300 && bad.emotions.fear.value === 300, '非数值回落默认 300');
    eq(typeof bad.expression, 'string', '坏值仍有字符串表情建议');

    // 缺数据 / 失败 / 垃圾 → available:false、平静、不抛
    const missing = deriveInnerMood(null, { now });
    ok(missing.available === false && missing.mood === 'calm' && missing.expression === '' && missing.code === 'PET_INNER_EMPTY', 'null → 平静兜底 + code');
    const refused = deriveInnerMood({ ok: false, code: 'NO_CHARACTER' }, { now });
    ok(refused.available === false && refused.code === 'NO_CHARACTER', 'ok:false 原样带 code（不报错风暴）');
    const garbage = deriveInnerMood({ ok: true, state: { garbage: 1 } }, { now });
    ok(garbage.available === false, '垃圾 state → 不可用');
    const throwy = deriveInnerMood({ get state() { throw new Error('boom'); } }, { now });
    ok(throwy.available === false && throwy.code === 'PET_INNER_READ', '意外读错（getter 抛错）→ 平静兜底 + PET_INNER_READ（不崩 tick）');

    // 换角色：characterId/Name 跟着快照走
    const other = deriveInnerMood(innerSnap({ happy: 800, characterId: 'c2', name: '另一个她', now }), { now });
    ok(other.characterId === 'c2' && other.characterName === '另一个她', '快照换了角色 → 派生跟着换人');

    // 约定临近：只看进行中规划的 dueAt/alarmAt 24h 内
    const planSoon = deriveInnerMood(innerSnap({ now, plans: [{ status: 'open', dueAt: iso(now + 2 * 3600 * 1000) }] }), { now });
    ok(planSoon.planDueSoon === true, '进行中规划 2 小时后到期 → planDueSoon');
    const planPast = deriveInnerMood(innerSnap({ now, plans: [{ status: 'open', dueAt: iso(now - 3600 * 1000) }] }), { now });
    eq(planPast.planDueSoon, false, '过期规划不算临近');
    const planDone = deriveInnerMood(innerSnap({ now, plans: [{ status: 'done', dueAt: iso(now + 3600 * 1000) }] }), { now });
    eq(planDone.planDueSoon, false, '已完成规划不算临近');
    const alarmSoon = deriveInnerMood(innerSnap({ now, plans: [{ status: 'doing', alarmAt: iso(now + 3600 * 1000) }] }), { now });
    eq(alarmSoon.planDueSoon, true, 'alarmAt 临近也算约定临近');
    const planFar = deriveInnerMood(innerSnap({ now, plans: [{ status: 'open', dueAt: iso(now + 3 * 24 * 3600 * 1000) }] }), { now });
    eq(planFar.planDueSoon, false, '3 天后到期不算临近');

    // 紧凑摘要 + 只读行为关掉
    const compact = innerForPetState(happyHigh);
    ok(compact.available === true && compact.mood === 'happy' && compact.expression === 'laugh'
      && compact.reactions.pat === 'happy' && compact.labels.happiness === happyHigh.labels.happiness, 'innerForPetState 保留只读心情/表现');
    ok(!('emotions' in compact) && !('feelings' in compact), '下发给桌宠的摘要不带情绪数值对象');
    const neutral = innerForPetState(null);
    ok(neutral.available === false && neutral.mood === 'calm' && neutral.expression === '' && neutral.reactions, 'innerForPetState(null) 回落平静');
    const dirty = innerForPetState({
      available: true, mood: 'evil', expression: 'rm -rf', talkBias: 'loud',
      reactions: { pat: 'menu', poke: 'angry', evil: 'happy' }, labels: { happiness: '<script>', anger: '高' },
    });
    ok(dirty.mood === 'calm' && dirty.expression === '' && dirty.talkBias === 'normal', '未知心情/表情/倾向回落');
    ok(!('pat' in dirty.reactions) && dirty.reactions.poke === 'angry' && !('evil' in dirty.reactions), '反应提示/键白名单');
    ok(!('happiness' in dirty.labels) && dirty.labels.anger === '高', '情绪标签只收七档文案');
    const off = withoutInnerBehavior(happyHigh);
    ok(off.available === true && off.mood === 'happy' && off.expression === '' && off.talkBias === 'normal' && Object.keys(off.reactions).length === 0, '关掉按心情表现只清行为提示、保留只读心情');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 3. pet-state / pet-api 的只读 inner 字段');
  {
    const settings = baseSettings();
    const now = new Date(2026, 5, 1, 12, 0, 0).getTime();
    const happy = deriveInnerMood(innerSnap({ happy: 900, now }), { now });
    const state = computePetState({ settings, now, inner: happy });
    ok(state.inner && state.inner.available === true && state.inner.mood === 'happy' && state.inner.expression === 'laugh', 'computePetState 真正使用 inner');
    const pub = publicPetState(state);
    ok(pub.inner && pub.inner.mood === 'happy' && pub.inner.labels.happiness === '超级高', 'publicPetState 带 inner（只读摘要）');
    const calmState = computePetState({ settings, now });
    ok(calmState.inner.available === false && calmState.inner.mood === 'calm', '没有 inner 时回退平静');
    ok(petStateNeedsPush(pub, state) === false, '同一心情不重复推');
    const angry = deriveInnerMood(innerSnap({ anger: 900, now }), { now });
    const angryPub = publicPetState(computePetState({ settings, now, inner: angry }));
    ok(petStateNeedsPush(pub, angryPub) === true, '心情/表情签名变了要推');

    // pet-api：setPetState 白名单收 inner；数值/未知字段不下发
    const apiDir = tempDir('genzai-s6-api-');
    const token = 'a'.repeat(48);
    const api = createPetApiService({
      chat: { token: () => token },
      stateDir: apiDir,
      currentDshUrl: () => 'http://127.0.0.1:1',
      pluginLog: () => {},
    });
    api.setPetState({
      phase: 'idle', mood: 'calm',
      inner: {
        available: true, mood: 'happy', expression: 'laugh', talkBias: 'more', approach: 'closer',
        reactions: { pat: 'happy', poke: 'menu' }, labels: { happiness: '高', anger: '<bad>' },
        signature: 'sig-1', planDueSoon: true, emotionValues: { happiness: 900 }, secret: 'x',
      },
      character: { id: 'c1', name: '小测' },
    });
    const snap = api.petState();
    ok(snap.inner.available === true && snap.inner.mood === 'happy' && snap.inner.expression === 'laugh', 'pet-api 保存只读 inner');
    ok(snap.inner.reactions.pat === 'happy' && !('poke' in snap.inner.reactions), 'pet-api 只收白名单反应提示');
    ok(snap.inner.labels.happiness === '高' && !('anger' in snap.inner.labels), 'pet-api 只收七档文案');
    const snapText = JSON.stringify(snap);
    ok(!snapText.includes('900') && !snapText.includes('emotionValues') && !snapText.includes('"secret"'), 'pet-api 不下发情绪数值/未知字段');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 4. 内心心情 → 自动表情指令（只读、降频、可关、失败不刷审计）');
  {
    const dir = tempDir('genzai-s6-mood-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings({
      quiet: { enabled: false, from: '23:00', to: '08:00' },
      talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    writeLive2dSkin(dir);
    let snapshot = innerSnap({ happy: 900, now: clock });
    const h = harness({ stateDir: dir, clock: () => clock, getInnerSnapshot: () => snapshot, backend: 'live2d' });
    h.brain.tick();
    const first = h.brain.pendingDirective();
    ok(first && first.kind === 'expression' && first.expression === 'laugh' && first.source === 'inner', '快乐高 → 自动下发 laugh 表情指令');
    h.brain.ackDirective(first.id);
    clock += 60 * 1000;
    h.brain.tick();
    ok(h.brain.pendingDirective() === null, '同一心情不重复演（不会每 2 秒换一次脸）');
    snapshot = innerSnap({ anger: 900, now: clock });
    clock += 11 * 60 * 1000;
    h.brain.tick();
    const second = h.brain.pendingDirective();
    ok(second && second.kind === 'expression' && second.expression === 'rage', '心情变了（11 分钟后）→ rage 表情指令');
    if (second) h.brain.ackDirective(second.id);

    // 关掉「按心情表现」：不再自动表情，但内心仍只读可见。
    writePetSettings(dir, baseSettings({
      quiet: { enabled: false, from: '23:00', to: '08:00' },
      talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
      autonomy: { enabled: true, morningGreeting: true, desktopSensing: true, sitReminder: true, drinkReminder: true, eyeReminder: true, lateNightReminder: true, rememberMoments: true, innerMood: false },
    }));
    snapshot = innerSnap({ sad: 900, now: clock });
    clock += 11 * 60 * 1000;
    h.brain.tick();
    ok(h.brain.pendingDirective() === null, 'autonomy.innerMood=false → 不再自动表情');
    const page = h.brain.stateForPage();
    ok(page.inner.available === true && page.inner.mood === 'sad' && page.inner.expression === '', '关掉行为后页面仍看到只读心情（表情提示清空）');
    ok(page.autonomy.innerMood === false, '状态卡带 innerMood 开关');

    // 无数据 / 抛错：不崩、不刷日志；不支持的皮肤：不反复刷审计。
    const noDir = tempDir('genzai-s6-mood-none-');
    writePetSettings(noDir, baseSettings({
      quiet: { enabled: false, from: '23:00', to: '08:00' },
      talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    let logs = 0;
    const h2 = harness({ stateDir: noDir, clock: () => clock, getInnerSnapshot: () => null, backend: 'frame', log: () => { logs += 1; } });
    for (let i = 0; i < 4; i += 1) { clock += 6000; h2.brain.tick(); }
    ok(h2.brain.pendingDirective() === null, '无 inner 数据 → 不发任何心情表情');
    const h3 = harness({
      stateDir: noDir, clock: () => clock, backend: 'frame',
      getInnerSnapshot: () => { throw new Error('inner service down'); },
    });
    h3.brain.tick();
    ok(h3.brain.stateForPage().inner.available === false, 'inner 读取抛错 → 平静兜底（不崩）');
    const auditFile = path.join(noDir, 'pet', 'audit.jsonl');
    const exprAudit = fs.existsSync(auditFile)
      ? fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean).filter((line) => {
        try { return JSON.parse(line).action === 'expression'; } catch { return false; }
      }).length
      : 0;
    ok(exprAudit <= 1, `无皮肤 frame 下心情表情失败不刷审计（expression 审计 ${exprAudit} 条）`);
    eq(logs, 0, '无 inner 数据连续 4 轮 tick 不刷日志（不报错风暴）');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 5. 互动事件：最小事件/批处理/去重/限流/换角色/隐私，不写 inner-state');
  {
    const dir = tempDir('genzai-s6-interact-');
    const charDir = tempDir('genzai-s6-char-');
    const victimFile = path.join(charDir, 'inner-state.json');
    fs.writeFileSync(victimFile, JSON.stringify({ sentinel: 'do-not-write', version: 4 }));
    const before = fs.readFileSync(victimFile, 'utf8');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir, baseSettings({
      quiet: { enabled: false, from: '23:00', to: '08:00' },
      talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const role = { id: 'c1', name: '小鲸鱼', dir: charDir };
    const chat = {
      emit: () => {},
      roleInfo: () => ({ ...role }),
      status: () => ({ chat: { lastUserAt: 0, lastAssistantAt: 0 } }),
      memoryCandidates: () => [],
    };
    const h = harness({ stateDir: dir, clock: () => clock, petChat: chat, backend: 'frame' });
    const pat = h.brain.noteInteraction('pat', { region: 'head', text: 'SECRET_PAT_TEXT_13800138000' });
    ok(pat.ok === true && pat.interaction === true && pat.queued === true, '摸头 → 记为互动事件（queued）');
    h.brain.noteInteraction('pat', { text: 'SECRET2' });
    h.brain.noteInteraction('pat');
    h.brain.noteInteraction('poke');
    ok(h.brain.stateForPage().interactions.pendingCount === 4, '4 次互动先攒成一批');
    h.brain.tick();
    ok(h.brain.stateForPage().state.phase === 'asking', '互动仍带短时 asking 相位');
    clock += 30 * 1000;
    h.brain.tick();
    ok(readConsoleInbox(charDir).items.length === 0, '互动后 30 秒还在攒（不每摸一次就投）');
    clock += 31 * 1000;
    h.brain.tick();
    const inbox1 = readConsoleInbox(charDir);
    ok(inbox1.items.length === 1, '静置 ≥60 秒 → 汇总成 1 条');
    const text1 = inbox1.items[0].text;
    ok(/摸头×3/.test(text1) && /戳了戳×1/.test(text1), '汇总含次数（摸头×3、戳了戳×1；同动作只计一次事件）');
    ok(/home_inner_state/.test(text1) && /不用回话/.test(text1), '事件说明这是互动、不是对话；由她自己决定是否更新');
    ok(!text1.includes('SECRET_PAT_TEXT') && !text1.includes('SECRET2') && !text1.includes('13800138000'), '事件不含互动 payload 正文/敏感数字');
    ok(fs.readFileSync(victimFile, 'utf8') === before, '桌宠互动不直接写 inner-state.json');
    ok(!/SECRET/.test(fs.readFileSync(path.join(dir, 'pet', 'audit.jsonl'), 'utf8')), '审计不含正文');
    const taken = takeConsoleMessages(charDir, { limit: 10, now: Date.now() });
    ok(taken.ok === true && taken.messages.length === 1 && taken.messages[0].text === text1, '主循环 wait 可消费（takeConsoleMessages）');
    ok(/^pet-interaction-/.test(inbox1.items[0].id), '事件 id 有固定前缀（便于主循环识别）');
    ok(h.brain.stateForPage().interactions.delivered === 1 && h.brain.stateForPage().interactions.pendingCount === 0, '投递后批清零、计数可见');

    // 冷却：10 分钟内再摸不再投；到点才再投；每小时最多 3 批。
    clock += 5 * 60 * 1000;
    h.brain.noteInteraction('tail');
    clock += 61 * 1000;
    h.brain.tick();
    eq(readConsoleInbox(charDir).items.filter((item) => !item.consumedAt).length, 0, '10 分钟冷却内不重复投递');
    clock += 9 * 60 * 1000; // 距上次投递 >10 分钟
    h.brain.tick();
    eq(readConsoleInbox(charDir).items.filter((item) => !item.consumedAt).length, 1, '冷却到了只投一次汇总');
    eq(h.brain.stateForPage().interactions.delivered, 2, '第 2 批已投');
    takeConsoleMessages(charDir, { limit: 10 });
    // 第 3 批
    h.brain.noteInteraction('hold');
    clock += 11 * 60 * 1000;
    h.brain.tick();
    eq(h.brain.stateForPage().interactions.delivered, 3, '第 3 批已投');
    takeConsoleMessages(charDir, { limit: 10 });
    // 第 4 批应被每小时 3 批限流挡住
    h.brain.noteInteraction('happy');
    clock += 11 * 60 * 1000;
    h.brain.tick();
    ok(h.brain.stateForPage().interactions.delivered === 3 && h.brain.stateForPage().interactions.pendingCount === 1, '每小时最多 3 批（第 4 批等待）');
    // 滚过去一小时 → 可再投
    clock += 60 * 60 * 1000;
    h.brain.tick();
    eq(h.brain.stateForPage().interactions.delivered, 4, '一小时后额度恢复可再投');

    // 主循环没在跑：先不投，等主循环 running 后再投
    const dir2 = tempDir('genzai-s6-interact2-');
    const charDir2 = tempDir('genzai-s6-char2-');
    let clock2 = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir2, baseSettings({
      quiet: { enabled: false, from: '23:00', to: '08:00' },
      talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const role2 = { id: 'c2', name: '小鲸鱼', dir: charDir2 };
    const chat2 = {
      emit: () => {}, roleInfo: () => ({ ...role2 }),
      status: () => ({ chat: {} }), memoryCandidates: () => [],
    };
    const sup2 = { ok: true, character: { id: 'c2', name: '小鲸鱼' }, main: { running: false, waiting: false }, work: {}, paint: {} };
    const h2 = harness({ stateDir: dir2, clock: () => clock2, petChat: chat2, supervisor: sup2, backend: 'frame' });
    h2.brain.noteInteraction('poke');
    clock2 += 61 * 1000;
    h2.brain.tick();
    ok(readConsoleInbox(charDir2).items.length === 0, '主循环没在跑 → 互动先留在内存，不堆收件箱');
    sup2.main.running = true;
    h2.brain.tick();
    eq(readConsoleInbox(charDir2).items.length, 1, '主循环起来后才投递');
    // 换角色：旧角色没投的互动不投给新角色
    const dir3 = tempDir('genzai-s6-interact3-');
    const charA = tempDir('genzai-s6-charA-');
    const charB = tempDir('genzai-s6-charB-');
    let clock3 = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(dir3, baseSettings({
      quiet: { enabled: false, from: '23:00', to: '08:00' },
      talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const roleSwitch = { id: 'cA', name: 'A', dir: charA };
    const chat3 = {
      emit: () => {}, roleInfo: () => ({ ...roleSwitch }),
      status: () => ({ chat: {} }), memoryCandidates: () => [],
    };
    const h3 = harness({ stateDir: dir3, clock: () => clock3, petChat: chat3, backend: 'frame' });
    h3.brain.noteInteraction('pat');
    roleSwitch.id = 'cB'; roleSwitch.name = 'B'; roleSwitch.dir = charB;
    clock3 += 61 * 1000;
    h3.brain.tick();
    ok(readConsoleInbox(charA).items.length === 0 && readConsoleInbox(charB).items.length === 0, '换角色：旧互动不投给新角色');
    ok(h3.brain.stateForPage().interactions.dropped >= 1, '换角色丢弃计数可见');

    // 未知动作不记录；别名归一；payload 里的 source 等不影响
    ok(h3.brain.noteInteraction('revoke').ok === false && h3.brain.noteInteraction('menu').interaction === false, '未知/非互动动作不入队');
    eq(normalizeInteractionAction('wheel'), 'happy', 'wheel 归一成 happy（滚轮）');
    eq(normalizeInteractionAction('patted'), 'pat', '旧别名 patted → pat');
    eq(normalizeInteractionAction('total-garbage'), '', '未知动作归一成空');
    // 数据本身只含动作/次数，不含 region/正文
    const batch = createInteractionBatcher({ now: () => 1000 });
    batch.note('pat', { characterId: 'x', at: 1000 });
    const proposal = batch.due({ characterId: 'x', at: 1000 + INTERACTION_LIMITS.quietMs, canDeliver: true });
    ok(proposal && /摸头×1/.test(proposal.text) && !/head|SECRET/.test(proposal.text), '批处理器只产出动作标签+次数');
    ok(batch.commit(proposal) === true && batch.pendingCount() === 0, 'commit 后清批');
    ok(batch.due({ characterId: 'x', at: 1000 + INTERACTION_LIMITS.quietMs + 1, canDeliver: true }) === null, '空批不再投');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 6. 主动关心：默认能触发、守闸门/频率、单独可关');
  {
    // 9:00 起连续用电脑 100 分钟：久坐 50 / 护眼 70 / 喝水 90 都能出现（没被主动闲聊占满额度）
    const dir = tempDir('genzai-s6-care-');
    let clock = new Date(2026, 5, 1, 9, 0, 0).getTime();
    writePetSettings(dir, baseSettings());
    const h = harness({ stateDir: dir, clock: () => clock, idleMs: 1000, backend: 'frame' });
    const reasons = {};
    let directiveCount = 0;
    for (let minute = 0; minute <= 100; minute += 5) {
      clock = new Date(2026, 5, 1, 9, minute, 0).getTime();
      h.brain.tick();
      const reason = h.brain.stateForPage().autonomy.lastReason;
      if (reason && !(reason in reasons)) reasons[reason] = minute;
      const pending = h.brain.pendingDirective();
      if (pending) { directiveCount += 1; h.brain.ackDirective(pending.id); }
    }
    ok(reasons.sit >= 50 && reasons.sit <= 55, `久坐 ≥50 分钟才提醒（${reasons.sit} 分）`);
    ok(reasons.eyes >= 60 && reasons.eyes <= 75, `连续用电脑 ≥60 分钟 → 护眼（${reasons.eyes} 分）`);
    ok(reasons.drink >= 90 && reasons.drink <= 95, `连续用电脑 ≥90 分钟 → 喝水（${reasons.drink} 分）`);
    ok(directiveCount <= 5 && directiveCount >= 3, `一小时内主动开口有上限且关心真的出现（${directiveCount} 条）`);
    ok(h.brain.stateForPage().autonomy.lastDrinkAt > 0 && h.brain.stateForPage().autonomy.lastEyeAt > 0, '关心时间可见（页面）');

    // 关掉喝水/护眼/催睡：只剩久坐
    const dirOff = tempDir('genzai-s6-care-off-');
    let clockOff = new Date(2026, 5, 1, 9, 0, 0).getTime();
    writePetSettings(dirOff, baseSettings({
      autonomy: {
        enabled: true, morningGreeting: true, desktopSensing: true, sitReminder: true,
        drinkReminder: false, eyeReminder: false, lateNightReminder: false, rememberMoments: true, innerMood: true,
      },
    }));
    const hOff = harness({ stateDir: dirOff, clock: () => clockOff, idleMs: 1000, backend: 'frame' });
    const offReasons = {};
    for (let minute = 0; minute <= 100; minute += 5) {
      clockOff = new Date(2026, 5, 1, 9, minute, 0).getTime();
      hOff.brain.tick();
      const reason = hOff.brain.stateForPage().autonomy.lastReason;
      if (reason && !(reason in offReasons)) offReasons[reason] = minute;
      const pending = hOff.brain.pendingDirective();
      if (pending) hOff.brain.ackDirective(pending.id);
    }
    ok(offReasons.sit >= 50 && !('eyes' in offReasons) && !('drink' in offReasons), '喝水/护眼单独关掉后不再出现（久坐仍在）');

    // 专注：一律不主动（连关心也不）
    const dirFocus = tempDir('genzai-s6-care-focus-');
    let clockFocus = new Date(2026, 5, 1, 9, 0, 0).getTime();
    writePetSettings(dirFocus, baseSettings());
    const focusDesktop = {
      stateForPage: () => ({ ok: true, focus: true, fullscreen: false, last: null }),
      desktopBriefSnapshot: () => ({ ok: false, code: 'PET_FOREGROUND_EMPTY' }),
    };
    const hFocus = harness({ stateDir: dirFocus, clock: () => clockFocus, idleMs: 1000, desktop: focusDesktop, backend: 'frame' });
    let focusDirectives = 0;
    for (let minute = 0; minute <= 100; minute += 5) {
      clockFocus = new Date(2026, 5, 1, 9, minute, 0).getTime();
      hFocus.brain.tick();
      const pending = hFocus.brain.pendingDirective();
      if (pending) { focusDirectives += 1; hFocus.brain.ackDirective(pending.id); }
    }
    eq(focusDirectives, 0, '专注时不主动关心（硬闸门）');

    // 工作/画画运行中：同样不主动
    const dirWork = tempDir('genzai-s6-care-work-');
    let clockWork = new Date(2026, 5, 1, 9, 0, 0).getTime();
    writePetSettings(dirWork, baseSettings());
    const workSup = {
      ok: true, character: { id: 'c1', name: '小鲸鱼' },
      main: { running: true, waiting: true }, work: { running: true }, paint: {},
    };
    const hWork = harness({ stateDir: dirWork, clock: () => clockWork, idleMs: 1000, supervisor: workSup, backend: 'frame' });
    let workDirectives = 0;
    for (let minute = 0; minute <= 100; minute += 5) {
      clockWork = new Date(2026, 5, 1, 9, minute, 0).getTime();
      hWork.brain.tick();
      const pending = hWork.brain.pendingDirective();
      if (pending) { workDirectives += 1; hWork.brain.ackDirective(pending.id); }
    }
    eq(workDirectives, 0, '工作/画画运行时不主动关心');

    // 离开（键鼠空闲 ≥5 分钟）：不主动搭话
    const dirAway = tempDir('genzai-s6-care-away-');
    let clockAway = new Date(2026, 5, 1, 7, 0, 0).getTime();
    writePetSettings(dirAway, baseSettings());
    const hAway = harness({ stateDir: dirAway, clock: () => clockAway, idleMs: 10 * 60 * 1000, backend: 'frame' });
    hAway.brain.tick();
    ok(hAway.brain.pendingDirective() === null, '离开（键鼠空闲 ≥5 分钟）不主动打扰');
    eq(hAway.brain.stateForPage().proactive.skipped, 'away', '跳过原因可见：away');

    // 深夜催睡：安静时段开始前 60 分钟内出现一次；安静时段内严格闭嘴
    const dirLate = tempDir('genzai-s6-care-late-');
    let clockLate = new Date(2026, 5, 1, 22, 30, 0).getTime();
    writePetSettings(dirLate, baseSettings({
      quiet: { enabled: true, from: '23:00', to: '08:00' },
      talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const hLate = harness({ stateDir: dirLate, clock: () => clockLate, idleMs: 1000, backend: 'frame' });
    hLate.brain.tick();
    ok(hLate.brain.stateForPage().autonomy.lastReason === 'lateNight', '22:30（23:00 安静前 30 分钟）→ 催睡提醒');
    const latePending = hLate.brain.pendingDirective();
    if (latePending) hLate.brain.ackDirective(latePending.id);
    clockLate = new Date(2026, 5, 1, 22, 55, 0).getTime();
    hLate.brain.tick();
    const afterLate = hLate.brain.pendingDirective();
    ok(!afterLate || afterLate.kind !== 'say' || hLate.brain.stateForPage().autonomy.lastReason !== 'lateNight' || hLate.brain.stateForPage().autonomy.lateNightDay !== '',
      '同一天只催睡一次');
    const dirQuiet = tempDir('genzai-s6-care-quiet-');
    const quietClock = new Date(2026, 5, 1, 23, 30, 0).getTime();
    writePetSettings(dirQuiet, baseSettings({
      quiet: { enabled: true, from: '23:00', to: '08:00' },
      talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const hQuiet = harness({ stateDir: dirQuiet, clock: () => quietClock, idleMs: 1000, backend: 'frame' });
    hQuiet.brain.tick();
    ok(hQuiet.brain.pendingDirective() === null, '23:30 安静时段内不催睡（沿用 quiet 闸门）');
    const dirQuietOff = tempDir('genzai-s6-care-quietoff-');
    const quietOffClock = new Date(2026, 5, 1, 23, 30, 0).getTime();
    writePetSettings(dirQuietOff, baseSettings({
      quiet: { enabled: false, from: '23:00', to: '08:00' },
      talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const hQuietOff = harness({ stateDir: dirQuietOff, clock: () => quietOffClock, idleMs: 1000, backend: 'frame' });
    hQuietOff.brain.tick();
    ok(hQuietOff.brain.stateForPage().autonomy.lastReason === 'lateNight', '安静时段关掉时，23:30 仍会催睡');
    ok(lateNightDue({ quiet: { enabled: true, from: '23:00' } }, new Date(2026, 5, 1, 22, 30).getTime()).due === true, 'lateNightDue：22:30 在安静前窗口');
    ok(lateNightDue({ quiet: { enabled: true, from: '23:00' } }, new Date(2026, 5, 1, 21, 30).getTime()).due === false, 'lateNightDue：21:30 还早');
    ok(lateNightDue({ quiet: { enabled: false } }, new Date(2026, 5, 1, 23, 30).getTime()).due === true, 'lateNightDue：安静关时 23:30 算深夜');

    // 烦闷（愤怒高）时：不主动闲聊，但健康关心仍可出现；频率规则不破
    const dirMood = tempDir('genzai-s6-care-mood-');
    let clockMood = new Date(2026, 5, 1, 7, 0, 0).getTime();
    writePetSettings(dirMood, baseSettings());
    const angrySnap = innerSnap({ anger: 900, now: clockMood });
    const hMood = harness({ stateDir: dirMood, clock: () => clockMood, idleMs: 1000, getInnerSnapshot: () => angrySnap, backend: 'frame' });
    hMood.brain.tick();
    ok(hMood.brain.stateForPage().proactive.skipped === 'mood', '愤怒高 → 少主动搭话（跳过原因 mood）');
    ok(hMood.brain.pendingDirective() === null, '愤怒高时早上不硬搭话');
    let sitWhileAngry = false;
    for (let minute = 5; minute <= 55; minute += 5) {
      clockMood = new Date(2026, 5, 1, 7, minute, 0).getTime();
      hMood.brain.tick();
      if (hMood.brain.stateForPage().autonomy.lastReason === 'sit') sitWhileAngry = true;
      const pending = hMood.brain.pendingDirective();
      if (pending) hMood.brain.ackDirective(pending.id);
    }
    ok(sitWhileAngry, '心情差不闲聊，但久坐关心仍会按时出现（关心不被 mood 抑制）');
    ok(COMPANION_DEFAULTS.drinkAfterMs === 90 * 60 * 1000 && COMPANION_DEFAULTS.eyeAfterMs === 60 * 60 * 1000, '关心阈值常量可读（喝水 90 / 护眼 60 分钟）');

    // settings.companion 的节奏真的生效（喝水 30 分钟；其余关心/闲聊关掉以免干扰）
    const dirCustom = tempDir('genzai-s6-care-custom-');
    let clockCustom = new Date(2026, 5, 1, 9, 0, 0).getTime();
    writePetSettings(dirCustom, baseSettings({
      autonomy: {
        enabled: true, morningGreeting: false, desktopSensing: false, sitReminder: false,
        drinkReminder: true, eyeReminder: false, lateNightReminder: false, rememberMoments: false, innerMood: true,
      },
      companion: { drinkAfterMinutes: 30, careRepeatMinutes: 15 },
    }));
    const hCustom = harness({ stateDir: dirCustom, clock: () => clockCustom, idleMs: 1000, backend: 'frame' });
    let drinkAt = 0;
    for (let minute = 0; minute <= 45; minute += 5) {
      clockCustom = new Date(2026, 5, 1, 9, minute, 0).getTime();
      hCustom.brain.tick();
      if (!drinkAt && hCustom.brain.stateForPage().autonomy.lastReason === 'drink') drinkAt = minute;
      const pending = hCustom.brain.pendingDirective();
      if (pending) hCustom.brain.ackDirective(pending.id);
    }
    ok(drinkAt >= 30 && drinkAt <= 40, `companion.drinkAfterMinutes=30 真的提前到 30 分钟触发（${drinkAt} 分）`);
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 7. 记得你们的事：真实候选、有依据、可关、不编造、隐私过滤');
  {
    // 7.1 pet-chat 候选：来自桌宠聊天历史 + key=pet 四层记忆；敏感内容不念。
    const chatStateDir = tempDir('genzai-s6-chatstate-');
    const historyDir = path.join(chatStateDir, 'pet', 'chat');
    fs.mkdirSync(historyDir, { recursive: true });
    const nowMs = Date.now();
    fs.writeFileSync(path.join(historyDir, `history-${CHAR_ID}.json`), JSON.stringify({
      version: 1,
      characterId: CHAR_ID,
      messages: [
        { id: 'u-good', role: 'user', text: '周末一起去看海吧', modality: 'text', at: nowMs - 5000 },
        { id: 'a-1', role: 'assistant', text: '好呀，我记着。', modality: 'text', at: nowMs - 4000 },
        { id: 'u-secret', role: 'user', text: '我的手机号是13800138000', modality: 'text', at: nowMs - 3000 },
        { id: 'u-short', role: 'user', text: '在吗', modality: 'text', at: nowMs - 2000 },
      ],
      lastUserAt: nowMs - 2000, lastAssistantAt: nowMs - 4000, lastProactiveAt: 0,
    }));
    appendShortTerm(CHAR_DIR, {
      at: nowMs - 6000, key: 'pet', kind: 'pet', source: 'inbound', speaker: '主人',
      text: '你答应我今晚早点睡', isOwner: true,
    });
    appendLongTerm(CHAR_DIR, {
      at: iso(nowMs - 8000), title: '看海', review: '那天你带我去看了海', scope: 'pet', tags: ['约定'],
    });
    const chatService = createPetChatService({ ctx: { get: () => undefined }, stateDir: chatStateDir, pluginLog: () => {} });
    const candidates = chatService.memoryCandidates({ limit: 20, now: nowMs });
    ok(Array.isArray(candidates) && candidates.length >= 3, `真实候选来自聊天历史/四层记忆（${candidates.length} 条）`);
    ok(candidates.some((item) => /周末一起去看海吧/.test(item.text)), '候选含桌宠聊天历史里的真实发言');
    ok(candidates.some((item) => /今晚早点睡/.test(item.text)), '候选含 key=pet 的短时记忆');
    ok(candidates.some((item) => /带我去看了海/.test(item.text)), '候选含 key=pet 的长时记忆');
    ok(!candidates.some((item) => item.text.includes('13800138000')), '候选过隐私规则：手机号不提');
    ok(!candidates.some((item) => item.kind === 'chat' && item.text === '好呀，我记着。'), '不把她的回复当主人说过的话');
    ok(candidates.every((item) => typeof item.id === 'string' && item.id.length > 0 && typeof item.text === 'string' && item.text.length <= 60), '候选有稳定 id 且只回短片段');
    // 没有记忆 → 空；没有 key=pet 权限的长期记忆不读
    const otherCharDir = path.join(dataHome, 'characters', 'char-other');
    fs.mkdirSync(otherCharDir, { recursive: true });
    appendLongTerm(otherCharDir, {
      at: iso(nowMs - 8000), title: '别的角色', review: '这是别的角色的事', scope: 'private:123456', tags: [],
    });
    const switchedCur = path.join(dataHome, 'characters', 'current.json');
    const originalCur = fs.readFileSync(switchedCur, 'utf8');
    fs.writeFileSync(switchedCur, JSON.stringify({ id: 'char-other', name: '别的', dir: otherCharDir }));
    const otherCandidates = chatService.memoryCandidates({ limit: 20, now: nowMs });
    ok(otherCandidates.length === 0, '换到没有 pet 记忆的角色 → 候选为空（不串人）');
    fs.writeFileSync(switchedCur, originalCur);

    // 7.2 挑选：跳过已提过/敏感/太短；无候选不编
    const picked = pickMemoryCandidate([
      { id: 'm1', kind: 'chat', text: '我的手机号是13800138000' },
      { id: 'm2', kind: 'chat', text: '在吗' },
      { id: 'm3', kind: 'chat', text: '周末一起去看海吧' },
    ], { mentioned: new Set(), now: nowMs });
    ok(picked && picked.id === 'm3' && /周末一起去看海吧/.test(picked.text), '挑选跳过敏感/太短，选到有依据的那条');
    eq(pickMemoryCandidate([{ id: 'm3', kind: 'chat', text: '周末一起去看海吧' }], { mentioned: new Set(['m3']), now: nowMs }), null, '提过的同一条不再提');
    eq(pickMemoryCandidate([], { now: nowMs }), null, '无候选 → null（不编造）');
    eq(pickMemoryCandidate([{ id: 'm4', kind: 'chat', text: '这是我的密码是abcd1234' }], { now: nowMs }), null, '私密话题候选被过滤');
    ok(COMPANION_DEFAULTS.rememberMinChars >= 4 && COMPANION_DEFAULTS.rememberMaxPerDay === 2, '记得事的最小长度/每日上限可审计');

    // 7.3 大脑：久未互动 + 真实候选 → 模板里出现真实片段；可关、无候选不提
    const remDir = tempDir('genzai-s6-remember-');
    const remCharDir = tempDir('genzai-s6-remchar-');
    let clock = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(remDir, baseSettings({
      talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const role = { id: 'c1', name: '小鲸鱼', dir: remCharDir };
    const baseChat = {
      emit: () => {},
      roleInfo: () => ({ ...role }),
      status: () => ({ chat: { lastUserAt: clock - 3 * 3600 * 1000, lastAssistantAt: clock - 3 * 3600 * 1000 } }),
      memoryCandidates: () => [{ id: 'm-1', kind: 'chat', text: '周末一起去看海吧', at: clock - 3 * 3600 * 1000 }],
    };
    const h = harness({ stateDir: remDir, clock: () => clock, petChat: baseChat, backend: 'frame' });
    h.brain.tick();
    const rem = h.brain.pendingDirective();
    ok(rem && rem.kind === 'say' && /周末一起去看海吧/.test(rem.text), '久未互动 3 小时 + 有真实记忆 → 提起「周末一起去看海吧」');
    ok(!/密码|手机号/.test(rem ? rem.text : ''), '提起的话里不夹带敏感信息');
    ok(h.brain.stateForPage().autonomy.lastReason === 'remember' && h.brain.stateForPage().autonomy.rememberCount === 1, '记得事有状态/计数（可审计）');
    if (rem) h.brain.ackDirective(rem.id);
    // 3 小时内不重复
    clock += 10 * 60 * 1000;
    h.brain.tick();
    ok(h.brain.pendingDirective() === null || !/周末一起去看海吧/.test(h.brain.pendingDirective().text || ''), '3 小时冷却内不再提同一件事');

    // 没有候选：不编造任何「我记得」句
    const remDirNone = tempDir('genzai-s6-remember-none-');
    let clockNone = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(remDirNone, baseSettings({
      talk: { proactive: false, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const chatNone = { ...baseChat, memoryCandidates: () => [] };
    const hNone = harness({ stateDir: remDirNone, clock: () => clockNone, petChat: chatNone, backend: 'frame' });
    hNone.brain.tick();
    ok(hNone.brain.pendingDirective() === null, '没有真实记忆 → 绝不编造提起');
    ok(hNone.brain.stateForPage().autonomy.rememberCount === 0, '无记忆时计数为 0');

    // 可关
    const remDirOff = tempDir('genzai-s6-remember-off-');
    let clockOff = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(remDirOff, baseSettings({
      talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
      autonomy: { enabled: true, morningGreeting: true, desktopSensing: true, sitReminder: true, drinkReminder: true, eyeReminder: true, lateNightReminder: true, rememberMoments: false, innerMood: true },
    }));
    const hOff = harness({ stateDir: remDirOff, clock: () => clockOff, petChat: { ...baseChat, status: () => ({ chat: { lastUserAt: clockOff - 3 * 3600 * 1000 } }) }, backend: 'frame' });
    hOff.brain.tick();
    const offDirective = hOff.brain.pendingDirective();
    ok(!offDirective || !/周末一起去看海吧/.test(offDirective.text || ''), 'autonomy.rememberMoments=false → 不提你们的事');
    ok(hOff.brain.stateForPage().autonomy.rememberCount === 0, '关掉后计数为 0');

    // 互动太近（刚聊过）且心情不低落/无约定：不找话头
    const remDirRecent = tempDir('genzai-s6-remember-recent-');
    let clockRecent = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(remDirRecent, baseSettings({
      talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const chatRecent = { ...baseChat, status: () => ({ chat: { lastUserAt: clockRecent - 60 * 1000, lastAssistantAt: clockRecent - 60 * 1000 } }) };
    const hRecent = harness({ stateDir: remDirRecent, clock: () => clockRecent, petChat: chatRecent, backend: 'frame' });
    hRecent.brain.tick();
    const recentDirective = hRecent.brain.pendingDirective();
    ok(hRecent.brain.stateForPage().autonomy.lastReason !== 'remember' && !/周末一起去看海吧/.test(recentDirective?.text || ''), '刚聊过（1 分钟内）不突然翻旧事');
    // 情绪低落（悲伤高）→ 可作为由头提起（仍必须真实候选）
    const sadSnap = innerSnap({ sad: 900, now: clockRecent });
    const hSad = harness({
      stateDir: remDirRecent, clock: () => clockRecent, petChat: { ...baseChat, status: () => ({ chat: { lastUserAt: clockRecent - 60 * 1000, lastAssistantAt: clockRecent - 60 * 1000 } }) },
      getInnerSnapshot: () => sadSnap, backend: 'frame',
    });
    hSad.brain.tick();
    const sadDirective = hSad.brain.pendingDirective();
    ok(sadDirective && sadDirective.kind === 'say' && /周末一起去看海吧/.test(sadDirective.text || ''), '情绪低落时可用真实记忆轻轻提起');

    // 约定临近（规划 dueAt 2 小时内）也可以作为由头（候选仍来自真实聊天）
    const remDirPlan = tempDir('genzai-s6-remember-plan-');
    let clockPlan = new Date(2026, 5, 1, 12, 0, 0).getTime();
    writePetSettings(remDirPlan, baseSettings({
      talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
    }));
    const planSnap = innerSnap({ now: clockPlan, plans: [{ status: 'open', dueAt: iso(clockPlan + 2 * 3600 * 1000) }] });
    const hPlan = harness({
      stateDir: remDirPlan, clock: () => clockPlan,
      petChat: { ...baseChat, status: () => ({ chat: { lastUserAt: clockPlan - 60 * 1000 } }) },
      getInnerSnapshot: () => planSnap, backend: 'frame',
    });
    hPlan.brain.tick();
    const planDirective = hPlan.brain.pendingDirective();
    ok(planDirective && /周末一起去看海吧/.test(planDirective.text || ''), '约定临近 + 真实记忆 → 提起（不编新事）');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 8. 心情 → 反应改写（pet-app 纯函数/接线）与页面/菜单/文档契约');
  {
    ok(typeof gesture.applyReactionMood === 'function', 'gesture.js 导出 applyReactionMood（renderer/测试共用）');
    eq(gesture.applyReactionMood('pat', { pat: 'angry' }), 'angry', '摸头在愤怒高 → angry');
    eq(gesture.applyReactionMood('poke', { poke: 'startle' }), 'startle', '戳在恐惧高 → startle');
    eq(gesture.applyReactionMood('pat', { pat: 'menu' }), 'pat', '非白名单目标不改写');
    eq(gesture.applyReactionMood('wheel', { pat: 'angry' }), 'wheel', '没有提示的反应保持原样');
    eq(gesture.applyReactionMood('pat', null), 'pat', '无心情提示保持原样');
    eq(gesture.applyReactionMood('pat', 'evil'), 'pat', '坏提示保持原样');
    const characterJs = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'character.js'), 'utf8');
    const mainJs = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'main.js'), 'utf8');
    const preloadJs = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'preload.cjs'), 'utf8');
    ok(/applyReactionMood/.test(characterJs) && /innerMood/.test(characterJs), 'character.js 按心情提示改反应');
    ok(/sanitizeInnerMood/.test(mainJs) && /petState\.inner/.test(mainJs) && /pet:mood/.test(mainJs), 'pet-app main 只把 petState.inner 脱敏后发给 renderer');
    ok(/onMood/.test(preloadJs) && /innerMood/.test(mainJs), 'preload 暴露 onMood；配置重发带 innerMood');
    const menuJs = fs.readFileSync(path.join(PLUGIN, 'pet-app', 'src', 'renderer', 'menu.js'), 'utf8');
    ok(/主动关心/.test(menuJs) && /记得你们的事/.test(menuJs) && /按心情表现/.test(menuJs), '菜单露出：主动关心/记得你们的事/按心情表现');
    ok(/nested\('companion'/.test(menuJs) && /settings\.json 的 companion 段/.test(menuJs), '菜单展示 companion 节奏（只读，来自设置真源）');
    const pageJs = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8');
    ok(/drinkReminder/.test(pageJs) && /eyeReminder/.test(pageJs) && /lateNightReminder/.test(pageJs), '页面露出喝水/护眼/催睡开关');
    ok(/rememberMoments/.test(pageJs) && /innerMood/.test(pageJs), '页面露出记得事/按心情表现开关');
    // P79-S3：页面里的 companion 节奏说明改成「关心节奏」，真源仍是 settings.companion（只读）。
    ok(/companionSettings/.test(pageJs) && /关心节奏/.test(pageJs), '页面展示 companion 节奏（只读，来自设置真源）');
    ok(/内心：/.test(pageJs) && /数值只由 ta 自己更新（让 ta 自己更新心情）/.test(pageJs), '页面显示只读内心并写明数值只由角色更新');
    const linesJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-lines.js'), 'utf8');
    ok(/autonomy\.remember/.test(linesJs) || /remember: Object\.freeze/.test(linesJs), '台词模板含 remember 组');
    ok(/lateNight: Object\.freeze/.test(linesJs) && /drink: Object\.freeze/.test(linesJs) && /eyes: Object\.freeze/.test(linesJs), '台词模板含喝水/护眼/催睡组');
    ok(/\{memory\}/.test(linesJs), '模板支持 {memory} 只填真实记忆片段');
    const brainJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-brain.js'), 'utf8');
    ok(/getInnerSnapshot/.test(brainJs) && /appendConsoleMessage/.test(brainJs), 'brain 读取 inner 快照并把互动投到 console-inbox');
    ok(!/set-emotion|set-feeling/.test(brainJs) && !/innerStateService\.action/.test(brainJs), 'brain 不调用 set-emotion/set-feeling/action（不写数值）');
    const indexJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'index.js'), 'utf8');
    ok(/innerStateService\.snapshot\(current\.id\)/.test(indexJs), 'index 用现有 innerStateService.snapshot(运行身份) 作为只读真源');
    const petApiJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-api.js'), 'utf8');
    ok(/noteInteraction/.test(petApiJs) && /innerForPetState/.test(petApiJs), 'pet-api /action 走 noteInteraction；状态收 inner 白名单');
  }

  // ────────────────────────────────────────────────────────────────────────
  console.log('## 9. 文档指针（防止第 25 题再漏）');
  {
    const cap = fs.readFileSync(path.join(ROOT, 'docs', 'CAPABILITY-MAP.md'), 'utf8');
    ok(/inner-state/.test(cap) && /数值只由角色/.test(cap), 'CAPABILITY-MAP 写明：桌宠情绪表现读取现有 inner-state，数值只由角色更新');
    const agents = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
    ok(/inner-state/.test(agents) && /数值只由角色/.test(agents), 'AGENTS.md 开工必读含同一条（防再漏）');
    const homeDoc = fs.readFileSync(path.join(ROOT, 'docs', 'CHARACTER-HOME.md'), 'utf8');
    ok(/桌宠/.test(homeDoc) && /snapshot/.test(homeDoc) && /数值只由角色/.test(homeDoc), 'CHARACTER-HOME 内心活动注明桌宠只读接入');
    const petDoc = fs.readFileSync(path.join(ROOT, 'docs', 'PET.md'), 'utf8');
    ok(/P71-S6/.test(petDoc) && /记得你们的事/.test(petDoc), 'PET.md 加 P71-S6 节（行为/开关/验证）');
  }
} finally {
  // 只删本次测试自己创建的 os.tmpdir/genzai-* 临时目录（逐个断言前缀）。
  for (const dir of dirs) {
    if (dir && dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
}

if (failures) {
  console.error(`\n❌ test-pet-s6 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-s6 通过');
