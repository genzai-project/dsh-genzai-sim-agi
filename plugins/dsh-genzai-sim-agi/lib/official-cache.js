/**
 * @file lib/official-cache.js
 * @role 官方余额的“旧值先出、后台补”缓存（P36-R4）
 * @exports createOfficialCache
 * @depends 无（fetchBalance 由调用方注入）
 * @note 目标：`/token-budget` 不再每次请求都等外网 2–3 秒。
 *       · 5 分钟内：直接用缓存；
 *       · 过期：先把旧值返回（stale），同时后台刷新；
 *       · 从没成功过：立即返回 pending，后台补；
 *       · `?refresh=1`：同步等一次（手动刷新按钮用）。
 * @ai 改这里前：① 绝不阻塞默认 GET；② 失败要有 code/hint，且不能把旧值伪装成新值；
 *     ③ 不记录/返回密钥。
 */

export function createOfficialCache({
  fetchBalance,
  ttlMs = 5 * 60_000,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (typeof fetchBalance !== 'function') throw new Error('createOfficialCache: 缺少 fetchBalance');
  let value = null;
  let at = 0;
  let inflight = null;

  function failure(error) {
    return {
      ok: false,
      configured: true,
      code: error?.code || 'TOKEN_BALANCE_FAILED',
      hint: '官方余额暂时取不到；本地账本仍然可用',
    };
  }

  function refresh() {
    if (inflight) return inflight;
    inflight = Promise.resolve()
      .then(() => fetchBalance())
      .then((result) => {
        value = result && typeof result === 'object' ? result : failure(new Error('余额返回不是对象'));
        at = now();
        return value;
      })
      .catch((error) => {
        log(`[official-cache] 余额刷新失败：${String(error?.message ?? error).slice(0, 160)}`);
        value = failure(error);
        at = now();
        return value;
      })
      .finally(() => { inflight = null; });
    return inflight;
  }

  /**
   * @param {object} status 本地账本状态
   * @param {{force?: boolean}} [options]
   * @returns {Promise<object>} status + official
   */
  async function decorate(status, { force = false } = {}) {
    if (force) {
      await refresh();
      return { ...status, official: { ...(value ?? failure(new Error('余额未知'))), stale: false, ageMs: 0 } };
    }
    const fresh = value && now() - at < ttlMs;
    if (fresh) {
      return { ...status, official: { ...value, stale: false, ageMs: now() - at } };
    }
    if (value) {
      void refresh();
      return { ...status, official: { ...value, stale: true, ageMs: now() - at } };
    }
    void refresh();
    return {
      ...status,
      official: {
        ok: false, configured: true, pending: true, stale: true,
        code: 'TOKEN_BALANCE_PENDING',
        hint: '正在后台取官方余额，稍后自动更新',
      },
    };
  }

  function peek() {
    return value ? { value, at, ageMs: now() - at } : null;
  }

  function reset() { value = null; at = 0; inflight = null; }

  return { decorate, peek, reset };
}
