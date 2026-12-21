/**
 * @file src/role-runtime/chat-policy.js
 * @role P74-S6 R17 群聊策略纯真源：key 解析、字段归一/严格校验、旧配置迁移提案、主人暗号/别名归一匹配、
 *       called/online 批处理与主动开话题调度纯状态推进。
 * @exports CHAT_POLICY_VERSION, CHAT_POLICY_MODES, CHAT_POLICY_DEFAULTS, CHAT_POLICY_LIMITS,
 *          qqGroupPolicyKey, wechatGroupPolicyKey, mobileGroupPolicyKey, parsePolicyKey, isGroupPolicyKey,
 *          normalizeMatchText, normalizeChatPolicyToken, findPolicyTokenMatch, matchPolicyMessage,
 *          birthChatPolicy, normalizeChatPolicy, validateChatPolicyPatch, migrateLegacyChatPolicy,
 *          birthGroupPolicyState, normalizeGroupPolicyState, applyPolicyMessage, evaluatePolicyTick,
 *          evaluateProactive, ackProactive, localDayKey, localMinuteOfDay
 * @note 纯数据/纯函数：无 fs、无网络、无定时器、无真实时钟；时间/时区均由调用方传入。
 *       策略存储见 src/conversation/chat-policy-runtime.js（仅主人控制面可写）。
 */
export const CHAT_POLICY_VERSION = 1;
export const CHAT_POLICY_MODES = Object.freeze(['called', 'online']);

export const CHAT_POLICY_LIMITS = Object.freeze({
  aliasesMax: 16,
  codewordsMax: 16,
  tokenMinChars: 2,
  tokenMaxChars: 32,
  windowsMax: 8,
  onlineWindowMsMin: 5000,
  onlineWindowMsMax: 600000,
  onlineAfterMessagesMin: 1,
  onlineAfterMessagesMax: 500,
  onlineCooldownMsMin: 0,
  onlineCooldownMsMax: 3600000,
  onlineDailyMaxMax: 1000,
  proactiveDailyMaxMin: 1,
  proactiveDailyMaxMax: 50,
  proactiveCooldownMsMin: 60000,
  proactiveCooldownMsMax: 86400000,
  pendingMax: 5000,
  firedIdsMax: 200,
});

export const CHAT_POLICY_DEFAULTS = Object.freeze({
  version: CHAT_POLICY_VERSION,
  mode: 'called',
  aliases: Object.freeze([]),
  codewords: Object.freeze([]),
  online: Object.freeze({ windowMs: 45000, afterMessages: 10, cooldownMs: 15000, dailyMax: null }),
  proactive: Object.freeze({ enabled: false, windows: Object.freeze([]), dailyMax: 3, cooldownMs: 1800000 }),
  enabled: true,
  updatedAt: 0,
  updatedBy: '',
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function intInRange(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  if (n < min || n > max) return null;
  return n;
}

// ── 策略 key（平台 + 群；角色由文件所在角色目录隔离，账号写在微信 key 内）────────────────
const MOBILE_RE = /^mobile:group:([A-Za-z0-9_-]{1,64})$/;
const WECHAT_RE = /^wechat:([^:\s]{1,80}):group:([^\s]{1,120})$/;
const QQ_RE = /^(?:qq:)?group:([0-9A-Za-z_-]{1,80})$/;

export function qqGroupPolicyKey(groupId) {
  const id = String(groupId ?? '').trim();
  return QQ_RE.test(`group:${id}`) ? `group:${id}` : '';
}
export function wechatGroupPolicyKey(account, groupId) {
  const accountId = String(account ?? '').trim();
  const id = String(groupId ?? '').trim();
  const key = `wechat:${accountId}:group:${id}`;
  return WECHAT_RE.test(key) ? key : '';
}
export function mobileGroupPolicyKey(roomId) {
  const id = String(roomId ?? '').trim();
  return MOBILE_RE.test(`mobile:group:${id}`) ? `mobile:group:${id}` : '';
}

/** 解析群策略 key；私聊/控制台/非法 key 一律 null（私聊不属于群策略）。 */
export function parsePolicyKey(rawKey) {
  const key = String(rawKey ?? '').trim();
  let m = QQ_RE.exec(key);
  if (m) return { platform: 'qq', key: `group:${m[1]}`, groupId: m[1] };
  m = WECHAT_RE.exec(key);
  if (m) return { platform: 'wechat', key: `wechat:${m[1]}:group:${m[2]}`, account: m[1], groupId: m[2] };
  m = MOBILE_RE.exec(key);
  if (m) return { platform: 'mobile', key: `mobile:group:${m[1]}`, roomId: m[1] };
  return null;
}
export function isGroupPolicyKey(rawKey) {
  return parsePolicyKey(rawKey) !== null;
}

// ── 归一与匹配 ───────────────────────────────────────────────────────────────────────────
/** 匹配归一：NFKC（全半角）、去全部空白/零宽、转小写。 */
export function normalizeMatchText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\s\u200b-\u200d\ufeff]+/g, '')
    .toLowerCase();
}

/** 单个设置的称呼/暗号归一后的展示值；空/控制字符/超长返回 ''。 */
export function normalizeChatPolicyToken(value, maxChars = CHAT_POLICY_LIMITS.tokenMaxChars) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  let s = String(value).normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (Array.from(s).length > maxChars) return '';
  return s;
}

const ASCII_WORD = /[a-z0-9_]/;

