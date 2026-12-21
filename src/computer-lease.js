/**
 * @file src/computer-lease.js
 * @role P71-S8 电脑权限租约的**跨进程文件契约**：读写 `data/pet/computer-lease.json`（HMAC 签名）、
 *       活动心跳、主人在用标记、先问确认（pending ask / approval）、审计追加、用户在用标记。
 * @exports COMPUTER_LEASE_FILE, COMPUTER_LEASE_KEY_FILE, COMPUTER_ACTIVITY_FILE, COMPUTER_APPROVAL_FILE,
 *          COMPUTER_APPROVAL_DENY_FILE, COMPUTER_PENDING_ASK_FILE, COMPUTER_HOST_FILE, COMPUTER_AUDIT_FILE,
 *          COMPUTER_USER_ACTIVE_FILE, COMPUTER_TASK_FILE, COMPUTER_DEFAULTS, computerPaths, ensureComputerLeaseKey,
 *          createComputerLease, renewComputerLease, updateComputerLease, removeComputerLease,
 *          readComputerLeaseState, readComputerLeaseRaw, touchComputerActivity, readComputerActivity,
 *          requestComputerAsk, readComputerPendingAsk, decideComputerAsk, consumeComputerApproval,
 *          appendComputerAudit, writeComputerHostInfo, clearComputerHostInfo, writeUserActive, readUserActive,
 *          readComputerTaskState, writeComputerTaskState, removeComputerTask
 * @depends ./data-home.js, ./computer-policy.js, ./computer-task.js, node:fs, node:path, node:crypto
 * @note 为什么落文件：写租约的是宿主插件（lib/computer-lease.js），读租约的是另一个插件入口
 *       （genzai-tool-restrict 的 tools.guard）与 cua 事件监听；两边不保证共用 ESM 实例。
 *       防伪造：租约/活动/确认都用 `computer-lease.key`（仅宿主生成，0600）做 HMAC；租约还绑定
 *       hostPid + bootId（DSH 重启后旧租约立即失效；宿主启动时也会清掉旧文件）。
 *       读侧（工具守卫）只读+在放行时写活动心跳；租约本体只由宿主写。过期/撤销后读侧立即判无效。
 *       审计永远只写 {at,event,actionKind?,result} 四个白名单字段（见 computer-policy.js）。
 * @ai 改这里前：① 不要把密钥/租约 token 放进状态/日志/错误；② 不要让读侧续租约本体
 *      （只有活动心跳可写，且宿主/守卫都会校验签名）；③ 租约字段变动要同步 signLease 的规范化数组；
 *      ④ P71-S9 的 `computer-task.json`（当前/最近一次电脑任务记录）也只由宿主写、只用 key 签名；
 *      改任务字段要同步 taskSignText 的规范化数组（守卫用 paused 判定拦截新调用）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataPaths } from './data-home.js';
import { sanitizeComputerAuditRecord } from './computer-policy.js';
import { normalizeComputerTaskRecord } from './computer-task.js';

export const COMPUTER_LEASE_FILE = 'computer-lease.json';
export const COMPUTER_LEASE_KEY_FILE = 'computer-lease.key';
export const COMPUTER_ACTIVITY_FILE = 'computer-activity.json';
export const COMPUTER_APPROVAL_FILE = 'computer-approval.json';
export const COMPUTER_APPROVAL_DENY_FILE = 'computer-approval-deny.json';
export const COMPUTER_PENDING_ASK_FILE = 'computer-pending-ask.json';
export const COMPUTER_HOST_FILE = 'computer-host.json';
export const COMPUTER_AUDIT_FILE = 'computer-audit.jsonl';
export const COMPUTER_USER_ACTIVE_FILE = 'computer-user-active.json';
/** P71-S9：当前/最近一次电脑任务记录（任务生命周期；与授权租约分开）。 */
export const COMPUTER_TASK_FILE = 'computer-task.json';

/** 缺省预算（与 pet-config.js 的 computer 段同值；test-pet-computer 会对账）。 */
export const COMPUTER_DEFAULTS = Object.freeze({
  leaseMinutes: 15,
  idleMinutes: 2,
  taskMinutes: 10,
  maxSteps: 20,
  approvalSeconds: 60,
  pauseWhileUserActive: true,
});

