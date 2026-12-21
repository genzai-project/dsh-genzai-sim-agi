/**
 * @file lib/pet-lines.js
 * @role P66-S6/R20：桌宠台词模板（纯逻辑；不调模型、不读文件）。
 * @exports DEFAULT_PET_LINES, LINE_KEYS, PHASE_LINE_KEYS, REACTION_LINE_KEYS, normalizeLinesDoc, linesFor, renderLine,
 *          pickLine, createLinePicker, phaseAction, PEEK_SEQUENCE, LINE_LIMITS
 * @depends ./pet-state.js（相位/动作映射同一份）
 * @note 分工：模板只在状态变化/点击/兜底时用；聊天才调 pet-chat（模型）。
 *       同一句 30 秒内不重复；随机可 seed；变量只认 {name}/{work}/{memory}/{what}，不跑任意表达式。
 * @ai 台词要角色口吻、≤60 字、不助手腔；新增相位先看 docs/PET.md §相位。
 */
import { PET_PHASES, PHASE_ACTIONS, PEEK_SEQUENCE } from './pet-state.js';

export { phaseAction, PEEK_SEQUENCE } from './pet-state.js';

export const LINE_LIMITS = Object.freeze({
  maxLineChars: 60,
  maxLinesPerKey: 5,
  repeatMs: 30000,
});

/** 可编辑的台词分组：9 相位 + 交互事件 + 反应 + 兜底。 */
export const PHASE_LINE_KEYS = Object.freeze([...PET_PHASES, 'peek']);
export const EVENT_LINE_KEYS = Object.freeze(['click', 'pat', 'drag', 'shot', 'caught']);
/** P67-S2：手势反应用台词组（右键/撤销也各有一组，方便 S6 复用）。 */
export const REACTION_LINE_KEYS = Object.freeze([
  'pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'startle', 'happy', 'angry', 'shy', 'right', 'revoke',
]);
/** P67-S4：主循环长任务头顶气泡（只文字/相位，不带标题/正文）。 */
export const STATUS_BUBBLE_KEYS = Object.freeze(['thinking', 'tool', 'waiting', 'done', 'failed']);
/**
 * P67-S4：自主开口（时间感/桌面感/久坐/深夜），仍受主动额度与安静互锁。
 * P71-S6：加喝水/护眼/深夜催睡/记得你们的事（全部走模板，不调模型；{memory} 来自真实记忆）。
 */
export const AUTONOMY_LINE_KEYS = Object.freeze(['morning', 'late', 'sit', 'game', 'video', 'chat', 'idle', 'drink', 'eyes', 'lateNight', 'remember', 'lifeReturn']);
export const LINE_KEYS = Object.freeze([
  ...PHASE_LINE_KEYS, ...EVENT_LINE_KEYS, ...REACTION_LINE_KEYS,
  ...STATUS_BUBBLE_KEYS.map((key) => `status.${key}`),
  ...AUTONOMY_LINE_KEYS.map((key) => `autonomy.${key}`),
  'chatFallback', 'quiet',
]);

/**
 * 默认台词（内置；页面可读、可恢复默认）。每相位 2–4 句，≤60 字，第一人称、短句。
 * 变量：{name}=角色名；{work}=当前在做的事（例如“在弄这个”）。
 */
