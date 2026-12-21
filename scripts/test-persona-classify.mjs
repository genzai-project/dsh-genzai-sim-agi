// 人格卡智能拆分：只返回草稿；模型不可用/JSON 坏必须结构化失败。
import assert from 'node:assert/strict';
import { createPersonaClassifier } from '../plugins/dsh-genzai-sim-agi/lib/persona-classify.js';

const off = createPersonaClassifier({ ctx: { get: () => null } });
assert.equal(off.available(), false);
await assert.rejects(() => off.classify('一张人格卡'), (error) => {
  assert.equal(error.code, 'PERSONA_CLASSIFY_UNAVAILABLE');
  return true;
});

const parsed = off.parse('```json\n{"core":"核心","tone":"语气","daily":"日常","scenes":{"qq-group":"群"}}\n```');
assert.equal(parsed.core, '核心');
assert.equal(parsed.tone, '语气');
assert.equal(parsed.scenes['qq-group'], '群');
assert.equal(parsed.scenes.pet, '');
assert.throws(() => off.parse('没有 JSON'), /JSON/);

// 第一次模型输出不是 JSON 时，必须自动重试一次，并成功解析。
let calls = 0;
const retryClassifier = createPersonaClassifier({
  ctx: {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      if (name === 'llm') return {
        stream() {
          calls += 1;
          const text = calls === 1
            ? '好的，我来帮你拆分这张人格卡。'
            : '{"core":"核心2","tone":"语气2","daily":"日常2","scenes":{"qq-group":"群2"}}';
          return (async function* () {
            yield { type: 'text-delta', text };
            yield { type: 'finish', reason: { kind: 'stop' } };
          })();
        },
      };
      return null;
    },
  },
});
const retried = await retryClassifier.classify('一张人格卡');
assert.equal(calls, 2, '第一次不是 JSON 必须重试一次');
assert.equal(retried.core, '核心2');
assert.equal(retried.tone, '语气2');

// P37：注入的 complete（本地分流/云端兜底）应被直接用，不再另走自己的 llm 代码。
let injected = 0;
const injectedClassifier = createPersonaClassifier({
  complete: async () => {
    injected += 1;
    return '{"core":"注入核心","tone":"注入语气","daily":"","scenes":{"qq-group":"","qq-private":"","bili":"","pet":""}}';
  },
  available: () => true,
});
const injectedResult = await injectedClassifier.classify('一张人格卡');
assert.equal(injected, 1);
assert.equal(injectedResult.core, '注入核心');
assert.equal(injectedClassifier.available(), true);

// 路由/UI 接线（withDailyIdentity、PERSONA_CLASSIFY_INTERNAL、角色页六维入口）由
// test-persona-routes.mjs / test-client-contract.mjs 覆盖；B3 去脆化后这里只保留
// 拆分器本身的行为断言（模型不可用、JSON 重试、解析失败）。
console.log('✅ 人格卡智能拆分通过');