function isAsciiWord(ch) {
  return Boolean(ch) && ASCII_WORD.test(ch);
}

/**
 * 在文本里找称呼/暗号命中。归一后匹配；ASCII 字母数字开头/结尾的词要求词边界（避免 ds 命中 words/ADS），
 * 中文等非 ASCII 词按归一文本连续匹配（允许「小鲸鱼在吗」），但不接受空规则/只含 @ 的规则。
 * @returns {{matched:boolean, token:string, kind:'alias'|'codeword', index:number}}
 */
export function findPolicyTokenMatch(text, tokens, kind = 'alias') {
  const hay = normalizeMatchText(text);
  const out = { matched: false, token: '', kind, index: -1 };
  if (!hay) return out;
  const list = Array.isArray(tokens) ? tokens : [];
  for (const raw of list) {
    let needle = normalizeMatchText(raw);
    if (kind === 'alias') while (needle.startsWith('@')) needle = needle.slice(1);
    if (!needle) continue;
    if (Array.from(needle).length < CHAT_POLICY_LIMITS.tokenMinChars) continue;
    let from = 0;
    while (from <= hay.length - needle.length) {
      const idx = hay.indexOf(needle, from);
      if (idx < 0) break;
      const before = idx > 0 ? hay[idx - 1] : '';
      const after = idx + needle.length < hay.length ? hay[idx + needle.length] : '';
      const leftOk = !(isAsciiWord(needle[0]) && isAsciiWord(before));
      const rightOk = !(isAsciiWord(needle[needle.length - 1]) && isAsciiWord(after));
      if (leftOk && rightOk) return { matched: true, token: String(raw), kind, index: idx };
      from = idx + 1;
    }
  }
  return out;
}

/** @/引用/别名/暗号命中（优先级：@ → 引用 → 别名 → 暗号）；都不中返回 immediate:false。 */
export function matchPolicyMessage(policy, input = {}) {
  const p = policy && typeof policy === 'object' ? policy : CHAT_POLICY_DEFAULTS;
  const src = isPlainObject(input) ? input : {};
  if (src.atMe === true) return { immediate: true, reason: 'mention_at', token: '', kind: 'at' };
  if (src.quotedMe === true) return { immediate: true, reason: 'mention_quote', token: '', kind: 'quote' };
  const text = String(src.text ?? '');
  if (!text) return { immediate: false, reason: '', token: '', kind: '' };
  const byAlias = findPolicyTokenMatch(text, p.aliases, 'alias');
  if (byAlias.matched) return { immediate: true, reason: 'mention_alias', token: byAlias.token, kind: 'alias' };
  const byCode = findPolicyTokenMatch(text, p.codewords, 'codeword');
  if (byCode.matched) return { immediate: true, reason: 'mention_codeword', token: byCode.token, kind: 'codeword' };
  return { immediate: false, reason: '', token: '', kind: '' };
}

// ── 时间窗 ───────────────────────────────────────────────────────────────────────────────
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function minutesOfHHMM(value) {
  const m = HHMM_RE.exec(String(value ?? ''));
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}

function tzParts(at, timeZone) {
  const zone = String(timeZone || 'Asia/Shanghai');
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(at)).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
    const year = Number(parts.year), month = Number(parts.month), day = Number(parts.day);
    const hour = Number(parts.hour), minute = Number(parts.minute);
    if ([year, month, day, hour, minute].some((n) => !Number.isFinite(n))) throw new Error('bad parts');
    return { year, month, day, hour, minute };
  } catch {
    const d = new Date(at);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
  }
}

export function localDayKey(at, timeZone = 'Asia/Shanghai') {
  const p = tzParts(Number(at) || 0, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function localMinuteOfDay(at, timeZone = 'Asia/Shanghai') {
  const p = tzParts(Number(at) || 0, timeZone);
  return p.hour * 60 + p.minute;
}

/** 主循环配置 subsystems.main → 安静时段（rhythm.quietHours 优先，空则沿用 quietStart/quietEnd；缺配置返回空=不拦）。 */
export function resolveQuietWindows(main = null) {
  if (!isPlainObject(main)) return [];
  const out = [];
  const list = isPlainObject(main.rhythm) && Array.isArray(main.rhythm.quietHours) ? main.rhythm.quietHours : [];
  const push = (start, end) => {
    const s = minutesOfHHMM(String(start ?? '').trim()), e = minutesOfHHMM(String(end ?? '').trim());
    if (s < 0 || e < 0 || s === e) return;
    out.push({ start: String(start).trim(), end: String(end).trim() });
  };
  if (list.length) for (const w of list) { if (isPlainObject(w)) push(w.start, w.end); }
  else push(main.quietStart ?? '23:30', main.quietEnd ?? '08:30');
  return out;
}

/** 本地分钟是否落在安静时段（支持跨午夜；结束不含）。 */
export function isQuietMinute(minuteOfDay, windows = []) {
  const m = Number(minuteOfDay);
  if (!Number.isFinite(m)) return false;
  for (const w of Array.isArray(windows) ? windows : []) {
    const s = minutesOfHHMM(w?.start), e = minutesOfHHMM(w?.end);
    if (s < 0 || e < 0 || s === e) continue;
    if (s < e) { if (m >= s && m < e) return true; }
    else if (m >= s || m < e) return true;
  }
  return false;
}

// ── 策略对象：安全归一 + 严格校验 ───────────────────────────────────────────────────────
export function birthChatPolicy(now = 0) {
  return {
    version: CHAT_POLICY_VERSION,
    mode: CHAT_POLICY_DEFAULTS.mode,
    aliases: [],
    codewords: [],
    online: { ...CHAT_POLICY_DEFAULTS.online },
    proactive: { enabled: false, windows: [], dailyMax: CHAT_POLICY_DEFAULTS.proactive.dailyMax, cooldownMs: CHAT_POLICY_DEFAULTS.proactive.cooldownMs },
    enabled: true,
    updatedAt: Number.isFinite(Number(now)) ? Number(now) : 0,
    updatedBy: '',
  };
}

function cleanTokenList(raw, maxCount, kind, maxChars = CHAT_POLICY_LIMITS.tokenMaxChars) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    let token = normalizeChatPolicyToken(item, maxChars);
    if (!token) continue;
    if (kind === 'alias') { while (token.startsWith('@')) token = token.slice(1).trim(); }
    if (!token || Array.from(token).length < CHAT_POLICY_LIMITS.tokenMinChars) continue;
    const norm = normalizeMatchText(token);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(token);
    if (out.length >= maxCount) break;
  }
  return out;
}

