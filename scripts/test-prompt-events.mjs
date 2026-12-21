// P5R-R1：事件选择——具体事件优先、`*` 兜底、不传 event 保持旧行为。
import { selectEventIds, planFor } from '../src/prompt-plan.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const items = [
  { id: 'always' },
  { id: 'dm', events: ['bili:dm'] },
  { id: 'listen', events: ['bili:listen'] },
  { id: 'fallback', events: ['*'] },
  { id: 'tail-called', events: ['qq:reason:called'] },
];

try {
  const all = selectEventIds(items, '');
  ok(all.ids.join(',') === 'always,dm,listen,fallback,tail-called', '不传 event 全部收');
  ok(all.skipped.length === 0, '不传 event 不跳段');

  const dm = selectEventIds(items, 'bili:dm');
  ok(dm.ids.join(',') === 'always,dm', '具体事件只收匹配段');
  ok(dm.skipped.some((item) => item.id === 'fallback' && item.reason === 'event'), '有具体匹配时不收兜底');

  const live = selectEventIds(items, 'bili:live');
  ok(live.ids.join(',') === 'always,fallback', '没有具体匹配时用 * 兜底');
  ok(live.skipped.some((item) => item.id === 'dm' && item.reason === 'event'), '不匹配的段记 event');

  const called = selectEventIds(items, 'qq:reason:called');
  ok(called.ids.join(',') === 'always,tail-called', 'QQ reason 事件匹配');

  // planFor 的 event 字段与旧调用兼容。
  const plan = planFor({ platform: 'qq', stage: 'wake' });
  ok(plan.ok === true && plan.event === '', '不传 event 时 event 为空');
  ok(Array.isArray(plan.skipped), 'skipped 是数组');
  const withEvent = planFor({ platform: 'qq', stage: 'wake', event: 'qq:reason:called' });
  ok(withEvent.ok === true && withEvent.event === 'qq:reason:called', 'planFor 保留 event');
  ok(withEvent.ids.includes('qq-reason-called'), '事件键仍可直接命中对应段（旧运行时兼容）');
  // 场景入口：同一个事件也可以经 scenario 派生。
  const withScenario = planFor({ platform: 'qq', scenario: 'qq:called' });
  ok(withScenario.ok === true && withScenario.event === 'qq:reason:called' && withScenario.scenarioLabel === '被叫醒', '场景派生事件/中文名');
  ok(withScenario.ids.join(',') === withEvent.ids.join(','), '场景与直接传事件得到同一段集合');
} finally {
  // 纯函数，无文件需要清理。
}

if (failures) {
  console.error(`\n❌ test-prompt-events 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-events 通过');
