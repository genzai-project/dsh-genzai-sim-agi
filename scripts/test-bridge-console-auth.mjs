#!/usr/bin/env node
/** B5：控制台鉴权（token 解析/定长比较/agentToken）纯行为。 */
import assert from 'node:assert/strict';
import { createConsoleAuth } from '../src/bridge/console-auth.js';

const TOKEN = 'a'.repeat(24);
function base(overrides = {}) {
  return {
    cfg: { consolePort: 3100, consoleToken: TOKEN },
    log: () => {},
    loadOrCreateConsoleToken: () => 'generated-token-123456',
    canonicalV2Key: (key) => key,
    getSocialV2: () => ({ conversations: new Map() }),
    isSessionAllowedInCurrentMode: () => true,
    ...overrides,
  };
}

// 1) 合法配置 token：直接使用，端口透传
{
  const auth = createConsoleAuth(base());
  assert.equal(auth.port, 3100);
  assert.equal(auth.getConsoleToken(), TOKEN);
  assert.equal(auth.tokenEq(TOKEN, TOKEN), true);
  assert.equal(auth.tokenEq(TOKEN, `${TOKEN}x`), false);
  assert.equal(auth.tokenEq('', ''), false);
}

// 2) 非法/未配置：回退到 loadOrCreateConsoleToken；空 token 失败关闭
{
  const logs = [];
  const auth = createConsoleAuth(base({ cfg: { consolePort: 3101, consoleToken: 'short' }, log: (m) => logs.push(m) }));
  assert.equal(auth.port, 3101);
  assert.equal(auth.getConsoleToken(), 'generated-token-123456');
  assert.ok(logs.some((line) => line.includes('不合法')));
  const noCfg = createConsoleAuth(base({ cfg: { consolePort: 3102, consoleToken: '' }, log: (m) => logs.push(m) }));
  assert.equal(noCfg.getConsoleToken(), 'generated-token-123456');
  assert.ok(logs.some((line) => line.includes('未配置 consoleToken')));
  // M-9：自动生成的令牌只提示“保存在 state/console-token”，不回显任何片段。
  assert.equal(logs.some((line) => line.includes('generated-token') || line.includes('genera')), false,
    '自动生成的令牌片段不得进日志');
  assert.throws(() => createConsoleAuth(base({ cfg: { consoleToken: '' }, loadOrCreateConsoleToken: () => '' })), /令牌为空/);
}

// 3) agentTokenOk：canonical key + 定长比较
{
  const conversations = new Map([['group:1', { agentToken: 'agent-token-1' }]]);
  const auth = createConsoleAuth(base({ getSocialV2: () => ({ conversations }) }));
  assert.equal(auth.agentTokenOk('group:1', 'agent-token-1'), true);
  assert.equal(auth.agentTokenOk('group:1', 'wrong'), false);
  assert.equal(auth.agentTokenOk('group:2', 'agent-token-1'), false);
}

// 4) isLiveAgentToken：任意活跃会话命中
{
  const conversations = new Map([
    ['group:1', { agentToken: 'agent-token-1' }],
    ['private:2', { agentToken: 'agent-token-2' }],
  ]);
  const auth = createConsoleAuth(base({ getSocialV2: () => ({ conversations }) }));
  assert.equal(auth.isLiveAgentToken('agent-token-2'), true);
  assert.equal(auth.isLiveAgentToken('nope'), false);
  assert.equal(auth.isLiveAgentToken(''), false);
}

// 5) setConsoleToken 热更新
{
  const auth = createConsoleAuth(base());
  auth.setConsoleToken('new-token-1234567890');
  assert.equal(auth.getConsoleToken(), 'new-token-1234567890');
  assert.equal(typeof auth.v2SessionAllowed, 'function');
}

console.log('✓ test-bridge-console-auth');
