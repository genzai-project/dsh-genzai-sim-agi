/**
 * @file src/log-content-policy.js
 * @role 「日志里要不要记内容」的唯一开关：off（默认）/ summary / full
 * @exports LOG_CONTENT_FILE, LOG_CONTENT_MODES, DEFAULT_LOG_CONTENT,
 *          normalizeLogContentMode, logContentLabel, redactForLog,
 *          logContentPath, readLogContentMode, writeLogContentMode
 * @depends node:fs, node:path
 * @note 默认 off：日志只留「谁在什么时候做了什么」，不落聊天原文/记忆正文/角色卡字段。
 *       需要排错时由主人临时切 summary/full；开关存在项目 `state/privacy-mode.json`，
 *       桥接与插件读同一份（不进 config.json，避开 DPAPI 与并发合并）。
 * @ai 改这里前：① off 必须保留长度信息（`[内容已隐藏 N 字]`），否则排错时看不出"有没有内容"；
 *     ② 只处理字符串；结构化对象由调用方自己决定字段；③ 不要在这里做隐私规则匹配（那是 privacy.js）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const LOG_CONTENT_FILE = 'privacy-mode.json';
export const LOG_CONTENT_MODES = Object.freeze(['off', 'summary', 'full']);
export const DEFAULT_LOG_CONTENT = 'off';

export function normalizeLogContentMode(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return LOG_CONTENT_MODES.includes(text) ? text : DEFAULT_LOG_CONTENT;
}

export function logContentLabel(mode) {
  const m = normalizeLogContentMode(mode);
  if (m === 'full') return '完整内容';
  if (m === 'summary') return '只记摘要';
  return '只记事件（不记原文）';
}

export function logContentPath(stateDir) {
  return path.join(String(stateDir ?? ''), LOG_CONTENT_FILE);
}

/**
 * 按模式处理一段可能含内容的文本。
 * @param {unknown} value
 * @param {'off'|'summary'|'full'} mode
 * @returns {string}
 */
export function redactForLog(value, mode = DEFAULT_LOG_CONTENT) {
  const text = String(value ?? '');
  const m = normalizeLogContentMode(mode);
  if (m === 'full') return text;
  const chars = [...text];
  if (!chars.length) return '';
  // 用字符数（不是字节）——中文一个字就是一眼，长度信息更有意义。
  if (m === 'summary') {
    const head = chars.slice(0, 40).join('');
    return chars.length > 40 ? `${head}…（共 ${chars.length} 字）` : head;
  }
  return `[内容已隐藏 ${chars.length} 字]`;
}

let cache = { key: '', value: DEFAULT_LOG_CONTENT, at: 0 };
const CACHE_MS = 2000;

/**
 * 读当前模式（带 2 秒缓存：工具调用每次都读，但不需要每次 stat）。
 */
export function readLogContentMode(stateDir) {
  const file = logContentPath(stateDir);
  const at = Date.now();
  let key = 'missing';
  try {
    const st = fs.statSync(file);
    key = `${st.mtimeMs}:${st.size}`;
  } catch {}
  if (cache.key === key && at - cache.at < CACHE_MS) return cache.value;
  let value = DEFAULT_LOG_CONTENT;
  if (key !== 'missing') {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      value = normalizeLogContentMode(raw?.logContent);
    } catch {
      value = DEFAULT_LOG_CONTENT;
    }
  }
  cache = { key, value, at };
  return value;
}

/** 写模式（原子写）。返回归一后的值。 */
export function writeLogContentMode(stateDir, mode) {
  const dir = String(stateDir ?? '').trim();
  const value = normalizeLogContentMode(mode);
  fs.mkdirSync(dir, { recursive: true });
  const file = logContentPath(dir);
  const tmp = path.join(dir, `.${LOG_CONTENT_FILE}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, `${JSON.stringify({ logContent: value, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.copyFileSync(tmp, file); } finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
  }
  cache = { key: '', value, at: 0 };
  return value;
}

/** 测试用：清缓存。
 * @test-only P79-S6：缓存重置接缝，保留。 */
export function resetLogContentCache() {
  cache = { key: '', value: DEFAULT_LOG_CONTENT, at: 0 };
}