const KEY_RE = /^[a-f0-9]{64}$/i;
const BUDGET_LIMITS = Object.freeze({
  leaseMinutes: [1, 60], idleMinutes: [1, 10], taskMinutes: [1, 30], maxSteps: [1, 40], approvalSeconds: [10, 300],
});

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

/** 归一预算：允许传完整 pet settings（带 computer 段）或直接传 computer 段。 */
export function normalizeComputerBudget(input = {}) {
  const src = input && typeof input === 'object' ? (input.computer && typeof input.computer === 'object' ? input.computer : input) : {};
  const out = {};
  for (const [key, [min, max]] of Object.entries(BUDGET_LIMITS)) {
    out[key] = clampInt(src[key], COMPUTER_DEFAULTS[key], min, max);
  }
  out.pauseWhileUserActive = typeof src.pauseWhileUserActive === 'boolean' ? src.pauseWhileUserActive : COMPUTER_DEFAULTS.pauseWhileUserActive;
  return out;
}

/** 租约文件目录（默认 <数据根>/pet；测试传临时目录）。 */
export function computerPaths(root = '') {
  let dir = String(root || '').trim();
  if (!dir) {
    try { dir = dataPaths().pet; } catch { dir = ''; }
  }
  return {
    root: dir,
    lease: dir ? path.join(dir, COMPUTER_LEASE_FILE) : '',
    key: dir ? path.join(dir, COMPUTER_LEASE_KEY_FILE) : '',
    activity: dir ? path.join(dir, COMPUTER_ACTIVITY_FILE) : '',
    approval: dir ? path.join(dir, COMPUTER_APPROVAL_FILE) : '',
    approvalDeny: dir ? path.join(dir, COMPUTER_APPROVAL_DENY_FILE) : '',
    pendingAsk: dir ? path.join(dir, COMPUTER_PENDING_ASK_FILE) : '',
    host: dir ? path.join(dir, COMPUTER_HOST_FILE) : '',
    audit: dir ? path.join(dir, COMPUTER_AUDIT_FILE) : '',
    userActive: dir ? path.join(dir, COMPUTER_USER_ACTIVE_FILE) : '',
    task: dir ? path.join(dir, COMPUTER_TASK_FILE) : '',
  };
}

