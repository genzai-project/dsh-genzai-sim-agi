/**
 * @file src/inner-inject.js
 * @role 内心活动「按变化发」：焦点 3 条 / 置顶心念 2 条 / 情绪一行；内容没变就不发
 * @exports buildInnerBlock, innerFingerprint, innerSig, parseInnerSig, focusPlans, compareFocus, activePlans,
 *          pinnedThoughts, emotionBits, emotionLine, INNER_INJECT
 * @depends ./inner-state.js（七档刻度文案、情绪定义、三档规划定义）、./privacy.js（进提示词前再扫一次隐私）
 * @note 纯函数：不读文件、不写文件、不打日志。
 *       为什么要有这个文件：主循环原来每次醒来都发 renderInnerTickBrief 的 1115 字（32 条规划逐条截断），
 *       内容几乎不变却每轮重复；这里改成「指纹去重」：指纹没变 → 空串；变了 → 只给变化项。
 *       `sig` = `sha1(稳定序列化).slice(0,10) + '|' + 稳定序列化`：
 *       前半段是哈希（人眼/日志好认），后半段是下一轮做差异比对用的底稿（纯字符串，跨进程稳定）。
 *       序列化只由我们按固定顺序构造（EMOTION_DEFS 顺序、规划按 id 排序），不依赖对象键顺序/Map 顺序。
 * @ai 改这个文件前：① 指纹里加字段要考虑「会不会每轮都变」（不要放 updatedAt 这种时间戳）；
 *     ② 提示词预算：bootstrap ≤450、tick/resume ≤250，超了先砍心念再砍焦点文字，不要放宽；
 *     ③ 不要在这里读 inner-state.json 或写 state.json，读写都在调用方（supervisor / 测试）。
 */
import { createHash } from 'node:crypto';
import { EMOTION_DEFS, PLAN_LAYERS, emotionBand } from './inner-state.js';
import { scanText } from './privacy.js';

/** 预算与条数上限（与计划书 §2.2-5/6 对齐）。 */
export const INNER_INJECT = Object.freeze({
  focusLimit: 3,
  thoughtLimit: 2,
  thoughtChars: 60,
  focusChars: 30,
  /** 焦点文字压缩梯度：超预算时按这个顺序一格一格压。 */
  focusTrimSteps: Object.freeze([30, 20, 12]),
  bootstrapMaxChars: 450,
  tickMaxChars: 250,
  /** 指纹里最多记多少条进行中规划（防止极端数据把 state.json 撑大）。 */
  fingerprintPlanLimit: 120,
});

const MODES = Object.freeze(['bootstrap', 'tick', 'resume']);

function text(value, limit) {
  const flat = String(value ?? '').replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
  if (!Number.isFinite(limit) || limit <= 0) return flat;
  return flat.length > limit ? `${flat.slice(0, Math.max(0, limit - 1))}…` : flat;
}

function clamp(value, min, max, fallback = min) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 进提示词前的最后一道闸：写入路径已经用 scanPlans/scanThoughts 拦过密钥/证件/住址，
 * 这里再扫一次（老旧数据、别人直接改文件都算），命中严重项就整段换成占位符，绝不原样带出。
 */
function safeText(raw, limit) {
  const flat = text(raw, limit);
  if (!flat) return '';
  const scan = scanText(flat);
  const severe = [...(scan?.secrets ?? []), ...(scan?.pii ?? [])].some((hit) => hit?.severe);
  return severe ? '（含隐私内容，已跳过）' : flat;
}

function planText(plan, limit) {
  return safeText(plan?.text, limit);
}

function statusOf(plan) {
  const status = String(plan?.status ?? '');
  return status === 'doing' ? 'doing' : status === 'open' ? 'open' : status;
}

function importanceOf(plan) {
  return clamp(plan?.importance, 0, 10, 5);
}

/**
 * 进行中的规划（open/doing），带上层信息。
 * @param {object} state normalizeInnerState 之后的内心状态
 * @param {{horizon?:'all'|'short'|'medium'|'long'}} [options]
 */
export function activePlans(state, { horizon = 'all' } = {}) {
  const layers = horizon === 'all'
    ? PLAN_LAYERS
    : PLAN_LAYERS.filter((layer) => layer.id === horizon);
  const out = [];
  for (const layer of layers) {
    for (const plan of Array.isArray(state?.plans?.[layer.id]) ? state.plans[layer.id] : []) {
      if (!plan || plan.id === undefined || plan.id === null) continue;
      const status = statusOf(plan);
      if (status !== 'open' && status !== 'doing') continue;
      out.push({ ...plan, status, importance: importanceOf(plan), layer: layer.id });
    }
  }
  return out;
}

