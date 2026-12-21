/**
 * @file src/mobile/groups.js
 * @role P59-R15 群聊纯逻辑：房间/成员/设置归一、发言与投递闸门、互聊链、消息形状。
 *       不读盘、不联网、不 import node:*（手机网关与桥接/宿主共用同一套判定）。
 * @exports GROUP_VERSION, DEFAULT_ROOM_ID, DEFAULT_ROOM_NAME, GROUP_OWNER_ID, GROUP_ROOM_ID_RE,
 *          GROUP_MAX_ROOM_NAME, GROUP_MAX_TEXT, GROUP_MAX_MEMBERS, DEFAULT_GROUP_SETTINGS,
 *          GROUP_SETTING_RANGES, normalizeRoomId, sanitizeRoomName, normalizeRoomSettings,
 *          buildDefaultRoom, isMember, memberRows, publicRoom, evaluateSpeech, noteSpeech,
 *          evaluateDispatch, noteDispatch, evaluateChain, messageShape,
 *          GROUP_TOPIC_TTL_MS, GROUP_TOPIC_MAX_CHARS, GROUP_TOPIC_MAX_MENTIONED,
 *          normalizeTopic, topicOf, topicLine, noteTopic
 * @depends 无
 * @note 房间成员只存角色 id；「在不在」由名册 enabled 决定（禁用=暂离，保留成员，不踢）。
 *       消息形状是**白名单**：只有下面这 10 个字段能落盘/出接口，路径、目录、令牌、IP、
 *       正文外的思考一律不进来。
 *       房间话题（P62-R10）也是白名单：`{text, by, mentioned, at, messageId}`；过期/非法一律
 *       当无话题，不写路径/令牌/正文长段；publicRoom 是手机与电脑广播的同一份形状。
 *       拒绝语义：`{ok:false, code, reason, until}`；until 是「最早可以再说」的毫秒时间戳
 *       （0 = 与时间无关）。code 只用 GROUP_*，调用方原样回给模型，不能假装成功。
 * @ai 改这里前：① 设置默认值只改 DEFAULT_GROUP_SETTINGS，不要在两处写死；
 *     ② 发言/投递闸门的判定顺序固定为 房间→开关→成员→长度→速率→冷却，桥接与宿主用同一份；
 *     ③ 消息/话题白名单加字段必须同步 `lib/mobile-groups.js` 的落盘与手机广播；
 *     ④ 判定函数只读入参，不改 state（写状态用 noteSpeech/noteDispatch/noteTopic）。
 */

export const GROUP_VERSION = 1;
export const DEFAULT_ROOM_ID = 'room-home';
export const DEFAULT_ROOM_NAME = 'ta 的家';
export const GROUP_OWNER_ID = 'owner';
export const GROUP_ROOM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const GROUP_MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
export const GROUP_MAX_ROOM_NAME = 30;
export const GROUP_MAX_TEXT = 4000;
export const GROUP_MAX_MEMBERS = 32;
/** P62-R10：房间话题默认 30 分钟无消息就算过期；摘要最多 80 字、最多记 5 个被提到的人。 */
export const GROUP_TOPIC_TTL_MS = 30 * 60 * 1000;
export const GROUP_TOPIC_MAX_CHARS = 80;
export const GROUP_TOPIC_MAX_MENTIONED = 5;
const MAX_REPLY_TO = 80;
const MAX_NAME = 40;
const MAX_TOPIC_BY = 40;
const MAX_TOPIC_MENTION = 24;
const MAX_AVATAR_VERSION = 64;
const MAX_CHAIN_DEPTH_STORED = 20;
const SPEECH_KEEP = 240;
const DISPATCH_KEEP = 480;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** 已拍板默认值（主人可改；计划 §5.3 + R2 后补的每分钟投递上限）。 */
export const DEFAULT_GROUP_SETTINGS = Object.freeze({
  maxRepliesPerMinute: 6,
  maxPerHour: 60,
  cooldownMs: 8000,
  maxChars: 500,
  allowCharacterToCharacter: true,
  maxChainDepth: 2,
  maxDispatchesPerHour: 20,
  maxDispatchesPerMinute: 3,
});

