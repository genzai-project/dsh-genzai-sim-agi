/**
 * @file src/memory-recall.js
 * @role P62-R8 主动回忆（纯逻辑）：词法粗筛 → 可选向量精排 → 1–3 行指针
 * @exports RECALL_DEFAULTS, planRecall
 * @depends ./memory-search.js（tokenizeQuery 分词 / mergeSameEvent 同事件合并）、
 *          ./memory-digest.js（scoreLongRecall 词法打分）、./memory-v2.js（canSeeScope 隐私 scope）
 * @note 只吃索引元数据（id/title/at/scope/people/place/tags），**不读正文、不读盘、不联网**；
 *       返回 `{ lines, ids, mode, usedChars }`，每行 = 日期 + 标题 + id + 一句为什么相关，合计 ≤ budgetChars。
 *       不传 `embedding` 时同步返回；传了 `embedding` 时返回 Promise（只重排词法前 N 条），
 *       超时 / 报错 / provider 不可用一律自动退回纯词法，mode 仍是 'lexical'。
 * @ai 改这里前：① 不要把 review/thought/短时正文拼进 line 或向量文本；② 指针 id 必须原样来自条目；
 *      ③ 隐私过滤只认 canSeeScope（不要自己写 scope 判断）；④ 向量只重排词法前 N（默认 20），排序要稳定。
 */
import { mergeSameEvent, tokenizeQuery } from './memory-search.js';
import { focusTokens, scoreLongRecall } from './memory-digest.js';
import { canSeeScope } from './memory-v2.js';

export const RECALL_DEFAULTS = Object.freeze({
  budgetChars: 300,
  maxItems: 3,
  minScore: 4,
  vectorTopN: 20,
  vectorTimeoutMs: 800,
});

const TITLE_MAX = 40;
const ID_MAX = 80;

function positive(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 索引元数据脱敏：去本机路径、把 token=xxx 打码；正文永远不进来。 */
function redact(value) {
  return String(value ?? '')
    .replace(/[A-Za-z]:\\[^\s｜，。；、）)]+/g, '…')
    .replace(/(?:^|[\s（(])((?:\/(?:[^\s/]+)){2,})/g, '$1 …')
    .replace(/\b(Bearer|token|secret|password|令牌|密钥)\s*[=:：]\s*\S+/gi, '$1=***');
}

function cleanMeta(value, max) {
  return redact(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\n\t]+/g, ' ')
    .replace(/[｜|]/g, '／')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function asList(value) {
  if (Array.isArray(value)) return value.map((item) => cleanMeta(item, 24)).filter(Boolean).slice(0, 12);
  if (value === null || value === undefined || value === '') return [];
  return [cleanMeta(value, 24)].filter(Boolean);
}

function safeId(value) {
  const id = String(value ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '');
  return id.slice(0, ID_MAX);
}

/** 只保留可排序的时间串（保留时分，同事件合并/同分排序要用）；显示时再截到日期。 */
function atOf(entry) {
  const at = String(entry?.at ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(at)) return at.slice(0, 40);
  const time = Array.isArray(entry?.time) ? entry.time[0] : entry?.time;
  const text = String(time ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 40);
  const created = String(entry?.createdAt ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}/.test(created) ? created.slice(0, 40) : '';
}

function dateText(at) {
  return /^\d{4}-\d{2}-\d{2}/.test(String(at ?? '')) ? String(at).slice(0, 10) : '日期未知';
}

/**
 * 只保留“能当指针”的元数据：正文（review/thought/summary/story…）一律不复制，
 * 这样后续打分、合并、向量化都没有机会读到正文。
 */
function indexEntryOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = safeId(raw.id);
  if (!id) return null;
  return {
    id,
    title: cleanMeta(raw.title, TITLE_MAX),
    at: atOf(raw),
    scope: String(raw.scope ?? '').trim(),
    people: asList(raw.people),
    place: asList(raw.place),
    tags: asList(raw.tags),
  };
}

function dedupeEntries(entries) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const entry = indexEntryOf(raw);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

function scopeFilter(entry, { key, allowedGroups }) {
  if (key === null || key === undefined) return true;
  return canSeeScope(entry.scope, key, { allowedGroups: Array.isArray(allowedGroups) ? allowedGroups : [] });
}

function matchedTokensOf(entry, tokens) {
  const fields = new Set([
    ...focusTokens(entry.title),
    ...focusTokens(entry.people.join(' ')),
    ...focusTokens(entry.place.join(' ')),
    ...focusTokens(entry.tags.join(' ')),
  ]);
  const hits = [];
  for (const token of tokens) if (fields.has(token)) hits.push(token);
  return hits;
}

function reasonOf(entry, tokens) {
  const hits = matchedTokensOf(entry, tokens).slice(0, 2);
  return hits.length ? `因为你提到「${hits.join('」「')}」` : '和这次的事有关';
}

function formatLine({ entry, tokens }) {
  const date = dateText(entry.at);
  const title = entry.title || '（无标题）';
  return `- ${date}｜${title}｜id=${entry.id}｜${reasonOf(entry, tokens)}`;
}

/** 稳定排序：分数高的在前，同分按时间倒序，再按 id。 */
function sortRanked(a, b) {
  return (b.score - a.score)
    || String(b.entry.at).localeCompare(String(a.entry.at))
    || String(a.entry.id).localeCompare(String(b.entry.id));
}