/** 焦点排序：重要度降序 → 到期早的优先 → id 稳定兜底。 */
export function compareFocus(a, b) {
  const byImportance = importanceOf(b) - importanceOf(a);
  if (byImportance) return byImportance;
  const dueA = String(a?.dueAt ?? '');
  const dueB = String(b?.dueAt ?? '');
  if (dueA && dueB) {
    const byDue = dueA.localeCompare(dueB);
    if (byDue) return byDue;
  } else if (dueA) return -1;
  else if (dueB) return 1;
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

/** 今日焦点：进行中按重要度降序、同分再按到期时间早的优先，取前 N 条（默认 3）。 */
export function focusPlans(state, { horizon = 'all', limit = INNER_INJECT.focusLimit } = {}) {
  return activePlans(state, { horizon })
    .sort(compareFocus)
    .slice(0, Math.max(0, Number(limit) || 0));
}

/** 只取置顶心念，最多 N 条，单条截到 chars 字；命中隐私的整条换成占位符。 */
export function pinnedThoughts(state, { limit = INNER_INJECT.thoughtLimit, chars = INNER_INJECT.thoughtChars } = {}) {
  const list = Array.isArray(state?.thoughts?.pinned) ? state.thoughts.pinned : [];
  const out = [];
  for (const item of list) {
    const body = safeText(item?.text, chars);
    if (!body) continue;
    out.push({ id: String(item?.id ?? `#${out.length}`), text: body });
    if (out.length >= Math.max(0, Number(limit) || 0)) break;
  }
  return out;
}

/** 情绪维度（4 基础 + 自定义），值按七档刻度给档位文案；永不沿用别的词。 */
export function emotionBits(state) {
  const base = state?.emotions?.base ?? {};
  const bits = EMOTION_DEFS.map((def) => {
    const value = clamp(base?.[def.id]?.value, 0, 1000, def.default ?? 300);
    return { id: def.id, label: def.label, value, band: emotionBand(value) };
  });
  for (const item of Array.isArray(state?.emotions?.custom) ? state.emotions.custom : []) {
    const label = safeText(item?.label, 20);
    if (!label) continue;
    const value = clamp(item?.value, 0, 1000, 0);
    bits.push({ id: String(item?.id ?? label), label, value, band: emotionBand(value), custom: true });
  }
  return bits;
}

/** 情绪一行摘要：`情绪：快乐 320（较低） / 愤怒 300（较低）…` */
export function emotionLine(state, { limit = 6 } = {}) {
  const bits = emotionBits(state).slice(0, Math.max(1, Number(limit) || 0));
  return `情绪：${bits.map((item) => `${item.label} ${item.value}（${item.band}）`).join(' / ')}`;
}

/**
 * 稳定序列化：只放「会改变提示词内容」的字段，且顺序全部由代码固定。
 * 不要放 updatedAt / createdAt / Date.now()——否则每轮指纹都变。
 */
export function innerFingerprint(state) {
  const focus = focusPlans(state, { limit: INNER_INJECT.focusLimit })
    .map((plan) => [String(plan.id), statusOf(plan), importanceOf(plan)]);
  const plans = activePlans(state)
    .map((plan) => [String(plan.id), statusOf(plan), importanceOf(plan)])
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(0, INNER_INJECT.fingerprintPlanLimit);
  const thoughts = (Array.isArray(state?.thoughts?.pinned) ? state.thoughts.pinned : [])
    .map((item) => String(item?.id ?? ''))
    .filter(Boolean);
  const emotions = emotionBits(state).map((item) => [String(item.id), item.value]);
  return JSON.stringify({ v: 1, f: focus, p: plans, t: thoughts, e: emotions });
}

function digest(body) {
  return createHash('sha1').update(body, 'utf8').digest('hex').slice(0, 10);
}

/** 指纹 = 哈希前缀 + 稳定序列化底稿（底稿供下一轮做差异比对）。 */
export function innerSig(state) {
  const body = innerFingerprint(state);
  return `${digest(body)}|${body}`;
}

/** 解析上一轮的指纹底稿；解析不了（空/旧格式/坏数据）返回 null。 */
export function parseInnerSig(sig) {
  const raw = String(sig ?? '');
  const cut = raw.indexOf('|');
  if (cut < 0) return null;
  let data;
  try { data = JSON.parse(raw.slice(cut + 1)); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.v !== 1) return null;
  const pairs = (value) => (Array.isArray(value) ? value : [])
    .filter((item) => Array.isArray(item) && item.length >= 3)
    .map(([id, status, importance]) => [String(id), String(status), clamp(importance, 0, 10, 5)]);
  return {
    focus: pairs(data.f),
    plans: pairs(data.p),
    thoughts: (Array.isArray(data.t) ? data.t : []).map((id) => String(id)),
    emotions: (Array.isArray(data.e) ? data.e : [])
      .filter((item) => Array.isArray(item) && item.length >= 2)
      .map(([id, value]) => [String(id), clamp(value, 0, 1000, 0)]),
  };
}

function donePlansById(state) {
  const map = new Map();
  for (const layer of PLAN_LAYERS) {
    for (const plan of Array.isArray(state?.plans?.[layer.id]) ? state.plans[layer.id] : []) {
      if (!plan || plan.id === undefined || plan.id === null) continue;
      if (plan.status !== 'done') continue;
      map.set(String(plan.id), { ...plan, layer: layer.id });
    }
  }
  return map;
}

function droppedPlansById(state) {
  const map = new Map();
  for (const layer of PLAN_LAYERS) {
    for (const plan of Array.isArray(state?.plans?.[layer.id]) ? state.plans[layer.id] : []) {
      if (!plan || plan.id === undefined || plan.id === null) continue;
      if (plan.status !== 'dropped') continue;
      map.set(String(plan.id), { ...plan, layer: layer.id });
    }
  }
  return map;
}

/** 只给变化项（≤250 字）。返回 null 表示上一轮指纹缺失/坏掉，只能给一次紧凑快照。 */
function diffChanges(prev, state) {
  if (!prev) return null;
  const changes = [];
  const oldPlans = new Map(prev.plans.map(([id, status, importance]) => [id, { status, importance }]));
  const current = activePlans(state);
  const currentById = new Map(current.map((plan) => [String(plan.id), plan]));
  const done = donePlansById(state);
  const dropped = droppedPlansById(state);

  // 先报焦点里的（模型最关心），再按 id 把其余新增/改动补齐，保证顺序稳定。
  const focusIds = focusPlans(state, { limit: INNER_INJECT.focusLimit }).map((plan) => String(plan.id));
  const ordered = [
    ...focusIds.map((id) => currentById.get(id)).filter(Boolean),
    ...current.filter((plan) => !focusIds.includes(String(plan.id)))
      .sort((a, b) => String(a.id).localeCompare(String(b.id))),
  ];
  for (const plan of ordered) {
    const id = String(plan.id);
    const old = oldPlans.get(id);
    const label = `「${planText(plan, INNER_INJECT.focusChars)}」`;
    if (!old) {
      changes.push(`新增${label}`);
      continue;
    }
    if (old.status !== plan.status) {
      changes.push(plan.status === 'doing' ? `${label}开始做` : `${label}回到未开始`);
      continue;
    }
    if (old.importance !== plan.importance) {
      changes.push(`${label}重要度 ${old.importance}→${plan.importance}`);
    }
  }
  for (const [id, old] of oldPlans) {
    if (currentById.has(id)) continue;
    if (old.status === 'done') continue;
    const donePlan = done.get(id);
    if (donePlan) { changes.push(`完成「${planText(donePlan, INNER_INJECT.focusChars)}」`); continue; }
    const droppedPlan = dropped.get(id);
    if (droppedPlan) { changes.push(`放下「${planText(droppedPlan, INNER_INJECT.focusChars)}」`); continue; }
    changes.push('移除一条规划');
  }

  const knownThoughts = new Set(prev.thoughts);
  for (const item of pinnedThoughts(state, { limit: 99, chars: INNER_INJECT.thoughtChars })) {
    if (!knownThoughts.has(item.id)) changes.push(`新心念：${item.text}`);
  }

  const oldEmotion = new Map(prev.emotions);
  const emotionChanged = emotionBits(state)
    .filter((item) => oldEmotion.has(String(item.id)) && oldEmotion.get(String(item.id)) !== item.value)
    .map((item) => `${item.label} ${oldEmotion.get(String(item.id))}→${item.value}（${item.band}）`);
  if (emotionChanged.length) changes.push(`情绪 ${emotionChanged.join('；')}`);

  return changes;
}

function fit(text, maxChars) {
  const budget = Math.max(0, Number(maxChars) || 0);
  if (budget <= 0) return '';
  if (text.length <= budget) return text;
  return `${text.slice(0, Math.max(0, budget - 1)).trimEnd()}…`;
}

function bootstrapText(state, focus, thoughts) {
  const limits = [...INNER_INJECT.focusTrimSteps];
  const build = (focusLimit, focusItems, thoughtItems) => {
    const lines = [];
    if (focusItems.length) {
      lines.push(`焦点：${focusItems.map((plan, index) => `${index + 1}) ${planText(plan, focusLimit)}（重要度 ${importanceOf(plan)}）${plan.status === 'doing' ? '·进行中' : ''}`).join('；')}`);
    } else {
      lines.push('焦点：没有进行中的规划');
    }
    if (thoughtItems.length) lines.push(`心念：${thoughtItems.map((item) => item.text).join(' / ')}`);
    lines.push(emotionLine(state));
    return `【内心】\n${lines.join('\n')}`;
  };
  let items = focus;
  let body = build(limits[0], items, thoughts);
  if (body.length <= INNER_INJECT.bootstrapMaxChars) return body;
  // 超预算：先砍心念。
  body = build(limits[0], items, []);
  if (body.length <= INNER_INJECT.bootstrapMaxChars) return body;
  // 再压缩焦点文字，最后从尾部丢掉多出来的焦点。
  for (const limit of limits.slice(1)) {
    body = build(limit, items, []);
    if (body.length <= INNER_INJECT.bootstrapMaxChars) return body;
  }
  while (items.length > 1) {
    items = items.slice(0, -1);
    body = build(limits[limits.length - 1], items, []);
    if (body.length <= INNER_INJECT.bootstrapMaxChars) return body;
  }
  return fit(body, INNER_INJECT.bootstrapMaxChars);
}

