/**
 * @file src/bridge/audit-once.js
 * @role 同一审计事件的节流闸门（纯逻辑、有界内存）：默认 60 秒内同一 scope|key 只放行一次。
 * @exports AUDIT_ONCE_MAX_ENTRIES, createAuditOnce
 * @depends 无
 * @note P75-R6 / D5-BE-L6：键来自会话/角色/命令等可变值，不能只增不减。
 *       这里用 Map 的插入顺序做 LRU：放行时把键移到最新，超过 maxEntries 淘汰最久未放行的键。
 *       被淘汰的键若再次出现会重新放行一次（节流是有界尽力而为，不放任内存无上限增长）；
 *       仍在表内的键保持原有「距上次放行 < ms 返回 false」语义。
 */

/** 默认最多记住多少个审计节流键。 */
export const AUDIT_ONCE_MAX_ENTRIES = 1000;

/**
 * @param {{maxEntries?:number, now?:()=>number}} [options]
 * @returns {((scope:string, key:unknown, ms?:number)=>boolean) & {size:()=>number, has:(scope:string,key:unknown)=>boolean}}
 */
export function createAuditOnce({ maxEntries = AUDIT_ONCE_MAX_ENTRIES, now = Date.now } = {}) {
  const limit = Math.max(1, Math.floor(Number(maxEntries) || AUDIT_ONCE_MAX_ENTRIES));
  const seen = new Map();
  function auditOnce(scope, key, ms = 60_000) {
    const id = `${scope}|${key}`;
    const t = now();
    const last = seen.get(id);
    if (last !== undefined && t - last < ms) return false;
    // 先删后插：已有键放行后移到 Map 尾部，成为最新；淘汰永远从 Map 头部拿最久未放行的键。
    if (last !== undefined) seen.delete(id);
    seen.set(id, t);
    while (seen.size > limit) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
    return true;
  }
  auditOnce.size = () => seen.size;
  auditOnce.has = (scope, key) => seen.has(`${scope}|${key}`);
  return auditOnce;
}