function writeAtomic(file, text) {
  if (!file) throw new Error('computer: empty path');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readJson(file) {
  if (!file) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function removeFile(file) {
  if (!file) return false;
  try { fs.rmSync(file, { force: true }); return true; } catch { return false; }
}

function hmacHex(key, text) {
  return crypto.createHmac('sha256', String(key)).update(String(text)).digest('hex');
}

function safeHexEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (!left.length || left.length !== right.length) return false;
  try { return crypto.timingSafeEqual(left, right); } catch { return false; }
}

// ── 密钥 ────────────────────────────────────────────────────────────────────

export function readComputerLeaseKey(root = '') {
  const file = computerPaths(root).key;
  try {
    const key = fs.readFileSync(file, 'utf8').trim();
    return KEY_RE.test(key) ? key.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** 宿主调用：没有就生成 32 字节随机 key（0600）；已存在则复用（不轮换，避免误伤正在进行的租约）。 */
export function ensureComputerLeaseKey(root = '') {
  const existing = readComputerLeaseKey(root);
  if (existing) return existing;
  const file = computerPaths(root).key;
  if (!file) throw new Error('computer: empty root');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const key = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(file, `${key}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(file, 0o600); } catch {}
    return key;
  } catch (error) {
    const again = readComputerLeaseKey(root);
    if (again) return again;
    throw error;
  }
}

// ── 签名（规范化数组，字段顺序固定；字段变动必须同步这里）─────────────────────

function leaseSignText(lease) {
  const src = lease && typeof lease === 'object' ? lease : {};
  return JSON.stringify([
    1,
    String(src.leaseId ?? ''),
    String(src.bootId ?? ''),
    Math.round(Number(src.hostPid) || 0),
    String(src.characterId ?? ''),
    Math.round(Number(src.grantedAt) || 0),
    Math.round(Number(src.expiresAt) || 0),
    Math.round(Number(src.idleMs) || 0),
    Math.round(Number(src.taskMs) || 0),
    Math.round(Number(src.maxSteps) || 0),
    Math.round(Number(src.approvalMs) || 0),
    src.pauseWhileUserActive === true ? 1 : 0,
    Math.round(Number(src.lastActivityAt) || 0),
    Math.round(Number(src.taskStartedAt) || 0),
    Math.round(Number(src.operations) || 0),
    Math.round(Number(src.readOnlyOperations) || 0),
  ]);
}

function signLease(key, lease) {
  return hmacHex(key, `lease|${leaseSignText(lease)}`);
}

function verifyLease(key, lease) {
  if (!key || !lease || typeof lease !== 'object') return false;
  const sig = String(lease.sig ?? '');
  if (!/^[a-f0-9]{64}$/i.test(sig)) return false;
  return safeHexEqual(sig, signLease(key, lease));
}

function hostSignText(info) {
  const src = info && typeof info === 'object' ? info : {};
  return JSON.stringify([1, String(src.bootId ?? ''), Math.round(Number(src.pid) || 0), Math.round(Number(src.startedAt) || 0)]);
}

function activitySignText(activity) {
  const src = activity && typeof activity === 'object' ? activity : {};
  return JSON.stringify([1, String(src.leaseId ?? ''), Math.round(Number(src.at) || 0)]);
}

function askSignText(ask) {
  const src = ask && typeof ask === 'object' ? ask : {};
  return JSON.stringify([String(src.leaseId ?? ''), String(src.actionKind ?? ''), Math.round(Number(src.at) || 0), Math.round(Number(src.expiresAt) || 0)]);
}

/** P71-S9 任务记录签名规范化数组（字段顺序固定；字段变动必须同步这里）。 */
function taskSignText(task) {
  const src = task && typeof task === 'object' ? task : {};
  return JSON.stringify([
    1,
    String(src.taskId ?? ''),
    String(src.leaseId ?? ''),
    String(src.source ?? ''),
    String(src.state ?? ''),
    Math.round(Number(src.step) || 0),
    Math.round(Number(src.totalSteps) || 0),
    String(src.summary ?? ''),
    String(src.code ?? ''),
    String(src.reason ?? ''),
    Math.round(Number(src.createdAt) || 0),
    Math.round(Number(src.startedAt) || 0),
    Math.round(Number(src.updatedAt) || 0),
    Math.round(Number(src.endedAt) || 0),
  ]);
}

function signTask(key, task) {
  return hmacHex(key, `task|${taskSignText(task)}`);
}

// ── 租约本体（只由宿主写）───────────────────────────────────────────────────

function writeLeaseFile(root, lease) {
  const key = ensureComputerLeaseKey(root);
  const record = { ...lease, version: 1 };
  record.sig = signLease(key, record);
  writeAtomic(computerPaths(root).lease, `${JSON.stringify(record)}\n`);
  return record;
}

/** 新建租约（宿主 grant 用）：清掉旧活动/确认，写签名租约。 */
export function createComputerLease({ root = '', now = Date.now(), budget = {}, characterId = '', bootId = '', hostPid = process.pid, leaseId = '' } = {}) {
  const b = normalizeComputerBudget(budget);
  const at = Math.round(Number(now) || Date.now());
  const lease = {
    version: 1,
    leaseId: String(leaseId || crypto.randomBytes(8).toString('hex')),
    bootId: String(bootId || ''),
    hostPid: Math.round(Number(hostPid) || process.pid),
    characterId: String(characterId || '').slice(0, 128),
    grantedAt: at,
    expiresAt: at + b.leaseMinutes * 60_000,
    idleMs: b.idleMinutes * 60_000,
    taskMs: b.taskMinutes * 60_000,
    maxSteps: b.maxSteps,
    approvalMs: b.approvalSeconds * 1000,
    pauseWhileUserActive: b.pauseWhileUserActive === true,
    lastActivityAt: at,
    taskStartedAt: 0,
    operations: 0,
    readOnlyOperations: 0,
  };
  const paths = computerPaths(root);
  removeFile(paths.activity);
  removeFile(paths.approval);
  removeFile(paths.approvalDeny);
  removeFile(paths.pendingAsk);
  return writeLeaseFile(root, lease);
}

/** 宿主续期：沿用同一租约（同 leaseId/bootId/hostPid/characterId），刷新到期/预算并重置本任务计数。 */
export function renewComputerLease({ root = '', now = Date.now(), budget = {}, lease = null } = {}) {
  const base = lease && typeof lease === 'object' ? lease : readComputerLeaseRaw(root);
  if (!base) return null;
  const b = normalizeComputerBudget(budget);
  const at = Math.round(Number(now) || Date.now());
  const next = {
    ...base,
    expiresAt: at + b.leaseMinutes * 60_000,
    idleMs: b.idleMinutes * 60_000,
    taskMs: b.taskMinutes * 60_000,
    maxSteps: b.maxSteps,
    approvalMs: b.approvalSeconds * 1000,
    pauseWhileUserActive: b.pauseWhileUserActive === true,
    lastActivityAt: at,
    taskStartedAt: 0,
    operations: 0,
    readOnlyOperations: 0,
  };
  delete next.sig;
  const paths = computerPaths(root);
  removeFile(paths.activity);
  removeFile(paths.approval);
  removeFile(paths.approvalDeny);
  removeFile(paths.pendingAsk);
  return writeLeaseFile(root, next);
}

/** 宿主更新租约（活动/步数/预算内字段）并重签。 */
export function updateComputerLease({ root = '', lease = null } = {}) {
  if (!lease || typeof lease !== 'object') return null;
  const next = { ...lease };
  delete next.sig;
  return writeLeaseFile(root, next);
}

/** 清掉租约与确认/活动文件（保留审计与 key）。 */
export function removeComputerLease(root = '') {
  const paths = computerPaths(root);
  removeFile(paths.lease);
  removeFile(paths.activity);
  removeFile(paths.approval);
  removeFile(paths.approvalDeny);
  removeFile(paths.pendingAsk);
  return paths;
}

export function readComputerLeaseRaw(root = '') {
  return readJson(computerPaths(root).lease);
}

// ── P71-S9 任务记录（宿主写、守卫/页面/桌宠读；HMAC 签名）──────────────────────

/**
 * 读取并校验任务记录（只读）。坏签名/缺失返回 null（不抛、不当作有效暂停）。
 * @param {{root?:string}} [options]
 */
export function readComputerTaskState({ root = '' } = {}) {
  const key = readComputerLeaseKey(root);
  const raw = readJson(computerPaths(root).task);
  if (!key || !raw) return null;
  const task = normalizeComputerTaskRecord(raw, { now: Number(raw.updatedAt) || Date.now() });
  const sig = String(raw.sig ?? '');
  if (!/^[a-f0-9]{64}$/i.test(sig) || !safeHexEqual(sig, signTask(key, task))) return null;
  return task;
}

/**
 * 写任务记录（仅宿主调用；重新签名、原子写）。失败返回 null（调用方决定是否 fail-closed）。
 * @param {{root?:string, task?:object}} [options]
 */
export function writeComputerTaskState({ root = '', task = null } = {}) {
  if (!task || typeof task !== 'object') return null;
  const key = ensureComputerLeaseKey(root);
  const record = normalizeComputerTaskRecord(task);
  delete record.sig;
  record.version = 1;
  record.sig = signTask(key, record);
  try {
    writeAtomic(computerPaths(root).task, `${JSON.stringify(record)}\n`);
  } catch {
    return null;
  }
  return record;
}

/** 删除任务记录（宿主启动清理 / 新授权时用；不动审计）。 */
export function removeComputerTask(root = '') {
  return removeFile(computerPaths(root).task);
}

// ── 宿主启动号 ──────────────────────────────────────────────────────────────

export function writeComputerHostInfo({ root = '', bootId = '', now = Date.now(), pid = process.pid } = {}) {
  const key = ensureComputerLeaseKey(root);
  const info = { version: 1, bootId: String(bootId || ''), pid: Math.round(Number(pid) || process.pid), startedAt: Math.round(Number(now) || Date.now()) };
  info.sig = hmacHex(key, `host|${hostSignText(info)}`);
  writeAtomic(computerPaths(root).host, `${JSON.stringify(info)}\n`);
  return info;
}

export function clearComputerHostInfo(root = '') {
  return removeFile(computerPaths(root).host);
}

function readHostInfo(root, key) {
  const info = readJson(computerPaths(root).host);
  if (!info || !key) return null;
  const sig = String(info.sig ?? '');
  if (!/^[a-f0-9]{64}$/i.test(sig) || !safeHexEqual(sig, hmacHex(key, `host|${hostSignText(info)}`))) return null;
  return info;
}

// ── 活动心跳（守卫在放行时写；宿主读取并续 idle）─────────────────────────────

export function touchComputerActivity({ root = '', leaseId = '', now = Date.now() } = {}) {
  const key = readComputerLeaseKey(root);
  if (!key || !leaseId) return false;
  const activity = { version: 1, leaseId: String(leaseId), at: Math.round(Number(now) || Date.now()) };
  activity.sig = hmacHex(key, `activity|${activitySignText(activity)}`);
  try {
    writeAtomic(computerPaths(root).activity, `${JSON.stringify(activity)}\n`);
    return true;
  } catch {
    return false;
  }
}

export function readComputerActivity(root = '') {
  const key = readComputerLeaseKey(root);
  const activity = readJson(computerPaths(root).activity);
  if (!key || !activity) return null;
  const sig = String(activity.sig ?? '');
  if (!/^[a-f0-9]{64}$/i.test(sig) || !safeHexEqual(sig, hmacHex(key, `activity|${activitySignText(activity)}`))) return null;
  return { leaseId: String(activity.leaseId ?? ''), at: Math.round(Number(activity.at) || 0) };
}

// ── 主人在用（桌宠进程上报系统空闲；只影响新调用，不打断进行中的调用）─────────

export function writeUserActive({ root = '', active = false, idleMs = 0, now = Date.now() } = {}) {
  const key = readComputerLeaseKey(root);
  if (!key) return false;
  const record = { version: 1, active: active === true, idleMs: clampInt(idleMs, 0, 0, 24 * 60 * 60 * 1000), at: Math.round(Number(now) || Date.now()) };
  record.sig = hmacHex(key, `useractive|${record.active ? 1 : 0}|${record.idleMs}|${record.at}`);
  try {
    writeAtomic(computerPaths(root).userActive, `${JSON.stringify(record)}\n`);
    return true;
  } catch {
    return false;
  }
}

export function readUserActive(root = '', now = Date.now(), { ttlMs = 8000 } = {}) {
  const key = readComputerLeaseKey(root);
  const record = readJson(computerPaths(root).userActive);
  if (!key || !record) return false;
  const sig = String(record.sig ?? '');
  const want = hmacHex(key, `useractive|${record.active === true ? 1 : 0}|${Math.round(Number(record.idleMs) || 0)}|${Math.round(Number(record.at) || 0)}`);
  if (!/^[a-f0-9]{64}$/i.test(sig) || !safeHexEqual(sig, want)) return false;
  if (record.active !== true) return false;
  return Math.abs(Number(now) - Number(record.at || 0)) <= Math.max(1000, Number(ttlMs) || 8000);
}

// ── 先问（pending ask / 一次性 approval）─────────────────────────────────────

function signAsk(key, prefix, ask) {
  return hmacHex(key, `${prefix}|${askSignText(ask)}`);
}

function readAskFile(root, file, key, prefix, now) {
  const ask = readJson(file);
  if (!key || !ask) return null;
  const sig = String(ask.sig ?? '');
  if (!/^[a-f0-9]{64}$/i.test(sig) || !safeHexEqual(sig, signAsk(key, prefix, ask))) return null;
  if (!String(ask.leaseId ?? '') || !String(ask.actionKind ?? '')) return null;
  if (Number(ask.expiresAt) > 0 && Number(now) >= Number(ask.expiresAt)) return null;
  return {
    leaseId: String(ask.leaseId),
    actionKind: String(ask.actionKind),
    at: Math.round(Number(ask.at) || 0),
    expiresAt: Math.round(Number(ask.expiresAt) || 0),
  };
}

/** 守卫：请求主人确认某类动作（若已有同类 pending 则复用，不刷新到期）。 */
export function requestComputerAsk({ root = '', leaseId = '', actionKind = '', approvalMs = 60_000, now = Date.now() } = {}) {
  const key = readComputerLeaseKey(root);
  if (!key || !leaseId || !/^[a-z][a-z0-9_]{0,31}$/.test(String(actionKind))) return null;
  const at = Math.round(Number(now) || Date.now());
  const existing = readAskFile(root, computerPaths(root).pendingAsk, key, 'ask', at);
  if (existing && existing.leaseId === leaseId && existing.actionKind === actionKind) return { ...existing, existing: true };
  const ask = { version: 1, leaseId: String(leaseId), actionKind: String(actionKind), at, expiresAt: at + Math.max(10_000, Number(approvalMs) || 60_000) };
  ask.sig = signAsk(key, 'ask', ask);
  try {
    writeAtomic(computerPaths(root).pendingAsk, `${JSON.stringify(ask)}\n`);
    return { ...ask, existing: false };
  } catch {
    return null;
  }
}

export function readComputerPendingAsk({ root = '', now = Date.now() } = {}) {
  return readAskFile(root, computerPaths(root).pendingAsk, readComputerLeaseKey(root), 'ask', now);
}

/** 宿主：主人点「允许这一步 / 拒绝」→ 写一次性 approval/deny 并清 pending。 */
export function decideComputerAsk({ root = '', decision = '', approvalMs = 60_000, now = Date.now() } = {}) {
  const key = readComputerLeaseKey(root);
  if (!key) return { ok: false, code: 'PET_COMPUTER_LEASE_INVALID', error: '电脑权限租约密钥缺失', hint: '重启 DSH 后再试' };
  const at = Math.round(Number(now) || Date.now());
  const ask = readComputerPendingAsk({ root, now: at });
  if (!ask) return { ok: false, code: 'PET_COMPUTER_NO_ASK', error: '现在没有待确认的电脑操作', hint: '等 ta 要执行需要确认的步骤时再点' };
  if (decision !== 'allow' && decision !== 'deny') return { ok: false, code: 'PET_COMPUTER_BAD_DECISION', error: '确认只能是 allow 或 deny', hint: '' };
  const record = { version: 1, leaseId: ask.leaseId, actionKind: ask.actionKind, at, expiresAt: at + Math.max(10_000, Number(approvalMs) || 60_000) };
  record.sig = signAsk(key, decision === 'allow' ? 'approval' : 'deny', record);
  const paths = computerPaths(root);
  try {
    writeAtomic(decision === 'allow' ? paths.approval : paths.approvalDeny, `${JSON.stringify(record)}\n`);
  } catch {
    return { ok: false, code: 'PET_COMPUTER_APPROVAL_WRITE', error: '确认写盘失败', hint: '检查数据目录权限' };
  }
  removeFile(paths.pendingAsk);
  return { ok: true, decision, actionKind: ask.actionKind, expiresAt: record.expiresAt };
}

/**
 * 守卫：取走一次性确认。allow/deny 都被消耗（删除对应文件）；不匹配/过期的视为没有。
 * @returns {{decision:'allow'|'deny'|'none', actionKind?:string}}
 */
export function consumeComputerApproval({ root = '', leaseId = '', actionKind = '', now = Date.now() } = {}) {
  const key = readComputerLeaseKey(root);
  if (!key || !leaseId || !actionKind) return { decision: 'none' };
  const paths = computerPaths(root);
  const at = Math.round(Number(now) || Date.now());
  const deny = readAskFile(root, paths.approvalDeny, key, 'deny', at);
  if (deny && deny.leaseId === leaseId && deny.actionKind === actionKind) {
    removeFile(paths.approvalDeny);
    return { decision: 'deny', actionKind };
  }
  const approval = readAskFile(root, paths.approval, key, 'approval', at);
  if (approval && approval.leaseId === leaseId && approval.actionKind === actionKind) {
    removeFile(paths.approval);
    return { decision: 'allow', actionKind };
  }
  // 过期/不匹配的确认文件顺手清掉（避免长期残留误导）。
  if (deny && deny.actionKind !== actionKind) removeFile(paths.approvalDeny);
  if (approval && approval.actionKind !== actionKind) removeFile(paths.approval);
  return { decision: 'none' };
}

// ── 租约校验（工具守卫/页面/宿主共用）───────────────────────────────────────

/**
 * 读取并校验租约（只读，不续期）。
 * @param {{root?:string, now?:number, pid?:number}} [options]
 * @returns {{valid:boolean, code:string, reason:string, lease:object|null, remainingMs:number, idleRemainingMs:number,
 *            taskRemainingMs:number, stepsUsed:number, stepsLeft:number}}
 */
export function readComputerLeaseState({ root = '', now = Date.now(), pid = process.pid } = {}) {
  const at = Math.round(Number(now) || Date.now());
  const empty = { valid: false, code: 'PET_COMPUTER_NO_LEASE', reason: 'no-lease', lease: null, remainingMs: 0, idleRemainingMs: 0, taskRemainingMs: 0, stepsUsed: 0, stepsLeft: 0, readOnlyOperations: 0 };
  const lease = readComputerLeaseRaw(root);
  if (!lease) return empty;
  const key = readComputerLeaseKey(root);
  if (!key || !verifyLease(key, lease)) return { ...empty, code: 'PET_COMPUTER_LEASE_INVALID', reason: 'bad-signature', lease };
  const host = readHostInfo(root, key);
  if (!host || String(host.bootId) !== String(lease.bootId)) return { ...empty, code: 'PET_COMPUTER_LEASE_INVALID', reason: 'stale-host', lease };
  if (Math.round(Number(lease.hostPid) || 0) !== Math.round(Number(pid) || 0)) return { ...empty, code: 'PET_COMPUTER_LEASE_INVALID', reason: 'stale-host', lease };
  const expiresAt = Math.round(Number(lease.expiresAt) || 0);
  const idleMs = Math.max(1000, Math.round(Number(lease.idleMs) || 0));
  const activity = readComputerActivity(root);
  const lastActivityAt = Math.max(Math.round(Number(lease.lastActivityAt) || 0), activity && activity.leaseId === lease.leaseId ? activity.at : 0);
  const idleDeadline = lastActivityAt + idleMs;
  const taskMs = Math.max(1000, Math.round(Number(lease.taskMs) || 0));
  const taskStartedAt = Math.round(Number(lease.taskStartedAt) || 0);
  const taskDeadline = taskStartedAt > 0 ? taskStartedAt + taskMs : 0;
  const stepsUsed = Math.max(0, Math.round(Number(lease.operations) || 0));
  const stepsLeft = Math.max(0, Math.round(Number(lease.maxSteps) || 0) - stepsUsed);
  const readOnlyOperations = Math.max(0, Math.round(Number(lease.readOnlyOperations) || 0));
  const base = {
    valid: false, lease, remainingMs: Math.max(0, expiresAt - at), idleRemainingMs: Math.max(0, idleDeadline - at),
    taskRemainingMs: taskDeadline > 0 ? Math.max(0, taskDeadline - at) : 0, stepsUsed, stepsLeft, readOnlyOperations,
  };
  if (at >= expiresAt) return { ...base, code: 'PET_COMPUTER_LEASE_EXPIRED', reason: 'expired' };
  if (at >= idleDeadline) return { ...base, code: 'PET_COMPUTER_LEASE_IDLE', reason: 'idle' };
  return { ...base, valid: true, code: '', reason: '', lease };
}

// ── 审计 ────────────────────────────────────────────────────────────────────

/** 追加一条脱敏审计（只有 at/event/actionKind/result）。返回是否写入。 */
export function appendComputerAudit(record, { root = '' } = {}) {
  const clean = sanitizeComputerAuditRecord(record);
  if (!clean) return false;
  const file = computerPaths(root).audit;
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(clean)}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** 读最近审计行（测试/诊断；只读）。
 * @test-only P79-S6：读取接缝，4 个桌宠/电脑租约测试用它断言审计事件；保留。 */
export function readComputerAudit({ root = '', limit = 50 } = {}) {
  const file = computerPaths(root).audit;
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-Math.max(1, Math.min(500, Number(limit) || 50))).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}
