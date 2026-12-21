/**
 * @file src/subsystems/state.js
 * @role 每角色子系统运行态：state.json / desired.json / audit.jsonl
 * @exports subsystemsDir, ensureSubsystemDirs, readSubsystemState, patchSubsystemState,
 *          readDesired, patchDesired, appendSubsystemAudit,
 *          readKernelState, patchKernelState
 * @depends ../config-lock.js
 * @note 所有写入都在每角色一把锁（`<charDir>/subsystems/.write.lock`）里做；
 *       锁内重读再合并，避免宿主/桥接互相覆盖。
 * @ai 改这个文件前：① 不要在这里存令牌/密钥；② 审计只记路径/动作/哈希，不记正文；
 *     ③ 状态文件坏了要回默认，不能让总控起不来。
 */
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from '../config-lock.js';
import { SUBSYSTEM_IDS } from './catalog.js';
import { normalizeKernelState } from './kernel.js';

export function subsystemsDir(characterDir) {
  return path.join(String(characterDir ?? ''), 'subsystems');
}

export function ensureSubsystemDirs(characterDir) {
  const dir = subsystemsDir(characterDir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function statePath(characterDir) { return path.join(subsystemsDir(characterDir), 'state.json'); }
function desiredPath(characterDir) { return path.join(subsystemsDir(characterDir), 'desired.json'); }
function auditPath(characterDir) { return path.join(subsystemsDir(characterDir), 'audit.jsonl'); }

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

function emptyState(characterId = '') {
  return {
    version: 1,
    characterId: String(characterId ?? ''),
    sessions: {},
    lastMainPromptAt: 0,
    lastMainError: '',
    memoryRevision: 0,
    mainSeenMailboxAt: 0,
    mainSeenForgetAt: 0,
    // P52-R10：整理层草稿触发/通知（只加字段，旧 state.json 缺省按 0/空）。
    lastConsolidationAt: 0,
    lastConsolidationDraftId: '',
    consolidationLastError: '',
    consolidationDue: null,
    // P77-FIX2：每天最多一次「今天还没写日记」提醒（按配置时区的本地日；只记日期，不记内容）。
    lastDiaryReminderDay: '',
    lastDiaryReminderAt: 0,
    readiness: {},
    kernel: normalizeKernelState(),
    updatedAt: new Date().toISOString(),
  };
}

export function readSubsystemState(characterDir, characterId = '') {
  const raw = readJson(statePath(characterDir), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState(characterId);
  return {
    ...emptyState(characterId),
    ...raw,
    sessions: raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions) ? raw.sessions : {},
    readiness: raw.readiness && typeof raw.readiness === 'object' && !Array.isArray(raw.readiness) ? raw.readiness : {},
    kernel: normalizeKernelState(raw.kernel),
  };
}

/** 锁内读-改-写；mutator 返回新对象或 undefined（只改传入对象）。 */
export function patchSubsystemState(characterDir, characterId, mutator) {
  if (!characterDir || typeof mutator !== 'function') return readSubsystemState(characterDir, characterId);
  const file = statePath(characterDir);
  return withConfigLock(file, () => {
    const current = readSubsystemState(characterDir, characterId);
    const next = mutator(current) ?? current;
    const value = { ...next, version: 1, updatedAt: new Date().toISOString() };
    atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
    return value;
  });
}

/** P45：只读内核运行态；缺省返回默认形状。 */
export function readKernelState(characterDir, characterId = '') {
  try {
    return readSubsystemState(characterDir, characterId).kernel;
  } catch {
    return normalizeKernelState();
  }
}

/** P45：锁内改内核运行态；mutator 返回新 kernel 或 undefined（只改传入对象）。 */
export function patchKernelState(characterDir, characterId, mutator) {
  if (typeof mutator !== 'function') return readKernelState(characterDir, characterId);
  const next = patchSubsystemState(characterDir, characterId, (state) => {
    const current = normalizeKernelState(state.kernel);
    const value = mutator(current);
    state.kernel = normalizeKernelState(value === undefined ? current : value);
    return state;
  });
  return next.kernel;
}

function emptyDesired() {
  return { version: 1, updatedAt: new Date().toISOString(), targets: {} };
}

export function readDesired(characterDir) {
  const raw = readJson(desiredPath(characterDir), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyDesired();
  return {
    ...emptyDesired(),
    ...raw,
    targets: raw.targets && typeof raw.targets === 'object' && !Array.isArray(raw.targets) ? raw.targets : {},
  };
}

/**
 * @param {string} characterDir
 * @param {string} target main/qq/bili/work
 * @param {{desired:boolean, by:string, note?:string}} patch
 */
export function patchDesired(characterDir, target, { desired, by = 'main', note = '' } = {}) {
  const id = String(target ?? '').trim();
  if (!SUBSYSTEM_IDS.includes(id)) throw new Error(`未知子系统：${id}`);
  const file = desiredPath(characterDir);
  return withConfigLock(file, () => {
    const current = readDesired(characterDir);
    current.targets[id] = {
      desired: desired === true,
      by: String(by || 'main').slice(0, 40),
      note: String(note || '').slice(0, 200),
      at: new Date().toISOString(),
    };
    current.updatedAt = new Date().toISOString();
    atomicWrite(file, `${JSON.stringify(current, null, 2)}\n`);
    return current;
  });
}

/**
 * P14 / P39：请求交接（桥接写入，宿主/桥接消费）。
 * 只写 desired.handoff（主循环旧槽）或 desired.handoffs[slot]，不在这里换会话/写内心。
 * @param {string} characterDir
 * @param {{target?:string, key?:string, summary?:string, by?:string, note?:string}} input
 */
export function patchDesiredHandoff(characterDir, { target = 'main', key = '', summary = '', by = 'main', note = '' } = {}) {
  const file = desiredPath(characterDir);
  return withConfigLock(file, () => {
    const current = readDesired(characterDir);
    const entry = {
      summary: String(summary ?? '').slice(0, 1200),
      by: String(by || 'main').slice(0, 40),
      note: String(note || '').slice(0, 200),
      at: new Date().toISOString(),
    };
    const slot = String(target ?? 'main').trim() || 'main';
    if (slot === 'main') current.handoff = entry;
    else {
      current.handoffs = current.handoffs && typeof current.handoffs === 'object' && !Array.isArray(current.handoffs)
        ? current.handoffs
        : {};
      current.handoffs[handoffSlot(slot, key)] = entry;
    }
    current.updatedAt = new Date().toISOString();
    atomicWrite(file, `${JSON.stringify(current, null, 2)}\n`);
    return current;
  });
}

/** P39：QQ/微信按群/私聊 key 分槽；B站/画画/主循环各一个槽。 */
function handoffSlot(target = 'main', key = '') {
  const t = String(target ?? 'main').trim() || 'main';
  if (t === 'qq' || t === 'wechat') return `${t}|${String(key ?? '').trim()}`;
  return t;
}

/** 读某个系统（或 QQ 某个 key）的交接请求；没有返回 null。 */
export function readDesiredHandoff(characterDir, { target = 'main', key = '' } = {}) {
  const current = readDesired(characterDir);
  const slot = handoffSlot(target, key);
  if (slot === 'main') return current.handoff ?? current.handoffs?.main ?? null;
  return current.handoffs?.[slot] ?? null;
}

/**
 * 宿主/桥接消费完某个交接请求后清掉，避免重复换会话。
 * 旧调用 `clearDesiredHandoff(characterDir)` 仍清主循环槽。
 */
export function clearDesiredHandoff(characterDir, { target = 'main', key = '' } = {}) {
  const file = desiredPath(characterDir);
  return withConfigLock(file, () => {
    const current = readDesired(characterDir);
    const slot = handoffSlot(target, key);
    let changed = false;
    if (slot === 'main') {
      if (current.handoff) { delete current.handoff; changed = true; }
      if (current.handoffs?.main) { delete current.handoffs.main; changed = true; }
    } else if (current.handoffs?.[slot]) {
      delete current.handoffs[slot];
      changed = true;
    }
    if (!changed) return current;
    current.updatedAt = new Date().toISOString();
    atomicWrite(file, `${JSON.stringify(current, null, 2)}\n`);
    return current;
  });
}

/** 审计只追加；失败不抛（不能因为审计写不了就阻断操作，但会返回 false）。 */export function appendSubsystemAudit(characterDir, entry = {}) {
  try {
    const file = auditPath(characterDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = JSON.stringify({
      at: new Date().toISOString(),
      ...entry,
    });
    fs.appendFileSync(file, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
