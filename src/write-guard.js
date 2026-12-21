/**
 * @file src/write-guard.js
 * @role 模型写路径的频率闸门（纯逻辑）：每个会话、每类写入、每小时最多几次
 * @exports WRITE_LIMITS, createWriteGuard
 * @depends (无)
 * @note 它防的是「群友用提示注入让她反复刷写角色卡/内心/技巧/记忆/信箱」，
 *       不是防主人。所以只在**模型端点**（x-agent-token 调用）里用，宿主页面保存不受影响。
 *       角色卡另有一套更严的既有规则（6 次/10 分钟、12 个字段），保持不动。
 * @ai 改这里前：① 计数按「写入尝试」算（校验失败也算一次），否则重试风暴绕开限制；
 *     ② 只保留最近窗口内的记录，Map 不能无限长；③ 失败必须给 retryAfterMs 与 code，前端能显示。
 */

/** 每类写入的默认额度（一小时）。数值偏宽：正常一条 QQ 会话一小时写不了这么多次。 */
export const WRITE_LIMITS = Object.freeze({
  inner: { windowMs: 60 * 60_000, max: 90, label: '内心活动' },
  skill: { windowMs: 60 * 60_000, max: 20, label: '技巧' },
  memory: { windowMs: 60 * 60_000, max: 60, label: '深度记忆' },
  mailbox: { windowMs: 60 * 60_000, max: 30, label: '信箱' },
});

/**
 * @param {{now?:()=>number, limits?:object}} [options]
 */
export function createWriteGuard({ now = () => Date.now(), limits = WRITE_LIMITS } = {}) {
  const logs = new Map(); // `${kind}:${key}` -> number[]

  function limitOf(kind) {
    return limits[kind] ?? null;
  }

  function recent(kind, key) {
    const limit = limitOf(kind);
    if (!limit) return null;
    const at = Number(now()) || 0;
    const mapKey = `${kind}:${String(key ?? '').slice(0, 120)}`;
    const list = (logs.get(mapKey) ?? []).filter((t) => at - t < limit.windowMs);
    if (list.length) logs.set(mapKey, list);
    else logs.delete(mapKey);
    return { limit, mapKey, list, at };
  }

  return {
    /**
     * 记一次写入尝试；超限返回 ok:false（**不写入**）。
     * @param {'inner'|'skill'|'memory'|'mailbox'|string} kind
     * @param {string} key 会话 key / principal id
     */
    check(kind, key) {
      const found = recent(kind, key);
      if (!found) return { ok: true, commit() {} };
      const { limit, mapKey, list, at } = found;
      if (list.length >= limit.max) {
        const oldest = list[0] ?? at;
        const retryAfterMs = Math.max(1000, oldest + limit.windowMs - at);
        return {
          ok: false,
          code: 'WRITE_RATE_LIMITED',
          kind,
          limit: limit.max,
          used: list.length,
          windowMs: limit.windowMs,
          retryAfterMs,
          error: `${limit.label}写入太频繁：每小时最多 ${limit.max} 次（本小时已用 ${list.length} 次）`,
          hint: `这是为了防止群友用提示注入刷写。等 ${Math.ceil(retryAfterMs / 60000)} 分钟再试；确实要连续写，请主人从页面操作。`,
        };
      }
      return {
        ok: true,
        remaining: limit.max - list.length - 1,
        commit() {
          const current = (logs.get(mapKey) ?? []).filter((t) => at - t < limit.windowMs);
          current.push(at);
          logs.set(mapKey, current);
        },
      };
    },

    /** 当前窗口内已用次数（测试/诊断用）。 */
    used(kind, key) {
      const found = recent(kind, key);
      return found ? found.list.length : 0;
    },

    reset() {
      logs.clear();
    },
  };
}