/** 词法粗筛：memory-search 分词 + memory-digest.scoreLongRecall；返回去重/合并后的候选。 */
function lexicalPlan({ focusText, entries, minScore, key, allowedGroups }) {
  const tokens = tokenizeQuery(focusText);
  if (!tokens.size) return { tokens, ranked: [] };
  const scored = [];
  for (const entry of dedupeEntries(entries)) {
    if (!scopeFilter(entry, { key, allowedGroups })) continue;
    const score = scoreLongRecall(entry, tokens);
    if (score < minScore) continue;
    scored.push({ ...entry, score });
  }
  // 同事件合并：同标题同日只留最新一条（复用 memory-search 的 helper，不重写规则）。
  const merged = mergeSameEvent(scored, { atOf: (item) => item?.at || '' });
  return { tokens, ranked: merged.map((entry) => ({ entry, score: entry.score, tokens })).sort(sortRanked) };
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na <= 0 || nb <= 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function vectorTextOf(entry) {
  return [entry.title, entry.people.join(' '), entry.place.join(' '), entry.tags.join(' ')]
    .filter(Boolean)
    .join(' ')
    .slice(0, 400);
}

function withTimeout(promise, ms) {
  if (!(ms > 0)) return promise;
  let timer = null;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('RECALL_EMBED_TIMEOUT')), ms);
  });
  return Promise.race([promise, limit]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * 可选向量精排：只对词法前 N 条算余弦，超时/报错/形状不对 → 返回 null（调用方退词法）。
 * `embedding.embed(texts)` 可以同步返回数组，也可以返回 Promise。
 */
async function vectorRanked(base, { focusText, embedding, vectorTopN, vectorTimeoutMs }) {
  const top = base.ranked.slice(0, vectorTopN);
  if (!top.length) return null;
  const texts = [String(focusText ?? '').slice(0, 800), ...top.map((item) => vectorTextOf(item.entry))];
  const timeoutMs = positive(embedding?.timeoutMs ?? vectorTimeoutMs, RECALL_DEFAULTS.vectorTimeoutMs, 1, 60_000);
  let vectors;
  try {
    vectors = await withTimeout(Promise.resolve(embedding.embed(texts)), timeoutMs);
  } catch {
    return null;
  }
  if (!Array.isArray(vectors) || vectors.length !== texts.length || !Array.isArray(vectors[0])) return null;
  const focusVector = vectors[0];
  const reranked = top
    .map((item, index) => ({ ...item, vec: cosine(focusVector, vectors[index + 1]) }))
    .sort((a, b) => (b.vec - a.vec) || sortRanked(a, b));
  return { tokens: base.tokens, ranked: reranked };
}

function pickLines(ranked, { budgetChars, maxItems, mode }) {
  const lines = [];
  const ids = [];
  for (const item of ranked) {
    if (ids.length >= maxItems) break;
    const line = formatLine(item);
    const used = lines.length ? lines.join('\n').length + 1 + line.length : line.length;
    if (used > budgetChars) break;
    lines.push(line);
    ids.push(item.entry.id);
  }
  return { lines, ids, mode, usedChars: lines.join('\n').length };
}

/**
 * 主动回忆：只在相关时给 1–3 行指针；无命中返回空数组（不出现）。
 *
 * @param {{
 *   focusText?: string,
 *   entries?: Array<object>,
 *   budgetChars?: number, maxItems?: number, minScore?: number, now?: number,
 *   embedding?: { embed: (texts: string[]) => Array<number[]> | Promise<Array<number[]>>, timeoutMs?: number } | null,
 *   key?: string|null, allowedGroups?: string[],
 * }} options
 *   entries 由调用方按范围取好（长时/关键索引）；`key` 传了才再做一次 canSeeScope 过滤
 *   （main 传 '' = 全部可见；不传 = 信任调用方已过滤）。
 * @returns {{lines:string[], ids:string[], mode:'lexical'|'vector', usedChars:number}
 *          | Promise<{lines:string[], ids:string[], mode:'lexical'|'vector', usedChars:number}>}
 *   不传 embedding → 同步对象；传 embedding → Promise（失败/超时/Promise 未兑现都退词法）。
 */
export function planRecall({
  focusText = '',
  entries = [],
  budgetChars = RECALL_DEFAULTS.budgetChars,
  maxItems = RECALL_DEFAULTS.maxItems,
  minScore = RECALL_DEFAULTS.minScore,
  now = Date.now(),
  embedding = null,
  vectorTopN = RECALL_DEFAULTS.vectorTopN,
  key = null,
  allowedGroups = [],
} = {}) {
  const limits = {
    budgetChars: positive(budgetChars, RECALL_DEFAULTS.budgetChars, 1, 2000),
    maxItems: positive(maxItems, RECALL_DEFAULTS.maxItems, 1, 10),
    minScore: positive(minScore, RECALL_DEFAULTS.minScore, 1, 1000),
  };
  const empty = { lines: [], ids: [], mode: 'lexical', usedChars: 0 };
  if (!String(focusText ?? '').trim() || !Array.isArray(entries) || !entries.length) return empty;
  const base = lexicalPlan({
    focusText: String(focusText).slice(0, 4000),
    entries,
    minScore: limits.minScore,
    key,
    allowedGroups,
  });
  const lexical = pickLines(base.ranked, { ...limits, mode: 'lexical' });
  if (!embedding || typeof embedding.embed !== 'function') return lexical;
  return (async () => {
    const refined = await vectorRanked(base, {
      focusText,
      embedding,
      vectorTopN: positive(vectorTopN, RECALL_DEFAULTS.vectorTopN, 1, 100),
      vectorTimeoutMs: RECALL_DEFAULTS.vectorTimeoutMs,
    });
    if (!refined) return lexical;
    return pickLines(refined.ranked, { ...limits, mode: 'vector' });
  })();
}
