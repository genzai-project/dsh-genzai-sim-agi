#!/usr/bin/env node
/** 第四十一刀：lifecycle 清理与 prompt 队列 drain。 */
import assert from 'node:assert/strict';
import { createLifecycleService } from '../src/bridge/lifecycle.js';

function make() {
  const cleared = [];
  const rejects = [];
  const st = {
    pendingWakeTimer: {}, sleepTimer: {}, replyCheckTimer: {},
    rateLimitRetryTimer: {}, tokenRetryTimer: {}, pendingWakeReason: 'x', pendingWakeReasons: [1],
  };
  const socialV2 = { conversations: new Map([['group:1', st]]) };
  const pendingWakeKeys = new Set(['group:1']);
  const wakeConfigUpdatedKeys = new Map([['a', 1]]);
  const markReadCalledKeys = new Set(['b']);
  const wakeConfigMissCount = new Map([['c', 1]]);
  const messageMediaStore = new Map([['d', 1]]);
  const promptQueues = new Map();
  const svc = createLifecycleService({
    getSocialV2: () => socialV2,
    pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount,
    getMessageMediaStore: () => messageMediaStore, promptQueues,
    clearTimeout: (t) => cleared.push(t),
  });
  return { svc, st, socialV2, pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys,
    wakeConfigMissCount, messageMediaStore, promptQueues, cleared, rejects };
}

// 单会话清 timer / pending
{
  const m = make();
  m.svc.clearSocialV2Timers('group:1');
  assert.equal(m.cleared.length, 5);
  for (const k of ['pendingWakeTimer', 'sleepTimer', 'replyCheckTimer',
    'rateLimitRetryTimer', 'tokenRetryTimer']) assert.equal(m.st[k], null);
  assert.equal(m.st.pendingWakeReason, null);
  assert.equal(m.st.pendingWakeReasons.length, 0);
  m.svc.clearSocialV2Timers('missing');
}

// clearAll 清全局表，不动 promptQueues
{
  const m = make();
  m.svc.clearAllSocialV2Timers();
  assert.equal(m.pendingWakeKeys.size, 0);
  assert.equal(m.wakeConfigUpdatedKeys.size, 0);
  assert.equal(m.markReadCalledKeys.size, 0);
  assert.equal(m.wakeConfigMissCount.size, 0);
  assert.equal(m.messageMediaStore.size, 0);
  assert.equal(m.promptQueues.size, 0);
}

// drain 单会话：reject + 删除
{
  const m = make();
  m.promptQueues.set('group:1', { queue: [
    { reject: (e) => m.rejects.push(e.message) },
    { reject: (e) => m.rejects.push(e.message) },
  ] });
  m.svc.drainPromptQueue('group:1', 'cancelled');
  assert.deepEqual(m.rejects, ['cancelled', 'cancelled']);
  assert.equal(m.promptQueues.has('group:1'), false);
  m.svc.drainPromptQueue('missing', 'x');
}

// drainAll：全部 reject + clear
{
  const m = make();
  m.promptQueues.set('a', { queue: [{ reject: (e) => m.rejects.push(e.message) }] });
  m.promptQueues.set('b', { queue: [{ reject: (e) => m.rejects.push(e.message) }] });
  m.svc.drainAllPromptQueues('mode change');
  assert.deepEqual(m.rejects, ['mode change', 'mode change']);
  assert.equal(m.promptQueues.size, 0);
}

console.log('✓ test-bridge-lifecycle');
