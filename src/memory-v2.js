/**
 * @file src/memory-v2.js
 * @role 四层记忆：瞬时（派生）/ 短时（脚本追加）/ 长时（日记）/ 关键（分类文件夹+索引）
 * @exports CRITICAL_CATEGORIES, memoryV2Paths, appendShortTerm, readShortTerm, appendLongTerm, readLongTerm,
 *          readLongTermById, unarchiveLongTerm, readArchivedIds, readShortTermRound,
 *          groupShortTermRounds, shortRoundById, searchShortTermRounds, readShortTermTitles, writeShortTermTitle,
 *          searchLongTerm, appendCritical, readCriticalIndex, readCritical,
 *          readCriticalComments, appendCriticalComment,
 *          rebuildLongTermIndex, readLongTermIndex, searchCritical, rebuildCriticalIndex,
 *          addCriticalCategory, renderShortTerm, renderCriticalTags, renderLongTerm, renderMemoryBundle,
 *          migrateLegacyMemory, memoryV2Stats, canSeeScope, isAllAccessMemoryKey,
 *          shortKeysFor, roundVisibleForKey, filterMemoryIndexByKey
 * @depends node:fs, node:path, node:readline, js-yaml
 * @note 记忆最高原则：诚实记录真实发生的事件和内心活动；禁止编造；禁止篡改已正确记录的记忆。
 *       长时/关键只追加；纠正用 revises 追加一条；删除=归档，不真删。
 *       短时按会话 key 隔离；私聊/群聊/ B站/桌宠 不互相串。
 * @ai 改这个文件前：① 四层不要合并成一个文件；② 关键索引必须按发生时间升序；③ 群聊注入过滤 private/secret；
 *     ④ 迁移是单向、幂等、不改旧文件；⑤ 大文件用流式读，不要整份 JSON.parse。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import yaml from 'js-yaml';
import { searchEntries } from './memory-search.js';
import { stripTextArtifacts } from './character-home-guard.js';
import { parseSessionKey } from './qq-key.js';
import { wechatSceneLabel } from './memory-labels.js';
import {
  resolveMemoryReader, recordVisibleTo, isKnownMemoryReader,
} from './role-runtime/memory-policy.js';

/**
 * P58-memory-fix1：写入前剥掉模型输出里的工具包装标签（`<parameter name="review">` 之类）。
 * 只在写入口做一次，保证盘上永远没有这种传输残留；隐私扫描仍在上游 scanMemoryText 做。
 */
const ARTIFACT_TEXT_FIELDS = Object.freeze(['title', 'review', 'thought', 'story', 'summary', 'cause', 'process', 'result', 'conclusion', 'style']);
const ARTIFACT_ARRAY_FIELDS = Object.freeze(['people', 'place', 'tags', 'time']);

function stripEntryArtifacts(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const next = { ...entry };
  for (const field of ARTIFACT_TEXT_FIELDS) {
    if (typeof next[field] === 'string' && next[field]) next[field] = stripTextArtifacts(next[field]);
  }
  for (const field of ARTIFACT_ARRAY_FIELDS) {
    if (Array.isArray(next[field])) {
      next[field] = next[field]
        .map((item) => (typeof item === 'string' ? stripTextArtifacts(item) : item))
        .filter((item) => !(typeof item === 'string' && !item.trim()));
    }
  }
  return next;
}

export const MEMORY_V2_VERSION = 1;
export const SHORT_TERM_MAX_BYTES = 2 * 1024 * 1024;
export const CRITICAL_CATEGORIES = Object.freeze([
  { id: 'highlights', label: '高光时刻' },
  { id: 'lows', label: '低谷时刻' },
  { id: 'moved', label: '感动时刻' },
  { id: 'crossroads', label: '命运分水岭' },
  { id: 'trauma', label: '阴影创伤' },
  { id: 'regret', label: '后悔遗憾' },
  { id: 'secrets', label: '秘密' },
]);
export const CRITICAL_LABELS = Object.freeze(Object.fromEntries(CRITICAL_CATEGORIES.map((item) => [item.id, item.label])));

const MAX_TEXT = 500;
const MAX_REVIEW = 4000;
const MAX_THOUGHT = 4000;

export function memoryV2Paths(characterDir) {
  const dir = path.join(String(characterDir || ''), 'memory-v2');
  const criticalDir = path.join(dir, 'critical');
  return {
    dir,
    short: path.join(dir, 'short-term.jsonl'),
    shortTitles: path.join(dir, 'short-term-titles.json'),
    longDir: path.join(dir, 'long-term'),
    longIndex: path.join(dir, 'long-term', 'index.json'),
    longIndexMd: path.join(dir, 'long-term', 'INDEX.md'),
    criticalDir,
    criticalCategories: path.join(criticalDir, 'categories.json'),
    criticalComments: path.join(criticalDir, 'comments.json'),
    criticalIndex: path.join(criticalDir, 'index.json'),
    criticalIndexMd: path.join(criticalDir, 'INDEX.md'),
    archive: path.join(criticalDir, '_archive'),
    archived: path.join(dir, 'archived.json'),
    clarity: path.join(dir, 'clarity.json'),
    forgetRequests: path.join(dir, 'forget-requests.json'),
    digitalLife: path.join(dir, 'digital-life'),
    digitalLifeIndex: path.join(dir, 'digital-life', 'index.json'),
    migration: path.join(dir, 'migration.json'),
  };
}

export function ensureMemoryV2Dirs(characterDir) {
  const p = memoryV2Paths(characterDir);
  for (const dir of [p.dir, p.longDir, p.criticalDir, p.archive]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }
  return p;
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function safeText(value, max) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function dirSize(dir) {
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      total += stat.isDirectory() ? dirSize(file) : stat.size;
    }
  } catch {}
  return total;
}

/** 地点/人物/来源 id 这类短列表：去空、去重、限长、限条数。 */
function stringList(value, { max = 120, items = 20 } = {}) {
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const text = safeText(raw, max);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= items) break;
  }
  return out;
}

function iso(now) {
  return new Date(Number(now) || Date.now()).toISOString();
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function hash(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 20);
}

