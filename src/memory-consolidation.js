/**
 * @file src/memory-consolidation.js
 * @role P52-R10 整理层草稿管道：有界取material → 本地模型出 JSON → 校验/截断/脱敏 → 草稿 → 审阅应用
 * @exports CONSOLIDATION_DEFAULTS, CONSOLIDATION_VERSION, CONSOLIDATION_MAIL_HINT, SOURCE_KINDS, SELF_VIEW_READERS,
 *          normalizeConsolidationConfig, consolidationDue, redactConsolidationText, reviewHasEvidence,
 *          collectConsolidationMaterial, buildConsolidationPrompt, parseConsolidationReply,
 *          normalizeConsolidationDraft, writeConsolidationDraft, listConsolidationDrafts,
 *          readConsolidationDraft, shrinkDraftForRead, setConsolidationDraftStatus,
 *          consolidateNow, applyConsolidationDraft, rejectConsolidationDraft,
 *          consolidationDir, consolidationPath
 * @depends ./memory-v2.js, ./memory-write-service.js, ./subsystems/commands.js,
 *          ./inner-state.js, ./skills.js, ./character-home-guard.js
 * @note 草稿只写 `<角色>/_work/consolidation/<YYYY-MM-DD>.json`，不进 memory-v2；
 *       成品的写入只在 apply 里，复用 appendLongMemory/appendKeyMemory/saveSkill。
 *       只调本地文字服务，失败就下周再试，**不回退云端**。
 * @ai 改这里前：① 取材必须有界（maxChars/条数）；② 不把路径/令牌/私信原文写进草稿；
 *     ③ 草稿状态 pending/applied/rejected，应用是幂等的；④ 旧正文写前备份到 skills/backups/。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readShortTerm, groupShortTermRounds, readShortTermTitles, readLongTermIndex, CRITICAL_CATEGORIES } from './memory-v2.js';
import { appendLongMemory, appendKeyMemory } from './memory-write-service.js';
import { readCommands } from './subsystems/commands.js';
import { normalizeInnerState } from './inner-state.js';
import { saveSkill, readSkillsIndex, findSkillEntry } from './skills.js';
import { backupBeforeWrite, scanSkillText, scanMemoryText } from './character-home-guard.js';

export const CONSOLIDATION_VERSION = 1;
export const CONSOLIDATION_DEFAULTS = Object.freeze({
  enabled: true,
  everyDays: 7,
  hour: 3,
  maxExperiences: 8,
  // 本地服务固定 num_ctx=8192 token；材料 4800 字 + 指令/模板 + 输出 1800 token 仍在线内。
  maxChars: 4800,
  timeoutMs: 120000,
  keepDays: 30,
});
export const SELF_VIEW_READERS = Object.freeze(['qq-private', 'bili', 'paint', 'pet']);
/** P58-R9：partial = 逐条过目后只收了其中几条。 */
export const CONSOLIDATION_STATUSES = Object.freeze(['pending', 'applied', 'partial', 'rejected']);
/** 素材行尾 id 的 kind；本地模型只能从这四类里取 source。 */
export const SOURCE_KINDS = Object.freeze(['short', 'long', 'command', 'thought']);
/** 信箱里直接告诉主循环：草稿只抽事实，认识页手写，不照抄本地模型。 */
export const CONSOLIDATION_MAIL_HINT = '草稿只抽事实；selfView 由主循环手写，不照抄草稿。用 home_memory_deep(action="consolidate", op="read") 看（每条带 source）；逐条过目后 op="apply" 只传收下的 experiences/corrections（不收的别传），手写认识页传 editedSelfView、自测题传 questions，一条都不收就 op="reject"';
/** P58-R9：整份草稿必须先逐条过目 —— 没有主循环会话 key 或没有一条「收」的，一律不落盘。 */
export const CONSOLIDATION_REVIEW_HINT = '先 op="read" 逐条看：收哪条就在 op="apply" 的 experiences/corrections 里只传那条；一条都不收就 op="reject"';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REVIEW = 1200;
const MAX_QUESTIONS = 3;
const MAX_SELF_VIEW_BODY = 12000;
const DEFAULT_QUESTIONS = Object.freeze([
  '这一周我最在意的事，和上周比有变化吗？',
  '有没有哪条旧判断该改，依据是什么？',
  '下周我想主动做的一件小事是什么？',
]);

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeConsolidationConfig(raw = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: input.enabled !== false,
    everyDays: clampInt(input.everyDays, CONSOLIDATION_DEFAULTS.everyDays, 1, 30),
    hour: clampInt(input.hour, CONSOLIDATION_DEFAULTS.hour, 0, 23),
    maxExperiences: clampInt(input.maxExperiences, CONSOLIDATION_DEFAULTS.maxExperiences, 1, 20),
    maxChars: clampInt(input.maxChars, CONSOLIDATION_DEFAULTS.maxChars, 2000, 8000),
    timeoutMs: clampInt(input.timeoutMs, CONSOLIDATION_DEFAULTS.timeoutMs, 30000, 180000),
    keepDays: clampInt(input.keepDays, CONSOLIDATION_DEFAULTS.keepDays, 7, 180),
  };
}

/** 到点判断：本地小时 >= hour，且距上次 >= everyDays 天；从未跑过视为到点。 */
export function consolidationDue({ lastAt = 0, everyDays = 7, hour = 3, now = Date.now() } = {}) {
  const days = Number(everyDays);
  if (!Number.isFinite(days) || days <= 0) return false;
  const d = new Date(now);
  if (Number.isFinite(Number(hour)) && d.getHours() < Number(hour)) return false;
  const last = typeof lastAt === 'string' ? Date.parse(lastAt) : Number(lastAt);
  if (!Number.isFinite(last) || last <= 0) return true;
  return now - last >= days * DAY_MS;
}

