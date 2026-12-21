// Token 防爆破纯逻辑回归（不启桥接、不发 QQ）。
import assert from 'node:assert/strict';
import {
  DEFAULT_TOKEN_GUARD, localDayStart, evaluateWakeBudget, evaluateOutbound, isFreeWakeReason,
} from '../src/token-guard.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const now = new Date('2026-10-23T15:00:00+08:00').getTime();
const todayStart = localDayStart(now);
assert.equal(todayStart, new Date('2026-10-23T00:00:00+08:00').getTime());

// 每天唤醒上限：群 20 / 私聊 10
const group20 = Array.from({ length: 20 }, (_, i) => now - 60_000 * (20 - i));
const groupBlocked = evaluateWakeBudget({ key: 'group:402', wakeTimes: group20, now, guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0 } });
assert.equal(groupBlocked.blocked, true);
assert.equal(groupBlocked.reason, 'day');
assert.equal(groupBlocked.dayCount, 20);
const group19 = evaluateWakeBudget({ key: 'group:402', wakeTimes: group20.slice(1), now, guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0 } });
assert.equal(group19.blocked, false);
const private10 = Array.from({ length: 10 }, (_, i) => now - 60_000 * (10 - i));
const privateBlocked = evaluateWakeBudget({ key: 'private:123', wakeTimes: private10, now, guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0 } });
assert.equal(privateBlocked.blocked, true);
assert.equal(privateBlocked.reason, 'day');
assert.ok(privateBlocked.retryAfterMs > 0, 'day 拦截必须带 retryAfterMs（否则桥接不会排重试，积压永远不补）');

// 两次苏醒最小间隔：30 秒前刚醒，要求 120 秒 → 还差 90 秒
const gap = evaluateWakeBudget({
  key: 'private:123', wakeTimes: [now - 30_000], now,
  guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 120_000, privateMaxWakesPerDay: 10 },
});
assert.equal(gap.blocked, true);
assert.equal(gap.reason, 'gap');
assert.equal(gap.retryAfterMs, 90_000);
// 被直接 @ / 叫到：可越过 2 分钟间隔、也可越过每日次数（directBypassDay 默认开）
const direct = evaluateWakeBudget({
  key: 'group:402', wakeTimes: [now - 30_000], now, direct: true,
  guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 120_000, maxDailyCostCNY: 0 },
});
assert.equal(direct.blocked, false);
// 每日次数用尽时，direct 仍要能醒（2026-10-31：跨天前主人 @ 也不理）
const directDay = evaluateWakeBudget({
  key: 'private:123', wakeTimes: private10, now, direct: true,
  guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0 },
});
assert.equal(directDay.blocked, false, 'direct 应豁免每日次数');
const directDayOff = evaluateWakeBudget({
  key: 'private:123', wakeTimes: private10, now, direct: true,
  guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0, directBypassDay: false },
});
assert.equal(directDayOff.blocked, true, 'directBypassDay=false 时仍按每日次数拦');
assert.equal(directDayOff.reason, 'day');
const directOff = evaluateWakeBudget({
  key: 'group:402', wakeTimes: [now - 30_000], now, direct: true,
  guard: { ...DEFAULT_TOKEN_GUARD, directBypassGap: false, minWakeGapMs: 120_000, maxDailyCostCNY: 0 },
});
assert.equal(directOff.blocked, true);
assert.equal(directOff.reason, 'gap');

