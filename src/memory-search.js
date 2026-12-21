/**
 * @file src/memory-search.js
 * @role P52-R9 检索做减法：停用词/单字过滤、时间词翻日期、别名、字段权重打分、同事件合并
 * @exports STOP_BIGRAMS, FIELD_WEIGHTS, ALIAS_GROUPS, tokenizeQuery, parseTimeQuery,
 *          scoreEntry, mergeSameEvent, searchEntries, recencyFactor
 * @depends 无（纯逻辑，不读文件、不发请求）
 * @note 只排序/合并**返回结果**，不改存储；旧字段（id/title/at/scope/…）原样保留，
 *       新字段 `score` / `similarCount` 是可选的附加信息。
 *       时间词先翻成 [from,to]；剩下的词再按 2 字以上（英文/数字整词）参与打分。
 * @ai 改这里前：① 不要在这里做 IO；② 别名只影响匹配，不改原文；③ 合并只留最新一条，
 *      `revises`/`legacyOf` 链不能反过来把新条目吞掉；④ 排序要稳定，同分按时间倒序。
 */

/** 与 memory-digest 的 focusTokens 共用同一份停用 bigram，避免两套分词越走越远。 */
export const STOP_BIGRAMS = new Set([
  '这个', '那个', '什么', '怎么', '可以', '我们', '你们', '他们', '今天', '昨天',
  '现在', '真的', '就是', '不是', '一个', '一下', '觉得', '知道', '记得', '你还',
  '还记', '在吗', '有没有', '看过', '说的', '是什', '么呀', '群友', '有人', '问题',
  '自己', '时候', '已经', '因为', '所以', '但是', '如果', '然后', '还是', '这样',
  '那样', '一些', '没有', '可能', '应该', '需要', '东西', '事情', '地方', '一起',
  '个那', '个我', '个你', '个他', '个她', '个是', '个不', '个有',
]);

/** 字段权重：标题 > 人物 > 地点/标签 > 正文。 */
export const FIELD_WEIGHTS = Object.freeze({ title: 6, people: 4, place: 3, tags: 3, text: 1 });

/** 别名组：同组任一词都归到第一个（canonical）。顺序稳定，便于测试。 */
export const ALIAS_GROUPS = Object.freeze([
  Object.freeze(['小鲸鱼', '鲸鱼', '大肥鱼', '理安']),
  Object.freeze(['看视频', '看片', '观看', '看了']),
  Object.freeze(['周总结', '周结', '每周总结', '周记']),
  Object.freeze(['记忆', '记性', '回忆']),
  Object.freeze(['b站', 'bilibili', 'bili']),
]);

/** synonym → canonical */
export const ALIASES = new Map(ALIAS_GROUPS.flatMap((group) => group.slice(1).map((word) => [word, group[0]])));

const DAY_MS = 24 * 60 * 60 * 1000;
const CJK_RUN = /[\u3400-\u9fff]+/g;
const ASCII_WORD = /[a-z0-9]+/g;
const MAX_TOKEN = 24;
/** 高频功能字：以它们开头/结尾的 bigram 多半是切词噪音（“的视”“了什”）。 */
const STOP_CHARS = new Set('的了在是和与我你他她它们这那有就也都还很又把被给让从到对与而但或吗呢吧啊呀哦嗯个一不没'.split(''));
const TIME_WORD_RE = /(?:今天|今日|昨天|昨日|前天|本周|这周|上周\S?|最近\s*(?:7|七|一)\s*[天周]|近\s*(?:7|七|一)\s*[天周]|(?:周|星期)[一二三四五六日天1-7]|20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?|(?<!\d)\d{1,2}\s*[-/月]\s*\d{1,2}\s*日?(?!\d))/g;

