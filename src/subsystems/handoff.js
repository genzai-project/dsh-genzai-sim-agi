/**
 * @file src/subsystems/handoff.js
 * @role 主循环“换段交接”：读写 handoff.json、自动交接摘要、生成交接提示块
 * @exports HANDOFF_VERSION, HANDOFF_MAX_CHARS, HANDOFF_INCREMENTAL_MAX_CHARS, handoffPath, normalizeHandoff,
 *          readHandoff, writeHandoff, clearHandoff, shouldHandoff, handoffDecision, handoffNeedsInjection,
 *          handoffInjectionPlan, compactHandoffSummary, buildAutoHandoff, renderHandoffBlock,
 *          renderHandoffIncrementalBlock
 * @depends (仅标准库)
 * @note 纯逻辑 + 一个文件；不读角色卡/记忆，不写日志。
 *       handoff 只在角色目录内，不参与发布清单。
 * @ai 改这个文件前：① 摘要上限 1200 字，别把整段对话塞进来；
 *     ② 不要在这里换会话/发 prompt，那是宿主 supervisor 的事；
 *     ③ 旧字段缺失要能回退，不能因为一个坏文件让主循环起不来。
 */
import fs from 'node:fs';
import path from 'node:path';

export const HANDOFF_VERSION = 1;
export const HANDOFF_MAX_CHARS = 1200;

export function handoffPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'subsystems', 'handoff.json');
}

