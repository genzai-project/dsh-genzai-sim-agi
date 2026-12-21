#!/usr/bin/env node
/** 第十八刀：voice 发送/语音库列表已迁出 bridge；三通道门禁与错误语义不变。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVoiceSendRoutes } from '../src/bridge/routes/voice-send.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["url.pathname === '/api/voice/send'", "url.pathname === '/api/socialV2/send-voice'", "url.pathname === '/api/socialV2/voices'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createVoiceSendRoutes'), 'bridge.js 未装配 createVoiceSendRoutes');

function make() {
  const state = {
    responses: [],
    calls: [],
    currentMode: 'reserved2',
    cfg: { allow: { groups: ['123'], private: ['456'] }, ownerQQ: '1', snowluma: { httpUrl: 'http://snow' } },
    voice: {
      enabled: true, dir: 'C:/audio', defaultVolume: 1, loudness: 'normal',
      maxBytes: 1000, maxSeconds: 10, maxPerMinute: 2, maxPerHour: 10,
    },
    modeAllowed: true,
    tokenOk: true,
    toolEnabled: true,
    sessionAllowed: true,
    silent: false,
    triggerBlock: '',
    fishBlock: null,
    tokenBlock: null,
    synthError: null,
    audioError: null,
    budgetError: null,
    probeOk: true,
    readback: null,
    inspectCalls: [],
    voiceLastSentAt: new Map(),
  };
  const routes = createVoiceSendRoutes({
    getCfg: () => state.cfg,
    getCurrentMode: () => state.currentMode,
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    appendActivity: (line) => state.calls.push(['activity', line]),
    voiceCfg: () => state.voice,
    synthesizeVoiceText: async (text, opts) => {
      state.calls.push(['synth', text, opts]);
      if (state.synthError) throw state.synthError;
      return { path: 'C:/audio/tts.wav', via: 'tts', ttsCached: true, ttsDurationMs: 5 };
    },
    resolveVoicePathForOperator: (ref) => {
      state.calls.push(['resolveOperator', ref]);
      return { path: 'C:/audio/a.mp3', via: 'library' };
    },
    resolveAudioProcessing: (opts) => {
      state.calls.push(['audio', opts]);
      if (state.audioError) throw new Error(state.audioError);
      return opts;
    },
    inspectAudio: async (file, opts) => {
      state.inspectCalls.push({ file, opts });
      if (!state.probeOk) return { ok: false, error: '音频太大' };
      return { ok: true, size: 3, duration: 1, codec: 'mp3', warnings: [] };
    },
    describeAudio: () => '3 B',
    sendVoiceV2: async (key, file, opts) => {
      state.calls.push(['sendVoiceV2', key, file, opts]);
      return { messageId: 9, detail: 'ok', audioMode: 'original', audioProcessing: 'original', volume: 1, loudness: 'normal' };
    },
    voiceBudgetCheck: (scope, voice) => {
      state.calls.push(['budgetCheck', scope, voice]);
      if (state.budgetError) throw new Error(state.budgetError);
    },
    voiceBudgetCommit: (scope, at) => state.calls.push(['budgetCommit', scope, at]),
    verifyVoiceMessageSent: async (messageId) => {
      state.calls.push(['verify', messageId]);
      return { confirmed: true };
    },
    parseTargetKey: (key) => {
      const m = /^(group|private):(\d+)$/.exec(String(key));
      return m ? { kind: m[1], id: Number(m[2]) } : null;
    },
    modeAllowed: () => state.modeAllowed,
    agentTokenOk: () => state.tokenOk,
    v2ToolEnabled: () => state.toolEnabled,
    v2SessionAllowed: () => state.sessionAllowed,
    shouldBlockSilentReply: () => state.silent,
    voiceTriggerBlock: () => state.triggerBlock,
    auditOwner: (action, payload) => state.calls.push(['audit', action, payload]),
    getSocialV2State: () => ({}),
    fishGuardSendBlock: () => state.fishBlock,
    tokenGuardSendBlock: () => state.tokenBlock,
    resolveVoicePathForV2: (ref) => {
      state.calls.push(['resolveV2', ref]);
      return { path: 'C:/audio/lib.mp3', via: 'library' };
    },
    sendVoiceForV2: async (key, ref, opts) => {
      state.calls.push(['sendVoiceForV2', key, ref, opts]);
      return { messageId: 10, file: 'C:/audio/lib.mp3', detail: 'ok', audioProcessing: 'original', verification: { confirmed: true }, readback: null, warnings: [] };
    },
    voiceLastSentAt: state.voiceLastSentAt,
    listAudioFiles: () => ['C:/audio/a.mp3', 'C:/audio/sub/b.mp3'],
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { text: state.readback } }) }),
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const url = (pathname, search = '') => ({ pathname, searchParams: new URLSearchParams(search) });
const req = (method = 'POST', body = {}, headers = {}) => ({ method, body, headers });

// 工厂依赖
assert.throws(() => createVoiceSendRoutes({}), /缺少依赖/);

// 操作者：/api/send/voice 带 agent token 一律 403；非法 target 400；模式不允许 403
{
  const { state, routes, sendJson, last } = make();
  await routes.operatorSend(req('POST', {}, { 'x-agent-token': 't' }), {}, url('/api/send/voice'), sendJson);
  assert.equal(last().status, 403);
  assert.equal(state.calls.length, 0);
  await routes.operatorSend(req('POST', { target: 'bad' }), {}, url('/api/voice/send'), sendJson);
  assert.equal(last().status, 400);
  state.modeAllowed = false;
  await routes.operatorSend(req('POST', { target: 'group:123' }), {}, url('/api/voice/send'), sendJson);
  assert.equal(last().status, 403);
  assert.match(last().body.error, /不在白名单/);
}

// 操作者：dryRun 只预览，不发送/不记账
{
  const { state, routes, sendJson, last } = make();
  await routes.operatorSend(req('POST', { target: 'group:123', text: 'hi', dryRun: true }), {}, url('/api/voice/send'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.dryRun, true);
  assert.equal(last().body.file, 'C:/audio/tts.wav');
  assert.equal(state.calls.some((c) => c[0] === 'sendVoiceV2'), false);
  assert.equal(state.calls.some((c) => c[0] === 'budgetCommit'), false);
}

// 操作者：文件发送成功（budge check/commit + verify）
{
  const { state, routes, sendJson, last } = make();
  await routes.operatorSend(req('POST', { target: 'group:123', file: 'a.mp3' }), {}, url('/api/voice/send'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.messageId, 9);
  assert.equal(last().body.verified, true);
  assert.deepEqual(state.calls.find((c) => c[0] === 'sendVoiceV2')[1], 'group:123');
  assert.equal(state.calls.some((c) => c[0] === 'budgetCommit' && c[1] === 'operator:cli'), true);
}

// 操作者：合成/音量/inspect 失败映射
{
  const { state, routes, sendJson, last } = make();
  state.synthError = Object.assign(new Error('语音合成失败'), { code: 'voice.tts', hint: '先起语音包' });
  await routes.operatorSend(req('POST', { target: 'group:123', text: 'hi' }), {}, url('/api/voice/send'), sendJson);
  assert.equal(last().status, 502);
  assert.equal(last().body.code, 'voice.tts');
  state.synthError = null;
  state.audioError = 'bad volume';
  await routes.operatorSend(req('POST', { target: 'group:123', file: 'a.mp3' }), {}, url('/api/voice/send'), sendJson);
  assert.equal(last().status, 400);
  state.audioError = null;
  state.probeOk = false;
  await routes.operatorSend(req('POST', { target: 'group:123', file: 'a.mp3' }), {}, url('/api/voice/send'), sendJson);
  assert.equal(last().status, 400);
  assert.equal(last().body.error, '音频太大');
}

// AI 通道：门禁顺序与 code
{
  const { state, routes, sendJson, last } = make();
  state.voice.enabled = false;
  await routes.agentSend(req(), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 403);
  assert.equal(last().body.code, 'VOICE_DISABLED');
  assert.match(last().body.hint, /QQ · 详细设置 → 工具与媒体 → 语音/, '总闸 hint 必须指向语音设置');

  state.voice.enabled = true;
  await routes.agentSend(req('POST', {}), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 400);

  state.currentMode = 'chat';
  await routes.agentSend(req('POST', { key: 'group:123', token: 't' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 403);
  assert.match(last().body.error, /reserved2/);

  state.currentMode = 'reserved2';
  await routes.agentSend(req('POST', { key: 'group:123' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 403);
  assert.match(last().body.error, /agent token/);

  state.tokenOk = false;
  await routes.agentSend(req('POST', { key: 'group:123', token: 't' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 403);
  assert.match(last().body.error, /token 无效/);

  state.tokenOk = true;
  state.toolEnabled = false;
  await routes.agentSend(req('POST', { key: 'group:123', token: 't' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().body.code, 'VOICE_TOOL_DISABLED');
  assert.match(last().body.hint, /QQ · 详细设置 → 工具与媒体 → 语音/, '工具 hint 必须指向语音设置');
  assert.match(last().body.hint, /工具面的「发语音」/, '工具 hint 必须点名「发语音」开关');
}

// AI 通道：静默/触发/fish/tokenGuard/参数
{
  const { state, routes, sendJson, last } = make();
  state.silent = true;
  await routes.agentSend(req('POST', { key: 'group:123', token: 't' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 403);
  assert.match(last().body.error, /静默/);

  state.silent = false;
  state.triggerBlock = '只有主人才能触发';
  await routes.agentSend(req('POST', { key: 'group:123', token: 't' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 403);
  assert.equal(last().body.error, '只有主人才能触发');

  state.triggerBlock = '';
  state.fishBlock = { code: 'FISH_GUARD', error: '鱼太多' };
  await routes.agentSend(req('POST', { key: 'group:123', token: 't' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 403);
  assert.equal(last().body.code, 'FISH_GUARD');

  state.fishBlock = null;
  state.tokenBlock = { code: 'TOKEN_LIMIT', error: '额度用完了' };
  await routes.agentSend(req('POST', { key: 'group:123', token: 't' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 429);
  assert.equal(last().body.code, 'TOKEN_LIMIT');

  state.tokenBlock = null;
  await routes.agentSend(req('POST', { key: 'group:123', token: 't', text: 'hi', voice: 'a.mp3' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 400);
  await routes.agentSend(req('POST', { key: 'group:123', token: 't' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 400);
  assert.match(last().body.error, /缺少 text/);
}

// AI 通道：dryRun 不发送；成功后写 voiceLastSentAt
{
  const { state, routes, sendJson, last } = make();
  await routes.agentSend(req('POST', { key: 'group:123', token: 't', voice: 'a.mp3', dryRun: true }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.dryRun, true);
  assert.equal(state.calls.some((c) => c[0] === 'sendVoiceForV2'), false);
  assert.equal(state.voiceLastSentAt.size, 0);

  await routes.agentSend(req('POST', { key: 'group:123', token: 't', voice: 'a.mp3' }), {}, url('/api/socialV2/send-voice'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.messageId, 10);
  assert.equal(last().body.source, 'library');
  assert.equal(state.calls.some((c) => c[0] === 'sendVoiceForV2'), true);
  assert.equal(state.voiceLastSentAt.get('group:123') > 0, true);
}

// 语音库：操作者看 dir；AI 脱敏 dir/hint；probe=0 跳过 inspect
{
  const { state, routes, sendJson, last } = make();
  await routes.voices({ method: 'GET', headers: {} }, {}, url('/api/voice/list', 'probe=0'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.dir, 'C:/audio');
  assert.deepEqual(last().body.voices.map((v) => v.name), ['a.mp3', 'sub/b.mp3']);
  assert.equal(state.inspectCalls.length, 0);

  await routes.voices({ method: 'GET', headers: { 'x-agent-token': 't' } }, {}, url('/api/socialV2/voices', 'key=group:123&probe=0'), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.dir, undefined);
  assert.equal(state.inspectCalls.length, 0);
}

// 语音库：AI 门禁
{
  const { state, routes, sendJson, last } = make();
  await routes.voices({ method: 'GET', headers: { 'x-agent-token': 't' } }, {}, url('/api/socialV2/voices'), sendJson);
  assert.equal(last().status, 400, 'AI 调用缺 key');

  state.tokenOk = false;
  await routes.voices({ method: 'GET', headers: { 'x-agent-token': 't' } }, {}, url('/api/socialV2/voices', 'key=group:123'), sendJson);
  assert.equal(last().status, 403);

  state.tokenOk = true;
  state.toolEnabled = false;
  await routes.voices({ method: 'GET', headers: { 'x-agent-token': 't' } }, {}, url('/api/socialV2/voices', 'key=group:123'), sendJson);
  assert.equal(last().body.code, 'VOICE_TOOL_DISABLED');

  state.toolEnabled = true;
  state.voice.enabled = false;
  await routes.voices({ method: 'GET', headers: { 'x-agent-token': 't' } }, {}, url('/api/socialV2/voices', 'key=group:123'), sendJson);
  assert.equal(last().body.code, 'VOICE_DISABLED');
}

console.log('✓ test-bridge-voice-send-routes');
