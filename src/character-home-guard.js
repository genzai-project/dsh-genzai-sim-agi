/**
 * @file src/character-home-guard.js
 * @role 角色之家写路径的共享闸门：隐私扫描、大小限制、写前备份
 * @exports CARD_MAX_BYTES, INNER_MAX_BYTES, scanCard, scanPlans, scanThoughts, scanSkillText, scanMemoryText,
 *          innerSizeProblem, backupBeforeWrite
 * @depends node:fs, node:path, ./privacy.js
 * @note 宿主 UI（lib/character-card.js 等）与桥接模型工具（src/bridge.js 的 home_*）必须共用本模块。
 *       以前两边各写一套，模型写路径没有隐私扫描/备份，导致私密内容可以被写进会被注入提示词的文件。
 * @ai 改这个文件前：① 隐私规则只在 src/privacy.js，不要在这里加第二套正则；
 *     ② 错误 code/error/hint 与宿主原有文案保持一致，测试会钉；
 *     ③ 备份失败要 fail-closed（调用方不要继续写），避免“写坏了又没有备份”。
 */
import fs from 'node:fs';
import path from 'node:path';
import { scanText } from './privacy.js';

export const CARD_MAX_BYTES = 256 * 1024;
export const INNER_MAX_BYTES = 128 * 1024;

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

/**
 * P58-memory-fix1：模型输出里常见的「工具参数包装标签」不是正文，是传输残留。
 * 例：`<parameter name="review">正文</parameter>`、`</review>`、`<function_calls>`、`<antml:parameter>`。
 * 剥掉它们（含未闭合的残片），避免写进记忆后又被当成提示词内容。
 * @param {string} value
 * @returns {string}
 */
const TRANSPORT_TAG_RE = /<\/?(?:parameter|review|thought|invoke|function_calls|function_call|tool_call|tool_result|antml:[\w.-]+)\b[^>\n]*>?/gi;

