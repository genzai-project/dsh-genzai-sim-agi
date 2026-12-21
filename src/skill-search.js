/**
 * @file src/skill-search.js
 * @role 技巧检索：标题/标签/摘要 + 全拼/首字母 + 标签筛选 + 读者过滤（纯逻辑）
 * @exports normalizeQueryText, pinyinForms, scoreSkillEntry, searchSkills, matchesSkillText
 * @depends ./skill-permissions.js, ./skill-tags.js, ./skill-numbers.js, ./vendor/tiny-pinyin.js
 * @note 控制台搜索和 home_skill(search) 共用这一份，避免「UI 搜得到、模型搜不到」。
 *       不可见的条目在过滤阶段就丢掉，不参与打分，也不在结果里出现。
 * @ai 改这个文件前：① 先过滤 readers，再打分；② 拼音只做加分，不要覆盖中文子串；
 *     ③ 结果默认按分数、书号排序，别按 updatedAt（会跳）。
 */
import { canReadSkill } from './skill-permissions.js';
import { normalizeTag, tagFilterMatches } from './skill-tags.js';
import { parseSkillNo } from './skill-numbers.js';
import { convertToPinyin, pinyinInitials } from './vendor/tiny-pinyin.js';

const MAX_LIMIT = 50;
const PINYIN_CACHE_LIMIT = 500;
const pinyinCache = new Map();

export function normalizeQueryText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u3000\s]+/g, ' ')
    .trim();
}

function compact(value) {
  return normalizeQueryText(value).replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

/** 缓存一篇文章的拼音形态（全拼 + 首字母），避免每次搜索都重算。 */
export function pinyinForms(text) {
  const source = String(text ?? '');
  if (!source.trim()) return { full: '', initials: '' };
  const cached = pinyinCache.get(source);
  if (cached) return cached;
  const full = convertToPinyin(source, '', true).replace(/[^a-z0-9]/g, '');
  const initials = pinyinInitials(source).replace(/[^a-z0-9]/g, '');
  const value = { full, initials };
  if (pinyinCache.size >= PINYIN_CACHE_LIMIT) {
    const first = pinyinCache.keys().next().value;
    pinyinCache.delete(first);
  }
  pinyinCache.set(source, value);
  return value;
}

function isSubsequence(needle, haystack) {
  if (!needle) return true;
  let index = 0;
  for (const char of String(haystack ?? '')) {
    if (char === needle[index]) index += 1;
    if (index >= needle.length) return true;
  }
  return false;
}

/**
 * 单条打分：0 = 不匹配。
 * 书号命中最高；其次标题、标签、拼音、摘要、子序列。
 */
export function scoreSkillEntry(entry, query) {
  const q = normalizeQueryText(query);
  if (!q) return 0;
  const no = parseSkillNo(q);
  if (no > 0 && Number(entry?.no) === no) return 200;
  const title = normalizeQueryText(entry?.title);
  const tags = (Array.isArray(entry?.tags) ? entry.tags : []).map(normalizeTag);
  const summary = normalizeQueryText(entry?.summary);
  let score = 0;
  if (title.includes(q)) score = Math.max(score, 120);
  if (tags.some((tag) => normalizeQueryText(tag).includes(q))) score = Math.max(score, 100);
  const compactQuery = compact(q);
  if (compactQuery.length >= 2) {
    const forms = pinyinForms(`${entry?.title ?? ''} ${tags.join(' ')}`);
    if (forms.full.includes(compactQuery)) score = Math.max(score, 90);
    if (forms.initials.includes(compactQuery)) score = Math.max(score, 80);
  }
  if (summary.includes(q)) score = Math.max(score, 70);
  if (isSubsequence(q, title)) score = Math.max(score, 50);
  if (isSubsequence(q, summary)) score = Math.max(score, 30);
  return score;
}

/**
 * 搜索：先按读者过滤，再按标签 AND 过滤，再按 q 打分。
 * @param {object[]} entries
 * @param {{q?:string, tags?:string[]|string, channel?:string, limit?:number}} options
 * @returns {Array<object & {score:number}>}
 */
export function searchSkills(entries, { q = '', tags = [], channel = '*', limit = 20 } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const filters = (Array.isArray(tags) ? tags : String(tags ?? '').split(/[，,]/)).map(normalizeTag).filter(Boolean);
  const max = Math.max(1, Math.min(MAX_LIMIT, Math.round(Number(limit) || 20)));
  const needle = normalizeQueryText(q);
  const scored = [];
  for (const entry of list) {
    if (!entry) continue;
    if (!canReadSkill(entry, channel)) continue;
    if (!tagFilterMatches(entry.tags, filters)) continue;
    const score = needle ? scoreSkillEntry(entry, needle) : 0;
    if (needle && score <= 0) continue;
    scored.push({ ...entry, score });
  }
  scored.sort((a, b) => (b.score || 0) - (a.score || 0) || (Number(a.no) || 0) - (Number(b.no) || 0));
  return scored.slice(0, max);
}

/** 旧 listSkills(q) 用：标题/摘要/标签子串，不做拼音。 */
export function matchesSkillText(entry, query) {
  const q = normalizeQueryText(query);
  if (!q) return true;
  return [entry?.title, entry?.summary, ...(Array.isArray(entry?.tags) ? entry.tags : [])]
    .some((text) => normalizeQueryText(text).includes(q));
}
