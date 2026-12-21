/**
 * @file src/context-handoffs.js
 * @role 交接日志与「近 7 天会话寿命」汇总（P39-R5）
 * @exports CONTEXT_HANDOFF_MAX_BYTES, contextHandoffFile, appendContextHandoff,
 *          readContextHandoffs, summarizeContextLifetime
 * @depends node:fs / node:path
 * @note 宿主与桥接各写各的日志（-plugin / -bridge），避免两个进程抢同一文件；
 *       只追加，不做不可逆删除；日志只记类别/会话 id/原因，不记交接正文。
 */

import fs from 'node:fs';
import path from 'node:path';

export const CONTEXT_HANDOFF_MAX_BYTES = 256 * 1024;
export const CONTEXT_CATEGORIES = Object.freeze(['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'other']);

/**
 * @param {string} dir 数据目录（宿主/桥接共用的 state 目录）
 * @param {'plugin'|'bridge'} source
 */
export function contextHandoffFile(dir, source = 'plugin') {
  return path.join(String(dir ?? ''), source === 'bridge' ? 'context-handoffs-bridge.jsonl' : 'context-handoffs-plugin.jsonl');
}

function rotateIfNeeded(file, fsImpl) {
  try {
    const stat = fsImpl.statSync(file);
    if (stat.size <= CONTEXT_HANDOFF_MAX_BYTES) return;
    const old = `${file}.1`;
    try { fsImpl.rmSync(old, { force: true }); } catch {}
    fsImpl.renameSync(file, old);
  } catch {}
}

/**
 * 追加一条交接记录；失败只返回 false，不影响换会话主链路。
 * @param {string} dir
 * @param {{category?:string, sessionId?:string, reason?:string, at?:number|string}} entry
 * @param {{source?:'plugin'|'bridge', now?:number, fsImpl?:object}} [opts]
 */
export function appendContextHandoff(dir, entry = {}, { source = 'plugin', now = Date.now(), fsImpl = fs } = {}) {
  try {
    const category = CONTEXT_CATEGORIES.includes(String(entry.category ?? '')) ? String(entry.category) : 'other';
    const atMs = Number(entry.at);
    const at = Number.isFinite(atMs) && atMs > 0 ? Math.round(atMs) : Number(now) || Date.now();
    const file = contextHandoffFile(dir, source);
    fsImpl.mkdirSync(path.dirname(file), { recursive: true });
    rotateIfNeeded(file, fsImpl);
    const line = JSON.stringify({
      at,
      category,
      sessionId: String(entry.sessionId ?? '').slice(0, 120),
      reason: String(entry.reason ?? '').slice(0, 120),
    });
    fsImpl.appendFileSync(file, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * 读最近 N 天的交接记录；文件不存在/坏行都跳过。
 * @param {string} dir
 * @param {{days?:number, now?:number, sources?:Array<'plugin'|'bridge'>, fsImpl?:object}} [opts]
 */
export function readContextHandoffs(dir, { days = 7, now = Date.now(), sources = ['plugin', 'bridge'], fsImpl = fs } = {}) {
  const since = Number(now) - Math.max(1, Number(days) || 7) * 86400000;
  const rows = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    const file = contextHandoffFile(dir, source);
    let text = '';
    try { text = fsImpl.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (!item || !Number.isFinite(Number(item.at)) || Number(item.at) < since) continue;
        rows.push({
          at: Number(item.at),
          category: CONTEXT_CATEGORIES.includes(String(item.category)) ? String(item.category) : 'other',
          sessionId: String(item.sessionId ?? '').slice(0, 120),
          reason: String(item.reason ?? '').slice(0, 120),
        });
      } catch {}
    }
  }
  return rows.sort((a, b) => a.at - b.at);
}

function ageHours(entry) {
  const created = Number(entry?.createdAt) || 0;
  const last = Number(entry?.lastSeenAt) || 0;
  if (created <= 0 || last <= created) return 0;
  return (last - created) / 3600000;
}

/**
 * 汇总「近 N 天」每个子系统的会话数、平均轮数、平均存活时长、交接次数与最近上下文。
 * 纯函数；会话来自 token 账本的 state.sessions，交接来自 readContextHandoffs。
 * @param {{sessions?:object, handoffs?:Array, now?:number, days?:number}} input
 */
export function summarizeContextLifetime({ sessions = {}, handoffs = [], now = Date.now(), days = 7 } = {}) {
  const since = Number(now) - Math.max(1, Number(days) || 7) * 86400000;
  const out = {};
  for (const id of CONTEXT_CATEGORIES) {
    out[id] = {
      sessions: 0, avgTurns: 0, avgAgeHours: 0, handoffs: 0,
      currentTokens: 0, sessionId: '', updatedAt: 0,
      _turns: 0, _turned: 0, _ages: 0, _aged: 0,
    };
  }
  for (const [sessionId, entry] of Object.entries(sessions || {})) {
    const item = entry && typeof entry === 'object' ? entry : {};
    const category = CONTEXT_CATEGORIES.includes(String(item.category)) ? String(item.category) : 'other';
    const last = Number(item.lastSeenAt) || 0;
    if (last < since) continue;
    const bucket = out[category];
    bucket.sessions += 1;
    const turns = Number(item.turns) || 0;
    if (turns > 0) { bucket._turns += turns; bucket._turned += 1; }
    const age = ageHours(item);
    if (age > 0) { bucket._ages += age; bucket._aged += 1; }
    const at = Number(item.lastContextAt) || 0;
    if (at >= (bucket.updatedAt || 0)) {
      bucket.updatedAt = at;
      bucket.sessionId = String(sessionId);
      bucket.currentTokens = Number(item.lastContextTokens) || 0;
    }
  }
  for (const row of Array.isArray(handoffs) ? handoffs : []) {
    if (!row || Number(row.at) < since) continue;
    const category = CONTEXT_CATEGORIES.includes(String(row.category)) ? String(row.category) : 'other';
    out[category].handoffs += 1;
  }
  for (const id of CONTEXT_CATEGORIES) {
    const bucket = out[id];
    bucket.avgTurns = bucket._turned ? Math.round((bucket._turns / bucket._turned) * 10) / 10 : 0;
    bucket.avgAgeHours = bucket._aged ? Math.round((bucket._ages / bucket._aged) * 10) / 10 : 0;
    delete bucket._turns;
    delete bucket._turned;
    delete bucket._ages;
    delete bucket._aged;
  }
  return { days: Math.max(1, Number(days) || 7), since, generatedAt: Number(now), categories: out };
}
