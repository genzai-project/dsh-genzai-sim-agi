/**
 * @file src/skill-tags.js
 * @role 技巧标签：归一、预置词表、系统标签（功能:）锁定与功能识别
 * @exports FUNCTION_TAG_PREFIX, FUNCTION_TAGS, TAG_PRESET, normalizeTag, normalizeTags,
 *          isSystemTag, functionTagsFor, applyLockedTags, tagFilterMatches, tagPool
 * @depends 无
 * @note `功能:` 前缀是系统标签，主人/模型只能加自由标签，不能删系统标签。
 *       语言模式按 `功能:语言模式` + `模式:*` + `对象:*` 识别；桌宠按 `功能:桌宠`。
 * @ai 改这个文件前：① 新增功能标签必须同时补 functionTagsFor 与测试；② 标签去重顺序稳定；
 *     ③ 不要把标签当权限用，权限只看 readers。
 */

export const FUNCTION_TAG_PREFIX = '功能:';

export const FUNCTION_TAGS = Object.freeze({
  language: '功能:语言模式',
  pet: '功能:桌宠',
});

export const LANGUAGE_MODE_NAMES = Object.freeze({ min: '极简', sim: '仿真', scene: '场景' });
export const LANGUAGE_AUDIENCE_NAMES = Object.freeze({ owner: '主人', outsider: '外人' });

/** 预置词表（可自由补充，但 `功能:` 前缀留给系统）。 */
export const TAG_PRESET = Object.freeze([
  '场景:群聊', '场景:私聊', '场景:B站', '场景:桌宠',
  '主题:接话', '主题:排错', '主题:记忆', '主题:工作', '主题:学习', '主题:主动',
  '来源:主人', '来源:模型',
  // 历史标签保留，避免迁移后搜索断档。
  '语言模式', '桌宠', '对话', '主动', '私聊', '排错', '验证', '学习', '记忆', '黑话',
]);

const MAX_TAG = 20;
const MAX_TAGS = 8;

export function normalizeTag(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[，,]/g, ' ')
    .trim()
    .slice(0, MAX_TAG);
}

/** 去重 + 系统标签排前面；最多 8 个。 */
export function normalizeTags(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const tag = normalizeTag(item);
    if (!tag) continue;
    if (out.includes(tag)) continue;
    out.push(tag);
  }
  const system = out.filter((tag) => tag.startsWith(FUNCTION_TAG_PREFIX));
  const free = out.filter((tag) => !tag.startsWith(FUNCTION_TAG_PREFIX));
  return [...system, ...free].slice(0, MAX_TAGS);
}

export function isSystemTag(tag) {
  return String(tag ?? '').trim().startsWith(FUNCTION_TAG_PREFIX);
}

/**
 * 一条技巧应该带的系统标签（由 id / 读者推导，不接受手填）。
 * @param {{id?:string, readers?:string[]}} entry
 */
export function functionTagsFor(entry = {}) {
  const out = [];
  const id = String(entry.id ?? '').trim();
  const match = /^lang-(min|sim|scene)-(owner|outsider)$/.exec(id);
  if (match) {
    const [, mode, audience] = match;
    out.push(FUNCTION_TAGS.language);
    out.push(`模式:${LANGUAGE_MODE_NAMES[mode] || mode}`);
    out.push(`对象:${LANGUAGE_AUDIENCE_NAMES[audience] || audience}`);
  }
  const readers = Array.isArray(entry.readers) ? entry.readers : [];
  const petOnly = entry.scope === 'pet'
    || entry.createdBy === 'pet'
    || (readers.length === 1 && readers[0] === 'pet');
  // 语言模式是独立功能，不因为读者只有 pet 就再挂一个桌宠标签。
  if (petOnly && !match) out.push(FUNCTION_TAGS.pet);
  return normalizeTags(out);
}

/**
 * 合并标签：系统标签只增不减。
 * @param {string[]} incoming 本次提交的标签
 * @param {string[]} existingTags 已有标签（用来保住历史系统标签）
 * @param {object} entry 归一后的技巧（id/readers）
 */
export function applyLockedTags(incoming, existingTags, entry) {
  const required = functionTagsFor(entry);
  const free = normalizeTags(incoming).filter((tag) => !isSystemTag(tag));
  // 系统标签由功能推导，只增不减；现有系统标签里不再适用的（比如读者从 pet 移走）会被去掉。
  return normalizeTags([...required, ...free]);
}

/** 多标签筛选：全部命中（AND），大小写不敏感。 */
export function tagFilterMatches(tags, filters) {
  const wanted = (Array.isArray(filters) ? filters : []).map(normalizeTag).filter(Boolean);
  if (!wanted.length) return true;
  const have = new Set((Array.isArray(tags) ? tags : []).map(normalizeTag));
  return wanted.every((tag) => have.has(tag));
}

/** 预置词表 + 库里已经用过的标签（给控制台做候选）。 */
export function tagPool(entries = []) {
  const seen = new Set(TAG_PRESET);
  for (const entry of Array.isArray(entries) ? entries : []) {
    for (const tag of Array.isArray(entry?.tags) ? entry.tags : []) {
      const value = normalizeTag(tag);
      if (value) seen.add(value);
    }
  }
  return [...seen];
}
