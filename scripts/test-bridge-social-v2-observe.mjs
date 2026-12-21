#!/usr/bin/env node
/** 第二十七刀：socialV2 check-send/日志/反馈/消息检查已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2ObserveRoutes } from '../src/bridge/routes/social-v2-observe.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["url.pathname === '/api/socialV2/check-send'", "url.pathname === '/api/socialV2/forward-message'", "url.pathname === '/api/socialV2/active-members'", "url.pathname === '/api/socialV2/message-detail'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createSocialV2ObserveRoutes'), 'bridge.js 未装配 createSocialV2ObserveRoutes');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-observe-'));

function make() {
  const state = {
    responses: [],
    calls: [],
    cfg: { socialV2: { feedback: { maxLength: 5 } } },
    currentMode: 'reserved2',
    tokenOk: true,
    sessionAllowed: true,
    modeAllowed: true,
    toolFlags: { sendGroup: true, sendPrivate: true, reply: true, feedback: true, getMyRecent: true, getMessageDetail: true, getForwardMsg: true, getActiveMembers: true },
    feedbackTimes: new Map(),
    feedbackEntries: [{ id: 'f1' }],
    toolLog: [{ id: 't1' }],
    seen: new Map(),
    resolveInfo: { sender: 'x', text: 'hello' },
    fetchError: null,
    st: {
      recentMessages: [
        { seq: 1, messageId: 'm1', sender: 'a', userId: '11', text: 'a', isSelf: false, time: 1 },
        { seq: 2, sender: 'b', userId: '22', text: 'b', isSelf: false, time: 2 },
        { seq: 3, sender: '我', isSelf: true, text: 'mine', time: 3 },
        { seq: 4, sender: 'a', userId: '11', text: 'a2', isSelf: false, time: 4 },
        { seq: 5, sender: 'a', userId: '11', text: 'a3', isSelf: false, time: 5 },
      ],
      unread: [],
    },
  };
  const routes = createSocialV2ObserveRoutes({
    getCfg: () => state.cfg,
    getCurrentMode: () => state.currentMode,
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    appendActivity: (line) => state.calls.push(['activity', line]),
    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionAllowed,
    v2ToolEnabled: (flag) => state.toolFlags[flag] !== false,
    modeAllowed: () => state.modeAllowed,
    getSocialV2State: () => state.st,
    readToolLog: (limit) => { state.calls.push(['toolLog', limit]); return state.toolLog; },
    TOOL_LOG_FILE: path.join(tmp, 'tool.jsonl'),
    readFeedbackEntries: () => state.feedbackEntries,
    FEEDBACK_FILE: path.join(tmp, 'feedback.json'),
    atomicWriteJson: (file, value) => { state.calls.push(['atomic', file, value]); },
    feedbackTimes: state.feedbackTimes,
    truncateText: (text, n) => String(text).slice(0, n),
    appendFeedbackEntry: (entry) => state.calls.push(['feedback', entry]),
    resolveReplyInfo: async () => state.resolveInfo,
    formatForwardResponse: (data) => ({
      total: 1,
      messages: data?.nested ? [{ nestedForwardIds: ['n1'] }] : [{ nestedForwardIds: [] }],
    }),
    getBot: () => ({
      raw: async (action, payload) => {
        state.calls.push(['raw', action, payload]);
        if (payload.id === 'n1') throw new Error('nested fail');
        return { nested: false };
      },
    }),
    getSeenForwardIds: () => state.seen,
    fetchMediaData: async (media) => {
      if (state.fetchError) throw new Error(state.fetchError);
      return media.map((m) => ({ ...m, data: 'x' }));
    },
    readThroughSeqV2: () => 42,
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'GET', body = {}, headers = { 'x-agent-token': 't' }) => ({ method, body, headers });

// check-send
{
  const { state, routes, sendJson, last } = make();
  await routes.checkSend(req('POST', {}), {}, url(), sendJson);
  assert.equal(last().status, 400);
  state.tokenOk = false;
  await routes.checkSend(req('POST', { key: 'group:1', tool: 'reply', token: 't' }), {}, url(), sendJson);
  assert.equal(last().status, 403);
  state.tokenOk = true;
  await routes.checkSend(req('POST', { key: 'group:1', tool: 'bad', token: 't' }), {}, url(), sendJson);
  assert.equal(last().status, 400);
  state.toolFlags.reply = false;
  await routes.checkSend(req('POST', { key: 'group:1', tool: 'reply', token: 't' }), {}, url(), sendJson);
  assert.equal(last().status, 403);
  state.toolFlags.reply = true;
  await routes.checkSend(req('POST', { key: 'group:1', tool: 'reply', token: 't' }), {}, url(), sendJson);
  assert.deepEqual(last().body, { ok: true, key: 'group:1', tool: 'reply' });
}

// tool-log / feedback list+clear+create
{
  const { state, routes, sendJson, last } = make();
  await routes.toolLog(req('GET'), {}, url('limit=9999'), sendJson);
  assert.equal(last().body.entries.length, 1);
  assert.deepEqual(state.calls.find((c) => c[0] === 'toolLog'), ['toolLog', 500]);
  await routes.toolLogClear(req('POST'), {}, url(), sendJson);
  assert.equal(last().status, 403);
  fs.writeFileSync(path.join(tmp, 'tool.jsonl'), 'x');
  await routes.toolLogClear(req('POST', {}, {}), {}, url(), sendJson);
  assert.equal(fs.readFileSync(path.join(tmp, 'tool.jsonl'), 'utf8'), '');

  await routes.feedbackList(req('GET'), {}, url(), sendJson);
  assert.deepEqual(last().body.entries, [{ id: 'f1' }]);
  await routes.feedbackClear(req('POST'), {}, url(), sendJson);
  assert.equal(last().status, 403);
  await routes.feedbackClear(req('POST', {}, {}), {}, url(), sendJson);
  assert.equal(state.calls.filter((c) => c[0] === 'atomic').length, 1);

  await routes.feedbackCreate(req('POST', {}), {}, url(), sendJson);
  assert.equal(last().status, 400);
  await routes.feedbackCreate(req('POST', { key: 'group:1', message: 'hello world', level: 'error' }), {}, url(), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.level, 'error');
  assert.equal(last().body.message, 'hello');
  assert.equal(state.calls.find((c) => c[0] === 'feedback')[1].message, 'hello');

  state.feedbackTimes.set('group:1', [Date.now(), Date.now(), Date.now(), Date.now(), Date.now()]);
  await routes.feedbackCreate(req('POST', { key: 'group:1', message: 'x' }), {}, url(), sendJson);
  assert.equal(last().status, 429);
}

// my-recent / record-sent / active-members
{
  const { routes, sendJson, last } = make();
  await routes.myRecent(req('GET'), {}, url('key=group:1&limit=1'), sendJson);
  assert.equal(last().body.messages.length, 1);
  assert.equal(last().body.messages[0].isSelf, true);
  assert.equal(last().body.readThroughSeq, 42);
  await routes.recordSent(req('POST'), {}, url(), sendJson);
  assert.equal(last().status, 403);
  await routes.activeMembers(req('GET'), {}, url('key=group:1&limit=2'), sendJson);
  assert.equal(last().body.members.length, 2);
  assert.equal(last().body.members[0].userId, '11');
  assert.equal(last().body.members[0].count, 3);
}

// message-detail：本地 seq / resolve 回退 / 截断
{
  const { state, routes, sendJson, last } = make();
  await routes.messageDetail(req('GET'), {}, url(''), sendJson);
  assert.equal(last().status, 400);
  await routes.messageDetail(req('GET'), {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.info.messageId, 'm1');
  state.st.recentMessages[0].messageId = null;
  state.resolveInfo = { sender: 'r', text: 'x'.repeat(200) };
  await routes.messageDetail(req('GET'), {}, url('key=group:1&messageId=1'), sendJson);
  assert.equal(last().body.info.sender, 'r');
  assert.equal(last().body.info.textTruncated, true);
}

// forward-message：可见性 / 成功 / 嵌套失败
{
  const { state, routes, sendJson, last } = make();
  await routes.forwardMessage(req('GET', {}, {}), {}, url('key=group:1&id=f1'), sendJson);
  assert.equal(last().status, 403, '无 token 403');
  await routes.forwardMessage(req('GET'), {}, url('key=group:1&id=f1'), sendJson);
  assert.equal(last().status, 404, '未见过 id 404');
  state.st.recentMessages[0].forwardIds = ['f1'];
  await routes.forwardMessage(req('GET'), {}, url('key=group:1&id=f1'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(state.calls.some((c) => c[0] === 'raw'), true);
  assert.equal(state.calls.some((c) => c[0] === 'log'), false, '本层无嵌套时不应有失败日志');

  state.st.recentMessages[0].forwardIds = ['f2'];
  state.seen.set('group:1', new Set(['f2']));
  await routes.forwardMessage(req('GET'), {}, url('key=group:1&id=f2'), sendJson);
  assert.equal(last().status, 200);
}

// forward-media
{
  const { state, routes, sendJson, last } = make();
  await routes.forwardMedia(req('POST', {}), {}, url(), sendJson);
  assert.equal(last().status, 400);
  await routes.forwardMedia(req('POST', { key: 'group:1', media: [] }), {}, url(), sendJson);
  assert.deepEqual(last().body.images, []);
  await routes.forwardMedia(req('POST', { key: 'group:1', media: [{ url: 'u' }] }), {}, url(), sendJson);
  assert.equal(last().body.images.length, 1);
  state.fetchError = 'boom';
  await routes.forwardMedia(req('POST', { key: 'group:1', media: [{ url: 'u' }] }), {}, url(), sendJson);
  assert.equal(last().status, 500);
}

assert.throws(() => createSocialV2ObserveRoutes({}), /缺少依赖/);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-bridge-social-v2-observe');
