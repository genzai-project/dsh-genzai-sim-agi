/**
 * @file src/qq-key.js
 * @role P59-R10：QQ 会话 key 的唯一解析/构造口径（纯函数、无 fs、无副作用）
 * @exports SESSION_KEY_RE, parseSessionKey, makeSessionKey, canonicalSessionKey,
 *          sessionKind, sessionId, sessionUin, legacySessionKey, isPrivateKey, isGroupKey
 * @note 两种历史形态都要能读：
 *         · 旧键 `private:123` / `group:456`（1.17.0 及以前、迁移未覆盖的旧状态）
 *         · 新键 `qq:2714529612:private:123` / `qq:2714529612:group:456`
 *       写新键时 uin 为空则退回旧键（没有账号信息的环境保持原行为）。
 * @ai 改这里前：① 只认十进制正整数 id；② 不允许 uin 里出现非数字/空白；
 *     ③ 不要把 uin 打码逻辑放进这里（那是 qq-channels.js 的事）；
 *     ④ 所有 prefix 判断都必须走 sessionKind()，不要再写 startsWith('private:')。
 */

/** 新键：qq:<uin>:<private|group>:<id>；uin 5–12 位（与 profile.qq.account 同口径）。 */
export const SESSION_KEY_RE = /^qq:(\d{5,12}):(private|group):(\d+)$/;
const LEGACY_KEY_RE = /^(private|group):(\d+)$/;

/** 解析任意形态的 QQ 会话 key；非法返回 null。 */
export function parseSessionKey(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let m = SESSION_KEY_RE.exec(text);
  if (m) {
    return { uin: m[1], kind: m[2], id: m[3], key: `qq:${m[1]}:${m[2]}:${m[3]}`, legacy: false };
  }
  m = LEGACY_KEY_RE.exec(text);
  if (m) {
    return { uin: '', kind: m[1], id: m[2], key: `${m[1]}:${m[2]}`, legacy: true };
  }
  return null;
}

/**
 * 构造会话 key。`uin` 为空/非法时退回旧键（单号但没有账号信息的旧环境）。
 * id 会被规范成无前导零的十进制（与旧 canonicalV2Key 一致）。
 */
export function makeSessionKey(uin, kind, id) {
  const k = kind === 'group' ? 'group' : (kind === 'private' ? 'private' : '');
  if (!k) return '';
  const idNum = Number(id);
  if (!Number.isSafeInteger(idNum) || idNum <= 0) return '';
  const u = String(uin ?? '').trim();
  return /^\d{5,12}$/.test(u) ? `qq:${u}:${k}:${idNum}` : `${k}:${idNum}`;
}

/**
 * 规范化：旧键在有 defaultUin 时升级成新键；新键原样（id 去前导零）。
 * 返回 null 表示不是 QQ 会话 key。
 */
export function canonicalSessionKey(raw, defaultUin = '') {
  const parsed = parseSessionKey(raw);
  if (!parsed) return null;
  const uin = parsed.uin || String(defaultUin ?? '').trim();
  const key = makeSessionKey(uin, parsed.kind, parsed.id);
  return key || null;
}

export function sessionKind(raw) {
  return parseSessionKey(raw)?.kind ?? '';
}

export function sessionId(raw) {
  return parseSessionKey(raw)?.id ?? '';
}

export function sessionUin(raw) {
  return parseSessionKey(raw)?.uin ?? '';
}

/** 旧键（用于兼容写回/对照）：qq:<uin>:private:1 → private:1；非法返回 ''。 */
export function legacySessionKey(raw) {
  const parsed = parseSessionKey(raw);
  return parsed ? `${parsed.kind}:${parsed.id}` : '';
}

export function isPrivateKey(raw) {
  return sessionKind(raw) === 'private';
}

export function isGroupKey(raw) {
  return sessionKind(raw) === 'group';
}
