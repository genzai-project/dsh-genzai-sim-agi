#!/usr/bin/env node
/** 第三十二刀：旧 /api/send/* 路由。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSendRoutes } from '../src/bridge/routes/send.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource() + '\n' + fs.readFileSync(path.join(here, '..', 'src', 'bridge', 'route-assembly.js'), 'utf8');
for (const endpoint of ['group', 'private', 'reply']) {
  assert.ok(!bridge.includes(`url.pathname === '/api/send/${endpoint}'`), `bridge.js 仍内联 /api/send/${endpoint}`);
  assert.ok(bridge.includes(`path: '/api/send/${endpoint}'`), `bridge.js 路由表缺少 /api/send/${endpoint}`);
}
assert.ok(bridge.includes('createSendRoutes'), 'bridge.js 未装配 createSendRoutes');

function make(overrides = {}) {
  const calls = [];
  const st = { sendTimes: [], lastAiReplyAt: 0, lastActionAt: 0, wakeConfig: { noActionCount: 2 } };
  const state = {
    mode: 'reserved2',
    paused: false,
    tokenOk: true,
    toolOk: true,
    silent: false,
    allowed: true,
    rateLimit: null,
    replyResolved: { messageId: '-9', info: { sender: '甲' } },
    sent: [{ messageId: 1 }],
    sendError: null,
    cfg: { socialV2: { send: { maxMessageChars: 50 } } },
    st,
  };
  const routes = createSendRoutes({
    readBody: async (req) => req.body,
    getCfg: () => state.cfg,
    getCurrentMode: () => state.mode,
    getSocialV2: () => ({ paused: state.paused, enabled: state.enabled !== false }),
    agentTokenOk: () => state.tokenOk,
    v2ToolEnabled: () => state.toolOk,
    shouldBlockSilentReply: () => state.silent,
    modeAllowed: () => state.allowed,
    getSocialV2State: () => st,
    resolveReplyTargetV2: async () => state.replyResolved,
    sendRateLimitInfo: () => state.rateLimit,
    reportLimitEvent: (key, limit) => calls.push(['limit', limit]),
    sendMessagesV2: async () => { calls.push(['send']); if (state.sendError) throw state.sendError; return state.sent; },
    recordSentMessagesV2: (key, messages) => calls.push(['record', messages]),
    saveSocialV2State: () => calls.push(['save']),
    scheduleReplyCheckV2: () => calls.push(['replyCheck']),
    log: (line) => calls.push(['log', line]),
    appendActivity: (line) => calls.push(['activity', line]),
    unquoteJsonString: (s) => String(s).replace(/^"|"$/g, ''),
    SENSITIVE_RE: /SECRET/,
    ...overrides,
  });
  const sendJson = (body, status = 200) => calls.push(['json', body, status]);
  const last = () => [...calls].reverse().find((c) => c[0] === 'json');
  return { routes, calls, state, st, sendJson, last };
}
// 默认带合法会话令牌：reserved2 下发送必须带 x-agent-token（旧 closed-agent 免令牌通道已退役）。
const req = (body = {}, headers = {}) => ({ body, headers: { 'x-agent-token': 't', ...headers } });
const url = (pathname) => ({ pathname, searchParams: new URLSearchParams() });

assert.throws(() => createSendRoutes({}), /缺少依赖/);

{
  const m = make();
  m.state.paused = true;
  await m.routes.send(req({ groupId: '1', message: 'hi', token: 't' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403);
  // M-4：暂停对没有 header token 的请求同样生效（旧 body.token 面绕不过去）。
  await m.routes.send(req({ groupId: '1', message: 'hi' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403, 'paused 不应依赖 token 是否存在');
}
{
  // M-4：socialV2 总开关关闭时，所有发送一律拒绝。
  const m = make();
  m.state.enabled = false;
  await m.routes.send(req({ groupId: '1', message: 'hi' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403);
  m.state.enabled = true;
  // 只带 body.token、不带 header：reserved2 视为没有令牌（body.token 不是会话令牌）。
  const ok = make();
  await ok.routes.send(req({ groupId: '1', message: 'hi', token: 'body-only' }, { 'x-agent-token': '' }), {}, url('/api/send/group'), ok.sendJson);
  assert.equal(ok.last()[2], 403, 'body.token 不能代替 x-agent-token');
}
{
  const m = make();
  await m.routes.send(req({ groupId: '1' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 400);
  await m.routes.send(req({ userId: '1', message: 'hi', atUserId: '2' }), {}, url('/api/send/private'), m.sendJson);
  assert.equal(m.last()[2], 400);
  await m.routes.send(req({ groupId: '1', message: 'hi' }), {}, url('/api/send/reply'), m.sendJson);
  assert.equal(m.last()[2], 400);
}
{
  const m = make();
  // reserved2：发送必须带会话令牌。
  await m.routes.send(req({ groupId: '1', message: 'hi' }, { 'x-agent-token': '' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403);
  // M-4：reserved2 只认 header，body.token 不再算数。
  await m.routes.send(req({ groupId: '1', message: 'hi', token: 't' }, { 'x-agent-token': '' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403, 'body.token 不能代替 x-agent-token');
  await m.routes.send(req({ groupId: '1', message: 'hi' }, { 'x-agent-token': 't' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 200, 'header token 正确时应允许发送');
  m.state.tokenOk = false;
  await m.routes.send(req({ groupId: '1', message: 'hi', token: 'bad' }, { 'x-agent-token': 'bad' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403);
  m.state.tokenOk = true;
  m.state.toolOk = false;
  await m.routes.send(req({ groupId: '1', message: 'hi', token: 't' }, { 'x-agent-token': 't' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403);
  m.state.toolOk = true;
  m.state.silent = true;
  await m.routes.send(req({ groupId: '1', message: 'hi' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403);
  m.state.silent = false;
  m.state.allowed = false;
  await m.routes.send(req({ groupId: '1', message: 'hi' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403);
}
{
  const m = make();
  m.state.replyResolved = null;
  await m.routes.send(req({ groupId: '1', message: 'hi', replyToMessageId: '9' }), {}, url('/api/send/reply'), m.sendJson);
  assert.equal(m.last()[2], 400);
  await m.routes.send(req({ groupId: '1', message: 'x'.repeat(51) }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 400);
  await m.routes.send(req({ groupId: '1', message: 'SECRET' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 403);
  m.state.rateLimit = { ok: false, error: 'rate' };
  await m.routes.send(req({ groupId: '1', message: 'hi' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 429);
}
{
  const m = make();
  await m.routes.send(req({ groupId: '1', message: '"你好"', replyToMessageId: '9' }), {}, url('/api/send/reply'), m.sendJson);
  const json = m.last();
  assert.equal(json[2], 200);
  assert.equal(json[1].quoted.sender, '甲');
  assert.equal(m.st.lastAiReplyAt > 0, true);
  assert.equal(m.st.wakeConfig.noActionCount, 0);
  assert.equal(m.calls.some((c) => c[0] === 'save'), true);
  assert.equal(m.calls.some((c) => c[0] === 'replyCheck'), true);
}
{
  const m = make();
  const before = m.st.sendTimes.length;
  m.state.sendError = { message: 'gateway down', sent: [] };
  await m.routes.send(req({ groupId: '1', message: 'hi' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 500);
  assert.equal(m.st.sendTimes.length, before, '失败必须回滚预占额度');
}
{
  const m = make();
  m.state.sendError = { message: 'partial', sent: [{ messageId: 1 }] };
  await m.routes.send(req({ groupId: '1', message: 'hi' }), {}, url('/api/send/group'), m.sendJson);
  assert.equal(m.last()[2], 500);
  assert.equal(m.calls.some((c) => c[0] === 'record'), true, '部分成功必须入账');
}

console.log('✓ test-bridge-send-routes');