export function normalizeText(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function canonicalOf(token) {
  const value = String(token ?? '').trim();
  if (!value) return '';
  return ALIASES.get(value) ?? value;
}

function addToken(set, token) {
  const value = canonicalOf(token);
  if (!value || value.length < 2 || value.length > MAX_TOKEN) return;
  if (STOP_BIGRAMS.has(value)) return;
  if (STOP_CHARS.has(value[0]) || STOP_CHARS.has(value[value.length - 1])) return;
  set.add(value);
}

/**
 * 查询分词。
 * - 中文：2 字以上 bigram + 短整词（≤8 字）；单字丢弃；停用 bigram 丢弃。
 * - 英文/数字：整词，≥2 字符（B站 的 B 会由别名补成 b站）。
 * - 别名：先扫一遍原文，命中就加入 canonical。
 */
export function tokenizeQuery(q) {
  const text = normalizeText(q).replace(TIME_WORD_RE, ' ');
  const out = new Set();
  // 先扫别名（整词命中优先于 bigram 切分）。
  for (const group of ALIAS_GROUPS) {
    for (const word of group) {
      if (word.length >= 2 && text.includes(word)) { out.add(group[0]); break; }
    }
  }
  for (const match of text.matchAll(ASCII_WORD)) addToken(out, match[0]);
  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0];
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i += 1) addToken(out, run.slice(i, i + 2));
    if (run.length <= 8) addToken(out, run);
  }
  return out;
}

/**
 * 时间词 → 日期范围。返回 null 表示没有时间词。
 * @returns {{from:string,to:string,fromMs:number,toMs:number,label:string,matched:string,rest:string}|null}
 */
export function parseTimeQuery(q, now = Date.now()) {
  const text = String(q ?? '');
  if (!text.trim()) return null;
  const current = new Date(now);
  const finish = (fromMs, toMs, label, matched) => ({
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    fromMs,
    toMs,
    label,
    matched: String(matched ?? ''),
    rest: text.replace(String(matched ?? ''), ' ').trim(),
  });
  const startOfDay = (offsetDays = 0) => {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + offsetDays);
    return d.getTime();
  };
  const endOfDay = (offsetDays = 0) => startOfDay(offsetDays + 1) - 1;
  const dayRange = (offsetDays, label, matched) => finish(startOfDay(offsetDays), endOfDay(offsetDays), label, matched);
  const fullDateRange = (year, month, day, label, matched) => {
    const start = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
    if (!Number.isFinite(start)) return null;
    return finish(start, start + DAY_MS - 1, label, matched);
  };

  // 1) 相对日：前天 → 昨天 → 今天（“今天”也含“今日”）。
  let m = text.match(/前天/);
  if (m) return dayRange(-2, '前天', m[0]);
  m = text.match(/昨天|昨日/);
  if (m) return dayRange(-1, '昨天', m[0]);
  m = text.match(/今天|今日/);
  if (m) return dayRange(0, '今天', m[0]);

  // 2) 最近 N 天：滚动窗口到“现在”。
  m = text.match(/最近\s*(7|七)\s*天|近\s*(7|七)\s*天/);
  if (m) return finish(now - 7 * DAY_MS, now, '最近7天', m[0]);
  m = text.match(/最近\s*(一|1)\s*[周天]|近\s*(一|1)\s*[周天]/);
  if (m) return finish(now - 7 * DAY_MS, now, '最近7天', m[0]);

  // 3) 周：先处理“上周三/上周日”，再按整周。
  const weekdayOf = (word) => {
    const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 0 };
    return map[word] ?? null;
  };
  const mondayOfThisWeek = () => {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    const offset = (d.getDay() + 6) % 7; // 周一=0 … 周日=6
    d.setDate(d.getDate() - offset);
    return d.getTime();
  };
  m = text.match(/上周\s*(?:周|星期)?\s*([一二三四五六日天1-7])/);
  if (m && weekdayOf(m[1]) !== null) {
    const wd = weekdayOf(m[1]);
    const monday = mondayOfThisWeek() - 7 * DAY_MS;
    const start = monday + ((wd + 6) % 7) * DAY_MS;
    return finish(start, start + DAY_MS - 1, '上周' + m[1], m[0]);
  }
  m = text.match(/(?:本|这)\s*(?:周|星期)/);
  if (m) {
    const monday = mondayOfThisWeek();
    return finish(monday, monday + 7 * DAY_MS - 1, '本周', m[0]);
  }
  m = text.match(/上周/);
  if (m) {
    const monday = mondayOfThisWeek() - 7 * DAY_MS;
    return finish(monday, monday + 7 * DAY_MS - 1, '上周', m[0]);
  }
  m = text.match(/(?:周|星期)\s*([一二三四五六日天1-7])/);
  if (m && weekdayOf(m[1]) !== null) {
    const wd = weekdayOf(m[1]);
    const today = startOfDay(0);
    const diff = (new Date(today).getDay() - wd + 7) % 7;
    const start = today - diff * DAY_MS;
    return finish(start, start + DAY_MS - 1, '周' + m[1], m[0]);
  }

  // 4) 完整日期：2026-12-03 / 2026年12月3日。
  m = text.match(/(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const label = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const range = fullDateRange(year, month, day, label, m[0]);
    if (range) return range;
  }

  // 5) 月-日：12-3 / 12月3日；未来日期视为去年。
  m = text.match(/(?<!\d)(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?(?!\d)/);
  if (m) {
    const month = Number(m[1]);
    const day = Number(m[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      let year = current.getFullYear();
      let start = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
      if (start > now) { year -= 1; start = new Date(year, month - 1, day, 0, 0, 0, 0).getTime(); }
      const label = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      return finish(start, start + DAY_MS - 1, label, m[0]);
    }
  }
  return null;
}

function asList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '')).filter(Boolean);
  if (value === null || value === undefined || value === '') return [];
  return [String(value)];
}

