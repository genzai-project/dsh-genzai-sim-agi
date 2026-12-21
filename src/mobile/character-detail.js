/**
 * @file src/mobile/character-detail.js
 * @role P65-R13 角色页只读契约：把「角色卡 / 内心 / 技巧 / 三类记忆」四份宿主快照
 *       整形为手机端白名单结构（六维、规划·情绪·情感·心念、技巧 top20、短时/长时/关键记忆）。
 * @exports DETAIL_VERSION, DETAIL_LIMITS, DETAIL_KEYS, CHARACTER_KEYS, CARD_KEYS, CARD_GROUP_KEYS,
 *          CARD_FIELD_KEYS, INNER_KEYS, PLAN_KEYS, PLAN_ITEM_KEYS, MOOD_KEYS, MOOD_ITEM_KEYS,
 *          THOUGHTS_KEYS, THOUGHT_ITEM_KEYS, SKILL_KEYS, MEMORY_KEYS, MEMORY_COUNT_KEYS,
 *          SHORT_ITEM_KEYS, LONG_ITEM_KEYS, CRITICAL_ITEM_KEYS, buildProfileDetail
 * @depends ../inner-state.js（只取维度定义/档位，纯常量；不读写文件）
 * @note ① 纯整形：不读盘、不发请求、不写日志，任何输入坏了都降级成空结构，绝不抛错；
 *       ② 白名单：出现的每个对象键都在本文件导出的 KEYS 里，新增字段先加 KEYS 再加门禁；
 *       ③ 上限：单值 ≤160 字（截断加「…」）、每组 ≤20 项、六维卡 ≤8KB、整体 ≤64KB；
 *       ④ 不含绝对路径/目录/令牌/正文全量：记忆只给计数 + 摘要（≤120 字）；
 *       ⑤ secret 字段值照常给主人看，但 `injected:false`（界面标「不注入」），不参与注入文本。
 */
import {
  EMOTION_DEFS, FEELING_DEFS, PLAN_LAYERS, PLAN_STATUS_LABELS, moodBand,
} from '../inner-state.js';

export const DETAIL_VERSION = 1;

/** 上限（与计划 §5 阶段五、LEAD-NOTES §8 对齐）。 */
export const DETAIL_LIMITS = Object.freeze({
  fieldChars: 160,
  groupFields: 20,
  cardBytes: 8 * 1024,
  totalBytes: 64 * 1024,
  itemChars: 120,
  labelChars: 40,
  nameChars: 80,
  planTop: 5,
  thoughtTop: 3,
  skillTop: 20,
  shortTop: 20,
  longTop: 10,
  criticalTop: 10,
  tagMax: 6,
  tagChars: 20,
});

// ── 白名单键（门禁逐层比对；多一个键即红）──────────────────────────────────

export const DETAIL_KEYS = Object.freeze(['ok', 'action', 'version', 'character', 'card', 'inner', 'skills', 'memory']);
export const CHARACTER_KEYS = Object.freeze(['id', 'name']);

export const CARD_KEYS = Object.freeze(['filled', 'total', 'percent', 'groups']);
export const CARD_GROUP_KEYS = Object.freeze(['key', 'label', 'filled', 'total', 'fields']);
export const CARD_FIELD_KEYS = Object.freeze(['label', 'value', 'injected']);

export const INNER_KEYS = Object.freeze(['plans', 'emotions', 'feelings', 'thoughts']);
export const PLAN_KEYS = Object.freeze(['active', 'items']);
export const PLAN_ITEM_KEYS = Object.freeze(['text', 'importance', 'locked', 'layer', 'layerLabel', 'status']);
export const MOOD_KEYS = Object.freeze(['base', 'custom']);
export const MOOD_ITEM_KEYS = Object.freeze(['label', 'value', 'band']);
export const THOUGHTS_KEYS = Object.freeze(['pinned', 'pinnedCount', 'streamCount']);
export const THOUGHT_ITEM_KEYS = Object.freeze(['text', 'at']);

export const SKILL_KEYS = Object.freeze(['name', 'tags', 'level', 'summary', 'enabled']);

export const MEMORY_KEYS = Object.freeze(['counts', 'short', 'long', 'critical']);
export const MEMORY_COUNT_KEYS = Object.freeze(['short', 'long', 'critical']);
export const SHORT_ITEM_KEYS = Object.freeze(['at', 'speaker', 'summary']);
export const LONG_ITEM_KEYS = Object.freeze(['at', 'title', 'summary']);
export const CRITICAL_ITEM_KEYS = Object.freeze(['category', 'title', 'summary']);

