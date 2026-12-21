/**
 * @file src/memory-digest.js
 * @role 记忆入口（提示词）与 checklist（工具）：提示词只给入口；清单/正文都由角色用工具读
 * @exports MEMORY_DIGEST_DEFAULTS, MEMORY_POINTER_TEXT, RECENT_MEMORY_DEFAULTS, RECENT_MEMORY_MAX_ROUNDS,
 *          renderMemoryDigest, renderMemoryDigestSections,
 *          renderMemoryChecklist, renderMemoryChecklistSections, renderRecentMemorySections,
 *          scoreLongRecall, focusTokens
 * @depends ./memory-v2.js, ./memory-write-service.js, ./memory-clarity.js, ./bili-lists.js, ./data-home.js
 * @note 提示词不注入清单或正文；6–10 标“必读”，1–5 标“可读”，0 分不列（只在 checklist 工具里）。
 *       角色先 home_memory_deep(layer="checklist")，再按 layer/roundId/id + full=true 读正文。
 *       P52-R4：renderRecentMemorySections 是派生渲染（只读短时/标题缓存，不写文件），
 *       给主循环 wait/tick/resume、QQ 主人私聊续聊、B站 唤醒的事件块用；可见性沿用 shortKeysFor。
 */
import fs from 'node:fs';
import {
  readShortTerm, groupShortTermRounds, readShortTermTitles,
  readLongTermIndex, readCriticalIndex, canSeeScope, roundVisibleForKey, shortKeysFor,
} from './memory-v2.js';
import { readClarityStore } from './memory-write-service.js';
import { clarityValueFor } from './memory-clarity.js';
import { STOP_BIGRAMS } from './memory-search.js';
import { parseSessionKey } from './qq-key.js';
import { wechatSceneLabel } from './memory-labels.js';
import { resolveMemoryReader, isKnownMemoryReader } from './role-runtime/memory-policy.js';
import { hasVacuumSecret } from './memory-policy.js';
import { createBiliAccessPolicyFromConfigs } from './bili-lists.js';
import { resolveDataHome, dataPaths } from './data-home.js';

/**
 * P77-S8：提示/注入渲染前再滤一次 B站名单。
 * 黑名单加入前的旧 bili/bili-dm 短时记录不删；但渲染时若记录带可靠 speakerId（B站 mid）且命中黑名单
 * （管理员/主人豁免），就不进提示词。缺失/非法 speakerId 的旧自由文本无法逐人识别 → 边界 B-04，不声称覆盖。
 */
function filterBiliListedRecords(records) {
  if (!Array.isArray(records) || !records.length) return records;
  let policy = null;
  try {
    const paths = dataPaths(resolveDataHome());
    const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
    const bili = read(paths.biliConfig);
    const unified = read(paths.pluginConfig);
    policy = createBiliAccessPolicyFromConfigs({ bili, unified });
  } catch { policy = null; }
  if (!policy) return records;
  return records.filter((record) => {
    if (!record || typeof record !== 'object') return false;
    const isBili = record.kind === 'bili' || record.key === 'bili-dm';
    if (!isBili) return true;
    return !policy.isBlacklisted(record.speakerId);
  });
}

/** P59-R11：新旧 QQ 会话键统一成 `group:<id>` / `private:<id>` 再比较（其余 key 原样）。 */
function legacyView(raw) {
  const parsed = parseSessionKey(raw);
  return parsed ? `${parsed.kind}:${parsed.id}` : String(raw ?? '').trim();
}
function sameSessionKey(a, b) {
  return String(a ?? '') === String(b ?? '') || legacyView(a) === legacyView(b);
}
function keyVariants(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const view = legacyView(text);
  return view && view !== text ? [text, view] : [text];
}

/** 提示词里只放这一句入口；清单和正文都由角色用工具读。 */
export const MEMORY_POINTER_TEXT = [
  '【记忆 · 入口】',
  '> 清单：home_memory_deep(layer="checklist")；正文：短时 roundId + full=true，长时/关键用 id。不要凭旧上下文。',
].join('\n');