function safeText(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

function isoOrNow(value, now) {
  const text = String(value ?? '').trim();
  if (text) {
    const time = Date.parse(text);
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return new Date(now).toISOString();
}

/** 归一化一份交接；没有 summary 也允许（宿主会用自动摘要兜底）。 */
export function normalizeHandoff(input = {}, { now = Date.now() } = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    version: HANDOFF_VERSION,
    at: isoOrNow(src.at, now),
    by: safeText(src.by, 40) || 'main',
    summary: safeText(src.summary, HANDOFF_MAX_CHARS),
    fromSession: safeText(src.fromSession, 120),
    tokens: Math.max(0, Math.round(Number(src.tokens) || 0)),
  };
}

export function readHandoff(characterDir, { now = Date.now() } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(handoffPath(characterDir), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const handoff = normalizeHandoff(raw, { now });
    return handoff.summary ? handoff : null;
  } catch {
    return null;
  }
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

/** 只有“还没被消费过”的交接才注入；lastHandoffAt 是宿主已消费标记。 */
export function handoffNeedsInjection(handoff, lastHandoffAt = '') {
  return Boolean(handoff?.summary && handoff?.at && String(handoff.at) !== String(lastHandoffAt ?? ''));
}

/** P63-R10：同会话二次注入的增量块上限（首次/换段的全套 ≤600 字，这里只给提醒）。 */
export const HANDOFF_INCREMENTAL_MAX_CHARS = 260;
const HANDOFF_INCREMENTAL_SUMMARY_CHARS = 180;

/**
 * P63-R10（F-C2）：把交接摘要压成「在做什么 / 卡在哪 / 下一步」的短提醒。
 * 有结构化行（`【上次还在跑的命令】`/`【还在做】`/`【进行中的规划】`/`【下一步】` 等）就只取这些行，
 * 没有就取前 3 行；超长按字符截断加省略号。纯函数。
 * @param {string} summary
 * @param {number} [maxChars]
 */
export function compactHandoffSummary(summary, maxChars = HANDOFF_INCREMENTAL_SUMMARY_CHARS) {
  const text = String(summary ?? '').trim();
  if (!text) return '';
  const limit = Math.max(40, Number(maxChars) || HANDOFF_INCREMENTAL_SUMMARY_CHARS);
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const keep = [];
  let keepDetail = false;
  for (const line of lines) {
    if (/^【(上次还在跑|上次没有未完成|还在做|进行中的规划|最后一条心念|下一步|上一段)/.test(line)) {
      keep.push(line);
      keepDetail = true;
      continue;
    }
    if (keepDetail && /^[-·*]\s|^\d+[.、]/.test(line)) {
      keep.push(line);
      continue;
    }
    keepDetail = false;
  }
  const joined = (keep.length ? keep : lines.slice(0, 3)).join('；');
  return joined.length > limit ? `${joined.slice(0, Math.max(0, limit - 1))}…` : joined;
}

/**
 * P63-R10（F-C2）：这次该给「全套交接」还是「增量提醒」。
 *
 * 只在同时满足三个条件时走增量：
 *   ① 交接本身有效（有 summary/at）；
 *   ② 这个版本的交接已经被消费过（`lastHandoffAt === handoff.at`，见 `handoffNeedsInjection`）；
 *   ③ 消费它的就是当前这个会话（`mainBootstrapped === sessionId`）——也就是会话开头已经给过全文。
 * 新会话、换段、刚从旧 store 升级（时间戳对不上）、没有会话 id 时一律 `full`（旧行为）。
 * `incremental: false` 可整体关掉（回退用）。
 *
 * @param {{handoff?:object|null,lastHandoffAt?:string,sessionId?:string,
 *          bootstrappedSessionId?:string,incremental?:boolean}} [input]
 * @returns {{mode:'none'|'full'|'incremental'}}
 */
export function handoffInjectionPlan({
  handoff = null, lastHandoffAt = '', sessionId = '', bootstrappedSessionId = '', incremental = true,
} = {}) {
  if (!handoff?.summary || !handoff?.at) return { mode: 'none' };
  const consumedAt = String(lastHandoffAt ?? '').trim();
  const consumed = consumedAt !== '' && consumedAt === String(handoff.at ?? '').trim();
  const sid = String(sessionId ?? '').trim();
  const sameSession = sid !== '' && String(bootstrappedSessionId ?? '').trim() === sid;
  if (incremental === true && consumed && sameSession) return { mode: 'incremental' };
  return { mode: 'full' };
}

/**
 * P63-R10：同会话二次交接的增量块（不重发脊梁/框架/工具正文，也不重放整段摘要）。
 * 例：
 *   【交接·增量】
 *   上一段交接在这个会话开头已经给过，不重放全文。
 *   要点：【上次还在跑的命令】；...
 *   接着做；没活就 home_subsystem(wait)。
 */
export function renderHandoffIncrementalBlock(handoff = {}, { maxChars = HANDOFF_INCREMENTAL_MAX_CHARS } = {}) {
  const h = normalizeHandoff(handoff);
  if (!h.summary) return '';
  const points = compactHandoffSummary(h.summary);
  const when = h.at ? new Date(h.at).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '';
  const lines = [
    '【交接·增量】',
    `上一段交接（${when || '时间未知'}）在这个会话开头已经给过，不重放全文。`,
    points ? `要点：${points}` : '',
    '接着做；没活就 home_subsystem(wait)。',
  ].filter(Boolean);
  const text = lines.join('\n');
  const limit = Math.max(80, Number(maxChars) || HANDOFF_INCREMENTAL_MAX_CHARS);
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…` : text;
}

/** 写入交接；先备份旧文件（如果有）。 */
export function writeHandoff(characterDir, input = {}, { now = Date.now() } = {}) {
  const handoff = normalizeHandoff(input, { now });
  if (!handoff.summary) {
    return { ok: false, code: 'HANDOFF_EMPTY', error: '交接内容为空', hint: '至少写一句“上一段在做什么、卡在哪、下一步”' };
  }
  const file = handoffPath(characterDir);
  try {
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, `${file}.bak`); } catch {}
    }
    atomicWrite(file, `${JSON.stringify(handoff, null, 2)}\n`);
    return { ok: true, handoff, path: file };
  } catch (error) {
    return { ok: false, code: 'HANDOFF_WRITE', error: `交接写入失败：${String(error?.message ?? error)}`, hint: '检查角色目录是否可写' };
  }
}

export function clearHandoff(characterDir) {
  try {
    fs.rmSync(handoffPath(characterDir), { force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, code: 'HANDOFF_CLEAR', error: String(error?.message ?? error) };
  }
}

/** 上下文到预算（含等于）就该交接。 */
export function shouldHandoff({ tokens = 0, budget = 0 } = {}) {
  const value = Number(tokens) || 0;
  const limit = Number(budget) || 0;
  if (value <= 0 || limit <= 0) return false;
  return value >= limit;
}

/**
 * P22-R4 / P34-R5：换段判定（纯函数，给 supervisor 和测试共用）。
 * due  = 到预算（或已经记过 due）
 * force = 到强制线（默认 35 万）/ due 超过 5 分钟
 * 说明：P34 起不再用“提醒 3 次”作为强制条件——提醒只负责叫醒角色，
 * 强制只看 token 强制线或超时，避免 30 万刚提醒就被换段。
 * @param {{tokens?:number,budget?:number,nudges?:number,dueAt?:number|string,now?:number,
 *          forceAtTokens?:number,forceRatio?:number,overdueMs?:number}} input
 */
export function handoffDecision({
  tokens = 0, budget = 0, nudges = 0, dueAt = 0, now = Date.now(),
  forceAtTokens = 0, forceRatio = 1.05, overdueMs = 300000,
} = {}) {
  const value = Math.max(0, Number(tokens) || 0);
  const limit = Math.max(0, Number(budget) || 0);
  if (value <= 0 || limit <= 0) return { due: false, force: false, ratio: 0 };
  const dueTime = typeof dueAt === 'string' ? (Date.parse(dueAt) || 0) : (Number(dueAt) || 0);
  const due = dueTime > 0 || value >= limit;
  const age = dueTime > 0 ? Math.max(0, Number(now) - dueTime) : 0;
  const ratio = value / limit;
  const forceAt = Number(forceAtTokens) > 0
    ? Number(forceAtTokens)
    : limit * Math.max(1, Number(forceRatio) || 1.05);
  // nudges 只记录“提醒过几次”，不再单独触发强制；保留参数给旧调用方。
  void nudges;
  const force = due && (value >= forceAt || age > Math.max(0, Number(overdueMs) || 0));
  return { due, force, ratio };
}

/**
 * P39：QQ/B站/画画的轻量兜底交接（模型没写交接、到强制线时用）。
 * 不调模型，只把“还在做什么 + 最后听到/说的一句 + 下一步”拼成短句。
 * @param {{label?:string, lastUser?:string, lastAssistant?:string, activeCommand?:object|null, next?:string, maxChars?:number}} input
 */
export function buildLiteHandoff({ label = '这一段', lastUser = '', lastAssistant = '', activeCommand = null, next = '', maxChars = 700 } = {}) {
  const lines = [];
  const command = activeCommand && typeof activeCommand === 'object' ? activeCommand : null;
  if (command) {
    const id = safeText(command.id, 60);
    const state = safeText(command.state, 20);
    const goal = safeText(command.goal || command.title, 120);
    lines.push(`【还在做】${id}${state ? ` ${state}` : ''}${goal ? `：${goal}` : ''}`);
  }
  const user = safeText(lastUser, 160);
  if (user) lines.push(`【上一段最后听到】${user}`);
  const assistant = safeText(lastAssistant, 200);
  if (assistant) lines.push(`【上一段最后说】${assistant}`);
  lines.push(`【下一步】${safeText(next, 160) || `接着${label}上一段做；不确定先读资料。`}`);
  const limit = Math.max(120, Math.min(1200, Number(maxChars) || 700));
  const text = lines.join('\n');
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…` : text;
}

/**
 * 宿主兜底摘要：不调用模型，只把「还在跑的命令 + 内心摘要 + 最后一条心念」拼起来。
 * @param {{commands?:Array, inner?:object, lastThought?:string, now?:number}} input
 */
export function buildAutoHandoff({ commands = [], inner = null, lastThought = '', now = Date.now() } = {}) {
  const lines = [];
  const active = (Array.isArray(commands) ? commands : [])
    .filter((item) => item && !['done', 'failed', 'cancelled'].includes(String(item.state ?? '')))
    .slice(0, 5);
  if (active.length) {
    lines.push('【上次还在跑的命令】');
    for (const item of active) {
      lines.push(`- ${safeText(item.id, 40)} ${safeText(item.state, 20)} ${safeText(item.goal, 80)}`);
    }
  } else {
    lines.push('【上次没有未完成命令】');
  }
  const plans = [];
  for (const layer of ['short', 'medium', 'long']) {
    for (const plan of inner?.plans?.[layer] ?? []) {
      if (plan && (plan.status === 'open' || plan.status === 'doing')) plans.push(plan);
    }
  }
  if (plans.length) {
    lines.push('【进行中的规划】');
    for (const plan of plans.slice(0, 3)) {
      lines.push(`- ${safeText(plan.text, 100)}`);
    }
  }
  const thought = safeText(lastThought, 160);
  if (thought) lines.push(`【最后一条心念】${thought}`);
  lines.push('【下一步】接着最上面的未完成项做；没有就继续 wait。');
  const text = lines.join('\n');
  return text.length > HANDOFF_MAX_CHARS ? text.slice(0, HANDOFF_MAX_CHARS) : text;
}

/** 新会话开头注入的交接块（普通文本，不走提示词段）。 */
export function renderHandoffBlock(handoff = {}) {
  const h = normalizeHandoff(handoff);
  if (!h.summary) return '';
  const when = h.at ? new Date(h.at).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '';
  return [
    '【上一段交接】',
    `这不是我第一次启动，是接续。上一段我收在 ${when || '（时间未知）'}${h.fromSession ? `（会话 ${h.fromSession}）` : ''}。`,
    h.summary,
    '我先按交接做；不需要重读全部资料，不确定再读。',
  ].join('\n');
}
