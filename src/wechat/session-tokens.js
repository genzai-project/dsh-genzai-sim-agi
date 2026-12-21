/**
 * @file src/wechat/session-tokens.js
 * @role P73-S4：微信会话令牌存储（每个会话一把随机令牌；持久化、原子写、0600、可过期/吊销）
 * @exports DEFAULT_WECHAT_TOKEN_TTL_MS, WECHAT_TOKEN_RE, createWechatSessionTokenStore,
 *          issueWechatSessionToken, verifyWechatSessionToken, revokeWechatSessionToken
 * @note 默认文件：`<dataRoot>/state/wechat-tool-tokens.json`（0600）。
 *       记录：{ token, key, account, chatType, chatId, characterId, issuedAt, expiresAt, lastUsedAt? }。
 *       同一会话 key 重签会吊销旧令牌（每个会话只有一把当前令牌）。
 *       令牌只发给唤醒提示/工具调用的 Authorization 类头部；不写日志、不进审计、不回显到工具结果。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { parseSessionKey } from './key.js';
import { dataPaths } from '../data-home.js';
import { readJsonFile, atomicWriteJsonFile } from '../bridge/wechat/file-store.js';

export const DEFAULT_WECHAT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** 格式：wxs_ + 32 字节 base64url（43 字符）；只接受这一形态，未知/畸形一律 fail-closed。 */
export const WECHAT_TOKEN_RE = /^wxs_[A-Za-z0-9_-]{40,64}$/;
const MAX_TOKEN_RECORDS = 2000;

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

function toNow(value) {
  const n = typeof value === 'function' ? Number(value()) : Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

function safeTokenEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  try { return crypto.timingSafeEqual(left, right); } catch { return false; }
}

function publicRecord(record) {
  return {
    token: record.token,
    key: record.key,
    account: record.account,
    chatType: record.chatType,
    chatId: record.chatId,
    ...(record.characterId ? { characterId: record.characterId } : {}),
    issuedAt: record.issuedAt,
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    ...(record.lastUsedAt !== undefined ? { lastUsedAt: record.lastUsedAt } : {}),
  };
}

function normalizeStoredRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.token !== 'string' || !WECHAT_TOKEN_RE.test(raw.token)) return null;
  const parsed = parseSessionKey(raw.key);
  if (!parsed) return null;
  const issuedAt = Number(raw.issuedAt);
  const expiresAt = raw.expiresAt === undefined ? NaN : Number(raw.expiresAt);
  if (!Number.isFinite(issuedAt) || issuedAt < 0) return null;
  if (!Number.isFinite(expiresAt) || expiresAt <= issuedAt) return null;
  const record = {
    token: raw.token,
    key: parsed.key,
    account: parsed.account,
    chatType: parsed.kind,
    chatId: parsed.id,
    issuedAt: Math.floor(issuedAt),
    expiresAt: Math.floor(expiresAt),
  };
  if (typeof raw.characterId === 'string' && raw.characterId.trim()) record.characterId = raw.characterId.trim().slice(0, 128);
  if (Number.isFinite(Number(raw.lastUsedAt))) record.lastUsedAt = Math.floor(Number(raw.lastUsedAt));
  return record;
}

function defaultFile(dataRoot) {
  return path.join(path.resolve(String(dataRoot || dataPaths().home)), 'state', 'wechat-tool-tokens.json');
}

/**
 * 创建令牌存储实例（测试/S5 可注入 dataRoot、file、now、ttlMs）。
 * 所有方法同步；verify 默认更新 lastUsedAt 并原子落盘（丢写失败不影响校验结果，仅 best-effort）。
 */