export const DEFAULT_PET_LINES = Object.freeze({
  version: 1,
  phases: Object.freeze({
    thinking: Object.freeze(['想一下…', '嗯……让我想想。', '脑子转一圈。']),
    tool: Object.freeze(['在弄这个。', '手上这点活快好了。', '别催，正顺手。']),
    waiting: Object.freeze(['我等你。', '慢慢来，不急。', '你先忙，我在。']),
    asking: Object.freeze(['在呢。', '叫我？', '你说，我听着。']),
    helper: Object.freeze(['交给我。', '我来做。', '这个我会。']),
    queued: Object.freeze(['排队中…', '前面还有一件。', '轮到我还要一会儿。']),
    done: Object.freeze(['好了。', '搞定了。', '收工。']),
    failed: Object.freeze(['出错了…', '这个不行。', '卡住了，我看看。']),
    idle: Object.freeze(['……', '嗯。', '今天也安安静静的。']),
    peek: Object.freeze(['咦，桌上多了个东西。', '偷偷看一眼。', '你放了什么呀？']),
  }),
  events: Object.freeze({
    click: Object.freeze(['干嘛呀。', '戳我？', '在呢在呢。']),
    pat: Object.freeze(['唔…舒服。', '再摸一下。', '头要秃啦。']),
    drag: Object.freeze(['放我下来。', '要搬去哪？', '轻点轻点。']),
    shot: Object.freeze(['我看看…', '这是你的屏幕？', '嗯，看到了。']),
    caught: Object.freeze(['被发现了。', '我、我没偷看。', '装作在睡。']),
  }),
  /** P67-S2：按部位/手势分的反应台词（右键单击=right，授权撤销=revoke）。 */
  reactions: Object.freeze({
    pat: Object.freeze(['唔…再摸一下。', '头要秃啦。', '这样很舒服。']),
    poke: Object.freeze(['戳我干嘛。', '呀。', '再戳就生气了。']),
    tickle: Object.freeze(['哈哈…别挠。', '痒——', '脚底不行啦。']),
    tail: Object.freeze(['尾巴不能拽！', '呀，别抓那里。', '尾巴会炸毛的。']),
    hold: Object.freeze(['放我下来…', '要抱去哪？', '轻一点啦。']),
    dizzy: Object.freeze(['转…转晕了。', '别连点啦。', '眼前好多星星。']),
    startle: Object.freeze(['吓我一跳！', '呀！', '你干嘛突然出现。']),
    happy: Object.freeze(['今天也开心。', '嘿嘿。', '尾巴摇起来了。']),
    angry: Object.freeze(['哼。', '不跟你玩了。', '真的生气了。']),
    shy: Object.freeze(['别、别摸了…', '脸好热。', '再摸要躲起来了。']),
    right: Object.freeze(['嗯？', '叫我？', '有事吗？']),
    revoke: Object.freeze(['好，收回权限。', '不碰了。', '电脑权限已关。']),
  }),
  /** P67-S4：状态气泡（主循环长任务时头顶一行；默认开，页面可关）。 */
  status: Object.freeze({
    thinking: Object.freeze(['想一下…', '让我想想。', '脑子转一圈。']),
    tool: Object.freeze(['在弄这个。', '手上这点活快好了。', '马上好。']),
    waiting: Object.freeze(['等你。', '慢慢来。', '我在这里。']),
    done: Object.freeze(['好了。', '搞定了。']),
    failed: Object.freeze(['出错了…', '这个不行。', '我看看。']),
  }),
  /** P67-S4：自主开口（默认保守；只在主动开口打开且不忙/不安静时用）。 */
  autonomy: Object.freeze({
    morning: Object.freeze(['早呀。', '早上好，伸个懒腰。', '新的一天。']),
    late: Object.freeze(['这么晚啦。', '夜深了，轻声点。', '还不睡吗？']),
    sit: Object.freeze(['坐好久啦，起来动动。', '喝口水吧。', '肩膀该松一松了。']),
    game: Object.freeze(['玩得开心。', '这局怎么样？', '别太肝哦。']),
    video: Object.freeze(['在看什么呀。', '我陪你一会儿。', '这个好看吗？']),
    chat: Object.freeze(['聊着呢。', '我不打扰。', '慢慢聊。']),
    idle: Object.freeze(['……', '在呢。', '今天也安安静静。']),
    // P71-S6：主动关心（模板；不调模型）与「记得你们的事」（只有真实记忆才填 {memory}）。
    drink: Object.freeze(['喝口水吧，别等渴了才想起来。', '杯子空了吧？去倒点水。', '该喝水啦，就一口。']),
    eyes: Object.freeze(['看远处歇一会儿眼睛。', '盯太久啦，眨眨眼。', '抬头看看窗外，眼睛会舒服点。']),
    lateNight: Object.freeze(['快该睡了，别熬太晚。', '收拾一下，早点休息吧。', '夜深了，身体要紧。']),
    remember: Object.freeze(['之前你跟我说过：{memory}。', '我还记得——{memory}。', '突然想起来，你之前说过：{memory}。']),
    // P71-S7：你离开时她自己做过的事（只填真实下发过的动作，{what} ≤30 字；没做过就不说）。
    lifeReturn: Object.freeze(['刚才我自己{what}。', '你不在的时候，我{what}。', '我自己{what}，没吵你。']),
  }),
  chatFallback: Object.freeze(['我在呢。', '嗯，听见了。', '这个我一下子说不好。']),
  quiet: Object.freeze(['（安静中）', '……', '先不吵你。']),
});

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function clipLine(text) {
  const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim());
  if (chars.length <= LINE_LIMITS.maxLineChars) return chars.join('');
  return chars.slice(0, LINE_LIMITS.maxLineChars).join('');
}