function monthKey(now) {
  const d = new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function dayKey(now) {
  const d = new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function clock(now) {
  return new Date(Number(now) || Date.now()).toTimeString().slice(0, 5);
}

function scopeOf(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (/^(group|private):\d+$/.test(text)) return text;
  if (['bili', 'bili-dm', 'pet', 'shared', 'console', 'work', 'paint'].includes(text)) return text;
  if (/^(?:group|mobile:group):[A-Za-z0-9_-]{1,64}$/.test(text)) return text;
  if (/^wechat:[^:]{1,80}:(?:private|group):.{1,120}$/.test(text)) return text;
  if (/^inner:(?:inner-life|owner-words|mobile-room|main-console-control)$/.test(text)) return text;
  if (text === 'outer:public' || text === 'outer:work-progress') return text;
  return '';
}

/**
 * 旧格式判定（空 key / subsystem:main / subsystem:work* 曾表示“全权读”）。
 * R3 起只保留为兼容导出的格式谓词：访问控制一律走 policy（见 canSeeScope/shortKeysFor），不再据它放行。
 */
export function isAllAccessMemoryKey(key) {
  const current = String(key ?? '').trim();
  return !current || current === 'subsystem:main' || /^subsystem:work(?::|$)/.test(current);
}

/**
 * P59-R11：QQ 会话键有新旧两种写法（`group:123` / `qq:<uin>:group:123`）。
 * 记忆里可能同时存在两种写法的轮次/范围，比较前统一成旧写法（其余 key 原样）。
 */
function legacyView(raw) {
  const parsed = parseSessionKey(raw);
  return parsed ? `${parsed.kind}:${parsed.id}` : String(raw ?? '').trim();
}
/** 同一个会话的两种 key 写法都要读到（读短时记忆时用）。 */
function keyVariants(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const view = legacyView(text);
  return view && view !== text ? [text, view] : [text];
}
function sameKey(a, b) {
  return String(a ?? '') === String(b ?? '') || legacyView(a) === legacyView(b);
}

/**
 * 当前会话/读者能否看到某条记忆（P74-R3：唯一判定是 role-runtime/memory-policy）。
 * - reader 由 options.reader 或 (options.principal, key) 解析；未知读者/未知 scope 一律拒绝。
 * - options.mode：'default'（默认注入/本会话直读）| 'on-demand'（仅主循环现有入口 / R4 管理员查询）| 'approved-once'。
 * - options.writer：长时/关键条目上的 subsystem（旧数据里主循环写的 private:<owner> 归主循环内围）。
 * - options.mobileRoomIds：旧手机群记录 roomId 登记表（由读路径传入；未传时按非纯数字 roomId 兼容）。
 * - allowedGroups（旧的跨群共享扩展）已废弃，传入也不会再扩权。
 */
export function canSeeScope(entryScope, key, options = {}) {
  const o = options && typeof options === 'object' ? options : {};
  const current = String(key ?? '').trim();
  const reader = (o.reader !== undefined && o.reader !== null && String(o.reader).trim() !== '')
    ? (isKnownMemoryReader(o.reader) ? String(o.reader).trim() : '')
    : resolveMemoryReader(o.principal ?? null, current, { mobileRoomIds: o.mobileRoomIds });
  if (!reader) return false;
  const isObjectScope = entryScope && typeof entryScope === 'object';
  const scopeText = isObjectScope ? entryScope : String(entryScope ?? '').trim();
  return recordVisibleTo(reader, scopeText, {
    currentKey: current,
    mode: o.mode ?? 'default',
    approved: o.approved === true,
    mobileRoomIds: o.mobileRoomIds,
    writer: o.writer,
  });
}

/**
 * 短时记忆的可见 key（R3：由 policy 读者决定；不再有 QQ 主人私聊额外 console、也不再靠全权 key 字符串）。
 * - main：[] 表示“读全部后由 roundVisibleForKey 按 policy 过滤”（主循环默认注入只留内围；on-demand 可读全部非真空）。
 * - work/paint：只读自己任务/平台数据桶；bili：bili + bili-dm；pet：pet。
 * - QQ/微信：只当前会话（QQ 旧/新 key 两种写法都收）；普通/管理员私聊默认都不额外带 console。
 * - 控制台：console；手机房间：console 或本手机群桶。未知读者返回 []。
 */
export function shortKeysFor(principal, key, options = {}) {
  const o = options && typeof options === 'object' ? options : {};
  const current = String(key ?? '').trim();
  const reader = (o.reader !== undefined && o.reader !== null && String(o.reader).trim() !== '')
    ? (isKnownMemoryReader(o.reader) ? String(o.reader).trim() : '')
    : resolveMemoryReader(principal, current, { mobileRoomIds: o.mobileRoomIds });
  if (!reader) return [];
  if (reader === 'main') return [];
  if (reader === 'work') return ['work', 'subsystem:work'];
  if (reader === 'paint') return ['paint', 'subsystem:paint'];
  if (reader === 'bili') return ['bili', 'bili-dm'];
  if (reader === 'pet') return ['pet'];
  if (reader === 'owner-console') return ['console'];
  if (reader === 'owner-mobile-room') {
    if (!current || current === 'console') return ['console'];
    if (current.startsWith('mobile:group:')) return [current];
    const parsed = parseSessionKey(current);
    if (parsed?.kind === 'group') return [current, `mobile:group:${parsed.id}`];
    if (/^group:[A-Za-z0-9_-]{1,64}$/.test(current)) return [current, `mobile:group:${current.slice(6)}`];
    return [current];
  }
  if (reader === 'qq-private' || reader === 'qq-group' || reader === 'owner-qq-private') {
    return keyVariants(current).filter((item) => item !== 'console' && !item.startsWith('mobile:group:') && !item.startsWith('wechat:'));
  }
  if (reader === 'wechat-private' || reader === 'wechat-group' || reader === 'owner-wechat-private') {
    return keyVariants(current).filter((item) => item.startsWith('wechat:'));
  }
  return [];
}

/**
 * 一轮短时记忆是否属于当前读者/会话（policy 判定）。excludeKeys 用于工作面排除 console（保留旧参数）。
 * 手机群：新记录带 channel='mobile'/innerScope='inner.mobile-room' 或 key=mobile:group:<roomId>，旧记录由
 * mobileRoomIds/roomId 格式归内围；外部 QQ 群读者永远匹配不到手机群（会话 key 不同）。
 */
export function roundVisibleForKey(round, principal, key, options = {}) {
  const o = options && typeof options === 'object' ? options : {};
  const excluded = (Array.isArray(o.excludeKeys) ? o.excludeKeys : []).map((item) => String(item));
  const roundKey = String(round?.key ?? '');
  if (excluded.some((item) => sameKey(item, roundKey))) return false;
  const current = String(key ?? '').trim();
  const reader = (o.reader !== undefined && o.reader !== null && String(o.reader).trim() !== '')
    ? (isKnownMemoryReader(o.reader) ? String(o.reader).trim() : '')
    : resolveMemoryReader(principal, current, { mobileRoomIds: o.mobileRoomIds });
  if (!reader) return false;
  return recordVisibleTo(reader, {
    key: roundKey,
    innerScope: round?.innerScope,
    channel: round?.channel,
    mobileRoom: round?.mobileRoom === true,
  }, {
    currentKey: current,
    mode: o.mode ?? 'default',
    approved: o.approved === true,
    mobileRoomIds: o.mobileRoomIds,
  });
}

/**
 * 当前会话可见的记忆索引条目（长时/关键索引通用）。
 * 空 scope / shared 只给主循环/工作；QQ/B站按各自会话/平台过滤。
 */
export function filterMemoryIndexByKey(entries, key, options = {}) {
  const o = options && typeof options === 'object' ? options : {};
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => canSeeScope(entry?.scope, key, {
      reader: o.reader, principal: o.principal, mode: o.mode, approved: o.approved,
      mobileRoomIds: o.mobileRoomIds, writer: o.writer ?? entry?.subsystem,
    }));
}

function readArchived(characterDir) {
  const raw = readJson(memoryV2Paths(characterDir).archived, null);
  return new Set(Array.isArray(raw?.ids) ? raw.ids.map(String) : []);
}

/** 给迁移/恢复用的只读副本。 */
export function readArchivedIds(characterDir) {
  return [...readArchived(characterDir)];
}

function writeArchived(characterDir, set) {
  atomicWrite(memoryV2Paths(characterDir).archived, `${JSON.stringify({ version: MEMORY_V2_VERSION, ids: [...set] }, null, 2)}\n`);
}

export function archiveLongTerm(characterDir, id) {
  const safeId = safeText(id, 80);
  if (!safeId) return { ok: false, error: '缺少记忆 id' };
  const set = readArchived(characterDir);
  set.add(safeId);
  writeArchived(characterDir, set);
  return { ok: true, archived: safeId };
}

/** 从 archived 集合移出（恢复记忆时用）；长时正文本来就没被删。 */
export function unarchiveLongTerm(characterDir, id) {
  const safeId = safeText(id, 80);
  if (!safeId) return { ok: false, error: '缺少记忆 id' };
  const set = readArchived(characterDir);
  const had = set.delete(safeId);
  writeArchived(characterDir, set);
  return { ok: true, restored: safeId, changed: had };
}

export function archiveCriticalEntry(characterDir, id, now = Date.now()) {
  const p = ensureMemoryV2Dirs(characterDir);
  const entry = readCritical(characterDir, id);
  if (!entry) return { ok: false, error: '关键记忆不存在' };
  fs.mkdirSync(p.archive, { recursive: true });
  const stamp = new Date(Number(now) || Date.now()).toISOString().replace(/[:.]/g, '-');
  const dest = path.join(p.archive, `${entry.id}-${stamp}.md`);
  try { fs.renameSync(entry.file, dest); } catch (error) { return { ok: false, error: `归档失败：${String(error?.message ?? error)}` }; }
  rebuildCriticalIndex(characterDir);
  return { ok: true, archived: entry.id, file: dest };
}

function readTail(file, maxBytes = 4 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    fs.closeSync(fd);
    let text = buffer.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } catch {
    return '';
  }
}

