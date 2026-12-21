/**
 * @file src/bridge/auth-throttle.js
 * @role 控制台令牌的失败节流：本机进程连续猜错令牌时临时锁定（纯逻辑）
 * @exports AUTH_THROTTLE_DEFAULTS, createAuthThrottle
 * @depends (无)
 * @note 只监听回环，真正的威胁是「同机其他进程逐字节试令牌」。计数按失败次数，
 *       锁定期间即使令牌正确也拒绝（否则攻击者只要偶尔撞对一次就能重置节奏）。
 *       窗口过期后自然恢复，不需要人工解封。
 * @ai 改这里前：① 不要在这里区分「哪个进程」——127.0.0.1 上分不出来；
 *     ② 锁定状态要能被 /api/status 或日志看到，但不能回显令牌；
 *     ③ 失败次数只在内存里，进程重启清零（可接受：重启本身就需要本机权限）。
 */

export const AUTH_THROTTLE_DEFAULTS = Object.freeze({
  windowMs: 5 * 60_000,
  maxFails: 10,
  lockMs: 5 * 60_000,
});

/**
 * @param {{now?:()=>number, windowMs?:number, maxFails?:number, lockMs?:number}} [options]
 */
export function createAuthThrottle({
  now = () => Date.now(),
  windowMs = AUTH_THROTTLE_DEFAULTS.windowMs,
  maxFails = AUTH_THROTTLE_DEFAULTS.maxFails,
  lockMs = AUTH_THROTTLE_DEFAULTS.lockMs,
} = {}) {
  let fails = [];
  let lockedUntil = 0;

  const at = () => Number(now()) || 0;

  return {
    /** 锁还剩多少毫秒（0 = 没锁）。 */
    lockedFor() {
      const remaining = lockedUntil - at();
      if (remaining <= 0) { lockedUntil = 0; return 0; }
      return remaining;
    },

    /** 记一次失败；如果刚好触发锁定，返回 {locked:true, remainingMs}。 */
    fail() {
      const t = at();
      fails = fails.filter((item) => t - item < windowMs);
      fails.push(t);
      if (fails.length >= maxFails) {
        lockedUntil = t + lockMs;
        fails = [];
        return { locked: true, remainingMs: lockMs };
      }
      return { locked: false, remainingMs: 0 };
    },

    /** 成功的认证不清零失败计数：清零会让"猜 9 次、中 1 次"无限续命。 */
    succeed() {},

    status() {
      const t = at();
      return {
        fails: fails.filter((item) => t - item < windowMs).length,
        maxFails,
        windowMs,
        lockedForMs: Math.max(0, lockedUntil - t),
      };
    },

    reset() {
      fails = [];
      lockedUntil = 0;
    },
  };
}
