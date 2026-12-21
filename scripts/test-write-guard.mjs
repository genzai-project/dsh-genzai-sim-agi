// 模型写路径频率闸门（P15-R2，纯逻辑）。
//
// 防的是「群友用提示注入让她反复刷写」，所以额度按小时、按会话、按类别分开算。
import { createWriteGuard, WRITE_LIMITS } from '../src/write-guard.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

ok(WRITE_LIMITS.inner.max === 90, '内心默认 90/小时');
ok(WRITE_LIMITS.skill.max === 20, '技巧默认 20/小时');
ok(WRITE_LIMITS.memory.max === 60, '记忆默认 60/小时');
ok(WRITE_LIMITS.mailbox.max === 30, '信箱默认 30/小时');
ok(Object.values(WRITE_LIMITS).every((x) => x.windowMs === 3_600_000), '窗口都是一小时');

let clock = Date.parse('2026-11-21T12:00:00+08:00');
const guard = createWriteGuard({ now: () => clock });

// ── 正常写入：额度内都放行，commit 后才计数 ──────────────────────────────
const first = guard.check('inner', 'group:123');
ok(first.ok === true, '第一次放行');
ok(guard.used('inner', 'group:123') === 0, '没 commit 前不计入');
first.commit();
ok(guard.used('inner', 'group:123') === 1, 'commit 后计入');

// ── 技巧：20 次后拦，返回结构化错误 ─────────────────────────────────────
for (let i = 0; i < WRITE_LIMITS.skill.max; i += 1) guard.check('skill', 'group:123').commit();
const skillBlocked = guard.check('skill', 'group:123');
ok(skillBlocked.ok === false, '技巧第 21 次被拦');
ok(skillBlocked.code === 'WRITE_RATE_LIMITED', '码值固定 WRITE_RATE_LIMITED');
ok(skillBlocked.limit === 20 && skillBlocked.used === 20, '带额度与已用次数');
ok(skillBlocked.retryAfterMs > 0 && skillBlocked.retryAfterMs <= 60 * 60_000, '带 retryAfterMs');
ok(typeof skillBlocked.error === 'string' && skillBlocked.error.includes('20'), 'error 说清额度');
ok(typeof skillBlocked.hint === 'string' && skillBlocked.hint.includes('提示注入'), 'hint 解释为什么要拦');

// ── 类别/会话互不影响 ────────────────────────────────────────────────────
ok(guard.check('memory', 'group:123').ok === true, '记忆类别不受技巧影响');
ok(guard.check('skill', 'group:456').ok === true, '别的会话不受影响');
ok(guard.check('inner', 'group:123').ok === true, '内心类别不受影响');

// ── 窗口过期后恢复 ──────────────────────────────────────────────────────
clock += 60 * 60_000 + 1;
ok(guard.check('skill', 'group:123').ok === true, '一小时过后恢复');
ok(guard.used('skill', 'group:123') === 0, '过窗口计数清零');

// ── 内心：90 次后拦 ─────────────────────────────────────────────────────
for (let i = 0; i < WRITE_LIMITS.inner.max; i += 1) guard.check('inner', 'private:9').commit();
const innerBlocked = guard.check('inner', 'private:9');
ok(innerBlocked.ok === false && innerBlocked.limit === 90, '内心 90 次后拦');

// ── 信箱：30 次后拦 ─────────────────────────────────────────────────────
for (let i = 0; i < WRITE_LIMITS.mailbox.max; i += 1) guard.check('mailbox', 'subsystem:main').commit();
ok(guard.check('mailbox', 'subsystem:main').ok === false, '信箱 30 次后拦');

// ── 未知类别不拦（向前兼容：新端点没登记额度时不能被误杀）────────────────
ok(guard.check('new-kind', 'x').ok === true, '未知类别放行');

// ── 参数兜底 ────────────────────────────────────────────────────────────
ok(guard.check('inner', '').ok === true, '空 key 不崩');
ok(guard.check('inner', 'k'.repeat(500)).ok === true, '超长 key 被截断后不崩');
const noCommit = guard.check('memory', 'group:123');
ok(noCommit.ok === true && typeof noCommit.commit === 'function', 'commit 一定是函数');

// ── reset ───────────────────────────────────────────────────────────────
guard.reset();
ok(guard.used('inner', 'private:9') === 0, 'reset 清空');

console.log(`✅ test-write-guard：${passed} 项断言通过`);
