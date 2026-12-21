// 心念（inner-state v4）：置顶 + 流水、预算淘汰、配置归一、迁移、隐私。
// 纯逻辑，不读仓库、不联网。
import assert from 'node:assert/strict';
import {
  INNER_VERSION, THOUGHT_LIMITS, normalizeThoughtConfig,
  emptyInnerState, normalizeInnerState, addThought, updateThought, removeThought,
  applyThoughtLimits, thoughtsStats, estimateThoughtTokens, findThought,
  innerStats, addPlan,
} from '../src/inner-state.js';
import { scanThoughts } from '../src/character-home-guard.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const NOW = Date.parse('2026-11-16T12:00:00+08:00');
const CAPS = { pinSlots: 3, maxTokens: 2000 };

// ── 1. 版本与空结构 ────────────────────────────────────────────────────────
{
  const empty = emptyInnerState(NOW);
  ok(empty.version === INNER_VERSION && INNER_VERSION === 4, '版本升到 4');
  ok(Array.isArray(empty.thoughts.pinned) && Array.isArray(empty.thoughts.stream), '空状态带置顶/流水');
  const stats = thoughtsStats(empty, { maxTokens: 2000 });
  ok(stats.total === 0 && stats.tokens === 0 && stats.budget === 2000, '空状态统计为 0');
}

// ── 2. v3 迁移：旧文件没有 thoughts，其它字段不丢 ────────────────────────
{
  const legacy = {
    version: 3,
    updatedAt: '2026-11-01T00:00:00.000Z',
    plans: { short: [{ id: 'p1', text: '旧规划', status: 'open', importance: 8 }], medium: [], long: [] },
    emotions: { base: { happiness: { value: 700, short: 1, long: 0 } }, custom: [] },
    feelings: { base: { love: 5 }, custom: [] },
  };
  const migrated = normalizeInnerState(legacy, NOW);
  ok(migrated.version === 4, 'v3 读成 v4');
  ok(migrated.plans.short.length === 1 && migrated.plans.short[0].text === '旧规划', '旧规划保留');
  ok(migrated.thoughts.pinned.length === 0 && migrated.thoughts.stream.length === 0, '旧文件补空心念');
  ok(migrated.emotions.base.happiness.value === 700, '旧情绪保留');
}

// ── 3. 添加：置顶/流水都“新的在前” ───────────────────────────────────────
{
  let state = emptyInnerState(NOW);
  state = addThought(state, { text: '第一条流水' }, NOW, CAPS);
  state = addThought(state, { text: '第二条流水' }, NOW + 1000, CAPS);
  state = addThought(state, { text: '置顶的想法', pin: true }, NOW + 2000, CAPS);
  ok(state.thoughts.stream[0].text === '第二条流水', '流水新的在前');
  ok(state.thoughts.pinned[0].text === '置顶的想法', '置顶新的在前');
  ok(state.thoughts.stream.length === 2 && state.thoughts.pinned.length === 1, '置顶和流水分开存');
}

// ── 4. 置顶槽位满：最旧的置顶降到流水头部 ────────────────────────────────
{
  let state = emptyInnerState(NOW);
  state = addThought(state, { text: 'A', pin: true }, NOW, CAPS);
  state = addThought(state, { text: 'B', pin: true }, NOW + 1, CAPS);
  state = addThought(state, { text: 'C', pin: true }, NOW + 2, CAPS);
  state = addThought(state, { text: 'D', pin: true }, NOW + 3, CAPS);
  ok(state.thoughts.pinned.length === 3, '置顶最多 3 槽');
  ok(state.thoughts.pinned.map((t) => t.text).join('') === 'DCB', '新置顶在前');
  ok(state.thoughts.stream[0].text === 'A', '最旧的置顶被降到流水');
  ok(state.thoughts.stream.length === 1, '降级不丢内容');
}

// ── 5. 预算淘汰：只从流水尾部淘汰，置顶永远保留 ──────────────────────────
{
  // 预算下限是 200 token（配置不允许更小）；每条流水 300 字 ≈ 200 token，所以会淘汰到只剩置顶。
  const budget = 200;
  let state = emptyInnerState(NOW);
  state = addThought(state, { text: '置顶必须保留', pin: true }, NOW, { pinSlots: 3, maxTokens: budget });
  for (let i = 0; i < 8; i += 1) {
    state = addThought(state, { text: `流水 ${i} ${'字'.repeat(290)}` }, NOW + i, { pinSlots: 3, maxTokens: budget });
  }
  const stats = thoughtsStats(state, { maxTokens: budget });
  ok(state.thoughts.pinned.length === 1, '置顶没被淘汰');
  ok(stats.tokens <= budget, `总预算不超（${stats.tokens}/${budget}）`);
  ok(state.thoughts.stream.every((t) => !t.text.startsWith('流水 0')), '最旧的流水被淘汰');
  ok(state.thoughts.stream.length <= 1, '长流水被淘汰到预算内');
}

