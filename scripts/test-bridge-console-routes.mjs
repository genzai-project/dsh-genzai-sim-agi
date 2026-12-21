#!/usr/bin/env node
/** 第十九刀：console 控制面已迁出 bridge；token/试发/测试发送/后台提醒语义不变。 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { createConsoleHandlers } from '../src/bridge/routes/console.js';

function make(overrides = {}) {
  const state = {
    responses: [],
    calls: [],
    consoleToken: 'old-token-value',
    cfg: { consoleToken: '', allow: { private: ['456'], groups: ['123'] } },
    currentMode: 'reserved2',
    dshReady: true,
    sessions: {},
    social: { silentTurns: new Map() },
    botCalls: [],
    botError: null,
    configFile: {},
    configWrites: [],
    stateWrites: [],
    ensureSessionId: 'sid-1',
    deliverResult: { ok: true },
    deliverError: null,
    roleState: { role: '测试角色' },
    socialV2: { agentToken: 'agent-token-1' },
    allowed: true,
    modeAllowed: true,
    sensitive: false,
    printedTokens: [],
  };
  const bot = {
    sendGroupMessage: async (id, payload) => { state.botCalls.push(['group', id, payload]); if (state.botError) throw new Error(state.botError); return { message_id: 7 }; },
    sendPrivateMessage: async (id, payload) => { state.botCalls.push(['private', id, payload]); if (state.botError) throw new Error(state.botError); return { message_id: 8 }; },
  };
  const handlers = createConsoleHandlers({
    getCfg: () => state.cfg,
    getCurrentMode: () => state.currentMode,
    getDshReady: () => state.dshReady,
    getState: () => ({ sessions: state.sessions }),
    getSocial: () => state.social,
    getBot: () => bot,
    setConsoleToken: (value) => { state.consoleToken = value; state.calls.push(['setToken', value]); },
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    appendActivity: (line) => state.calls.push(['activity', line]),
    ROOT: 'C:/repo', STATE_DIR: 'C:/state',
    readConfigObject: () => JSON.parse(JSON.stringify(state.configFile)),
    atomicWriteJson: (file, value) => state.configWrites.push({ file, value }),
    atomicWriteText: (file, value) => state.stateWrites.push({ file, value }),
    normalizeIdList: (list) => list.map((v) => String(v ?? '').trim()).filter((v) => /^\d+$/.test(v)),
    allowed: () => state.allowed,
    modeAllowed: () => state.modeAllowed,
    SENSITIVE_RE: /SECRET/,
    escapeCqText: (s) => `escaped(${s})`,
    redactKnownTokensOnly: (s) => `redacted(${s})`,
    text: (s) => `text(${s})`,
    readRoleState: () => state.roleState,
    getSocialV2State: () => state.socialV2,
    ensureSession: async (key) => { state.calls.push(['ensureSession', key]); return state.ensureSessionId; },
    deliverPrompt: async (key, prompt, opts) => {
      state.calls.push(['deliver', key, prompt, opts]);
      if (state.deliverError) throw new Error(state.deliverError);
      return state.deliverResult;
    },
    ...overrides,
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, handlers, sendJson, last };
}

const req = (body = {}) => ({ body });
const url = '/unused';

// token：长度/字符集/手动/生成
{
  const { state, handlers, sendJson, last } = make();
  await handlers.token(req({ token: 'short' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  await handlers.token(req({ token: 'bad token !!!!!!!!' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  await handlers.token(req({ token: 'good_token_123456' }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.generated, false);
  assert.equal(state.configWrites[0].value.consoleToken, 'good_token_123456');
  assert.equal(state.stateWrites[0].value, 'good_token_123456');
  assert.equal(state.cfg.consoleToken, 'good_token_123456');
  assert.equal(state.consoleToken, 'good_token_123456');
  assert.equal(state.calls.some((c) => c[0] === 'log' && /不记录完整值/.test(c[1])), true);

  await handlers.token(req({ token: '' }), {}, url, sendJson);
  assert.equal(last().body.generated, true);
  assert.match(last().body.token, /^[a-f0-9]{48}$/);
  assert.equal(state.configWrites[1].value.consoleToken, '');
  assert.equal(state.consoleToken, last().body.token);
}

// test-send：参数/白名单/模式/成功/失败
{
  const { state, handlers, sendJson, last } = make();
  await handlers.testSend(req({ id: 0 }), {}, url, sendJson);
  assert.equal(last().status, 400);
  await handlers.testSend(req({ id: 123, message: '' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  await handlers.testSend(req({ id: 123, message: 'SECRET' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.allowed = false;
  await handlers.testSend(req({ id: 123, message: 'hi' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.allowed = true;
  state.modeAllowed = false;
  await handlers.testSend(req({ id: 123, message: 'hi' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.modeAllowed = true;
  await handlers.testSend(req({ id: 123, message: 'hi' }), {}, url, sendJson);
  assert.equal(last().body.message_id, 7);
  assert.deepEqual(state.botCalls.pop(), ['group', 123, 'text(escaped(redacted(hi)))']);
  await handlers.testSend(req({ kind: 'private', id: 456, message: 'yo' }), {}, url, sendJson);
  assert.equal(last().body.message_id, 8);
  assert.deepEqual(state.botCalls.pop(), ['private', 456, 'text(escaped(redacted(yo)))']);
  state.botError = 'socket closed';
  await handlers.testSend(req({ id: 123, message: 'hi' }), {}, url, sendJson);
  assert.equal(last().status, 500);
  assert.match(last().body.error, /socket closed/);
}

// notify-ai：参数/门禁/成功/失败回滚
{
  const { state, handlers, sendJson, last } = make();
  await handlers.notifyAi(req({}), {}, url, sendJson);
  assert.equal(last().status, 400);
  await handlers.notifyAi(req({ key: 'bad', message: 'x' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.modeAllowed = false;
  await handlers.notifyAi(req({ key: 'group:123', message: 'x' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.modeAllowed = true;
  state.allowed = false;
  await handlers.notifyAi(req({ key: 'group:123', message: 'x' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.allowed = true;
  state.dshReady = false;
  await handlers.notifyAi(req({ key: 'group:123', message: 'x' }), {}, url, sendJson);
  assert.equal(last().status, 503);

  state.dshReady = true;
  state.sessions['group:123'] = { sid: 's' };
  await handlers.notifyAi(req({ key: 'group:123', message: '请继续' }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.sessionId, 'sid-1');
  const deliver = state.calls.find((c) => c[0] === 'deliver');
  assert.equal(deliver[3].silent, true);
  assert.match(deliver[2], /【会话令牌】agent-token-1/);
  assert.match(deliver[2], /【当前角色】测试角色/);
  assert.equal(state.social.silentTurns.size, 1, '成功发送会保留 silent turn，等 agent 回复时消费');

  state.social.silentTurns.clear();
  state.deliverResult = { ok: false, error: '投递失败' };
  await handlers.notifyAi(req({ key: 'group:123', message: '再试' }), {}, url, sendJson);
  assert.equal(last().status, 500);
  assert.equal(state.social.silentTurns.size, 0, '失败必须回滚 silent turn');

  state.deliverError = 'boom';
  await handlers.notifyAi(req({ key: 'group:123', message: '异常' }), {}, url, sendJson);
  assert.equal(last().status, 500);
  assert.equal(state.social.silentTurns.size, 0, '异常必须回滚 silent turn');
}

// 非二代：prompt 不带会话令牌
{
  const { state, handlers, sendJson } = make();
  state.currentMode = 'chat';
  state.sessions['private:456'] = { sid: 's' };
  await handlers.notifyAi(req({ key: 'private:456', message: '提醒' }), {}, url, sendJson);
  const deliver = state.calls.find((c) => c[0] === 'deliver');
  assert.equal(deliver[2].includes('【会话令牌】'), false);
  assert.match(deliver[2], /如果不需要在群里发言/);
}

assert.throws(() => createConsoleHandlers({}), /缺少依赖/);

console.log('✓ test-bridge-console-routes');
