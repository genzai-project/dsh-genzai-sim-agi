#!/usr/bin/env node
/** B4：reconcileSessionPolicies 纯逻辑（空 preset 不退役是硬回归）。 */
import assert from 'node:assert/strict';
import { reconcileSessionPolicies } from '../src/bridge/session-policies.js';

function make(sessions, currentIds = []) {
  const retired = [];
  const result = reconcileSessionPolicies({
    dshPresetIds: ['qq-chat-v2'],
    sessions,
    isCurrentSession: (_key, sessionId) => currentIds.includes(sessionId),
    retireSession: (key) => retired.push(key),
  });
  return { result, retired };
}

// 1) 空 preset 清单：绝不退役（启动瞬间/瞬时失败的关键回归）
{
  const retired = [];
  const result = reconcileSessionPolicies({
    dshPresetIds: [],
    sessions: { 'group:1': { sessionId: 'old' }, 'group:2': { sessionId: 'older' } },
    isCurrentSession: () => false,
    retireSession: (key) => retired.push(key),
  });
  assert.equal(result.skipped, true);
  assert.deepEqual(result.retired, []);
  assert.deepEqual(retired, [], '空 preset 清单时不得退役任何会话');
}

// 2) stale → 退役；current → 保留
{
  const { result, retired } = make({
    'group:1': 'fresh', 'group:2': 'stale', 'private:3': 'fresh2',
  }, ['fresh', 'fresh2']);
  assert.equal(result.skipped, false);
  assert.deepEqual(retired, ['group:2']);
  assert.deepEqual(result.retired, ['group:2']);
}

// 3) 全 stale
{
  const { retired } = make({ 'group:1': 'a', 'group:2': 'b' }, []);
  assert.deepEqual(retired, ['group:1', 'group:2']);
}

// 4) 空 sessions
{
  const { result, retired } = make({}, []);
  assert.equal(result.skipped, false);
  assert.deepEqual(retired, []);
}

// 5) 不修改输入对象
{
  const sessions = { 'group:1': 'fresh' };
  const snapshot = JSON.stringify(sessions);
  make(sessions, ['fresh']);
  assert.equal(JSON.stringify(sessions), snapshot);
}

// 6) 缺函数时显式报错，不静默退役
assert.throws(() => reconcileSessionPolicies({ dshPresetIds: ['x'], sessions: {} }), /isCurrentSession/);

console.log('✓ test-bridge-session-policies');
