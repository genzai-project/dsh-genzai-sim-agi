/**
 * @file src/qq-notes.js
 * @role 每个群 / 每个私聊对象一份「会话技巧」文件（QQ notes）：
 *       key 归一、Markdown 解析/序列化、原子写、索引、归档；纯逻辑 + 文件 store。
 * @exports NOTE_VERSION, NOTE_LIMITS, NOTE_SECTIONS, noteError, noteStatusFor,
 *          normalizeNoteKey, noteDir, noteFileName, notePath,
 *          readNote, writeNote, appendNote, removeNote, listNotes,
 *          renderPromptLine, parseNoteBody, serializeNote
 * @depends node:fs, node:path
 * @note 不 import 宿主/桥接状态：角色目录由调用方传入（桥接用 currentCharacterDir()，测试用临时目录）。
 *       工具面是 `home_qq_note`，路由是 `src/bridge/routes/social-v2-qq-note.js`。
 * @note 布局：`<角色目录>/qq-notes/`，文件 `group-<id>.md` / `private-<id>.md`，
 *       索引 `_index.json`，删除/覆盖的旧内容进 `_archive/<时间>-<文件>`。
 * @ai 改这个文件前：① key 只认 group:<数字>/private:<数字>，绝不能用调用方原始字符串拼路径；
 *      ② 所有写走 temp + rename；③ 单文件 ≤8KB、≤200 条；④ 删除先归档、不静默丢；
 *      ⑤ 错误消息里不要带绝对路径（路由会原样回给模型）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseSessionKey } from './qq-key.js';
import { hasVacuumSecret } from './memory-policy.js';

export const NOTE_VERSION = 1;

/** 单文件上限：8 KB / 200 条；单条词/意思的长度上限。 */
export const NOTE_LIMITS = Object.freeze({
  maxBytes: 8 * 1024,
  maxEntries: 200,
  maxTerm: 80,
  maxMeaning: 400,
});

/** 三段固定顺序；section id 只活在代码/工具参数里，文件里写中文标题。 */
export const NOTE_SECTIONS = Object.freeze([
  Object.freeze({ id: 'word', title: '词义' }),
  Object.freeze({ id: 'habit', title: '口癖' }),
  Object.freeze({ id: 'note', title: '备注' }),
]);

const SECTION_BY_TITLE = new Map(NOTE_SECTIONS.map((item) => [item.title, item.id]));
const SECTION_IDS = new Set(NOTE_SECTIONS.map((item) => item.id));
const SECTION_ALIASES = new Map([
  ['word', 'word'], ['词义', 'word'], ['词', 'word'],
  ['habit', 'habit'], ['口癖', 'habit'], ['习惯', 'habit'],
  ['note', 'note'], ['备注', 'note'], ['其他', 'note'],
]);
const STATUS_LABEL = Object.freeze({ confirmed: '已确认', pending: '待确认' });

// 错误码 → 默认 HTTP 状态；路由直接复用，测试也按这张表断言。
const ERROR_STATUS = Object.freeze({
  QQ_NOTE_KEY: 400,
  QQ_NOTE_BODY: 400,
  QQ_NOTE_PARSE: 400,
  QQ_NOTE_NOT_FOUND: 404,
  QQ_NOTE_TOO_LARGE: 413,
});

/**
 * 统一的错误对象：`{code, error, hint, status}`。
 * 不把绝对路径写进 message/hint（会随路由回到模型上下文）。
 */
export function noteError(code, error, hint = '', status = 0) {
  const err = new Error(String(error || code));
  err.code = String(code || 'QQ_NOTE_ERROR');
  err.error = String(error || code);
  err.hint = String(hint || '');
  err.status = Number(status) || ERROR_STATUS[code] || 500;
  return err;
}

