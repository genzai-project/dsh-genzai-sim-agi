#!/usr/bin/env node
/** 桥接 HTTP 安全判据：Host/Origin/定长令牌 + 令牌失败节流（P15-R2）。 */
import assert from 'node:assert/strict';
import { SECURITY_HEADERS, isAllowedHost, isSameOrigin, tokenMatches } from '../src/bridge/http-security.js';
import { createAuthThrottle, AUTH_THROTTLE_DEFAULTS } from '../src/bridge/auth-throttle.js';

assert.equal(SECURITY_HEADERS['Cache-Control'], 'no-store');
// S5：不允许内联脚本（迁移页/控制台都没有内联 script）；样式内联仍允许。
const csp = String(SECURITY_HEADERS['Content-Security-Policy'] ?? '');
assert.ok(csp.includes("script-src 'self'"), `CSP 必须限制脚本来源：${csp}`);
assert.equal(csp.includes("script-src 'self' 'unsafe-inline'"), false, 'script-src 不得含 unsafe-inline');
assert.equal(csp.includes("style-src 'self'"), true);
assert.equal(isAllowedHost('127.0.0.1:3100', 3100), true);
assert.equal(isAllowedHost('LOCALHOST:3100', 3100), true);
assert.equal(isAllowedHost('[::1]:3100', 3100), true);
assert.equal(isAllowedHost('evil.com:3100', 3100), false);
assert.equal(isAllowedHost('127.0.0.1:3999', 3100), false);

assert.equal(isSameOrigin('', 3100), true);
assert.equal(isSameOrigin('http://127.0.0.1:3100', 3100), true);
assert.equal(isSameOrigin('http://localhost:3100', 3100), true);
assert.equal(isSameOrigin('http://evil.com', 3100), false);
assert.equal(isSameOrigin('not-a-url', 3100), false);

assert.equal(tokenMatches('abc', 'abc'), true);
assert.equal(tokenMatches('abc', 'abd'), false);
assert.equal(tokenMatches('', ''), false, '空令牌必须 fail-closed');
assert.equal(tokenMatches('abc', ''), false);

// ── P15-R2：控制台令牌失败节流 ───────────────────────────────────────────
// 本机进程逐字节猜令牌时，先撞到锁定；锁定期间**正确令牌也拒绝**（否则"猜 9 次中 1 次"能无限续命）。
let clock = Date.parse('2026-11-21T12:00:00+08:00');
const throttle = createAuthThrottle({ now: () => clock });
assert.equal(throttle.lockedFor(), 0, '初始没有锁定');
assert.equal(AUTH_THROTTLE_DEFAULTS.maxFails, 10, '默认 10 次失败锁定');

for (let i = 1; i < AUTH_THROTTLE_DEFAULTS.maxFails; i += 1) {
  const r = throttle.fail();
  assert.equal(r.locked, false, `第 ${i} 次失败不应锁定`);
}
assert.equal(throttle.status().fails, AUTH_THROTTLE_DEFAULTS.maxFails - 1, '窗口内失败次数累计');
const tenth = throttle.fail();
assert.equal(tenth.locked, true, '第 10 次失败触发锁定');
assert.ok(throttle.lockedFor() > 0, '锁定期间 lockedFor > 0');

// 锁定期间即使令牌正确也要拒：模块本身不认令牌，靠调用方先看 lockedFor。
throttle.succeed();
assert.ok(throttle.lockedFor() > 0, '成功认证不清零锁定（succeed 不重置）');

// 锁定期满自动恢复
clock += AUTH_THROTTLE_DEFAULTS.lockMs + 1;
assert.equal(throttle.lockedFor(), 0, '锁定期满自动解锁');
assert.equal(throttle.status().fails, 0, '解锁后失败计数清空');

// 窗口外的失败不累计
clock += AUTH_THROTTLE_DEFAULTS.windowMs + 1;
for (let i = 0; i < 5; i += 1) throttle.fail();
clock += AUTH_THROTTLE_DEFAULTS.windowMs + 1;
assert.equal(throttle.status().fails, 0, '窗口外的失败已过期');
assert.equal(throttle.fail().locked, false, '过期后的新失败不会立刻锁');

// reset 立即清零（桥接重启/测试用）
throttle.reset();
assert.equal(throttle.status().fails, 0, 'reset 清零失败计数');
assert.equal(throttle.lockedFor(), 0, 'reset 清零锁定');

console.log('✓ test-bridge-http-security');