function cleanWindow(raw) {
  if (!isPlainObject(raw)) return null;
  const start = String(raw.start ?? '').trim();
  const end = String(raw.end ?? '').trim();
  const s = minutesOfHHMM(start), e = minutesOfHHMM(end);
  if (s < 0 || e < 0 || e - s < 5) return null;
  return { start, end };
}
function cleanWindows(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const w = cleanWindow(item);
    if (!w) continue;
    const s = minutesOfHHMM(w.start), e = minutesOfHHMM(w.end);
    if (out.some((x) => { const xs = minutesOfHHMM(x.start), xe = minutesOfHHMM(x.end); return s < xe && xs < e; })) continue;
    out.push(w);
    if (out.length >= CHAT_POLICY_LIMITS.windowsMax) break;
  }
  return out.sort((a, b) => minutesOfHHMM(a.start) - minutesOfHHMM(b.start));
}

function clampIntOr(value, fallback, min, max) {
  const n = intInRange(value, min, max);
  return n === null ? fallback : n;
}

/** 容忍损坏/旧数据的宽松归一（读盘用）；非法字段安全回退默认，绝不抛。 */
export function normalizeChatPolicy(raw, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : 0;
  const base = birthChatPolicy(now);
  if (!isPlainObject(raw)) return base;
  const D = CHAT_POLICY_DEFAULTS;
  const on = isPlainObject(raw.online) ? raw.online : {};
  const pro = isPlainObject(raw.proactive) ? raw.proactive : {};
  const dailyRaw = on.dailyMax;
  const dailyMax = dailyRaw === null || dailyRaw === undefined ? null : clampIntOr(dailyRaw, null, 1, CHAT_POLICY_LIMITS.onlineDailyMaxMax);
  return {
    version: CHAT_POLICY_VERSION,
    mode: raw.mode === 'online' ? 'online' : 'called',
    aliases: cleanTokenList(raw.aliases, CHAT_POLICY_LIMITS.aliasesMax, 'alias'),
    codewords: cleanTokenList(raw.codewords, CHAT_POLICY_LIMITS.codewordsMax, 'codeword'),
    online: {
      windowMs: clampIntOr(on.windowMs, D.online.windowMs, CHAT_POLICY_LIMITS.onlineWindowMsMin, CHAT_POLICY_LIMITS.onlineWindowMsMax),
      afterMessages: clampIntOr(on.afterMessages, D.online.afterMessages, CHAT_POLICY_LIMITS.onlineAfterMessagesMin, CHAT_POLICY_LIMITS.onlineAfterMessagesMax),
      cooldownMs: clampIntOr(on.cooldownMs, D.online.cooldownMs, CHAT_POLICY_LIMITS.onlineCooldownMsMin, CHAT_POLICY_LIMITS.onlineCooldownMsMax),
      dailyMax,
    },
    proactive: {
      enabled: pro.enabled === true,
      windows: cleanWindows(pro.windows),
      dailyMax: clampIntOr(pro.dailyMax, D.proactive.dailyMax, CHAT_POLICY_LIMITS.proactiveDailyMaxMin, CHAT_POLICY_LIMITS.proactiveDailyMaxMax),
      cooldownMs: clampIntOr(pro.cooldownMs, D.proactive.cooldownMs, CHAT_POLICY_LIMITS.proactiveCooldownMsMin, CHAT_POLICY_LIMITS.proactiveCooldownMsMax),
    },
    enabled: raw.enabled !== false,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy.slice(0, 64) : '',
  };
}

const TOP_FIELDS = new Set(['mode', 'aliases', 'codewords', 'online', 'proactive', 'enabled']);
const ONLINE_FIELDS = new Set(['windowMs', 'afterMessages', 'cooldownMs', 'dailyMax']);
const PROACTIVE_FIELDS = new Set(['enabled', 'windows', 'dailyMax', 'cooldownMs']);

