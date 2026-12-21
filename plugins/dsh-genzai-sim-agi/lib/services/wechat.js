/**
 * @file lib/services/wechat.js
 * @role P73-S7：宿主侧微信服务——把控制台请求转给桥接 `/api/wechat/*`（状态 / 小助手控制 / 朋友圈只读与手动动作）
 * @exports createWechatService, sanitizeWechatMoments, stripWechatSecrets, WECHAT_LOG_HINTS
 * @depends 只依赖注入的 callBridge（不读 data/、不写盘、不 import 桥接内核、不另造默认值）
 * @note 鉴权全在桥接（控制台令牌；`/api/wechat/*` 不在智能体白名单里）。
 *       本服务不返回任何 token/密钥字段；朋友圈展示前按白名单重排（剥掉 authorId 等内部字段）。
 *       失败统一 `{ok:false, code, error, hint}`；桥接不可达给 `WECHAT_BRIDGE_DOWN`。
 */

/** 日志入口只给「相对数据根的路径」，不读正文、不回绝对路径。 */
export const WECHAT_LOG_HINTS = Object.freeze({
  helperLog: 'wechat/logs/helper.log',
  auditLog: 'wechat/audit.jsonl',
});

/** 任何层级都不回给前端的密钥类键名（keyRef 只是引用名，不算密钥）。 */
const SECRET_KEY_RE = /^(?:token|accessToken|refreshToken|authToken|consoleToken|agentToken|apiKey|api_key|secret|password|passwd|cookie|authorization)$/i;

/** 递归剥掉密钥类字段；数组逐项处理；最多 10 层防御畸形数据。 */
export function stripWechatSecrets(value, depth = 0) {
  if (depth > 10) return undefined;
  if (Array.isArray(value)) return value.map((item) => stripWechatSecrets(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) continue;
    out[key] = stripWechatSecrets(item, depth + 1);
  }
  return out;
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * 朋友圈展示前重排：只保留公开字段；`authorId`（及其它内部/未知字段）一律不带。
 * 形状与桥接 S6 `publicMoment` 一致，但这里是宿主自己的白名单，不信任上游一定剥干净。
 */
export function sanitizeWechatMoments(list) {
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object' || typeof m.momentId !== 'string' || !m.momentId.trim()) continue;
    if (out.length >= 60) break;
    out.push({
      momentId: str(m.momentId, 200),
      authorName: str(m.authorName, 60),
      text: str(m.text, 2000),
      timestamp: num(m.timestamp),
      media: (Array.isArray(m.media) ? m.media : []).slice(0, 12).map((x) => ({
        mediaId: str(x?.mediaId, 200),
        type: str(x?.type, 40),
        mime: str(x?.mime, 80),
        width: num(x?.width),
        height: num(x?.height),
      })),
      likeCount: Math.max(0, Math.floor(num(m.likeCount))),
      likedByMe: m.likedByMe === true,
      comments: (Array.isArray(m.comments) ? m.comments : []).slice(0, 32).map((c) => ({
        commentId: str(c?.commentId, 200),
        authorName: str(c?.authorName, 40),
        text: str(c?.text, 500),
        timestamp: num(c?.timestamp),
      })),
    });
  }
  return out;
}

/**
 * @param {object} deps
 * @param {Function} deps.callBridge 插件 `lib/bridge.js` 的 callBridge（测试注入 stub）
 * @param {object} [deps.policy] 覆盖日志入口/提示文案（测试用，一般不用传）
 */