/** 每项设置的可接受区间（越界就夹住，不报错；布尔项只认 true/false）。 */
export const GROUP_SETTING_RANGES = Object.freeze({
  maxRepliesPerMinute: { min: 1, max: 60 },
  maxPerHour: { min: 1, max: 600 },
  cooldownMs: { min: 0, max: 600_000 },
  maxChars: { min: 20, max: 4000 },
  allowCharacterToCharacter: { boolean: true },
  maxChainDepth: { min: 0, max: 10 },
  maxDispatchesPerHour: { min: 1, max: 200 },
  maxDispatchesPerMinute: { min: 1, max: 30 },
});

const SETTING_KEYS = Object.freeze(Object.keys(DEFAULT_GROUP_SETTINGS));

function safeText(value, max) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, Math.max(0, Number(max) || 0)).join('');
}

function safeToken(value, max) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

function asTime(value, fallback) {
  const n = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function isoOf(value, fallback = Date.now()) {
  return new Date(asTime(value, fallback)).toISOString();
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 房间 id 只允许 `[A-Za-z0-9_-]{1,64}`；不合法返回空串（调用方按 404/400 处理）。 */
export function normalizeRoomId(value) {
  const text = String(value ?? '').trim();
  return GROUP_ROOM_ID_RE.test(text) ? text : '';
}

/** 房间名：压换行/控制字符、合并空格、按码点截断；空/纯空白返回空串。 */
export function sanitizeRoomName(value, max = GROUP_MAX_ROOM_NAME) {
  const cleaned = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const points = Array.from(cleaned).slice(0, Math.max(1, Number(max) || GROUP_MAX_ROOM_NAME));
  return points.join('');
}

/** 设置归一：缺项补默认、数字夹到区间、布尔只认真布尔；永远返回完整对象。 */
export function normalizeRoomSettings(raw, base = DEFAULT_GROUP_SETTINGS) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fallback = base && typeof base === 'object' ? base : DEFAULT_GROUP_SETTINGS;
  const out = {};
  for (const key of SETTING_KEYS) {
    const range = GROUP_SETTING_RANGES[key] || {};
    const def = fallback[key] !== undefined ? fallback[key] : DEFAULT_GROUP_SETTINGS[key];
    if (range.boolean) {
      out[key] = typeof src[key] === 'boolean' ? src[key] : (typeof def === 'boolean' ? def : true);
      continue;
    }
    out[key] = clampInt(src[key], range.min, range.max, def);
  }
  return out;
}

/** 默认房间：主人 + 名册里已启用的角色（禁用=暂离，不加入成员）。 */
export function buildDefaultRoom({ ownerId = GROUP_OWNER_ID, characters = [], now = Date.now(), settings = null } = {}) {
  const members = [];
  for (const item of Array.isArray(characters) ? characters : []) {
    const id = String(item?.id ?? '').trim();
    if (!id || members.includes(id)) continue;
    if (item?.enabled === false) continue;
    members.push(id);
    if (members.length >= GROUP_MAX_MEMBERS) break;
  }
  const at = isoOf(now);
  return {
    id: DEFAULT_ROOM_ID,
    name: DEFAULT_ROOM_NAME,
    ownerId: String(ownerId || GROUP_OWNER_ID),
    members,
    settings: normalizeRoomSettings(settings),
    createdAt: at,
    updatedAt: at,
  };
}

/** 角色是不是这个房间的成员（只认 id，不看启用状态）。 */
export function isMember(room, characterId) {
  const id = String(characterId ?? '').trim();
  if (!id) return false;
  return (Array.isArray(room?.members) ? room.members : []).some((item) => String(item) === id);
}

/**
 * 成员行（公开形状）：`{id,name,enabled,away}`；名册里找不到的角色 `missing:true`。
 * 禁用/找不到都算 away（暂离），但**留在成员表里**，不踢。
 */
export function memberRows(room, characters = []) {
  const list = Array.isArray(characters) ? characters : [];
  const rows = [];
  for (const rawId of Array.isArray(room?.members) ? room.members : []) {
    const id = String(rawId ?? '').trim();
    if (!id || rows.some((row) => row.id === id)) continue;
    const item = list.find((entry) => String(entry?.id ?? '') === id) || null;
    const enabled = item ? item.enabled !== false : false;
    rows.push({
      id,
      name: String(item?.name ?? '').trim() || id,
      enabled,
      away: !enabled,
      ...(item ? {} : { missing: true }),
    });
  }
  return rows;
}

/**
 * P62-R10：房间话题（群聊「现在在聊什么」）——纯逻辑，不读盘、不联网。
 *
 * 规则（与 `lib/mobile-groups.js` 的注入/落盘约定配套）：
 *   · 房间级、不是角色私有记忆；`{text, by, mentioned, at, messageId}` 白名单；
 *   · 同一话题在 TTL 内合并：保留首条短句（≤80 字），只更新 `at`/`messageId` 并并入新提到的名字；
 *   · 超过 TTL，或新消息与当前话题无明显词面重叠 → 以新消息为话题；
 *   · `mentioned` 只从 `@名字` 与房间成员名里取，最多 5 个，不写路径/令牌/正文长段；
 *   · 空消息/空文本/非法形状 → 视为无话题。
 */

/** 只留一行、去控制字符、按码点截断（超长补「…」，总长仍 ≤ max）。 */
function topicText(value, max = GROUP_TOPIC_MAX_CHARS) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const points = Array.from(text);
  const limit = Math.max(1, Number(max) || GROUP_TOPIC_MAX_CHARS);
  if (points.length <= limit) return points.join('');
  return `${points.slice(0, limit - 1).join('')}…`;
}

