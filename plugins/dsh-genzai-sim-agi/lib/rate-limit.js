/**
 * @file lib/rate-limit.js
 * @role 插件 HTTP 路由的本地限流（滑动窗口，纯逻辑）
 * @exports ROUTE_LIMITS, limitFor, createRouteLimiter
 * @depends (无)
 * @note 插件只监听回环，限流的目的不是"防互联网"，而是：
 *       ① 本机别的进程/脚本把接口当靶子狂打；② 前端某个坏循环每 10ms 轮询一次。
 *       所以按「方法 + 路径」分组、额度给得很宽（正常页面首屏 < 30 次 GET）。
 * @ai 改这里前：① 不要按 IP 分组——回环上全是 127.0.0.1，等于没有；② 窗口内只留时间戳数组，要有上限；
 *     ③ 429 必须带 retryAfterMs，否则前端只能写"稍后重试"。
 */

/** 默认额度。`configPost` 单独更严：保存配置会写盘并可能重启桥接。 */
export const ROUTE_LIMITS = Object.freeze({
  get: { windowMs: 60_000, max: 600, label: '读取' },
  post: { windowMs: 60_000, max: 60, label: '写操作' },
});

const CONFIG_POST = { windowMs: 60_000, max: 10, label: '保存配置' };

/**
 * 这条请求该用哪档额度。
 * @param {{method?:string, pathname?:string, apiPrefix?:string}} input
 */
export function limitFor({ method = 'GET', pathname = '', apiPrefix = '' } = {}) {
  const verb = String(method || 'GET').toUpperCase();
  const path = String(pathname || '');
  if (verb !== 'GET' && apiPrefix && path === `${apiPrefix}/config`) return { ...CONFIG_POST, tier: 'config-post' };
  if (verb === 'GET') return { ...ROUTE_LIMITS.get, tier: 'get' };
  return { ...ROUTE_LIMITS.post, tier: verb === 'HEAD' ? 'get' : 'post' };
}

/**
 * @param {{now?:()=>number}} [options]
 */
export function createRouteLimiter({ now = () => Date.now() } = {}) {
  const buckets = new Map(); // key -> number[]
  const MAX_KEYS = 500;

  function prune() {
    if (buckets.size <= MAX_KEYS) return;
    // 极端情况（大量不同路径）时清掉最旧的 100 个 key，避免内存无限长。
    const keys = [...buckets.keys()].slice(0, buckets.size - MAX_KEYS + 100);
    for (const key of keys) buckets.delete(key);
  }

  return {
    /**
     * 记一次请求并返回是否放行。
     * @param {string} key 例如 `GET /dsh-genzai-sim-agi/api/overview`
     * @param {{windowMs:number, max:number, label?:string}} limit
     */
    hit(key, limit) {
      const at = Number(now()) || 0;
      const id = String(key || '').slice(0, 200);
      const windowMs = Math.max(1000, Number(limit?.windowMs) || 60_000);
      const max = Math.max(1, Number(limit?.max) || 1);
      const list = (buckets.get(id) ?? []).filter((t) => at - t < windowMs);
      if (list.length >= max) {
        const oldest = list[0] ?? at;
        buckets.set(id, list);
        return {
          allowed: false,
          code: 'RATE_LIMITED',
          tier: limit?.tier ?? '',
          limit: max,
          used: list.length,
          retryAfterMs: Math.max(1000, oldest + windowMs - at),
          error: `${limit?.label ?? '请求'}太频繁：每分钟最多 ${max} 次`,
          hint: `稍后重试（约 ${Math.ceil(Math.max(1000, oldest + windowMs - at) / 1000)} 秒）。正常使用不会碰到这个限制。`,
        };
      }
      list.push(at);
      buckets.set(id, list);
      prune();
      return { allowed: true, limit: max, used: list.length, remaining: Math.max(0, max - list.length) };
    },

    /** 测试/诊断：某个 key 当前窗口内已用次数。 */
    used(key) {
      const at = Number(now()) || 0;
      const limit = ROUTE_LIMITS.get.windowMs;
      return (buckets.get(String(key)) ?? []).filter((t) => at - t < limit).length;
    },

    reset() {
      buckets.clear();
    },
  };
}