function strictTokenList(raw, field, errors) {
  if (!Array.isArray(raw)) { errors.push({ code: 'POLICY_FIELD_TYPE', field, message: `${field} 必须是字符串数组` }); return null; }
  const L = CHAT_POLICY_LIMITS;
  const max = field === 'aliases' ? L.aliasesMax : L.codewordsMax;
  if (raw.length > max) { errors.push({ code: 'POLICY_TOO_MANY', field, message: `${field} 最多 ${max} 条` }); return null; }
  const out = [];
  const seen = new Map();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string' && typeof item !== 'number') { errors.push({ code: 'POLICY_TOKEN_TYPE', field, index: i, message: '称呼/暗号必须是字符串' }); continue; }
    let token = String(item).normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
    if (field === 'aliases') { while (token.startsWith('@')) token = token.slice(1).trim(); }
    const len = Array.from(token).length;
    if (len < L.tokenMinChars) { errors.push({ code: 'POLICY_TOKEN_TOO_SHORT', field, index: i, message: `第 ${i + 1} 条太短（至少 ${L.tokenMinChars} 个字符）` }); continue; }
    if (len > L.tokenMaxChars) { errors.push({ code: 'POLICY_TOKEN_TOO_LONG', field, index: i, message: `第 ${i + 1} 条超过 ${L.tokenMaxChars} 字符` }); continue; }
    const norm = normalizeMatchText(token);
    if (!norm) { errors.push({ code: 'POLICY_TOKEN_EMPTY', field, index: i, message: '空规则不允许保存' }); continue; }
    const dup = seen.get(norm);
    if (dup) { errors.push({ code: 'POLICY_DUPLICATE_TOKEN', field, index: i, message: `第 ${i + 1} 条与 ${dup.field} 第 ${dup.index + 1} 条重复（归一后相同）` }); continue; }
    seen.set(norm, { field, index: i });
    out.push(token);
  }
  return out;
}

/**
 * 严格校验并合并补丁（主人控制面写入口用）。
 * @returns {{ok:boolean, code:string, errors:Array, policy:object}}
 */
