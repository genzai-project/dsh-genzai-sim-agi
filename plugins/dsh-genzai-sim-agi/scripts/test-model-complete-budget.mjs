#!/usr/bin/env node
/**
 * test-model-complete-budget.mjs —— 后台一次性模型调用必须先过「其他」额度闸门。
 *
 * 角色卡自动总结、人格拆分都走 model-complete；以前只记账不拦，
 * 额度到顶后仍会继续调模型。这里用假 ctx/假 llm 钉住三件事：
 *   · blocked=true 时抛 MODEL_BUDGET，llm.stream 一次都不调；
 *   · 预算服务异常时只记日志并继续，不把后台总结整条链路弄瘫；
 *   · 正常时调用并回报 usage。
 */
import assert from 'node:assert/strict';
import { createModelComplete } from '../lib/model-complete.js';

function fakeCtx(counter) {
  return {
    get(name) {
      if (name === 'llm') {
        return {
          stream() {
            counter.calls += 1;
            return (async function* () {
              yield { type: 'text-delta', text: 'ok' };
              yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } };
              yield { type: 'finish', reason: { kind: 'completed' } };
            })();
          },
        };
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) };
      }
      return null;
    },
  };
}

// 1) 额度被拦：必须抛 MODEL_BUDGET，且不调模型
{
  const counter = { calls: 0 };
  const logs = [];
  const service = createModelComplete({
    ctx: fakeCtx(counter),
    log: (message) => logs.push(message),
    tokenBudget: { block: async (scope) => ({ blocked: true, message: `额度到顶（${scope}）` }) },
  });
  await assert.rejects(
    () => service.complete({ system: 's', user: 'u' }),
    (error) => error?.code === 'MODEL_BUDGET' && /额度到顶/.test(error.message) && Boolean(error.hint),
  );
  assert.equal(counter.calls, 0, '被拦时不应调用 llm.stream');
}

// 2) 预算服务异常：只记日志，继续调用
{
  const counter = { calls: 0 };
  const logs = [];
  const service = createModelComplete({
    ctx: fakeCtx(counter),
    log: (message) => logs.push(message),
    tokenBudget: { block: async () => { throw new Error('budget store down'); } },
  });
  const text = await service.complete({ system: 's', user: 'u' });
  assert.equal(text, 'ok');
  assert.equal(counter.calls, 1);
  assert.ok(logs.some((line) => /预算检查失败/.test(line)), '预算异常应留下日志');
}

// 3) 正常：调用并回报 usage
{
  const counter = { calls: 0 };
  const recorded = [];
  const service = createModelComplete({
    ctx: fakeCtx(counter),
    log: () => {},
    tokenBudget: {
      block: async () => ({ blocked: false }),
      recordExternalUsage: (payload) => recorded.push(payload),
    },
  });
  const text = await service.complete({ system: 's', user: 'u' });
  assert.equal(text, 'ok');
  assert.equal(counter.calls, 1);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].category, 'other');
  assert.equal(recorded[0].model, 'deepseek-flash');
}

console.log('✓ test-model-complete-budget');