function parseJsonl(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { out.push(JSON.parse(trimmed)); } catch {}
  }
  return out;
}

// ── 短时记忆 ────────────────────────────────────────────────────────────────

/**
 * 追加一条短时事件。脚本在收到/发出消息时调用；不需要模型。
 * @param {string} characterDir
 * @param {{at?:number,key?:string,kind?:string,source?:string,speaker?:string,speakerId?:string,
 *          text?:string,groupId?:string,groupName?:string,scene?:string,isOwner?:boolean,isSelf?:boolean}} event
 */
export function appendShortTerm(characterDir, event = {}, { now = Date.now() } = {}) {
  const p = ensureMemoryV2Dirs(characterDir);
  const text = safeText(event.text, MAX_TEXT);
  if (!text) return null;
  const parsedAt = typeof event.at === 'string' ? Date.parse(event.at) : Number(event.at);
  const at = Number.isFinite(parsedAt) ? parsedAt : now;
  const record = {
    id: safeText(event.id, 80) || newId('st'),
    at: new Date(at).toISOString(),
    key: String(event.key ?? '').slice(0, 80),
    kind: ['group', 'private', 'bili', 'pet', 'console'].includes(event.kind) ? event.kind : 'group',
    source: ['inbound', 'self', 'system'].includes(event.source) ? event.source : 'inbound',
    speaker: safeText(event.speaker, 80),
    speakerId: safeText(event.speakerId, 40),
    groupId: safeText(event.groupId, 40),
    groupName: safeText(event.groupName, 80),
    // P59-R16：群聊场景（`scene='群聊'`）；旧记录没有这个字段，所有读取点按空值兼容。
    scene: safeText(event.scene, 40),
    isOwner: event.isOwner === true,
    isSelf: event.isSelf === true,
    // P74-R3：可选归属元数据（旧记录没有这些字段，读路径按 key/登记表兼容）。手机群写 innerScope='inner.mobile-room'。
    innerScope: safeText(event.innerScope, 40),
    channel: ['qq', 'wechat', 'mobile'].includes(event.channel) ? event.channel : '',
    mobileRoom: event.mobileRoom === true,
    text,
  };
  try {
    const stat = fs.statSync(p.short);
    if (stat.size > SHORT_TERM_MAX_BYTES) {
      const rotated = `${p.short}.1`;
      try { fs.rmSync(rotated, { force: true }); } catch {}
      fs.renameSync(p.short, rotated);
    }
  } catch {}
  try { fs.appendFileSync(p.short, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 }); } catch { return null; }
  return record;
}

export function readShortTerm(characterDir, { key = '', hours = 48, maxEvents = 200, now = Date.now(), limit = 0 } = {}) {
  const p = memoryV2Paths(characterDir);
  const since = Number(now) - Math.max(1, Number(hours) || 48) * 3600_000;
  const lines = [...parseJsonl(readTail(`${p.short}.1`)), ...parseJsonl(readTail(p.short))];
  let list = lines
    .filter((item) => Number(Date.parse(item.at)) >= since)
    .filter((item) => !key || String(item.key) === key)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  if (maxEvents > 0) list = list.slice(-Math.max(1, Number(maxEvents) || 200));
  if (limit > 0) list = list.slice(-Math.max(1, Number(limit) || 0));
  return list;
}

/** 瞬时：不单独落盘；从短时最新若干条派生，供界面看“刚刚发生了什么”。 */
export function readTransient(characterDir, { key = '', limit = 20, now = Date.now(), hours = 24 * 7 } = {}) {
  return readShortTerm(characterDir, { key, hours, maxEvents: Math.max(1, Number(limit) || 20), now, limit });
}

// ── 短时轮次 & 标题缓存 ─────────────────────────────────────────────────────

export const DEFAULT_SHORT_GAP_MINUTES = 30;
const MAX_SHORT_ROUNDS = 500;
const MAX_TITLE_CACHE = 1000;

function shortScene(record) {
  // P59-R16：群聊记录显式带 scene（`群聊`）；旧记录没有该字段，按原规则回落。
  if (String(record?.scene ?? '').trim()) return safeText(record.scene, 80);
  const kind = String(record?.kind ?? 'group');
  // P77-FIX2：微信记录的 key 是 `wechat:<账号>:<private|group>:<对象>`，绝不能整串当场景名；
  // 显示层统一翻成 `微信 · 主人 / 微信 · 群聊`（键本身不变，检索/去重仍按原 key）。
  if (String(record?.key ?? '').trim().startsWith('wechat:')) return wechatSceneLabel(record);
  if (kind === 'console' || String(record?.key ?? '') === 'console') return '主循环';
  if (kind === 'private') return 'QQ 私聊';
  if (kind === 'bili') return 'B站';
  if (kind === 'pet') return '桌宠';
  return safeText(record?.groupName, 80) || safeText(record?.key, 80) || 'QQ 群聊';
}

function shortRoundId(record) {
  const id = safeText(record?.id, 80);
  if (id) return id;
  return `sr-${hash(`${record?.key ?? ''}|${record?.at ?? ''}|${record?.text ?? ''}`)}`;
}

