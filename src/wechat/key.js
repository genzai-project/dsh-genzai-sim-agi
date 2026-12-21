/**
 * @file src/wechat/key.js
 * @role P73-S1：微信会话 key 的唯一解析/构造口径（纯函数、无 fs、无副作用）
 * @exports WECHAT_KEY_PREFIX, SEGMENT_SOURCE, SESSION_KEY_RE, isValidWechatSegment,
 *          parseSessionKey, makeSessionKey, canonicalSessionKey, sessionKind, sessionId,
 *          sessionAccount, isPrivateKey, isGroupKey
 * @note 格式固定为 `wechat:<账号>:<private|group>:<对象>`，与 QQ 的 `qq:` 完全独立：
 *        没有旧键兼容、没有「账号为空就退回短键」的分支——微信是多账号预留结构，
 *        少了账号就构不成唯一会话，宁可返回空串让调用方显式失败。
 * @note 账号与对象都允许 `wxid_abc`、`wxid_abc@chatroom`、自定义微信号这类字符：
 *        字母/数字/下划线开头，后接字母/数字/_ . @ + -，长 1–128；不允许冒号与空白，
 *        因为冒号是键的分隔符，放进来会把一个键解析成另一个会话（键注入）。
 *        wxid 区分大小写，不转小写。
 */

export const WECHAT_KEY_PREFIX = 'wechat:';
/** 单段（账号 / 会话对象 id）的合法形态；导出给配置归一复用，保持「能进名单的 id 一定能进键」。 */
export const SEGMENT_SOURCE = '[A-Za-z0-9_][A-Za-z0-9_.@+\\-]{0,127}';
export const SESSION_KEY_RE = new RegExp(`^wechat:(${SEGMENT_SOURCE}):(private|group):(${SEGMENT_SOURCE})$`);
const SEGMENT_RE = new RegExp(`^${SEGMENT_SOURCE}$`);

/** 是否是能安全放进会话键的单段 id。 */
export function isValidWechatSegment(value) {
  return typeof value === 'string' && SEGMENT_RE.test(value);
}

/**
 * 解析微信会话 key；非法返回 null。
 * 只接受完整 `wechat:<账号>:<private|group>:<对象>`，不做旧键/短键兼容。
 * @returns {{account:string, kind:'private'|'group', id:string, key:string}|null}
 */
export function parseSessionKey(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const m = SESSION_KEY_RE.exec(text);
  if (!m) return null;
  return { account: m[1], kind: m[2], id: m[3], key: `wechat:${m[1]}:${m[2]}:${m[3]}` };
}

/**
 * 构造会话 key；账号/类型/对象任一非法返回 ''（明确约定，调用方必须检查空串）。
 * 不做「无账号短键」降级：没有账号就没有唯一会话。
 */
export function makeSessionKey(account, kind, id) {
  if (kind !== 'private' && kind !== 'group') return '';
  if (typeof account !== 'string' || typeof id !== 'string') return '';
  const acc = account.trim();
  const target = id.trim();
  if (!isValidWechatSegment(acc) || !isValidWechatSegment(target)) return '';
  return `wechat:${acc}:${kind}:${target}`;
}

/** 规范化：合法则返回标准键串，非法返回 null（与 QQ 的 canonicalSessionKey 同约定）。 */
export function canonicalSessionKey(raw) {
  return parseSessionKey(raw)?.key ?? null;
}

export function sessionKind(raw) {
  return parseSessionKey(raw)?.kind ?? '';
}

export function sessionId(raw) {
  return parseSessionKey(raw)?.id ?? '';
}

export function sessionAccount(raw) {
  return parseSessionKey(raw)?.account ?? '';
}

export function isPrivateKey(raw) {
  return sessionKind(raw) === 'private';
}

export function isGroupKey(raw) {
  return sessionKind(raw) === 'group';
}