export function createWechatService({ callBridge, policy = {} } = {}) {
  if (typeof callBridge !== 'function') throw new Error('createWechatService: 缺少 callBridge');
  const hints = { ...WECHAT_LOG_HINTS, ...(policy.logHints || {}) };
  const bridgeDown = () => ({
    ok: false,
    code: 'WECHAT_BRIDGE_DOWN',
    error: 'QQ 桥接没在跑，微信状态和操作现在都到不了',
    hint: '先到「开关」页启动 QQ 桥接（微信运行时由桥接托管），起来后刷新本页重试',
    transport: true,
  });

  /** 调桥接；把传输失败/非 2xx/ok:false 统一成带 code/error/hint 的结果。成功返回 {ok:true, data}。 */
  async function call(pathname, options = {}) {
    let res;
    try { res = await callBridge(pathname, options); } catch (error) { res = { ok: false, status: 0, error: String(error?.message ?? error) }; }
    if (!res || typeof res !== 'object') return bridgeDown();
    const status = Number(res.status) || 0;
    const data = res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : null;
    if (status === 0 && !res.ok) return bridgeDown();
    if (res.ok !== true || !data || data.ok === false) {
      const code = String(data?.code || (status === 0 ? 'WECHAT_BRIDGE_DOWN' : `WECHAT_BRIDGE_HTTP_${status || 'ERR'}`));
      if (code === 'WECHAT_BRIDGE_DOWN') return bridgeDown();
      return {
        ok: false,
        code,
        error: String(data?.error || res.error || '微信桥接返回失败'),
        hint: String(data?.hint || '看桥接日志（data/state/bridge.log）后重试；别连续点同一个动作'),
        ...(data && data.retryAfterMs ? { retryAfterMs: data.retryAfterMs } : {}),
        ...(data && data.transport === true ? { transport: true } : {}),
      };
    }
    if (data.ok === false) {
      return { ok: false, code: String(data.code || 'WECHAT_BRIDGE_ERROR'), error: String(data.error || '微信桥接返回失败'), hint: String(data.hint || '看桥接日志后重试') };
    }
    return { ok: true, data };
  }

  function momentResult(data) {
    const moments = sanitizeWechatMoments(data.moments);
    const snapshot = data.snapshot && typeof data.snapshot === 'object' ? data.snapshot : {};
    return {
      ok: true,
      readOnly: true,
      moments,
      count: moments.length,
      snapshot: {
        updatedAt: str(snapshot.updatedAt, 40),
        fetchedAt: num(snapshot.fetchedAt),
        stale: snapshot.stale === true,
        fromCache: snapshot.fromCache === true,
      },
      ...(typeof data.note === 'string' && data.note ? { note: data.note } : {}),
    };
  }

  /** GET /wechat/overview —— 桥接状态接口的脱敏代理（附日志入口相对路径）。 */
  async function overview() {
    const r = await call('/api/wechat/overview', { timeoutMs: 8000 });
    if (!r.ok) return r;
    return { ...stripWechatSecrets(r.data), ok: true, logs: { ...hints } };
  }

  /** POST /wechat/helper {action} —— 小助手启停/重启（桥接 supervisor 真控制）。 */
  async function helper(action) {
    const act = String(action ?? '').trim().toLowerCase();
    if (!['start', 'stop', 'restart'].includes(act)) {
      return { ok: false, code: 'WECHAT_HELPER_ACTION', error: 'action 只支持 start / stop / restart', hint: 'start=启动小助手，stop=停止，restart=重启' };
    }
    const r = await call('/api/wechat/helper', { method: 'POST', body: { action: act }, timeoutMs: 30000 });
    if (!r.ok) return r;
    return { ...stripWechatSecrets(r.data), ok: true };
  }

  /** GET /wechat/moments —— 只读快照（桥接受 moments.read 门控；返回前按白名单重排）。 */
  async function moments() {
    const r = await call('/api/wechat/moments', { timeoutMs: 20000 });
    if (!r.ok) return r;
    return momentResult(stripWechatSecrets(r.data));
  }

  /** POST /wechat/moments/refresh —— 经小助手重读快照（仍走 list 的 read 门控）。 */
  async function momentsRefresh() {
    const r = await call('/api/wechat/moments/refresh', { method: 'POST', body: {}, timeoutMs: 60000 });
    if (!r.ok) return r;
    return momentResult(stripWechatSecrets(r.data));
  }

  async function momentsLike(input) {
    const momentId = typeof input?.momentId === 'string' ? input.momentId : '';
    const r = await call('/api/wechat/moments/like', { method: 'POST', body: { momentId }, timeoutMs: 45000 });
    return r.ok ? { ...stripWechatSecrets(r.data), ok: true } : r;
  }

  async function momentsComment(input) {
    const momentId = typeof input?.momentId === 'string' ? input.momentId : '';
    const text = typeof input?.text === 'string' ? input.text : '';
    const body = { momentId, text };
    if (typeof input?.replyToCommentId === 'string' && input.replyToCommentId.trim()) body.replyToCommentId = input.replyToCommentId;
    const r = await call('/api/wechat/moments/comment', { method: 'POST', body, timeoutMs: 45000 });
    return r.ok ? { ...stripWechatSecrets(r.data), ok: true } : r;
  }

  async function momentsPublish(input) {
    const body = {};
    if (typeof input?.text === 'string') body.text = input.text;
    if (Array.isArray(input?.imageIds)) body.imageIds = input.imageIds.filter((id) => typeof id === 'string').slice(0, 9);
    const r = await call('/api/wechat/moments/publish', { method: 'POST', body, timeoutMs: 60000 });
    return r.ok ? { ...stripWechatSecrets(r.data), ok: true } : r;
  }

  return { overview, helper, moments, momentsRefresh, momentsLike, momentsComment, momentsPublish };
}
