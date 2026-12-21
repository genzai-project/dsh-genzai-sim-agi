/**
 * @file src/wechat-notes.js
 * @role 每个微信会话（好友私聊 / 群）一份「会话小抄」文件（wechat notes）：
 *       key 归一、Markdown 解析/序列化、原子写、索引、归档；纯逻辑 + 文件 store。
 * @exports WECHAT_NOTE_VERSION, WECHAT_NOTE_LIMITS, WECHAT_NOTE_SECTIONS, wechatNoteError, wechatNoteStatusFor,
 *          normalizeWechatNoteKey, wechatNoteDir, wechatNoteFileName, wechatNotePath,
 *          readWechatNote, writeWechatNote, appendWechatNote, removeWechatNote, listWechatNotes,
 *          renderWechatNotePromptLine, parseWechatNoteBody, serializeWechatNote
 * @depends node:fs, node:path, ./wechat/key.js
 * @note 照 src/qq-notes.js 的模型（三段 词义/口癖/备注、每条带状态与日期、单文件上限、原子写、删除先归档）。
 *       key 只认微信会话键 `wechat:<账号>:<private|group>:<对象>` 或短的 `group:<id>` / `private:<id>`；
 *       文件按「会话 id」一份（`group-<id>.md` / `private-<id>.md`），与 QQ 的 qq-notes 目录分开。
 *       目录 `<角色目录>/wechat-notes/`。单文件 ≤8KB、≤200 条；删除先归档、不静默丢。
 * @ai 改这个文件前：① key 绝不能用调用方原始字符串拼路径；② 所有写走 temp + rename；
 *       ③ 错误消息里不要带绝对路径（路由会原样回给模型）；④ 只读写 wechat: 命名空间，不碰 QQ key。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseSessionKey as parseWechatSessionKey, SESSION_KEY_RE } from './wechat/key.js';
import { hasVacuumSecret } from './memory-policy.js';

export const WECHAT_NOTE_VERSION = 1;

export const WECHAT_NOTE_LIMITS = Object.freeze({
  maxBytes: 8 * 1024,
  maxEntries: 200,
  maxTerm: 80,
  maxMeaning: 400,
});

export const WECHAT_NOTE_SECTIONS = Object.freeze([
  Object.freeze({ id: 'word', title: '词义' }),
  Object.freeze({ id: 'habit', title: '口癖' }),
  Object.freeze({ id: 'note', title: '备注' }),
]);

const SECTION_BY_TITLE = new Map(WECHAT_NOTE_SECTIONS.map((item) => [item.title, item.id]));
const SECTION_IDS = new Set(WECHAT_NOTE_SECTIONS.map((item) => item.id));
const SECTION_ALIASES = new Map([
  ['word', 'word'], ['词义', 'word'], ['词', 'word'],
  ['habit', 'habit'], ['口癖', 'habit'], ['习惯', 'habit'],
  ['note', 'note'], ['备注', 'note'], ['其他', 'note'],
]);
const STATUS_LABEL = Object.freeze({ confirmed: '已确认', pending: '待确认' });
const SHORT_COUNTERPART_RE = /^(group|private):([A-Za-z0-9_][A-Za-z0-9_.@+\-]{0,127})$/;

const ERROR_STATUS = Object.freeze({
  WECHAT_NOTE_KEY: 400,
  WECHAT_NOTE_BODY: 400,
  WECHAT_NOTE_PARSE: 400,
  WECHAT_NOTE_NOT_FOUND: 404,
  WECHAT_NOTE_TOO_LARGE: 413,
});

/** 统一的错误对象：`{code, error, hint, status}`；不把绝对路径写进 message/hint。 */
export function wechatNoteError(code, error, hint = '', status = 0) {
  const err = new Error(String(error || code));
  err.code = String(code || 'WECHAT_NOTE_ERROR');
  err.error = String(error || code);
  err.hint = String(hint || '');
  err.status = Number(status) || ERROR_STATUS[code] || 500;
  return err;
}

/** 错误码对应的默认 HTTP 状态（路由与测试共用）。 */
export function wechatNoteStatusFor(code) {
  return ERROR_STATUS[code] || 500;
}

/**
 * key 归一：
 *  - `wechat:<账号>:<private|group>:<对象>`（S1 key.js 口径）→ 原样规范键；
 *  - `group:<id>` / `private:<id>`（S1 段规则）→ 短键原样。
 * 其余一律 WECHAT_NOTE_KEY；拒绝 `..`、路径分隔符、NUL、空白注入。
 */