export const MEMORY_DIGEST_DEFAULTS = Object.freeze({
  // 清单很小；保留这些键兼容旧配置，preview/recall 不再用于注入正文。
  short: 30000,
  long: 10000,
  longCatalog: 7000,
  longRecall: 3000,
  critical: 10000,
  preview: 300,
  recallEntry: 800,
  maxRecall: 3,
  total: 50000,
});

// P52-R9：停用 bigram 收敛到 src/memory-search.js（检索与清单共用一份），这里不再各自维护。

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

function normalizeBudgets(input = {}) {
  const b = input && typeof input === 'object' ? input : {};
  return {
    short: num(b.short, MEMORY_DIGEST_DEFAULTS.short),
    long: num(b.long, MEMORY_DIGEST_DEFAULTS.long),
    longCatalog: num(b.longCatalog, MEMORY_DIGEST_DEFAULTS.longCatalog),
    longRecall: num(b.longRecall, MEMORY_DIGEST_DEFAULTS.longRecall),
    critical: num(b.critical, MEMORY_DIGEST_DEFAULTS.critical),
    preview: num(b.preview, MEMORY_DIGEST_DEFAULTS.preview),
    recallEntry: num(b.recallEntry, MEMORY_DIGEST_DEFAULTS.recallEntry),
    maxRecall: num(b.maxRecall, MEMORY_DIGEST_DEFAULTS.maxRecall),
    total: num(b.total, MEMORY_DIGEST_DEFAULTS.total),
  };
}

function clean(value, max = 4000) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

