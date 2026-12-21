#!/usr/bin/env node
/** test-inner-isolation.mjs —— P26：B站/QQ 非主人私聊只给情绪/情感；注入块也不带规划。 */
import assert from 'node:assert/strict';
import { normalizeInnerState, renderInnerState, compactInnerState } from '../src/inner-state.js';
import { buildInlineBlock } from '../src/home-orchestrator.js';

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${error.message}`); }
}

const raw = {
  version: 4,
  plans: {
    short: [{ id: 'p1', layer: 'short', text: '秘密短期规划', status: 'open', importance: 8 }],
    medium: [], long: [],
  },
  emotions: { base: { happiness: { value: 700, short: 0, long: 0 } }, custom: [] },
  feelings: { base: { empathy: 6 }, custom: [] },
  thoughts: { pinned: [{ id: 't1', text: '置顶心念' }], stream: [{ id: 't2', text: '流水心念' }] },
  updatedAt: new Date().toISOString(),
};
const state = normalizeInnerState(raw);

console.log('test-inner-isolation');

check('完整 render 有规划', () => {
  const text = renderInnerState(state, { includePlans: true });
  assert.match(text, /规划：/);
  assert.match(text, /秘密短期规划/);
});

check('includePlans=false 只剩情绪/情感', () => {
  const text = renderInnerState(state, { includePlans: false });
  assert.doesNotMatch(text, /规划：/);
  assert.doesNotMatch(text, /已完成：/);
  assert.doesNotMatch(text, /秘密短期规划/);
  assert.match(text, /情绪：/);
  assert.match(text, /情感：/);
});

check('compact includePlans=false 清空规划/心念', () => {
  const compact = compactInnerState(state, { includePlans: false });
  assert.deepEqual(compact.plans, {});
  assert.deepEqual(compact.thoughts, { pinned: [], stream: [], streamTotal: 0 });
  assert.ok(compact.emotions.base.happiness);
  assert.equal(compact.completedCounts && Object.keys(compact.completedCounts).length, 0);
});

check('B站主编排块不带规划', () => {
  const block = buildInlineBlock({ platform: 'bili', innerState: state });
  assert.doesNotMatch(block, /规划：/);
  assert.doesNotMatch(block, /秘密短期规划/);
  assert.match(block, /情绪：/);
});

check('桌宠主编排块保留规划（本期只收 B站/QQ）', () => {
  const block = buildInlineBlock({ platform: 'pet', innerState: state });
  assert.match(block, /规划：/);
});

if (failures) {
  console.error(`\n❌ test-inner-isolation 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-inner-isolation 通过');