export function normalizeWechatNoteKey(key) {
  const raw = String(key ?? '').trim();
  const bad = () => wechatNoteError(
    'WECHAT_NOTE_KEY',
    'key 必须是 wechat:<账号>:<private|group>:<对象>，或 group:<id> / private:<id>',
    '只认当前微信会话自己的 key；不要传路径或 QQ 会话 key',
  );
  if (!raw || raw.length > 400) throw bad();
  if (raw.includes('..') || /[\\/\s\0]/.test(raw)) throw bad();
  if (raw.startsWith('wechat:')) {
    const parsed = parseWechatSessionKey(raw);
    if (!parsed) throw bad();
    // parseSessionKey 已校验各段；canonicalSessionKey 保证输出口径唯一。
    return `wechat:${parsed.account}:${parsed.kind}:${parsed.id}`;
  }
  const matched = SHORT_COUNTERPART_RE.exec(raw);
  if (!matched) throw bad();
  return `${matched[1]}:${matched[2]}`;
}

/** 归一后的 key 是否是完整微信会话键。 */
export function isFullWechatNoteKey(key) {
  return SESSION_KEY_RE.test(String(key ?? ''));
}

/** 归一后的 key → 文件主名（group-123 / private-456）；完整键只看会话 kind/id（同角色一号绑定，账号不拆文件）。 */
export function wechatNoteFileStem(key) {
  const normalized = normalizeWechatNoteKey(key);
  if (normalized.startsWith('wechat:')) return normalized.slice(normalized.indexOf(':', 7) + 1).replace(':', '-');
  return normalized.replace(':', '-');
}

/** 归一后的 key → 文件名（group-123.md / private-456.md）。 */
export function wechatNoteFileName(key) {
  return `${wechatNoteFileStem(key)}.md`;
}

/** `<角色目录>/wechat-notes`；角色目录为空/路径异常一律 WECHAT_NOTE_KEY。 */
export function wechatNoteDir(characterDir) {
  const base = String(characterDir ?? '').trim();
  if (!base) throw wechatNoteError('WECHAT_NOTE_KEY', '缺少角色目录', '先让主人建好当前角色');
  const dir = path.resolve(base);
  const root = path.join(dir, 'wechat-notes');
  const rel = path.relative(dir, root);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw wechatNoteError('WECHAT_NOTE_KEY', '角色目录不合法', '检查当前角色目录');
  }
  return root;
}

