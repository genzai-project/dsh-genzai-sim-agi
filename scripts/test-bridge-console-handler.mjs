#!/usr/bin/env node
/** 第四十四刀：console HTTP 入口的 Host/令牌/路由 dispatch。 */
import assert from 'node:assert/strict';
import { createConsoleRequestHandler } from '../src/bridge/console-server.js';

function make(overrides = {}) {
  const state = { mode: 'reserved2', paused: false, body: null, routeCalls: [] };
  const deps = {
    getConsoleToken: () => 'console-token',
    getPort: () => 3100,
    getServer: () => ({ address: () => ({ port: 3100 }) }),
    getCfg: () => ({ dsh: { baseUrl: 'http://dsh' }, allow: { groups: [], private: [] }, purpose: {} }),
    getSocialV2: () => ({ paused: state.paused, conversations: new Map() }),
    getCurrentMode: () => state.mode,
    getDshReady: () => true,
    getPurposeState: () => ({ goals: [] }),
    getOwnerAudit: () => ({ health: {}, readTail: () => [], path: 'x' }),
    getClosedAgentPreset: () => '',
    getSlangStoreWritable: () => true,
    getStickerStoreWritable: () => true,
    summarizePurposeState: () => ({}),
    closureStatus: () => ({}),
    agentTokenOk: () => true,
    isLiveAgentToken: () => true,
    isAllowedHost: (host) => host === '127.0.0.1:3100',
    isSameOrigin: () => true,
    tokenMatches: (a, b) => a === b,
    sendJsonResponse: (res, obj, status) => { res.statusCode = status; res.body = obj; },
    readJsonBody: async () => ({}),
    log: () => {},
    SECURITY_HEADERS: { 'x-test': '1' },
    fs: {}, path: { join: (...a) => a.join('/') }, ROOT: 'root',
    bridgeRoutes: { match: (method, path) => {
      if (path === '/api/known') return { handler: async (_req, _res, _url, sendJson) => { state.routeCalls.push(path); sendJson({ ok: true }); } };
      if (path === '/api/socialV2/character-card') return { handler: async (_req, _res, _url, sendJson) => { state.routeCalls.push(path); sendJson({ ok: true }); } };
      if (path === '/api/socialV2/token-usage') return { handler: async (_req, _res, _url, sendJson) => { state.routeCalls.push(path); sendJson({ ok: true }); } };
      if (path === '/api/socialV2/console-say') return { handler: async (_req, _res, _url, sendJson) => { state.routeCalls.push(path); sendJson({ ok: true }); } };
      return null;
    } },
    getSocialV2State: () => ({}),
    assessClosureV2: () => ({}),
    closureConfigV2: () => ({ enabled: true }),
    readActivityTail: () => [],
    readRoleState: () => ({ role: 'r' }),
    snowlumaHealthSnapshot: () => ({}),
    wakeGuardSnapshot: () => ({}),
    getQueues: () => ({ prompt: [{ key: 'private:1', depth: 2, running: true, oldestAgeMs: 5000 }], retry: [], pendingWakeKeys: 1, outbox: { count: 0, flushing: false }, generatedAt: 1 }),
    ...overrides,
  };
  const handler = createConsoleRequestHandler(deps);
  const call = async (path, headers = {}, method = 'GET') => {
    const res = { statusCode: 200, body: null, headers: null, writeHead(status, h) { this.statusCode = status; this.headers = h; }, end(body) { this.raw = body; } };
    const req = { method, url: path, headers: { host: '127.0.0.1:3100', ...headers } };
    await handler(req, res);
    return res;
  };
  return { call, state };
}

// Host 拒绝优先于令牌
{
  const m = make();
  const res = await m.call('/api/status', { host: 'evil.example.com:3100' });
  assert.equal(res.statusCode, 403);
}

// favicon 直接 204
{
  const m = make();
  const res = await m.call('/favicon.ico');
  assert.equal(res.statusCode, 204);
}

// 无令牌 401
{
  const m = make();
  const res = await m.call('/api/status');
  assert.equal(res.statusCode, 401);
}

// 有效令牌 → /api/status
{
  const m = make();
  const res = await m.call('/api/status', { 'x-console-token': 'console-token' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mode, 'reserved2');
  assert.equal(res.body.queues?.prompt?.[0]?.depth, 2, '管理端 status 应带队列快照');
}

// agent token → 受限 status，不带队列/白名单等管理信息
{
  const m = make();
  const res = await m.call('/api/status', { 'x-console-token': 'console-token', 'x-agent-token': 'agent' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.queues, undefined, 'agent 视图不能带队列快照');
}

// 子系统 principals 令牌（主循环/工作/B站）不是 QQ 活跃会话令牌，但也必须能过前置关卡
{
  const m = make({ isLiveAgentToken: () => false, isSubsystemToken: (token) => token === 'subsystem-token' });
  const res = await m.call('/api/socialV2/character-card?key=subsystem%3Amain', { 'x-console-token': 'console-token', 'x-agent-token': 'subsystem-token', 'x-agent-call': '1' });
  assert.equal(res.statusCode, 200, '子系统令牌不能被误判为无效');
  const usage = await m.call('/api/socialV2/token-usage?limit=5', { 'x-console-token': 'console-token', 'x-agent-token': 'subsystem-token', 'x-agent-call': '1' });
  assert.equal(usage.statusCode, 200, 'home_token 的 token-usage 必须认可子系统令牌');
  const say = await m.call('/api/socialV2/console-say', { 'x-console-token': 'console-token', 'x-agent-token': 'subsystem-token', 'x-agent-call': '1' });
  assert.equal(say.statusCode, 200, 'home_console_say 必须认可子系统令牌');
  const send = await m.call('/api/socialV2/send', { 'x-console-token': 'console-token', 'x-agent-token': 'subsystem-token', 'x-agent-call': '1' });
  assert.equal(send.statusCode, 403, '子系统令牌不能打到发送端点');
  const bad = await m.call('/api/socialV2/character-card', { 'x-console-token': 'console-token', 'x-agent-token': 'wrong', 'x-agent-call': '1' });
  assert.equal(bad.statusCode, 403, '错误令牌仍必须拒绝');
}

// 路由 dispatch
{
  const m = make();
  const res = await m.call('/api/known', { 'x-console-token': 'console-token' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(m.state.routeCalls, ['/api/known']);
}

// 暂停 + agent token → 403
{
  const m = make();
  m.state.paused = true;
  const res = await m.call('/api/socialV2/state', { 'x-console-token': 'console-token', 'x-agent-token': 'a' });
  assert.equal(res.statusCode, 403);
}

console.log('✓ test-bridge-console-handler');