/**
 * 生成一块内心提示词。
 *
 * @param {object} input
 * @param {object} input.state normalizeInnerState 之后的内心状态（纯函数不自己 normalize，避免随机 id）
 * @param {'all'|'short'|'medium'|'long'} [input.horizon] 只看某一档规划
 * @param {'bootstrap'|'tick'|'resume'} [input.mode]
 * @param {string} [input.lastSig] 上一轮写进 subsystems/state.json 的 innerInject.sig
 * @param {number} [input.now] 保留参数（当前不参与指纹，避免每轮都变）
 * @returns {{text:string, sig:string, changed:string[]|false, chars:number}}
 */
export function buildInnerBlock({ state = null, horizon = 'all', mode = 'tick', lastSig = '', now = Date.now() } = {}) {
  void now;
  const safeMode = MODES.includes(String(mode)) ? String(mode) : 'tick';
  const sig = innerSig(state);
  const focus = focusPlans(state, { horizon, limit: INNER_INJECT.focusLimit });
  const thoughts = pinnedThoughts(state);

  if (safeMode === 'bootstrap') {
    const body = bootstrapText(state, focus, thoughts);
    if (!body) return { text: '', sig, changed: false, chars: 0 };
    const changed = ['焦点'];
    if (thoughts.length) changed.push('心念');
    changed.push('情绪');
    return { text: body, sig, changed, chars: body.length };
  }

  const previous = parseInnerSig(lastSig);
  if (!previous) {
    // 没有基线：升级/重启后旧会话继承，不会再走 bootstrap；若这里什么都不发，她会一直看不到内心，
    // 直到某条规划恰好变化。所以先发一次「焦点 + 情绪」的压缩快照（不带心念，≤tickMaxChars），
    // 只发这一次，之后照常按指纹去重。
    const body = fit(bootstrapText(state, focus, []), INNER_INJECT.tickMaxChars);
    if (!body) return { text: '', sig, changed: false, chars: 0 };
    return { text: body, sig, changed: ['焦点', '情绪'], chars: body.length };
  }

  const changes = diffChanges(previous, state) ?? [];
  if (!changes.length) return { text: '', sig, changed: false, chars: 0 };
  const body = fit(`变化：${changes.join('；')}`, INNER_INJECT.tickMaxChars);
  return { text: body, sig, changed: changes, chars: body.length };
}