export function validateChatPolicyPatch(patch, baseRaw = null, opts = {}) {
  const errors = [];
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : 0;
  const base = normalizeChatPolicy(baseRaw ?? null, { now });
  if (!isPlainObject(patch)) return { ok: false, code: 'POLICY_PATCH_INVALID', errors: [{ code: 'POLICY_PATCH_INVALID', message: '修改内容必须是对象' }], policy: base };
  for (const k of Object.keys(patch)) if (!TOP_FIELDS.has(k)) errors.push({ code: 'POLICY_UNKNOWN_FIELD', field: k, message: `不认识的字段：${k}` });
  const next = { ...base, online: { ...base.online }, proactive: { ...base.proactive, windows: base.proactive.windows.map((w) => ({ ...w })) } };

  if (patch.mode !== undefined) {
    if (!CHAT_POLICY_MODES.includes(patch.mode)) errors.push({ code: 'POLICY_MODE_INVALID', field: 'mode', message: 'mode 只能是 called 或 online' });
    else next.mode = patch.mode;
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') errors.push({ code: 'POLICY_FIELD_TYPE', field: 'enabled', message: 'enabled 必须是布尔值' });
    else next.enabled = patch.enabled;
  }
  const a = patch.aliases !== undefined ? strictTokenList(patch.aliases, 'aliases', errors) : null;
  const c = patch.codewords !== undefined ? strictTokenList(patch.codewords, 'codewords', errors) : null;
  if (a) next.aliases = a;
  if (c) next.codewords = c;
  // 跨列表重复：同一串既当称呼又当暗号没有意义，严格拒绝。
  if (!errors.length) {
    const seen = new Map();
    for (const [field, list] of [['aliases', next.aliases], ['codewords', next.codewords]]) {
      for (const token of list) {
        const norm = normalizeMatchText(token);
        if (seen.has(`${norm}`)) { errors.push({ code: 'POLICY_DUPLICATE_TOKEN', field, message: `「${token}」同时出现在 ${seen.get(norm)} 与 ${field}` }); }
        else seen.set(norm, field);
      }
    }
  }
  if (patch.online !== undefined) {
    if (!isPlainObject(patch.online)) errors.push({ code: 'POLICY_FIELD_TYPE', field: 'online', message: 'online 必须是对象' });
    else {
      for (const k of Object.keys(patch.online)) if (!ONLINE_FIELDS.has(k)) errors.push({ code: 'POLICY_UNKNOWN_FIELD', field: `online.${k}`, message: `不认识的字段：online.${k}` });
      const L = CHAT_POLICY_LIMITS;
      if (patch.online.windowMs !== undefined) {
        const n = intInRange(patch.online.windowMs, L.onlineWindowMsMin, L.onlineWindowMsMax);
        if (n === null) errors.push({ code: 'POLICY_RANGE', field: 'online.windowMs', message: `批量窗口需在 ${L.onlineWindowMsMin}–${L.onlineWindowMsMax}ms 之间` });
        else next.online.windowMs = n;
      }
      if (patch.online.afterMessages !== undefined) {
        const n = intInRange(patch.online.afterMessages, L.onlineAfterMessagesMin, L.onlineAfterMessagesMax);
        if (n === null) errors.push({ code: 'POLICY_RANGE', field: 'online.afterMessages', message: `批量条数阈值需在 ${L.onlineAfterMessagesMin}–${L.onlineAfterMessagesMax} 之间` });
        else next.online.afterMessages = n;
      }
      if (patch.online.cooldownMs !== undefined) {
        const n = intInRange(patch.online.cooldownMs, L.onlineCooldownMsMin, L.onlineCooldownMsMax);
        if (n === null) errors.push({ code: 'POLICY_RANGE', field: 'online.cooldownMs', message: `在线冷却需在 ${L.onlineCooldownMsMin}–${L.onlineCooldownMsMax}ms 之间` });
        else next.online.cooldownMs = n;
      }
      if (patch.online.dailyMax !== undefined) {
        if (patch.online.dailyMax === null) next.online.dailyMax = null;
        else {
          const n = intInRange(patch.online.dailyMax, 1, L.onlineDailyMaxMax);
          if (n === null) errors.push({ code: 'POLICY_RANGE', field: 'online.dailyMax', message: `每日次数上限需为 1–${L.onlineDailyMaxMax} 的整数或 null` });
          else next.online.dailyMax = n;
        }
      }
    }
  }
  if (patch.proactive !== undefined) {
    if (!isPlainObject(patch.proactive)) errors.push({ code: 'POLICY_FIELD_TYPE', field: 'proactive', message: 'proactive 必须是对象' });
    else {
      for (const k of Object.keys(patch.proactive)) if (!PROACTIVE_FIELDS.has(k)) errors.push({ code: 'POLICY_UNKNOWN_FIELD', field: `proactive.${k}`, message: `不认识的字段：proactive.${k}` });
      const L = CHAT_POLICY_LIMITS;
      if (patch.proactive.enabled !== undefined) {
        if (typeof patch.proactive.enabled !== 'boolean') errors.push({ code: 'POLICY_FIELD_TYPE', field: 'proactive.enabled', message: 'proactive.enabled 必须是布尔值' });
        else next.proactive.enabled = patch.proactive.enabled;
      }
      if (patch.proactive.dailyMax !== undefined) {
        const n = intInRange(patch.proactive.dailyMax, L.proactiveDailyMaxMin, L.proactiveDailyMaxMax);
        if (n === null) errors.push({ code: 'POLICY_RANGE', field: 'proactive.dailyMax', message: `主动开场每日上限需在 ${L.proactiveDailyMaxMin}–${L.proactiveDailyMaxMax} 之间` });
        else next.proactive.dailyMax = n;
      }
      if (patch.proactive.cooldownMs !== undefined) {
        const n = intInRange(patch.proactive.cooldownMs, L.proactiveCooldownMsMin, L.proactiveCooldownMsMax);
        if (n === null) errors.push({ code: 'POLICY_RANGE', field: 'proactive.cooldownMs', message: `主动开场冷却需在 ${L.proactiveCooldownMsMin}–${L.proactiveCooldownMsMax}ms 之间` });
        else next.proactive.cooldownMs = n;
      }
      if (patch.proactive.windows !== undefined) {
        if (!Array.isArray(patch.proactive.windows)) errors.push({ code: 'POLICY_FIELD_TYPE', field: 'proactive.windows', message: '时段必须是数组' });
        else if (patch.proactive.windows.length > L.windowsMax) errors.push({ code: 'POLICY_TOO_MANY', field: 'proactive.windows', message: `时段最多 ${L.windowsMax} 段` });
        else {
          const list = []; const seen = new Set();
          for (let i = 0; i < patch.proactive.windows.length; i += 1) {
            const w = patch.proactive.windows[i];
            if (!isPlainObject(w) || typeof w.start !== 'string' || typeof w.end !== 'string') { errors.push({ code: 'POLICY_WINDOW_INVALID', field: `proactive.windows[${i}]`, message: '每段时段需是 {start:"HH:MM",end:"HH:MM"}' }); continue; }
            for (const k of Object.keys(w)) if (k !== 'start' && k !== 'end') errors.push({ code: 'POLICY_UNKNOWN_FIELD', field: `proactive.windows[${i}].${k}`, message: `不认识的字段：${k}` });
            const s = minutesOfHHMM(w.start), e = minutesOfHHMM(w.end);
            if (s < 0 || e < 0) { errors.push({ code: 'POLICY_WINDOW_INVALID', field: `proactive.windows[${i}]`, message: '时间需是合法 HH:MM（00:00–23:59）' }); continue; }
            if (e - s < 5) { errors.push({ code: 'POLICY_WINDOW_INVALID', field: `proactive.windows[${i}]`, message: '时段结束必须晚于开始至少 5 分钟（不支持跨午夜）' }); continue; }
            const sig = `${w.start}-${w.end}`;
            if (seen.has(sig)) { errors.push({ code: 'POLICY_DUPLICATE_WINDOW', field: `proactive.windows[${i}]`, message: '时段重复' }); continue; }
            if (list.some((x) => s < minutesOfHHMM(x.end) && minutesOfHHMM(x.start) < e)) { errors.push({ code: 'POLICY_OVERLAP_WINDOW', field: `proactive.windows[${i}]`, message: '时段互相重叠' }); continue; }
            seen.add(sig); list.push({ start: w.start, end: w.end });
          }
          next.proactive.windows = list.sort((x, y) => minutesOfHHMM(x.start) - minutesOfHHMM(y.start));
        }
      }
      if (next.proactive.enabled && next.proactive.windows.length === 0) errors.push({ code: 'POLICY_WINDOWS_REQUIRED', field: 'proactive.windows', message: '打开主动开话题前至少设置一段允许时段' });
    }
  }
  if (errors.length) return { ok: false, code: errors[0].code, errors, policy: base };
  next.version = CHAT_POLICY_VERSION;
  next.updatedAt = now || base.updatedAt;
  if (typeof opts.updatedBy === 'string' && opts.updatedBy) next.updatedBy = opts.updatedBy.slice(0, 64);
  return { ok: true, code: '', errors: [], policy: next };
}

