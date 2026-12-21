/**
 * @file src/subsystems/self-work-active.js
 * @role P62-R12：「自选任务回合进行中」的跨进程标记（宿主写、工具守卫读）
 * @exports SELF_WORK_ACTIVE_FILE, SELF_WORK_ACTIVE_TTL_MS, SELF_WORK_ACTIVE_RENEW_MS, markSelfWorkActive,
 *          clearSelfWorkActive, readSelfWorkActive, selfWorkActiveFor
 * @depends ../data-home.js, node:fs
 * @note 为什么落一个文件而不是内存单例：写标记的是插件里的总控（supervisor），读标记的是
 *       另一个插件入口（genzai-tool-restrict 的 tools.guard）。两边是否共用一个 ESM 模块实例
 *       取决于宿主怎么装载预设，靠不住；<数据根>/state/self-work-active.json 在两个进程里都读得到。
 *       标记带 TTL（默认 10 分钟）：回合异常中断、host 崩溃都不会把主循环永久锁在白名单里。
 *       文件内容只有 id/时间，不含令牌/路径正文。
 * @ai 改这个文件前：① 标记写失败必须让调用方拒绝这次自选唤醒（不能“标记没写上还放行”）；
 *     ② 读侧要容忍坏 JSON（当没有自选回合）；③ 读侧不续期——续期只由宿主在「自选回合还在跑」时做，
 *     否则读一次的守卫就能把标记永久续下去；④ TTL 到期即视为无效。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataPaths } from '../data-home.js';

export const SELF_WORK_ACTIVE_FILE = 'self-work-active.json';
/**
 * 标记存活时间：单次自选回合的「硬闸」只在这个窗口内有依据。
 * 任务预算可以排到 120 分钟，所以**不能只靠 TTL 覆盖**：宿主每拍检查，还在自选回合里就
 * 续期（见 supervisor 的 `renewSelfWorkActive`，至少 30 秒写一次）；TTL 只兜「宿主崩溃/拍子停了」。
 */
export const SELF_WORK_ACTIVE_TTL_MS = 10 * 60_000;
/** 续期间隔：太频繁写盘没意义，30 秒足够把 TTL 一直顶住。 */
export const SELF_WORK_ACTIVE_RENEW_MS = 30_000;
/** 读缓存（工具守卫每次调用都会读；同一文件 mtime 不变就不重复解析）。 */
const READ_CACHE_MS = 1000;

let cached = null; // { file, mtimeMs, size, value, at }

export function selfWorkActivePath() {
  try {
    return path.join(dataPaths().state, SELF_WORK_ACTIVE_FILE);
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
 * 标记「这个主循环会话正在自选任务回合」。
 * @param {{sessionId?:string, characterId?:string, taskId?:string, reason?:string, now?:number}} input
 * @returns {boolean} true=标记已落盘；调用方必须在 false 时拒绝本次自选唤醒。
 */
export function markSelfWorkActive({ sessionId = '', characterId = '', taskId = '', reason = 'self-task', now = Date.now() } = {}) {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return false;
  const file = selfWorkActivePath();
  if (!file) return false;
  const at = Number(now) || Date.now();
  const value = {
    version: 1,
    sessionId: sid,
    characterId: String(characterId ?? '').trim(),
    taskId: String(taskId ?? '').trim(),
    reason: String(reason ?? '').slice(0, 40),
    at,
    expiresAt: at + SELF_WORK_ACTIVE_TTL_MS,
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
  const file = selfWorkActivePath();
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
export function readSelfWorkActive(now = Date.now()) {
  const at = Number(now) || Date.now();
  const value = readRaw(at);
  if (!value) return null;
  if (Number(value.expiresAt) > 0 && at >= Number(value.expiresAt)) return null;
  return value;
}

/** 这个会话现在是不是自选任务回合（守卫生效的唯一判据）。 */
export function selfWorkActiveFor(sessionId, now = Date.now()) {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return false;
  const active = readSelfWorkActive(now);
  if (!active) return false;
  return String(active.sessionId ?? '') === sid;
}

/**
 * 清掉标记。传 sessionId / characterId 时只在同一个会话（或同一个角色）上清，
 * 防止旧回合晚到的 turn/end 清掉新回合、或别的角色的 wait 清掉这个角色的标记。
 * @param {{sessionId?:string, characterId?:string, now?:number}} [scope]
 * @returns {boolean} 是否真的删了文件
 */
export function clearSelfWorkActive(scope = {}, now = Date.now()) {
  const file = selfWorkActivePath();
  if (!file) return false;
  const input = typeof scope === 'string' ? { sessionId: scope } : (scope && typeof scope === 'object' ? scope : {});
  const active = readSelfWorkActive(now);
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