/** 错误码对应的默认 HTTP 状态（路由与测试共用）。 */
export function noteStatusFor(code) {
  return ERROR_STATUS[code] || 500;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * key 归一：`group:123` / `private:456`（P59-R10 也接受 `qq:<uin>:group:123`，按会话 id 归一）。
 * 接受全角冒号、大小写、冒号前后空格；数字去掉前导 0。其他一律 QQ_NOTE_KEY。
 * 说明：技巧文件仍按「会话 id」一份（不按账号拆）；多号同群 id 的极端场景留待后续按通道分文件。
 */
export function normalizeNoteKey(key) {
  const raw = String(key ?? '').trim();
  if (!raw || raw.length > 64) {
    throw noteError('QQ_NOTE_KEY', 'key 必须是 group:<数字> 或 private:<数字>', '只认当前群/私聊自己的 key；不要传路径或别的会话 key');
  }
  const text = raw.replace(/：/g, ':').replace(/\s+/g, '').toLowerCase();
  if (text.includes('..') || /[\\/]/.test(text) || text.includes('\0')) {
    throw noteError('QQ_NOTE_KEY', 'key 里不能有路径字符', '只传 group:<数字> 或 private:<数字>');
  }
  const parsed = parseSessionKey(text);
  if (!parsed) {
    throw noteError('QQ_NOTE_KEY', 'key 必须是 group:<数字> 或 private:<数字>', '例如 group:123 / private:456；子系统的 key 不在这里用');
  }
  const id = parsed.id.replace(/^0+(?=\d)/, '');
  return `${parsed.kind}:${id}`;
}

/** 归一后的 key → 文件名（group-123.md / private-456.md）。 */
export function noteFileName(key) {
  const normalized = normalizeNoteKey(key);
  return `${normalized.replace(':', '-')}.md`;
}

/** `<角色目录>/qq-notes`；角色目录为空/路径异常一律 QQ_NOTE_KEY。 */
export function noteDir(characterDir) {
  const base = String(characterDir ?? '').trim();
  if (!base) throw noteError('QQ_NOTE_KEY', '缺少角色目录', '先让主人建好当前角色');
  const dir = path.resolve(base);
  const root = path.join(dir, 'qq-notes');
  const rel = path.relative(dir, root);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw noteError('QQ_NOTE_KEY', '角色目录不合法', '检查当前角色目录');
  }
  return root;
}