// ── 基础工具 ──────────────────────────────────────────────────────────────

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 单行文本：去控制字符、压空白、按码点截断到 max（含结尾「…」）；空值给空串。 */
export function oneLineOf(value, max = DETAIL_LIMITS.itemChars) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const limit = Math.max(1, Math.round(Number(max) || DETAIL_LIMITS.itemChars));
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, Math.max(0, limit - 1)).join('')}…` : text;
}

function intOf(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function jsonBytes(value) {
  try {
    const text = JSON.stringify(value);
    if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
      return Buffer.byteLength(text, 'utf8');
    }
    return text.length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** 服务可能把字段值写成非字符串（数字/布尔/对象）；只认字符串和数字。 */
function scalarText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  return '';
}

function fieldValueOf(card, path) {
  const [dimension, group, id] = String(path ?? '').split('.');
  if (!dimension || !group || !id) return '';
  return scalarText(card?.values?.[dimension]?.[group]?.[id]);
}

// ── 角色 ──────────────────────────────────────────────────────────────────

function shapeCharacter(input) {
  const id = oneLineOf(input?.id, DETAIL_LIMITS.nameChars).replace(/\s+/g, '');
  const name = oneLineOf(input?.name, 40);
  return { id, name };
}

// ── 六维卡 ────────────────────────────────────────────────────────────────

/**
 * 六维：每个维度一组（key/label/已填/总数/字段），字段只列**已填**且最多 20 项。
 * 读不到 schema 时退回 stats 的汇总数字，返回 6 组空结构（不报错）。
 */
function shapeCard(snapshot) {
  const card = isPlain(snapshot?.card) ? snapshot.card : null;
  const dimensions = Array.isArray(snapshot?.schema?.dimensions) ? snapshot.schema.dimensions : [];
  const stats = isPlain(snapshot?.stats) ? snapshot.stats : null;
  const groups = [];
  for (const dimension of dimensions) {
    const key = oneLineOf(dimension?.id, 20);
    if (!key) continue;
    const fields = [];
    let filled = 0;
    let total = 0;
    for (const group of Array.isArray(dimension.groups) ? dimension.groups : []) {
      for (const field of Array.isArray(group?.fields) ? group.fields : []) {
        total += 1;
        const value = scalarText(fieldValueOf(card, field?.path));
        if (!value.trim()) continue;
        filled += 1;
        if (fields.length >= DETAIL_LIMITS.groupFields) continue;
        fields.push({
          label: oneLineOf(field?.label, DETAIL_LIMITS.labelChars),
          value: oneLineOf(value, DETAIL_LIMITS.fieldChars),
          injected: String(field?.visibility ?? group?.visibility ?? 'public').trim() !== 'secret',
        });
      }
    }
    groups.push({ key, label: oneLineOf(dimension?.label, 16), filled, total, fields });
  }
  // 读不到维度表时，用 stats.dimensions 兜底成 6 组空字段（key/label 从统计里来）。
  if (!groups.length && stats?.dimensions && isPlain(stats.dimensions)) {
    for (const [key, bucket] of Object.entries(stats.dimensions)) {
      groups.push({
        key: oneLineOf(key, 20),
        label: oneLineOf(bucket?.label, 16),
        filled: intOf(bucket?.filled, 0, 0, 9999),
        total: intOf(bucket?.total, 0, 0, 9999),
        fields: [],
      });
    }
  }
  let filled = 0;
  let total = 0;
  for (const group of groups) {
    filled += group.filled;
    total += group.total;
  }
  if (!groups.length && stats) {
    filled = intOf(stats.filled, 0, 0, 99999);
    total = intOf(stats.total, 0, 0, 99999);
  }
  const result = {
    filled,
    total,
    percent: total ? Math.round((filled / total) * 100) : 0,
    groups,
  };
  fitCard(result);
  return result;
}

/** 六维卡 ≤8KB：先把值逐级截短（160→80→40→20→8），仍超就从字段最多的组尾部丢字段。 */
function fitCard(card) {
  const groups = card.groups;
  const caps = [DETAIL_LIMITS.fieldChars, 80, 40, 20, 8];
  for (const cap of caps) {
    if (jsonBytes(card) <= DETAIL_LIMITS.cardBytes) return true;
    for (const group of groups) {
      for (const field of group.fields) {
        if (field.value.length > cap) field.value = oneLineOf(field.value, cap);
      }
    }
  }
  let guard = 0;
  while (jsonBytes(card) > DETAIL_LIMITS.cardBytes && guard < 500) {
    guard += 1;
    let biggest = null;
    for (const group of groups) {
      if (!group.fields.length) continue;
      if (!biggest || group.fields.length > biggest.fields.length) biggest = group;
    }
    if (!biggest) break;
    biggest.fields.pop();
  }
  return true;
}

// ── 内心 ──────────────────────────────────────────────────────────────────

function layerLabelOf(layer) {
  return PLAN_LAYERS.find((item) => item.id === layer)?.label ?? layer;
}

function shapePlans(state) {
  const items = [];
  for (const layerDef of PLAN_LAYERS) {
    const list = Array.isArray(state?.plans?.[layerDef.id]) ? state.plans[layerDef.id] : [];
    for (const plan of list) {
      if (!isPlain(plan)) continue;
      if (plan.status === 'done' || plan.status === 'dropped') continue;
      const text = oneLineOf(plan.text, DETAIL_LIMITS.itemChars);
      if (!text) continue;
      items.push({
        text,
        importance: intOf(plan.importance, 5, 0, 10),
        locked: plan.importanceLocked === true,
        layer: layerDef.id,
        layerLabel: layerDef.label,
        status: PLAN_STATUS_LABELS[plan.status] || PLAN_STATUS_LABELS.open,
      });
    }
  }
  items.sort((a, b) => b.importance - a.importance);
  return { active: items.length, items: items.slice(0, DETAIL_LIMITS.planTop) };
}

function shapeEmotions(state) {
  const base = [];
  for (const def of EMOTION_DEFS) {
    const raw = state?.emotions?.base?.[def.id];
    const value = intOf(isPlain(raw) ? raw.value : raw, def.default ?? 300, 0, 1000);
    base.push({ label: def.label, value, band: moodBand('emotion', value) });
  }
  const custom = [];
  for (const item of Array.isArray(state?.emotions?.custom) ? state.emotions.custom : []) {
    if (!isPlain(item)) continue;
    const label = oneLineOf(item.label, DETAIL_LIMITS.labelChars);
    if (!label) continue;
    const value = intOf(item.value, 0, 0, 1000);
    custom.push({ label, value, band: moodBand('emotion', value) });
    if (custom.length >= 10) break;
  }
  return { base, custom };
}

function shapeFeelings(state) {
  const base = [];
  for (const def of FEELING_DEFS) {
    const value = intOf(state?.feelings?.base?.[def.id], def.default ?? 0, -10, 10);
    base.push({ label: def.label, value, band: moodBand('feeling', value) });
  }
  const custom = [];
  for (const item of Array.isArray(state?.feelings?.custom) ? state.feelings.custom : []) {
    if (!isPlain(item)) continue;
    const label = oneLineOf(item.label, DETAIL_LIMITS.labelChars);
    if (!label) continue;
    const value = intOf(item.value, 0, -10, 10);
    custom.push({ label, value, band: moodBand('feeling', value) });
    if (custom.length >= 10) break;
  }
  return { base, custom };
}

function shapeThoughts(state) {
  const pinnedRaw = Array.isArray(state?.thoughts?.pinned) ? state.thoughts.pinned : [];
  const stream = Array.isArray(state?.thoughts?.stream) ? state.thoughts.stream : [];
  const pinned = [];
  for (const item of pinnedRaw) {
    if (!isPlain(item)) continue;
    const text = oneLineOf(item.text, DETAIL_LIMITS.itemChars);
    if (!text) continue;
    pinned.push({ text, at: oneLineOf(item.createdAt, 40) });
    if (pinned.length >= DETAIL_LIMITS.thoughtTop) break;
  }
  return { pinned, pinnedCount: pinnedRaw.length, streamCount: stream.length };
}

function shapeInner(snapshot) {
  const state = isPlain(snapshot?.state) ? snapshot.state : null;
  return {
    plans: shapePlans(state),
    emotions: shapeEmotions(state),
    feelings: shapeFeelings(state),
    thoughts: shapeThoughts(state),
  };
}

// ── 技巧 ──────────────────────────────────────────────────────────────────

function shapeSkills(snapshot) {
  const entries = Array.isArray(snapshot?.entries)
    ? snapshot.entries
    : (Array.isArray(snapshot) ? snapshot : []);
  const sorted = entries
    .filter(isPlain)
    .slice()
    .sort((a, b) => (Number(a.no) || 0) - (Number(b.no) || 0));
  const out = [];
  for (const entry of sorted) {
    const name = oneLineOf(entry.title, 60);
    if (!name) continue;
    const tags = [];
    for (const tag of Array.isArray(entry.tags) ? entry.tags : []) {
      const clean = oneLineOf(tag, DETAIL_LIMITS.tagChars);
      if (clean && !tags.includes(clean)) tags.push(clean);
      if (tags.length >= DETAIL_LIMITS.tagMax) break;
    }
    out.push({
      name,
      tags,
      level: intOf(entry.permissions, 0, 0, 3),
      summary: oneLineOf(entry.summary || entry.whenToUse, DETAIL_LIMITS.itemChars),
      enabled: entry.enabled === true,
    });
    if (out.length >= DETAIL_LIMITS.skillTop) break;
  }
  return out;
}

// ── 三类记忆 ──────────────────────────────────────────────────────────────

function shortSpeakerOf(round) {
  const names = (Array.isArray(round?.participants) ? round.participants : [])
    .map((name) => oneLineOf(name, 20))
    .filter(Boolean);
  if (names.length) return names.slice(0, 3).join('、');
  return oneLineOf(round?.scene, 20);
}

function shortSummaryOf(round) {
  const title = oneLineOf(round?.title, DETAIL_LIMITS.itemChars);
  if (title) return title;
  const messages = Array.isArray(round?.messages) ? round.messages : [];
  const last = messages[messages.length - 1];
  return oneLineOf(last?.text, DETAIL_LIMITS.itemChars) || '（这一轮没有留下正文）';
}

function shapeMemory(input) {
  const shortSnap = isPlain(input?.short) ? input.short : null;
  const longSnap = isPlain(input?.long) ? input.long : null;
  const criticalSnap = isPlain(input?.critical) ? input.critical : null;
  const stats = [shortSnap?.stats, longSnap?.stats, criticalSnap?.stats].find(isPlain) || {};
  const rounds = Array.isArray(shortSnap?.rounds) ? shortSnap.rounds : [];
  const short = rounds
    .filter(isPlain)
    .slice(-DETAIL_LIMITS.shortTop)
    .reverse()
    .map((round) => ({
      at: oneLineOf(round.endedAt || round.startedAt, 40),
      speaker: shortSpeakerOf(round),
      summary: shortSummaryOf(round),
    }));
  const long = (Array.isArray(longSnap?.records) ? longSnap.records : [])
    .filter(isPlain)
    .slice(0, DETAIL_LIMITS.longTop)
    .map((entry) => ({
      at: oneLineOf(entry.at, 40),
      title: oneLineOf(entry.title, 60),
      summary: oneLineOf(entry.review || entry.thought || entry.summary || entry.title, DETAIL_LIMITS.itemChars),
    }));
  const critical = (Array.isArray(criticalSnap?.records) ? criticalSnap.records : [])
    .filter(isPlain)
    .slice(0, DETAIL_LIMITS.criticalTop)
    .map((entry) => ({
      category: oneLineOf(entry.categoryLabel || entry.category, 20),
      title: oneLineOf(entry.title, 60),
      summary: oneLineOf(entry.summary || entry.title, DETAIL_LIMITS.itemChars),
    }));
  const countOf = (name, fallback) => {
    const n = Number(stats?.[name]);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
  };
  return {
    counts: {
      short: countOf('short', short.length),
      long: countOf('long', long.length),
      critical: countOf('critical', critical.length),
    },
    short,
    long,
    critical,
  };
}

// ── 总大小 ────────────────────────────────────────────────────────────────

/** 整体 ≤64KB：记忆条目先减（计数不动），不够再减技巧；数据本身已截断，正常远小于上限。 */
function fitTotal(detail) {
  let guard = 0;
  while (jsonBytes(detail) > DETAIL_LIMITS.totalBytes && guard < 2000) {
    guard += 1;
    const lists = [detail.memory.short, detail.memory.long, detail.memory.critical, detail.skills];
    const list = lists.find((item) => item.length > 0);
    if (!list) break;
    list.pop();
  }
}

/**
 * 生成角色页只读结构。输入缺哪块就降级成空结构，永远返回 `ok:true`。
 * @param {{character?:{id?:string,name?:string}, card?:object, inner?:object, skills?:object,
 *   memory?:{short?:object, long?:object, critical?:object}}} input
 *   card/inner/skills 是宿主服务（characterCard/inner/skills）的 snapshot；
 *   memory 的 short/long/critical 是 memoryV2Service.snapshot(id, {layer, limit}) 的三次结果。
 */
export function buildProfileDetail(input = {}) {
  const detail = {
    ok: true,
    action: 'profile.detail',
    version: DETAIL_VERSION,
    character: shapeCharacter(input?.character),
    card: shapeCard(input?.card),
    inner: shapeInner(input?.inner),
    skills: shapeSkills(input?.skills),
    memory: shapeMemory(input?.memory),
  };
  fitTotal(detail);
  return detail;
}
