#!/usr/bin/env node
/** 第十六刀：voice 管理（自检/规则/语音包）已迁出 bridge；405/404 与 ImportError 语义不变。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVoiceRoutes } from '../src/bridge/routes/voice.js';
import { ImportError } from '../src/voice-pack-import.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-routes-'));
const bridge = readBridgeSource();
assert.ok(!bridge.includes("url.pathname === '/api/voice/tts-check'"), 'bridge.js 仍内联 tts-check');
assert.ok(!bridge.includes("url.pathname === '/api/voice/packs'"), 'bridge.js 仍内联 packs');
assert.ok(bridge.includes('createVoiceRoutes'), 'bridge.js 未装配 createVoiceRoutes');

function make(overrides = {}) {
  const state = {
    responses: [],
    written: null,
    configFile: { socialV2: { voice: {} } },
    voice: {
      enabled: true, maxPerMinute: 2, maxPerHour: 10,
      tts: { route: 'local', baseUrl: 'http://tts.local', endpoints: { local: 'http://tts.local' } },
    },
    cfg: { socialV2: { tools: { sendVoice: true } } },
    calls: [],
    synthError: null,
    fetchOk: true,
    packs: null,
  };
  const vp = {
    list: async () => ({ packs: [{ id: 'voice-local' }] }),
    inspectImport: async (id, dir) => { state.calls.push(['inspectImport', id, dir]); return { ok: true }; },
    startImport: async (id, opts) => { state.calls.push(['startImport', id, opts]); return { ok: true }; },
    cancelImport: async (id) => ({ ok: true, id }),
    deleteImportSource: async () => ({ ok: true }),
    deleteImportBackup: async () => ({ ok: true }),
    remove: async () => { throw new ImportError('IMPORT_PATH_EMPTY', '空路径', { hint: '重新选择', missing: ['x'], status: 422 }); },
    activate: async () => ({ ok: true }),
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    setEnabled: async () => ({ ok: true }),
    test: async () => ({ ok: true }),
  };
  state.packs = vp;
  const routes = createVoiceRoutes({
    getCfg: () => state.cfg,
    readBody: async (req) => req.body ?? {},
    ROOT: 'C:/repo',
    readConfigObject: () => JSON.parse(JSON.stringify(state.configFile)),
    atomicWriteJson: (file, value) => { state.written = { file, value }; },
    voiceCfg: () => state.voice,
    synthesizeVoiceText: async () => {
      if (state.synthError) throw state.synthError;
      return { route: 'local', ttsCached: true, ttsDurationMs: 5 };
    },
    classifyVoiceError: (message) => String(message).includes('down')
      ? { code: 'voice.service-down', hint: '先启动语音服务' }
      : { code: 'voice.unknown', hint: '' },
    voiceSendTimes: new Map(),
    getVoicePacksCached: () => state.packs,
    STATE_DIR,
    updateConfigObject: (file, mutate) => {
      const cfg = JSON.parse(JSON.stringify(state.configFile));
      mutate(cfg);
      state.written = { file, value: cfg };
      return true;
    },
    voiceCloudSettings: () => state.cloud || { appId: '', accessKey: '', speaker: '', resource: 'seed-icl-2.0', configured: false },
    fetchImpl: async () => {
      if (!state.fetchOk) throw new Error('econnrefused');
      return { ok: true, status: 200, json: async () => ({ engine: 'voxd' }) };
    },
    ...overrides,
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const url = (search = '') => ({ pathname: '/api/voice/test', searchParams: new URLSearchParams(search) });

// tts-check：全通过
{
  const { routes, sendJson, last } = make();
  await routes.ttsCheck({ method: 'POST' }, {}, url(), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.ok, true);
  assert.equal(last().body.route, 'local');
  assert.deepEqual(last().body.stages.map((s) => s.name), ['service', 'synth', 'send']);
  assert.equal(last().body.stages[0].ok, true);
}

// tts-check：服务失败 + 合成失败 → 结构化 code/hint
{
  const { state, routes, sendJson, last } = make();
  state.fetchOk = false;
  state.synthError = new Error('voice down');
  await routes.ttsCheck({ method: 'POST' }, {}, url(), sendJson);
  assert.equal(last().body.ok, false);
  assert.equal(last().body.stages[0].code, 'voice.service-down');
  assert.equal(last().body.stages[1].code, 'voice.service-down');
  assert.equal(last().body.stages[1].hint, '先启动语音服务');
}

// tts-check：AI 工具开关关闭 → send 阶段不通过
{
  const { state, routes, sendJson, last } = make();
  state.cfg.socialV2.tools.sendVoice = false;
  await routes.ttsCheck({ method: 'POST' }, {}, url(), sendJson);
  assert.equal(last().body.ok, false);
  assert.equal(last().body.stages[2].ok, false);
  assert.equal(last().body.stages[2].code, 'voice.tool-disabled');
}

// rules：GET 默认/当前值
{
  const { state, routes, sendJson, last } = make();
  state.configFile.socialV2.voice = {
    trigger: { who: 'anyone' }, maxPerMinute: 3, maxPerHour: 4,
    tts: { enabled: true, route: 'cloud' }, cloud: { pricePerKChar: 0.1, monthlyQuota: 5 },
  };
  await routes.rules({ method: 'GET' }, {}, url(), sendJson);
  assert.equal(last().body.triggerWho, 'anyone');
  assert.equal(last().body.maxPerMinute, 3);
  assert.equal(last().body.aiEnabled, true);
  assert.equal(last().body.route, 'cloud');
  assert.equal(last().body.pricePerKChar, 0.1);
}

// rules：POST 归一化 + 写盘；非 GET/POST → 405
{
  const { state, routes, sendJson, last } = make();
  await routes.rules({
    method: 'POST',
    body: { triggerWho: 'bad', maxPerMinute: 999, maxPerHour: 0, aiEnabled: 1, route: 'bad', pricePerKChar: -1 },
  }, {}, url(), sendJson);
  assert.equal(last().status, 200);
  const v = state.written.value.socialV2.voice;
  assert.equal(v.trigger.who, 'owner');
  assert.equal(v.maxPerMinute, 60);
  assert.equal(v.maxPerHour, 1);
  assert.equal(v.tts.enabled, false);
  assert.equal(v.route, undefined, '非法 route 不写入');
  assert.equal(v.cloud.pricePerKChar, 0);
  const r = { method: 'PUT' };
  await routes.rules(r, {}, url(), sendJson);
  assert.equal(last().status, 405);
}

// packs：GET / 在线安装已删除 / 云端包路由已删除
{
  const { routes, sendJson, last } = make();
  await routes.packs({ method: 'GET' }, {}, { pathname: '/api/voice/packs', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().body.packs[0].id, 'voice-local');
  // 2026-11-12：网盘与在线下载链路整体删除，install/cancel/clean 不再存在。
  for (const sub of ['install', 'cancel', 'clean', 'cloud-stats', 'cloud-config', 'sample']) {
    await routes.packs({ method: 'POST', body: { id: 'voice-local' } }, {}, { pathname: `/api/voice/packs/${sub}`, searchParams: new URLSearchParams() }, sendJson);
    assert.equal(last().status, 404, `${sub} 应已删除`);
  }
}

// 云端（火山引擎）：P76-FIX S3 旧 UI 接口退役（410）；/activate 仍供 QQ/微信旧发送链路内部使用
{
  const { state, routes, sendJson, last } = make();
  for (const [method, sub] of [['GET', '/config'], ['POST', '/config'], ['POST', '/test'], ['GET', '/usage']]) {
    await routes.cloud({ method, body: { appId: 'app-1', accessKey: 'AK-should-not-write', speaker: 'S_test', resource: 'seed-icl-2.0' } }, {}, { pathname: `/api/voice/cloud${sub}`, searchParams: new URLSearchParams() }, sendJson);
    assert.equal(last().status, 410, `${method} ${sub} 已退役（410）`);
    assert.equal(last().body.ok, false);
    assert.equal(last().body.code, 'VOICE_CLOUD_ENDPOINT_RETIRED');
    assert.ok(!JSON.stringify(last().body).includes('AK-should-not-write'), '退役接口响应不回显凭据');
  }
  assert.equal(state.written ?? null, null, '旧 UI 接口不再写 config / 不再落盘任何配置');
  await routes.cloud({ method: 'GET' }, {}, { pathname: '/api/voice/cloud/config', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().status, 410, 'GET /config 退役状态码 410');
  assert.equal(last().body.code, 'VOICE_CLOUD_ENDPOINT_RETIRED', 'GET /config 返回退役 code');
  assert.ok(/已退役/.test(last().body.error) && /发声页/.test(last().body.error) && /新接口/.test(last().body.hint), '退役响应给出新去处（发声页火山备选配置 + 新接口）');
  await routes.cloud({ method: 'POST', body: { accessKey: 'AK-should-not-echo' } }, {}, { pathname: '/api/voice/cloud/test', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().body.code, 'VOICE_CLOUD_ENDPOINT_RETIRED', 'POST /test（真实合成试音）已不再执行');
  assert.ok(!JSON.stringify(last().body).includes('AK-should-not-echo'), '退役 /test 不回显请求体里的 AccessKey');
  await routes.cloud({ method: 'POST', body: {} }, {}, { pathname: '/api/voice/cloud/config', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().status, 410, 'POST /config（旧 UI 写配置）已退役');
  await routes.cloud({ method: 'GET' }, {}, { pathname: '/api/voice/cloud/usage', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().status, 410, 'GET /usage（旧 UI 用量）已退役');

  await routes.cloud({ method: 'POST', body: {} }, {}, { pathname: '/api/voice/cloud/activate', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().status, 400);
  assert.equal(last().body.code, 'VOICE_CLOUD_UNCONFIGURED');

  state.cloud = { appId: 'app-1', accessKey: 'AK-1', speaker: 'S_test', resource: 'seed-icl-2.0', configured: true };
  await routes.cloud({ method: 'POST', body: {} }, {}, { pathname: '/api/voice/cloud/activate', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().body.ok, true);
  assert.equal(last().body.route, 'cloud');
  assert.equal(state.written.value.socialV2.voice.tts.route, 'cloud');
  await routes.cloud({ method: 'GET' }, {}, { pathname: '/api/voice/cloud/nope', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().status, 404);
}

// 云端 TTS 自检：不探 8767，只检查凭据
{
  const { state, routes, sendJson, last } = make();
  state.voice.tts.route = 'cloud';
  state.cloud = { appId: 'app-1', accessKey: 'AK-1', speaker: 'S_test', resource: 'seed-icl-2.0', configured: true };
  await routes.ttsCheck({ method: 'POST' }, {}, url(), sendJson);
  assert.equal(last().body.ok, true);
  assert.equal(last().body.route, 'cloud');
  assert.match(last().body.endpoint, /openspeech\.bytedance\.com/);
  assert.equal(last().body.stages[0].ok, true);
}

// packs：未知子操作 404；ImportError 透传 status/code；普通异常 400
{
  const { routes, sendJson, last } = make();
  await routes.packs({ method: 'POST', body: {} }, {}, { pathname: '/api/voice/packs/nope', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().status, 404);
  assert.equal(last().body.error, '未知的语音包操作');
  await routes.packs({ method: 'POST', body: {} }, {}, { pathname: '/api/voice/packs/remove', searchParams: new URLSearchParams() }, sendJson);
  assert.equal(last().status, 422);
  assert.equal(last().body.code, 'IMPORT_PATH_EMPTY');
  assert.equal(last().body.hint, '重新选择');
}

assert.throws(() => createVoiceRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-voice-routes');