export function createWechatSessionTokenStore({
  dataRoot,
  file,
  now = () => Date.now(),
  ttlMs = DEFAULT_WECHAT_TOKEN_TTL_MS,
  maxRecords = MAX_TOKEN_RECORDS,
  tokenFactory = () => `wxs_${crypto.randomBytes(32).toString('base64url')}`,
} = {}) {
  const tokenFile = file ? path.resolve(String(file)) : defaultFile(dataRoot);
  const clock = () => toNow(now);
  const defaultTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Math.floor(Number(ttlMs)) : DEFAULT_WECHAT_TOKEN_TTL_MS;

  function load({ includeExpired = false } = {}) {
    const read = readJsonFile(tokenFile, { version: 1, tokens: [] });
    if (read.error) return { ok: false, tokens: [] };
    const raw = read.value;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tokens)) return { ok: false, tokens: [] };
    const at = clock();
    const seen = new Set();
    const tokens = [];
    for (const item of raw.tokens) {
      const rec = normalizeStoredRecord(item);
      if (!rec || seen.has(rec.token)) continue;
      seen.add(rec.token);
      if (!includeExpired && rec.expiresAt <= at) continue;
      tokens.push(rec);
    }
    return { ok: true, tokens };
  }

  function save(tokens) {
    const at = clock();
    const active = tokens.filter((rec) => rec && rec.expiresAt > at);
    // 有界：超出时丢弃最早签发的（同一 key 的新令牌通常已在 issue 时替换旧令牌）。
    if (active.length > maxRecords) active.sort((a, b) => a.issuedAt - b.issuedAt);
    const bounded = active.length > maxRecords ? active.slice(active.length - maxRecords) : active;
    atomicWriteJsonFile(tokenFile, { version: 1, updatedAt: at, tokens: bounded.map(publicRecord) });
    return bounded;
  }

  function issueWechatSessionToken(input = {}) {
    try {
      const at = clock();
      const parsed = parseSessionKey(input?.key ?? input?.chatKey);
      if (!parsed) {
        return fail('WECHAT_INVALID_CHAT', '会话 key 非法，不能签发令牌', '用 wechat:<账号>:<private|group>:<对象> 构造会话 key');
      }
      if (input?.account !== undefined && String(input.account).trim() !== parsed.account) {
        return fail('WECHAT_ACCOUNT_MISMATCH', '令牌账号与会话 key 中的账号不一致', '令牌只能绑定 key 里的账号');
      }
      const ttl = input?.ttlMs !== undefined && Number.isFinite(Number(input.ttlMs)) && Number(input.ttlMs) > 0
        ? Math.floor(Number(input.ttlMs))
        : defaultTtl;
      const expiresAt = input?.expiresAt !== undefined && Number.isFinite(Number(input.expiresAt)) && Number(input.expiresAt) > at
        ? Math.floor(Number(input.expiresAt))
        : at + ttl;
      const loaded = load();
      if (!loaded.ok) return fail('WECHAT_STORAGE_ERROR', '会话令牌存储损坏或不可读', '检查数据根下 state/wechat-tool-tokens.json 的权限与 JSON');
      let token = '';
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const candidate = String(tokenFactory() ?? '');
        if (WECHAT_TOKEN_RE.test(candidate) && !loaded.tokens.some((rec) => safeTokenEqual(rec.token, candidate))) {
          token = candidate;
          break;
        }
      }
      if (!token) return fail('WECHAT_STORAGE_ERROR', '无法生成唯一会话令牌', '稍后重试');
      // 每个会话只保留一把当前令牌：同一 key 重签立即吊销旧令牌。
      const kept = loaded.tokens.filter((rec) => rec.key !== parsed.key);
      const record = {
        token,
        key: parsed.key,
        account: parsed.account,
        chatType: parsed.kind,
        chatId: parsed.id,
        issuedAt: at,
        expiresAt,
        ...(typeof input?.characterId === 'string' && input.characterId.trim() ? { characterId: input.characterId.trim().slice(0, 128) } : {}),
      };
      const bounded = save([...kept, record]);
      if (!bounded.some((rec) => rec.token === token)) {
        return fail('WECHAT_STORAGE_ERROR', '会话令牌达到上限，签发未保存', '清理旧会话后重试');
      }
      return { ok: true, token, record: { ...record } };
    } catch {
      return fail('WECHAT_STORAGE_ERROR', '保存会话令牌失败', '检查数据根与 state 目录权限后重试');
    }
  }

  function verifyWechatSessionToken(token, { touch = true } = {}) {
    if (typeof token !== 'string' || !WECHAT_TOKEN_RE.test(token)) {
      return fail('WECHAT_TOKEN_INVALID', '缺少或非法的会话令牌', '把唤醒提示里的【会话令牌】原样传给 token；令牌只属于当前会话');
    }
    try {
      const loaded = load({ includeExpired: true });
      if (!loaded.ok) return fail('WECHAT_STORAGE_ERROR', '会话令牌存储损坏或不可读', '检查数据根下 state/wechat-tool-tokens.json 的权限与 JSON');
      const at = clock();
      const rec = loaded.tokens.find((item) => safeTokenEqual(item.token, token));
      if (!rec) return fail('WECHAT_TOKEN_INVALID', '会话令牌无效或已吊销', '重新唤醒获取当前会话令牌；不要跨会话复用');
      if (rec.expiresAt <= at) {
        try { save(loaded.tokens.filter((item) => item.token !== rec.token)); } catch { /* best-effort prune */ }
        return fail('WECHAT_TOKEN_EXPIRED', '会话令牌已过期', '重新唤醒获取新的会话令牌');
      }
      if (touch) {
        rec.lastUsedAt = at;
        try { save(loaded.tokens); } catch { /* lastUsedAt 是诊断字段，写失败不阻断本次已校验的令牌 */ }
      }
      return { ok: true, record: { ...rec } };
    } catch {
      return fail('WECHAT_STORAGE_ERROR', '校验会话令牌失败', '检查数据根权限后重试');
    }
  }

  /**
   * 吊销令牌：传字符串 = 吊销该令牌；传 {token} / {key} / {key,account} / {account} 可按条件吊销。
   * 返回 {ok:true, revoked:number}。
   */
  function revokeWechatSessionToken(selector) {
    try {
      const loaded = load();
      if (!loaded.ok) return fail('WECHAT_STORAGE_ERROR', '会话令牌存储损坏或不可读', '检查数据根权限后重试');
      if (typeof selector === 'string') {
        const kept = loaded.tokens.filter((item) => !safeTokenEqual(item.token, selector));
        const revoked = loaded.tokens.length - kept.length;
        if (revoked) save(kept);
        return { ok: true, revoked };
      }
      if (selector && typeof selector === 'object') {
        const token = typeof selector.token === 'string' ? selector.token : '';
        const key = typeof selector.key === 'string' ? parseSessionKey(selector.key)?.key ?? '' : '';
        const account = typeof selector.account === 'string' ? selector.account.trim() : '';
        if (!token && !key && !account) return { ok: true, revoked: 0 };
        const matched = (item) => (token ? safeTokenEqual(item.token, token) : true)
          && (key ? item.key === key : true)
          && (account ? item.account === account : true);
        const kept = loaded.tokens.filter((item) => !matched(item));
        const revoked = loaded.tokens.length - kept.length;
        if (revoked) save(kept);
        return { ok: true, revoked };
      }
      return { ok: true, revoked: 0 };
    } catch {
      return fail('WECHAT_STORAGE_ERROR', '吊销会话令牌失败', '检查数据根权限后重试');
    }
  }

  /** 只读列表（诊断用）：返回的是记录副本。 */
  function list() {
    const loaded = load();
    return loaded.ok ? loaded.tokens.map(publicRecord) : [];
  }

  return {
    file: tokenFile,
    issueWechatSessionToken,
    verifyWechatSessionToken,
    revokeWechatSessionToken,
    list,
  };
}

/** 便捷顶层 API：每次按默认数据根（或 options.dataRoot）建存储实例；S5 建议持有一个实例。 */
export function issueWechatSessionToken(input, options = {}) {
  return createWechatSessionTokenStore(options).issueWechatSessionToken(input);
}

export function verifyWechatSessionToken(token, options = {}) {
  return createWechatSessionTokenStore(options).verifyWechatSessionToken(token, { touch: options.touch });
}

export function revokeWechatSessionToken(selector, options = {}) {
  return createWechatSessionTokenStore(options).revokeWechatSessionToken(selector);
}
