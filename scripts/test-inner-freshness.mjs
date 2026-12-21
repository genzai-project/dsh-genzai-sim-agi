// P14-R4：内心四项新鲜度 + “至少两项/最久没动”提醒。
import assert from 'node:assert/strict';
import {
  emptyInnerState, normalizeInnerState, setEmotion, setFeeling,
  addPlan, addThought, innerFreshness, innerFreshnessHint,
} from '../src/inner-state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const t0 = 1_800_000_000_000;
const H = 3600000;

const empty = emptyInnerState(t0);
ok(Date.parse(empty.emotions.updatedAt) === t0, '空状态情绪有时间戳');
ok(Date.parse(empty.feelings.updatedAt) === t0, '空状态情感有时间戳');

const legacy = normalizeInnerState({ updatedAt: new Date(t0 - 10 * H).toISOString(), emotions: { base: {} }, feelings: { base: {} } }, t0);
ok(legacy.emotions.updatedAt === legacy.updatedAt, '旧数据情绪回退整份更新时间');
ok(legacy.feelings.updatedAt === legacy.updatedAt, '旧数据情感回退整份更新时间');

let state = normalizeInnerState(null, t0);
state = setEmotion(state, 'happiness', { value: 700, short: 2, long: 4 }, t0 + 1 * H);
ok(state.emotions.updatedAt === new Date(t0 + 1 * H).toISOString(), 'setEmotion 更新情绪时间');
state = setFeeling(state, 'love', 8, t0 + 2 * H);
ok(state.feelings.updatedAt === new Date(t0 + 2 * H).toISOString(), 'setFeeling 更新情感时间');
state = addPlan(state, { layer: 'short', text: '收尾 R4' }, t0 + 3 * H);
state = addThought(state, { text: '先别急着换段' }, t0 + 4 * H);

const fresh = innerFreshness(state, { now: t0 + 10 * H });
ok(fresh.emotions.ageMs === 9 * H, '情绪年龄 = 9h', String(fresh.emotions.ageMs));
ok(fresh.feelings.ageMs === 8 * H, '情感年龄 = 8h', String(fresh.feelings.ageMs));
ok(fresh.plans.ageMs === 7 * H, '规划年龄取最新规划', String(fresh.plans.ageMs));
ok(fresh.thoughts.ageMs === 6 * H, '心念年龄 = 6h', String(fresh.thoughts.ageMs));

// 只有一项过期 → 提醒那一项
const hintStale = innerFreshnessHint({
  touched: ['emotions', 'thoughts'],
  freshness: { plans: { ageMs: 1 * H }, emotions: { ageMs: 8 * H }, feelings: { ageMs: 1 * H }, thoughts: { ageMs: 0 } },
  staleHours: 6,
});
ok(hintStale.includes('这几项很久没动了：情绪'), '过期项优先提醒', hintStale);
// 只动 1 项、没有过期 → 提醒至少两项
const hintOne = innerFreshnessHint({
  touched: ['thoughts'],
  freshness: { plans: { ageMs: 1 * H }, emotions: { ageMs: 1 * H }, feelings: { ageMs: 1 * H }, thoughts: { ageMs: 0 } },
  staleHours: 6,
});
ok(hintOne.includes('只动了 1 项') && hintOne.includes('至少动两项'), '只动 1 项提醒至少两项', hintOne);
// 动了两项且没过期 → 不提醒
const quiet = innerFreshnessHint({
  touched: ['emotions', 'thoughts'],
  freshness: { plans: { ageMs: H }, emotions: { ageMs: 0 }, feelings: { ageMs: H }, thoughts: { ageMs: 0 } },
  staleHours: 6,
});
ok(quiet === '', '两项且未过期不打扰');

// 未知块名忽略
ok(innerFreshnessHint({ touched: ['nope'], freshness: {}, staleHours: 6 }).includes('只动了 0 项'), '未知块不计入');

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-inner-freshness 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-inner-freshness 通过');