function fmtClock(at) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return '';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtDate(at) {
  const text = String(at ?? '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

function sceneOf(round = {}, { ownerQQ = '' } = {}) {
  const key = legacyView(round.key);
  if (key === 'console') return '主循环';
  if (key === 'bili-dm') return 'B站私信';
  // P77-FIX2：微信键不能整串当场景名；提示词/清单里也统一显示短名（键本身不变）。
  if (String(key ?? '').startsWith('wechat:')) return wechatSceneLabel(round);
  if (key.startsWith('mobile:group:')) return clean(round.groupName || round.scene || '手机群聊', 30) || '手机群聊';
  if (key.startsWith('private:')) return ownerQQ && key === `private:${ownerQQ}` ? 'QQ私聊（主人）' : 'QQ私聊';
  if (key.startsWith('group:')) return clean(round.groupName || round.scene || 'QQ群聊', 30) || 'QQ群聊';
  if (round.kind === 'bili') return 'B站';
  if (round.kind === 'pet' || key === 'pet') return '桌宠';
  if (round.kind === 'wechat') return wechatSceneLabel(round);
  if (round.kind === 'private') return 'QQ私聊';
  return clean(round.scene || round.groupName || 'QQ群聊', 30) || '对话';
}

function titleOfRound(round, titles) {
  return clean(titles?.[round.id]?.title, 80);
}

function priorityLabel(value) {
  return Number(value) >= 6 ? '必读' : '可读';
}

function digestMode(mode, platform) {
  const wanted = String(mode ?? '').trim();
  // P73-S5：wechat 模式只列当前微信会话自己的记忆（key 精确匹配），不混 QQ/B站/别的私聊。
  if (['owner', 'qq', 'bili', 'work', 'all', 'wechat'].includes(wanted)) return wanted;
  if (platform === 'main') return 'owner';
  if (platform === 'qq') return 'qq';
  if (platform === 'bili') return 'bili';
  if (platform === 'work') return 'work';
  if (platform === 'wechat') return 'wechat';
  return 'all';
}

/**
 * P74-R3：把旧的 mode/platform/key 组合解析成唯一的策略读者 + 当前会话 key + 访问模式。
 * - platform=main（主循环提示词）→ main，默认只注入内围；清单/按需读取传 accessMode='on-demand'。
 * - platform=qq/wechat 或 resolved=qq/wechat → 由当前 key 解析读者（本会话 default；不含任何“别处”）。
 * - platform=bili → bili 读自己的 bili/bili-dm；work → work 读自己的任务/平台桶。
 * - 普通/管理员 QQ/微信私聊都按本会话读者处理；管理员 on-demand 查询是 R4。
 */
function resolveDigestView({ mode = '', platform = 'qq', key = '', accessMode = 'default', reader: explicitReader = '' } = {}) {
  const resolved = digestMode(mode, platform);
  const current = String(key ?? '').trim();
  let reader = '';
  let viewKey = current;
  if (resolved === 'owner') {
    if (platform === 'main') { reader = 'main'; viewKey = ''; }
    else if (!current) return { reader: '', resolved, key: '', mode: 'default', empty: true };
    else { reader = resolveMemoryReader({ id: platform === 'wechat' ? 'wechat' : 'qq' }, current); }
  } else if (resolved === 'qq') {
    reader = resolveMemoryReader({ id: 'qq' }, current);
  } else if (resolved === 'wechat') {
    reader = resolveMemoryReader({ id: 'wechat' }, current);
  } else if (resolved === 'bili') {
    reader = 'bili'; viewKey = current || 'bili';
  } else if (resolved === 'work') {
    reader = 'work'; viewKey = 'work';
  } else if (resolved === 'all') {
    if (platform === 'work') { reader = 'work'; viewKey = 'work'; }
    else if (platform === 'main' || platform === 'owner' || !platform) { reader = 'main'; viewKey = ''; }
    else { reader = resolveMemoryReader({ id: platform === 'wechat' ? 'wechat' : platform }, current); }
  }
  // R4：主人本人管理员私聊（显式传入 owner-qq-private / owner-wechat-private）与主循环可按需直查；其他读者一律 default。
  if (explicitReader && isKnownMemoryReader(explicitReader)) {
    reader = String(explicitReader).trim();
    if (!viewKey && current) viewKey = current;
  }
  if (!reader) return { reader: '', resolved, key: '', mode: 'default', empty: true };
  const onDemandReader = reader === 'main' || reader === 'owner-qq-private' || reader === 'owner-wechat-private';
  const effectiveMode = onDemandReader && accessMode === 'on-demand' ? 'on-demand' : 'default';
  return { reader, resolved, key: viewKey, mode: effectiveMode, empty: resolved === 'work' && mode === 'work' };
}

function shortTitleForMode(mode) {
  if (mode === 'bili') return '【短时 · B站自己的】';
  if (mode === 'all') return '【短时 · 可读范围】';
  return '【短时 · 本会话】';
}

function roundHasVacuum(round, titles) {
  const title = clean(titles?.[round.id]?.title, 200);
  if (title && hasVacuumSecret(title)) return true;
  return (round.messages ?? []).some((item) => hasVacuumSecret(item?.text));
}

function entryHasVacuum(entry) {
  const text = [entry?.title, entry?.summary, Array.isArray(entry?.people) ? entry.people.join(' ') : '', Array.isArray(entry?.place) ? entry.place.join(' ') : '', Array.isArray(entry?.tags) ? entry.tags.join(' ') : ''].join('\n');
  return hasVacuumSecret(text);
}

/** 本地日（YYYY-MM-DD），用于“同一天同一场景”合并；不依赖 UTC 切片。 */
function dayKeyOf(at) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return String(at ?? '').slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * P52-R6：只改“怎么看”，不改记录/轮次/id。
 * 同一天同一场景里 **≤2 条**的轮次（至少 2 轮）合并成一行“当日流水”；>2 条的轮次保持原样一行一条。
 */
function shortBlockEntries(rounds, { ownerQQ, store, titles, now }) {
  const visible = [];
  for (const round of rounds) {
    const value = clarityValueFor(store.short?.[round.id], { since: round.endedAt, now, periodDays: 1 });
    if (value <= 0) continue;
    visible.push({ round, value, title: titleOfRound(round, titles) });
  }
  const groupKeyOf = (item) => `${dayKeyOf(item.round.startedAt)}|${sceneOf(item.round, { ownerQQ })}`;
  const buckets = new Map();
  for (const item of visible) {
    if ((item.round.messages ?? []).length > 2) continue;
    const key = groupKeyOf(item);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const merged = new Set([...buckets.entries()].filter(([, items]) => items.length >= 2).map(([key]) => key));
  const entries = [];
  const emitted = new Set();
  for (const item of visible) {
    const key = groupKeyOf(item);
    if ((item.round.messages ?? []).length <= 2 && merged.has(key)) {
      if (emitted.has(key)) continue;
      emitted.add(key);
      entries.push({ kind: 'flow', key, items: buckets.get(key) ?? [] });
      continue;
    }
    entries.push({ kind: 'round', ...item });
  }
  return entries;
}

function shortBlock(characterDir, {
  reader, key, accessMode, mode, ownerQQ, platform, now, budgets, store, titles, excludeKeys = [],
}) {
  if (!reader) return '';
  const excluded = new Set((Array.isArray(excludeKeys) ? excludeKeys : []).map((item) => String(item)));
  // R3：主循环读全部后按 policy 过滤（默认只内围；on-demand 可读全部非真空）；其他读者只读本会话/本平台桶。
  let records = [];
  const readAllForFilter = reader === 'main'
    || (accessMode === 'on-demand' && (reader === 'owner-qq-private' || reader === 'owner-wechat-private'));
  if (readAllForFilter) {
    records = readShortTerm(characterDir, { hours: 24 * 365, maxEvents: 5000, now });
  } else {
    const keys = shortKeysFor({ reader }, key, {});
    for (const item of keys) {
      records.push(...readShortTerm(characterDir, { key: item, hours: 24 * 365, maxEvents: 5000, now }));
    }
  }
  records = filterBiliListedRecords(records);
  if (!records.length) return '';
  const rounds = groupShortTermRounds(records, { gapMinutes: 30, limit: 0 })
    .filter((round) => !excluded.has(String(round.key ?? '')))
    .filter((round) => roundVisibleForKey(round, null, key, { reader, mode: accessMode }))
    .filter((round) => !roundHasVacuum(round, titles))
    .sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)));
  const cap = platform === 'main' ? Math.min(budgets.short, 4000) : budgets.short;
  const lines = [];
  const unnamed = [];
  let used = 0;
  for (const entry of shortBlockEntries(rounds, { ownerQQ, store, titles, now })) {
    if (entry.kind === 'flow') {
      const items = entry.items;
      const top = Math.max(...items.map((item) => item.value));
      const first = items[0].round;
      const detail = items
        .map((item) => `${item.title || '未命名'}（清晰${item.value}，id=${item.round.id}）`)
        .join('、');
      const line = `- [${priorityLabel(top)}·清晰${top}] ${fmtClock(first.startedAt).slice(0, 5)}｜${sceneOf(first, { ownerQQ })}｜当日流水 ${items.length} 轮：${detail}`;
      if (used + line.length > cap) break;
      lines.push(line);
      used += line.length + 1;
      for (const item of items) {
        if (!item.title && unnamed.length < 5) unnamed.push(item.round.id);
      }
      continue;
    }
    const { round, value, title } = entry;
    const shown = title || '未命名';
    const count = (round.messages ?? []).length;
    const line = `- [${priorityLabel(value)}·清晰${value}] ${shown}｜${fmtClock(round.startedAt)}｜${sceneOf(round, { ownerQQ })}｜id=${round.id}${count ? `｜${count}条` : ''}`;
    if (used + line.length > cap) break;
    lines.push(line);
    used += line.length + 1;
    if (!title && unnamed.length < 5) unnamed.push(round.id);
  }
  if (!lines.length) return '';
  if (unnamed.length) lines.push(`未命名：${unnamed.map((id) => `id=${id}`).join('、')}（可 action="name-short" 取名）`);
  return [shortTitleForMode(mode), ...lines].join('\n');
}

