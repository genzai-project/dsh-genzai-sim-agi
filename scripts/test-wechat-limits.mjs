// @domain config-security,bridge
// 微信限频/冷却/每日上限（P73-S1）：纯计算用 limits-cases.json 夹具；内存限流器注入时钟验证
// 每会话/全局限频、自由插话冷却+每分钟上限、每日自然日重置与 reset()。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WECHAT_DAY_MS, localDayKey, msUntilNextLocalDay, pruneTimestamps, checkSlidingWindow, checkCooldown,
  checkSendRate, checkDailyLimit, createWechatLimits,
} from '../src/wechat/limits.js';
import { DEFAULT_WECHAT_CONFIG } from '../src/wechat/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'wechat');
let checks = 0;
const ok = (cond, message) => { checks += 1; assert.ok(cond, message); };
const eq = (a, b, message) => { checks += 1; assert.deepEqual(a, b, message); };

const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'limits-cases.json'), 'utf8'));
const NOW = fixture.now;
ok(NOW === 1800000000000, '夹具基准时刻');

// ── 滑动窗口 ───────────────────────────────────────────────────────────────
for (const c of fixture.sliding) {
  const input = [...c.timestamps];
  const r = checkSlidingWindow(c.timestamps, { now: NOW, limit: c.limit });
  ok(r.allowed === c.expect.allowed, `sliding/${c.id} allowed`);
  ok(r.used === c.expect.used, `sliding/${c.id} used`);
  ok(r.remaining === c.expect.remaining, `sliding/${c.id} remaining`);
  ok(r.retryAfterMs === c.expect.retryAfterMs, `sliding/${c.id} retryAfterMs 期望 ${c.expect.retryAfterMs} 实际 ${r.retryAfterMs}`);
  eq(c.timestamps, input, `sliding/${c.id} 不修改入参数组`);
}
{
  const r = checkSlidingWindow([NOW - 1000, NOW - 2000], { now: NOW, limit: 3, windowMs: 10000 });
  ok(r.allowed === true && r.windowMs === 10000 && r.limit === 3, 'checkSlidingWindow 支持自定义 windowMs');
  const bad = checkSlidingWindow('not-array', { now: NOW, limit: 3 });
  ok(bad.allowed === true && bad.used === 0, '非数组时间戳按空历史处理');
  const failClosed = checkSlidingWindow([], { now: NOW, limit: undefined });
  ok(failClosed.allowed === false && failClosed.retryAfterMs === 60000, 'limit 非数字时 fail-closed（不放行）');
  eq(pruneTimestamps([NOW - 60000, NOW - 59999, NOW, NOW + 1, 'x', Number.NaN], NOW), [NOW - 59999, NOW], 'pruneTimestamps 保留 (now-60s, now] 的有限数字');
}

// ── 冷却 ───────────────────────────────────────────────────────────────────
for (const c of fixture.cooldown) {
  const r = checkCooldown(c.lastAt, { now: NOW, cooldownMs: c.cooldownMs });
  ok(r.allowed === c.expect.allowed, `cooldown/${c.id} allowed`);
  ok(r.retryAfterMs === c.expect.retryAfterMs, `cooldown/${c.id} retryAfterMs`);
}
{
  ok(checkCooldown(NOW, { now: NOW + 1000, cooldownMs: 0 }).allowed === true, 'cooldownMs=0 视为无冷却');
  ok(checkCooldown('garbage', { now: NOW, cooldownMs: 5000 }).allowed === true, '非法 lastAt 视为没有历史');
  const future = checkCooldown(NOW + 5000, { now: NOW, cooldownMs: 30000 });
  ok(future.allowed === false && future.retryAfterMs === 35000, '未来时间戳的 lastAt 仍按冷却未到处理');
}