export function stripTextArtifacts(value) {
  const text = String(value ?? '');
  if (!text) return '';
  return text.replace(TRANSPORT_TAG_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** 扫描结果里只取“严重”命中：密钥/证件/住址/真实姓名/精确位置。 */
function severeLabels(scan) {
  const labels = [];
  for (const hit of [...scan.secrets, ...scan.pii]) {
    if (hit?.severe) labels.push(hit.label);
  }
  return [...new Set(labels)];
}

function privacyProblem(code, scan, hint) {
  const labels = severeLabels(scan);
  if (!labels.length) return null;
  return fail(code, `命中隐私规则：${labels.join('、')}`, hint);
}

function customFieldLabels(card) {
  const out = [];
  for (const list of Object.values(card?.customFields ?? {})) {
    for (const item of Array.isArray(list) ? list : []) {
      if (item?.label) out.push(String(item.label));
    }
  }
  return out;
}

/**
 * 角色卡：values + 自定义项名称 + legacy 人格文本。
 * 与旧 lib/character-card.js#scanCard 完全同口径，只是搬到共享模块。
 */
export function scanCard(card) {
  const texts = [];
  for (const dimension of Object.values(card?.values ?? {})) {
    for (const group of Object.values(dimension ?? {})) {
      for (const value of Object.values(group ?? {})) {
        if (typeof value === 'string' && value.trim()) texts.push(value);
      }
    }
  }
  texts.push(...customFieldLabels(card));
  if (card?.legacy?.personaText) texts.push(card.legacy.personaText);
  const joined = texts.join('\n');
  if (Buffer.byteLength(joined, 'utf8') > CARD_MAX_BYTES) {
    return fail('CARD_TOO_LARGE', '角色卡超过 256KB', '精简长字段后再保存');
  }
  return privacyProblem(
    'CARD_PRIVACY',
    scanText(joined),
    '角色卡会被注入提示词，请删掉密钥/证件/住址后再保存',
  );
}

/** 内心活动：三层规划的 text/note（情绪/情感是数值，不做文本扫描）。 */
export function scanPlans(state) {
  const text = [...(state?.plans?.short ?? []), ...(state?.plans?.medium ?? []), ...(state?.plans?.long ?? [])]
    .map((item) => `${item?.text ?? ''} ${item?.note ?? ''}`)
    .join('\n');
  if (!text.trim()) return null;
  return privacyProblem(
    'INNER_PRIVACY',
    scanText(text),
    '规划会被注入提示词，请删掉密钥/证件/住址',
  );
}

/**
 * 心念：置顶 + 流水的正文。
 * 心念不自动进提示词，但会写进角色文件、并被其他子系统读取；
 * 所以仍按「写入角色数据的隐私红线」处理，不因为不注入就放行密钥/证件。
 */
export function scanThoughts(state) {
  const thoughts = state?.thoughts ?? {};
  const text = [...(thoughts.pinned ?? []), ...(thoughts.stream ?? [])]
    .map((item) => String(item?.text ?? ''))
    .join('\n');
  if (!text.trim()) return null;
  return privacyProblem(
    'THOUGHT_PRIVACY',
    scanText(text),
    '心念会写进角色文件，请删掉密钥/证件/住址',
  );
}

/** 技巧：标题 + 摘要 + 正文。 */
export function scanSkillText({ title = '', summary = '', body = '' } = {}) {
  return privacyProblem(
    'SKILL_PRIVACY',
    scanText(`${title}\n${summary}\n${body}`),
    '技巧会被注入提示词，请删掉密钥/证件/住址',
  );
}

/** 长时/关键记忆：只扫描即将写入的正文。 */
export function scanMemoryText(text) {
  // P58-memory-fix1：模型偶尔把工具调用的包装标签（<parameter name="review">…</review>）一起写进参数值。
  // 这是**传输残留**、不是正文，以前一律拒绝，结果她连着两天写不进记忆。现在先剥掉再扫隐私；
  // 真正要防的（密钥/证件/住址）仍然会被 privacy 拦下。
  const raw = stripTextArtifacts(text);
  if (!raw.trim()) {
    return fail('MEMORY_EMPTY', '记忆正文为空', '写客观经过或当时的想法');
  }
  return privacyProblem(
    'MEMORY_PRIVACY',
    scanText(raw),
    '记忆会被注入提示词，请删掉密钥/证件/住址',
  );
}

/** 内心活动 JSON 体积上限；宿主旧实现是 128KB。 */
export function innerSizeProblem(state) {
  const text = `${JSON.stringify(state, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > INNER_MAX_BYTES) {
    return fail('INNER_TOO_LARGE', '内心活动超过 128KB', '减少规划条数或缩短文本');
  }
  return null;
}

function safeLabel(label) {
  return String(label ?? 'file').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40) || 'file';
}

function pruneBackups(dir, prefix, ext, keep) {
  try {
    const names = fs.readdirSync(dir)
      .filter((name) => name.startsWith(`${prefix}-`) && name.endsWith(ext))
      .sort()
      .reverse();
    for (const name of names.slice(Math.max(0, keep))) {
      try { fs.unlinkSync(path.join(dir, name)); } catch {}
    }
  } catch {}
}

/**
 * 写前备份到同目录 `backups/`（保留最近 keep 份）。
 * @returns {string|null} 备份路径；源文件不存在返回 null；失败抛错。
 */
export function backupBeforeWrite(file, { label = 'file', keep = 20 } = {}) {
  if (!fs.existsSync(file)) return null;
  const dir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const prefix = safeLabel(label);
  const ext = path.extname(file) || '.bak';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const nonce = Math.random().toString(36).slice(2, 6);
  const dest = path.join(dir, `${prefix}-${stamp}-${nonce}${ext}`);
  fs.copyFileSync(file, dest);
  try { fs.chmodSync(dest, 0o600); } catch {}
  pruneBackups(dir, prefix, ext, Math.max(1, Number(keep) || 20));
  return dest;
}
