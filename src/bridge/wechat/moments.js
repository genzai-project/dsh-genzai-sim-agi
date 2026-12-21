/**
 * @file src/bridge/wechat/moments.js
 * @role P73-S6：微信朋友圈服务——只读快照、手动点赞/评论/发布门控、每日上限、幂等键、未知锁、审计；自动三项（默认全关）
 * @exports WECHAT_MANUAL_DAILY_CAPS, createWechatMomentsService, hashMomentId, hashWechatText
 * @note 快照来自 helper 的 GET /v1/moments（helper 会写 <helperDataDir>/moments/latest.json；本服务刷新后也原子写同一路径），
 *       不写聊天记忆。所有公开动作只在主人开启对应开关后执行；默认 autoLike/autoComment/autoPublish 全关：
 *       processAuto 在默认配置下不调 helper、不调 decider、不写任何文件。
 *       每日计数按本地自然日（与 S1 localDayKey/checkDailyLimit 同源）持久化在 <dataRoot>/state/wechat-moments.json，
 *       重启不清零；跨日自动按新的一天从 0 计。失败不自动重试；结果未知（SEND_UNKNOWN/timeout）加锁，刷新快照看到已生效才解锁。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { normalizeWechatConfig } from '../../wechat/config.js';
import { localDayKey, checkDailyLimit } from '../../wechat/limits.js';
import { isValidClientMsgId } from '../../wechat/protocol.js';
import { SENSITIVE_RE } from '../../sensitive.js';
import { atomicWriteJsonFile, readJsonFile, ensurePrivateDir } from './file-store.js';

export const WECHAT_MANUAL_DAILY_CAPS = Object.freeze({ manualLike: 20, manualComment: 10, manualPublish: 3 });
const AUTO_KINDS = Object.freeze(['autoLike', 'autoComment', 'autoPublish']);
const SEEN_CAP = 1000;
const UNKNOWN_LOCK_TTL_MS = 10 * 60 * 1000;
const AUTO_PUBLISH_FAIL_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MAX_MOMENT_TEXT = 2000;
const MAX_COMMENT_TEXT = 400;
const MAX_PUBLISH_TEXT = 1500;
const MAX_ID_CHARS = 200;

function isPlainObject(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code: String(code || 'WECHAT_HELPER_ERROR'), error: String(error ?? ''), hint: String(hint ?? ''), ...extra };
}
export function hashMomentId(momentId) {
  const text = String(momentId ?? '');
  if (!text) return '';
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}
export function hashWechatText(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}
function safeId(v) {
  return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= MAX_ID_CHARS && !/[\u0000-\u001f\u007f]/.test(v);
}
function publicMoment(raw) {
  return {
    momentId: String(raw.momentId ?? ''),
    authorName: typeof raw.authorName === 'string' ? raw.authorName.slice(0, 60) : '',
    text: typeof raw.text === 'string' ? raw.text.slice(0, MAX_MOMENT_TEXT) : '',
    timestamp: Number(raw.timestamp) || 0,
    media: Array.isArray(raw.media) ? raw.media.slice(0, 12).map((m) => ({ mediaId: String(m?.mediaId ?? ''), type: String(m?.type ?? ''), mime: String(m?.mime ?? ''), width: Number(m?.width) || 0, height: Number(m?.height) || 0 })) : [],
    likeCount: Math.max(0, Number(raw.likeCount) || 0),
    likedByMe: raw.likedByMe === true,
    comments: Array.isArray(raw.comments) ? raw.comments.slice(0, 32).map((c) => ({ commentId: String(c?.commentId ?? ''), authorName: typeof c?.authorName === 'string' ? c.authorName.slice(0, 40) : '', text: typeof c?.text === 'string' ? c.text.slice(0, 500) : '', timestamp: Number(c?.timestamp) || 0 })) : [],
    cursor: typeof raw.cursor === 'string' ? raw.cursor : '',
  };
}
/** 本地快照内部形态：多带 authorId（只用于过滤自己发的动态；wx_list_moments 输出时再剥掉）。 */
function internalMoment(raw) {
  return { ...publicMoment(raw), authorId: typeof raw.authorId === 'string' ? raw.authorId.slice(0, 128) : '' };
}

/**
 * @param {object} options
 * @param {string} options.dataRoot
 * @param {() => any} options.getWechatConfig 返回 wechat 块（或 {wechat:{...}}）
 * @param {object} options.helper createWechatHelperClient 实例（只用到 listMoments/likeMoment/commentMoment/publishMoment）
 * @param {object} [options.audit] createWechatAudit 实例
 * @param {() => number} [options.now]
 * @param {object} [options.manualDailyCaps] 覆盖手动每日上限（测试用）
 * @param {(input:{kind:string,moment:object|null,recent?:object[],config:object,now:number})=>any} [options.decider] 自动动作决策器（真实接入点；默认无 → 不动作）
 * @param {number} [options.maxAutoEvaluatePerRun] 每类每次最多评估候选数（默认 3）
 * @param {number} [options.maxAutoActionsPerRun] 每类每次最多执行动作数（默认 1）
 */
