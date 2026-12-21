#!/usr/bin/env node
/**
 * test-local-text-tasks.mjs —— P37-R4：后台轻量任务的本地分流/回退契约。
 *
 * 钉住：本地成功不走云端/不吃额度；本地失败按 fallbackToCloud 回退；关回退就报错；
 * 无 task 的旧调用完全不变；本地模型缺失时走云端。
 */
import assert from 'node:assert/strict';
import { createModelComplete } from '../lib/model-complete.js';

function fakeCloud(text = 'CLOUD') {
  const calls = { stream: 0, block: 0 };
  const ctx = {
    get(name) {
      if (name === 'llm') return { stream() { calls.stream += 1; return (async function* () { yield { type: 'text-delta', text }; yield { type: 'finish', reason: { kind: 'completed' } }; })(); } };
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) };
      return null;
    },
  };
  const tokenBudget = {
    block: async () => { calls.block += 1; return { blocked: false }; },
    recordExternalUsage: () => {},
  };
  return { ctx, calls, tokenBudget };
}

function fakeLocal({ fail = false, fallback = true, hit = 'local' } = {}) {
  const calls = [];
  return {
    calls,
    service: {
      publicConfig: () => ({ enabled: true, defaultModel: 'qwen2.5:7b-instruct', fallbackToCloud: fallback }),
      resolveForTask: (task) => (hit === 'missing'
        ? { model: '', reason: 'missing' }
        : task ? { model: 'qwen2.5:7b-instruct', reason: 'local' } : { model: '', reason: 'cloud' }),
      complete: async (input) => {
        calls.push(input);
        if (fail) { const error = new Error('本地超时'); error.code = 'LOCAL_TEXT_TIMEOUT'; error.hint = '换小模型'; throw error; }
        return { text: 'LOCAL', model: input.model, ms: 12, usage: { inputTokens: 3, outputTokens: 2 } };
      },
    },
  };
}

// 1) 本地成功：不走云端、不吃额度
{
  const cloud = fakeCloud();
  const local = fakeLocal();
  const service = createModelComplete({ ctx: cloud.ctx, localText: local.service, tokenBudget: cloud.tokenBudget });
  const text = await service.complete({ system: 's', user: 'u', task: 'memoryTitle' });
  assert.equal(text, 'LOCAL');
  assert.equal(local.calls.length, 1);
  assert.equal(local.calls[0].task, 'memoryTitle');
  assert.equal(local.calls[0].source, 'task');
  assert.equal(cloud.calls.stream, 0);
  assert.equal(cloud.calls.block, 0);
}

// 2) 本地失败 + 允许回退：走云端，记日志
{
  const cloud = fakeCloud('CLOUD');
  const local = fakeLocal({ fail: true, fallback: true });
  const logs = [];
  const service = createModelComplete({ ctx: cloud.ctx, localText: local.service, tokenBudget: cloud.tokenBudget, log: (m) => logs.push(m) });
  const text = await service.complete({ system: 's', user: 'u', task: 'characterCard' });
  assert.equal(text, 'CLOUD');
  assert.equal(cloud.calls.stream, 1);
  assert.equal(cloud.calls.block, 1);
  assert.ok(logs.some((line) => /本地模型失败.*改走云端/.test(line)));
}

// 3) 本地失败 + 禁止回退：直接报错，不碰云端
{
  const cloud = fakeCloud();
  const local = fakeLocal({ fail: true, fallback: false });
  const service = createModelComplete({ ctx: cloud.ctx, localText: local.service, tokenBudget: cloud.tokenBudget });
  await assert.rejects(
    () => service.complete({ system: 's', user: 'u', task: 'personaSplit' }),
    (error) => error.code === 'LOCAL_TEXT_TIMEOUT',
  );
  assert.equal(cloud.calls.stream, 0);
}

// 4) 无 task 的旧调用：完全走云端
{
  const cloud = fakeCloud('OLD');
  const local = fakeLocal();
  const service = createModelComplete({ ctx: cloud.ctx, localText: local.service, tokenBudget: cloud.tokenBudget });
  const text = await service.complete({ system: 's', user: 'u' });
  assert.equal(text, 'OLD');
  assert.equal(local.calls.length, 0);
  assert.equal(cloud.calls.stream, 1);
}

// 5) 本地模型缺失：走云端
{
  const cloud = fakeCloud('MISS');
  const local = fakeLocal({ hit: 'missing' });
  const service = createModelComplete({ ctx: cloud.ctx, localText: local.service, tokenBudget: cloud.tokenBudget });
  const text = await service.complete({ system: 's', user: 'u', task: 'memoryTitle' });
  assert.equal(text, 'MISS');
  assert.equal(local.calls.length, 0);
}

// 6) 超长输入：本地上下文装不下，直接走云端并记日志
{
  const cloud = fakeCloud('LONG');
  const local = fakeLocal();
  const logs = [];
  const service = createModelComplete({ ctx: cloud.ctx, localText: local.service, tokenBudget: cloud.tokenBudget, log: (m) => logs.push(m) });
  const text = await service.complete({ system: 's', user: 'x'.repeat(12001), task: 'personaSplit' });
  assert.equal(text, 'LONG');
  assert.equal(local.calls.length, 0, '超长输入不应进本地');
  assert.equal(cloud.calls.stream, 1);
  assert.ok(logs.some((line) => /超过本地输入上限/.test(line)));
}

console.log('✅ test-local-text-tasks 通过');
