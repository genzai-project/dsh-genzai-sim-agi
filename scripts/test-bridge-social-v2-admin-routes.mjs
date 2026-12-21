#!/usr/bin/env node
/** 第二十一刀：socialV2 wake/group-policy/limit-mute/history/initial-prompt 已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2AdminRoutes } from '../src/bridge/routes/social-v2-admin.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["url.pathname === '/api/socialV2/wake'", "url.pathname === '/api/socialV2/group-policy'", "url.pathname === '/api/socialV2/limit-mute'", "url.pathname === '/api/socialV2/history-catchup'", "url.pathname === '/api/socialV2/initial-prompt'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createSocialV2AdminRoutes'), 'bridge.js 未装配 createSocialV2AdminRoutes');

function make() {
  let socialV2 = {
    conversations: new Map([
      ['group:123', { wakeConfig: {} }],
      ['private:456', { wakeConfig: {} }],
    ]),
  };
  const state = {
    responses: [],
    calls: [],
    cfg: { allow: { groups: ['123'], private: ['456'] } },
    currentMode: 'reserved2',
    modeAllowed: true,
    st: { bootstrapSent: false, pendingWakeTimer: 123 },
    wakeError: null,
    saveCount: 0,
    policy: { overrides: { 'group:123': 'large' }, defaultTier: 'auto' },
    policyWrites: [],
    cache: null,
    mutes: { muted: {} },
    muteWrites: [],
    gateList: [],
    ackCalls: [],
    gateError: null,
    historyResult: { ok: true, incoming: 2 },
    historyError: null,
    prompts: new Map([
      ['group:1', { text: 'hi\n\nthere', createdAt: 1, updatedAt: 2 }],
      ['group:2', { text: 'older', createdAt: 3, updatedAt: 4 }],
    ]),
    maxChars: 100,
    writable: true,
    setResult: { ok: true, key: 'group:1', deleted: false, chars: 2, entry: { updatedAt: 9 } },
  };
  const routes = createSocialV2AdminRoutes({
    getCfg: () => state.cfg,
    getCurrentMode: () => state.currentMode,
    getSocialV2: () => socialV2,
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    modeAllowed: () => state.modeAllowed,
    getSocialV2State: () => state.st,
    saveSocialV2State: () => { state.saveCount += 1; },
    sendWakePromptV2: async (key, reason) => {
      state.calls.push(['wakePrompt', key, reason]);
      if (state.wakeError) throw new Error(state.wakeError);
    },
    readGroupPolicy: () => state.policy,
    ensureGroupMeta: async (id) => state.calls.push(['ensureMeta', id]),
    groupProfile: (key) => ({ name: key === 'group:123' ? '大群' : '', memberCount: key === 'group:123' ? 500 : 0, activityCount: 1, tier: 'large', source: 'auto' }),
    normalizeGroupPolicy: (policy) => ({ ...policy, normalized: true }),
    atomicWriteJson: (file, value) => {
      if (file === 'C:/state/limit-mutes.json') state.muteWrites.push({ file, value });
      else state.policyWrites.push({ file, value });
    },
    GROUP_POLICY_FILE: 'C:/state/group-policy.json',
    setGroupPolicyCache: (value) => { state.cache = value; },
    readLimitMutes: () => state.mutes,
    LIMIT_MUTE_FILE: 'C:/state/limit-mutes.json',
    gateEvents: {
      list: () => {
        if (state.gateError) throw new Error(state.gateError);
        return { events: state.gateList };
      },
      ack: (rows) => state.ackCalls.push(rows),
    },
    runHistoryCatchUp: async (kind, opts) => {
      state.calls.push(['history', kind, opts]);
      if (state.historyError) throw new Error(state.historyError);
      return state.historyResult;
    },
    getInitialPrompts: () => state.prompts,
    getInitialPromptMaxChars: () => state.maxChars,
    getInitialPromptsWritable: () => state.writable,
    canonicalV2Key: (key) => (/^(group|private):\d+$/.test(String(key)) ? String(key) : null),
    setInitialPrompt: (key, text) => {
      state.calls.push(['setPrompt', key, text]);
      if (!state.setResult.ok) return state.setResult;
      return { ...state.setResult, key, deleted: text === '', chars: text.length };
    },
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return {
    state, routes, sendJson, last,
    replaceSocialV2: (value) => { socialV2 = value; },
  };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'POST', body = {}, headers = {}) => ({ method, body, headers });

// wake：门禁 + bootstrap + 第二次保持 reason
{
  const { state, routes, sendJson, last } = make();
  await routes.wake(req('POST', {}), {}, url(), sendJson);
  assert.equal(last().status, 400);
  state.currentMode = 'chat';
  await routes.wake(req('POST', { key: 'group:123' }), {}, url(), sendJson);
  assert.equal(last().status, 403);
  state.currentMode = 'reserved2';
  await routes.wake(req('POST', { key: 'bad' }), {}, url(), sendJson);
  assert.equal(last().status, 400);
  state.modeAllowed = false;
  await routes.wake(req('POST', { key: 'group:123' }), {}, url(), sendJson);
  assert.equal(last().status, 403);
  state.modeAllowed = true;

  await routes.wake(req('POST', { key: 'group:123', reason: 'admin' }), {}, url(), sendJson);
  assert.equal(last().body.reason, 'bootstrap');
  assert.equal(last().body.firstWake, true);
  assert.equal(state.st.pendingWakeTimer, null);
  assert.equal(state.st.bootstrapSent, true);
  assert.equal(state.saveCount, 1);
  assert.deepEqual(state.calls.find((c) => c[0] === 'wakePrompt'), ['wakePrompt', 'group:123', 'bootstrap']);

  await routes.wake(req('POST', { key: 'group:123', reason: 'admin' }), {}, url(), sendJson);
  assert.equal(last().body.reason, 'admin');
  assert.equal(last().body.firstWake, false);
}

// wake：异步唤醒失败必须被 catch 成日志，不能变成 unhandledRejection
{
  const { state, routes, sendJson } = make();
  state.wakeError = 'boom';
  await routes.wake(req('POST', { key: 'group:123' }), {}, url(), sendJson);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.calls.some((c) => c[0] === 'log' && /手动唤醒异常/.test(c[1])), true);
}

// group-policy：GET 只列 group:* / POST 写盘 + cache / PUT 405
{
  const { state, routes, sendJson, last } = make();
  await routes.groupPolicy(req('GET'), {}, url(), sendJson);
  assert.equal(last().body.groups.length, 1);
  assert.equal(last().body.groups[0].key, 'group:123');
  assert.equal(last().body.groups[0].name, '大群');
  assert.equal(last().body.groups[0].override, 'large');
  assert.deepEqual(state.calls.find((c) => c[0] === 'ensureMeta'), ['ensureMeta', '123']);

  await routes.groupPolicy(req('POST', { overrides: { 'group:123': 'large' } }), {}, url(), sendJson);
  assert.equal(state.policyWrites[0].file, 'C:/state/group-policy.json');
  assert.deepEqual(state.policyWrites[0].value.overrides, { 'group:123': 'large' });
  assert.equal(state.policyWrites[0].value.normalized, true);
  assert.deepEqual(state.cache, { key: '', value: state.policyWrites[0].value });

  await routes.groupPolicy(req('PUT'), {}, url(), sendJson);
  assert.equal(last().status, 405);
  assert.equal(last().body.code, 'GROUP_POLICY_METHOD');
}

// limit-mute：缺 code / 写入 + ack / gateEvents 异常不影响写
{
  const { state, routes, sendJson, last } = make();
  await routes.limitMute(req('POST', {}), {}, url(), sendJson);
  assert.equal(last().status, 400);
  assert.equal(last().body.code, 'LIMIT_MUTE_CODE_REQUIRED');

  state.gateList = [
    { id: 'a', gate: 'limit', reason: { code: 'TOKEN_LIMIT' } },
    { id: 'b', gate: 'timeout', reason: { code: 'TOKEN_LIMIT' } },
    { id: 'c', gate: 'limit', reason: { code: 'OTHER' } },
  ];
  await routes.limitMute(req('POST', { code: 'TOKEN_LIMIT', setting: 'x' }), {}, url(), sendJson);
  assert.equal(last().body.muted, true);
  assert.deepEqual(state.muteWrites[0].value.muted.TOKEN_LIMIT.setting, 'x');
  assert.deepEqual(state.ackCalls[0], ['a', 'b']);

  state.gateError = 'boom';
  await routes.limitMute(req('POST', { code: 'X' }), {}, url(), sendJson);
  assert.equal(last().body.ok, true, 'gateEvents 异常必须吞掉');
}

// history-catchup：force 透传 / result 直出 / 异常 500
{
  const { state, routes, sendJson, last } = make();
  await routes.historyCatchup(req('POST', { force: true }), {}, url(), sendJson);
  assert.deepEqual(state.calls.find((c) => c[0] === 'history'), ['history', 'manual', { force: true }]);
  assert.deepEqual(last().body, { ok: true, incoming: 2 });
  state.historyError = 'boom';
  await routes.historyCatchup(req('POST', {}), {}, url(), sendJson);
  assert.equal(last().status, 500);
}

// initial-prompt：GET 列表排序/预览、GET key、POST 校验/删除/失败
{
  const { state, routes, sendJson, last } = make();
  await routes.initialPrompt(req('GET'), {}, url(), sendJson);
  assert.equal(last().body.entries[0].key, 'group:2', '按 updatedAt 降序');
  assert.equal(last().body.entries[1].preview, 'hi there');
  assert.equal(last().body.maxChars, 100);
  assert.equal(last().body.writable, true);

  state.writable = false;
  await routes.initialPrompt(req('GET'), {}, url('key=group:1'), sendJson);
  assert.equal(last().body.text, 'hi\n\nthere');
  assert.equal(last().body.writable, false);
  await routes.initialPrompt(req('GET'), {}, url('key=bad'), sendJson);
  assert.equal(last().status, 400);

  await routes.initialPrompt(req('POST', { key: 'group:1' }), {}, url(), sendJson);
  assert.equal(last().status, 400);
  await routes.initialPrompt(req('POST', { key: 'group:1', delete: true }), {}, url(), sendJson);
  assert.deepEqual(state.calls.find((c) => c[0] === 'setPrompt'), ['setPrompt', 'group:1', '']);
  assert.equal(last().body.deleted, true);
  assert.equal(state.calls.some((c) => c[0] === 'log' && /已删除/.test(c[1])), true);

  state.setResult = { ok: false, statusCode: 422, error: 'too long' };
  await routes.initialPrompt(req('POST', { key: 'group:1', text: 'x' }), {}, url(), sendJson);
  assert.equal(last().status, 422);
}

assert.throws(() => createSocialV2AdminRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-social-v2-admin-routes');