// ── 发送限频（每会话 + 全局）───────────────────────────────────────────────
for (const c of fixture.sendRate) {
  const r = checkSendRate({
    now: NOW, chatTimestamps: c.chatTimestamps, globalTimestamps: c.globalTimestamps,
    perChatPerMinute: c.perChatPerMinute, globalPerMinute: c.globalPerMinute,
  });
  ok(r.allowed === c.expect.allowed, `sendRate/${c.id} allowed`);
  ok(r.reason === c.expect.reason && r.code === c.expect.code && r.scope === c.expect.scope, `sendRate/${c.id} reason/code/scope`);
  ok(r.retryAfterMs === c.expect.retryAfterMs, `sendRate/${c.id} retryAfterMs 期望 ${c.expect.retryAfterMs} 实际 ${r.retryAfterMs}`);
}
{
  const recent = (n) => Array.from({ length: n }, (_, i) => NOW - (i + 1) * 1000);
  ok(DEFAULT_WECHAT_CONFIG.send.perChatPerMinute === 6 && DEFAULT_WECHAT_CONFIG.send.globalPerMinute === 20,
    '发送限频默认每会话 6 条/分、全局 20 条/分');
  ok(checkSendRate({ now: NOW, chatTimestamps: recent(5), globalTimestamps: recent(19) }).allowed === true, '默认限频阈值内放行');
  const chatMax = checkSendRate({ now: NOW, chatTimestamps: recent(6), globalTimestamps: [] });
  ok(chatMax.allowed === false && chatMax.reason === 'chat_rate_limited' && chatMax.scope === 'per-chat'
    && chatMax.code === 'WECHAT_RATE_LIMITED', '默认每会话 6 条/分：第 7 条拒绝');
  const globalMax = checkSendRate({ now: NOW, chatTimestamps: recent(1), globalTimestamps: recent(20) });
  ok(globalMax.allowed === false && globalMax.reason === 'global_rate_limited' && globalMax.scope === 'global',
    '默认全局 20 条/分：第 21 条拒绝');
  // 先查每会话：两层都超时报告 chat
  const both = checkSendRate({ now: NOW, chatTimestamps: recent(6), globalTimestamps: recent(20) });
  ok(both.reason === 'chat_rate_limited' && both.scope === 'per-chat', '两层都超时先报每会话');
}

// ── 每日上限（纯计算）与自然日工具 ─────────────────────────────────────────
{
  ok(localDayKey(NOW) === `${new Date(NOW).getFullYear()}-${String(new Date(NOW).getMonth() + 1).padStart(2, '0')}-${String(new Date(NOW).getDate()).padStart(2, '0')}`,
    'localDayKey 按本机本地日期 YYYY-MM-DD');
  ok(/^\d{4}-\d{2}-\d{2}$/.test(localDayKey(0)), 'localDayKey 格式稳定（0 也能归一成本地日期）');
  const until = msUntilNextLocalDay(NOW);
  ok(until > 0 && until <= 25 * 3600 * 1000, '距下一个本地零点为正且不超过 25 小时');
  const next = new Date(NOW + until);
  ok(next.getHours() === 0 && next.getMinutes() === 0 && next.getSeconds() === 0 && next.getMilliseconds() === 0,
    'now + msUntilNextLocalDay(now) 恰好落在本地 00:00:00.000');
  ok(msUntilNextLocalDay(NOW) === msUntilNextLocalDay(NOW) && WECHAT_DAY_MS === 86400000, '纯确定性 + 常量 24h 毫秒');
}
for (const c of fixture.daily) {
  const r = checkDailyLimit({ action: c.action, used: c.used, maxPerDay: c.maxPerDay, now: NOW });
  ok(r.allowed === c.expect.allowed, `daily/${c.id} allowed`);
  ok(r.reason === c.expect.reason && r.code === c.expect.code, `daily/${c.id} reason/code`);
  ok(r.used === c.expect.used && r.remaining === c.expect.remaining, `daily/${c.id} used/remaining`);
  const expectRetry = c.expect.retryAfterMs === 'until-next-local-day' ? msUntilNextLocalDay(NOW) : c.expect.retryAfterMs;
  ok(r.retryAfterMs === expectRetry, `daily/${c.id} retryAfterMs`);
  ok(r.action === c.action, `daily/${c.id} 回显 action`);
}