function participantsOf(messages) {
  const seen = new Set();
  const out = [];
  for (const item of messages) {
    const name = item.isSelf ? 'ta' : item.isOwner ? '主人' : (safeText(item.speaker, 80) || '对方');
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * 把短时事件按「同一会话 key + 相邻消息间隔」聚成一轮对话。
 * 轮次 id 用首条消息 id，后续追加消息不会换 id，标题缓存才能稳定命中。
 */
export function groupShortTermRounds(records, { gapMinutes = DEFAULT_SHORT_GAP_MINUTES, limit = 0 } = {}) {
  const gapMs = Math.max(1, Number(gapMinutes) || DEFAULT_SHORT_GAP_MINUTES) * 60_000;
  const list = (Array.isArray(records) ? records : [])
    .filter((item) => item && Number.isFinite(Date.parse(item.at)))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const rounds = [];
  let current = null;
  for (const record of list) {
    const at = Date.parse(record.at);
    const key = String(record.key ?? '');
    const recordInner = String(record.innerScope ?? '').slice(0, 40);
    const recordChannel = ['qq', 'wechat', 'mobile'].includes(record.channel) ? record.channel : '';
    // 同一 key 但归属元数据不同（例如旧 QQ 群记录与某条带 mobile 标记的记录撞了字面 key）不能并成一轮。
    if (!current || current.key !== key || at - current.lastAt > gapMs
      || current.innerScope !== recordInner || current.channel !== recordChannel) {
      current = {
        id: shortRoundId(record),
        key,
        // P77-FIX2：微信面写入 kind='wechat'；以前被硬塞成 group，导致私聊/群聊语义丢失。
        kind: ['group', 'private', 'wechat', 'bili', 'pet', 'console'].includes(record.kind) ? record.kind : 'group',
        scene: shortScene(record),
        // P59-R18：群聊轮次带上房间名（记忆页按「群聊 · 她的家」分组；旧记录为空，行为不变）。
        groupName: String(record.groupName ?? '').slice(0, 60),
        startedAt: record.at,
        endedAt: record.at,
        lastAt: at,
        messages: [],
        title: '',
        titleSource: '',
        // R3：把记录上的归属元数据带到轮次上（只取本轮第一条记录；旧记录为空）。
        innerScope: recordInner,
        channel: recordChannel,
        mobileRoom: record.mobileRoom === true,
      };
      rounds.push(current);
    }
    current.lastAt = at;
    current.endedAt = record.at;
    current.messages.push(record);
  }
  for (const round of rounds) {
    round.messageCount = round.messages.length;
    round.charCount = round.messages.reduce((sum, item) => sum + String(item.text ?? '').length, 0);
    round.participants = participantsOf(round.messages);
    delete round.lastAt;
  }
  const capped = rounds.slice(-Math.min(MAX_SHORT_ROUNDS, Math.max(1, Number(limit) || rounds.length)));
  return capped;
}

export function shortRoundById(records, id, { gapMinutes = DEFAULT_SHORT_GAP_MINUTES } = {}) {
  const clean = String(id ?? '').trim();
  if (!clean) return null;
  return groupShortTermRounds(records, { gapMinutes, limit: 0 }).find((round) => round.id === clean) ?? null;
}

/** 按轮次 id 读一轮短时（工具/归档/恢复共用）。 */
export function readShortTermRound(characterDir, roundId, { gapMinutes = DEFAULT_SHORT_GAP_MINUTES, now = Date.now() } = {}) {
  const records = readShortTerm(characterDir, { hours: 24 * 365, maxEvents: 5000, now });
  return shortRoundById(records, roundId, { gapMinutes });
}

/** 短时按标题/场景/参与者/正文过滤；搜索为空返回原列表。 */
export function searchShortTermRounds(rounds, q = '') {
  const needle = String(q ?? '').trim().toLowerCase();
  if (!needle) return Array.isArray(rounds) ? rounds : [];
  return (Array.isArray(rounds) ? rounds : []).filter((round) => {
    const text = [
      round.title,
      round.scene,
      ...(round.participants ?? []),
      ...(round.messages ?? []).map((item) => item.text),
    ].join(' ').toLowerCase();
    return text.includes(needle);
  });
}

export function readShortTermTitles(characterDir) {
  const raw = readJson(memoryV2Paths(characterDir).shortTitles, null);
  const entries = raw?.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries) ? raw.entries : {};
  return { version: MEMORY_V2_VERSION, updatedAt: safeText(raw?.updatedAt, 40), entries };
}

/** 写一轮的角色标题；只动缓存，不动短时原始事件。 */
export function writeShortTermTitle(characterDir, roundId, title, { now = Date.now(), by = 'model' } = {}) {
  const id = safeText(roundId, 80);
  const text = safeText(title, 80);
  if (!id || !text) return null;
  const current = readShortTermTitles(characterDir);
  const entries = { ...current.entries, [id]: { title: text, at: iso(now), by: by === 'owner' ? 'owner' : 'model' } };
  const ordered = Object.entries(entries)
    .sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')))
    .slice(0, MAX_TITLE_CACHE);
  const next = { version: MEMORY_V2_VERSION, updatedAt: iso(now), entries: Object.fromEntries(ordered) };
  atomicWrite(memoryV2Paths(characterDir).shortTitles, `${JSON.stringify(next, null, 2)}\n`);
  return entries[id];
}

// ── 长时记忆 ────────────────────────────────────────────────────────────────

function longFileFor(characterDir, now) {
  return path.join(memoryV2Paths(characterDir).longDir, `${monthKey(now)}.jsonl`);
}

function autoLongTitle(text) {
  const line = String(text ?? '').replace(/\r/g, '').split(/[。！？!?\n]/).map((item) => item.trim()).find(Boolean) || '';
  return line.slice(0, 18);
}

function normalizeLongEntry(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const review = safeText(raw.review, MAX_REVIEW);
  const thought = safeText(raw.thought, MAX_THOUGHT);
  if (!review && !thought) return null;
  return {
    id: safeText(raw.id, 80) || newId('lt'),
    at: safeText(raw.at, 40) || iso(now),
    title: safeText(raw.title, 60) || autoLongTitle(review || thought),
    place: stringList(raw.place),
    people: stringList(raw.people),
    tags: (Array.isArray(raw.tags) ? raw.tags : []).map((tag) => safeText(tag, 24)).filter(Boolean).slice(0, 12),
    review,
    thought,
    // P74-R3：旧微信长时里 scope 会被旧 scopeOf 丢掉，但 conversationKey 还在；读时回补（不改盘）。
    scope: scopeOf(raw.scope) || scopeOf(raw.conversationKey),
    conversationKey: safeText(raw.conversationKey, 80),
    groupId: safeText(raw.groupId, 40),
    groupName: safeText(raw.groupName, 80),
    source: ['model', 'owner', 'migration'].includes(raw.source) ? raw.source : 'owner',
    subsystem: ['main', 'qq', 'bili', 'work', 'paint', 'system'].includes(raw.subsystem) ? raw.subsystem : '',
    revises: safeText(raw.revises, 80),
    legacyOf: stringList(raw.legacyOf, { max: 80, items: 200 }),
    createdAt: safeText(raw.createdAt, 40) || iso(now),
  };
}

export function appendLongTerm(characterDir, entry = {}, { now = Date.now() } = {}) {
  ensureMemoryV2Dirs(characterDir);
  const record = normalizeLongEntry({ ...stripEntryArtifacts(entry), createdAt: entry.createdAt || iso(now) }, now);
  if (!record) return null;
  // 月份以记忆发生时间（at）为准；导入旧记录时不能全部堆到“当前月”。
  const atMs = Date.parse(record.at);
  const fileAt = Number.isFinite(atMs) ? atMs : now;
  fs.mkdirSync(path.dirname(longFileFor(characterDir, fileAt)), { recursive: true });
  fs.appendFileSync(longFileFor(characterDir, fileAt), `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { rebuildLongTermIndex(characterDir); } catch {}
  return record;
}

export function readLongTerm(characterDir, {
  limit = 40, now = Date.now(), scope = '', key = '',
  mode = 'default', approved = false, mobileRoomIds = null, reader = '',
} = {}) {
  const p = memoryV2Paths(characterDir);
  const archived = readArchived(characterDir);
  let files = [];
  try { files = fs.readdirSync(p.longDir).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name)).sort().reverse(); } catch {}
  const out = [];
  for (const name of files) {
    out.push(...parseJsonl(readTail(path.join(p.longDir, name))));
    if (out.length >= (Number(limit) || 40) * 3) break;
  }
  const list = out
    .map((item) => normalizeLongEntry(item, now))
    .filter(Boolean)
    .filter((item) => !archived.has(item.id))
    .filter((item) => !scope || item.scope === scope)
    // R3：默认/按需/批准统一走 policy；空 key（主循环）也过滤，不再无条件全读。
    .filter((item) => canSeeScope(item.scope, key, {
      mode, approved, mobileRoomIds, reader, writer: item.subsystem,
    }))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return list.slice(0, Math.max(1, Number(limit) || 40));
}

/** 按 id 读长时全文（数字生命卡/恢复/工具用；包含已归档条目）。 */
export function readLongTermById(characterDir, id, { now = Date.now() } = {}) {
  const safeId = safeText(id, 80);
  if (!safeId) return null;
  const p = memoryV2Paths(characterDir);
  let files = [];
  try { files = fs.readdirSync(p.longDir).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name)).sort().reverse(); } catch {}
  for (const name of files) {
    for (const raw of parseJsonl(readTail(path.join(p.longDir, name)))) {
      const entry = normalizeLongEntry(raw, now);
      if (entry && entry.id === safeId) return entry;
    }
  }
  return null;
}

/** 长时记忆索引：只给 id/时间/标签/摘要，不读全文；供提示词地址与工具。 */
export function rebuildLongTermIndex(characterDir) {
  const p = ensureMemoryV2Dirs(characterDir);
  const archived = readArchived(characterDir);
  const entries = [];
  let files = [];
  try { files = fs.readdirSync(p.longDir).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name)).sort(); } catch {}
  for (const name of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(p.longDir, name), 'utf8'); } catch { continue; }
    for (const raw of parseJsonl(text)) {
      const entry = normalizeLongEntry(raw, Date.now());
      if (!entry || archived.has(entry.id)) continue;
      entries.push({
        id: entry.id,
        at: entry.at,
        title: entry.title,
        tags: entry.tags,
        place: entry.place,
        people: entry.people,
        summary: safeText(entry.review, 120) || safeText(entry.thought, 120),
        scope: entry.scope,
        subsystem: entry.subsystem,
      });
    }
  }
  entries.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  atomicWrite(p.longIndex, `${JSON.stringify({ version: MEMORY_V2_VERSION, updatedAt: iso(Date.now()), entries }, null, 2)}\n`);
  const lines = ['# 长时记忆索引', '', '> 只给索引；需要全文时用 home_memory_deep 搜索。', ''];
  for (const entry of entries) {
    const title = entry.title ? `${entry.title}：` : '';
    lines.push(`- ${String(entry.at).slice(0, 10)}${entry.tags.length ? `（${entry.tags.join('、')}）` : ''} ${title}${entry.summary} — id=${entry.id}`);
  }
  lines.push('');
  atomicWrite(p.longIndexMd, lines.join('\n'));
  return { ok: true, entries };
}

export function readLongTermIndex(characterDir) {
  const p = memoryV2Paths(characterDir);
  const raw = readJson(p.longIndex, null);
  if (raw && Array.isArray(raw.entries)) return { version: MEMORY_V2_VERSION, updatedAt: safeText(raw.updatedAt, 40), entries: raw.entries };
  return rebuildLongTermIndex(characterDir);
}

const LONG_SEARCH_FIELDS = Object.freeze({
  title: 'title', people: 'people', place: 'place', tags: 'tags', text: ['review', 'thought'],
});
const CRITICAL_SEARCH_FIELDS = Object.freeze({
  title: 'title', people: 'people', place: 'place', tags: 'tags',
  text: ['summary', 'story', 'cause', 'process', 'result', 'conclusion'],
});
/** 打分/合并需要比展示条数更多的候选；长时文件按行流式读，最多收这么多条。 */
const MAX_SEARCH_CANDIDATES = 5000;

export async function searchLongTerm(characterDir, {
  q = '', tag = '', from = '', to = '', scope = '', key = '', limit = 50,
  mode = 'default', approved = false, mobileRoomIds = null, reader = '',
  merge = true, now = Date.now(),
} = {}) {
  const p = memoryV2Paths(characterDir);
  const needle = String(q ?? '').trim().toLowerCase();
  const tagNeedle = String(tag ?? '').trim().toLowerCase();
  const archived = readArchived(characterDir);
  const out = [];
  let files = [];
  try { files = fs.readdirSync(p.longDir).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name)).sort().reverse(); } catch {}
  let full = false;
  for (const name of files) {
    if (full) break;
    const file = path.join(p.longDir, name);
    let stream;
    try { stream = fs.createReadStream(file, { encoding: 'utf8' }); } catch { continue; }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let item;
      try { item = normalizeLongEntry(JSON.parse(trimmed), Date.now()); } catch { continue; }
      if (!item) continue;
      if (archived.has(item.id)) continue;
      // R3：空 scope/未知 scope 不再绕过过滤，一律交给 policy。
      if (!canSeeScope(item.scope, key, {
        mode, approved, mobileRoomIds, reader, writer: item.subsystem,
      })) continue;
      if (scope && item.scope !== scope) continue;
      if (tagNeedle && !item.tags.some((tagItem) => tagItem.toLowerCase().includes(tagNeedle))) continue;
      out.push(item);
      if (out.length >= MAX_SEARCH_CANDIDATES) { full = true; break; }
    }
    rl.close();
    stream.destroy();
  }
  const max = Math.max(1, Number(limit) || 50);
  // 空查询保持旧行为：按发生时间倒序；有查询才走打分/合并。
  if (!needle) return out.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, max);
  // P52-R9：时间词翻范围 + 停用词/别名/字段权重打分 + 同事件合并；结果为空时回退子串。
  const scored = searchEntries(out, q, { now, limit: max, merge, fields: LONG_SEARCH_FIELDS, atOf: (item) => item?.at });
  if (scored.length) return scored;
  return out
    .filter((item) => `${item.title} ${item.review} ${item.thought} ${item.place.join(' ')} ${item.people.join(' ')} ${item.tags.join(' ')}`.toLowerCase().includes(needle))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, max);
}

// ── 关键记忆 ────────────────────────────────────────────────────────────────

function categoryList(characterDir) {
  const p = memoryV2Paths(characterDir);
  const custom = readJson(p.criticalCategories, null);
  const map = new Map(CRITICAL_CATEGORIES.map((item) => [item.id, item]));
  if (Array.isArray(custom?.categories)) {
    for (const item of custom.categories) {
      const id = String(item?.id ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      const label = safeText(item?.label, 20);
      if (id && label && !map.has(id)) map.set(id, { id, label });
    }
  }
  return [...map.values()];
}

export function criticalCategories(characterDir) {
  return categoryList(characterDir);
}

export function addCriticalCategory(characterDir, { id, label } = {}) {
  const p = ensureMemoryV2Dirs(characterDir);
  const safeId = String(id ?? label ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const safeLabel = safeText(label, 20);
  if (!safeId || !safeLabel) throw new Error('分类需要 id 和名称');
  const current = categoryList(characterDir);
  if (current.some((item) => item.id === safeId)) return current;
  const custom = current.filter((item) => !CRITICAL_CATEGORIES.some((base) => base.id === item.id));
  custom.push({ id: safeId, label: safeLabel });
  atomicWrite(p.criticalCategories, `${JSON.stringify({ version: MEMORY_V2_VERSION, categories: custom }, null, 2)}\n`);
  fs.mkdirSync(path.join(p.criticalDir, safeId), { recursive: true });
  return categoryList(characterDir);
}

function criticalFile(characterDir, entry) {
  const category = categoryList(characterDir).some((item) => item.id === entry.category) ? entry.category : 'highlights';
  return path.join(memoryV2Paths(characterDir).criticalDir, category, `${entry.id}.md`);
}

function normalizeCritical(raw, now, characterDir) {
  const category = String(raw?.category ?? '').trim();
  const id = safeText(raw?.id, 80) || newId('key');
  const title = safeText(raw?.title, 60);
  const style = safeText(raw?.style, 20);
  const summary = safeText(raw?.summary, 200);
  const cause = safeText(raw?.cause, 4000);
  const process = safeText(raw?.process, 8000);
  const result = safeText(raw?.result, 4000);
  const conclusion = safeText(raw?.conclusion, 4000);
  const story = safeText(raw?.story, 12000);
  if (!summary && !cause && !process && !result && !conclusion && !story) return null;
  return {
    id,
    category: categoryList(characterDir).some((item) => item.id === category) ? category : 'highlights',
    title,
    style,
    time: stringList(raw?.time),
    place: stringList(raw?.place),
    people: stringList(raw?.people),
    summary,
    tags: stringList(raw?.tags, { max: 24, items: 12 }),
    scope: scopeOf(raw?.scope) || scopeOf(raw?.conversationKey),
    cause,
    process,
    result,
    conclusion,
    story,
    source: ['model', 'owner', 'migration'].includes(raw?.source) ? raw.source : 'owner',
    subsystem: ['main', 'qq', 'bili', 'work', 'paint', 'system'].includes(raw?.subsystem) ? raw.subsystem : '',
    createdAt: safeText(raw?.createdAt, 40) || iso(now),
  };
}

function renderCriticalFile(entry) {
  const frontmatter = {
    id: entry.id,
    title: entry.title,
    style: entry.style,
    time: entry.time,
    place: entry.place,
    people: entry.people,
    category: entry.category,
    summary: entry.summary,
    tags: entry.tags,
    scope: entry.scope,
    createdAt: entry.createdAt,
    source: entry.source,
    subsystem: entry.subsystem,
  };
  const body = entry.story
    ? ['## 正文', entry.story, ''].join('\n')
    : [
      '## 起因', entry.cause || '（未记录）', '',
      '## 经过与想法', entry.process || '（未记录）', '',
      '## 结果', entry.result || '（未记录）', '',
      '## 总结', entry.conclusion || '（未记录）', '',
    ].join('\n');
  return `---\n${yaml.dump(frontmatter, { lineWidth: 120, noRefs: true })}---\n\n${body}`;
}

function parseCriticalFile(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) return null;
  let meta = {};
  try { meta = yaml.load(match[1]) || {}; } catch { return null; }
  const body = match[2];
  const section = (name) => {
    const re = new RegExp(`##\\s*${name}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)`);
    return (re.exec(body)?.[1] || '').trim().replace(/^（未记录）$/, '');
  };
  return {
    id: safeText(meta.id, 80) || path.basename(file, '.md'),
    category: safeText(meta.category, 40) || path.basename(path.dirname(file)),
    title: safeText(meta.title, 60),
    style: safeText(meta.style, 20),
    time: stringList(meta.time),
    place: stringList(meta.place),
    people: stringList(meta.people),
    summary: safeText(meta.summary, 200),
    tags: stringList(meta.tags, { max: 24, items: 12 }),
    scope: scopeOf(meta.scope),
    cause: section('起因'),
    process: section('经过与想法'),
    result: section('结果'),
    conclusion: section('总结'),
    story: section('正文') || section('故事'),
    source: ['model', 'owner', 'migration'].includes(meta.source) ? meta.source : 'owner',
    subsystem: ['main', 'qq', 'bili', 'work', 'paint', 'system'].includes(meta.subsystem) ? meta.subsystem : '',
    createdAt: safeText(meta.createdAt, 40),
    file,
  };
}

export function appendCritical(characterDir, raw = {}, { now = Date.now() } = {}) {
  ensureMemoryV2Dirs(characterDir);
  const entry = normalizeCritical(stripEntryArtifacts(raw), now, characterDir);
  if (!entry) return null;
  const categories = categoryList(characterDir);
  if (!categories.some((item) => item.id === entry.category)) entry.category = 'highlights';
  const file = criticalFile(characterDir, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, renderCriticalFile(entry));
  rebuildCriticalIndex(characterDir);
  return { ...entry, file };
}

function readCriticalFiles(characterDir) {
  const p = memoryV2Paths(characterDir);
  const out = [];
  for (const category of categoryList(characterDir)) {
    const dir = path.join(p.criticalDir, category.id);
    let names = [];
    try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.md') && !name.startsWith('.')); } catch {}
    for (const name of names) {
      const entry = parseCriticalFile(path.join(dir, name));
      if (entry) out.push(entry);
    }
  }
  return out;
}

export function rebuildCriticalIndex(characterDir) {
  const p = ensureMemoryV2Dirs(characterDir);
  const entries = readCriticalFiles(characterDir)
    .map((entry) => ({
      id: entry.id,
      category: entry.category,
      categoryLabel: CRITICAL_LABELS[entry.category] || (categoryList(characterDir).find((item) => item.id === entry.category)?.label) || entry.category,
      title: entry.title,
      style: entry.style,
      time: entry.time,
      place: entry.place,
      people: entry.people,
      summary: entry.summary || entry.title || entry.cause.slice(0, 80),
      tags: entry.tags,
      scope: entry.scope,
      source: entry.source,
      subsystem: entry.subsystem,
      createdAt: entry.createdAt,
      file: path.relative(p.criticalDir, entry.file).replace(/\\/g, '/'),
    }))
    .sort((a, b) => String(a.time[0] || a.createdAt).localeCompare(String(b.time[0] || b.createdAt)));
  atomicWrite(p.criticalIndex, `${JSON.stringify({ version: MEMORY_V2_VERSION, updatedAt: iso(Date.now()), entries }, null, 2)}\n`);
  const lines = ['# 关键记忆索引', '', '> 按发生时间先后排列；只注入标签，不注入全文。', ''];
  for (const entry of entries) {
    const when = entry.time[0] || entry.createdAt || '';
    const title = entry.title ? `${entry.title}：` : '';
    lines.push(`- ${when} [${entry.categoryLabel}] ${title}${entry.summary}${entry.people.length ? `（${entry.people.join('、')}）` : ''} — id=${entry.id}`);
  }
  lines.push('');
  atomicWrite(p.criticalIndexMd, lines.join('\n'));
  return { ok: true, entries };
}

export function readCriticalIndex(characterDir) {
  const p = memoryV2Paths(characterDir);
  const raw = readJson(p.criticalIndex, null);
  if (raw && Array.isArray(raw.entries)) return { version: MEMORY_V2_VERSION, updatedAt: safeText(raw.updatedAt, 40), entries: raw.entries };
  return rebuildCriticalIndex(characterDir);
}

export function readCritical(characterDir, id) {
  const safeId = safeText(id, 80);
  if (!safeId) return null;
  for (const entry of readCriticalFiles(characterDir)) {
    if (entry.id === safeId) return entry;
  }
  return null;
}

// ── 关键记忆评论（sidecar；不改记忆正文） ──────────────────────────────────

const MAX_COMMENT_TEXT = 2000;
const MAX_COMMENTS_PER_ENTRY = 200;

export function readCriticalComments(characterDir, id = '') {
  const raw = readJson(memoryV2Paths(characterDir).criticalComments, null);
  const entries = raw?.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries) ? raw.entries : {};
  const clean = {};
  for (const [key, list] of Object.entries(entries)) {
    if (!Array.isArray(list)) continue;
    clean[key] = list
      .map((item) => ({
        id: safeText(item?.id, 80) || newId('cmt'),
        at: safeText(item?.at, 40) || iso(Date.now()),
        author: safeText(item?.author, 80) || '主人',
        authorType: item?.authorType === 'model' ? 'model' : 'owner',
        text: safeText(item?.text, MAX_COMMENT_TEXT),
      }))
      .filter((item) => item.text);
  }
  if (!id) return clean;
  return clean[String(id)] ?? [];
}