// ── 脱敏 ───────────────────────────────────────────────────────────────────
const SENSITIVE_PAIR_RE = /(?:token|secret|password|passwd|api[_-]?key|authorization|bearer|令牌|密钥|密码|口令)\s*[:=：]\s*[^\s,，。;；\]}]+/gi;
const WINDOWS_PATH_RE = /(?:[A-Za-z]:\\(?:[^\s"'，。；、)]*))/g;
const UNC_PATH_RE = /\\\\[^\s"'，。；、)]+/g;
const UNIX_PATH_RE = /\/(?:Users|home|mnt|opt|var|tmp|root)\/[^\s"'，。；、)]*/g;
const LONG_SECRET_RE = /\b[A-Za-z0-9_-]{32,}\b/g;
const PRIVATE_KEY_RE = /\b(?:private|group):\d+\b/g;

/** 路径/令牌/私信 key → 占位；再按 max 截断。 */
export function redactConsolidationText(value, max = 0) {
  let text = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) return '';
  text = text
    .replace(SENSITIVE_PAIR_RE, '[已脱敏]')
    .replace(WINDOWS_PATH_RE, '[路径已脱敏]')
    .replace(UNC_PATH_RE, '[路径已脱敏]')
    .replace(UNIX_PATH_RE, '[路径已脱敏]')
    .replace(LONG_SECRET_RE, '[已脱敏]')
    .replace(PRIVATE_KEY_RE, '[会话已脱敏]');
  // 明确写成【私信】…的块不写进草稿（私信原文不入整理层）。
  text = text.replace(/【私信】[\s\S]*?(?=\n【|\n##|$)/g, '[私信已省略]');
  if (max > 0) text = text.slice(0, Math.max(1, Number(max) || 1));
  return text.trim();
}

function safeText(value, max) {
  return redactConsolidationText(value, max);
}
function asList(value, { max = 8, itemMax = 40 } = {}) {
  const list = Array.isArray(value) ? value : (value === undefined || value === null || value === '' ? [] : [value]);
  return list.map((item) => safeText(item, itemMax)).filter(Boolean).slice(0, max);
}
function iso(now) {
  return new Date(Number(now) || Date.now()).toISOString();
}
function localDate(now) {
  const d = new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fmtShort(at) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return '';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ── source（素材行 id） ─────────────────────────────────────────────────────
const SOURCE_KIND_ALIASES = Object.freeze({
  short: 'short', round: 'short', rounds: 'short', 短时: 'short',
  long: 'long', 长时: 'long',
  command: 'command', commands: 'command', done: 'command', 命令: 'command', 做完: 'command',
  thought: 'thought', thoughts: 'thought', 心念: 'thought',
});
function normalizeSourceKind(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return SOURCE_KIND_ALIASES[raw] || '';
}
/** 把 {kind,id}/"kind:id"/sourceKind+sourceId 统一成 {kind,id,key}；id 必填。 */
function resolveSourceRef(raw, sources = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let kindRaw = '';
  let idRaw = '';
  const source = raw.source;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    kindRaw = source.kind ?? source.type ?? source.layer ?? '';
    idRaw = source.id ?? '';
  } else if (typeof source === 'string') {
    const text = source.trim();
    const matched = text.match(/^([A-Za-z\u4e00-\u9fa5]+)\s*[:：]\s*(.+)$/);
    if (matched) { kindRaw = matched[1]; idRaw = matched[2]; } else { idRaw = text; }
  }
  if (!idRaw) idRaw = raw.sourceId ?? raw.source_id ?? '';
  if (!kindRaw) kindRaw = raw.sourceKind ?? raw.source_kind ?? '';
  const id = String(idRaw ?? '').trim().slice(0, 120);
  if (!id) return null;
  const kind = normalizeSourceKind(kindRaw);
  if (sources && typeof sources === 'object') {
    if (kind && sources[`${kind}:${id}`]) return { kind, id, key: `${kind}:${id}` };
    // kind 写错/没写时，按唯一 id 反查（id 本身在素材里唯一）。
    const hits = Object.keys(sources).filter((key) => key.endsWith(`:${id}`));
    if (hits.length === 1) {
      const sep = hits[0].indexOf(':');
      return { kind: hits[0].slice(0, sep), id, key: hits[0] };
    }
    return kind ? { kind, id, key: `${kind}:${id}` } : null;
  }
  return kind ? { kind, id, key: `${kind}:${id}` } : null;
}

function sourceTextOf(hit) {
  if (typeof hit === 'string') return hit;
  return String(hit?.text ?? '');
}
function sourceAtOf(hit) {
  if (!hit || typeof hit !== 'object') return 0;
  const at = Number(hit.at);
  return Number.isFinite(at) && at > 0 ? at : 0;
}
function evidenceText(value) {
  return String(value ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}
/**
 * review 与素材行轻量核对：先找 8 字连续片段；不中再看关键词（去重字符）覆盖率 ≥60%。
 * 短于 8 字的 review 只有整段被素材行包含才算命中。
 */
export function reviewHasEvidence(review, materialLine) {
  const a = evidenceText(review);
  const b = evidenceText(materialLine);
  if (!a || !b) return false;
  if (a.length < 8) {
    if (a.length < 4) return false;
    return b.includes(a);
  }
  for (let i = 0; i + 8 <= a.length; i += 1) {
    if (b.includes(a.slice(i, i + 8))) return true;
  }
  const chars = new Set([...a]);
  if (!chars.size) return false;
  let hit = 0;
  for (const ch of chars) if (b.includes(ch)) hit += 1;
  return hit / chars.size >= 0.6;
}


export function consolidationDir(characterDir) {
  return path.join(String(characterDir || ''), '_work', 'consolidation');
}

function safeDraftId(value) {
  const id = String(value ?? '').trim();
  if (!id || !/^[A-Za-z0-9._-]{1,80}$/.test(id) || id.includes('..')) return '';
  return id;
}

export function consolidationPath(characterDir, id) {
  const safe = safeDraftId(id);
  return safe ? path.join(consolidationDir(characterDir), `${safe}.json`) : '';
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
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

// ── 取材（有界） ────────────────────────────────────────────────────────────
function readInnerStateFile(characterDir, now) {
  const raw = readJson(path.join(characterDir, 'inner-state.json'), null);
  if (!raw || typeof raw !== 'object') return null;
  try { return normalizeInnerState(raw, now); } catch { return null; }
}

/**
 * 取材：最近 N 天短时轮次（标题+预览，≤40）、长时条目（≤20）、命令表 done（≤20）、心念（≤10）。
 * 私信轮次只给标题、不给正文预览；所有文本先脱敏；总字数 ≤ maxChars。
 * deps 可注入（测试用），默认读真实角色目录。
 */
export function collectConsolidationMaterial({
  characterDir, now = Date.now(), config = {}, deps = {}, maxChars = 0,
} = {}) {
  const cfg = normalizeConsolidationConfig(config);
  const limitChars = Number(maxChars) > 0 ? Math.max(1, Math.round(Number(maxChars))) : cfg.maxChars;
  const readShort = deps.readShortTerm ?? readShortTerm;
  const groupRounds = deps.groupShortTermRounds ?? groupShortTermRounds;
  const readTitles = deps.readShortTermTitles ?? readShortTermTitles;
  const readLongIndex = deps.readLongTermIndex ?? readLongTermIndex;
  const readCmds = deps.readCommands ?? readCommands;
  const readInner = deps.readInnerState ?? ((dir) => readInnerStateFile(dir, now));
  const sections = [];
  const counts = { shortRounds: 0, longEntries: 0, commands: 0, thoughts: 0 };
  const sourceIndex = new Map();
  const maxCharsSafe = limitChars;
  let used = 0;
  let truncated = false;

  /**
   * 每行素材都登记一个稳定 id（source）：短时 round.id、长时 entry.id、
   * 命令行第一段 id、心念 item.id（没有就 thought-<n>）。校验层只认这里登记过的 id。
   */
  const registerSource = (kind, rawId, fallback, lineText, at) => {
    const id = String(rawId ?? '').trim().slice(0, 120) || String(fallback ?? '').trim();
    if (!id) return '';
    const key = `${kind}:${id}`;
    if (!sourceIndex.has(key)) {
      const parsedAt = Number(at);
      sourceIndex.set(key, {
        kind, id, text: String(lineText ?? ''),
        at: Number.isFinite(parsedAt) && parsedAt > 0 ? parsedAt : 0,
      });
    }
    return id;
  };

  /** 每条素材压成一行：换行折成 " / "，否则 id= 会被折到下一段，模型难引用。 */
  const oneLine = (value, max) => safeText(value, max + 40)
    .replace(/\s*\n+\s*/g, ' / ')
    .trim()
    .slice(0, max);

  const pushLine = (lines, line) => {
    const text = String(line ?? '');
    if (!text) return true;
    // sections.join('\n\n') 的 2 字分隔也要算进 maxChars，否则最后一行会被截掉 id。
    const extra = lines.length === 0 && sections.length ? 2 : 0;
    if (used + text.length + 1 + extra > maxCharsSafe) { truncated = true; return false; }
    lines.push(text);
    used += text.length + 1 + extra;
    return true;
  };

  // 短时
  try {
    const hours = Math.max(24, cfg.everyDays * 24);
    const records = readShort(characterDir, { hours, maxEvents: 600, now, limit: 600 });
    const rounds = groupRounds(records, { gapMinutes: 30, limit: 0 }).slice(-40).reverse();
    const titles = readTitles(characterDir)?.entries ?? {};
    const lines = [];
    for (let index = 0; index < rounds.length; index += 1) {
      const round = rounds[index];
      const first = Array.isArray(round.messages) ? round.messages[0] : null;
      const privateRound = String(round.key || '').startsWith('private:');
      // 私信轮次没有缓存标题时不拿正文当标题（私信原文不进整理层）。
      const rawTitle = titles[round.id]?.title || (privateRound ? '' : first?.text || '');
      const title = oneLine(rawTitle, 40) || (privateRound ? '（私信一轮）' : '');
      if (!title) continue;
      const scene = oneLine(round.scene || round.key || '', 20);
      const preview = privateRound ? '' : oneLine(first?.text || '', 60);
      const id = safeText(round.id, 80) || `short-${index + 1}`;
      const line = `- ${fmtShort(round.startedAt) || ''}｜${scene}｜${title}${preview && preview !== title ? `｜${preview}` : ''}｜${Number(round.messageCount) || 0}条｜id=${id}`;
      if (!pushLine(lines, line)) break;
      registerSource('short', id, `short-${index + 1}`, line.slice(2), Date.parse(round.startedAt));
      counts.shortRounds += 1;
    }
    if (lines.length) sections.push(['【短时 · 最近】', ...lines].join('\n'));
  } catch {}

  // 长时
  try {
    const entries = (readLongIndex(characterDir)?.entries ?? []).slice(-20).reverse();
    const lines = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const title = oneLine(entry.title || entry.summary || '', 50);
      if (!title) continue;
      const privateEntry = String(entry.scope || '').startsWith('private:');
      const summary = privateEntry ? '' : oneLine(entry.summary || '', 80);
      const id = safeText(entry.id, 80) || `long-${index + 1}`;
      const line = `- ${String(entry.at || '').slice(0, 10)}｜${title}${summary && summary !== title ? `｜${summary}` : ''}｜id=${id}`;
      if (!pushLine(lines, line)) break;
      registerSource('long', id, `long-${index + 1}`, line.slice(2), Date.parse(entry.at));
      counts.longEntries += 1;
    }
    if (lines.length) sections.push(['【长时 · 最近】', ...lines].join('\n'));
  } catch {}

  // 命令表 done
  try {
    const items = (readCmds(characterDir)?.items ?? [])
      .filter((item) => item.state === 'done')
      .slice(-20)
      .reverse();
    const lines = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const goal = oneLine(item.goal || item.summary || '', 80);
      if (!goal) continue;
      const id = safeText(item.id || '', 20) || `cmd-${index + 1}`;
      const line = `- ${id}｜${oneLine(item.target || '', 12)}｜${goal}`;
      if (!pushLine(lines, line)) break;
      registerSource('command', id, `cmd-${index + 1}`, line.slice(2), Date.parse(item.updatedAt || item.createdAt || ''));
      counts.commands += 1;
    }
    if (lines.length) sections.push(['【做完的事】', ...lines].join('\n'));
  } catch {}

  // 心念
  try {
    const state = readInner?.(characterDir);
    if (state) {
      const thoughts = [
        ...(state.thoughts?.pinned ?? []).map((item) => ({ ...item, pin: true })),
        ...(state.thoughts?.stream ?? []).map((item) => ({ ...item, pin: false })),
      ].slice(0, 10);
      const lines = [];
      for (let index = 0; index < thoughts.length; index += 1) {
        const item = thoughts[index];
        const text = oneLine(item.text || '', 80);
        if (!text) continue;
        const id = safeText(item.id, 80) || `thought-${index + 1}`;
        const line = `- ${item.pin ? '置顶' : '流水'}｜${text}｜id=${id}`;
        if (!pushLine(lines, line)) break;
        registerSource('thought', id, `thought-${index + 1}`, line.slice(2), Date.parse(item.createdAt || ''));
        counts.thoughts += 1;
      }
      if (lines.length) sections.push(['【心念】', ...lines].join('\n'));
    }
  } catch {}

  const text = sections.join('\n\n');
  const clipped = text.length > maxCharsSafe ? text.slice(0, maxCharsSafe) : text;
  if (clipped.length < text.length) truncated = true;
  const sourceIds = [...sourceIndex.keys()];
  const sources = {};
  for (const [key, item] of sourceIndex.entries()) sources[key] = item;
  return {
    text: clipped, chars: clipped.length, counts, truncated, maxChars: maxCharsSafe,
    sourceIds, sources,
  };
}

export function buildConsolidationPrompt({ material = '', config = {}, characterName = '' } = {}) {
  const cfg = normalizeConsolidationConfig(config);
  const system = [
    '你是这个角色的记忆整理器，只从取材里摘事实；不写感想、不写认识页、不替 ta 下判断。',
    '只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释。',
    '每条都要带 source：source 取素材行里的 id（{kind,id}），kind 只能是 short/long/command/thought。',
    '没有 source 的条目不要写；不确定就少写或不写；不要编造素材里没有的事。',
    '不要写本机路径、账号、令牌、密钥、私信原文或会话 key。',
    'JSON 字段：',
    `- experiences：最多 ${cfg.maxExperiences} 条，{title, review, source:{kind,id}, tags?, people?, place?, at?}`,
    '- review 必须能对上素材那一行的原文（引用或摘要），写客观经过，不写“当时的想法”。',
    '- corrections：最多 4 条，{title, summary, conclusion, source:{kind,id}, category?, tags?}',
    '- merges：最多 5 条，{keep, merge:[旧标题/日期], reason}',
    `- questions：恰好 ${MAX_QUESTIONS} 条字符串，只能问素材里出现过的事`,
    '素材行格式：- 时间｜场景｜标题｜预览…｜id=<id>；长时/心念行同样以 ｜id= 结尾，命令行的第一段就是 id。',
  ].join('\n');
  const user = [
    characterName ? `角色：${characterName}` : '',
    '下面是最近的取材（已脱敏、已截断）。短时/长时/心念行末尾 id= 后面就是 source 的 id；命令行的第一段是 id。',
    '',
    material || '（没有素材）',
    '',
    `请只输出一个 JSON：experiences（≤${cfg.maxExperiences}）、corrections、merges、questions（恰好 ${MAX_QUESTIONS} 条）。`,
  ].filter((line) => line !== undefined).join('\n');
  return { system, text: user, maxTokens: 1800 };
}

/** 从模型输出里抠 JSON：容忍 ```json 围栏和前后废话；失败返回 {ok:false}。 */
export function parseConsolidationReply(reply) {
  const text = String(reply ?? '').trim();
  if (!text) return { ok: false, code: 'CONSOLIDATION_JSON', error: '本地模型没有返回正文' };
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : text).trim();
  const first = body.indexOf('{');
  const last = body.lastIndexOf('}');
  if (first < 0 || last <= first) return { ok: false, code: 'CONSOLIDATION_JSON', error: '本地模型输出里没有 JSON 对象' };
  try {
    const value = JSON.parse(body.slice(first, last + 1));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, code: 'CONSOLIDATION_JSON', error: '本地模型输出的 JSON 不是对象' };
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, code: 'CONSOLIDATION_JSON', error: `本地模型 JSON 解析失败：${String(error?.message ?? error).slice(0, 120)}` };
  }
}

function buildSourceContext(sources, sourceIds) {
  const map = {};
  let evidence = false;
  if (sources && typeof sources === 'object' && !Array.isArray(sources)) {
    for (const [key, hit] of Object.entries(sources)) map[String(key)] = hit;
    evidence = true;
  } else if (Array.isArray(sourceIds)) {
    for (const key of sourceIds) map[String(key)] = null;
  }
  return { map, evidence, enforce: Boolean(sources && typeof sources === 'object') || Array.isArray(sourceIds) };
}

/**
 * 本地模型抽出的经历：review 必填；有 source 上下文时必须命中素材 id，
 * 且 review 要能对上那一行原文（8 字连续片段或 60% 关键词）。
 * 不再接受本地模型写的 thought（认识/感想由主循环手写）。
 */
function normalizeExperience(raw, { now = Date.now(), sources = null, sourceIds = null, stats = null } = {}) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') raw = { review: raw };
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ctx = buildSourceContext(sources, sourceIds);
  const review = safeText(raw.review, MAX_REVIEW);
  if (!review) {
    if (stats) stats.noEvidence += 1;
    return null;
  }
  const ref = resolveSourceRef(raw, ctx.map);
  if (ctx.enforce) {
    if (!ref || !Object.prototype.hasOwnProperty.call(ctx.map, ref.key)) {
      if (stats) stats.noSource += 1;
      return null;
    }
    if (ctx.evidence && !reviewHasEvidence(review, sourceTextOf(ctx.map[ref.key]))) {
      if (stats) stats.noEvidence += 1;
      return null;
    }
  }
  const hit = ref && Object.prototype.hasOwnProperty.call(ctx.map, ref.key) ? ctx.map[ref.key] : null;
  const atText = String(raw.at ?? '').trim();
  const parsedAt = Number.isFinite(Date.parse(atText)) ? Date.parse(atText) : 0;
  const sourceAt = sourceAtOf(hit);
  const at = new Date(parsedAt || sourceAt || now).toISOString();
  const item = {
    title: safeText(raw.title, 60) || safeText(review, 18),
    review,
    thought: '',
    tags: asList(raw.tags, { max: 8, itemMax: 24 }),
    people: asList(raw.people, { max: 8, itemMax: 40 }),
    place: asList(raw.place, { max: 6, itemMax: 40 }),
    at,
  };
  if (ref) Object.assign(item, { source: { kind: ref.kind, id: ref.id }, sourceKind: ref.kind, sourceId: ref.id });
  return item;
}

function normalizeCorrection(raw, { now = Date.now(), sources = null, sourceIds = null, stats = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ctx = buildSourceContext(sources, sourceIds);
  const ref = resolveSourceRef(raw, ctx.map);
  if (ctx.enforce && (!ref || !Object.prototype.hasOwnProperty.call(ctx.map, ref.key))) {
    if (stats) stats.noSource += 1;
    return null;
  }
  const title = safeText(raw.title, 60);
  const summary = safeText(raw.summary, 400);
  const conclusion = safeText(raw.conclusion || raw.story || '', 1000);
  if (!title && !summary && !conclusion) return null;
  const categoryIds = new Set(CRITICAL_CATEGORIES.map((item) => item.id));
  const category = categoryIds.has(String(raw.category ?? '')) ? String(raw.category) : 'moved';
  const hit = ref && Object.prototype.hasOwnProperty.call(ctx.map, ref.key) ? ctx.map[ref.key] : null;
  const at = new Date(sourceAtOf(hit) || now);
  const item = {
    category,
    title: title || safeText(summary || conclusion, 24),
    summary,
    conclusion,
    tags: asList(raw.tags, { max: 8, itemMax: 24 }),
    time: [at.toISOString().slice(0, 10)],
  };
  if (ref) Object.assign(item, { source: { kind: ref.kind, id: ref.id }, sourceKind: ref.kind, sourceId: ref.id });
  return item;
}

function normalizeMerge(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keep = safeText(raw.keep, 120);
  const merge = asList(raw.merge, { max: 10, itemMax: 120 });
  const reason = safeText(raw.reason, 200);
  if (!keep && !merge.length && !reason) return null;
  return { keep, merge, reason };
}

function normalizeQuestions(raw) {
  const list = asList(raw, { max: MAX_QUESTIONS, itemMax: 120 });
  const out = list.slice(0, MAX_QUESTIONS);
  for (const fallback of DEFAULT_QUESTIONS) {
    if (out.length >= MAX_QUESTIONS) break;
    if (!out.includes(fallback)) out.push(fallback);
  }
  return out.slice(0, MAX_QUESTIONS);
}

/**
 * 校验/截断/脱敏模型 JSON，返回待写草稿（status=pending）。
 * 传入 sources（含原文行）时会做“source 命中 + review 对得上原文”的严格校验；
 * 只传 sourceIds 时只校验 id 命中；都不传（旧测试/旧草稿）时保持宽容。
 * selfView 一律忽略：认识页只由主循环手写。
 */
export function normalizeConsolidationDraft(raw, {
  now = Date.now(), config = {}, characterId = '', model = '', sourceChars = 0, materialChars = 0,
  sourceIds = null, sources = null,
} = {}) {
  const cfg = normalizeConsolidationConfig(config);
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const stats = { noSource: 0, noEvidence: 0 };
  const experiences = (Array.isArray(input.experiences) ? input.experiences : [])
    .map((item) => normalizeExperience(item, { now, sources, sourceIds, stats }))
    .filter(Boolean)
    .slice(0, cfg.maxExperiences);
  const corrections = (Array.isArray(input.corrections) ? input.corrections : [])
    .map((item) => normalizeCorrection(item, { now, sources, sourceIds, stats }))
    .filter(Boolean)
    .slice(0, 4);
  const merges = (Array.isArray(input.merges) ? input.merges : [])
    .map((item) => normalizeMerge(item))
    .filter(Boolean)
    .slice(0, 5);
  const ids = Array.isArray(sourceIds)
    ? sourceIds.map((id) => String(id ?? '').trim()).filter(Boolean).slice(0, 500)
    : (sources && typeof sources === 'object' ? Object.keys(sources).slice(0, 500) : []);
  const lowQuality = experiences.length === 0;
  return {
    version: CONSOLIDATION_VERSION,
    id: localDate(now),
    characterId: safeText(characterId, 80),
    createdAt: iso(now),
    status: 'pending',
    model: safeText(model, 80),
    sourceChars: Math.max(0, Math.round(Number(sourceChars) || 0)),
    materialChars: Math.max(0, Math.round(Number(materialChars) || 0)),
    sourceIds: ids,
    droppedNoSource: stats.noSource,
    droppedNoEvidence: stats.noEvidence,
    lowQuality,
    ...(lowQuality ? { lowQualityNote: '没有带 source 且能对上原文的经历' } : {}),
    experiences,
    corrections,
    merges,
    // 本地模型的 selfView 不写进草稿：认识页由主循环审完手写。
    selfView: [],
    questions: normalizeQuestions(input.questions),
  };
}

function pruneOldDrafts(characterDir, keepDays, now) {
  const dir = consolidationDir(characterDir);
  const cutoff = now - Math.max(1, Number(keepDays) || 30) * DAY_MS;
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs < cutoff) { fs.unlinkSync(file); removed += 1; }
    } catch {}
  }
  return removed;
}

