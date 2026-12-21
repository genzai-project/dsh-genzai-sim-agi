/**
 * @file src/bili-owner-lookup.js
 * @role P59-R13-fix2：MCP 侧「B站 账号主人」查询（进程内 60 秒缓存）
 * @exports createBiliOwnerLookup, BILI_OWNER_LOOKUP_TTL_MS
 * @depends 无（request 由调用方注入；不读环境、不联网、不打印 token）
 * @note 只关心 `{owner:{id,name}}`；拿不到/形状不对 → 返回空串（调用方回退 current.json）。
 *       并发请求合并成一个在途请求；失败也缓存 TTL，避免每条 bili_cli 都打一次桥接。
 * @ai 改这里前：① 不要把 token/QQ/路径写日志；② id 必须过 `[a-z0-9][a-z0-9_-]{0,39}`；
 *     ③ 失败只能回空串，不能抛给工具调用方。
 */

export const BILI_OWNER_LOOKUP_TTL_MS = 60_000;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function text(value, max = 120) {
  return String(value ?? '').trim().slice(0, max);
}

/**
 * @param {{request:Function, ttlMs?:number, now?:Function, log?:Function}} deps
 *   `request(path, init)` 返回桥接 JSON（通常传 mcp-snowluma-safe 的 agentApi）。
 */
export function createBiliOwnerLookup({
  request,
  ttlMs = BILI_OWNER_LOOKUP_TTL_MS,
  now = Date.now,
  log = () => {},
} = {}) {
  if (typeof request !== 'function') throw new Error('createBiliOwnerLookup: 缺少 request');
  let cache = { at: 0, value: null, pending: null };
  const ttl = Math.max(1000, Number(ttlMs) || BILI_OWNER_LOOKUP_TTL_MS);

  async function fetchOnce() {
    try {
      const body = await request('/api/socialV2/bili-authorize?ownerOnly=1', { method: 'GET', timeoutMs: 5000 });
      const id = text(body?.owner?.id, 80);
      const name = text(body?.owner?.name, 80);
      const value = ID_RE.test(id) ? { id, name: name || id } : null;
      cache = { at: Number(now()) || Date.now(), value, pending: null };
      return value ? value.id : '';
    } catch {
      cache = { at: Number(now()) || Date.now(), value: null, pending: null };
      try { log('[bili_cli] 未取到 B站 账号主人，回退当前角色'); } catch {}
      return '';
    }
  }

  /** 返回主人 id；没有/失败返回 ''（不抛）。 */
  async function get() {
    if (cache.pending) return cache.pending;
    const at = Number(now()) || Date.now();
    if (at - cache.at < ttl) return cache.value?.id || '';
    const pending = fetchOnce();
    cache = { ...cache, pending };
    return pending;
  }

  function peek() {
    return cache.value ? { ...cache.value } : null;
  }

  function reset() {
    cache = { at: 0, value: null, pending: null };
  }

  return { get, peek, reset };
}
