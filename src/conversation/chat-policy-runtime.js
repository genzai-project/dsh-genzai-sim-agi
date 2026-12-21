/**
 * @file src/conversation/chat-policy-runtime.js
 * @role P74-S6 R17/R18 群聊策略持久化与运行时适配：<角色>/subsystems/chat-policies.json（原子写、写前备份、损坏安全默认）、
 *       逐平台运行态 chat-policy-state-<platform>.json、入站/定时判定/S8 稳定数据接口。
 * @exports chatPoliciesPath, chatPolicyStatePath, readChatPolicies, writeChatPolicies, readChatPolicyState, writeChatPolicyState,
 *          createChatPolicyRuntime
 * @note 写入口只给主人控制面（HTTP 路由/手机加密 actionHandler 调 setPolicy/deletePolicy）；角色侧只读 getPolicy/listPolicies。
 *       不写真实 data；不直接改旧 config；读盘容忍损坏（返回默认 called + 空暗号），下一次写入前先备份旧文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CHAT_POLICY_VERSION, birthChatPolicy, normalizeChatPolicy, parsePolicyKey, validateChatPolicyPatch,
  applyPolicyMessage, evaluatePolicyTick, evaluateProactive, ackProactive, normalizeGroupPolicyState, birthGroupPolicyState,
  localDayKey,
} from '../role-runtime/chat-policy.js';

const BACKUP_KEEP = 10;
const STATE_VERSION = 1;
const PLATFORMS = new Set(['qq', 'wechat', 'mobile']);

export function chatPoliciesPath(charDir) { return path.join(String(charDir || ''), 'subsystems', 'chat-policies.json'); }
export function chatPolicyStatePath(charDir, platform = 'qq') {
  const p = PLATFORMS.has(String(platform)) ? String(platform) : 'qq';
  return path.join(String(charDir || ''), 'subsystems', `chat-policy-state-${p}.json`);
}

function writeAtomic(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    let lastError;
    for (let i = 0; i < 5; i += 1) {
      try { fs.renameSync(tmp, target); return; } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1)); } catch {}
      }
    }
    throw lastError || new Error('rename failed');
  } finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
}

function backupFile(charDir, file, prefix, now) {
  try {
    if (!fs.existsSync(file)) return '';
    const dir = path.join(String(charDir), 'backups', 'chat-policies');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(Number(now) || Date.now()).toISOString().replace(/[:.]/g, '-');
    const dest = path.join(dir, `${prefix}-${stamp}-${Math.random().toString(36).slice(2, 6)}.json`);
    fs.copyFileSync(file, dest);
    try {
      const entries = fs.readdirSync(dir).filter((n) => n.startsWith(`${prefix}-`) && n.endsWith('.json')).sort();
      for (const old of entries.slice(0, Math.max(0, entries.length - BACKUP_KEEP))) {
        try { fs.rmSync(path.join(dir, old), { force: true }); } catch {}
      }
    } catch {}
    return dest;
  } catch { return ''; }
}

function readJson(file) {
  try {
    if (!fs.existsSync(file)) return { exists: false, corrupt: false, value: null };
    const raw = fs.readFileSync(file, 'utf8');
    try { return { exists: true, corrupt: false, value: JSON.parse(raw), raw }; } catch { return { exists: true, corrupt: true, value: null, raw }; }
  } catch { return { exists: false, corrupt: false, value: null }; }
}

function normalizeDoc(raw) {
  const out = { version: CHAT_POLICY_VERSION, updatedAt: 0, policies: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0;
  const src = raw.policies && typeof raw.policies === 'object' && !Array.isArray(raw.policies) ? raw.policies : {};
  for (const [key, value] of Object.entries(src)) {
    if (!parsePolicyKey(key)) continue; // 私聊/非法 key 永不进入群策略
    out.policies[key] = normalizeChatPolicy(value);
  }
  return out;
}

/** 读策略文件：缺失/损坏 → 空策略（默认 called、空暗号）；不写盘。 */
export function readChatPolicies(charDir) {
  const file = chatPoliciesPath(charDir);
  const read = readJson(file);
  if (!read.exists) return { exists: false, corrupt: false, doc: normalizeDoc(null), path: file };
  if (read.corrupt) return { exists: true, corrupt: true, doc: normalizeDoc(null), path: file };
  return { exists: true, corrupt: false, doc: normalizeDoc(read.value), path: file };
}