// ── 旧配置迁移提案（只读派生；不写盘、不改真实 config/data）───────────────────────────────
/**
 * 从旧配置推导一份可给主人确认的逐群策略提案。
 * WeChat: group.names/aliases → aliases；requireAt===false 或 freeChat.enabled → online（旧概率插话不再另开）。
 * QQ: selfNickname（如有）→ aliases；非大群旧 keywords → codewords；anyMessage → online，否则 called。
 * 返回 {ok, policy, warnings[]}；非法/空值不产生空规则。
 */
export function migrateLegacyChatPolicy(platform, legacy = {}, opts = {}) {
  const src = isPlainObject(legacy) ? legacy : {};
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : 0;
  const warnings = [];
  let mode = 'called';
  let aliases = [];
  let codewords = [];
  let online = {};
  if (platform === 'wechat') {
    const g = isPlainObject(src.group) ? src.group : {};
    aliases = [...(Array.isArray(g.names) ? g.names : []), ...(Array.isArray(g.aliases) ? g.aliases : [])];
    if (g.requireAt === false || g.freeChat?.enabled === true) {
      mode = 'online';
      warnings.push('旧 requireAt=false/freeChat 启用：迁移为 online 批处理（不再按旧概率逐条插话）');
    }
  } else if (platform === 'qq') {
    const tr = isPlainObject(src.triggers) ? src.triggers : {};
    if (src.selfNickname) aliases = [src.selfNickname];
    if (Array.isArray(tr.keywords)) codewords = tr.keywords.slice();
    if (tr.anyMessage === true) { mode = 'online'; warnings.push('旧 anyMessage 开启：迁移为 online 批处理'); }
    if (tr.probability > 0) warnings.push('旧 probability 概率唤醒不迁移（默认关闭，避免重复触发）');
    if (tr.question) warnings.push('旧 question 启发式不迁移（改由主人称呼/暗号/@/引用即时唤醒）');
  } else {
    return { ok: false, code: 'POLICY_KEY_INVALID', error: '不支持的平台', policy: birthChatPolicy(now), warnings };
  }
  const patch = { mode, aliases, codewords, ...(Object.keys(online).length ? { online } : {}) };
  const v = validateChatPolicyPatch(patch, null, { now, updatedBy: 'legacy-migration-proposal' });
  if (!v.ok) {
    // 旧配置里有不合规/重复项：逐项清理后给出可用提案，并记录 warning（不直接拒绝迁移）。
    const cleaned = {};
    if (Array.isArray(patch.aliases)) { const seen = new Set(); cleaned.aliases = []; for (const t0 of patch.aliases) { const t = normalizeChatPolicyToken(t0); const n = normalizeMatchText(t); if (t && Array.from(t).length >= 2 && !seen.has(n)) { seen.add(n); cleaned.aliases.push(t); } } }
    if (Array.isArray(patch.codewords)) { const seen = new Set(cleaned.aliases ? cleaned.aliases.map((x) => normalizeMatchText(x)) : []); cleaned.codewords = []; for (const t0 of patch.codewords) { const t = normalizeChatPolicyToken(t0); const n = normalizeMatchText(t); if (t && Array.from(t).length >= 2 && !seen.has(n)) { seen.add(n); cleaned.codewords.push(t); } } }
    const v2 = validateChatPolicyPatch({ mode, ...cleaned, ...(Object.keys(online).length ? { online } : {}) }, null, { now, updatedBy: 'legacy-migration-proposal' });
    warnings.push(...v.errors.map((e) => e.message));
    return { ok: v2.ok, code: v2.code, policy: v2.policy, warnings };
  }
  return { ok: true, code: '', policy: v.policy, warnings };
}

// ── 运行态（按群；由适配器持久化）──────────────────────────────────────────────────────────
export function birthGroupPolicyState() {
  return {
    dayKey: '',
    online: { pendingCount: 0, firstPendingAt: 0, lastPendingAt: 0, lastWakeAt: 0, dailyCount: 0, lastReason: '', pendingImmediateReason: '' },
    proactive: { dayKey: '', count: 0, lastFireAt: 0, pendingEventId: '', pendingAt: 0, pendingWindow: '', firedIds: [] },
  };
}

export function normalizeGroupPolicyState(raw) {
  const base = birthGroupPolicyState();
  if (!isPlainObject(raw)) return base;
  const on = isPlainObject(raw.online) ? raw.online : {};
  const pro = isPlainObject(raw.proactive) ? raw.proactive : {};
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  return {
    dayKey: typeof raw.dayKey === 'string' ? raw.dayKey : '',
    online: {
      pendingCount: Math.min(CHAT_POLICY_LIMITS.pendingMax, Math.max(0, Math.floor(Number(on.pendingCount) || 0))),
      firstPendingAt: n(on.firstPendingAt), lastPendingAt: n(on.lastPendingAt), lastWakeAt: n(on.lastWakeAt),
      dailyCount: Math.max(0, Math.floor(Number(on.dailyCount) || 0)),
      lastReason: typeof on.lastReason === 'string' ? on.lastReason.slice(0, 40) : '',
      pendingImmediateReason: typeof on.pendingImmediateReason === 'string' ? on.pendingImmediateReason.slice(0, 40) : '',
    },
    proactive: {
      dayKey: typeof pro.dayKey === 'string' ? pro.dayKey : '',
      count: Math.max(0, Math.floor(Number(pro.count) || 0)),
      lastFireAt: n(pro.lastFireAt),
      pendingEventId: typeof pro.pendingEventId === 'string' ? pro.pendingEventId.slice(0, 160) : '',
      pendingAt: n(pro.pendingAt),
      pendingWindow: typeof pro.pendingWindow === 'string' ? pro.pendingWindow.slice(0, 40) : '',
      firedIds: Array.isArray(pro.firedIds) ? pro.firedIds.filter((x) => typeof x === 'string').slice(-CHAT_POLICY_LIMITS.firedIdsMax) : [],
    },
  };
}

