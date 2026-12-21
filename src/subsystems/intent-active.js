/**
 * @file src/subsystems/intent-active.js
 * @role P63-R5：「自主意图回合进行中」的跨进程标记（宿主写、工具守卫读）
 * @exports INTENT_ACTIVE_FILE, INTENT_ACTIVE_TTL_MS, INTENT_ACTIVE_RENEW_MS, markIntentActive,
 *          clearIntentActive, readIntentActive, intentActiveFor
 * @depends ../data-home.js, node:fs
 * @note 为什么落一个文件而不是内存单例：写标记的是插件里的总控（supervisor），读标记的是
 *       另一个插件入口（genzai-tool-restrict 的 tools.guard）。两边是否共用一个 ESM 模块实例
 *       取决于宿主怎么装载预设，靠不住；<数据根>/state/intent-active.json 在两个进程里都读得到。
 *       标记带 TTL（默认 10 分钟）：回合异常中断、host 崩溃都不会把主循环永久锁在白名单里。
 *       文件内容只有 id/时间，不含令牌/路径正文。
 * @ai 改这个文件前：① 标记写失败必须让调用方拒绝这次意图唤醒（不能“标记没写上还放行”）；
 *     ② 读侧要容忍坏 JSON（当没有意图回合）；③ 读侧不续期——续期只由宿主在「意图回合还在跑」时做；
 *     ④ TTL 到期即视为无效；⑤ 回合结束（wait/turn end/收尾）必须清标记，别锁死主循环。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataPaths } from '../data-home.js';

export const INTENT_ACTIVE_FILE = 'intent-active.json';
/** 标记存活时间：意图回合一般很短，10 分钟足够；超时由宿主续期或自然解锁。 */
export const INTENT_ACTIVE_TTL_MS = 10 * 60_000;
/** 续期间隔：30 秒足够把 TTL 一直顶住，又不至于频繁写盘。 */
export const INTENT_ACTIVE_RENEW_MS = 30_000;
/** 读缓存（工具守卫每次调用都会读；同一文件 mtime 不变就不重复解析）。 */
const READ_CACHE_MS = 1000;

let cached = null; // { file, mtimeMs, size, value, at }

export function intentActivePath() {
  try {
    return path.join(dataPaths().state, INTENT_ACTIVE_FILE);
  } catch {
    return '';
  }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

/**
 * 标记「这个主循环会话正在意图回合」。
 * @param {{sessionId?:string, characterId?:string, reason?:string, now?:number}} input
 * @returns {boolean} true=标记已落盘；调用方必须在 false 时拒绝本次意图唤醒。
 */
export function markIntentActive({ sessionId = '', characterId = '', reason = 'intent', now = Date.now() } = {}) {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return false;
  const file = intentActivePath();
  if (!file) return false;
  const at = Number(now) || Date.now();
  const value = {
    version: 1,
    sessionId: sid,
    characterId: String(characterId ?? '').trim(),
    reason: String(reason ?? '').slice(0, 40),
    at,
    expiresAt: at + INTENT_ACTIVE_TTL_MS,
  };
  try {
    writeAtomic(file, `${JSON.stringify(value)}\n`);
    cached = { file, mtimeMs: 0, size: 0, value, at };
    return true;
  } catch {
    return false;
  }
}

function readRaw(now = Date.now()) {
  const file = intentActivePath();
  if (!file) return null;
  const at = Number(now) || Date.now();
  if (cached && cached.file === file && at - cached.at < READ_CACHE_MS) return cached.value;
  let stat = null;
  try { stat = fs.statSync(file); } catch {
    cached = { file, mtimeMs: -1, size: 0, value: null, at };
    return null;
  }
  if (cached && cached.file === file && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    cached = { ...cached, at };
    return cached.value;
  }
  let value = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed;
  } catch {}
  cached = { file, mtimeMs: stat.mtimeMs, size: stat.size, value, at };
  return value;
}

/** 读当前标记（过期/TTL 外返回 null）。 */
export function readIntentActive(now = Date.now()) {
  const at = Number(now) || Date.now();
  const value = readRaw(at);
  if (!value) return null;
  if (Number(value.expiresAt) > 0 && at >= Number(value.expiresAt)) return null;
  return value;
}

/** 这个会话现在是不是意图回合（守卫生效的唯一判据）。 */
export function intentActiveFor(sessionId, now = Date.now()) {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return false;
  const active = readIntentActive(now);
  if (!active) return false;
  return String(active.sessionId ?? '') === sid;
}

/**
 * 清掉标记。传 sessionId / characterId 时只在同一个会话（或同一个角色）上清，
 * 防止旧回合晚到的 turn/end 清掉新回合、或别的角色的 wait 清掉这个角色的标记。
 * @param {{sessionId?:string, characterId?:string, now?:number}} [scope]
 * @returns {boolean} 是否真的删了文件
 */
export function clearIntentActive(scope = {}, now = Date.now()) {
  const file = intentActivePath();
  if (!file) return false;
  const input = typeof scope === 'string' ? { sessionId: scope } : (scope && typeof scope === 'object' ? scope : {});
  const active = readIntentActive(now);
  const sid = String(input.sessionId ?? '').trim();
  const cid = String(input.characterId ?? '').trim();
  if (sid && active && String(active.sessionId ?? '') && String(active.sessionId) !== sid) return false;
  if (cid && active && String(active.characterId ?? '') && String(active.characterId) !== cid) return false;
  try {
    fs.rmSync(file, { force: true });
    cached = { file, mtimeMs: -1, size: 0, value: null, at: now };
    return true;
  } catch {
    return false;
  }
}