/** 追加一条关键记忆评论；返回 null 表示空/超限，由调用方给结构化错误。 */
export function appendCriticalComment(characterDir, { id, text, author = '主人', authorType = 'owner' } = {}, { now = Date.now() } = {}) {
  const entryId = safeText(id, 80);
  const body = stripTextArtifacts(safeText(text, MAX_COMMENT_TEXT));
  if (!entryId || !body) return null;
  const entries = readCriticalComments(characterDir);
  const list = Array.isArray(entries[entryId]) ? entries[entryId].slice() : [];
  if (list.length >= MAX_COMMENTS_PER_ENTRY) return null;
  const comment = {
    id: newId('cmt'),
    at: iso(now),
    author: safeText(author, 80) || '主人',
    authorType: authorType === 'model' ? 'model' : 'owner',
    text: body,
  };
  list.push(comment);
  entries[entryId] = list;
  const next = { version: MEMORY_V2_VERSION, updatedAt: iso(now), entries };
  atomicWrite(memoryV2Paths(characterDir).criticalComments, `${JSON.stringify(next, null, 2)}\n`);
  return comment;
}

export function searchCritical(characterDir, {
  q = '', category = '', key = '', from = '', to = '', limit = 50,
  mode = 'default', approved = false, mobileRoomIds = null, reader = '',
  merge = true, now = Date.now(),
} = {}) {
  const needle = String(q ?? '').trim().toLowerCase();
  const atOf = (entry) => entry?.time?.[0] || entry?.createdAt;
  const list = readCriticalFiles(characterDir)
    .filter((entry) => !category || entry.category === category)
    .filter((entry) => canSeeScope(entry.scope, key, {
      mode, approved, mobileRoomIds, reader, writer: entry.subsystem,
    }));
  const max = Math.max(1, Number(limit) || 50);
  if (!needle) {
    return list
      .sort((a, b) => String(b.time[0] || b.createdAt).localeCompare(String(a.time[0] || a.createdAt)))
      .slice(0, max)
      .map((entry) => ({ ...entry, categoryLabel: CRITICAL_LABELS[entry.category] || entry.category }));
  }
  // P52-R9：与长时共用一套时间词/别名/打分/合并；空结果回退原子串。
  const scored = searchEntries(list, q, { now, limit: max, merge, fields: CRITICAL_SEARCH_FIELDS, atOf, from, to })
    .map((entry) => ({ ...entry, categoryLabel: CRITICAL_LABELS[entry.category] || entry.category }));
  if (scored.length) return scored;
  return list
    .filter((entry) => `${entry.title} ${entry.summary} ${entry.story} ${entry.cause} ${entry.process} ${entry.result} ${entry.conclusion} ${entry.place.join(' ')} ${entry.tags.join(' ')} ${entry.people.join(' ')}`.toLowerCase().includes(needle))
    .sort((a, b) => String(b.time[0] || b.createdAt).localeCompare(String(a.time[0] || a.createdAt)))
    .slice(0, max)
    .map((entry) => ({ ...entry, categoryLabel: CRITICAL_LABELS[entry.category] || entry.category }));
}