/** 取首句（。！？!?；; 截断）并去掉句末标点；仍超长就截断。 */
function topicSentence(value, max = GROUP_TOPIC_MAX_CHARS) {
  const clean = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const cut = clean.search(/[。！？!?；;]/);
  const first = cut >= 0 ? clean.slice(0, cut) : clean;
  const body = first.replace(/[。！？!?；;：:，,]+$/u, '').trim();
  return topicText(body || clean, max);
}

/** 话题词面特征：ASCII 词（≥2）+ 中文二元组（单字保留）；用于判断「是不是还在聊同一件事」。 */
function topicFeatures(text) {
  const features = new Set();
  const words = String(text ?? '').toLowerCase().match(/[a-z0-9]+|[\u3400-\u9fff]+/g) || [];
  for (const word of words) {
    if (/^[a-z0-9]+$/.test(word)) {
      if (word.length >= 2) features.add(word);
      continue;
    }
    const chars = Array.from(word);
    if (chars.length === 1) features.add(word);
    else for (let i = 0; i < chars.length - 1; i += 1) features.add(chars[i] + chars[i + 1]);
  }
  return features;
}

/** 有新消息时，判断它和当前话题是不是「同一件事」：共享 ≥2 个特征，或共享 1 个且占短边 ≥1/4。 */
function topicRelated(currentText, nextText) {
  const a = topicFeatures(currentText);
  const b = topicFeatures(nextText);
  if (!a.size || !b.size) return topicText(currentText) === topicText(nextText);
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  if (!shared) return false;
  return shared >= 2 || shared / Math.min(a.size, b.size) >= 0.25;
}

/** 成员名列表：成员行可以是 `{name}` 或字符串；去重、截断。 */
function topicMemberNames(members) {
  const names = [];
  for (const item of Array.isArray(members) ? members : []) {
    const raw = typeof item === 'string' ? item : item?.name;
    const name = topicText(raw, MAX_NAME);
    if (!name || names.includes(name)) continue;
    names.push(name);
  }
  return names;
}