// 回复后回访（replyCheck）不占每日次数（2026-11-03）：
// 一次真实对话以前要花 2 次额度（回复 + 回访），私聊 10 次/天实际只能聊 5 轮。
const filled = Array.from({ length: 10 }, (_, i) => now - 60_000 * (10 - i));
const replyCheckFree = evaluateWakeBudget({
  key: 'private:123', wakeTimes: filled, budgetTimes: filled, reason: 'replyCheck', now,
  guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0 },
});
assert.equal(replyCheckFree.blocked, false, 'replyCheck 不该占每日次数');
assert.equal(replyCheckFree.free, true);
assert.equal(replyCheckFree.dayCount, 10);
const realMessageBlocked = evaluateWakeBudget({
  key: 'private:123', wakeTimes: filled, budgetTimes: filled, reason: 'private', now,
  guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0 },
});
assert.equal(realMessageBlocked.blocked, true, '真实消息仍然要吃每日次数');
assert.equal(realMessageBlocked.reason, 'day');
assert.equal(realMessageBlocked.free, false);
const freeOff = evaluateWakeBudget({
  key: 'private:123', wakeTimes: filled, budgetTimes: filled, reason: 'replyCheck', now,
  guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0, replyCheckFree: false },
});
assert.equal(freeOff.blocked, true, '关掉 replyCheckFree 后退回旧语义');
// 全量时间线（间隔）与计费时间线分开：间隔内醒过仍要拦，与日额度无关。
const gapWins = evaluateWakeBudget({
  key: 'private:123',
  wakeTimes: [now - 60_000, ...filled],
  budgetTimes: filled.slice(0, 9),
  reason: 'private', now,
  guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 120_000 },
});
assert.equal(gapWins.blocked, true);
assert.equal(gapWins.reason, 'gap');
assert.equal(isFreeWakeReason('replyCheck'), true);
assert.equal(isFreeWakeReason('replyCheck:extra'), true);
assert.equal(isFreeWakeReason('private'), false);

// 近 24h 花费上限
const costBlocked = evaluateWakeBudget({ key: 'group:402', wakeTimes: [now - 10 * 60_000], now, guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0, maxDailyCostCNY: 6 }, cost: 6.01 });
assert.equal(costBlocked.blocked, true);
assert.equal(costBlocked.reason, 'cost');
const costOk = evaluateWakeBudget({ key: 'group:402', wakeTimes: [now - 10 * 60_000], now, guard: { ...DEFAULT_TOKEN_GUARD, minWakeGapMs: 0, maxDailyCostCNY: 6 }, cost: 5.99 });
assert.equal(costOk.blocked, false);

// 单次醒来发 10 条 → 硬拦；8 条刚好；第 9 条拦
const ten = evaluateOutbound({ used: 0, count: 10, guard: DEFAULT_TOKEN_GUARD });
assert.equal(ten.blocked, true);
assert.equal(ten.max, 8);
assert.match(ten.error, /总结/, '10 条被拦时要明确让模型先总结，而不是只报数字');
assert.match(ten.error, /10 条/, '拦截文案要点出「拆 10 条」这个具体场景');
const eight = evaluateOutbound({ used: 0, count: 8, guard: DEFAULT_TOKEN_GUARD });
assert.equal(eight.blocked, false);
assert.equal(eight.next, 8);
const ninth = evaluateOutbound({ used: 8, count: 1, guard: DEFAULT_TOKEN_GUARD });
assert.equal(ninth.blocked, true);
assert.equal(ninth.next, 9);

// 关闭后全放行
assert.equal(evaluateWakeBudget({ key: 'group:402', wakeTimes: group20, now, guard: { ...DEFAULT_TOKEN_GUARD, enabled: false } }).blocked, false);
assert.equal(evaluateOutbound({ used: 99, count: 99, guard: { ...DEFAULT_TOKEN_GUARD, enabled: false } }).blocked, false);

// 2026-11-11 B3：桥接接线改成行为断言；prompt/MCP/设置页/scheduler 的文本契约
// 由 test-preset-prompt / test-qq-preset-contract / test-client-contract /
// test-bili-workspace / test-token-budget-service 覆盖。
{
  const h = await bridgeHarness({
    config: { socialV2: { enabled: true, tools: {}, tokenGuard: { enabled: true, maxOutboundPerTurn: 8 } } },
  });
  try {
    const wake = h.buildWakePromptV2('group:456', 'question');
    assert.ok(wake.includes('5000 字'), '唤醒提示词必须覆盖 5000 字长文');
    assert.ok(wake.includes('拆成 10 条'), '唤醒提示词必须拒绝拆 10 条');
    assert.ok(wake.includes('当日 token 额度'), '唤醒提示词必须用当日额度口径');
    const st = h.getSocialV2State('group:456');
    st.tokenTurnSent = 8;
    const block = h.tokenGuardSendBlock('group:456', st, 1);
    assert.equal(block?.code, 'TOKEN_GUARD_SEND_LIMIT', '单次第 9 条必须被发送闸拦住');
  } finally {
    await h.close();
  }
}

console.log('token guard tests OK');
