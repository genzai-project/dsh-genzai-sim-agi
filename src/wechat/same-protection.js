/**
 * @file src/wechat/same-protection.js
 * @role P77-S5：微信群「同类保护」纯逻辑层（默认关闭；无 fs/网络/定时器/随机数）。
 * @exports DEFAULT_WECHAT_FISH_GUARD, WECHAT_SAME_PROTECTION_REASONS, normalizeWechatFishGuard,
 *          normalizeWechatName, isSameKindName, classifyWechatSender, assessWechatSameKind,
 *          cooldownActive, triggerCooldown, appendWechatFishGuardTrigger, sanitizeWechatFishGuardRecord,
 *          maskWechatGroupId, sameProtectionReasonText, sameProtectionConfigSummary,
 *          viewWechatSameProtection, wechatLocalDayKey
 * @note 只在「名单通过 + 群聊 + 自动参与/自由插话」路径上由运行时调用；不改名单/触发语义。
 *       不猜身份：只看运行时已有 senderId / senderName / 群 / 时间；senderId 缺失的消息不计数、不豁免整群。
 *       触发记录只留人数/条数/原因/时间/保护截止：不存消息正文、不存昵称列表、不存完整 wxid/群 id。
 */
import { normalizeFishName, matchesFishName, containsFishKeyword } from '../fish-name.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 微信同类保护出厂默认值（冻结；唯一真源，UI 默认值经 /config/defaults 读取）。 */
export const DEFAULT_WECHAT_FISH_GUARD = deepFreeze({
  enabled: false,
  windowMs: 10 * 60 * 1000,
  cooldownMs: 10 * 60 * 1000,
  maxSameSenders: 3,
  maxSameMessages: 8,
  maxSameRatio: 0.6,
  minSample: 8,
  singleSameMaxConsecutive: 5,
  maxConsecutiveSame: 5,
  namePrefixes: [],
  nameContains: ['肥鱼'],
  nameSuffixes: ['肥鱼', 'fish', '鱼'],
  groupNameContains: ['肥鱼', 'fish'],
  groupNestMaxSameSenders: 2,
  sameIds: [],
  exemptIds: [],
  exemptNames: [],
  // 本版固定放行直接找 ta 的路径，不允许关成拦；字段保留做兼容/展示。
  bypassDirectAddress: true,
  blockWakes: true,
});

/** 触发原因码（固定）。 */
export const WECHAT_SAME_PROTECTION_REASONS = Object.freeze([
  'same-count', 'same-streak', 'same-streak-single', 'same-ratio', 'cooldown',
]);

const MAX_LOG_PER_GROUP = 30;
const NON_TEXT_KINDS = new Set(['poke', 'system', 'event', 'recall', 'typing', 'read_receipt', 'friend_request']);

function toBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}
function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function clampNumber(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function splitList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return value.split(/[\s,，;；\r\n]+/);
  if (typeof value === 'number') return [value];
  return [];
}
function cleanKeywords(value, fallback, max = 50) {
  if (value === undefined) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const raw of splitList(value)) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const text = String(raw).trim();
    const key = normalizeFishName(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}
function cleanIds(value, max = 200) {
  const out = [];
  const seen = new Set();
  for (const raw of splitList(value)) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const id = String(raw).trim().slice(0, 128);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}
