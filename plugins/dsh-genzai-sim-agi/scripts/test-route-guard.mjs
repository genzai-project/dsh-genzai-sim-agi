// 插件路由前置判据（P15-R2）：唯一硬闸 + 本地限流 + 事件节流。
//
// 这里不装配整个插件（register.js 会拉起全部 handler），只测 lib/route-guard.js：
//   ① 被拦时哪些入口还能用（安全页/关于/外壳/health）；
//   ② 429 带 retryAfterMs；③ 事件不会把审计刷爆。
import {
  gateExempt, createRouteGuard, createEventThrottle,
} from '../lib/route-guard.js';
import { createRouteLimiter, ROUTE_LIMITS, limitFor } from '../lib/rate-limit.js';
import { evaluateGate, defaultMode } from '../../../src/security-policy.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const API = '/dsh-genzai-sim-agi/api';
const NOW = Date.parse('2026-11-21T12:00:00+08:00');

// ── 豁免清单 ─────────────────────────────────────────────────────────────
ok(gateExempt('GET', `${API}/security`, API) === true, '安全页 GET 豁免');
ok(gateExempt('POST', `${API}/security`, API) === true, '安全页 POST 豁免（要能关开发者模式）');
ok(gateExempt('GET', `${API}/overview`, API) === true, 'overview 豁免（外壳要画横幅）');
ok(gateExempt('POST', `${API}/overview`, API) === false, 'overview 只豁免 GET');
ok(gateExempt('GET', `${API}/about`, API) === true, '关于页豁免');
ok(gateExempt('GET', `${API}/config`, API) === false, '配置读取不豁免');
ok(gateExempt('POST', `${API}/character-card`, API) === false, '写角色卡不豁免');
ok(gateExempt('GET', '/dsh-genzai-sim-agi/health', API) === true, 'health 豁免');

// ── 硬闸：真实策略喂进来 ─────────────────────────────────────────────────
const exposed = { status: 'exposed', port: 6052, addresses: [{ address: '192.168.1.103', reachable: true }] };
const blockedGate = evaluateGate({ exposure: exposed, mode: defaultMode(), now: NOW });
ok(blockedGate.blocked === true, '前提取到 blocked 结论');

const events = [];
const limiter = createRouteLimiter({ now: () => NOW });
const guard = createRouteGuard({
  getGate: () => blockedGate,
  limiter,
  noteEvent: (event, key) => events.push({ event, key }),
  apiPrefix: API,
});

const denied = guard.check('POST', `${API}/character-card`);
ok(denied !== null && denied.status === 503, '被拦时写操作返回 503');
ok(denied.body.code === 'SECURITY_EXPOSED', '码值固定 SECURITY_EXPOSED');
ok(String(denied.body.error).includes('192.168.1.103'), '错误里说明哪个地址能访问');
ok(typeof denied.body.hint === 'string' && denied.body.hint.includes('安全与隐私'), 'hint 指路');
ok(events.length === 1 && events[0].key === 'gate', '写了 gate 事件');

ok(guard.check('GET', `${API}/security`) === null, '安全页仍然放行');
ok(guard.check('POST', `${API}/security`) === null, '安全页 POST 仍然放行');
ok(guard.check('GET', `${API}/overview`) === null, 'overview 仍然放行');
ok(guard.check('GET', `${API}/about`) === null, '关于页仍然放行');
ok(guard.check('GET', '/dsh-genzai-sim-agi/health') === null, 'health 仍然放行');
ok(events.length === 1, '豁免请求不写事件');

// ── 未拦时照常过限流 ─────────────────────────────────────────────────────
const openGate = { ...blockedGate, blocked: false };
const guardOpen = createRouteGuard({
  getGate: () => openGate,
  limiter: createRouteLimiter({ now: () => NOW }),
  noteEvent: (event, key) => events.push({ event, key }),
  apiPrefix: API,
});
ok(guardOpen.check('GET', `${API}/config`) === null, '没被拦时正常放行');
ok(events.length === 1, '正常请求不写事件');

// getGate 抛错：不能把整个插件打成 503（可用性优先，与 unknown 不拦同一口径）
const guardThrows = createRouteGuard({
  getGate: () => { throw new Error('boom'); },
  limiter: createRouteLimiter({ now: () => NOW }),
  apiPrefix: API,
});
ok(guardThrows.check('GET', `${API}/config`) === null, '闸门异常时按放行处理（不拦）');

// ── 限流：601 次 GET 触发 429 ───────────────────────────────────────────
let clock = NOW;
const guardRate = createRouteGuard({
  getGate: () => openGate,
  limiter: createRouteLimiter({ now: () => clock }),
  noteEvent: (event, key) => events.push({ event, key }),
  apiPrefix: API,
});
let rateLimited = null;
for (let i = 0; i < ROUTE_LIMITS.get.max; i += 1) {
  const r = guardRate.check('GET', `${API}/overview`);
  if (r) { console.error(`❌ 第 ${i + 1} 次读请求被限流`); process.exit(1); }
}
rateLimited = guardRate.check('GET', `${API}/overview`);
ok(rateLimited !== null && rateLimited.status === 429, '第 601 次读请求 429');
ok(rateLimited.body.code === 'RATE_LIMITED', '429 码值固定');
ok(rateLimited.body.retryAfterMs > 0, '429 带 retryAfterMs');
ok(events.some((e) => e.key === `rate:GET ${API}/overview`), '限流也写事件');
clock += 60_001;
ok(guardRate.check('GET', `${API}/overview`) === null, '窗口过后恢复');

// ── 保存配置更严：10 次后 429 ───────────────────────────────────────────
const guardCfg = createRouteGuard({
  getGate: () => openGate,
  limiter: createRouteLimiter({ now: () => NOW }),
  apiPrefix: API,
});
for (let i = 0; i < 10; i += 1) ok(guardCfg.check('POST', `${API}/config`) === null, `配置保存第 ${i + 1} 次放行`);
ok(guardCfg.check('POST', `${API}/config`).status === 429, '配置保存第 11 次 429');

// ── 事件节流：同类 60 秒最多一条 ────────────────────────────────────────
let tick = 0;
const throttle = createEventThrottle({ gapMs: 60_000, now: () => tick });
ok(throttle.allow('gate') === true, '第一次允许');
ok(throttle.allow('gate') === false, '60 秒内第二次拒绝');
ok(throttle.allow('rate:GET /x') === true, '不同 key 独立');
tick += 60_001;
ok(throttle.allow('gate') === true, '过窗口后又允许');
ok(throttle.allow('gate') === false, '但 60 秒内还是拒绝');
throttle.reset();
ok(throttle.allow('gate') === true, 'reset 后立刻允许');

// ── 与真实限流档位对得上（防止两处常量漂移）────────────────────────────
const realLimit = limitFor({ method: 'POST', pathname: `${API}/config`, apiPrefix: API });
ok(realLimit.tier === 'config-post' && realLimit.max === 10, '保存配置档位与限流模块一致');

console.log(`✅ test-route-guard：${passed} 项断言通过`);