export function createWechatMomentsService(options = {}) {
  const { dataRoot, helper, audit = null, decider = null, log = () => {} } = options;
  if (!dataRoot) throw new Error('createWechatMomentsService: 缺少 dataRoot');
  if (!helper) throw new Error('createWechatMomentsService: 缺少 helper');
  const rootAbs = path.resolve(String(dataRoot));
  const snapshotFile = path.join(rootAbs, 'wechat', 'moments', 'latest.json');
  const stateFile = path.join(rootAbs, 'state', 'wechat-moments.json');
  const stateDir = path.join(rootAbs, 'state');
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const nowMs = () => { try { const n = Number(nowFn()); return Number.isFinite(n) ? n : Date.now(); } catch { return Date.now(); } };
  const manualCaps = { ...WECHAT_MANUAL_DAILY_CAPS, ...(isPlainObject(options.manualDailyCaps) ? options.manualDailyCaps : {}) };
  const maxEvaluatePerRun = Number.isInteger(Number(options.maxAutoEvaluatePerRun)) && Number(options.maxAutoEvaluatePerRun) > 0 ? Math.min(20, Number(options.maxAutoEvaluatePerRun)) : 3;
  const maxActionsPerRun = Number.isInteger(Number(options.maxAutoActionsPerRun)) && Number(options.maxAutoActionsPerRun) > 0 ? Math.min(5, Number(options.maxAutoActionsPerRun)) : 1;
  const getConfigRaw = typeof options.getWechatConfig === 'function' ? options.getWechatConfig : () => ({});
  const readCfg = () => {
    try {
      const raw = getConfigRaw();
      return normalizeWechatConfig(isPlainObject(raw?.wechat) ? raw.wechat : raw);
    } catch { return normalizeWechatConfig({}); }
  };
  const lock = { running: false };
  let stateCache = null;

  // ── 持久化状态（每日计数 + 候选去重 + 未知锁 + 自动发布失败冷却）────────────────────
  function loadState() {
    if (stateCache) return stateCache;
    const read = readJsonFile(stateFile, null);
    const raw = read.exists && !read.error && isPlainObject(read.value) ? read.value : {};
    stateCache = {
      version: 1,
      daily: isPlainObject(raw.daily) ? raw.daily : {},
      seen: {
        autoLike: Array.isArray(raw.seen?.autoLike) ? raw.seen.autoLike.filter((x) => typeof x === 'string').slice(-SEEN_CAP) : [],
        autoComment: Array.isArray(raw.seen?.autoComment) ? raw.seen.autoComment.filter((x) => typeof x === 'string').slice(-SEEN_CAP) : [],
      },
      unknown: isPlainObject(raw.unknown) ? raw.unknown : {},
      autoPublishCooldownUntil: Number(raw.autoPublishCooldownUntil) || 0,
      lastRun: isPlainObject(raw.lastRun) ? raw.lastRun : null,
    };
    return stateCache;
  }
  function saveState() {
    try {
      ensurePrivateDir(stateDir);
      const st = loadState();
      // 只保留最近 7 天的计数
      const days = Object.keys(st.daily).sort().slice(-7);
      const daily = {};
      for (const d of days) daily[d] = st.daily[d];
      atomicWriteJsonFile(stateFile, { ...st, daily, updatedAt: nowMs() });
      return true;
    } catch (error) {
      log(`[wechat] moments state save failed: ${error?.name || 'Error'}`);
      return false;
    }
  }
  function usedToday(action) {
    const st = loadState();
    const day = localDayKey(nowMs());
    return Math.max(0, Math.floor(Number(st.daily[day]?.[action]) || 0));
  }
  function recordDaily(action) {
    const st = loadState();
    const day = localDayKey(nowMs());
    if (!isPlainObject(st.daily[day])) st.daily[day] = {};
    st.daily[day][action] = (Number(st.daily[day][action]) || 0) + 1;
    saveState();
    return st.daily[day][action];
  }
  function checkDaily(action, maxPerDay) {
    return checkDailyLimit({ action, used: usedToday(action), maxPerDay, now: nowMs() });
  }

  // ── 快照 ─────────────────────────────────────────────────────────────────────
  function readSnapshot() {
    const read = readJsonFile(snapshotFile, null);
    if (!read.exists || read.error || !isPlainObject(read.value) || !Array.isArray(read.value.moments)) return null;
    const moments = [];
    for (const m of read.value.moments) {
      if (!isPlainObject(m) || typeof m.momentId !== 'string' || !m.momentId.trim()) continue;
      moments.push(internalMoment(m));
    }
    return { moments, updatedAt: typeof read.value.updatedAt === 'string' ? read.value.updatedAt : '', fetchedAt: Number(read.value.fetchedAt) || 0 };
  }
  function writeSnapshot(moments, atMs) {
    try {
      ensurePrivateDir(path.dirname(snapshotFile));
      atomicWriteJsonFile(snapshotFile, { version: 1, updatedAt: new Date(atMs).toISOString(), fetchedAt: atMs, count: moments.length, moments });
      return true;
    } catch (error) {
      log(`[wechat] moments snapshot write failed: ${error?.name || 'Error'}`);
      return false;
    }
  }
  /** 从 helper 拉最新一页（limit ≤ 50），校验后写快照。 */
  async function refresh() {
    if (typeof helper.listMoments !== 'function') return fail('WECHAT_HELPER_ERROR', '小助手客户端不支持读取朋友圈', '更新小助手客户端/小助手版本');
    let res;
    try { res = await helper.listMoments({ limit: 50 }); } catch { res = fail('WECHAT_HELPER_ERROR', '读取朋友圈异常', '查看桥接/小助手日志'); }
    if (!res || res.ok !== true) {
      const r = res || fail('WECHAT_HELPER_ERROR', '读取朋友圈失败', '查看小助手日志');
      return fail(r.code || 'WECHAT_HELPER_ERROR', r.error || '读取朋友圈失败', r.hint || '查看小助手日志；不会编造朋友圈内容', { dispatched: r.dispatched === true });
    }
    const moments = [];
    for (const m of res.moments || []) {
      if (!isPlainObject(m) || typeof m.momentId !== 'string' || !m.momentId.trim()) continue;
      moments.push(internalMoment(m));
    }
    const at = nowMs();
    writeSnapshot(moments, at);
    return { ok: true, moments, fetchedAt: at, updatedAt: new Date(at).toISOString() };
  }

  async function ensureSnapshot({ allowRefresh = true } = {}) {
    const snap = readSnapshot();
    if (snap) return { ok: true, ...snap, fromCache: true };
    if (!allowRefresh) return fail('WECHAT_MOMENTS_NOT_FOUND', '还没有朋友圈快照', '先调用 wx_list_moments(refresh=true) 拉取');
    const r = await refresh();
    if (!r.ok) return r;
    return { ok: true, moments: r.moments, updatedAt: r.updatedAt, fetchedAt: r.fetchedAt, fromCache: false };
  }

  async function list({ refresh: doRefresh = false } = {}) {
    const cfg = readCfg();
    if (!cfg.moments.read) {
      return fail('WECHAT_MOMENTS_READ_DISABLED', '朋友圈读取已关闭（wechat.moments.read=false）', '主人可在微信页开启「朋友圈读取」后再试；不会绕过开关读取');
    }
    let r;
    if (doRefresh) r = await refresh();
    else r = await ensureSnapshot();
    if (!r.ok) return r;
    const snapAt = r.fetchedAt || 0;
    const stale = snapAt > 0 ? (nowMs() - snapAt) > 30 * 60 * 1000 : true;
    return {
      ok: true, tool: 'wx_list_moments', readOnly: true,
      moments: r.moments.map(publicMoment), count: r.moments.length,
      snapshot: { updatedAt: r.updatedAt || '', fetchedAt: snapAt, stale, fromCache: r.fromCache === true },
      note: '只读快照摘要；完整正文可读，作者 wxid 不返回。需要最新内容传 refresh=true。',
    };
  }

  async function findRawMoment(momentId) {
    let snap = readSnapshot();
    let raw = snap ? snap.moments.find((m) => m.momentId === momentId) : null;
    if (!raw) {
      // 快照里没有：尝试刷新一次（可能刚发布）；仍没有则明确不存在。
      const r = await refresh();
      if (r.ok) raw = r.moments.find((m) => m.momentId === momentId) || null;
    }
    return raw;
  }
  /** 记录/清除未知锁 */
  function lockedUnknown(key, at) {
    const st = loadState();
    const rec = st.unknown[key];
    if (!rec) return false;
    if (at - Number(rec.at || 0) > UNKNOWN_LOCK_TTL_MS) { delete st.unknown[key]; saveState(); return false; }
    return rec;
  }
  function setUnknownLock(key, action, at) {
    const st = loadState();
    st.unknown[key] = { action, at };
    saveState();
  }
  function clearUnknownLock(key) {
    const st = loadState();
    if (st.unknown[key]) { delete st.unknown[key]; saveState(); }
  }
  function newClientMsgId(prefix, ts) {
    for (let i = 0; i < 5; i += 1) {
      const id = `${prefix}-${Math.floor(ts).toString(36)}-${crypto.randomBytes(8).toString('hex')}`;
      if (isValidClientMsgId(id)) return id;
    }
    return `${prefix}-${crypto.randomBytes(16).toString('hex')}`;
  }
  function auditAction(entry) {
    if (!audit || typeof audit.record !== 'function') return;
    try { audit.record(entry); } catch { /* 审计写失败不影响已确定的结果，也不把正文写日志 */ }
  }
  function updateSnapshotMoment(momentId, mutate) {
    const snap = readSnapshot();
    if (!snap) return;
    const moments = snap.moments.map((m) => (m.momentId === momentId ? mutate({ ...m }) : m));
    writeSnapshot(moments, snap.fetchedAt || nowMs());
  }

  // ── 内部动作（手动工具与自动流程共用；调用方负责开关/存在性/敏感校验）────────────────
  async function doLike({ momentId, source = 'tool', clientMsgId } = {}) {
    const at = nowMs();
    const cfg = readCfg();
    const key = `like:${hashMomentId(momentId)}`;
    if (lockedUnknown(key, at)) {
      return fail('WECHAT_SEND_UNKNOWN', '这条动态上一次点赞结果未知，已暂停再次点赞', '先用 wx_list_moments(refresh=true) 只读确认是否已点赞；确认未点赞后等锁过期或由主人处理；不会自动重试');
    }
    const cap = checkDaily('manualLike', manualCaps.manualLike);
    if (!cap.allowed) return fail('WECHAT_DAILY_LIMIT', '朋友圈手动点赞达到今日上限', `今天最多 ${cap.maxPerDay} 次；明天再试`, { retryAfterMs: cap.retryAfterMs, daily: cap });
    const cid = clientMsgId || newClientMsgId('wml', at);
    recordDaily('manualLike');
    let res;
    try { res = await helper.likeMoment(momentId, { clientMsgId: cid }); } catch { res = fail('WECHAT_SEND_UNKNOWN', '点赞调用异常，结果未知', '先刷新快照只读确认', { uncertain: true }); }
    if (res && res.ok === true && res.result) {
      clearUnknownLock(key);
      updateSnapshotMoment(momentId, (m) => ({ ...m, likedByMe: true, likeCount: m.likedByMe ? m.likeCount : m.likeCount + 1 }));
      auditAction({ source: source === 'auto' ? 'auto' : 'tool', action: 'moment-like', sessionKey: `${source === 'auto' ? 'auto' : 'manual'}:${momentId}`, moment: hashMomentId(momentId), ok: true, code: '', channel: res.result.channel, foregroundTouched: res.result.foregroundTouched === true, sent: 1 });
      return { ok: true, action: 'like', momentId, liked: true, channel: res.result.channel, foregroundTouched: res.result.foregroundTouched === true, deduplicated: res.result.deduplicated === true, daily: { used: usedToday('manualLike'), maxPerDay: manualCaps.manualLike } };
    }
    const r = res || fail('WECHAT_SEND_UNKNOWN', '点赞结果未知', '先刷新快照只读确认');
    const uncertain = r.uncertain === true || r.code === 'WECHAT_SEND_UNKNOWN' || r.code === 'WECHAT_TIMEOUT' || r.code === 'WECHAT_SEND_IN_PROGRESS';
    if (uncertain) setUnknownLock(key, 'like', at);
    auditAction({ source: source === 'auto' ? 'auto' : 'tool', action: 'moment-like', sessionKey: `${source === 'auto' ? 'auto' : 'manual'}:${momentId}`, moment: hashMomentId(momentId), ok: false, code: uncertain ? 'WECHAT_SEND_UNKNOWN' : (r.code || 'WECHAT_HELPER_ERROR'), channel: r.channel || '', foregroundTouched: r.foregroundTouched === true, sent: 0, failed: 1 });
    if (uncertain) return fail('WECHAT_SEND_UNKNOWN', r.error || '点赞结果未知', '不要重复点赞；先用 wx_list_moments(refresh=true) 只读确认是否已点赞');
    return fail(r.code || 'WECHAT_HELPER_ERROR', r.error || '点赞失败', r.hint || '失败不自动重试；如实告知用户');
  }

  async function doComment({ momentId, text, replyToCommentId, source = 'tool', clientMsgId } = {}) {
    const at = nowMs();
    const key = `comment:${hashMomentId(momentId)}:${hashWechatText(text)}`;
    if (lockedUnknown(key, at)) {
      return fail('WECHAT_SEND_UNKNOWN', '这条评论上一次结果未知，已暂停重发', '先用 wx_list_moments(refresh=true) 只读确认；不会自动重试');
    }
    const cap = checkDaily('manualComment', manualCaps.manualComment);
    if (!cap.allowed) return fail('WECHAT_DAILY_LIMIT', '朋友圈评论达到今日上限', `今天最多 ${cap.maxPerDay} 次；明天再试`, { retryAfterMs: cap.retryAfterMs, daily: cap });
    const cid = clientMsgId || newClientMsgId('wmc', at);
    recordDaily('manualComment');
    let res;
    try { res = await helper.commentMoment(momentId, { text, replyToCommentId, clientMsgId: cid }); } catch { res = fail('WECHAT_SEND_UNKNOWN', '评论调用异常，结果未知', '先刷新快照只读确认', { uncertain: true }); }
    if (res && res.ok === true && res.result) {
      clearUnknownLock(key);
      updateSnapshotMoment(momentId, (m) => ({ ...m, comments: [...m.comments, { commentId: res.result.commentId, authorName: '我', text, timestamp: at }].slice(-64) }));
      auditAction({ source: source === 'auto' ? 'auto' : 'tool', action: 'moment-comment', sessionKey: `${source === 'auto' ? 'auto' : 'manual'}:${momentId}`, moment: hashMomentId(momentId), ok: true, code: '', channel: res.result.channel, foregroundTouched: res.result.foregroundTouched === true, sent: 1 });
      return { ok: true, action: 'comment', momentId, commentId: res.result.commentId, channel: res.result.channel, foregroundTouched: res.result.foregroundTouched === true, deduplicated: res.result.deduplicated === true, daily: { used: usedToday('manualComment'), maxPerDay: manualCaps.manualComment } };
    }
    const r = res || fail('WECHAT_SEND_UNKNOWN', '评论结果未知', '先刷新快照只读确认');
    const uncertain = r.uncertain === true || r.code === 'WECHAT_SEND_UNKNOWN' || r.code === 'WECHAT_TIMEOUT' || r.code === 'WECHAT_SEND_IN_PROGRESS';
    if (uncertain) setUnknownLock(key, 'comment', at);
    auditAction({ source: source === 'auto' ? 'auto' : 'tool', action: 'moment-comment', sessionKey: `${source === 'auto' ? 'auto' : 'manual'}:${momentId}`, moment: hashMomentId(momentId), ok: false, code: uncertain ? 'WECHAT_SEND_UNKNOWN' : (r.code || 'WECHAT_HELPER_ERROR'), channel: r.channel || '', foregroundTouched: r.foregroundTouched === true, sent: 0, failed: 1 });
    if (uncertain) return fail('WECHAT_SEND_UNKNOWN', r.error || '评论结果未知', '不要重复评论；先用 wx_list_moments(refresh=true) 只读确认');
    return fail(r.code || 'WECHAT_HELPER_ERROR', r.error || '评论失败', r.hint || '失败不自动重试；如实告知用户');
  }

  async function doPublish({ text, imageIds = [], imagePaths = [], source = 'tool', clientMsgId } = {}) {
    const at = nowMs();
    const key = 'publish:last';
    if (lockedUnknown(key, at)) {
      return fail('WECHAT_SEND_UNKNOWN', '上一次发布朋友圈结果未知，已暂停再次发布', '先只读确认朋友圈是否已发出；不会自动重试');
    }
    const cap = checkDaily('manualPublish', manualCaps.manualPublish);
    if (!cap.allowed) return fail('WECHAT_DAILY_LIMIT', '朋友圈发布达到今日上限', `今天最多 ${cap.maxPerDay} 次；明天再试`, { retryAfterMs: cap.retryAfterMs, daily: cap });
    const cid = clientMsgId || newClientMsgId('wmp', at);
    recordDaily('manualPublish');
    let res;
    try {
      res = await helper.publishMoment({ ...(typeof text === 'string' && text ? { text } : {}), ...(Array.isArray(imagePaths) && imagePaths.length ? { mediaPaths: imagePaths } : {}), clientMsgId: cid });
    } catch { res = fail('WECHAT_SEND_UNKNOWN', '发布调用异常，结果未知', '先只读确认朋友圈是否已发出', { uncertain: true }); }
    if (res && res.ok === true && res.result) {
      clearUnknownLock(key);
      auditAction({ source: source === 'auto' ? 'auto' : 'tool', action: 'moment-publish', sessionKey: `${source === 'auto' ? 'auto' : 'manual'}:publish`, moment: hashMomentId(res.result.momentId), ok: true, code: '', channel: res.result.channel, foregroundTouched: res.result.foregroundTouched === true, sent: 1 });
      return { ok: true, action: 'publish', momentId: res.result.momentId, channel: res.result.channel, foregroundTouched: res.result.foregroundTouched === true, deduplicated: res.result.deduplicated === true, daily: { used: usedToday('manualPublish'), maxPerDay: manualCaps.manualPublish } };
    }
    const r = res || fail('WECHAT_SEND_UNKNOWN', '发布结果未知', '先只读确认');
    const uncertain = r.uncertain === true || r.code === 'WECHAT_SEND_UNKNOWN' || r.code === 'WECHAT_TIMEOUT' || r.code === 'WECHAT_SEND_IN_PROGRESS';
    if (uncertain) setUnknownLock(key, 'publish', at);
    auditAction({ source: source === 'auto' ? 'auto' : 'tool', action: 'moment-publish', sessionKey: `${source === 'auto' ? 'auto' : 'manual'}:publish`, moment: '', ok: false, code: uncertain ? 'WECHAT_SEND_UNKNOWN' : (r.code || 'WECHAT_HELPER_ERROR'), channel: r.channel || '', foregroundTouched: r.foregroundTouched === true, sent: 0, failed: 1 });
    if (uncertain) return fail('WECHAT_SEND_UNKNOWN', r.error || '发布结果未知', '不要重复发布；先只读确认朋友圈是否已发出');
    return fail(r.code || 'WECHAT_HELPER_ERROR', r.error || '发布失败', r.hint || '失败不自动重试；如实告知用户');
  }

  // ── 手动工具门控（wx_like_moment / wx_comment_moment / wx_publish_moment）──────────
  async function manualLike({ momentId } = {}) {
    const cfg = readCfg();
    if (!cfg.moments.read) return fail('WECHAT_MOMENTS_READ_DISABLED', '朋友圈读取已关闭，无法核对动态', '主人开启 wechat.moments.read 后再试');
    if (!cfg.moments.manualLike) return fail('WECHAT_MOMENTS_LIKE_DISABLED', '朋友圈手动点赞已关闭（wechat.moments.manualLike=false）', '主人明确开启后才可点赞；模型不能绕过开关');
    if (!safeId(momentId)) return fail('WECHAT_INVALID_REQUEST', 'momentId 缺失或非法', '用 wx_list_moments 返回的 momentId（1–200 字符，不含控制字符）');
    const id = momentId.trim();
    const raw = await findRawMoment(id);
    if (!raw) return fail('WECHAT_MOMENTS_NOT_FOUND', '快照里没有这条朋友圈动态', '先用 wx_list_moments(refresh=true) 刷新快照；只对存在的动态点赞');
    if (raw.likedByMe === true) return fail('WECHAT_MOMENTS_ALREADY_LIKED', '这条动态已经点过赞了', '不用重复点赞；可以在评论里表达或换一条');
    return doLike({ momentId: id, source: 'manual' });
  }
  async function manualComment({ momentId, text, replyToCommentId } = {}) {
    const cfg = readCfg();
    if (!cfg.moments.read) return fail('WECHAT_MOMENTS_READ_DISABLED', '朋友圈读取已关闭，无法核对动态', '主人开启 wechat.moments.read 后再试');
    if (!cfg.moments.manualComment) return fail('WECHAT_MOMENTS_COMMENT_DISABLED', '朋友圈手动评论已关闭（wechat.moments.manualComment=false）', '主人明确开启后才可评论；模型不能绕过开关');
    if (!safeId(momentId)) return fail('WECHAT_INVALID_REQUEST', 'momentId 缺失或非法', '用 wx_list_moments 返回的 momentId');
    if (typeof text !== 'string' || !text.trim()) return fail('WECHAT_INVALID_REQUEST', '评论 text 必须是非空字符串', '给评论写一句简短真诚的话');
    const body = text.trim();
    if (Array.from(body).length > MAX_COMMENT_TEXT) return fail('WECHAT_INVALID_REQUEST', `评论过长（上限 ${MAX_COMMENT_TEXT} 字）`, '缩短评论后再发');
    if (SENSITIVE_RE.test(body)) return fail('WECHAT_SENSITIVE_BLOCKED', '评论含本机路径/凭据等敏感内容，已阻止', '删掉敏感内容再发；不会把敏感内容发到朋友圈');
    let replyTo = '';
    if (replyToCommentId !== undefined && replyToCommentId !== null && replyToCommentId !== '') {
      if (!safeId(replyToCommentId)) return fail('WECHAT_INVALID_REQUEST', 'replyToCommentId 非法', '回复某条评论时传该评论的 commentId；不回复时省略');
      replyTo = replyToCommentId.trim();
    }
    const raw = await findRawMoment(momentId.trim());
    if (!raw) return fail('WECHAT_MOMENTS_NOT_FOUND', '快照里没有这条朋友圈动态', '先用 wx_list_moments(refresh=true) 刷新快照；只对存在的动态评论');
    return doComment({ momentId: momentId.trim(), text: body, replyToCommentId: replyTo || undefined, source: 'manual' });
  }
  async function manualPublish({ text, imageIds } = {}) {
    const cfg = readCfg();
    if (!(cfg.moments.manualPublish === true && cfg.moments.publish.enabled === true)) {
      return fail('WECHAT_MOMENTS_PUBLISH_DISABLED', '发布朋友圈默认关闭（需同时开启 wechat.moments.manualPublish 与 wechat.moments.publish.enabled）', '发布是公开动作，必须由主人明确开启两个开关；模型不能绕过');
    }
    const hasText = typeof text === 'string' && text.trim().length > 0;
    const ids = Array.isArray(imageIds) ? imageIds : [];
    if (!hasText && ids.length === 0) return fail('WECHAT_INVALID_REQUEST', '发布需要 text 或 imageIds（二选一或都要）', '给一段文字，或从受控图片库选 imageIds');
    let body = '';
    if (typeof text === 'string') {
      body = text.trim();
      if (Array.from(body).length > MAX_PUBLISH_TEXT) return fail('WECHAT_INVALID_REQUEST', `发布文字过长（上限 ${MAX_PUBLISH_TEXT} 字）`, '缩短后再发');
      if (body && SENSITIVE_RE.test(body)) return fail('WECHAT_SENSITIVE_BLOCKED', '发布内容含本机路径/凭据等敏感内容，已阻止', '删掉敏感内容再发');
    }
    if (ids.length > 9) return fail('WECHAT_INVALID_REQUEST', '一次最多 9 张图片', '减少 imageIds 数量');
    return doPublishWithImages({ text: body, imageIds: ids, source: 'manual', mediaResolver: options.resolveImagePaths });
  }

  async function doPublishWithImages({ text, imageIds, source, mediaResolver }) {
    let imagePaths = [];
    if (Array.isArray(imageIds) && imageIds.length) {
      if (typeof mediaResolver !== 'function') return fail('WECHAT_FEATURE_DISABLED', '当前服务未接入受控图片库，不能发布带图朋友圈', '只发纯文字，或由桥接注入受控图片库解析器');
      const resolved = await mediaResolver(imageIds);
      if (!resolved || resolved.ok !== true) return resolved || fail('WECHAT_MEDIA_NOT_ALLOWED', '图片库解析失败', '只可从受控图片库选图');
      imagePaths = resolved.paths;
    }
    return doPublish({ text, imageIds, imagePaths, source });
  }

  // ── 自动能力（默认全关；decider 可注入；真实运行时由 S8/S7 接入模型决策）──────────────
  async function processAuto({ now, accountId = '' } = {}) {
    const at = Number.isFinite(Number(now)) ? Number(now) : nowMs();
    try {
      const cfg = readCfg();
      const enabled = AUTO_KINDS.filter((k) => cfg.moments[k].enabled === true && Number(cfg.moments[k].maxPerDay) > 0);
      if (!enabled.length) return { ok: true, evaluated: 0, actions: [], skipped: 'all_disabled' };
      if (!cfg.moments.read) return { ok: true, evaluated: 0, actions: [], skipped: 'read_disabled' };
      if (typeof decider !== 'function') return { ok: true, evaluated: 0, actions: [], skipped: 'no_decider' };
      // autoPublish 受发布总闸约束：publish.enabled=false 时即使 autoPublish.enabled=true 也不动作。
      const effective = enabled.filter((k) => k !== 'autoPublish' || cfg.moments.publish.enabled === true);
      if (!effective.length) return { ok: true, evaluated: 0, actions: [], skipped: 'publish_gate_closed' };
      if (lock.running) return { ok: true, evaluated: 0, actions: [], skipped: 'busy' };
      lock.running = true;
      try {
        const r = await refresh();
        if (!r.ok) return { ok: false, code: r.code, error: r.error, hint: r.hint, evaluated: 0, actions: [], skipped: 'refresh_failed' };
        const snap = readSnapshot() || { moments: [] };
        const st = loadState();
        const actions = [];
        let evaluated = 0;
        const selfId = typeof accountId === 'string' ? accountId.trim() : '';
        const baseNow = at;
        for (const kind of effective) {
          const local = nowMs();
          const used = Math.max(0, Math.floor(Number(st.daily[localDayKey(local)]?.[kind]) || 0));
          const max = Number(cfg.moments[kind].maxPerDay);
          let remaining = Math.max(0, max - used);
          if (remaining <= 0) { actions.push({ kind, skipped: 'daily_limit' }); continue; }
          let acted = 0;
          let evaluatedThisKind = 0;
          if (kind === 'autoPublish') {
            if (local < Number(st.autoPublishCooldownUntil || 0)) { actions.push({ kind, skipped: 'failure_cooldown' }); continue; }
            let decision;
            try {
              decision = await decider({ kind, moment: null, recent: snap.moments.slice(0, 10).map(publicMoment), config: cfg.moments, now: local });
            } catch { actions.push({ kind, evaluated: 1, ok: false, code: 'WECHAT_DECIDER_ERROR', skipped: 'decider_error' }); continue; }
            evaluated += 1; evaluatedThisKind = 1;
            if (!decision || decision.act !== true) { actions.push({ kind, evaluated: 1, acted: 0 }); continue; }
            const text = typeof decision.text === 'string' ? decision.text.trim() : '';
            if (!text || Array.from(text).length > MAX_PUBLISH_TEXT || SENSITIVE_RE.test(text)) {
              actions.push({ kind, evaluated: 1, acted: 0, ok: false, code: !text ? 'WECHAT_INVALID_REQUEST' : (Array.from(text).length > MAX_PUBLISH_TEXT ? 'WECHAT_INVALID_REQUEST' : 'WECHAT_SENSITIVE_BLOCKED') });
              continue;
            }
            recordDaily('autoPublish'); remaining -= 1;
            const out = await doPublish({ text, source: 'auto' });
            acted += 1;
            if (!out.ok) {
              if (out.code === 'WECHAT_SEND_UNKNOWN') st.autoPublishCooldownUntil = local + AUTO_PUBLISH_FAIL_COOLDOWN_MS;
              else st.autoPublishCooldownUntil = local + AUTO_PUBLISH_FAIL_COOLDOWN_MS;
              saveState();
            }
            actions.push({ kind, evaluated: 1, acted, ok: out.ok === true, code: out.code || '', moment: out.momentId ? hashMomentId(out.momentId) : '' });
            continue;
          }
          // autoLike / autoComment：候选 = 非自己发的、未见过的动态（最新优先）
          const seen = new Set(st.seen[kind] || []);
          const candidates = snap.moments.filter((m) => {
            if (!m || !m.momentId) return false;
            if (selfId && m.authorId === selfId) return false;
            if (kind === 'autoLike' && m.likedByMe === true) return false;
            return !seen.has(hashMomentId(m.momentId));
          }).slice(0, maxEvaluatePerRun);
          for (const cand of candidates) {
            if (remaining <= 0) break;
            if (acted >= maxActionsPerRun) break;
            const mid = cand.momentId;
            const mh = hashMomentId(mid);
            let decision;
            try {
              decision = await decider({ kind, moment: publicMoment(cand), config: cfg.moments, now: local });
            } catch {
              evaluated += 1; evaluatedThisKind += 1;
              actions.push({ kind, moment: mh, ok: false, code: 'WECHAT_DECIDER_ERROR' });
              break;
            }
            evaluated += 1; evaluatedThisKind += 1;
            // 无论决定做/不做/失败，这个候选都记为已评估（失败不重试、不做也不反复问）。
            const stNow = loadState();
            if (!Array.isArray(stNow.seen[kind])) stNow.seen[kind] = [];
            stNow.seen[kind].push(mh);
            if (stNow.seen[kind].length > SEEN_CAP) stNow.seen[kind] = stNow.seen[kind].slice(-SEEN_CAP);
            saveState();
            if (!decision || decision.act !== true) continue;
            let out;
            if (kind === 'autoLike') {
              recordDaily('autoLike'); remaining -= 1;
              out = await doLike({ momentId: mid, source: 'auto' });
            } else {
              const text = typeof decision.text === 'string' ? decision.text.trim() : '';
              if (!text || Array.from(text).length > MAX_COMMENT_TEXT || SENSITIVE_RE.test(text)) {
                actions.push({ kind, moment: mh, acted: 0, ok: false, code: !text ? 'WECHAT_INVALID_REQUEST' : (SENSITIVE_RE.test(text) ? 'WECHAT_SENSITIVE_BLOCKED' : 'WECHAT_INVALID_REQUEST') });
                break;
              }
              recordDaily('autoComment'); remaining -= 1;
              out = await doComment({ momentId: mid, text, source: 'auto' });
            }
            acted += 1;
            actions.push({ kind, moment: mh, acted, ok: out.ok === true, code: out.code || '' });
            if (out.code === 'WECHAT_SEND_UNKNOWN') break; // 结果未知：本次停止该类，不再尝试下一条
          }
          if (evaluatedThisKind === 0) actions.push({ kind, evaluated: 0, acted: 0 });
        }
        const stEnd = loadState();
        stEnd.lastRun = { at: baseNow, evaluated, actions: actions.map((a) => ({ kind: a.kind, moment: a.moment || '', ok: a.ok === true, code: a.code || '', skipped: a.skipped || '' })) };
        saveState();
        return { ok: true, evaluated, actions, skipped: '' };
      } finally {
        lock.running = false;
      }
    } catch (error) {
      log(`[wechat] moments auto failed: ${error?.name || 'Error'}`);
      return { ok: false, code: 'WECHAT_MOMENTS_AUTO_ERROR', error: '朋友圈自动流程异常', hint: '查看桥接日志；本轮不再动作', evaluated: 0, actions: [] };
    }
  }

  /** 脱敏状态（给 overview）：无正文、无 momentId、无 wxid。 */
  function status() {
    const cfg = readCfg();
    const snap = readSnapshot();
    const used = (action) => usedToday(action);
    return {
      read: cfg.moments.read === true,
      manualLike: cfg.moments.manualLike === true,
      manualComment: cfg.moments.manualComment === true,
      manualPublish: cfg.moments.manualPublish === true,
      publishEnabled: cfg.moments.publish.enabled === true,
      auto: {
        like: { enabled: cfg.moments.autoLike.enabled === true, maxPerDay: cfg.moments.autoLike.maxPerDay, usedToday: used('autoLike') },
        comment: { enabled: cfg.moments.autoComment.enabled === true, maxPerDay: cfg.moments.autoComment.maxPerDay, usedToday: used('autoComment') },
        publish: { enabled: cfg.moments.autoPublish.enabled === true && cfg.moments.publish.enabled === true, configured: cfg.moments.autoPublish.enabled === true, maxPerDay: cfg.moments.autoPublish.maxPerDay, usedToday: used('autoPublish') },
      },
      snapshot: { exists: Boolean(snap), count: snap ? snap.moments.length : 0, updatedAt: snap ? snap.updatedAt : '', fetchedAt: snap ? snap.fetchedAt : 0 },
      daily: { manualLike: used('manualLike'), manualComment: used('manualComment'), manualPublish: used('manualPublish') },
      manualCaps: { ...manualCaps },
      lastRun: loadState().lastRun ? { at: Number(loadState().lastRun.at) || 0, evaluated: Number(loadState().lastRun.evaluated) || 0, count: Array.isArray(loadState().lastRun.actions) ? loadState().lastRun.actions.length : 0 } : null,
    };
  }

  return {
    snapshotFile, stateFile, manualCaps,
    readCfg, refresh, list, status, processAuto,
    like: manualLike, comment: manualComment, publish: manualPublish,
    // 内部（测试/运行时复用）
    _doLike: doLike, _doComment: doComment, _doPublish: doPublish,
    _usedToday: usedToday, _publicMoment: publicMoment,
  };
}