function cleanNames(value, max = 200) {
  const out = [];
  const seen = new Set();
  for (const raw of splitList(value)) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const name = String(raw).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80);
    const key = normalizeFishName(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 归一 `wechat.fishGuard`。布尔只认真布尔；数字夹到契约区间；名单去重限量；未知键保留在返回值里（不落未知键清洗）。
 */
export function normalizeWechatFishGuard(raw = {}) {
  const D = DEFAULT_WECHAT_FISH_GUARD;
  const src = isPlain(raw) ? raw : {};
  return {
    ...src,
    enabled: toBool(src.enabled, D.enabled),
    windowMs: clampInt(src.windowMs, D.windowMs, 60_000, 86_400_000),
    // 契约：不强制 cooldownMs ≥ windowMs，按值用。
    cooldownMs: clampInt(src.cooldownMs, D.cooldownMs, 60_000, 86_400_000),
    maxSameSenders: clampInt(src.maxSameSenders, D.maxSameSenders, 2, 20),
    maxSameMessages: clampInt(src.maxSameMessages, D.maxSameMessages, 2, 100),
    maxSameRatio: clampNumber(src.maxSameRatio, D.maxSameRatio, 0, 1),
    minSample: clampInt(src.minSample, D.minSample, 2, 200),
    singleSameMaxConsecutive: clampInt(src.singleSameMaxConsecutive, D.singleSameMaxConsecutive, 2, 50),
    maxConsecutiveSame: clampInt(src.maxConsecutiveSame, D.maxConsecutiveSame, 2, 30),
    namePrefixes: cleanKeywords(src.namePrefixes, D.namePrefixes, 50),
    nameContains: cleanKeywords(src.nameContains, D.nameContains, 50),
    nameSuffixes: cleanKeywords(src.nameSuffixes, D.nameSuffixes, 50),
    groupNameContains: cleanKeywords(src.groupNameContains, D.groupNameContains, 50),
    groupNestMaxSameSenders: clampInt(src.groupNestMaxSameSenders, D.groupNestMaxSameSenders, 2, 20),
    sameIds: cleanIds(src.sameIds, 200),
    exemptIds: cleanIds(src.exemptIds, 200),
    exemptNames: cleanNames(src.exemptNames, 200),
    bypassDirectAddress: true,
    blockWakes: toBool(src.blockWakes, D.blockWakes),
  };
}

/** 与 QQ `normalizeName` 同口径（共享实现 `src/fish-name.js`）。 */
export function normalizeWechatName(value) {
  return normalizeFishName(value);
}

function sameKindNameNormalized(name, cfg) {
  const n = normalizeFishName(name);
  if (!n) return false;
  if (cfg.exemptNames.some((x) => normalizeFishName(x) === n)) return false;
  return matchesFishName(name, cfg);
}

/** 昵称是否同类（前缀/包含/结尾任一；豁免昵称优先）。 */
export function isSameKindName(name, cfg = DEFAULT_WECHAT_FISH_GUARD) {
  return sameKindNameNormalized(name, normalizeWechatFishGuard(cfg));
}

function countable(msg) {
  if (!isPlain(msg)) return false;
  if (msg.isSelf === true || msg.fromSelf === true) return false;
  if (msg.isEvent === true) return false;
  const kind = String(msg.kind ?? '').trim().toLowerCase();
  if (kind && NON_TEXT_KINDS.has(kind)) return false;
  return true;
}

/**
 * 判定一条消息的发送者是不是「同类」：self → false；豁免 → false；显式 sameIds → true；否则 senderId 非空且昵称命中。
 * 不猜身份：senderId 为空/缺失一律 false（即使昵称命中也不计数、不豁免整群）。
 */
export function classifyWechatSender(msg, cfg = DEFAULT_WECHAT_FISH_GUARD, selfId = '') {
  if (!countable(msg)) return false;
  const c = normalizeWechatFishGuard(cfg);
  const uid = String(msg.senderId ?? '').trim();
  const self = String(selfId ?? '').trim();
  if (msg.isSelf === true || msg.fromSelf === true || (self && uid && uid === self)) return false;
  if (uid && c.exemptIds.includes(uid)) return false;
  const rawName = String(msg.senderName ?? '').trim();
  const n = normalizeFishName(rawName);
  if (n && c.exemptNames.some((x) => normalizeFishName(x) === n)) return false;
  if (uid && c.sameIds.includes(uid)) return true;
  if (!uid) return false;
  return matchesFishName(rawName, c);
}

function messageTime(msg) {
  const value = Number(msg && (msg.time ?? msg.timestamp));
  return Number.isFinite(value) ? value : 0;
}

function messageGroup(msg) {
  if (!isPlain(msg)) return '';
  return String(msg.groupId ?? msg.chatId ?? msg.chatKey ?? '').trim();
}

/**
 * 统计一个微信群里最近窗口的同类密度（纯函数，只读）。
 * @param {Array<object>} messages 同群/带群标记的历史记录（只需要 senderId/senderName/timestamp/time/kind/isSelf）
 * @param {{now?:number,cfg?:object,groupName?:string,groupId?:string}} opts
 */
export function assessWechatSameKind(messages, { now = Date.now(), cfg = DEFAULT_WECHAT_FISH_GUARD, groupName = '', groupId = '' } = {}) {
  const c = normalizeWechatFishGuard(cfg);
  const base = {
    enabled: c.enabled,
    blocked: false,
    reason: '',
    sameSenders: 0,
    sameMessages: 0,
    totalMessages: 0,
    ratio: 0,
    consecutiveSame: 0,
    consecutiveSameSenders: 0,
    groupIsNest: false,
    effectiveMaxSameSenders: c.maxSameSenders,
    windowMs: c.windowMs,
    namesPreview: [],
  };
  if (!c.enabled) return base;
  const t = Number(now);
  const nowMs = Number.isFinite(t) ? t : Date.now();
  const cutoff = nowMs - c.windowMs;
  const targetGroup = String(groupId ?? '').trim();
  const all = (Array.isArray(messages) ? messages : []).filter((m) => {
    if (!countable(m)) return false;
    const at = messageTime(m);
    if (!(at > cutoff)) return false;
    if (targetGroup) {
      const g = messageGroup(m);
      if (g && g !== targetGroup) return false;
    }
    return true;
  });
  const groupIsNest = containsFishKeyword(groupName, c.groupNameContains);
  const effectiveMaxSameSenders = groupIsNest ? Math.min(c.maxSameSenders, c.groupNestMaxSameSenders) : c.maxSameSenders;

  const sameList = all.filter((m) => classifyWechatSender(m, c));
  const sameSendersSet = new Set(sameList.map((m) => `id:${String(m.senderId ?? '').trim()}`));
  const sameSenders = [...sameSendersSet].filter((x) => x !== 'id:').length;
  const totalMessages = all.length;
  const sameMessages = sameList.length;
  const ratio = totalMessages > 0 ? sameMessages / totalMessages : 0;
  const namesPreview = [];
  const seenNames = new Set();
  for (const m of sameList) {
    const name = String(m.senderName ?? '').trim();
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);
    namesPreview.push(name);
    if (namesPreview.length >= 10) break;
  }
  // 从最新一条往前数连续同类；中间有任何非同类/非自身消息就断开（非文本事件已被过滤，不参与也不打断）。
  let consecutiveSame = 0;
  const streakSenders = new Set();
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const m = all[i];
    if (classifyWechatSender(m, c)) {
      consecutiveSame += 1;
      streakSenders.add(String(m.senderId ?? '').trim());
    } else break;
  }
  let reason = '';
  if (sameSenders >= effectiveMaxSameSenders) reason = 'same-count';
  else if (consecutiveSame >= c.maxConsecutiveSame && streakSenders.size >= 2) reason = 'same-streak';
  else if (consecutiveSame >= c.singleSameMaxConsecutive) reason = 'same-streak-single';
  else if (totalMessages >= c.minSample && sameMessages >= c.maxSameMessages && ratio >= c.maxSameRatio && sameSenders >= 2) reason = 'same-ratio';
  return {
    ...base,
    blocked: Boolean(reason),
    reason,
    sameSenders,
    sameMessages,
    totalMessages,
    ratio,
    consecutiveSame,
    consecutiveSameSenders: streakSenders.size,
    groupIsNest,
    effectiveMaxSameSenders,
    namesPreview,
  };
}