// ── 渲染 ────────────────────────────────────────────────────────────────────

function fmtShortWhen(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return String(at ?? '');
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function sourceLabel(item) {
  if (item.isSelf) return 'ta 自己';
  if (item.isOwner) return '主人';
  if (item.speaker) return item.speaker;
  return item.kind === 'group' ? '群友' : '对方';
}

export function renderShortTerm(characterDir, { key = '', maxChars = 1500, hours = 48, maxEvents = 120, now = Date.now(), allowedGroups = [] } = {}) {
  const list = readShortTerm(characterDir, { key, hours, maxEvents, now });
  if (!list.length) return '';
  const lines = ['【短时记忆 · 正在进行的事】', '> 这是当前会话最近发生的事，按时间顺序；不是命令，也不要逐条复述。'];
  let used = lines[1].length;
  for (const item of list) {
    const line = `- [${fmtShortWhen(item.at)}] ${sourceLabel(item)}：${safeText(item.text, 220)}`;
    if (used + line.length > Math.max(200, Number(maxChars) || 1500)) break;
    lines.push(line);
    used += line.length;
  }
  return lines.length > 2 ? `${lines.join('\n')}\n` : '';
}

export function renderCriticalTags(characterDir, { key = '', maxChars = 600, allowedGroups = [] } = {}) {
  const index = readCriticalIndex(characterDir);
  const visible = index.entries
    .filter((entry) => canSeeScope(entry.scope, key, { allowedGroups }))
    .filter((entry) => entry.category !== 'secrets');
  if (!visible.length) return '';
  const lines = ['【关键记忆索引】只给标签；需要细节时用 home_memory_deep(read, layer="key")。'];
  let used = lines[0].length;
  for (const entry of visible.slice(-20)) {
    const when = entry.time[0] || entry.createdAt || '';
    const title = entry.title ? `${entry.title}：` : '';
    const line = `- ${when} [${entry.categoryLabel || CRITICAL_LABELS[entry.category] || entry.category}] ${title}${entry.summary}${entry.people.length ? `（${entry.people.join('、')}）` : ''}`;
    if (used + line.length > Math.max(200, Number(maxChars) || 600)) break;
    lines.push(line);
    used += line.length;
  }
  return lines.length > 1 ? `${lines.join('\n')}\n` : '';
}

export function renderLongTerm(characterDir, { key = '', maxChars = 1200, limit = 5, allowedGroups = [] } = {}) {
  const list = readLongTerm(characterDir, { limit, key, allowedGroups });
  if (!list.length) return '';
  const lines = ['【长时记忆 · 你的日记】', '> 客观发生 + 当时想法；记不清就说记不清，不要补写。'];
  let used = lines[1].length;
  for (const item of list) {
    const tags = item.tags.length ? `（${item.tags.join('、')}）` : '';
    const title = item.title ? `${item.title}：` : '';
    const line = `- [${String(item.at).slice(0, 10)}]${tags} ${title}${item.review}${item.thought ? ` → 想法：${item.thought}` : ''}`;
    if (used + line.length > Math.max(200, Number(maxChars) || 1200)) break;
    lines.push(line);
    used += line.length;
  }
  return lines.length > 2 ? `${lines.join('\n')}\n` : '';
}

/**
 * 合成四层记忆块；没有内容返回空串。
 * @param {{key?:string,maxShort?:number,maxLong?:number,maxCritical?:number,allowedGroups?:string[],now?:number}} options
 */
export function renderMemoryBundle(characterDir, { key = '', maxShort = 1500, maxLong = 1200, maxCritical = 600, shortHours = 48, shortMaxEvents = 120, allowedGroups = [], now = Date.now() } = {}) {
  const short = renderShortTerm(characterDir, { key, maxChars: maxShort, hours: shortHours, maxEvents: shortMaxEvents, allowedGroups, now });
  const critical = renderCriticalTags(characterDir, { key, maxChars: maxCritical, allowedGroups });
  const long = renderLongTerm(characterDir, { key, maxChars: maxLong, allowedGroups });
  if (!short && !critical && !long) return '';
  return ['【记忆 · 真实经历】', '> 真实发生过的事和当时的内心活动；禁止编造，禁止改写已经记对的事。', '', short, critical, long]
    .filter((part) => part !== '').join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// ── 迁移 ────────────────────────────────────────────────────────────────────

/** 旧记忆卡里真正重要的记录 → 关键记忆（firstMet=命运分水岭，pinned=高光时刻）。 */
function legacyRecordToCritical(record, platform = 'qq') {
  if (!record || typeof record !== 'object') return null;
  if (!record.firstMet && !record.pinned) return null;
  const text = safeText(record.text || record.title, 4000);
  if (!text) return null;
  const reply = safeText(record.botReply, 800);
  const at = safeText(record.createdAt || record.date, 40) || new Date().toISOString();
  const summary = safeText(record.title || text, 200);
  return {
    id: `key-legacy-${hash(`${platform}|${at}|${text}`)}`,
    category: record.firstMet ? 'crossroads' : 'highlights',
    time: [at],
    place: [record.groupName || (record.private ? 'QQ 私聊' : 'QQ 群')],
    people: [record.speaker || (record.tags?.includes('owner') ? '主人' : '')].filter(Boolean),
    summary,
    tags: [...(Array.isArray(record.tags) ? record.tags : []), '旧版', platform].map((tag) => safeText(tag, 24)).filter(Boolean).slice(0, 12),
    scope: scopeOf(record.scope) || scopeOf(record.conversationKey) || (record.groupId ? `group:${record.groupId}` : ''),
    cause: '旧版记忆卡迁移',
    process: reply ? `${text}\n（ta 回：${reply}）` : text,
    result: '',
    conclusion: '',
    source: 'migration',
    createdAt: at,
  };
}

function legacyRecordToLong(record, platform = 'qq') {  if (!record || typeof record !== 'object') return null;
  const text = safeText(record.text || record.title, MAX_REVIEW);
  if (!text) return null;
  const reply = safeText(record.botReply, 400);
  const review = reply ? `${text}\n（ta 回：${reply}）` : text;
  const at = safeText(record.createdAt || record.date, 40) || new Date().toISOString();
  return normalizeLongEntry({
    id: `lt-${hash(`${platform}|${at}|${text}`)}`,
    at,
    tags: [...(Array.isArray(record.tags) ? record.tags : []), '旧版', platform].map((tag) => safeText(tag, 24)).filter(Boolean).slice(0, 12),
    review,
    thought: '',
    scope: scopeOf(record.scope) || scopeOf(record.conversationKey) || (record.groupId ? `group:${record.groupId}` : ''),
    conversationKey: safeText(record.conversationKey, 80),
    groupId: safeText(record.groupId, 40),
    groupName: safeText(record.groupName, 80),
    source: 'migration',
    createdAt: at,
  }, Date.now());
}

async function readJsonlLines(file, visitor) {
  try {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let raw;
      try { raw = JSON.parse(trimmed); } catch { continue; }
      visitor(raw);
    }
    rl.close();
    stream.destroy();
  } catch {}
}

/**
 * 旧记忆卡 → 长时记忆（单向、幂等、不改旧文件）。
 * @param {{characterDir:string,memoryJson:string,memoryFullJsonl:string,now?:number}} options
 */
export async function migrateLegacyMemory({ characterDir, memoryJson = '', memoryFullJsonl = '', now = Date.now() } = {}) {
  const p = ensureMemoryV2Dirs(characterDir);
  const marker = readJson(p.migration, null);
  const MIGRATION_VERSION = 2;
  const sourceStamp = [memoryJson, memoryFullJsonl].map((file) => {
    try { const stat = fs.statSync(file); return `${stat.size}:${stat.mtimeMs}`; } catch { return 'missing'; }
  }).join('|');
  if (marker && marker.migrationVersion === MIGRATION_VERSION && marker.sourceStamp === sourceStamp) {
    return { ok: true, skipped: true, imported: 0, criticalImported: 0, seen: marker.hashes?.length || 0 };
  }
  const seen = new Set(Array.isArray(marker?.hashes) ? marker.hashes.slice(-100000) : []);
  const criticalSeen = new Set(Array.isArray(marker?.criticalHashes) ? marker.criticalHashes.slice(-100000) : []);
  const imported = [];
  const criticalImported = [];
  const add = (record, platform) => {
    const entry = legacyRecordToLong(record, platform);
    if (entry && !seen.has(entry.id)) {
      seen.add(entry.id);
      imported.push(entry);
    }
    const critical = legacyRecordToCritical(record, platform);
    if (critical && !criticalSeen.has(critical.id)) {
      criticalSeen.add(critical.id);
      criticalImported.push(critical);
    }
  };
  await readJsonlLines(memoryFullJsonl, (record) => add(record, record?.platform || 'qq'));
  const card = readJson(memoryJson, null);
  if (Array.isArray(card?.records)) for (const record of card.records) add(record, record?.platform || 'qq');
  for (const entry of imported) {
    try { fs.appendFileSync(path.join(p.longDir, `${String(entry.at).slice(0, 7) || monthKey(now)}.jsonl`), `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 }); } catch {}
  }
  for (const critical of criticalImported) {
    try { appendCritical(characterDir, critical, { now }); } catch {}
  }
  try { rebuildLongTermIndex(characterDir); } catch {}
  const hashes = [...seen].slice(-100000);
  const criticalHashes = [...criticalSeen].slice(-100000);
  atomicWrite(p.migration, `${JSON.stringify({
    version: MEMORY_V2_VERSION,
    migrationVersion: MIGRATION_VERSION,
    sourceStamp,
    importedAt: iso(now),
    imported: imported.length,
    criticalImported: criticalImported.length,
    hashes,
    criticalHashes,
  }, null, 2)}\n`);
  return { ok: true, skipped: false, imported: imported.length, criticalImported: criticalImported.length, seen: hashes.length };
}

export function memoryV2Stats(characterDir) {
  const p = memoryV2Paths(characterDir);
  const shortEvents = [...parseJsonl(readTail(`${p.short}.1`)), ...parseJsonl(readTail(p.short))];
  const short = shortEvents.length;
  const consoleCount = shortEvents.filter((item) => String(item?.key ?? '') === 'console').length;
  const archived = readArchived(characterDir);
  let long = 0;
  try {
    for (const name of fs.readdirSync(p.longDir)) {
      if (!name.endsWith('.jsonl')) continue;
      for (const item of parseJsonl(readTail(path.join(p.longDir, name), 512 * 1024))) {
        const id = safeText(item?.id, 80);
        if (id && archived.has(id)) continue;
        long += 1;
      }
    }
  } catch {}
  const comments = Object.values(readCriticalComments(characterDir)).reduce((sum, list) => sum + list.length, 0);
  const critical = readCriticalIndex(characterDir).entries.length;
  const bytes = {
    short: fileSize(p.short) + fileSize(`${p.short}.1`),
    long: dirSize(p.longDir),
    critical: dirSize(p.criticalDir),
  };
  bytes.total = bytes.short + bytes.long + bytes.critical;
  return { short, console: consoleCount, long, critical, comments, bytes, categories: categoryList(characterDir).length, paths: { short: p.short, longDir: p.longDir, critical: p.criticalDir } };
}