/** 把任意输入归一成合法台词文档；缺的键回默认，多出的键忽略。 */
export function normalizeLinesDoc(raw = {}) {
  const src = asObject(raw);
  const phasesIn = asObject(src.phases);
  const eventsIn = asObject(src.events);
  const reactionsIn = asObject(src.reactions);
  const phases = {};
  for (const key of PHASE_LINE_KEYS) {
    const fallback = DEFAULT_PET_LINES.phases[key] || [];
    const list = Array.isArray(phasesIn[key]) ? phasesIn[key] : fallback;
    const clean = list.map(clipLine).filter(Boolean).slice(0, LINE_LIMITS.maxLinesPerKey);
    phases[key] = clean.length ? clean : [...fallback];
  }
  const events = {};
  for (const key of EVENT_LINE_KEYS) {
    const fallback = DEFAULT_PET_LINES.events[key] || [];
    const list = Array.isArray(eventsIn[key]) ? eventsIn[key] : fallback;
    const clean = list.map(clipLine).filter(Boolean).slice(0, LINE_LIMITS.maxLinesPerKey);
    events[key] = clean.length ? clean : [...fallback];
  }
  const reactions = {};
  for (const key of REACTION_LINE_KEYS) {
    const fallback = DEFAULT_PET_LINES.reactions[key] || [];
    const list = Array.isArray(reactionsIn[key]) ? reactionsIn[key] : fallback;
    const clean = list.map(clipLine).filter(Boolean).slice(0, LINE_LIMITS.maxLinesPerKey);
    reactions[key] = clean.length ? clean : [...fallback];
  }
  const statusIn = asObject(src.status);
  const status = {};
  for (const key of STATUS_BUBBLE_KEYS) {
    const fallback = DEFAULT_PET_LINES.status[key] || [];
    const list = Array.isArray(statusIn[key]) ? statusIn[key] : fallback;
    const clean = list.map(clipLine).filter(Boolean).slice(0, LINE_LIMITS.maxLinesPerKey);
    status[key] = clean.length ? clean : [...fallback];
  }
  const autonomyIn = asObject(src.autonomy);
  const autonomy = {};
  for (const key of AUTONOMY_LINE_KEYS) {
    const fallback = DEFAULT_PET_LINES.autonomy[key] || [];
    const list = Array.isArray(autonomyIn[key]) ? autonomyIn[key] : fallback;
    const clean = list.map(clipLine).filter(Boolean).slice(0, LINE_LIMITS.maxLinesPerKey);
    autonomy[key] = clean.length ? clean : [...fallback];
  }
  const chatFallback = (Array.isArray(src.chatFallback) ? src.chatFallback : DEFAULT_PET_LINES.chatFallback)
    .map(clipLine).filter(Boolean).slice(0, 8);
  const quiet = (Array.isArray(src.quiet) ? src.quiet : DEFAULT_PET_LINES.quiet)
    .map(clipLine).filter(Boolean).slice(0, LINE_LIMITS.maxLinesPerKey);
  return { version: 1, phases, events, reactions, status, autonomy, chatFallback, quiet };
}