/** 中文二元组 + 英文/数字词；停用二元组剔掉，避免“这个/什么”乱命中。 */
export function focusTokens(text) {
  const out = new Set();
  const raw = String(text ?? '').toLowerCase();
  for (const match of raw.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) out.add(match[0]);
  for (const run of raw.replace(/[^\u4e00-\u9fff]+/g, ' ').split(/\s+/)) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(bigram)) out.add(bigram);
    }
  }
  return out;
}

function fieldTokens(value) {
  return focusTokens(value);
}

/** 长时相关度打分：只用于给清单标“★相关”，不读正文。 */
export function scoreLongRecall(entry, tokens) {
  if (!(tokens instanceof Set) || !tokens.size || !entry) return 0;
  const count = (value, weight) => {
    const set = fieldTokens(value);
    let score = 0;
    for (const token of tokens) if (set.has(token)) score += weight;
    return score;
  };
  let score = 0;
  score += count(entry.title, 6);
  score += count((entry.people ?? []).join(' '), 4);
  score += count((entry.place ?? []).join(' '), 3);
  score += count((entry.tags ?? []).join(' '), 3);
  return score;
}

function longBlock(characterDir, {
  key, accessMode, reader, now, budgets, store, focusText, autoRecall,
}) {
  const tokens = autoRecall ? focusTokens(clean(focusText, 4000)) : new Set();
  const entries = readLongTermIndex(characterDir).entries
    .filter((entry) => canSeeScope(entry.scope, key, { mode: accessMode, reader, writer: entry.subsystem }))
    .filter((entry) => !entryHasVacuum(entry))
    .map((entry) => ({
      ...entry,
      clarity: clarityValueFor(store.long?.[entry.id], { since: entry.at, now, periodDays: 7 }),
      score: tokens.size ? scoreLongRecall(entry, tokens) : 0,
    }))
    .filter((entry) => entry.clarity > 0)
    .sort((a, b) => (b.score - a.score) || String(b.at).localeCompare(String(a.at)));
  const lines = [];
  let used = 0;
  for (const entry of entries) {
    const people = (entry.people ?? []).filter(Boolean).slice(0, 3).join('、');
    const place = (entry.place ?? []).filter(Boolean).slice(0, 2).join('、');
    const related = tokens.size && entry.score >= 4 ? '｜★相关' : '';
    const line = `- [${priorityLabel(entry.clarity)}·清晰${entry.clarity}] ${fmtDate(entry.at) || '日期未知'}｜${clean(entry.title, 60) || '（无标题）'}${people ? `｜${people}` : ''}${place ? `｜${place}` : ''}｜id=${entry.id}${related}`;
    if (used + line.length > budgets.longCatalog) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? ['【长时 · 目录】', ...lines].join('\n') : '';
}

function criticalBlock(characterDir, { key, accessMode, reader, budgets }) {
  const entries = readCriticalIndex(characterDir).entries
    .filter((entry) => canSeeScope(entry.scope, key, { mode: accessMode, reader, writer: entry.subsystem }))
    .filter((entry) => entry.category !== 'secrets') // 真空：密钥类关键记忆对任何读者都不进索引
    .filter((entry) => !entryHasVacuum(entry));
  if (!entries.length) return '';
  const lines = [];
  let used = 0;
  for (const entry of entries.slice(-80)) {
    const when = String(entry.time?.[0] || entry.createdAt || '').slice(0, 10);
    const cat = entry.categoryLabel || entry.category || '关键';
    const line = `- [关键] ${when || '日期未知'}｜${clean(cat, 20)}｜${clean(entry.title, 50) || '（无标题）'}｜id=${entry.id}`;
    if (used + line.length > budgets.critical) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? ['【关键 · 索引】', ...lines].join('\n') : '';
}

function headerForMode(mode) {
  if (mode === 'wechat') {
    return [
      '【记忆 · 微信本会话】',
      '> 只列这个微信会话自己的记忆；私聊、别的群、QQ/B站 的内容不在这里。',
      '> 只给线索，不注入正文。[必读]=清晰6–10，[可读]=1–5；0 分不列。读正文：home_memory_deep(layer="short", roundId="…", full=true)；长时/关键用 id。',
    ].join('\n');
  }
  if (mode === 'bili') {
    return [
      '【记忆 · B站自己的】',
      '> 只列 B站活动 + B站私信（bili-dm）的短时/长时/关键；QQ 的内容不在这里。',
      '> 只给线索，不注入正文。[必读]=清晰6–10，[可读]=1–5；0 分不列。读正文：home_memory_deep(layer="short", roundId="…", full=true)；长时/关键用 id。',
    ].join('\n');
  }
  if (mode === 'all') {
    return [
      '【记忆 · 可读范围清单】',
      '> 主循环默认只列内围；按需读取（home_memory_deep）可看全部非真空记忆。只给线索，不注入正文。[必读]=清晰6–10，[可读]=1–5。',
      '> 读正文：home_memory_deep(layer="short", roundId="…", full=true)；长时/关键用 id。',
    ].join('\n');
  }
  return [
    '【记忆 · 本会话】',
    '> 只列这个会话自己的记忆；别的私聊/群/B站 不在这里。',
    '> 只给线索，不注入正文。[必读]=清晰6–10，[可读]=1–5；0 分不列。读正文：home_memory_deep(layer="short", roundId="…", full=true)；长时/关键用 id。',
  ].join('\n');
}

function accessBlock(lines = []) {
  const list = Array.isArray(lines) ? lines : [];
  const grants = list.filter((item) => item?.kind === 'grant');
  const denied = list.filter((item) => item?.kind === 'denied');
  const out = [];
  if (grants.length) {
    out.push('【跨会话记忆 · 主人同意】');
    for (const item of grants.slice(0, 5)) {
      out.push(`- [必读] ${clean(item.title, 60) || '（未命名授权）'}｜用 home_memory_deep(action="read", layer="grant", grantId="${clean(item.grantId, 80)}") 读一次；读过即失效。`);
    }
  }
  if (denied.length) {
    out.push('【跨会话申请 · 结果】');
    for (const item of denied.slice(0, 5)) {
      out.push(`- ${clean(item.requestId, 80)}：主人没同意（${clean(item.reason, 120) || '没给理由'}）。`);
    }
  }
  return out.join('\n');
}

/**
 * @param {string} characterDir
 * @param {{key?:string, platform?:string, mode?:'owner'|'qq'|'bili'|'work'|'all',
 *          ownerQQ?:string, focusText?:string, now?:number,
 *          budgets?:object, autoRecall?:boolean, allowedGroups?:string[],
 *          readMode?:'default'|'on-demand',
 *          accessLines?:Array<{kind:'grant'|'denied', grantId?:string, requestId?:string, title?:string, reason?:string}>}} options
 */
export function renderMemoryChecklistSections(characterDir, {
  key = '', platform = 'qq', mode = '', ownerQQ = '', focusText = '', now = Date.now(),
  budgets = {}, autoRecall = true, accessLines = [], excludeKeys = [], readMode = 'default', reader = '',
} = {}) {
  const empty = { short: '', long: '', critical: '', access: '', text: '', chars: 0 };
  if (!characterDir || !fs.existsSync(characterDir)) return empty;
  const resolvedMode = digestMode(mode, platform);
  const owner = String(ownerQQ ?? '').trim();
  // R3：唯一策略读者；prompt 模式 work 仍为空（保持“工作提示词不注入记忆”），清单读取交给 policy 判定。
  if (resolvedMode === 'work' && mode === 'work') return empty;
  const view = resolveDigestView({ mode, platform, key, accessMode: readMode, reader });
  if (view.empty || !view.reader) return empty;
  const budget = normalizeBudgets(budgets);
  const store = readClarityStore(characterDir, { now });
  const titles = readShortTermTitles(characterDir).entries ?? {};
  const access = accessBlock(accessLines);
  const short = shortBlock(characterDir, {
    reader: view.reader, key: view.key, accessMode: view.mode, mode: resolvedMode,
    ownerQQ: owner, platform, now, budgets: budget, store, titles, excludeKeys,
  });
  const long = longBlock(characterDir, { key: view.key, accessMode: view.mode, reader: view.reader, now, budgets: budget, store, focusText, autoRecall });
  const critical = criticalBlock(characterDir, { key: view.key, accessMode: view.mode, reader: view.reader, budgets: budget });
  const parts = [access, short, long, critical].filter(Boolean);
  if (!parts.length) return { ...empty, short, long, critical, access };
  const header = headerForMode(resolvedMode);
  let text = [header, ...parts].join('\n\n');
  if (text.length > budget.total) text = `${text.slice(0, budget.total)}…`;
  text = `${text}\n`;
  return { short, long, critical, access, text, chars: text.length };
}

/** 工具用：返回完整清单（只有线索/id，没有正文）。提示词不调用这个。 */
export function renderMemoryChecklist(characterDir, options = {}) {
  return renderMemoryChecklistSections(characterDir, options).text;
}

/** 提示词用：只返回入口（+ 若有主人同意/拒绝的跨会话申请元数据行；不含记忆正文）。 */
export function renderMemoryDigestSections(characterDir, options = {}) {
  const empty = { short: '', long: '', critical: '', access: '', text: '', chars: 0 };
  if (!characterDir || !fs.existsSync(characterDir)) return empty;
  const access = accessBlock(options?.accessLines);
  const text = access ? `${MEMORY_POINTER_TEXT}\n\n${access}\n` : `${MEMORY_POINTER_TEXT}\n`;
  return { ...empty, access, text, chars: text.length };
}

export function renderMemoryDigest(characterDir, options = {}) {
  return renderMemoryDigestSections(characterDir, options).text;
}

// ── P52-R4：最近记忆（派生渲染，不新增存储） ────────────────────────────────

export const RECENT_MEMORY_DEFAULTS = Object.freeze({
  limitChars: 800,
  maxRounds: 6,
  minRounds: 2,
  gapMinutes: 30,
  titleChars: 60,
});

/**
 * 单块最多几轮（硬顶，防配置失控把提示词撑爆）。
 * P58-R7：原先是 10。宽窗默认 12–16 轮，10 会让宽窗的预算永远吃不满，
 * 所以抬到 24 —— 和 src/memory-window.js 的 RECENT_WINDOW_MAX_ROUNDS 必须一致。
 */
export const RECENT_MEMORY_MAX_ROUNDS = 24;

export const RECENT_MEMORY_HEADER = '【最近记忆】';
export const RECENT_MEMORY_TAIL = '要全文用 home_memory_deep(layer="short", roundId="…")，不要凭旧上下文。';

const RECENT_MODES = new Set(['all', 'work', 'owner', 'qq', 'bili', 'wechat']);

function recentNum(value, fallback, min = 1) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.round(n) : fallback;
}

/** 派生块只做轻量脱敏：去本机路径、把“token=xxx”打码；不碰正常中文正文。 */
function redactRecent(value) {
  return String(value ?? '')
    .replace(/[A-Za-z]:\\[^\s｜，。；、）)]+/g, '…')
    .replace(/(?:^|[\s（(])((?:\/(?:[^\s/]+)){2,})/g, '$1 …')
    .replace(/\b(Bearer|token|secret|password|令牌|密钥)\s*[=:：]\s*\S+/gi, '$1=***');
}

/** 一行一条：去换行/管道（避免破坏 `A｜B｜C` 格式），压缩空白。 */
function recentLineText(value, max = 60) {
  return redactRecent(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\n\t]+/g, ' ')
    .replace(/[｜|]/g, '／')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function recentTitleOf(round, titles, titleChars) {
  const cacheTitle = String(titles?.[round.id]?.title ?? '').trim();
  const firstLine = String(round.messages?.[0]?.text ?? '').trim();
  return recentLineText(cacheTitle || firstLine, titleChars) || '（无记录）';
}

/**
 * 最近 N 轮短时记忆 → 一小块提示词（只给线索，不注入正文）。
 * P74-R3：可见性只由 policy 决定（resolveDigestView + roundVisibleForKey）。
 *   - 主循环（all / platform=main）：默认只内围；on-demand 可读全部非真空。
 *   - QQ/微信：只当前会话自己（不再有“主人的私聊 + 控制台/B站 最近动静”）。
 *   - B站：只 bili + bili-dm；工作：只自己的工作桶；公开/外围不自动进最近记忆。
 * 正文/标题含真空项（密钥等）的轮次直接丢弃。
 * @returns {{text:string, rounds:number, chars:number}}
 */
export function renderRecentMemorySections(characterDir, {
  mode = 'owner',
  key = '',
  platform = '',
  ownerQQ = '',
  accessMode = 'default',
  now = Date.now(),
  limitChars = RECENT_MEMORY_DEFAULTS.limitChars,
  maxRounds = RECENT_MEMORY_DEFAULTS.maxRounds,
  gapMinutes = RECENT_MEMORY_DEFAULTS.gapMinutes,
  titleChars = RECENT_MEMORY_DEFAULTS.titleChars,
} = {}) {
  const empty = { text: '', rounds: 0, chars: 0 };
  if (!characterDir || !fs.existsSync(characterDir)) return empty;
  const resolvedMode = RECENT_MODES.has(String(mode ?? '').trim()) ? String(mode).trim() : 'owner';
  const owner = String(ownerQQ ?? '').trim();
  const view = resolveDigestView({
    mode: resolvedMode,
    platform: platform || (resolvedMode === 'all' ? 'main' : resolvedMode === 'bili' ? 'bili' : resolvedMode === 'wechat' ? 'wechat' : 'qq'),
    key,
    accessMode,
  });
  if (view.empty || !view.reader) return empty;
  const cap = recentNum(limitChars, RECENT_MEMORY_DEFAULTS.limitChars, 80);
  const roundsCap = Math.min(RECENT_MEMORY_MAX_ROUNDS, recentNum(maxRounds, RECENT_MEMORY_DEFAULTS.maxRounds, 1));
  let records;
  try {
    records = readShortTerm(characterDir, { hours: 24 * 365, maxEvents: 5000, now });
  } catch {
    return empty;
  }
  records = filterBiliListedRecords(records);
  if (!records.length) return empty;
  let titles = {};
  try { titles = readShortTermTitles(characterDir).entries ?? {}; } catch { titles = {}; }
  const rounds = groupShortTermRounds(records, { gapMinutes: recentNum(gapMinutes, RECENT_MEMORY_DEFAULTS.gapMinutes, 1), limit: 0 })
    .filter((round) => roundVisibleForKey(round, null, view.key, { reader: view.reader, mode: view.mode }))
    .filter((round) => !roundHasVacuum(round, titles))
    .sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)))
    .slice(0, roundsCap);
  if (!rounds.length) return empty;

  // 预算有限时先保最新的轮次（倒序挑，再翻回时间正序），不要留旧丢新。
  const header = RECENT_MEMORY_HEADER;
  const picked = [];
  let used = header.length + RECENT_MEMORY_TAIL.length + 2;
  for (const round of rounds) {
    const title = recentTitleOf(round, titles, titleChars);
    const scene = recentLineText(sceneOf(round, { ownerQQ: owner }), 20) || '对话';
    const line = `- ${fmtClock(round.startedAt)}｜${scene}｜${title}｜id=${round.id}`;
    if (used + line.length + 1 > cap) continue;
    picked.push(line);
    used += line.length + 1;
  }
  if (!picked.length) return empty;
  picked.reverse();
  const lines = picked;
  let text = [header, ...lines, RECENT_MEMORY_TAIL].join('\n');
  if (text.length > cap) text = text.slice(0, cap);
  return { text, rounds: lines.length, chars: text.length };
}