// ── 内存限流器：发送每会话/全局 ────────────────────────────────────────────
{
  let clock = NOW;
  const lim = createWechatLimits({ now: () => clock });
  const sendCfg = { perChatPerMinute: 2, globalPerMinute: 3 };
  eq(lim.snapshot(), { now: NOW, chatSends: {}, globalSends: 0, daily: {} }, '新限流器为空');
  ok(lim.checkSend('chatA', sendCfg).allowed === true, '空计数允许发送');
  lim.recordSend('chatA'); // t
  clock = NOW + 1000;
  lim.recordSend('chatB'); // t+1000
  clock = NOW + 2000;
  ok(lim.checkSend('chatA', sendCfg).allowed === true, '每会话第 2 条允许');
  lim.recordSend('chatA'); // t+2000
  const T3 = NOW + 3 * 1000;
  clock = T3;
  let d = lim.checkSend('chatA', sendCfg);
  ok(d.allowed === false && d.reason === 'chat_rate_limited' && d.scope === 'per-chat' && d.retryAfterMs === 57000,
    'chatA 第 3 条在窗口内被每会话限频拒绝（retry 指向最早一条过期）');
  d = lim.checkSend('chatC', sendCfg);
  ok(d.allowed === false && d.reason === 'global_rate_limited' && d.scope === 'global' && d.retryAfterMs === 57000,
    '新会话 chatC 也受全局 3 条/分限制');
  eq(lim.snapshot(), { now: T3, chatSends: { chatA: 2, chatB: 1 }, globalSends: 3, daily: {} },
    'snapshot 反映计数（只读副本）');
  clock = NOW + 61000;
  ok(lim.checkSend('chatC', sendCfg).allowed === true, '窗口滑过后恢复放行');
  const snap = lim.snapshot();
  snap.chatSends.chatA = 999; snap.daily.autoLike = 999;
  ok(lim.snapshot().chatSends.chatA !== 999, '修改 snapshot 不影响内部状态');
  lim.reset();
  eq(lim.snapshot(), { now: NOW + 61000, chatSends: {}, globalSends: 0, daily: {} }, 'reset 清空计数');
  ok(lim.checkSend('chatA', sendCfg).allowed === true, 'reset 后可重新发送');
  // 常量 now 注入也支持
  const fixed = createWechatLimits({ now: NOW });
  ok(fixed.checkSend('x', { perChatPerMinute: 1, globalPerMinute: 5 }).allowed === true, 'createWechatLimits 接受常量 now');
  fixed.recordSend('x');
  const fx = fixed.checkSend('x', { perChatPerMinute: 1, globalPerMinute: 5 });
  ok(fx.allowed === false && fx.retryAfterMs === 60000, '常量时钟下同会话第 2 条拒绝并给满窗等待');
}