/** @名字 + 房间成员名 → mentioned（按出现位置，去重、排除发言者自己、最多 5 个）。 */
function mentionNames(text, members, by) {
  const body = String(text ?? '');
  const names = topicMemberNames(members).sort((x, y) => Array.from(y).length - Array.from(x).length);
  const hits = [];
  const add = (name, index) => {
    const clean = topicText(name, MAX_TOPIC_MENTION);
    if (!clean || clean === by || hits.some((item) => item.name === clean)) return;
    hits.push({ name: clean, index: Number.isFinite(index) ? index : 0 });
  };
  // @名字：优先认成员名（避免把「@小B你们看」整段当名字），否则取到标点/空白为止。
  for (const match of body.matchAll(/@/g)) {
    const rest = body.slice(match.index + 1);
    const known = names.find((name) => rest.startsWith(name));
    if (known) { add(known, match.index); continue; }
    const token = rest.match(/^[^\s@，,。.!！?？:：;；、"'“”‘’()（）\[\]【】<>《》]{1,40}/);
    if (token) add(token[0], match.index);
  }
  // 成员名出现在正文里也算提到（中文句子里常不写 @）。
  for (const name of names) {
    const at = body.indexOf(name);
    if (at >= 0) add(name, at);
  }
  return hits.sort((x, y) => x.index - y.index).slice(0, GROUP_TOPIC_MAX_MENTIONED).map((item) => item.name);
}

/**
 * 话题归一：合法返回白名单对象，空/非法返回 null（不带 TTL；TTL 由 topicOf 判）。
 * @returns {{text:string, by:string, mentioned:string[], at:string, messageId:string}|null}
 */
export function normalizeTopic(raw, { maxChars = GROUP_TOPIC_MAX_CHARS, maxMentioned = GROUP_TOPIC_MAX_MENTIONED } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!src) return null;
  const text = topicText(src.text, maxChars);
  if (!text) return null;
  const by = topicText(src.by, MAX_TOPIC_BY) || '群成员';
  const mentioned = [];
  const cap = Math.max(1, Math.min(GROUP_TOPIC_MAX_MENTIONED, Math.round(Number(maxMentioned)) || GROUP_TOPIC_MAX_MENTIONED));
  for (const item of Array.isArray(src.mentioned) ? src.mentioned : []) {
    const name = topicText(item, MAX_TOPIC_MENTION);
    if (!name || mentioned.includes(name)) continue;
    mentioned.push(name);
    if (mentioned.length >= cap) break;
  }
  const at = Number.isFinite(Number(src.at)) ? Number(src.at) : Date.parse(String(src.at ?? ''));
  if (!Number.isFinite(at) || at <= 0) return null;
  const messageId = safeToken(src.messageId, 80);
  return {
    text,
    by,
    mentioned,
    at: new Date(at).toISOString(),
    messageId: GROUP_MESSAGE_ID_RE.test(messageId) ? messageId : '',
  };
}

/**
 * 房间当前话题：没有/空/过期（默认 30 分钟）都返回 null；调用方据此决定注不注入。
 * @param {{topic?:object}} room
 * @param {{now?:number, ttlMs?:number}} [options]
 */
export function topicOf(room, { now = Date.now(), ttlMs = GROUP_TOPIC_TTL_MS } = {}) {
  const topic = normalizeTopic(room && typeof room === 'object' ? room.topic : null);
  if (!topic) return null;
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const ttl = Math.max(1, Number(ttlMs) || GROUP_TOPIC_TTL_MS);
  const started = Date.parse(topic.at);
  if (!Number.isFinite(started) || at - started > ttl) return null;
  return topic;
}

/** 注入用的一行：`当前话题：<text>（<by>提起；提到 a、b）`；无话题返回空串。 */
export function topicLine(topic, { maxMentioned = GROUP_TOPIC_MAX_MENTIONED } = {}) {
  const clean = normalizeTopic(topic);
  if (!clean) return '';
  const cap = Math.max(0, Math.min(GROUP_TOPIC_MAX_MENTIONED, Math.round(Number(maxMentioned)) || GROUP_TOPIC_MAX_MENTIONED));
  const names = clean.mentioned.slice(0, cap);
  const tail = names.length ? `${clean.by}提起；提到 ${names.join('、')}` : `${clean.by}提起`;
  return `当前话题：${clean.text}（${tail}）`;
}

/**
 * 来了一条新群消息：返回更新后的话题（不就读入参的 topic 本身）。
 * TTL 内且词面相关 → 合并（text 保留首条短句，at/messageId 更新，mentioned 并入）；
 * 过期/换话题 → 以这条消息为话题；空文本 → null。
 *
 * @param {object|null} topic 当前话题（可为空）
 * @param {{text?:string, id?:string, role?:string, name?:string, characterId?:string}} message
 * @param {{now?:number, members?:Array<string|{name:string}>, ttlMs?:number, maxChars?:number}} [options]
 */
export function noteTopic(topic, message, {
  now = Date.now(), members = [], ttlMs = GROUP_TOPIC_TTL_MS, maxChars = GROUP_TOPIC_MAX_CHARS,
} = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const src = message && typeof message === 'object' ? message : null;
  const body = String(src?.text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!body) return null;
  const by = String(src?.role) === 'owner'
    ? '主人'
    : (topicText(src?.name, MAX_TOPIC_BY) || topicText(src?.characterId, MAX_TOPIC_BY) || '群成员');
  const messageId = safeToken(src?.id, 80);
  const mentioned = mentionNames(body, members, by);
  const prev = topicOf({ topic }, { now: at, ttlMs });
  if (prev && topicRelated(prev.text, body)) {
    const merged = [...prev.mentioned];
    for (const name of mentioned) if (!merged.includes(name)) merged.push(name);
    return {
      ...prev,
      mentioned: merged.slice(0, GROUP_TOPIC_MAX_MENTIONED),
      at: new Date(at).toISOString(),
      messageId: GROUP_MESSAGE_ID_RE.test(messageId) ? messageId : prev.messageId,
    };
  }
  const text = topicSentence(body, maxChars);
  if (!text) return null;
  return {
    text,
    by,
    mentioned,
    at: new Date(at).toISOString(),
    messageId: GROUP_MESSAGE_ID_RE.test(messageId) ? messageId : '',
  };
}

/** 接口用的房间白名单：不含目录/路径/令牌；成员用 memberRows，话题只给白名单字段。 */
export function publicRoom(room, { characters = [], now = Date.now() } = {}) {
  const src = room && typeof room === 'object' ? room : {};
  const rows = memberRows(src, characters);
  return {
    id: String(src.id ?? ''),
    name: String(src.name ?? ''),
    // P65-R10：群备注 / 我在本群昵称（旧 groups.json 没有 → 空串，读时补默认）。
    remark: safeText(src.remark, 30),
    myAlias: safeText(src.alias, 20),
    // P65-R18-fix7：群头像版本（空 = 没有头像 → 页面回退成员叠图）。
    hasAvatar: Boolean(safeText(src.avatarVersion, MAX_AVATAR_VERSION)),
    avatarVersion: safeText(src.avatarVersion, MAX_AVATAR_VERSION),
    ownerId: String(src.ownerId ?? GROUP_OWNER_ID),
    settings: normalizeRoomSettings(src.settings),
    members: rows,
    memberCount: rows.length,
    enabledCount: rows.filter((row) => row.enabled && !row.missing).length,
    awayCount: rows.filter((row) => row.away).length,
    createdAt: String(src.createdAt ?? ''),
    updatedAt: String(src.updatedAt ?? ''),
    topic: topicOf(src, { now }),
    now: isoOf(now),
  };
}

function timesOf(state) {
  const list = Array.isArray(state) ? state : (Array.isArray(state?.replies) ? state.replies : []);
  return list.map((item) => Number(item)).filter((n) => Number.isFinite(n) && n > 0);
}

function dispatchesOf(state) {
  const list = Array.isArray(state) ? state : (Array.isArray(state?.dispatches) ? state.dispatches : []);
  return list.map((item) => Number(item)).filter((n) => Number.isFinite(n) && n > 0);
}

function fail(code, reason, until = 0) {
  return { ok: false, code, reason: String(reason ?? ''), until: Number.isFinite(Number(until)) ? Number(until) : 0 };
}

function roomProblem(room) {
  if (!room || typeof room !== 'object') return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', 0);
  if (room.enabled === false) return fail('GROUP_DISABLED', '群聊现在是关着的', 0);
  return null;
}

function rateProblem(times, now, minuteMax, hourMax) {
  const inMinute = times.filter((at) => now - at < MINUTE_MS);
  if (inMinute.length >= minuteMax) {
    const oldest = Math.min(...inMinute);
    return fail('GROUP_RATE_LIMIT', `一分钟最多 ${minuteMax} 句，等一会儿再说`, oldest + MINUTE_MS);
  }
  const inHour = times.filter((at) => now - at < HOUR_MS);
  if (inHour.length >= hourMax) {
    const oldest = Math.min(...inHour);
    return fail('GROUP_RATE_LIMIT', `一小时最多 ${hourMax} 句，歇一歇`, oldest + HOUR_MS);
  }
  return null;
}

/**
 * 角色要在这个房间发言前的判定。
 * @param {{room:object, characterId:string, now?:number,
 *   state?:{replies?:number[]}|number[], text?:string}} input
 * @returns {{ok:true, code:'', reason:'', until:0}|{ok:false, code:string, reason:string, until:number}}
 */
export function evaluateSpeech({ room, characterId, now = Date.now(), state = null, text = '' } = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const problem = roomProblem(room);
  if (problem) return problem;
  const id = String(characterId ?? '').trim();
  if (!isMember(room, id)) return fail('GROUP_NOT_MEMBER', '这个角色不在群里', 0);
  const body = String(text ?? '').trim();
  if (!body) return fail('GROUP_MESSAGE_INVALID', '要说的话不能为空', 0);
  const settings = normalizeRoomSettings(room.settings);
  const chars = Array.from(body).length;
  if (chars > settings.maxChars) {
    return fail('GROUP_TOO_LONG', `群里一条最多 ${settings.maxChars} 字（这句 ${chars} 字）`, 0);
  }
  const times = timesOf(state);
  const rate = rateProblem(times, at, settings.maxRepliesPerMinute, settings.maxPerHour);
  if (rate) return rate;
  const last = times.length ? Math.max(...times) : 0;
  if (last && at - last < settings.cooldownMs) {
    return fail('GROUP_CHARACTER_SILENT', `刚说过话，隔 ${Math.ceil(settings.cooldownMs / 1000)} 秒再说`, last + settings.cooldownMs);
  }
  return { ok: true, code: '', reason: '', until: 0 };
}

/** 记一次已通过的发言（返回新 state，不改入参）。 */
export function noteSpeech(state, now = Date.now(), { keep = SPEECH_KEEP } = {}) {
  const times = timesOf(state);
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const next = [...times, at].slice(-Math.max(1, Number(keep) || SPEECH_KEEP));
  return { replies: next };
}

/**
 * 主人消息投递给某个角色前的节流（每房间每角色）。
 * @returns 同 evaluateSpeech 的形状
 */
export function evaluateDispatch({ room, characterId, now = Date.now(), state = null } = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const problem = roomProblem(room);
  if (problem) return problem;
  const id = String(characterId ?? '').trim();
  if (!isMember(room, id)) return fail('GROUP_NOT_MEMBER', '这个角色不在群里', 0);
  const settings = normalizeRoomSettings(room.settings);
  const times = dispatchesOf(state);
  const inMinute = times.filter((t) => at - t < MINUTE_MS);
  if (inMinute.length >= settings.maxDispatchesPerMinute) {
    return fail('GROUP_RATE_LIMIT', `一分钟最多投递 ${settings.maxDispatchesPerMinute} 次`, Math.min(...inMinute) + MINUTE_MS);
  }
  const inHour = times.filter((t) => at - t < HOUR_MS);
  if (inHour.length >= settings.maxDispatchesPerHour) {
    return fail('GROUP_RATE_LIMIT', `一小时最多投递 ${settings.maxDispatchesPerHour} 次`, Math.min(...inHour) + HOUR_MS);
  }
  return { ok: true, code: '', reason: '', until: 0 };
}

/** 记一次已投递成功（返回新 state，不改入参）。 */
export function noteDispatch(state, now = Date.now(), { keep = DISPATCH_KEEP } = {}) {
  const times = dispatchesOf(state);
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const next = [...times, at].slice(-Math.max(1, Number(keep) || DISPATCH_KEEP));
  return { dispatches: next };
}

/**
 * 互聊链：`depth` 是这条新消息的链深（回主人 = 0）。
 * 关掉互聊或超过 maxChainDepth 都不许说（GROUP_CHARACTER_SILENT，带可读原因）。
 */
export function evaluateChain({ room, depth = 0 } = {}) {
  const problem = roomProblem(room);
  if (problem) return problem;
  const settings = normalizeRoomSettings(room.settings);
  const d = clampInt(depth, 0, MAX_CHAIN_DEPTH_STORED, 0);
  if (settings.allowCharacterToCharacter !== true) {
    return fail('GROUP_CHARACTER_SILENT', '角色互聊关着，只能回应主人', 0);
  }
  if (d > settings.maxChainDepth) {
    return fail('GROUP_CHARACTER_SILENT', `接话链到 ${settings.maxChainDepth} 层了，歇一歇`, 0);
  }
  return { ok: true, code: '', reason: '', until: 0 };
}

/**
 * 群消息白名单形状（落盘与手机/电脑广播共用）。
 * P65-R9：可选 `image:{id,mime,bytes}` / `file:{id,mime,bytes,name}`——只有元数据，
 * **绝不带宿主路径**；没有就完全不长这两个键（旧消息形状逐字不变）。
 * @returns {{ok:true, message:object}|{ok:false, code:string, error:string, hint:string}}
 */
export const GROUP_IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
export const GROUP_FILE_MIMES = Object.freeze([
  'application/pdf', 'text/plain', 'text/markdown', 'application/zip', 'application/x-zip-compressed',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'video/mp4', 'video/webm', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/x-m4a',
]);
export const GROUP_FILE_MAX_BYTES = 20 * 1024 * 1024;

function mediaMeta(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!src) return null;
  const id = safeToken(src.id, 64);
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return null;
  const mime = String(src.mime ?? '').trim().toLowerCase();
  const bytes = Math.round(Number(src.bytes));
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > GROUP_FILE_MAX_BYTES) return null;
  return { id, mime, bytes };
}

