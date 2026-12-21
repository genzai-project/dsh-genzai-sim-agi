/**
 * @file src/bridge/wechat/audit.js
 * @role P73-S4：微信工具/发送/拦截/重试审计（JSONL，只记白名单字段；不记正文、令牌、完整 wxid/会话 key）
 * @exports hashWechatSessionKey, createWechatAudit
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensurePrivateDir } from './file-store.js';

/** 稳定会话摘要：用于审计关联，不能反推完整 key/wxid。 */
export function hashWechatSessionKey(key) {
  const text = String(key ?? '');
  if (!text) return '';
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function safeToken(value, max = 64) {
  return String(value ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, max);
}

/**
 * @param {{dataRoot:string, now?:()=>number}} options
 */
export function createWechatAudit({ dataRoot, now = () => Date.now() } = {}) {
  if (!dataRoot) throw new Error('createWechatAudit: 缺少 dataRoot');
  const dir = path.join(path.resolve(String(dataRoot)), 'wechat');
  const file = path.join(dir, 'audit.jsonl');
  const clock = () => {
    try { const n = Number(now()); return Number.isFinite(n) ? n : Date.now(); } catch { return Date.now(); }
  };

  /**
   * 只接受白名单字段；未知字段（包括正文/token/error/hint）不会落盘。
   * @returns {object} 实际写入的审计对象
   */
  function record(entry = {}) {
    const at = clock();
    const line = {
      at: new Date(at).toISOString(),
      ts: at,
      source: safeToken(entry.source || 'unknown', 40),
      action: safeToken(entry.action || 'tool', 24),
      session: hashWechatSessionKey(entry.sessionKey),
      ok: entry.ok === true,
      code: safeToken(entry.code || '', 64),
      bubbles: Number.isFinite(Number(entry.bubbles)) ? Math.max(0, Math.floor(Number(entry.bubbles))) : 0,
      sent: Number.isFinite(Number(entry.sent)) ? Math.max(0, Math.floor(Number(entry.sent))) : 0,
      failed: Number.isFinite(Number(entry.failed)) ? Math.max(0, Math.floor(Number(entry.failed))) : 0,
      channel: safeToken(entry.channel || '', 24),
      foregroundTouched: entry.foregroundTouched === true,
      retry: entry.retry === true,
      attempt: Number.isFinite(Number(entry.attempt)) ? Math.max(0, Math.floor(Number(entry.attempt))) : 0,
    };
    // P73-S6：朋友圈动作才带 momentId 摘要（16 位 hash；绝不含正文/令牌）；其它动作省略该键，保持 S4 审计白名单字段不变。
    const moment = safeToken(entry.moment || '', 16);
    if (moment) line.moment = moment;
    ensurePrivateDir(dir);
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* Windows 上无 POSIX 位 */ }
    return line;
  }

  return { dir, file, record };
}
