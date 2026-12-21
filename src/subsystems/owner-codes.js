/**
 * @file src/subsystems/owner-codes.js
 * @role 主人验证码入站/一次性消费：6 位批准计划，12 位批准工作区外写
 * @exports ownerCodesPath, addOwnerCode, listOwnerCodes, findOwnerCode, consumeOwnerCode
 * @depends ./state.js
 * @note 只存本地状态，mode 0600；不写日志、不回显到 QQ。码 10 分钟过期，消费一次。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureSubsystemDirs, subsystemsDir } from './state.js';

const CODE_KINDS = Object.freeze(['plan', 'outside']);
const TTL_MS = 10 * 60 * 1000;
const MAX_CODES = 80;

export function ownerCodesPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'owner-codes.json');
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
  return {
    version: 1,
    items: Array.isArray(src.items) ? src.items.filter((item) => item && typeof item === 'object') : [],
  };
}

function cleanCode(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function kindForLength(code) {
  if (code.length === 6) return 'plan';
  if (code.length === 12) return 'outside';
  return '';
}

export function listOwnerCodes(characterDir, { includeUsed = false } = {}) {
  if (!characterDir) return [];
  const now = Date.now();
  const store = normalizeStore(readJson(ownerCodesPath(characterDir), null));
  return store.items
    .filter((item) => includeUsed || (!item.usedAt && Number(item.expiresAt) > now))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/**
 * 写入一个主人码。重复未过期的同码不再写。
 * @param {string} characterDir
 * @param {{code:string, kind?:string, commandId?:string, ttlMs?:number}} payload
 */
export function addOwnerCode(characterDir, payload = {}) {
  if (!characterDir) return { ok: false, code: 'OWNER_CODE_NO_CHARACTER', error: '还没有当前角色' };
  const code = cleanCode(payload.code);
  const kind = CODE_KINDS.includes(payload.kind) ? payload.kind : kindForLength(code);
  if (!kind) return { ok: false, code: 'OWNER_CODE_LENGTH', error: '验证码只能是 6 位或 12 位数字' };
  if (kind === 'plan' && code.length !== 6) return { ok: false, code: 'OWNER_CODE_LENGTH', error: '计划码必须是 6 位数字' };
  if (kind === 'outside' && code.length !== 12) return { ok: false, code: 'OWNER_CODE_LENGTH', error: '工作区外码必须是 12 位数字' };
  ensureSubsystemDirs(characterDir);
  try {
    const file = ownerCodesPath(characterDir);
    const now = Date.now();
    const store = normalizeStore(readJson(file, null));
    const dup = store.items.find((item) => !item.usedAt && item.code === code && Number(item.expiresAt) > now);
    if (dup) return { ok: true, duplicate: true, item: dup };
    const item = {
      id: `code-${crypto.randomBytes(6).toString('hex')}`,
      code,
      kind,
      commandId: String(payload.commandId ?? '').slice(0, 80),
      createdAt: new Date(now).toISOString(),
      expiresAt: now + Math.max(60_000, Math.min(30 * 60_000, Number(payload.ttlMs) || TTL_MS)),
      usedAt: '',
    };
    store.items.push(item);
    store.items = store.items.slice(-MAX_CODES);
    atomicWrite(file, `${JSON.stringify({ version: 1, updatedAt: new Date(now).toISOString(), items: store.items }, null, 2)}\n`);
    return { ok: true, item };
  } catch (error) {
    return { ok: false, code: 'OWNER_CODE_WRITE', error: `主人码写入失败：${String(error?.message ?? error)}` };
  }
}

export function findOwnerCode(characterDir, { kind = '', commandId = '' } = {}) {
  const now = Date.now();
  return listOwnerCodes(characterDir).find((item) => {
    if (Number(item.expiresAt) <= now) return false;
    if (kind && item.kind !== kind) return false;
    if (commandId && item.commandId && item.commandId !== commandId) return false;
    return true;
  }) ?? null;
}

export function consumeOwnerCode(characterDir, id) {
  if (!characterDir) return { ok: false, code: 'OWNER_CODE_NO_CHARACTER', error: '还没有当前角色' };
  try {
    const file = ownerCodesPath(characterDir);
    const store = normalizeStore(readJson(file, null));
    const item = store.items.find((entry) => entry.id === id);
    if (!item) return { ok: false, code: 'OWNER_CODE_NOT_FOUND', error: '没有这个验证码' };
    if (item.usedAt) return { ok: false, code: 'OWNER_CODE_USED', error: '这个验证码已经用过了' };
    if (Number(item.expiresAt) <= Date.now()) return { ok: false, code: 'OWNER_CODE_EXPIRED', error: '验证码已过期' };
    item.usedAt = new Date().toISOString();
    atomicWrite(file, `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), items: store.items }, null, 2)}\n`);
    return { ok: true, item };
  } catch (error) {
    return { ok: false, code: 'OWNER_CODE_WRITE', error: `验证码消费失败：${String(error?.message ?? error)}` };
  }
}

/** 给主循环 wait 用：取最早一条未用码，不消费；主循环处理后再 consume。 */
export function peekOwnerCode(characterDir) {
  const now = Date.now();
  return listOwnerCodes(characterDir).find((item) => Number(item.expiresAt) > now) ?? null;
}