function groupImageOf(raw) {
  const meta = mediaMeta(raw);
  if (!meta || !GROUP_IMAGE_MIMES.includes(meta.mime)) return null;
  return meta;
}

function groupFileOf(raw) {
  const meta = mediaMeta(raw);
  if (!meta || !GROUP_FILE_MIMES.includes(meta.mime)) return null;
  const name = safeText(raw?.name, 120) || '文件';
  return { ...meta, name };
}

export function messageShape(raw = {}, { now = Date.now() } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const id = safeToken(src.id, 80) || '';
  if (!id || !GROUP_MESSAGE_ID_RE.test(id)) {
    return { ok: false, code: 'GROUP_MESSAGE_INVALID', error: '群消息缺少合法 id', hint: '重连一次' };
  }
  const roomId = normalizeRoomId(src.roomId);
  if (!roomId) {
    return { ok: false, code: 'GROUP_ROOM_NOT_FOUND', error: '群消息缺少房间 id', hint: '刷新群列表再试' };
  }
  const role = String(src.role ?? '').trim();
  if (role !== 'owner' && role !== 'character') {
    return { ok: false, code: 'GROUP_MESSAGE_INVALID', error: '群消息角色不对', hint: '只认 owner / character' };
  }
  const characterId = role === 'character' ? safeToken(src.characterId, 80) : '';
  if (role === 'character' && !characterId) {
    return { ok: false, code: 'GROUP_MESSAGE_INVALID', error: '角色消息缺少角色 id', hint: '刷新角色列表再试' };
  }
  const text = Array.from(String(src.text ?? '').replace(/\u0000/g, '').replace(/\r\n/g, '\n').trim())
    .slice(0, GROUP_MAX_TEXT)
    .join('');
  if (!text) {
    return { ok: false, code: 'GROUP_MESSAGE_INVALID', error: '群消息正文为空', hint: '至少说一句话' };
  }
  const replyTo = safeToken(src.replyTo, MAX_REPLY_TO);
  const chainDepth = clampInt(src.chainDepth, 0, MAX_CHAIN_DEPTH_STORED, 0);
  const image = groupImageOf(src.image);
  const file = groupFileOf(src.file);
  return {
    ok: true,
    message: {
      id,
      at: isoOf(src.at, Number(now) || Date.now()),
      roomId,
      role,
      characterId,
      name: safeText(src.name, MAX_NAME) || (role === 'owner' ? '主人' : characterId),
      avatarVersion: role === 'character' ? safeToken(src.avatarVersion, MAX_AVATAR_VERSION) : '',
      text,
      replyTo,
      chainDepth,
      ...(image ? { image } : {}),
      ...(file ? { file } : {}),
    },
  };
}