/** 取某组台词；未知 key 返回 []。`status.thinking` / `autonomy.morning` 用点号取子组。 */
export function linesFor(doc, key) {
  const safe = normalizeLinesDoc(doc);
  const name = String(key ?? '');
  if (safe.phases[name]) return safe.phases[name];
  if (safe.events[name]) return safe.events[name];
  if (safe.reactions[name]) return safe.reactions[name];
  if (name.startsWith('status.')) return safe.status[name.slice('status.'.length)] || [];
  if (name.startsWith('autonomy.')) return safe.autonomy[name.slice('autonomy.'.length)] || [];
  if (name === 'chatFallback') return safe.chatFallback;
  if (name === 'quiet') return safe.quiet;
  return [];
}

/** 只替换 {name}/{work}/{memory}/{what}，不执行表达式、不读环境；只显示短片段、不换行。 */
export function renderLine(text, vars = {}) {
  const source = asObject(vars);
  const name = String(source.name ?? '我').slice(0, 24);
  const work = String(source.work ?? '这个').slice(0, 24);
  const memory = Array.from(String(source.memory ?? '').replace(/\s+/g, ' ').trim()).slice(0, 30).join('');
  const what = Array.from(String(source.what ?? '').replace(/\s+/g, ' ').trim()).slice(0, 30).join('');
  return String(text ?? '')
    .replace(/\{name\}/g, name)
    .replace(/\{work\}/g, work)
    .replace(/\{memory\}/g, memory)
    .replace(/\{what\}/g, what);
}

/** 可复现随机数（seed 相同 → 序列相同；和 phase-map 的随机算法同族）。 */
export function createRandom(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 从一组台词里挑一句（可复现）。 */
export function pickLine(doc, key, options = {}) {
  const opts = asObject(options);
  const list = linesFor(doc, key);
  if (!list.length) return '';
  const randomState = opts.randomState && typeof opts.randomState === 'object' ? opts.randomState : null;
  const random = typeof opts.random === 'function'
    ? opts.random
    : (randomState && typeof randomState.random === 'function' ? randomState.random : createRandom(opts.seed));
  const index = Math.floor(random() * list.length) % list.length;
  return renderLine(list[index], { name: opts.name, work: opts.work, memory: opts.memory, what: opts.what });
}

/**
 * 带“同一句 30 秒不重复”的台词选择器。
 * 返回 {pick(key,{name,work,at}), stats(), reset()}；picker 只存内存。
 */
export function createLinePicker({ doc = DEFAULT_PET_LINES, seed = 0, now = () => Date.now(), repeatMs = LINE_LIMITS.repeatMs } = {}) {
  const random = createRandom(seed);
  const clock = typeof now === 'function' ? now : () => Date.now();
  const limit = Math.max(0, Number(repeatMs) || 0);
  let current = normalizeLinesDoc(doc);
  const lastAt = new Map();
  const lastText = new Map();
  const stats = { picks: 0, repeats: 0 };

  function pick(key, options = {}) {
    const opts = asObject(options);
    const at = Number.isFinite(Number(opts.at)) ? Number(opts.at) : clock();
    const list = linesFor(current, key);
    if (!list.length) return '';
    const previous = lastText.get(key) || '';
    const since = at - (lastAt.get(key) || -Infinity);
    let candidates = list;
    if (since < limit) {
      candidates = list.filter((line) => line !== previous);
      if (!candidates.length) { candidates = list; stats.repeats += 1; }
    }
    const index = Math.floor(random() * candidates.length) % candidates.length;
    const line = candidates[index];
    lastAt.set(key, at);
    lastText.set(key, line);
    stats.picks += 1;
    return renderLine(line, { name: opts.name, work: opts.work, memory: opts.memory, what: opts.what });
  }

  return {
    pick,
    getDoc: () => normalizeLinesDoc(current),
    setDoc: (next) => { current = normalizeLinesDoc(next); lastAt.clear(); lastText.clear(); return normalizeLinesDoc(current); },
    getStats: () => ({ ...stats }),
    reset: () => { lastAt.clear(); lastText.clear(); stats.picks = 0; stats.repeats = 0; },
  };
}

/** 供文档/测试引用：相位动作映射与 peek 序列（从 pet-state 透传，避免两份表）。 */
export const PET_PHASE_ACTIONS = PHASE_ACTIONS;
