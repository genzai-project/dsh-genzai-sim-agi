// 插件路由本地限流（P15-R2）：按「方法 + 路径」滑动窗口。
//
// 目标：证明「正常页面不会被误伤」和「狂打会被 429」同时成立。
import { limitFor, createRouteLimiter, ROUTE_LIMITS } from '../lib/rate-limit.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const API = '/dsh-genzai-sim-agi/api';

// ── 档位选择 ─────────────────────────────────────────────────────────────
const get = limitFor({ method: 'GET', pathname: `${API}/overview`, apiPrefix: API });
ok(get.tier === 'get' && get.max === ROUTE_LIMITS.get.max && get.windowMs === ROUTE_LIMITS.get.windowMs, 'GET 走读档');
const post = limitFor({ method: 'POST', pathname: `${API}/character-card`, apiPrefix: API });
ok(post.tier === 'post' && post.max === ROUTE_LIMITS.post.max, 'POST 走写档');
const cfg = limitFor({ method: 'POST', pathname: `${API}/config`, apiPrefix: API });
ok(cfg.tier === 'config-post' && cfg.max === 10, '保存配置单独更严（10/分钟）');
const head = limitFor({ method: 'HEAD', pathname: `${API}/overview`, apiPrefix: API });
ok(head.tier === 'get', 'HEAD 按读档');
const lower = limitFor({ method: 'get', pathname: `${API}/overview`, apiPrefix: API });
ok(lower.tier === 'get', '小写方法名也认');

// ── 读档：600 次放行，第 601 次 429，窗口过后恢复 ────────────────────────
let clock = 1_000_000;
const limiter = createRouteLimiter({ now: () => clock });
const key = `GET ${API}/overview`;
for (let i = 0; i < 600; i += 1) {
  const r = limiter.hit(key, ROUTE_LIMITS.get);
  if (!r.allowed) { console.error(`❌ 第 ${i + 1} 次就被拦了`); process.exit(1); }
}
ok(limiter.used(key) === 600, 'used 记到 600');
const blocked = limiter.hit(key, ROUTE_LIMITS.get);
ok(blocked.allowed === false, '第 601 次被拦');
ok(blocked.code === 'RATE_LIMITED', '码值固定 RATE_LIMITED');
ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 60_000, '带 retryAfterMs');
ok(typeof blocked.hint === 'string' && blocked.hint.includes('秒'), 'hint 给人话');
clock += 60_001;
ok(limiter.hit(key, ROUTE_LIMITS.get).allowed === true, '窗口过后恢复');
ok(limiter.used(key) === 1, '过窗口后旧计数清掉');

// ── 不同路径/方法互不影响 ───────────────────────────────────────────────
const a = limiter.hit(`GET ${API}/security`, ROUTE_LIMITS.get);
const b = limiter.hit(`POST ${API}/config`, limitFor({ method: 'POST', pathname: `${API}/config`, apiPrefix: API }));
ok(a.allowed && b.allowed, '不同 key 独立计数');

// ── 写档：60 次放行，第 61 次拦 ──────────────────────────────────────────
const limiter2 = createRouteLimiter({ now: () => clock });
const postKey = `POST ${API}/character-card`;
for (let i = 0; i < 60; i += 1) limiter2.hit(postKey, ROUTE_LIMITS.post);
const postBlocked = limiter2.hit(postKey, ROUTE_LIMITS.post);
ok(postBlocked.allowed === false && postBlocked.limit === 60, '写档 60 次后拦');

// ── 配置保存：10 次后拦（比一般写操作严）────────────────────────────────
const limiter3 = createRouteLimiter({ now: () => clock });
const cfgLimit = limitFor({ method: 'POST', pathname: `${API}/config`, apiPrefix: API });
for (let i = 0; i < 10; i += 1) limiter3.hit(`POST ${API}/config`, cfgLimit);
ok(limiter3.hit(`POST ${API}/config`, cfgLimit).allowed === false, '保存配置 10 次后拦');

// ── 大量不同 key 不会把内存撑爆 ──────────────────────────────────────────
const limiter4 = createRouteLimiter({ now: () => clock });
for (let i = 0; i < 800; i += 1) limiter4.hit(`GET /path/${i}`, ROUTE_LIMITS.get);
ok(limiter4.hit('GET /path/last', ROUTE_LIMITS.get).allowed === true, '大量 key 之后仍能正常放行');

// ── 参数兜底 ────────────────────────────────────────────────────────────
const limiter5 = createRouteLimiter({ now: () => clock });
ok(limiter5.hit('GET /x', {}).allowed === true, 'limit 缺字段也不崩（用兜底值）');
ok(limiter5.hit('', ROUTE_LIMITS.get).allowed === true, '空 key 不崩');

// ── reset ───────────────────────────────────────────────────────────────
limiter5.reset();
ok(limiter5.used('GET /x') === 0, 'reset 清计数');

console.log(`✅ test-rate-limit：${passed} 项断言通过`);
