/**
 * @file src/conversation/store.js
 * @role P74-S5 统一聊天引擎持久化（按角色目录隔离；原子写；损坏安全回退）。
 * @exports CHAT_ENGINE_FILE, loadChatStore, saveChatStore
 * @note 只会写调用方给的目录（运行期由桥接传 <角色目录>/subsystems；测试传临时目录）。
 *       任何读/写失败都不抛异常给聊天主流程：读失败回退为空状态（原损坏文件改名留证），写失败返回 false。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeState } from './engine.js';

export const CHAT_ENGINE_FILE = 'conversation-engine.json';
export const CHAT_ENGINE_VERSION = 1;
const MAX_CONVERSATIONS = 500;

export function chatStoreFile(dir) {
  return path.join(String(dir || ''), CHAT_ENGINE_FILE);
}

export function emptyChatStore() {
  return { version: CHAT_ENGINE_VERSION, updatedAt: 0, conversations: {} };
}

/**
 * 读取存储；文件不存在 → 空存储（不创建文件）。
 * 损坏 JSON/结构不对 → 把坏文件改名 `conversation-engine.corrupt-<ms>.json` 留证后返回空存储。
 * P75-R6 / D5-BP74-05：超过上限（500 条）时保留先出现的条目、截断丢弃其余；不再静默：
 * 截断条数写进返回值 `truncated`（丢弃条数，0=未截断）并带 `limit`，同时通过可选 log 告警。
 * @returns {{data: object, recovered: boolean, missing: boolean, file: string, truncated: number, limit: number}}
 */
export function loadChatStore(dir, { now = () => Date.now(), log = () => {} } = {}) {
  const file = chatStoreFile(dir);
  const empty = emptyChatStore();
  if (!dir) return { data: empty, recovered: false, missing: true, file: '', truncated: 0, limit: MAX_CONVERSATIONS };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`[chat-engine] 读取失败（按空状态继续）：${error?.code || error?.message || 'error'}`);
    return { data: empty, recovered: false, missing: true, file, truncated: 0, limit: MAX_CONVERSATIONS };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.conversations || typeof parsed.conversations !== 'object' || Array.isArray(parsed.conversations)) {
      throw new Error('bad-shape');
    }
    const out = emptyChatStore();
    out.updatedAt = Number(parsed.updatedAt) || 0;
    const valid = [];
    for (const [key, value] of Object.entries(parsed.conversations)) {
      if (!key || !value || typeof value !== 'object') continue;
      valid.push([key, value]);
    }
    const kept = valid.slice(0, MAX_CONVERSATIONS);
    for (const [key, value] of kept) {
      out.conversations[key] = normalizeState({ ...value, key });
    }
    const truncated = Math.max(0, valid.length - kept.length);
    if (truncated > 0) {
      log(`[chat-engine] 会话数超过上限 ${MAX_CONVERSATIONS}：已截断丢弃 ${truncated} 条（保留先出现的 ${kept.length} 条；旧会话请从原始文件/归档找回）`);
    }
    return { data: out, recovered: false, missing: false, file, truncated, limit: MAX_CONVERSATIONS };
  } catch (error) {
    // 损坏安全回退：改名留证（绝不覆盖原损坏文件），让调用方从空状态开始。
    let backup = '';
    try {
      backup = path.join(path.dirname(file), `${CHAT_ENGINE_FILE.replace(/\.json$/, '')}.corrupt-${Number(now()) || Date.now()}.json`);
      fs.renameSync(file, backup);
    } catch { backup = ''; }
    log(`[chat-engine] 存储损坏，已回退为空状态${backup ? '（坏文件已改名留证）' : ''}：${error?.message || 'parse-error'}`);
    return { data: empty, recovered: true, missing: false, file, backup, truncated: 0, limit: MAX_CONVERSATIONS };
  }
}

/**
 * 原子写（tmp + rename）；失败返回 false（原文件保留）。
 */
export function saveChatStore(dir, data, { now = () => Date.now(), log = () => {} } = {}) {
  if (!dir) return false;
  const file = chatStoreFile(dir);
  const payload = {
    version: CHAT_ENGINE_VERSION,
    updatedAt: Number(now()) || Date.now(),
    conversations: data && typeof data.conversations === 'object' && data.conversations ? data.conversations : {},
  };
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    log(`[chat-engine] 写入失败（内存状态继续）：${error?.code || error?.message || 'error'}`);
    return false;
  }
}