/** 归一后的 key → 绝对文件路径；再做一次「必须落在 wechat-notes 下」的断言。 */
export function wechatNotePath(characterDir, key) {
  const dir = wechatNoteDir(characterDir);
  const file = path.join(dir, wechatNoteFileName(key));
  const rel = path.relative(dir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw wechatNoteError('WECHAT_NOTE_KEY', 'key 会越出 wechat-notes 目录', '只传微信会话 key');
  }
  return file;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function localDay(now) {
  const date = new Date(now);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localIso(now) {
  const date = new Date(now);
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${localDay(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    + `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function archiveStamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

function normalizeDate(value) {
  const text = String(value ?? '').trim();
  const matched = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (!matched) return '';
  return `${matched[1]}-${pad2(Number(matched[2]))}-${pad2(Number(matched[3]))}`;
}

function normalizeSection(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return SECTION_ALIASES.get(raw.toLowerCase()) || '';
}

export function parseWechatNoteBody(text) {
  if (typeof text !== 'string') {
    throw wechatNoteError('WECHAT_NOTE_PARSE', '正文必须是字符串', '按文件格式传整份 Markdown');
  }
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const note = { title: '', updatedAt: '', entries: [] };
  let section = '';
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('## ')) {
      const id = SECTION_BY_TITLE.get(line.slice(3).trim());
      if (!id) {
        throw wechatNoteError('WECHAT_NOTE_PARSE', `无法识别的段落：${line.slice(0, 20)}`, '只支持 ## 词义 / ## 口癖 / ## 备注');
      }
      section = id;
      continue;
    }
    if (line.startsWith('#')) {
      if (!note.title) {
        note.title = line.slice(1).trim();
        continue;
      }
      throw wechatNoteError('WECHAT_NOTE_PARSE', '文件里有多个标题行', '只保留第一行 # <key>');
    }
    const stamp = /^updatedAt\s*[:：]\s*(.+)$/i.exec(line);
    if (stamp) {
      note.updatedAt = stamp[1].trim();
      continue;
    }
    if (line.startsWith('- ')) {
      const entry = parseEntryLine(line.slice(2), section);
      if (entry) note.entries.push(entry);
    }
  }
  return note;
}

function parseEntryLine(text, section) {
  const parts = String(text ?? '').split('｜').map((item) => item.trim());
  const term = String(parts[0] ?? '').trim();
  if (!term) return null;
  const meaning = String(parts[1] ?? '').trim();
  const STATUS_TOKEN = /已确认|已核实|待确认|未确认|存疑|confirmed|pending|true|false|^(?:yes|no|y|n|0|1)$/i;
  let statusRaw = String(parts[2] ?? '').trim();
  let dateRaw = String(parts[3] ?? '').trim();
  if (statusRaw && !STATUS_TOKEN.test(statusRaw) && STATUS_TOKEN.test(dateRaw)) {
    statusRaw = dateRaw;
    dateRaw = '';
  }
  let status = 'pending';
  if (/待确认|未确认|存疑|pending|false|^(?:no|n|0)$/i.test(statusRaw)) status = 'pending';
  else if (/已确认|已核实|确认|confirmed|true|yes|^1$/i.test(statusRaw)) status = 'confirmed';
  return { section: section || 'note', term, meaning, status, date: normalizeDate(dateRaw) };
}

/** 序列化：标题 + updatedAt + 三段；每条固定 4 段 `词｜意思｜已确认/待确认｜日期`。 */
export function serializeWechatNote(note) {
  const key = normalizeWechatNoteKey(note?.key ?? '');
  const entries = Array.isArray(note?.entries) ? note.entries : [];
  const grouped = { word: [], habit: [], note: [] };
  for (const entry of entries) {
    const section = SECTION_IDS.has(entry?.section) ? entry.section : 'note';
    const term = String(entry?.term ?? '').trim();
    if (!term) continue;
    grouped[section].push({
      term,
      meaning: String(entry?.meaning ?? '').trim(),
      status: entry?.status === 'confirmed' ? 'confirmed' : 'pending',
      date: normalizeDate(entry?.date) || '',
    });
  }
  const lines = [`# ${key}`, `updatedAt: ${String(note?.updatedAt || '').trim() || localIso(Date.now())}`, ''];
  for (const section of WECHAT_NOTE_SECTIONS) {
    lines.push(`## ${section.title}`);
    for (const entry of grouped[section.id]) {
      lines.push(`- ${entry.term}｜${entry.meaning}｜${STATUS_LABEL[entry.status]}｜${entry.date}`);
    }
    lines.push('');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function fileUpdatedAt(file) {
  try { return new Date(fs.statSync(file).mtimeMs).toISOString(); } catch { return ''; }
}

function emptyNote(key) {
  return { key, title: '', updatedAt: '', entries: [] };
}

/** 读一份小抄。不存在 → WECHAT_NOTE_NOT_FOUND（404）；坏格式 → WECHAT_NOTE_PARSE（500）。 */
export function readWechatNote(characterDir, key) {
  const normalized = normalizeWechatNoteKey(key);
  const file = wechatNotePath(characterDir, normalized);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw wechatNoteError('WECHAT_NOTE_NOT_FOUND', '这个会话还没有小抄文件', '用 home_wechat_note(action="append") 记一条；或先 list 看看');
    }
    throw wechatNoteError('WECHAT_NOTE_PARSE', '小抄文件读取失败', '检查角色目录权限/磁盘后重试；本次未改动文件', 500);
  }
  let parsed;
  try {
    parsed = parseWechatNoteBody(text);
  } catch {
    throw wechatNoteError('WECHAT_NOTE_PARSE', '小抄文件格式坏了，读不出来', '让主人检查文件，或由主循环整份重写；本次未改动文件', 500);
  }
  return {
    ok: true,
    key: normalized,
    file: wechatNoteFileName(normalized),
    body: text,
    entries: parsed.entries,
    count: parsed.entries.length,
    chars: Buffer.byteLength(text, 'utf8'),
    updatedAt: parsed.updatedAt || fileUpdatedAt(file),
  };
}

function normalizeParsedNote(key, parsed, now) {
  const today = localDay(now);
  const entries = [];
  for (const entry of Array.isArray(parsed?.entries) ? parsed.entries : []) {
    const term = String(entry?.term ?? '').trim();
    if (!term) continue;
    if (term.length > WECHAT_NOTE_LIMITS.maxTerm) {
      throw wechatNoteError('WECHAT_NOTE_BODY', `有一条词太长（上限 ${WECHAT_NOTE_LIMITS.maxTerm} 字）`, '把长句拆短，或放到备注里');
    }
    const meaning = String(entry?.meaning ?? '').trim();
    if (meaning.length > WECHAT_NOTE_LIMITS.maxMeaning) {
      throw wechatNoteError('WECHAT_NOTE_BODY', `有一条意思太长（上限 ${WECHAT_NOTE_LIMITS.maxMeaning} 字）`, '长内容拆成几条，或放到备注里');
    }
    entries.push({
      section: SECTION_IDS.has(entry?.section) ? entry.section : 'note',
      term,
      meaning,
      status: entry?.status === 'confirmed' ? 'confirmed' : 'pending',
      date: normalizeDate(entry?.date) || today,
    });
  }
  return { key, title: '', updatedAt: parsed?.updatedAt || localIso(now), entries };
}

function assertNoteLimits(note, text) {
  if (note.entries.length > WECHAT_NOTE_LIMITS.maxEntries) {
    throw wechatNoteError('WECHAT_NOTE_TOO_LARGE', `小抄超过 ${WECHAT_NOTE_LIMITS.maxEntries} 条上限（当前 ${note.entries.length} 条）`, '删掉不用的旧词条再写');
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > WECHAT_NOTE_LIMITS.maxBytes) {
    throw wechatNoteError('WECHAT_NOTE_TOO_LARGE', `小抄文件超过 ${WECHAT_NOTE_LIMITS.maxBytes} 字节上限（当前 ${bytes} 字节）`, '删掉不用的旧词条/缩短意思再写');
  }
}

function writeNoteFile(characterDir, note) {
  const file = wechatNotePath(characterDir, note.key);
  const text = serializeWechatNote(note);
  assertNoteLimits(note, text);
  atomicWrite(file, text);
  try { refreshIndex(characterDir); } catch {}
  return { file: wechatNoteFileName(note.key), body: text };
}

function noteSummary(characterDir, file, key, fileName) {
  const absolute = path.join(wechatNoteDir(characterDir), file);
  const text = fs.readFileSync(absolute, 'utf8');
  const parsed = parseWechatNoteBody(text);
  const entries = parsed.entries;
  const recentEntries = entries.slice(-3).reverse().map((entry) => ({ term: entry.term, meaning: entry.meaning, status: entry.status }));
  return {
    key,
    file: fileName,
    entries: entries.length,
    terms: entries.length,
    chars: Buffer.byteLength(text, 'utf8'),
    updatedAt: parsed.updatedAt || fileUpdatedAt(absolute),
    recent: recentEntries.map((entry) => entry.term),
    recentEntries,
  };
}

function scanSummaries(characterDir) {
  const dir = wechatNoteDir(characterDir);
  let dirents = [];
  try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const items = [];
  for (const entry of dirents) {
    if (!entry.isFile()) continue;
    const matched = /^(group|private)-(.+)\.md$/.exec(entry.name);
    if (!matched) continue;
    try {
      items.push(noteSummary(characterDir, entry.name, `${matched[1]}:${matched[2]}`, entry.name));
    } catch {
      // 坏文件不拖垮整个列表。
    }
  }
  return items;
}

function indexPayload(items, now) {
  const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const updatedAt = items.map((item) => item.updatedAt).filter(Boolean).sort().at(-1) || '';
  const map = {};
  for (const item of sorted) map[item.key] = item;
  return { version: WECHAT_NOTE_VERSION, updatedAt: updatedAt || localIso(now), items: map };
}

function refreshIndex(characterDir, now = Date.now()) {
  const items = scanSummaries(characterDir);
  const payload = indexPayload(items, now);
  const file = path.join(wechatNoteDir(characterDir), '_index.json');
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  let current = '';
  try { current = fs.readFileSync(file, 'utf8'); } catch {}
  if (current !== text) atomicWrite(file, text);
  return items;
}

function archiveNote(characterDir, key, body, now) {
  const dir = path.join(wechatNoteDir(characterDir), '_archive');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = archiveStamp(now);
  let name = `${stamp}-${wechatNoteFileName(key)}`;
  for (let n = 1; fs.existsSync(path.join(dir, name)); n += 1) {
    name = `${stamp}-${n}-${wechatNoteFileName(key)}`;
  }
  atomicWrite(path.join(dir, name), body);
  return name;
}

/** 整份写入（write 是明确重写，不归档）。 */
export function writeWechatNote(characterDir, key, body, { now = Date.now() } = {}) {
  const normalized = normalizeWechatNoteKey(key);
  const text = typeof body === 'string' ? body : '';
  if (!text.trim()) {
    throw wechatNoteError('WECHAT_NOTE_BODY', '正文不能为空', '要整份重写就用 write 传完整 Markdown；删一条用 remove');
  }
  if (Buffer.byteLength(text, 'utf8') > WECHAT_NOTE_LIMITS.maxBytes) {
    throw wechatNoteError('WECHAT_NOTE_TOO_LARGE', `正文超过 ${WECHAT_NOTE_LIMITS.maxBytes} 字节上限`, '删掉不用的旧词条再写');
  }
  const parsed = parseWechatNoteBody(text);
  const note = normalizeParsedNote(normalized, parsed, now);
  note.updatedAt = localIso(now);
  const written = writeNoteFile(characterDir, note);
  return {
    ok: true, key: normalized, action: 'write', file: written.file, body: written.body,
    entries: note.entries, count: note.entries.length, chars: Buffer.byteLength(written.body, 'utf8'), updatedAt: note.updatedAt,
  };
}

/** 追加一条（同 section 同词合并）。 */
export function appendWechatNote(characterDir, key, { term, meaning = '', confirmed, section = 'word', now = Date.now() } = {}) {
  const normalized = normalizeWechatNoteKey(key);
  const sectionId = normalizeSection(section) || (String(section ?? '').trim() ? '' : 'word');
  if (!sectionId) {
    throw wechatNoteError('WECHAT_NOTE_BODY', 'section 只支持 word / habit / note', 'word=词义、habit=口癖、note=备注');
  }
  const cleanTerm = String(term ?? '').trim();
  if (!cleanTerm) throw wechatNoteError('WECHAT_NOTE_BODY', 'term 不能为空', 'append 至少要说清记哪个词/哪句口癖');
  if (cleanTerm.length > WECHAT_NOTE_LIMITS.maxTerm) {
    throw wechatNoteError('WECHAT_NOTE_BODY', `term 最多 ${WECHAT_NOTE_LIMITS.maxTerm} 字`, '把词缩短；长说明放 meaning');
  }
  const cleanMeaning = String(meaning ?? '').trim();
  if (cleanMeaning.length > WECHAT_NOTE_LIMITS.maxMeaning) {
    throw wechatNoteError('WECHAT_NOTE_BODY', `meaning 最多 ${WECHAT_NOTE_LIMITS.maxMeaning} 字`, '长内容拆成几条，或放到备注里');
  }
  let note;
  try {
    const current = readWechatNote(characterDir, normalized);
    note = { key: normalized, title: '', updatedAt: current.updatedAt, entries: current.entries.map((entry) => ({ ...entry })) };
  } catch (error) {
    if (error?.code !== 'WECHAT_NOTE_NOT_FOUND') throw error;
    note = emptyNote(normalized);
  }
  const today = localDay(now);
  const existing = note.entries.find((entry) => entry.section === sectionId && entry.term === cleanTerm);
  let merged = false;
  let entry;
  if (existing) {
    merged = true;
    if (cleanMeaning) existing.meaning = cleanMeaning;
    if (typeof confirmed === 'boolean') existing.status = confirmed ? 'confirmed' : 'pending';
    existing.date = today;
    entry = existing;
  } else {
    if (note.entries.length >= WECHAT_NOTE_LIMITS.maxEntries) {
      throw wechatNoteError('WECHAT_NOTE_TOO_LARGE', `小抄已经有 ${WECHAT_NOTE_LIMITS.maxEntries} 条，到上限了`, '删掉不用的旧词条再记');
    }
    entry = { section: sectionId, term: cleanTerm, meaning: cleanMeaning, status: confirmed === true ? 'confirmed' : 'pending', date: today };
    note.entries.push(entry);
  }
  note.updatedAt = localIso(now);
  const written = writeNoteFile(characterDir, note);
  return {
    ok: true, key: normalized, action: 'append', file: written.file, entries: note.entries, entry,
    added: !merged, merged, count: note.entries.length, chars: Buffer.byteLength(written.body, 'utf8'), updatedAt: note.updatedAt,
  };
}

/** 删一条：删前归档整份旧文件；删空则原文件一起去掉。 */
export function removeWechatNote(characterDir, key, { term, section = '', now = Date.now() } = {}) {
  const normalized = normalizeWechatNoteKey(key);
  const cleanTerm = String(term ?? '').trim();
  if (!cleanTerm) throw wechatNoteError('WECHAT_NOTE_BODY', 'term 不能为空', 'remove 要说明删哪个词/哪句口癖');
  const cleanSection = String(section ?? '').trim() ? normalizeSection(section) : '';
  if (String(section ?? '').trim() && !cleanSection) {
    throw wechatNoteError('WECHAT_NOTE_BODY', 'section 只支持 word / habit / note', '不传则按词在所有段里找');
  }
  const current = readWechatNote(characterDir, normalized);
  const index = current.entries.findIndex((entry) => entry.term === cleanTerm && (!cleanSection || entry.section === cleanSection));
  if (index < 0) {
    throw wechatNoteError('WECHAT_NOTE_NOT_FOUND', `没有这条小抄：${cleanTerm.slice(0, 40)}`, '先 read 看现有词条；要改意思用 append 合并');
  }
  const file = wechatNotePath(characterDir, normalized);
  const archived = archiveNote(characterDir, normalized, current.body, now);
  const removed = current.entries[index];
  const entries = current.entries.filter((_, idx) => idx !== index);
  let updatedAt = current.updatedAt;
  let body = '';
  if (!entries.length) {
    try { fs.unlinkSync(file); } catch {}
    updatedAt = localIso(now);
  } else {
    const note = { key: normalized, title: '', updatedAt: localIso(now), entries };
    body = writeNoteFile(characterDir, note).body;
    updatedAt = note.updatedAt;
  }
  try { refreshIndex(characterDir); } catch {}
  return {
    ok: true, key: normalized, action: 'remove', file: wechatNoteFileName(normalized), removed, archived,
    entries, count: entries.length, chars: Buffer.byteLength(body, 'utf8'), updatedAt,
  };
}

/** 列出全部微信小抄（每次按文件重建索引；目录不存在 → 空）。 */
export function listWechatNotes(characterDir) {
  const dir = wechatNoteDir(characterDir);
  if (!fs.existsSync(dir)) return { ok: true, items: [], count: 0, updatedAt: '' };
  const items = refreshIndex(characterDir);
  const sorted = [...items].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { ok: true, items: sorted, count: sorted.length, updatedAt: sorted[0]?.updatedAt || '' };
}

/**
 * 给提示词段用的一行摘要：空 → 「这个会话还没有小抄记录。」；
 * 有 → 「<key> 有 N 条：词A=意思；词B=待确认；…（+N）」。
 */
export function renderWechatNotePromptLine(note) {
  // P74-R5：含密钥/令牌/配对秘密的条目不进提示词摘要。
  const entries = (Array.isArray(note?.entries) ? note.entries : []).filter((entry) => !hasVacuumSecret(JSON.stringify(entry)));
  if (!entries.length) return '这个会话还没有小抄记录。';
  const key = String(note?.key ?? '').trim();
  const shown = entries.slice(0, 3).map((entry) => {
    if (entry?.status === 'confirmed') return `${entry.term}=${entry.meaning || '（没写意思）'}`;
    return `${entry.term}=待确认`;
  });
  const extra = entries.length > 3 ? `…（+${entries.length - 3}）` : '';
  return `${key ? `${key} ` : ''}有 ${entries.length} 条：${shown.join('；')}${extra}`;
}

/** 运行时读取并摘要；没有文件/坏文件 → 空状态行（不抛错）。 */
export function wechatNotesLineFor(characterDir, key) {
  const emptyLine = '这个会话还没有小抄记录。';
  if (!characterDir) return emptyLine;
  let normalized;
  try { normalized = normalizeWechatNoteKey(key); } catch { return emptyLine; }
  try {
    const note = readWechatNote(characterDir, normalized);
    if (!note.entries.length) return emptyLine;
    const line = renderWechatNotePromptLine(note);
    return line.length > 320 ? `${line.slice(0, 319)}…` : line;
  } catch {
    return emptyLine;
  }
}

export default {
  WECHAT_NOTE_VERSION, WECHAT_NOTE_LIMITS, WECHAT_NOTE_SECTIONS, wechatNoteError, wechatNoteStatusFor,
  normalizeWechatNoteKey, wechatNoteDir, wechatNoteFileName, wechatNotePath,
  readWechatNote, writeWechatNote, appendWechatNote, removeWechatNote, listWechatNotes,
  renderWechatNotePromptLine, wechatNotesLineFor, parseWechatNoteBody, serializeWechatNote,
};