/** 原子写策略文件；写前把旧文件备份到 <角色>/backups/chat-policies/（保留 10 份）。 */
export function writeChatPolicies(charDir, doc, { now = Date.now() } = {}) {
  const file = chatPoliciesPath(charDir);
  const clean = normalizeDoc({ ...doc, version: CHAT_POLICY_VERSION, updatedAt: Number(now) || Date.now() });
  const backup = backupFile(charDir, file, 'chat-policies', now);
  writeAtomic(file, JSON.stringify(clean, null, 2) + '\n');
  return { ok: true, path: file, backup, doc: clean };
}

export function readChatPolicyState(charDir, platform = 'qq') {
  const file = chatPolicyStatePath(charDir, platform);
  const read = readJson(file);
  const groups = {};
  if (read.exists && !read.corrupt && read.value && typeof read.value === 'object' && read.value.groups && typeof read.value.groups === 'object') {
    for (const [key, st] of Object.entries(read.value.groups)) if (parsePolicyKey(key)) groups[key] = normalizeGroupPolicyState(st);
  }
  return { exists: read.exists, corrupt: read.corrupt, path: file, data: { version: STATE_VERSION, updatedAt: Number(read.value?.updatedAt) || 0, groups } };
}

export function writeChatPolicyState(charDir, platform, data, { now = Date.now() } = {}) {
  const file = chatPolicyStatePath(charDir, platform);
  const groups = {};
  for (const [key, st] of Object.entries(data?.groups || {})) if (parsePolicyKey(key)) groups[key] = normalizeGroupPolicyState(st);
  const out = { version: STATE_VERSION, updatedAt: Number(now) || Date.now(), groups };
  const backup = backupFile(charDir, file, `chat-policy-state-${platform}`, now);
  writeAtomic(file, JSON.stringify(out, null, 2) + '\n');
  return { ok: true, path: file, backup, data: out };
}

/**
 * 运行时单例（不加后台定时器；由各适配器在既有 tick / 入站处调用）。
 * @param {{now?:Function, log?:Function, timeZone?:Function|string}} [options]
 */