function rollDay(policy, state, dayKey) {
  const st = normalizeGroupPolicyState(state);
  if (st.dayKey !== dayKey) { st.dayKey = dayKey; st.online.dailyCount = 0; }
  if (st.proactive.dayKey !== dayKey) {
    st.proactive.dayKey = dayKey; st.proactive.count = 0; st.proactive.firedIds = []; st.proactive.pendingEventId = ''; st.proactive.pendingAt = 0; st.proactive.pendingWindow = '';
  }
  // 跨日：lastWakeAt / lastFireAt 仍按绝对时间参与冷却，不清零。
  return st;
}

function onlineQuotaLeft(policy, state) {
  const max = policy.online.dailyMax;
  return max === null || max === undefined || state.online.dailyCount < max;
}

/**
 * 一条群消息进策略判定（纯函数）。白名单/黑名单/自己消息过滤应由适配器在此前完成。
 * @returns {{state:object, wake:boolean, immediate:boolean, reason:string, match:object, pending:number, limited:string}}
 */
export function applyPolicyMessage({ policy: policyRaw, state: stateRaw, input = {}, at = 0, dayKey = '', sleeping = false, busy = false, timeZone = 'Asia/Shanghai' } = {}) {
  const policy = normalizeChatPolicy(policyRaw);
  const now = Number(at) || 0;
  const day = dayKey || localDayKey(now, timeZone);
  const st = rollDay(policy, stateRaw, day);
  const match = matchPolicyMessage(policy, input);
  const base = { state: st, wake: false, immediate: false, reason: '', match, pending: st.online.pendingCount, limited: '' };
  if (policy.enabled === false) return base;
  if (match.immediate) {
    // 睡眠时只入持久队列（pendingImmediateReason），醒后由 tick 立即唤醒一次；不消耗 online 每日额度。
    if (sleeping) {
      st.online.pendingImmediateReason = match.reason;
      st.online.pendingCount = Math.min(CHAT_POLICY_LIMITS.pendingMax, st.online.pendingCount + 1);
      if (!st.online.firstPendingAt) st.online.firstPendingAt = now;
      st.online.lastPendingAt = now;
      return { ...base, wake: false, immediate: true, reason: '', pending: st.online.pendingCount, limited: 'sleeping' };
    }
    // @/引用/主人设的称呼/暗号：立即唤醒，不受 online 冷却/每日批量额度限制。
    st.online.lastWakeAt = now;
    st.online.lastReason = match.reason;
    st.online.pendingCount = 0; st.online.firstPendingAt = 0; st.online.lastPendingAt = 0; st.online.pendingImmediateReason = '';
    return { ...base, wake: true, immediate: true, reason: match.reason, pending: 0 };
  }
  if (policy.mode !== 'online') return base; // called：普通消息不叫醒（只由适配器记入本群公开上下文）
  // online 普通消息：累计进本群上下文，按窗口/条数合并成一次批量唤醒。
  st.online.pendingCount = Math.min(CHAT_POLICY_LIMITS.pendingMax, st.online.pendingCount + 1);
  if (!st.online.firstPendingAt) st.online.firstPendingAt = now;
  st.online.lastPendingAt = now;
  base.pending = st.online.pendingCount;
  const windowDue = now - st.online.firstPendingAt >= policy.online.windowMs;
  const countDue = st.online.pendingCount >= policy.online.afterMessages;
  if (sleeping) { base.limited = 'sleeping'; return base; }
  if (busy) { base.limited = 'busy'; return base; }
  if (!onlineQuotaLeft(policy, st)) { base.limited = 'daily'; return base; }
  if (st.online.lastWakeAt && now - st.online.lastWakeAt < policy.online.cooldownMs) { base.limited = 'cooldown'; return base; }
  if (windowDue || countDue) {
    st.online.pendingCount = 0; st.online.firstPendingAt = 0; st.online.lastPendingAt = 0;
    st.online.lastWakeAt = now; st.online.dailyCount += 1; st.online.lastReason = 'online_batch';
    return { ...base, wake: true, immediate: false, reason: 'online_batch', pending: 0 };
  }
  return base;
}