export function writeConsolidationDraft(characterDir, draft, { now = Date.now(), keepDays = 30 } = {}) {
  const id = safeDraftId(draft?.id);
  if (!id) return { ok: false, code: 'CONSOLIDATION_ID', error: '草稿 id 不合法' };
  const file = consolidationPath(characterDir, id);
  try {
    atomicWrite(file, `${JSON.stringify({ ...draft, id }, null, 2)}\n`);
    pruneOldDrafts(characterDir, keepDays, now);
    return { ok: true, id, path: file };
  } catch (error) {
    return { ok: false, code: 'CONSOLIDATION_WRITE', error: `草稿写入失败：${String(error?.message ?? error).slice(0, 120)}` };
  }
}

export function listConsolidationDrafts(characterDir, { status = '', limit = 20 } = {}) {
  const dir = consolidationDir(characterDir);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return []; }
  const list = [];
  for (const name of names) {
    const draft = readJson(path.join(dir, name), null);
    if (!draft || typeof draft !== 'object' || !draft.id) continue;
    if (status && draft.status !== status) continue;
    list.push({
      id: String(draft.id),
      status: String(draft.status || 'pending'),
      createdAt: String(draft.createdAt || ''),
      model: String(draft.model || ''),
      experiences: Array.isArray(draft.experiences) ? draft.experiences.length : 0,
      corrections: Array.isArray(draft.corrections) ? draft.corrections.length : 0,
      selfView: Array.isArray(draft.selfView) ? draft.selfView.length : 0,
      questions: Array.isArray(draft.questions) ? draft.questions.length : 0,
      sourceIds: Array.isArray(draft.sourceIds) ? draft.sourceIds.length : 0,
      droppedNoSource: Number(draft.droppedNoSource) || 0,
      droppedNoEvidence: Number(draft.droppedNoEvidence) || 0,
      lowQuality: draft.lowQuality === true,
      chars: JSON.stringify(draft).length,
    });
  }
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, Math.max(1, Number(limit) || 20));
}