// ── 6. 更新：改文字、置顶、取消置顶 ──────────────────────────────────────
{
  let state = emptyInnerState(NOW);
  state = addThought(state, { text: '还没想好', pin: true }, NOW, CAPS);
  const id = state.thoughts.pinned[0].id;
  state = updateThought(state, id, { text: '想好一半' }, NOW + 1, CAPS);
  ok(findThought(state, id).thought.text === '想好一半', '文字可更新');
  state = updateThought(state, id, { pin: false }, NOW + 2, CAPS);
  ok(state.thoughts.pinned.length === 0 && state.thoughts.stream[0].id === id, '取消置顶进流水');
  state = updateThought(state, id, { pin: true }, NOW + 3, CAPS);
  ok(state.thoughts.pinned[0].id === id && state.thoughts.stream.length === 0, '再置顶回顶部');
  const missing = updateThought(state, 'nope', { text: 'x' }, NOW + 4, CAPS);
  ok(thoughtsStats(missing).total === 1, '更新不存在的 id 不改状态');
}

// ── 7. 删除：单条/多条；删除不存在的不报错 ───────────────────────────────
{
  let state = emptyInnerState(NOW);
  state = addThought(state, { text: '一' }, NOW, CAPS);
  state = addThought(state, { text: '二' }, NOW + 1, CAPS);
  state = addThought(state, { text: '三', pin: true }, NOW + 2, CAPS);
  const ids = [state.thoughts.stream[0].id, state.thoughts.pinned[0].id];
  state = removeThought(state, ids, NOW + 3);
  ok(thoughtsStats(state).total === 1, '删除多条');
  state = removeThought(state, ['nope'], NOW + 4);
  ok(thoughtsStats(state).total === 1, '删除不存在的不改状态');
}

// ── 8. 配置归一与“调小槽位立刻生效” ─────────────────────────────────────
{
  const clamped = normalizeThoughtConfig({ pinSlots: 99, maxTokens: 1 });
  ok(clamped.pinSlots === THOUGHT_LIMITS.maxPinned, '槽位上限收敛到 10');
  ok(clamped.maxTokens === 200, '预算下限收敛到 200');
  const fallback = normalizeThoughtConfig(null);
  ok(fallback.pinSlots === 3 && fallback.maxTokens === 2000, '缺省为 3 槽 / 2000 token');

  let state = emptyInnerState(NOW);
  for (const text of ['A', 'B', 'C', 'D']) state = addThought(state, { text, pin: true }, NOW, { pinSlots: 5, maxTokens: 2000 });
  ok(state.thoughts.pinned.length === 4, '5 槽时可置顶 4 条');
  const narrowed = applyThoughtLimits(state, { pinSlots: 2, maxTokens: 2000 }, NOW + 1);
  ok(narrowed.thoughts.pinned.length === 2, '槽位调小后置顶收敛到 2');
  ok(narrowed.thoughts.stream.length === 2, '多出来的置顶降到流水');
}

// ── 9. 单条长度与估算 ────────────────────────────────────────────────────
{
  let state = emptyInnerState(NOW);
  state = addThought(state, { text: '长'.repeat(500) }, NOW, CAPS);
  ok(state.thoughts.stream[0].text.length === THOUGHT_LIMITS.itemChars, '单条截到 300 字');
  ok(estimateThoughtTokens('字'.repeat(300)) === 200, '300 汉字 ≈ 200 token');
  ok(estimateThoughtTokens('') === 0, '空文本 0 token');
}

// ── 10. 统计与内层总统计 ─────────────────────────────────────────────────
{
  let state = emptyInnerState(NOW);
  state = addThought(state, { text: '想法', pin: true }, NOW, CAPS);
  state = addPlan(state, { layer: 'short', text: '做一件事' }, NOW, { caps: { short: 100, medium: 80, long: 60 } });
  const stats = innerStats(state);
  ok(stats.thoughts.pinned === 1 && stats.thoughts.total === 1, 'innerStats 带心念计数');
  ok(stats.openPlans === 1, '规划统计不受影响');
}

// ── 11. 隐私扫描：普通文本放行，证件号拒绝 ───────────────────────────────
{
  let state = emptyInnerState(NOW);
  state = addThought(state, { text: '今天想把提示词理顺' }, NOW, CAPS);
  ok(scanThoughts(state) === null, '普通心念通过');
  state = addThought(state, { text: '身份证 110105199003071234' }, NOW, CAPS);
  const problem = scanThoughts(state);
  ok(problem && problem.ok === false && problem.code === 'THOUGHT_PRIVACY', '证件号被拦');
}

// ── 12. 坏数据兜底 ───────────────────────────────────────────────────────
{
  const bad = normalizeInnerState({
    version: 4,
    thoughts: {
      pinned: [{ text: '' }, null, { id: 'dup', text: '重复 1' }, { id: 'dup', text: '重复 2' }],
      stream: 'not-an-array',
    },
  }, NOW);
  ok(bad.thoughts.pinned.length === 2, '空文本/坏项被丢掉');
  ok(bad.thoughts.pinned[0].id !== bad.thoughts.pinned[1].id, '重复 id 自动换新');
  ok(bad.thoughts.stream.length === 0, '非数组流水回空');
}

if (failures) {
  console.error(`\n❌ test-inner-thoughts 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-inner-thoughts 通过');
