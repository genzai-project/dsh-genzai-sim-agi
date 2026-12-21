/**
 * @file src/subsystems/principal.js
 * @role 子系统身份令牌：谁在调用 home_* / home_subsystem
 * @exports principalsPath, readPrincipals, issuePrincipalToken, verifyPrincipalToken,
 *          principalForKey, tokenFor
 * @depends ../config-lock.js, ./registry.js
 * @note QQ 继续用 socialV2 的 agentToken；子系统用每角色 principals.json 里的随机令牌。
 *       令牌是凭据：不写日志、不回显、不放进错误信息。
 * @ai 改这个文件前：① 比较必须定长/时序安全；② 文件缺失或坏 JSON 一律 fail-closed；
 *     ③ 令牌文件只放角色目录，模式 0600。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from '../config-lock.js';
import { parseSubsystemKey } from './registry.js';

const TOKEN_BYTES = 24;
const TOKEN_RE = /^[a-f0-9]{32,80}$/;

export function principalsPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'subsystems', 'principals.json');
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

function normalizeStore(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const tokens = src.tokens && typeof src.tokens === 'object' && !Array.isArray(src.tokens) ? src.tokens : {};
  const clean = {};
  for (const [id, item] of Object.entries(tokens)) {
    const token = String(item?.token ?? '').trim();
    if (!TOKEN_RE.test(token)) continue;
    clean[id] = {
      token,
      updatedAt: String(item?.updatedAt ?? '').slice(0, 40) || new Date().toISOString(),
    };
  }
  return { version: 1, tokens: clean, updatedAt: String(src.updatedAt ?? '').slice(0, 40) };
}

export function readPrincipals(characterDir) {
  if (!characterDir) return normalizeStore(null);
  return normalizeStore(readJson(principalsPath(characterDir), null));
}

function tokenEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * 取得（必要时创建）某个子系统的令牌。
 * @param {string} characterDir
 * @param {'main'|'work'|'bili'} id
 * @param {{rotate?:boolean}} [options]
 */
export function issuePrincipalToken(characterDir, id, { rotate = false } = {}) {
  const key = String(id ?? '').trim();
  if (!characterDir || !key) throw new Error('issuePrincipalToken: 缺少角色目录或子系统 id');
  const file = principalsPath(characterDir);
  return withConfigLock(file, () => {
    const store = readPrincipals(characterDir);
    const existing = store.tokens[key]?.token;
    if (existing && !rotate) return existing;
    const token = crypto.randomBytes(TOKEN_BYTES).toString('hex');
    store.tokens[key] = { token, updatedAt: new Date().toISOString() };
    store.updatedAt = new Date().toISOString();
    atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
    return token;
  });
}

/** 读现有令牌；没有就返回空串（不创建）。 */
export function tokenFor(characterDir, id) {
  return readPrincipals(characterDir).tokens[String(id ?? '').trim()]?.token ?? '';
}

export function verifyPrincipalToken(characterDir, id, token) {
  const expected = tokenFor(characterDir, id);
  return Boolean(expected) && tokenEq(expected, token);
}

/**
 * 由 key + token 解析 principal。QQ 用调用方给的 qqTokenOk；子系统用角色目录里的令牌。
 * @returns {{id:string, kind:string, key:string, taskId:string}|null}
 */
export function principalForKey(key, token, { characterDir = '', qqTokenOk = null } = {}) {
  const parsed = parseSubsystemKey(key);
  if (!parsed) return null;
  const bearer = String(token ?? '').trim();
  if (!bearer) return null;
  if (parsed.kind === 'qq') {
    if (typeof qqTokenOk !== 'function') return null;
    return qqTokenOk(parsed.key, bearer) ? { id: 'qq', kind: 'qq', key: parsed.key, taskId: '' } : null;
  }
  if (!characterDir) return null;
  if (!verifyPrincipalToken(characterDir, parsed.id, bearer)) return null;
  return { id: parsed.id, kind: 'subsystem', key: parsed.key, taskId: parsed.taskId };
}