export function createChatPolicyRuntime(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const zoneOf = typeof options.timeZone === 'function' ? options.timeZone : (() => (typeof options.timeZone === 'string' && options.timeZone ? options.timeZone : 'Asia/Shanghai'));

  function policyDoc(charDir) {
    try { return readChatPolicies(charDir); } catch (error) { log(`[chat-policy] 读取失败：${String(error?.message || error).slice(0, 120)}`); return { exists: false, corrupt: false, doc: normalizeDoc(null) }; }
  }

  /** 只读：返回 {configured, policy|null, corrupt}；未配置时由适配器走旧配置回退（默认 called + 现有 @/引用）。 */
  function getPolicy(charDir, key) {
    const parsed = parsePolicyKey(key);
    if (!parsed) return { ok: false, code: 'POLICY_KEY_INVALID', configured: false, policy: null };
    const read = policyDoc(charDir);
    const stored = read.doc.policies?.[parsed.key];
    if (!stored) return { ok: true, configured: false, policy: null, corrupt: read.corrupt === true, key: parsed.key, platform: parsed.platform };
    return { ok: true, configured: true, policy: normalizeChatPolicy(stored), corrupt: read.corrupt === true, key: parsed.key, platform: parsed.platform };
  }

  /** S8 稳定数据接口：列出某角色的全部逐群策略（只读，不含 token/密钥）。 */
  function listPolicies(charDir) {
    const read = policyDoc(charDir);
    const policies = Object.entries(read.doc.policies || {}).map(([key, policy]) => {
      const parsed = parsePolicyKey(key);
      return { key, platform: parsed?.platform || '', characterId: '', ...policy };
    });
    return { ok: true, exists: read.exists, corrupt: read.corrupt, path: read.path || chatPoliciesPath(charDir), policies, count: policies.length };
  }

  /** 主人写：创建/整体更新（严格校验；写前备份；updatedBy=owner）。 */
  function setPolicy(charDir, key, patch, { updatedBy = 'owner', at = null } = {}) {
    const parsed = parsePolicyKey(key);
    if (!parsed) return { ok: false, code: 'POLICY_KEY_INVALID', error: '只支持群策略 key（group:<群号> / wechat:<账号>:group:<群> / mobile:group:<房间>）', errors: [] };
    const read = policyDoc(charDir);
    const existing = read.doc.policies?.[parsed.key] || null;
    const t = at === null ? Number(now()) : Number(at);
    const v = validateChatPolicyPatch(patch, existing, { now: t, updatedBy: String(updatedBy || 'owner') });
    if (!v.ok) return { ok: false, code: v.code, error: v.errors?.[0]?.message || '策略校验失败', errors: v.errors, policy: existing };
    const next = { ...read.doc, policies: { ...read.doc.policies, [parsed.key]: v.policy } };
    try {
      const w = writeChatPolicies(charDir, next, { now: t });
      return { ok: true, policy: v.policy, key: parsed.key, platform: parsed.platform, backup: w.backup || '', existed: Boolean(existing) };
    } catch (error) {
      return { ok: false, code: 'POLICY_WRITE_FAILED', error: String(error?.message || error).slice(0, 160), errors: [] };
    }
  }
  /** 局部更新：与 setPolicy 同一严格校验（补丁合并到已有策略）。 */
  function updatePolicy(charDir, key, patch, opts = {}) { return setPolicy(charDir, key, patch, opts); }

  function deletePolicy(charDir, key, { at = null } = {}) {
    const parsed = parsePolicyKey(key);
    if (!parsed) return { ok: false, code: 'POLICY_KEY_INVALID', error: '只支持群策略 key', errors: [] };
    const read = policyDoc(charDir);
    if (!read.doc.policies?.[parsed.key]) return { ok: true, removed: false, key: parsed.key };
    const policies = { ...read.doc.policies };
    delete policies[parsed.key];
    try {
      const w = writeChatPolicies(charDir, { ...read.doc, policies }, { now: at === null ? Number(now()) : Number(at) });
      return { ok: true, removed: true, key: parsed.key, backup: w.backup || '' };
    } catch (error) {
      return { ok: false, code: 'POLICY_WRITE_FAILED', error: String(error?.message || error).slice(0, 160) };
    }
  }

  function stateKeyDir(charDir, platform) {
    try { return readChatPolicyState(charDir, platform); } catch { return { data: { version: STATE_VERSION, updatedAt: 0, groups: {} } }; }
  }
  function persistState(charDir, platform, data, at) {
    try { writeChatPolicyState(charDir, platform, data, { now: at || Number(now()) }); return true; } catch (error) { log(`[chat-policy] 状态写入失败：${String(error?.message || error).slice(0, 120)}`); return false; }
  }

  /**
   * 入站判定（适配器在名单/黑名单/自己消息过滤之后调用）。
   * 未配置策略返回 {configured:false}，调用方保留旧触发；已配置时返回判定并持久化运行态。
   */
  function processInbound({ platform = '', charDir = '', key = '', text = '', atMe = false, quotedMe = false, at = null, sleeping = false, busy = false, timeZone = '' } = {}) {
    const got = getPolicy(charDir, key);
    if (!got.ok || !got.configured) return { ok: true, configured: false, key: got.key || key, platform: got.platform || platform };
    const t = at === null ? Number(now()) : Number(at);
    const p = got.platform || platform || 'qq';
    const stateBox = stateKeyDir(charDir, p);
    const data = stateBox.data;
    const prev = data.groups[got.key] || birthGroupPolicyState();
    const zone = timeZone || zoneOf(charDir, got.key);
    const decision = applyPolicyMessage({ policy: got.policy, state: prev, input: { text, atMe, quotedMe }, at: t, dayKey: localDayKey(t, zone), sleeping: sleeping === true, busy: busy === true, timeZone: zone });
    data.groups[got.key] = decision.state;
    if (decision.wake || decision.state !== prev) persistState(charDir, p, data, t);
    return { ok: true, configured: true, key: got.key, platform: p, policy: got.policy, ...decision };
  }

  /**
   * 定时拍（由各适配器既有 tick 调用）：推进已配置群的 online 批次到期与主动开话题候选。
   * onWake({key, reason:'online_batch'|'proactive', eventId, platform, policy}) 返回真值（或 Promise resolve 真值）
   * 表示已安全入队/排唤醒；P75-R4（D5-BP74-03）：await 它，只有真正受理成功才确认批次/主动候选，
   * resolve(false)/reject/同步 throw 都不扣次、保留 pending/eventId 供下一拍重试。
   * busyOf(key) 为真（已有 wake/turn/等待/lease）时不叫醒；睡眠/安静/冻结/预算不足/额度/冷却均在此拦。
   */
  async function tickOnce({ platform = 'qq', charDir = '', keys = [], at = null, sleeping = false, quiet = false, frozen = false, budgetOk = true, busyOf = () => false, onWake = null, timeZone = '' } = {}) {
    if (!charDir || typeof onWake !== 'function') return { ok: true, woke: [], skipped: 0 };
    const p = PLATFORMS.has(String(platform)) ? String(platform) : 'qq';
    const t = at === null ? Number(now()) : Number(at);
    const zone = timeZone || zoneOf(charDir, p);
    const day = localDayKey(t, zone);
    const box = stateKeyDir(charDir, p);
    const data = box.data;
    const allKeys = new Set([...keys, ...Object.keys(data.groups || {})]);
    const woke = []; let skipped = 0; let dirty = false;
    for (const rawKey of allKeys) {
      const parsed = parsePolicyKey(rawKey);
      if (!parsed) continue;
      const key = parsed.key;
      const got = getPolicy(charDir, key);
      if (!got.ok || !got.configured) {
        if (data.groups[key]) { delete data.groups[key]; dirty = true; }
        continue;
      }
      const prev = data.groups[key] || birthGroupPolicyState();
      let busy = false;
      try { busy = busyOf(key) === true; } catch { busy = true; }
      // 1) online 批次到期（安静时段/总闸冻结/睡眠都不叫醒；pending 保留，结束后补一次）
      const gateClosed = sleeping === true || quiet === true || frozen === true;
      const batch = evaluatePolicyTick({ policy: got.policy, state: prev, at: t, dayKey: day, sleeping: gateClosed, busy, timeZone: zone });
      if (batch.wake) {
        const ok = await acceptedOnWake(onWake, { key, reason: batch.reason || 'online_batch', eventId: '', platform: p, policy: got.policy });
        if (ok) { data.groups[key] = batch.state; dirty = true; woke.push({ key, reason: batch.reason || 'online_batch' }); continue; }
        skipped += 1; // 入队失败：保留 prev（pending/额度不丢）
        continue;
      }
      if (batch.state !== prev) { data.groups[key] = batch.state; dirty = true; } // 跨日重置/无待处理保持
      const cur = data.groups[key] || prev;
      // 2) 主动开话题（候选事件；她可决定不说；拒绝/不说计一次尝试）
      const pro = evaluateProactive({ policy: got.policy, key, state: cur, at: t, dayKey: day, sleeping: sleeping === true, quiet, frozen, busy, budgetOk, timeZone: zone });
      if ((pro.due || pro.resume) && !pro.limited) {
        const ok = await acceptedOnWake(onWake, { key, reason: 'proactive', eventId: pro.eventId, platform: p, policy: got.policy });
        if (ok) { data.groups[key] = ackProactive(pro.state, pro.eventId, key, day); dirty = true; woke.push({ key, reason: 'proactive', eventId: pro.eventId }); }
        else skipped += 1; // 未入队：保留 pendingEventId（下次同一 eventId 重试，不重复计次）
      } else if (pro.due || pro.resume || pro.limited) {
        skipped += 1;
      }
    }
    if (dirty) persistState(charDir, p, data, t);
    return { ok: true, at: t, woke, skipped };
  }

  /** 同步真值/异步 resolve 真值都算受理；false、Promise reject、同步 throw 都算未受理。 */
  async function acceptedOnWake(fn, payload) {
    try { return Boolean(await fn(payload)); } catch { return false; }
  }

  // 同一 runtime 的 tick 串行：异步 onWake 尚未受理完成时，下一拍等它结束后再读状态，
  // 防止并发拍拿同一份旧 state 重复触发同一候选/重复扣次。
  let tickChain = Promise.resolve();
  function tick(args = {}) {
    const run = tickChain.then(() => tickOnce(args));
    tickChain = run.then(() => undefined, () => undefined);
    return run;
  }

  function markProactiveDelivered({ charDir = '', platform = 'qq', key = '', eventId = '', at = null } = {}) {
    const parsed = parsePolicyKey(key);
    if (!parsed || !charDir) return { ok: false, code: 'POLICY_KEY_INVALID' };
    const box = stateKeyDir(charDir, platform);
    const data = box.data;
    const cur = data.groups[parsed.key];
    if (!cur) return { ok: false, code: 'POLICY_NO_STATE' };
    data.groups[parsed.key] = ackProactive(cur, eventId, parsed.key);
    persistState(charDir, platform, data, at === null ? Number(now()) : Number(at));
    return { ok: true };
  }

  return {
    now, getPolicy, listPolicies, setPolicy, updatePolicy, deletePolicy, processInbound, tick, markProactiveDelivered,
    getState: (charDir, platform = 'qq') => stateKeyDir(charDir, platform),
    setState: (charDir, platform, data, at = null) => { const box = stateKeyDir(charDir, platform); const merged = { version: STATE_VERSION, updatedAt: Number(now()), groups: { ...box.data.groups, ...(data?.groups || {}) } }; persistState(charDir, platform, merged, at); return { ok: true, data: merged }; },
    _birthChatPolicy: birthChatPolicy,
  };
}
