// P22-R3：内心 compact / tick 摘要 契约。
//
// 目标：read 默认 ≤10k（现在 25.5k），但要保留改东西必须的 id/正文/重要度/状态；
// tick 摘要 ≤1200 且带 id；同版本 10 分钟内重复 read 回 unchanged。
import assert from 'node:assert/strict';
import {
  emptyInnerState, normalizeInnerState, compactInnerState, renderInnerTickBrief, shouldReuseInnerRead, clearFinishedPlans,
} from '../src/inner-state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const now = Date.parse('2026-11-22T12:00:00.000Z');
const state = emptyInnerState(now);
state.updatedAt = '2026-11-22T12:00:00.000Z';
const makePlan = (layer, i, status = 'open') => ({
  id: `plan-${layer}-${i}`,
  layer,
  text: `${layer}规划${i}：${'正文'.repeat(60)}`,
  status,
  importance: i % 10,
  note: `备注${i}：${'很长的备注内容'.repeat(50)}`,
  createdAt: new Date(now - i * 1000).toISOString(),
  updatedAt: new Date(now - i * 1000).toISOString(),
  completedAt: status === 'done' ? new Date(now).toISOString() : '',
  source: 'model',
  importanceLocked: false,
  dueAt: '',
  alarmAt: '',
  durationDays: 14,
});
state.plans.short = Array.from({ length: 14 }, (_, i) => makePlan('short', i));
state.plans.medium = Array.from({ length: 2 }, (_, i) => makePlan('medium', i));
state.plans.long = Array.from({ length: 4 }, (_, i) => makePlan('long', i));
// 10 条已完成 + 1 条已放下：compact 只该给计数，不该带整条正文。
state.plans.short.push(...Array.from({ length: 10 }, (_, i) => makePlan('short', 100 + i, 'done')));
state.plans.short.push(makePlan('short', 200, 'dropped'));
state.thoughts.pinned = Array.from({ length: 2 }, (_, i) => ({ id: `thought-p-${i}`, text: `置顶心念${i}${'想'.repeat(60)}`, pin: true, createdAt: new Date(now).toISOString() }));
state.thoughts.stream = Array.from({ length: 15 }, (_, i) => ({ id: `thought-s-${i}`, text: `流水心念${i}${'念'.repeat(60)}`, pin: false, createdAt: new Date(now).toISOString() }));
state.emotions.base.happiness.value = 800;
state.emotions.base.anger.value = 95;
state.emotions.base.sadness.value = 90;
state.emotions.base.fear.value = 72;

const normalized = normalizeInnerState(state);
const fullText = JSON.stringify(normalized);
const compact = compactInnerState(normalized, { noteChars: 32, streamLimit: 3 });
const compactText = JSON.stringify(compact);
const withFinished = compactInnerState(normalized, { noteChars: 32, streamLimit: 3, includeFinished: true });

ok(normalized.plans.short.length === 25, 'fixture 正常归一化');
ok(fullText.length >= 12000, `full 足够大（${fullText.length}）`);
ok(compactText.length <= 6000, `compact ≤6000（实际 ${compactText.length}）`);
ok(compactText.length <= fullText.length * 0.5, 'compact 至少比 full 小一半');
ok(compact.plans.short.length === 14, 'compact 默认只留进行中（14 条）');
ok(compact.plans.short[0].id.startsWith('plan-short-'), 'compact 保留规划 id');
ok(compact.plans.short[0].note.length <= 40 && compact.plans.short[0].noteTruncated === true, '备注截 40 字');
ok(!('source' in compact.plans.short[0]) && !('createdAt' in compact.plans.short[0]) && !('completedAt' in compact.plans.short[0]), 'compact 去掉非必要时间字段');
ok(compact.completedCounts.short === 10, '已完成只给计数');
ok(compact.droppedCounts.short === 1, '已放下只给计数');
ok(withFinished.plans.short.length === 25, 'includeFinished=true 保留全部规划（排障用）');
ok(compact.thoughts.pinned.length === 2 && compact.thoughts.stream.length === 3 && compact.thoughts.streamTotal === 15, '心念置顶+流水前 3');

// 清理历史：只清 done+dropped，进行中不动。
const cleared = clearFinishedPlans(normalized, 'short', { statuses: ['done', 'dropped'], now });
ok(cleared.removed.length === 11, 'clearFinishedPlans 清掉 10 done + 1 dropped');
ok(cleared.state.plans.short.length === 14, '清理后进行中仍 14 条');
ok(cleared.state.plans.short.every((item) => item.status === 'open' || item.status === 'doing'), '清理后只剩进行中');

const tick = renderInnerTickBrief(normalized, { maxChars: 1200 });
ok(tick.length <= 1200, `tick ≤1200（实际 ${tick.length}）`);
ok(tick.includes('plan-short-'), 'tick 带规划 id');
ok(tick.includes('更新：'), 'tick 带更新时间');
ok(tick.includes('短期规划') && tick.includes('中期规划') && tick.includes('长期规划'), 'tick 三层都有标记');
ok(tick.includes('还有') && tick.includes('read 看'), 'tick 预算不够时说明剩余条数');

const last = { updatedAt: normalized.updatedAt, at: now };
ok(shouldReuseInnerRead(last, normalized.updatedAt, { now: now + 60_000, ttlMs: 600_000 }) === true, '10 分钟内同版本可复用');
ok(shouldReuseInnerRead(last, '2026-11-22T12:00:01.000Z', { now: now + 60_000, ttlMs: 600_000 }) === false, '版本变了不复用');
ok(shouldReuseInnerRead(last, normalized.updatedAt, { now: now + 700_000, ttlMs: 600_000 }) === false, '超过 10 分钟不复用');

const empty = compactInnerState(normalizeInnerState(null));
ok(Array.isArray(empty.plans.short) && empty.plans.short.length === 0, '空状态 compact 安全');
ok(empty.thoughts.pinned.length === 0 && empty.completedCounts.short === 0 && empty.droppedCounts.short === 0, '空状态计数归零');

if (failures) {
  console.error(`\n❌ test-p22-inner-compact 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p22-inner-compact 通过');