/** 冷却是否仍在生效：until > now 才有效，到期自动失效。 */
export function cooldownActive(until, now = Date.now()) {
  const u = Number(until);
  const t = Number(now);
  return Number.isFinite(u) && Number.isFinite(t) && u > t;
}

/** 新触发的保护截止 = max(现 until, now + cooldownMs)。 */
export function triggerCooldown(until, now = Date.now(), cooldownMs = DEFAULT_WECHAT_FISH_GUARD.cooldownMs) {
  const prev = Number(until);
  const t = Number(now);
  const ms = Number(cooldownMs);
  if (!Number.isFinite(t) || !Number.isFinite(ms)) return Number.isFinite(prev) ? prev : 0;
  return Math.max(Number.isFinite(prev) ? prev : 0, t + Math.max(0, ms));
}

/** 群 id → 稳定短标签（FNV-1a 32bit）；不保留原始 id/wxid。 */
export function maskWechatGroupId(groupId) {
  const text = String(groupId ?? '').trim();
  if (!text) return '';
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `g-${h.toString(16).padStart(8, '0')}`;
}

/** 去掉群名里可能混入的 wxid / chatroom id（记录可展示群名，但不露完整账号/群号）。 */
export function redactWechatLabel(value, max = 40) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/wxid_[A-Za-z0-9_-]+/gi, 'wxid_***')
    .replace(/[A-Za-z0-9_-]+@chatroom/gi, '[群]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function intOf(value, max = 1_000_000) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, Math.round(n));
}