/** 归一后的 key → 绝对文件路径；再做一次「必须落在 qq-notes 下」的断言。 */
export function notePath(characterDir, key) {
  const dir = noteDir(characterDir);
  const file = path.join(dir, noteFileName(key));
  const rel = path.relative(dir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw noteError('QQ_NOTE_KEY', 'key 会越出 qq-notes 目录', '只传 group:<数字> 或 private:<数字>');
  }
  return file;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** 本地日期 YYYY-MM-DD（词条日期用；不引入时区库）。 */
function localDay(now) {
  const date = new Date(now);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 本地时间 ISO（带 +08:00 这种偏移），与 DESIGN 的文件头一致。 */
function localIso(now) {
  const date = new Date(now);
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${localDay(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    + `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** 文件时间戳：放进 `_archive/<时间>-...`，避免 `:` 在 Windows 文件名里非法。 */
function archiveStamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

function normalizeDate(value) {
  const text = String(value ?? '').trim();
  let matched = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (!matched) return '';
  return `${matched[1]}-${pad2(Number(matched[2]))}-${pad2(Number(matched[3]))}`;
}

function normalizeSection(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return SECTION_ALIASES.get(raw.toLowerCase()) || '';
}

/**
 * 解析 Markdown 正文。宽进：用户手改多一行说明不会让整份读不出来。
 * 抛 QQ_NOTE_PARSE 的只有三种「结构坏了」：不是字符串、出现未知的 `## 段落`、
 * 或出现第二个标题行。非 `-` 的普通行忽略。
 */
export function parseNoteBody(text) {
  if (typeof text !== 'string') {
    throw noteError('QQ_NOTE_PARSE', '正文必须是字符串', '按文件格式传整份 Markdown');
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
        throw noteError('QQ_NOTE_PARSE', `无法识别的段落：${line.slice(0, 20)}`, '只支持 ## 词义 / ## 口癖 / ## 备注');
      }
      section = id;
      continue;
    }
    if (line.startsWith('#')) {
      if (!note.title) {
        note.title = line.slice(1).trim();
        continue;
      }
      throw noteError('QQ_NOTE_PARSE', '文件里有多个标题行', '只保留第一行 # <key>');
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
  // 兼容 DESIGN §2.1 的口癖示例（状态在最后一格）：第三格不像状态、第四格像状态时对调。
  if (statusRaw && !STATUS_TOKEN.test(statusRaw) && STATUS_TOKEN.test(dateRaw)) {
    statusRaw = dateRaw;
    dateRaw = '';
  }
  // 先判「待确认」再判「确认」：待确认里也含“确认”两个字，顺序反了会全部变成已确认。
  let status = 'pending';
  if (/待确认|未确认|存疑|pending|false|^(?:no|n|0)$/i.test(statusRaw)) status = 'pending';
  else if (/已确认|已核实|确认|confirmed|true|yes|^1$/i.test(statusRaw)) status = 'confirmed';
  return {
    section: section || 'note',
    term,
    meaning,
    status,
    date: normalizeDate(dateRaw),
  };
}

/** 序列化：标题 + updatedAt + 三段；每条固定 4 段 `词｜意思｜已确认/待确认｜日期`。 */
export function serializeNote(note) {
  const key = normalizeNoteKey(note?.key ?? '');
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
  for (const section of NOTE_SECTIONS) {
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

/**
 * 读一份技巧文件。不存在 → QQ_NOTE_NOT_FOUND（404）；解析失败 → QQ_NOTE_PARSE（500）。
 * 返回的 `file` 是相对 qq-notes 的文件名，绝不带绝对路径。
 */
export function readNote(characterDir, key) {
  const normalized = normalizeNoteKey(key);
  const file = notePath(characterDir, normalized);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw noteError('QQ_NOTE_NOT_FOUND', '这个会话还没有技巧文件', '用 home_qq_note(action="append") 记一条；或先 list 看看');
    }
    throw noteError('QQ_NOTE_PARSE', '技巧文件读取失败', '检查角色目录权限/磁盘后重试；本次未改动文件', 500);
  }
  let parsed;
  try {
    parsed = parseNoteBody(text);
  } catch {
    throw noteError('QQ_NOTE_PARSE', '技巧文件格式坏了，读不出来', '让主人检查文件，或由主循环整份重写；本次未改动文件', 500);
  }
  return {
    ok: true,
    key: normalized,
    file: noteFileName(normalized),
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
    if (term.length > NOTE_LIMITS.maxTerm) {
      throw noteError('QQ_NOTE_BODY', `有一条词太长（上限 ${NOTE_LIMITS.maxTerm} 字）`, '把长句拆短，或放到备注里');
    }
    const meaning = String(entry?.meaning ?? '').trim();
    if (meaning.length > NOTE_LIMITS.maxMeaning) {
      throw noteError('QQ_NOTE_BODY', `有一条意思太长（上限 ${NOTE_LIMITS.maxMeaning} 字）`, '长内容拆成几条，或放到备注里');
    }
    entries.push({
      section: SECTION_IDS.has(entry?.section) ? entry.section : 'note',
      term,
      meaning,
      status: entry?.status === 'confirmed' ? 'confirmed' : 'pending',
      date: normalizeDate(entry?.date) || today,
    });
  }
  return {
    key,
    title: '',
    updatedAt: parsed?.updatedAt || localIso(now),
    entries,
  };
}

function assertNoteLimits(note, text) {
  if (note.entries.length > NOTE_LIMITS.maxEntries) {
    throw noteError('QQ_NOTE_TOO_LARGE', `技巧超过 ${NOTE_LIMITS.maxEntries} 条上限（当前 ${note.entries.length} 条）`, '删掉不用的旧词条再写');
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > NOTE_LIMITS.maxBytes) {
    throw noteError('QQ_NOTE_TOO_LARGE', `技巧文件超过 ${NOTE_LIMITS.maxBytes} 字节上限（当前 ${bytes} 字节）`, '删掉不用的旧词条/缩短意思再写');
  }
}

function writeNoteFile(characterDir, note) {
  const file = notePath(characterDir, note.key);
  const text = serializeNote(note);
  assertNoteLimits(note, text);
  atomicWrite(file, text);
  try { refreshIndex(characterDir); } catch {}
  return { file: noteFileName(note.key), body: text };
}

function noteSummary(characterDir, file, key) {
  const absolute = path.join(noteDir(characterDir), file);
  const text = fs.readFileSync(absolute, 'utf8');
  const parsed = parseNoteBody(text);
  const entries = parsed.entries;
  const recentEntries = entries.slice(-3).reverse().map((entry) => ({
    term: entry.term,
    meaning: entry.meaning,
    status: entry.status,
  }));
  return {
    key,
    file,
    entries: entries.length,
    terms: entries.length,
    chars: Buffer.byteLength(text, 'utf8'),
    updatedAt: parsed.updatedAt || fileUpdatedAt(absolute),
    // 老字段：最近 3 个词（字符串），R5 约定保持；R6 页面要“词=意思”时读 recentEntries。
    recent: recentEntries.map((entry) => entry.term),
    recentEntries,
  };
}

function scanSummaries(characterDir) {
  const dir = noteDir(characterDir);
  let dirents = [];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = [];
  for (const entry of dirents) {
    if (!entry.isFile()) continue;
    const matched = /^(group|private)-(\d+)\.md$/.exec(entry.name);
    if (!matched) continue;
    try {
      items.push(noteSummary(characterDir, entry.name, `${matched[1]}:${matched[2]}`));
    } catch {
      // 坏文件不拖垮整个列表；索引也只记读得出来的。
    }
  }
  return items;
}

function indexPayload(items, now) {
  const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const updatedAt = items.map((item) => item.updatedAt).filter(Boolean).sort().at(-1) || '';
  const map = {};
  for (const item of sorted) map[item.key] = item;
  return { version: NOTE_VERSION, updatedAt: updatedAt || localIso(now), items: map };
}

/** 按文件重建 `_index.json`（索引只是缓存，文件才是真源）。 */
function refreshIndex(characterDir, now = Date.now()) {
  const items = scanSummaries(characterDir);
  const payload = indexPayload(items, now);
  const file = path.join(noteDir(characterDir), '_index.json');
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  let current = '';
  try { current = fs.readFileSync(file, 'utf8'); } catch {}
  if (current !== text) atomicWrite(file, text);
  return items;
}

function archiveNote(characterDir, key, body, now) {
  const dir = path.join(noteDir(characterDir), '_archive');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = archiveStamp(now);
  let name = `${stamp}-${noteFileName(key)}`;
  // 同一毫秒删两次也不能互相覆盖：顺延序号。
  for (let n = 1; fs.existsSync(path.join(dir, name)); n += 1) {
    name = `${stamp}-${n}-${noteFileName(key)}`;
  }
  atomicWrite(path.join(dir, name), body);
  return name;
}

/**
 * 整份写入。`body` 必须是非空 Markdown；空/超长 → QQ_NOTE_BODY / QQ_NOTE_TOO_LARGE。
 * 写前不归档（write 是用户/主循环明确重写）；要保留旧内容请先 read。
 */
export function writeNote(characterDir, key, body, { now = Date.now() } = {}) {
  const normalized = normalizeNoteKey(key);
  const text = typeof body === 'string' ? body : '';
  if (!text.trim()) {
    throw noteError('QQ_NOTE_BODY', '正文不能为空', '要整份重写就用 write 传完整 Markdown；删一条用 remove');
  }
  if (Buffer.byteLength(text, 'utf8') > NOTE_LIMITS.maxBytes) {
    throw noteError('QQ_NOTE_TOO_LARGE', `正文超过 ${NOTE_LIMITS.maxBytes} 字节上限`, '删掉不用的旧词条再写');
  }
  const parsed = parseNoteBody(text);
  const note = normalizeParsedNote(normalized, parsed, now);
  note.updatedAt = localIso(now);
  const written = writeNoteFile(characterDir, note);
  return {
    ok: true,
    key: normalized,
    action: 'write',
    file: written.file,
    body: written.body,
    entries: note.entries,
    count: note.entries.length,
    chars: Buffer.byteLength(written.body, 'utf8'),
    updatedAt: note.updatedAt,
  };
}

/**
 * 追加一条（或合并同 section 同词的同一条）。
 * 合并规则：同 section + 同 term → 更新意思/确认状态/日期，不新增重复行。
 * 返回 `{ok, key, action:'append', count, chars, updatedAt, entry, added, merged}`。
 */
export function appendNote(characterDir, key, {
  term, meaning = '', confirmed, section = 'word', now = Date.now(),
} = {}) {
  const normalized = normalizeNoteKey(key);
  const sectionId = normalizeSection(section) || (String(section ?? '').trim() ? '' : 'word');
  if (!sectionId) {
    throw noteError('QQ_NOTE_BODY', 'section 只支持 word / habit / note', 'word=词义、habit=口癖、note=备注');
  }
  const cleanTerm = String(term ?? '').trim();
  if (!cleanTerm) {
    throw noteError('QQ_NOTE_BODY', 'term 不能为空', 'append 至少要说清记哪个词/哪句口癖');
  }
  if (cleanTerm.length > NOTE_LIMITS.maxTerm) {
    throw noteError('QQ_NOTE_BODY', `term 最多 ${NOTE_LIMITS.maxTerm} 字`, '把词缩短；长说明放 meaning');
  }
  const cleanMeaning = String(meaning ?? '').trim();
  if (cleanMeaning.length > NOTE_LIMITS.maxMeaning) {
    throw noteError('QQ_NOTE_BODY', `meaning 最多 ${NOTE_LIMITS.maxMeaning} 字`, '长内容拆成几条，或放到备注里');
  }

  let note;
  try {
    const current = readNote(characterDir, normalized);
    note = {
      key: normalized,
      title: '',
      updatedAt: current.updatedAt,
      entries: current.entries.map((entry) => ({ ...entry })),
    };
  } catch (error) {
    if (error?.code !== 'QQ_NOTE_NOT_FOUND') throw error;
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
    if (note.entries.length >= NOTE_LIMITS.maxEntries) {
      throw noteError('QQ_NOTE_TOO_LARGE', `技巧已经有 ${NOTE_LIMITS.maxEntries} 条，到上限了`, '删掉不用的旧词条再记');
    }
    entry = {
      section: sectionId,
      term: cleanTerm,
      meaning: cleanMeaning,
      status: confirmed === true ? 'confirmed' : 'pending',
      date: today,
    };
    note.entries.push(entry);
  }
  note.updatedAt = localIso(now);
  const written = writeNoteFile(characterDir, note);
  return {
    ok: true,
    key: normalized,
    action: 'append',
    file: written.file,
    entries: note.entries,
    entry,
    added: !merged,
    merged,
    count: note.entries.length,
    chars: Buffer.byteLength(written.body, 'utf8'),
    updatedAt: note.updatedAt,
  };
}

/**
 * 删一条：删前把旧文件整份归档到 `_archive/<时间>-<文件>`，删空则连原文件一起去掉。
 * 找不到文件/词条 → QQ_NOTE_NOT_FOUND。
 */
export function removeNote(characterDir, key, { term, section = '', now = Date.now() } = {}) {
  const normalized = normalizeNoteKey(key);
  const cleanTerm = String(term ?? '').trim();
  if (!cleanTerm) {
    throw noteError('QQ_NOTE_BODY', 'term 不能为空', 'remove 要说明删哪个词/哪句口癖');
  }
  const cleanSection = String(section ?? '').trim() ? normalizeSection(section) : '';
  if (String(section ?? '').trim() && !cleanSection) {
    throw noteError('QQ_NOTE_BODY', 'section 只支持 word / habit / note', '不传则按词在所有段里找');
  }
  const current = readNote(characterDir, normalized);
  const index = current.entries.findIndex((entry) => entry.term === cleanTerm
    && (!cleanSection || entry.section === cleanSection));
  if (index < 0) {
    throw noteError('QQ_NOTE_NOT_FOUND', `没有这条技巧：${cleanTerm.slice(0, 40)}`, '先 read 看现有词条；要改意思用 append 合并');
  }
  const file = notePath(characterDir, normalized);
  const archived = archiveNote(characterDir, normalized, current.body, now);
  const removed = current.entries[index];
  const entries = current.entries.filter((_, idx) => idx !== index);
  let updatedAt = current.updatedAt;
  let body = '';
  if (!entries.length) {
    try { fs.unlinkSync(file); } catch {}
    updatedAt = localIso(now);
  } else {
    const note = {
      key: normalized,
      title: '',
      updatedAt: localIso(now),
      entries,
    };
    body = writeNoteFile(characterDir, note).body;
    updatedAt = note.updatedAt;
  }
  try { refreshIndex(characterDir); } catch {}
  return {
    ok: true,
    key: normalized,
    action: 'remove',
    file: noteFileName(normalized),
    removed,
    archived,
    entries,
    count: entries.length,
    chars: Buffer.byteLength(body, 'utf8'),
    updatedAt,
  };
}

/**
 * 列出全部技巧文件（索引即缓存：每次按文件重建，文件才是真源）。
 * 目录不存在 → 空状态；不创建目录。
 */
export function listNotes(characterDir) {
  const dir = noteDir(characterDir);
  if (!fs.existsSync(dir)) {
    return { ok: true, items: [], count: 0, updatedAt: '' };
  }
  const items = refreshIndex(characterDir);
  const sorted = [...items].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    ok: true,
    items: sorted,
    count: sorted.length,
    updatedAt: sorted[0]?.updatedAt || '',
  };
}

/**
 * 给提示词段用的一行摘要（R6 的 `{{notesLine}}`）：
 *  - 空：`这个会话还没有技巧记录。`
 *  - 有：`group:123 有 7 条：词A=意思；词B=待确认；词C=…（+4）`（最多 3 条）
 */
export function renderPromptLine(note) {
  // P74-R5：含密钥/令牌/配对秘密的条目不进提示词摘要。
  const entries = (Array.isArray(note?.entries) ? note.entries : []).filter((entry) => !hasVacuumSecret(JSON.stringify(entry)));
  if (!entries.length) return '这个会话还没有技巧记录。';
  const key = String(note?.key ?? '').trim();
  const shown = entries.slice(0, 3).map((entry) => {
    if (entry?.status === 'confirmed') return `${entry.term}=${entry.meaning || '（没写意思）'}`;
    return `${entry.term}=待确认`;
  });
  const extra = entries.length > 3 ? `…（+${entries.length - 3}）` : '';
  return `${key ? `${key} ` : ''}有 ${entries.length} 条：${shown.join('；')}${extra}`;
}

export default {
  NOTE_VERSION,
  NOTE_LIMITS,
  NOTE_SECTIONS,
  noteError,
  noteStatusFor,
  normalizeNoteKey,
  noteDir,
  noteFileName,
  notePath,
  readNote,
  writeNote,
  appendNote,
  removeNote,
  listNotes,
  renderPromptLine,
  parseNoteBody,
  serializeNote,
};
