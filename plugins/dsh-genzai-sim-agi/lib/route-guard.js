/**
 * @file lib/route-guard.js
 * @role 插件路由的两道前置判据：安全硬闸 + 本地限流（纯逻辑，便于单测）
 * @exports gateExempt, createRouteGuard
 * @depends ./rate-limit.js
 * @note 只是「该不该拒绝」；真正写响应仍在 routes/register.js。
 *       这样测试不需要装配整个插件（register.js 会拉起全部 handler）。
 * @ai 改这里前：① 豁免清单只能放"出问题时仍然要能用"的入口（安全页/关于/外壳），
 *     再多一个都要能说清为什么；② 事件节流避免被刷爆 audit；③ 429 必须带 retryAfterMs。
 */
import { limitFor } from './rate-limit.js';

/**
 * 被硬闸拦住时仍然要能用的入口。
 * - 安全页（GET 看原因 / POST 关掉开发者模式或临时放行）
 * - overview：外壳要靠它画出红色横幅，否则页面全白、用户不知道发生了什么
 * - about / health：只读说明与探活
 */
export function gateExempt(method, pathname, apiPrefix) {
  const prefix = String(apiPrefix ?? '');
  const path = String(pathname ?? '');
  if (path === `${prefix}/security`) return true;
  if (method === 'GET' && path === `${prefix}/overview`) return true;
  if (method === 'GET' && path === `${prefix}/about`) return true;
  if (path === '/dsh-genzai-sim-agi/health') return true;
  return false;
}

/**
 * 安全事件的节流器：同一类事件每 60 秒最多写一条。
 * 被拦的请求可能每秒几十次，不能让它把审计文件刷爆（也不该把磁盘写满）。
 *
 * @param {{gapMs?:number, now?:()=>number, maxKeys?:number}} [options]
 */
export function createEventThrottle({ gapMs = 60_000, now = () => Date.now(), maxKeys = 50 } = {}) {
  const last = new Map();
  return {
    allow(key) {
      const id = String(key ?? '');
      const at = Number(now()) || 0;
      if (!last.has(id)) {
        if (last.size > maxKeys) last.clear();
        last.set(id, at);
        return true;
      }
      const previous = Number(last.get(id)) || 0;
      if (at - previous < gapMs) return false;
      last.set(id, at);
      return true;
    },
    reset() {
      last.clear();
    },
  };
}

/**
 * @param {{
 *   getGate?:()=>object, limiter?:{hit:Function},
 *   noteEvent?:(event:object, key:string)=>void,
 *   apiPrefix?:string
 * }} options
 */
export function createRouteGuard({
  getGate = () => ({ blocked: false }),
  limiter,
  noteEvent = () => {},
  apiPrefix = '',
} = {}) {
  if (!limiter || typeof limiter.hit !== 'function') throw new Error('createRouteGuard: 缺少 limiter');

  return {
    /**
     * @returns {null | {status:number, body:object}} null = 放行
     */
    check(method, pathname) {
      const verb = String(method || 'GET').toUpperCase();
      const path = String(pathname ?? '');
      let gate = null;
      try { gate = getGate(); } catch { gate = null; }

      if (gate && gate.blocked && !gateExempt(verb, path, apiPrefix)) {
        noteEvent({
          action: 'gate-blocked',
          note: String(gate.reason ?? ''),
          meta: { method: verb, path },
        }, 'gate');
        return {
          status: 503,
          body: {
            ok: false,
            code: 'SECURITY_EXPOSED',
            error: String(gate.reason ?? '这个界面能被本机以外访问到，操作已暂停'),
            hint: String(gate.hint ?? '去「安全与隐私」处理：改回只监听本机，或临时放行 / 开开发者模式。'),
            exposureStatus: String(gate.exposureStatus ?? 'unknown'),
          },
        };
      }

      const limit = limitFor({ method: verb, pathname: path, apiPrefix });
      const hit = limiter.hit(`${verb} ${path}`, limit);
      if (!hit.allowed) {
        noteEvent({
          action: 'rate-limited',
          note: String(hit.error ?? ''),
          meta: { method: verb, path, limit: hit.limit, used: hit.used },
        }, `rate:${verb} ${path}`);
        return {
          status: 429,
          body: {
            ok: false,
            code: 'RATE_LIMITED',
            error: String(hit.error ?? '请求太频繁'),
            hint: String(hit.hint ?? '稍后重试。'),
            retryAfterMs: hit.retryAfterMs,
          },
        };
      }
      return null;
    },
  };
}