/** 触发记录白名单清洗：只保留契约字段；任何原始 id/未知键/正文都被丢弃。 */
export function sanitizeWechatFishGuardRecord(raw) {
  if (!isPlain(raw)) return null;
  const reason = WECHAT_SAME_PROTECTION_REASONS.includes(String(raw.reason ?? '')) ? String(raw.reason) : '';
  const maskedRaw = String(raw.groupId ?? '');
  const groupId = /^g-[0-9a-f]{8}$/.test(maskedRaw)
    ? maskedRaw
    : (/^[0-9a-f]{8}$/.test(maskedRaw) ? `g-${maskedRaw}` : maskWechatGroupId(maskedRaw));
  const ratio = Number(raw.sameRatio);
  return {
    at: intOf(raw.at, 9_999_999_999_999),
    groupId,
    groupName: redactWechatLabel(raw.groupName, 40),
    reason,
    sameSenders: intOf(raw.sameSenders),
    sameMessages: intOf(raw.sameMessages),
    totalMessages: intOf(raw.totalMessages),
    sameRatio: Number.isFinite(ratio) ? Math.min(1, Math.max(0, Math.round(ratio * 10000) / 10000)) : 0,
    consecutiveSame: intOf(raw.consecutiveSame),
    until: intOf(raw.until, 9_999_999_999_999),
  };
}

/**
 * 追加一条触发记录（纯函数，修改并返回传入的每群状态对象 `{until, log}`）。
 * 每群最多 30 条（保留最新）；只在新一轮触发时调用（冷却期内由运行时保持，不刷屏）。
 */
export function appendWechatFishGuardTrigger(state, { groupId = '', groupName = '', until = 0, now = Date.now(), assessment = {} } = {}) {
  if (!isPlain(state)) return state;
  if (!Array.isArray(state.log)) state.log = [];
  const reason = WECHAT_SAME_PROTECTION_REASONS.includes(String(assessment?.reason ?? ''))
    ? String(assessment.reason) : 'same-count';
  const record = sanitizeWechatFishGuardRecord({
    at: now,
    groupId: maskWechatGroupId(groupId),
    groupName,
    reason,
    sameSenders: assessment?.sameSenders,
    sameMessages: assessment?.sameMessages,
    totalMessages: assessment?.totalMessages,
    sameRatio: assessment?.ratio ?? assessment?.sameRatio,
    consecutiveSame: assessment?.consecutiveSame,
    until,
  });
  if (record) state.log.push(record);
  if (state.log.length > MAX_LOG_PER_GROUP) state.log.splice(0, state.log.length - MAX_LOG_PER_GROUP);
  const prevUntil = Number(state.until) || 0;
  const nextUntil = Number(until) || 0;
  state.until = Math.max(prevUntil, nextUntil);
  return state;
}

/** 纯日志数组归一（给运行态 normalize 用）：最多 30 条，全部白名单清洗。 */
export function normalizeWechatFishGuardLog(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const clean = sanitizeWechatFishGuardRecord(item);
    if (clean) out.push(clean);
  }
  return out.slice(-MAX_LOG_PER_GROUP);
}

/**
 * 归一运行时持久化的同类保护状态（每群键 → {until, log}）；不是对象返回 null。
 * 键只接受脱敏短标签 `g-xxxxxxxx`（或旧式完整微信会话 key：读入时立刻改写成短标签，不保留原文）。
 */
export function normalizeWechatSameProtectionState(raw) {
  if (!isPlain(raw) || !isPlain(raw.groups)) return null;
  const groups = {};
  for (const [key, value] of Object.entries(raw.groups)) {
    const maskedKey = /^g-[0-9a-f]{8}$/.test(key) ? key
      : (/^wechat:[^:]+:group:[^:]+$/.test(key) ? maskWechatGroupId(key) : '');
    if (!maskedKey || !isPlain(value)) continue;
    const until = Number(value.until);
    const log = normalizeWechatFishGuardLog(value.log);
    if (!(Number.isFinite(until) && until > 0) && !log.length) continue;
    const prev = groups[maskedKey];
    groups[maskedKey] = {
      until: Math.max(Number.isFinite(until) && until > 0 ? until : 0, prev?.until || 0),
      log: normalizeWechatFishGuardLog([...(prev?.log || []), ...log]),
    };
  }
  return { groups };
}