export function readConsolidationDraft(characterDir, id = '') {
  const safe = safeDraftId(id);
  if (safe) return readJson(consolidationPath(characterDir, safe), null);
  const pending = listConsolidationDrafts(characterDir, { status: 'pending', limit: 1 });
  if (!pending.length) return null;
  return readJson(consolidationPath(characterDir, pending[0].id), null);
}

/** 草稿读给主循环时压到 maxChars；只改返回值，不改文件。 */
export function shrinkDraftForRead(draft, { maxChars = 6000 } = {}) {
  if (!draft || typeof draft !== 'object') return null;
  const copy = JSON.parse(JSON.stringify(draft));
  let truncated = false;
  const size = () => JSON.stringify(copy).length;
  if (size() <= maxChars) return copy;
  truncated = true;
  const trimArrays = (key, keep) => {
    if (Array.isArray(copy[key]) && copy[key].length > keep) copy[key] = copy[key].slice(0, keep);
  };
  while (size() > maxChars) {
    if ((copy.experiences?.length ?? 0) > 0) copy.experiences.pop();
    else if ((copy.corrections?.length ?? 0) > 0) copy.corrections.pop();
    else if ((copy.selfView?.length ?? 0) > 0) copy.selfView.pop();
    else if ((copy.merges?.length ?? 0) > 0) copy.merges.pop();
    else break;
  }
  for (const max of [400, 200, 100, 60]) {
    if (size() <= maxChars) break;
    for (const key of ['experiences', 'corrections', 'selfView', 'merges']) {
      for (const item of copy[key] ?? []) {
        for (const field of ['review', 'thought', 'summary', 'conclusion', 'judgment', 'evidence', 'change', 'reason']) {
          if (typeof item[field] === 'string' && item[field].length > max) item[field] = `${item[field].slice(0, max)}…`;
        }
      }
    }
  }
  trimArrays('experiences', 0);
  if (size() > maxChars && Array.isArray(copy.sourceIds)) {
    // sourceIds 只给主循环核对来源，压预算时先砍，不影响已抽出的条目。
    copy.sourceIds = copy.sourceIds.slice(0, 40);
  }
  if (size() > maxChars) {
    copy.questions = (copy.questions ?? []).slice(0, 3);
    if (size() > maxChars && Array.isArray(copy.sourceIds)) copy.sourceIds = [];
    if (size() > maxChars) copy.experiences = [];
  }
  copy.truncated = truncated;
  return copy;
}