function fieldText(entry, spec) {
  if (!spec) return '';
  if (typeof spec === 'function') return String(spec(entry) ?? '');
  if (Array.isArray(spec)) {
    return spec.map((key) => (typeof key === 'function' ? key(entry) : asList(entry?.[key]))).flat().join(' ');
  }
  if (typeof spec === 'string') return asList(entry?.[spec]).join(' ');
  return '';
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function occurrencesIn(haystack, token) {
  const text = String(haystack ?? '');
  if (!text || !token) return 0;
  if (/^[a-z0-9]+$/.test(token)) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:$|[^a-z0-9])`, 'g');
    return (text.match(re) ?? []).length;
  }
  let count = 0;
  let from = 0;
  const needle = token;
  while (from <= text.length) {
    const hit = text.indexOf(needle, from);
    if (hit < 0) break;
    count += 1;
    from = hit + needle.length;
    if (count >= 5) break;
  }
  return count;
}

const SYNONYM_CACHE = new Map();
function synonymsOf(token) {
  const key = String(token ?? '');
  const hit = SYNONYM_CACHE.get(key);
  if (hit) return hit;
  const out = [key];
  for (const group of ALIAS_GROUPS) {
    if (group[0] === key) {
      for (const word of group.slice(1)) if (!out.includes(word)) out.push(word);
    }
  }
  SYNONYM_CACHE.set(key, out);
  return out;
}

/** 新近度：现在 1.5，60 天前约 0.93，一年前约 0.64。解析不了的时间按 0.5。 */
export function recencyFactor(at, now = Date.now()) {
  const ts = Date.parse(at);
  if (!Number.isFinite(ts)) return 0.5;
  const ageDays = Math.max(0, now - ts) / DAY_MS;
  return 0.6 + 0.9 * Math.exp(-ageDays / 60);
}

/**
 * 单条打分：命中密度 × 新近度 × 字段权重。
 * @returns {{score:number, matchedTokens:number, coverage:number, fieldScore:number, recency:number}}
 */
export function scoreEntry(entry, tokens, {
  now = Date.now(), fields = { title: 'title', people: 'people', place: 'place', tags: 'tags', text: ['review', 'thought'] }, atOf = (item) => item?.at,
} = {}) {
  const list = tokens instanceof Set ? [...tokens] : (Array.isArray(tokens) ? tokens : []);
  if (!list.length) return { score: 0, matchedTokens: 0, coverage: 0, fieldScore: 0, recency: 0 };
  // 每条只拼一次字段文本；同一 token 的别名只展开一次。10k 条时这是主要成本。
  const texts = {};
  for (const field of Object.keys(FIELD_WEIGHTS)) texts[field] = fieldText(entry, fields[field]);
  const prepared = list.map((token) => ({ token, words: synonymsOf(token) }));
  let fieldScore = 0;
  let matchedTokens = 0;
  for (const { words } of prepared) {
    let best = 0;
    let count = 0;
    for (const [field, weight] of Object.entries(FIELD_WEIGHTS)) {
      const text = texts[field];
      if (!text) continue;
      let hits = 0;
      for (const word of words) hits += occurrencesIn(text, word);
      if (hits > 0) {
        best = Math.max(best, weight);
        count += hits;
      }
    }
    if (best > 0) {
      matchedTokens += 1;
      fieldScore += best + Math.min(2, count - 1) * 0.2;
    }
  }
  if (!matchedTokens) return { score: 0, matchedTokens: 0, coverage: 0, fieldScore: 0, recency: 0 };
  const coverage = matchedTokens / list.length;
  const density = (fieldScore / (list.length * FIELD_WEIGHTS.title)) * (0.6 + 0.4 * coverage);
  const recency = recencyFactor(atOf(entry), now);
  return {
    score: Math.round(density * recency * 1000) / 10,
    matchedTokens,
    coverage,
    fieldScore,
    recency,
  };
}

function localDateKey(at) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function titleKey(entry) {
  return normalizeText(entry?.title).replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 同事件合并：同标题同日（日期取 at）× `revises`/`legacyOf` 链，只留最新一条，
 * 被合并掉的条数记到保留条的 `similarCount`。
 */
export function mergeSameEvent(entries, { atOf = (item) => item?.at } = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter(Boolean)
    .map((entry) => ({ entry, ts: Date.parse(atOf(entry)) || 0 }))
    .sort((a, b) => b.ts - a.ts);
  const kept = [];
  /** 被某条保留条取代的 id → 保留条 */
  const ownerOf = new Map();
  /** 同标题同日 → 保留条 */
  const dayOwners = new Map();
  for (const { entry } of list) {
    const id = String(entry?.id ?? '');
    const chainOwner = id ? ownerOf.get(id) : null;
    const key = titleKey(entry);
    const day = localDateKey(atOf(entry));
    const dayOwner = key && day ? dayOwners.get(`${day}|${key}`) : null;
    const owner = chainOwner || dayOwner || null;
    if (owner) {
      owner.similarCount = (Number(owner.similarCount) || 0) + 1;
      if (id) ownerOf.set(id, owner);
      continue;
    }
    const copy = { ...entry, similarCount: Number(entry.similarCount) || 0 };
    kept.push(copy);
    if (id) ownerOf.set(id, copy);
    if (key && day && !dayOwners.has(`${day}|${key}`)) dayOwners.set(`${day}|${key}`, copy);
    const refs = [copy.revises, ...(Array.isArray(copy.legacyOf) ? copy.legacyOf : [])]
      .map((ref) => String(ref ?? '').trim())
      .filter(Boolean);
    for (const ref of refs) ownerOf.set(ref, copy);
  }
  return kept;
}

function timeMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * 搜索入口：时间范围过滤 → 词命中打分 → 同事件合并 → 排序/截断。
 * @param {Array<object>} entries
 * @param {string} q
 * @param {{now?:number, limit?:number, merge?:boolean, fields?:object, atOf?:Function, from?:string, to?:string}} opts
 */
export function searchEntries(entries, q = '', {
  now = Date.now(), limit = 50, merge = true,
  fields = { title: 'title', people: 'people', place: 'place', tags: 'tags', text: ['review', 'thought'] },
  atOf = (item) => item?.at, from = '', to = '',
} = {}) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  const parsed = parseTimeQuery(q, now);
  const queryRest = parsed ? parsed.rest : String(q ?? '');
  const tokens = tokenizeQuery(queryRest);
  const fromMs = timeMs(from) ?? parsed?.fromMs ?? null;
  const toMs = timeMs(to) ?? parsed?.toMs ?? null;
  const inRange = list.filter((entry) => {
    const ts = Date.parse(atOf(entry));
    if (!Number.isFinite(ts)) return false;
    if (fromMs !== null && ts < fromMs) return false;
    if (toMs !== null && ts > toMs) return false;
    return true;
  });
  const hasTokens = tokens.size > 0;
  const scored = [];
  for (const entry of inRange) {
    const result = hasTokens
      ? scoreEntry(entry, tokens, { now, fields, atOf })
      : { score: Math.round(recencyFactor(atOf(entry), now) * 100) / 10, matchedTokens: 0, coverage: 0, fieldScore: 0 };
    if (hasTokens && result.score <= 0) continue;
    scored.push({ entry, score: result.score, matchedTokens: result.matchedTokens, coverage: result.coverage });
  }
  // 同分时新条目优先；不用 localeCompare，避免依赖宿主 locale。
  scored.sort((a, b) => (b.score - a.score) || ((Date.parse(atOf(b.entry)) || 0) - (Date.parse(atOf(a.entry)) || 0)));
  const withMeta = scored.map(({ entry, score, matchedTokens, coverage }) => ({
    ...entry,
    score,
    ...(hasTokens ? { matchedTokens, coverage: Math.round(coverage * 100) / 100 } : {}),
  }));
  const merged = merge === false ? withMeta : mergeSameEvent(withMeta, { atOf });
  const max = Math.max(1, Number(limit) || 50);
  return merged.slice(0, max);
}