/** 原因码 → 中文说明（页面/只读接口共用，不暴露内部 key 给用户）。 */
export function sameProtectionReasonText(reason) {
  switch (String(reason || '')) {
    case 'same-count': return '不同同类账号太多';
    case 'same-streak': return '连续同类消息';
    case 'same-streak-single': return '同一同类账号连发';
    case 'same-ratio': return '同类消息占比过高';
    case 'cooldown': return '保护冷却中';
    default: return '触发保护';
  }
}

/** 配置摘要（供只读页面）：只给阈值/词表/名单条数，不给 sameIds/exemptIds/exemptNames 的原始值。 */
export function sameProtectionConfigSummary(rawCfg = DEFAULT_WECHAT_FISH_GUARD) {
  const c = normalizeWechatFishGuard(rawCfg);
  return {
    enabled: c.enabled,
    windowMs: c.windowMs,
    cooldownMs: c.cooldownMs,
    maxSameSenders: c.maxSameSenders,
    maxSameMessages: c.maxSameMessages,
    maxSameRatio: c.maxSameRatio,
    minSample: c.minSample,
    singleSameMaxConsecutive: c.singleSameMaxConsecutive,
    maxConsecutiveSame: c.maxConsecutiveSame,
    namePrefixes: [...c.namePrefixes],
    nameContains: [...c.nameContains],
    nameSuffixes: [...c.nameSuffixes],
    groupNameContains: [...c.groupNameContains],
    groupNestMaxSameSenders: c.groupNestMaxSameSenders,
    sameIdCount: c.sameIds.length,
    exemptIdCount: c.exemptIds.length,
    exemptNameCount: c.exemptNames.length,
    bypassDirectAddress: true,
    blockWakes: c.blockWakes,
  };
}

/** 本地自然日 key（YYYY-MM-DD）；时区非法时退回本机时区。 */
export function wechatLocalDayKey(ms, timeZone = 'Asia/Shanghai') {
  const date = new Date(Number(ms) || 0);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: String(timeZone || 'Asia/Shanghai'), year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value || '';
    const m = parts.find((p) => p.type === 'month')?.value || '';
    const d = parts.find((p) => p.type === 'day')?.value || '';
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {}
  try { return date.toLocaleDateString('sv-SE'); } catch { return ''; }
}

/**
 * 只读视图（挂到 /api/wechat/overview 的 sameProtection）：
 * {enabled, activeGroups:[{group,until}], todayCount, records:[≤30 脱敏记录], config:摘要, generatedAt}
 */
export function viewWechatSameProtection(state, { cfg = DEFAULT_WECHAT_FISH_GUARD, now = Date.now(), timeZone = 'Asia/Shanghai' } = {}) {
  const c = normalizeWechatFishGuard(cfg);
  const normalized = normalizeWechatSameProtectionState(state) || { groups: {} };
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const activeGroups = [];
  const allRecords = [];
  for (const [key, group] of Object.entries(normalized.groups)) {
    const label = /^g-[0-9a-f]{8}$/.test(key) ? key : maskWechatGroupId(key);
    if (c.enabled && group.until > t) activeGroups.push({ group: label, until: group.until });
    for (const rec of group.log) {
      allRecords.push({
        ...rec,
        active: c.enabled && rec.until > t,
        reasonText: sameProtectionReasonText(rec.reason),
      });
    }
  }
  activeGroups.sort((a, b) => b.until - a.until);
  allRecords.sort((a, b) => b.at - a.at);
  const today = wechatLocalDayKey(t, timeZone);
  const todayCount = allRecords.filter((r) => r.at > 0 && wechatLocalDayKey(r.at, timeZone) === today).length;
  return {
    enabled: c.enabled,
    activeGroups,
    todayCount,
    records: allRecords.slice(0, MAX_LOG_PER_GROUP),
    config: sameProtectionConfigSummary(c),
    generatedAt: t,
  };
}