/** 定时拍：检查 online 批次是否到点（窗口到期、冷却已过、额度未满、非睡非忙）。 */
export function evaluatePolicyTick({ policy: policyRaw, state: stateRaw, at = 0, dayKey = '', sleeping = false, busy = false, timeZone = 'Asia/Shanghai' } = {}) {
  const policy = normalizeChatPolicy(policyRaw);
  const now = Number(at) || 0;
  const day = dayKey || localDayKey(now, timeZone);
  const st = rollDay(policy, stateRaw, day);
  const base = { state: st, wake: false, reason: '', limited: '', dueAt: 0 };
  if (policy.enabled === false) return base;
  // 睡眠期间排队的即时叫醒（@/引用/称呼/暗号）：醒后（非睡非忙）立即补一次，called/online 都适用，不占批量额度。
  if (st.online.pendingImmediateReason) {
    if (sleeping) { base.limited = 'sleeping'; return base; }
    if (busy) { base.limited = 'busy'; return base; }
    const reason = st.online.pendingImmediateReason;
    st.online.pendingImmediateReason = '';
    st.online.pendingCount = 0; st.online.firstPendingAt = 0; st.online.lastPendingAt = 0;
    st.online.lastWakeAt = now; st.online.lastReason = reason;
    return { ...base, state: st, wake: true, immediate: true, reason };
  }
  if (policy.mode !== 'online' || st.online.pendingCount <= 0) return base;
  const windowDue = now - st.online.firstPendingAt >= policy.online.windowMs;
  const countDue = st.online.pendingCount >= policy.online.afterMessages;
  if (!windowDue && !countDue) { base.dueAt = st.online.firstPendingAt + policy.online.windowMs; base.limited = 'wait'; return base; }
  if (sleeping) { base.limited = 'sleeping'; return base; }
  if (busy) { base.limited = 'busy'; return base; }
  if (!onlineQuotaLeft(policy, st)) { base.limited = 'daily'; return base; }
  if (st.online.lastWakeAt && now - st.online.lastWakeAt < policy.online.cooldownMs) {
    base.limited = 'cooldown'; base.dueAt = st.online.lastWakeAt + policy.online.cooldownMs; return base;
  }
  st.online.pendingCount = 0; st.online.firstPendingAt = 0; st.online.lastPendingAt = 0;
  st.online.lastWakeAt = now; st.online.dailyCount += 1; st.online.lastReason = 'online_batch';
  return { ...base, state: st, wake: true, reason: 'online_batch' };
}

/**
 * 主动开话题候选（纯函数）：主人打开的时段内、本地日起未超 dailyMax、冷却已过、非睡/安静/忙/总闸冻结时返回 due 与幂等 eventId。
 * 到点只产生“可以决定是否开口”的候选唤醒；不生成内容、不发送。pendingEventId 未确认时重复调用不再新增尝试（重启不重复）。
 */
export function evaluateProactive({ policy: policyRaw, key = '', state: stateRaw, at = 0, dayKey = '', minuteOfDay = null, sleeping = false, quiet = false, busy = false, frozen = false, budgetOk = true, timeZone = 'Asia/Shanghai' } = {}) {
  const policy = normalizeChatPolicy(policyRaw);
  const now = Number(at) || 0;
  const day = dayKey || localDayKey(now, timeZone);
  const minute = minuteOfDay === null || minuteOfDay === undefined ? localMinuteOfDay(now, timeZone) : Number(minuteOfDay);
  const st = rollDay(policy, stateRaw, day);
  const base = { state: st, due: false, reason: '', eventId: '', resume: false, limited: '', window: null, count: st.proactive.count };
  const pro = policy.proactive;
  if (policy.enabled === false || pro.enabled !== true) { base.limited = 'disabled'; return base; }
  if (st.proactive.pendingEventId) {
    if (sleeping) { base.limited = 'sleeping'; return base; }
    if (frozen) { base.limited = 'frozen'; return base; }
    if (quiet) { base.limited = 'quiet'; return base; }
    if (busy) { base.limited = 'busy'; return base; }
    if (budgetOk === false) { base.limited = 'budget'; return base; }
    return { ...base, resume: true, eventId: st.proactive.pendingEventId, window: st.proactive.pendingWindow || null };
  }
  if (st.proactive.count >= pro.dailyMax) { base.limited = 'daily'; return base; }
  const win = pro.windows.find((w) => { const s = minutesOfHHMM(w.start), e = minutesOfHHMM(w.end); return minute >= s && minute < e; });
  if (!win) { base.limited = 'outside'; return base; }
  if (sleeping) { base.limited = 'sleeping'; return base; }
  if (frozen) { base.limited = 'frozen'; return base; }
  if (quiet) { base.limited = 'quiet'; return base; }
  if (busy) { base.limited = 'busy'; return base; }
  if (budgetOk === false) { base.limited = 'budget'; return base; }
  if (st.proactive.lastFireAt && now - st.proactive.lastFireAt < pro.cooldownMs) {
    base.limited = 'cooldown'; base.dueAt = st.proactive.lastFireAt + pro.cooldownMs; return base;
  }
  const n = st.proactive.count + 1;
  const windowSig = `${win.start}-${win.end}`;
  const eventId = `proactive:${key}:${day}:${n}`;
  st.proactive.count = n;
  st.proactive.lastFireAt = now;
  st.proactive.pendingEventId = eventId;
  st.proactive.pendingAt = now;
  st.proactive.pendingWindow = windowSig;
  return { ...base, state: st, due: true, reason: 'proactive', eventId, window: { ...win }, count: n };
}

/** 调度器已把候选事件安全交给会话（入队/排唤醒成功）后确认：清 pending，保留已计次数（她不说也算一次尝试）。 */
export function ackProactive(stateRaw, eventId = '', key = '', dayKey = '') {
  const st = normalizeGroupPolicyState(stateRaw);
  if (!eventId || st.proactive.pendingEventId === eventId) {
    if (st.proactive.pendingEventId || eventId) st.proactive.firedIds = [...st.proactive.firedIds, eventId || st.proactive.pendingEventId].filter(Boolean).slice(-CHAT_POLICY_LIMITS.firedIdsMax);
    st.proactive.pendingEventId = ''; st.proactive.pendingAt = 0; st.proactive.pendingWindow = '';
  }
  void key; void dayKey;
  return st;
}
