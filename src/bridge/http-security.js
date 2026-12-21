/**
 * @file src/bridge/http-security.js
 * @role 桥接 HTTP 的安全判据（Host/Origin/令牌）
 * @exports SECURITY_HEADERS, allowedHosts, isAllowedHost, isSameOrigin, tokenMatches
 * @depends node:crypto
 * @note 纯函数；不放业务、不发请求。改这里跑 test-bridge-http-security。
 */
import { timingSafeEqual } from 'node:crypto';

export const SECURITY_HEADERS = Object.freeze({
  'X-Frame-Options': 'DENY',
  // S5：不再允许内联脚本（控制台/迁移页都没有内联 script）。样式仍允许内联，
  // 因为 public/index.html 用 <style> 写了迁移页样式。
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'",
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

export function allowedHosts(boundPort) {
  return [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
}

export function isAllowedHost(host, boundPort) {
  return allowedHosts(boundPort).includes(String(host ?? '').toLowerCase());
}

export function isSameOrigin(origin, boundPort) {
  if (!origin) return true;
  try {
    return allowedHosts(boundPort).includes(new URL(String(origin)).host);
  } catch {
    return false;
  }
}

/** 定长比较；空令牌永远 false（fail-closed）。 */
export function tokenMatches(supplied, expected) {
  const want = String(expected ?? '');
  if (!want) return false;
  const a = Buffer.from(String(supplied ?? ''), 'utf8');
  const b = Buffer.from(want, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