export function setConsolidationDraftStatus(characterDir, id, status, { now = Date.now(), reason = '', by = 'main' } = {}) {
  if (!CONSOLIDATION_STATUSES.includes(String(status))) {
    return { ok: false, code: 'CONSOLIDATION_STATUS', error: '草稿状态只能是 pending/applied/partial/rejected' };
  }
  const draft = readConsolidationDraft(characterDir, id);
  if (!draft) return { ok: false, code: 'CONSOLIDATION_NOT_FOUND', error: '整理草稿不存在' };
  const next = {
    ...draft,
    status: String(status),
    updatedAt: iso(now),
  };
  if (status === 'applied') next.appliedAt = iso(now);
  if (status === 'rejected') {
    next.rejectedAt = iso(now);
    next.rejectedReason = safeText(reason, 300);
  }
  next.updatedBy = safeText(by, 20);
  const written = writeConsolidationDraft(characterDir, next, { now });
  return written.ok ? { ok: true, draft: next } : written;
}

function errorWith(code, message, extra = {}) {
  return { ok: false, code, error: message, ...extra };
}

function withTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label}超时`);
      error.code = 'CONSOLIDATION_TIMEOUT';
      reject(error);
    }, Math.max(50, Number(timeoutMs) || 120000));
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * 完整跑一次：取材 → 本地模型 → 解析 → 草稿 → 信箱。
 * 失败只返回错误，不写草稿、不回退云端；由调用方写 lastConsolidationAt/错误。
 */
export async function consolidateNow({
  characterDir, characterId = '', characterName = '', config = {}, now = Date.now(),
  localText = null, sendMailboxImpl = null, patchState = null, deps = {}, log = () => {},
  // 测试/运维可显式覆盖超时；正常由 normalizeConsolidationConfig 的 30–180s 决定。
  timeoutMs = 0,
} = {}) {
  const cfg = normalizeConsolidationConfig(config);
  const effectiveTimeout = Number(timeoutMs) > 0 ? Math.max(50, Math.round(Number(timeoutMs))) : cfg.timeoutMs;
  if (!characterDir) return errorWith('CONSOLIDATION_NO_CHARACTER', '还没有当前角色');
  const material = collectConsolidationMaterial({ characterDir, now, config: cfg, deps });
  if (!material.text || material.chars < 20) {
    return errorWith('CONSOLIDATION_EMPTY', '最近没有足够的素材可以整理', { materialChars: material.chars });
  }
  if (!localText || typeof localText.complete !== 'function') {
    return errorWith('CONSOLIDATION_LOCAL', '本地文字服务不可用', { materialChars: material.chars });
  }
  const prompt = buildConsolidationPrompt({ material: material.text, config: cfg, characterName });
  const started = Date.now();
  let result;
  try {
    result = await withTimeout(
      localText.complete({
        source: 'main',
        system: prompt.system,
        text: prompt.text,
        maxTokens: prompt.maxTokens,
        temperature: 0.2,
        task: 'memoryConsolidation',
      }),
      effectiveTimeout,
      '本地模型整理',
    );
  } catch (error) {
    return errorWith(
      error?.code || 'CONSOLIDATION_LOCAL_FAIL',
      `本地模型整理失败：${String(error?.message ?? error).slice(0, 160)}`,
      { materialChars: material.chars, ms: Date.now() - started },
    );
  }
  const parsed = parseConsolidationReply(result?.text ?? '');
  if (!parsed.ok) return { ...parsed, materialChars: material.chars, ms: Date.now() - started };
  const draft = normalizeConsolidationDraft(parsed.value, {
    now, config: cfg, characterId, model: result?.model ?? '',
    sourceChars: String(result?.text ?? '').length, materialChars: material.chars,
    sourceIds: material.sourceIds, sources: material.sources,
  });
  // 同日多跑：已有 applied/rejected 的日期不覆盖，追加时分秒。
  let id = draft.id;
  const existing = readConsolidationDraft(characterDir, id);
  if (existing && existing.status !== 'pending') {
    const d = new Date(now);
    id = `${draft.id}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  }
  draft.id = id;
  const written = writeConsolidationDraft(characterDir, draft, { now, keepDays: cfg.keepDays });
  if (!written.ok) return { ...written, materialChars: material.chars, ms: Date.now() - started };

  let mailbox = 'skipped';
  if (typeof sendMailboxImpl === 'function') {
    try {
      const sent = sendMailboxImpl(characterDir, {
        from: 'supervisor', to: 'main', kind: 'note',
        text: `整理草稿 ${id} 待审；${CONSOLIDATION_MAIL_HINT}`,
      });
      mailbox = sent?.ok ? 'sent' : 'full';
      if (!sent?.ok && typeof patchState === 'function') {
        patchState((state) => {
          state.consolidationDue = { at: iso(now), draftId: id };
          return state;
        });
      } else if (sent?.ok && typeof patchState === 'function') {
        patchState((state) => { state.consolidationDue = null; return state; });
      }
    } catch (error) {
      mailbox = 'error';
      log(`[consolidation] 信箱通知失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
  }
  return {
    ok: true,
    draftId: id,
    draftPath: written.path,
    materialChars: material.chars,
    sourceCount: material.sourceIds.length,
    counts: material.counts,
    truncated: material.truncated,
    experiences: draft.experiences.length,
    corrections: draft.corrections.length,
    merges: draft.merges.length,
    selfView: draft.selfView.length,
    questions: draft.questions.length,
    droppedNoSource: draft.droppedNoSource,
    droppedNoEvidence: draft.droppedNoEvidence,
    lowQuality: draft.lowQuality,
    mailbox,
    model: draft.model,
    ms: Date.now() - started,
  };
}

/** 对象没有稳定下标，用内容短哈希；重试同一对象仍命中同一幂等 key。 */
function stableKeyOf(item) {
  const text = JSON.stringify(item ?? null);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function selectFrom(input, defaults) {
  const list = Array.isArray(defaults) ? defaults : [];
  if (input === undefined) {
    return { items: list.map((item, index) => ({ item, key: `d${index}` })), invalid: 0 };
  }
  if (!Array.isArray(input)) return { items: [], invalid: 1 };
  const items = [];
  let invalid = 0;
  for (const item of input) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      const index = Number(item);
      const hit = list[index];
      if (hit) items.push({ item: hit, key: `d${index}` });
      else invalid += 1;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      items.push({ item, key: `x${stableKeyOf(item)}` });
    } else {
      invalid += 1;
    }
  }
  return { items, invalid };
}

function normalizeSelfViewBody(text, questions = []) {
  let body = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  body = body.replace(/^#\s*我现在怎么看\s*\n?/i, '').trim();
  // 主循环改过的正文也过一遍脱敏：路径/令牌/私信 key 不写进技能。
  body = redactConsolidationText(body, MAX_SELF_VIEW_BODY);
  if (questions.length && !/上次自测|自测\s*[·:：]/.test(body)) {
    body += `\n\n## 上次自测（待答）\n${questions.slice(0, MAX_QUESTIONS).map((q, i) => `${i + 1}. ${q}`).join('\n')}`;
  }
  return body.slice(0, MAX_SELF_VIEW_BODY);
}

/**
 * 主循环审后写回：选中的 experiences→长时、corrections→关键、editedSelfView→self-view 技能。
 * self-view 只在传入 editedSelfView（主循环手写）时写；草稿里的本地模型 selfView 永远不落盘。
 * P58-R9 闸门：草稿**必须逐条过目**才能落盘 —— `reviewedBy`（主循环会话 key）和一个都不少地
 *   给出「收哪几条」（accepted，或缺省时用 experiences/corrections 这两张收单）；
 *   两样缺一样就返回 CONSOLIDATION_REVIEW_REQUIRED，一个字都不写。
 * 只写收下的条目：有几条没收 → status='partial'（记 rejectedCount）；全收 → 'applied'。
 * 写入幂等（key = consolidation:<draftId>:<kind>:<index>）；旧正文先备份。
 * deps 可注入（测试模拟“长时成功、技能失败”的中间态），默认用真实写入。
 */
const REVIEW_PLACEHOLDERS = Object.freeze(['model', 'local', 'auto', 'system', 'main']);

/** 过目人必须是真会话 key（subsystem:main / genzai-main-… / 主人私聊 key），占位词一律不算。 */
function normalizeReviewer(value) {
  const text = safeText(value, 120);
  if (!text) return '';
  if (REVIEW_PLACEHOLDERS.includes(text.toLowerCase())) return '';
  return text;
}

/**
 * 把「收哪几条」统一成 {experiences:[选择…], corrections:[选择…]}。
 * accepted 优先；没传时用 experiences/corrections（那也是逐条选择，旧调用点/工具走这条）。
 * accepted 每项：{kind:'experience'|'correction', item|index}；纯下标=经历；纯对象=经历。
 */
function normalizeAcceptedDecisions({ accepted, experiences, corrections }) {
  const out = { experiences: [], corrections: [] };
  const push = (kind, value) => {
    const target = kind === 'correction' ? out.corrections : out.experiences;
    if (value === undefined) return;
    if (Array.isArray(value)) { target.push(...value); return; }
    target.push(value);
  };
  if (accepted === undefined || accepted === null) {
    push('experience', experiences);
    push('correction', corrections);
    return out;
  }
  for (const raw of (Array.isArray(accepted) ? accepted : [accepted])) {
    if (raw === null || raw === undefined) continue;
    if (typeof raw === 'object' && !Array.isArray(raw) && (raw.kind === 'experience' || raw.kind === 'correction')) {
      push(raw.kind, 'item' in raw ? raw.item : raw.index);
    } else if (typeof raw === 'number') {
      push('experience', raw);
    } else if (typeof raw === 'object' && !Array.isArray(raw)) {
      push('experience', raw);
    }
  }
  return out;
}

export function applyConsolidationDraft(characterDir, draftId, {
  reviewedBy = '', accepted = null, experiences, corrections, editedSelfView = '', questions = [], scope = 'shared',
  now = Date.now(), by = 'main', deps = {},
} = {}) {
  const appendLong = deps.appendLongMemory ?? appendLongMemory;
  const appendKey = deps.appendKeyMemory ?? appendKeyMemory;
  const backup = deps.backupBeforeWrite ?? backupBeforeWrite;
  const save = deps.saveSkill ?? saveSkill;
  const draft = readConsolidationDraft(characterDir, draftId);
  if (!draft) return errorWith('CONSOLIDATION_NOT_FOUND', '整理草稿不存在');
  if (draft.status === 'applied') {
    return { ok: true, alreadyApplied: true, draftId: draft.id, applied: draft.applied || null };
  }
  if (draft.status !== 'pending' && draft.status !== 'partial') {
    return errorWith('CONSOLIDATION_STATUS', `草稿状态是 ${draft.status}，不能再应用`);
  }
  // ── 闸门：没有过目人 / 没有逐条「收」的，一律不落盘 ──────────────────────
  const reviewer = normalizeReviewer(reviewedBy);
  if (!reviewer) {
    return errorWith('CONSOLIDATION_REVIEW_REQUIRED', '整理草稿要主循环逐条过目才能落盘：缺 reviewedBy（主循环会话 key）', {
      draftId: draft.id, reason: 'no-reviewer', hint: CONSOLIDATION_REVIEW_HINT,
    });
  }
  // 旧草稿缺 experiences/corrections 数组时不崩：按空清单算（= 整份未过目）。
  const draftExperiences = Array.isArray(draft.experiences) ? draft.experiences : [];
  const draftCorrections = Array.isArray(draft.corrections) ? draft.corrections : [];
  const decisions = normalizeAcceptedDecisions({ accepted, experiences, corrections });
  const hasSelfView = String(editedSelfView ?? '').trim().length > 0;
  // 旧草稿/空草稿：没有可收的条目，按「整份未过目」处理（不崩、也不瞎写）。
  if (!draftExperiences.length && !draftCorrections.length && !hasSelfView) {
    return errorWith('CONSOLIDATION_REVIEW_REQUIRED', '这份草稿没有可收的条目（旧草稿或空草稿），整份不写', {
      draftId: draft.id, reason: 'empty-draft', hint: CONSOLIDATION_REVIEW_HINT,
    });
  }
  if (!decisions.experiences.length && !decisions.corrections.length && !hasSelfView) {
    return errorWith('CONSOLIDATION_REVIEW_REQUIRED', '没有逐条 accepted 的条目：整份草稿都不写', {
      draftId: draft.id, reason: 'no-accepted', hint: CONSOLIDATION_REVIEW_HINT,
    });
  }
  const expSel = selectFrom(decisions.experiences.length ? decisions.experiences : [], draftExperiences);
  const corrSel = selectFrom(decisions.corrections.length ? decisions.corrections : [], draftCorrections);
  if (expSel.invalid || corrSel.invalid) return errorWith('CONSOLIDATION_SELECT', '选中的记忆条目格式不对（传对象或下标）');
  const acceptedCount = expSel.items.length + corrSel.items.length + (hasSelfView ? 1 : 0);
  if (!acceptedCount) {
    return errorWith('CONSOLIDATION_REVIEW_REQUIRED', '这次一条都没收：草稿一个字都不写', {
      draftId: draft.id, reason: 'nothing-accepted', hint: CONSOLIDATION_REVIEW_HINT,
    });
  }
  const candidateCount = draftExperiences.length + draftCorrections.length;
  // 「拒了几条」按整份草稿累计算：收过的不重复计，没收的才算拒。
  const prevKeys = draft.applied && typeof draft.applied === 'object' ? draft.applied.acceptedKeys : null;
  const prevExp = Array.isArray(prevKeys?.experiences) ? prevKeys.experiences : [];
  const prevCorr = Array.isArray(prevKeys?.corrections) ? prevKeys.corrections : [];
  const unionExp = new Set([...prevExp, ...expSel.items.map((item) => item.key)]);
  const unionCorr = new Set([...prevCorr, ...corrSel.items.map((item) => item.key)]);
  const acceptedTotal = unionExp.size + unionCorr.size;
  const rejectedCount = Math.max(0, candidateCount - acceptedTotal);
  // partial 草稿：同一批条目再点一次「收」是幂等的（都收过了就只回 alreadyApplied）。
  if (prevKeys && (expSel.items.length || corrSel.items.length)) {
    if (expSel.items.every((item) => prevExp.includes(item.key)) && corrSel.items.every((item) => prevCorr.includes(item.key))) {
      return { ok: true, alreadyApplied: true, draftId: draft.id, applied: draft.applied || null, status: draft.status };
    }
  }
  const applied = { experiences: [], corrections: [], selfView: false };
  let duplicates = 0;

  for (let i = 0; i < expSel.items.length; i += 1) {
    const selected = expSel.items[i];
    const item = normalizeExperience(selected.item, { now });
    if (!item) continue;
    const scan = scanMemoryText([item.title, item.review, item.thought, ...item.people, ...item.place].join('\n'));
    if (scan) return errorWith(scan.code || 'CONSOLIDATION_PRIVACY', scan.error || '长时记忆里有不该写的内容');
    const result = appendLong(characterDir, {
      title: item.title, review: item.review, thought: item.thought,
      tags: item.tags, people: item.people, place: item.place, at: item.at, scope,
      source: 'model', subsystem: String(by || 'main'),
    }, { source: 'model', idempotencyKey: `consolidation:${draft.id}:exp:${selected.key}`, now });
    if (!result?.ok) return errorWith(result?.code || 'CONSOLIDATION_APPLY', result?.error || '长时记忆写入失败');
    if (result.duplicate) duplicates += 1;
    else applied.experiences.push(result.entry?.id || '');
  }

  for (let i = 0; i < corrSel.items.length; i += 1) {
    const selected = corrSel.items[i];
    const item = normalizeCorrection(selected.item, { now });
    if (!item) continue;
    const scan = scanMemoryText([item.title, item.summary, item.conclusion, ...item.tags].join('\n'));
    if (scan) return errorWith(scan.code || 'CONSOLIDATION_PRIVACY', scan.error || '关键记忆里有不该写的内容');
    const result = appendKey(characterDir, {
      category: item.category, title: item.title, summary: item.summary,
      conclusion: item.conclusion, story: item.conclusion || item.summary,
      tags: item.tags, time: item.time, scope, source: 'model', subsystem: String(by || 'main'),
    }, { source: 'model', idempotencyKey: `consolidation:${draft.id}:corr:${selected.key}`, now });
    if (!result?.ok) return errorWith(result?.code || 'CONSOLIDATION_APPLY', result?.error || '关键记忆写入失败');
    if (result.duplicate) duplicates += 1;
    else applied.corrections.push(result.entry?.id || '');
  }

  let backupPath = '';
  if (hasSelfView) {
    const body = normalizeSelfViewBody(editedSelfView, Array.isArray(questions) && questions.length ? questions : draft.questions);
    const scan = scanSkillText({ title: '我现在怎么看', summary: '', body });
    if (scan) return errorWith(scan.code || 'CONSOLIDATION_PRIVACY', scan.error || 'self-view 里有不该写的内容');
    try {
      backupPath = backup(path.join(characterDir, 'skills', 'self-view.md'), { label: 'self-view' }) || '';
    } catch (error) {
      return errorWith('CONSOLIDATION_BACKUP', `写前备份 self-view 失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
    try {
      const saved = save(characterDir, {
        id: 'self-view',
        title: '我现在怎么看',
        summary: '我的判断、依据与改动记录；群聊默认不给。',
        body,
        text: true,
        readers: SELF_VIEW_READERS,
        source: 'model',
        createdBy: String(by || 'main'),
      }, now);
      if (!saved?.ok) return errorWith('CONSOLIDATION_SKILL', 'self-view 技能写入失败');
      applied.selfView = true;
    } catch (error) {
      return errorWith('CONSOLIDATION_SKILL', `self-view 技能写入失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
  }

  // P58-R9：收了一部分 → partial（记清楚谁批的、收几条、拒几条）；全收才叫 applied。
  const status = rejectedCount > 0 ? 'partial' : 'applied';
  const prevApplied = draft.status === 'partial' && draft.applied && typeof draft.applied === 'object' ? draft.applied : null;
  const mergedApplied = {
    ...applied,
    experiences: [...(Array.isArray(prevApplied?.experiences) ? prevApplied.experiences : []), ...applied.experiences],
    corrections: [...(Array.isArray(prevApplied?.corrections) ? prevApplied.corrections : []), ...applied.corrections],
    duplicate: duplicates + (Number(prevApplied?.duplicate) || 0),
    selfView: applied.selfView || prevApplied?.selfView === true,
    selfViewBackup: backupPath ? path.relative(characterDir, backupPath).replace(/\\/g, '/') : (prevApplied?.selfViewBackup || ''),
    scope: safeText(scope, 40),
    acceptedKeys: {
      experiences: [...new Set([...prevExp, ...expSel.items.map((item) => item.key)])],
      corrections: [...new Set([...prevCorr, ...corrSel.items.map((item) => item.key)])],
    },
  };
  const nextDraft = {
    ...draft,
    status,
    updatedAt: iso(now),
    appliedAt: iso(now),
    appliedBy: reviewer,
    reviewedBy: reviewer,
    reviewedAt: iso(now),
    acceptedCount: (Number(prevApplied?.acceptedCount) || 0) + acceptedCount,
    rejectedCount,
    updatedBy: safeText(by, 20),
    applied: mergedApplied,
  };
  const written = writeConsolidationDraft(characterDir, nextDraft, { now });
  if (!written.ok) return written;
  return {
    ok: true,
    draftId: draft.id,
    applied,
    duplicate: duplicates,
    selfViewBackup: mergedApplied.selfViewBackup,
    status,
    reviewedBy: reviewer,
    acceptedCount,
    rejectedCount,
    // 低质草稿可被主循环直接 reject；这里只回显标记，不自动补写任何东西。
    lowQuality: draft.lowQuality === true,
  };
}

export function rejectConsolidationDraft(characterDir, draftId, { reason = '', now = Date.now(), by = 'main' } = {}) {
  const draft = readConsolidationDraft(characterDir, draftId);
  if (!draft) return errorWith('CONSOLIDATION_NOT_FOUND', '整理草稿不存在');
  if (draft.status === 'rejected') return { ok: true, alreadyRejected: true, draftId: draft.id };
  if (draft.status === 'applied') return errorWith('CONSOLIDATION_STATUS', '草稿已经应用，不能再拒绝');
  return setConsolidationDraftStatus(characterDir, draft.id, 'rejected', { now, reason, by });
}

/** 供测试/路由：self-view 是否已存在、以及群聊是否读不到。
 * @test-only P79-S6：测试用它构造 self-view 夹具并断言读者面；重写成本高、价值真，保留。 */
export function selfViewEntry(characterDir) {
  const index = readSkillsIndex(characterDir);
  return findSkillEntry(index, 'self-view');
}