// ── 内存限流器：自由插话冷却 + 每分钟上限 ──────────────────────────────────
{
  let clock = NOW;
  const lim = createWechatLimits({ now: () => clock });
  let f = lim.checkFreeChat('room', { cooldownSec: 5, maxRepliesPerMinute: 2 });
  ok(f.allowed === true && f.cooldownMs === 5000 && f.maxRepliesPerMinute === 2, '首次自由插话放行');
  lim.recordFreeChat('room'); // t
  clock = NOW + 5000;
  f = lim.checkFreeChat('room', { cooldownSec: 5, maxRepliesPerMinute: 2 });
  ok(f.allowed === true, '冷却 5s 到点后可再次插话（窗口内第 2 条）');
  lim.recordFreeChat('room'); // t+5000
  clock = NOW + 10000;
  f = lim.checkFreeChat('room', { cooldownSec: 5, maxRepliesPerMinute: 2 });
  ok(f.allowed === false && f.reason === 'free_chat_rate_limited' && f.code === 'WECHAT_RATE_LIMITED' && f.retryAfterMs === 50000,
    '冷却已过但每分钟 2 条上限仍拒绝（retry 指向最早一条过期）');
  clock = NOW + 60000;
  ok(lim.checkFreeChat('room', { cooldownSec: 5, maxRepliesPerMinute: 2 }).allowed === true, '最早一条滑出 60s 窗口后恢复');
  // 冷却是每群独立：另一个群不受影响
  const other = lim.checkFreeChat('other-room', { cooldownSec: 30, maxRepliesPerMinute: 10 });
  ok(other.allowed === true, '自由插话冷却/上限按群独立');
  // 冷却优先于每分钟上限
  const lim2 = createWechatLimits({ now: () => clock });
  clock = NOW;
  lim2.recordFreeChat('r'); // t（同一时刻多记一次便于构造）
  lim2.recordFreeChat('r');
  clock = NOW + 1000;
  f = lim2.checkFreeChat('r', { cooldownSec: 30, maxRepliesPerMinute: 2 });
  ok(f.allowed === false && f.reason === 'free_chat_cooldown' && f.code === 'WECHAT_FREE_CHAT_COOLDOWN' && f.retryAfterMs === 29000,
    '冷却与每分钟上限同时满足时先报冷却（retryAfterMs 29s）');
  lim2.reset();
  ok(lim2.checkFreeChat('r', { cooldownSec: 30, maxRepliesPerMinute: 2 }).allowed === true, 'reset 也清自由插话状态');
}

// ── 内存限流器：每日动作上限 + 跨自然日 + reset ────────────────────────────
{
  let clock = NOW;
  const lim = createWechatLimits({ now: () => clock });
  let d = lim.checkDaily('autoLike', 3);
  ok(d.allowed === true && d.used === 0 && d.remaining === 3 && d.retryAfterMs === 0 && d.day === localDayKey(NOW), '每日上限初始可用');
  eq(lim.recordDaily('autoLike'), { action: 'autoLike', day: localDayKey(NOW), used: 1 }, 'recordDaily 返回累计数');
  lim.recordDaily('autoLike');
  d = lim.checkDaily('autoLike', 3);
  ok(d.allowed === true && d.used === 2 && d.remaining === 1, '2/3 时仍可用、剩 1');
  lim.recordDaily('autoLike');
  d = lim.checkDaily('autoLike', 3);
  ok(d.allowed === false && d.reason === 'daily_limit' && d.code === 'WECHAT_DAILY_LIMIT' && d.used === 3
    && d.remaining === 0 && d.retryAfterMs === msUntilNextLocalDay(clock), '3/3 时拒绝并给到本地次日零点的 retryAfterMs');
  ok(lim.checkDaily('autoComment', 2).allowed === true && lim.checkDaily('autoComment', 2).used === 0, '不同动作的每日计数互相独立');
  ok(lim.checkDaily('autoLike', 0).allowed === false, 'maxPerDay=0 一律拒绝');
  ok(lim.checkDaily('autoLike', 1).allowed === false, '调小上限立即生效（当前已 3 条）');
  const dayBefore = d.day;
  clock = NOW + msUntilNextLocalDay(NOW); // 恰好本地次日 00:00
  d = lim.checkDaily('autoLike', 3);
  ok(d.allowed === true && d.used === 0 && d.remaining === 3 && d.day !== dayBefore, '跨到本地次日 00:00 后每日计数归零');
  lim.recordDaily('autoLike');
  ok(lim.checkDaily('autoLike', 3).used === 1, '新的一天重新计数');
  eq(lim.snapshot().daily.autoLike, 1, 'snapshot 显示当天计数');
  lim.reset();
  ok(lim.checkDaily('autoLike', 3).used === 0 && lim.snapshot().daily.autoLike === undefined, 'reset 清空每日计数');
}

console.log(`✅ test-wechat-limits 通过（${checks} 项断言）`);
