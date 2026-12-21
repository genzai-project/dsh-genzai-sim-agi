// P54-R8：/music 路由契约（GET 状态 / POST 设置与测试 / 错误码 / 无 key 泄露）。
// 不启宿主、不写 data/：用假的 music service + json/readBody 直接调 handler。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMusicHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/music.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

function makeJson() {
  const out = { status: 0, body: null };
  const json = (res, status, body) => { out.status = status; out.body = body; };
  return { out, json };
}

// 所有 handler 共用同一个捕获器；invoke 前清空。
const capture = { status: 0, body: null };
const json = (res, status, body) => { capture.status = status; capture.body = body; };

function bodyReader(value) {
  return async () => value;
}

const statusFixture = {
  ok: true,
  checkedAt: '2026-12-06T04:00:00.000Z',
  config: { enabled: true, keys: { acoustid: { configured: false } } },
  stamps: { unified: 'abc' },
  library: { songs: 6, tagged: 8, notes: 6 },
  data: { root: 'C:/data/music', migration: { present: true, copied: 9 } },
};

function makeService(overrides = {}) {
  const calls = [];
  const service = {
    status: async (opts) => { calls.push(['status', opts]); return { ...statusFixture }; },
    saveSettings: (settings, baseStamp) => {
      calls.push(['saveSettings', settings, baseStamp]);
      return {
        ok: true,
        config: { ...statusFixture.config, language: 'en', keys: { acoustid: { ref: 'GENZAI_ACOUSTID_KEY', configured: true } } },
        stamps: { unified: 'def' },
        hint: '已保存',
      };
    },
    testTags: async () => ({ ok: true, action: 'test-tags', bpm: 120, key: 'C', ms: 8 }),
    testIdentify: async () => ({ ok: false, action: 'test-identify', code: 'ACOUSTID_KEY_MISSING', error: '未配置 key', hint: '去配置' }),
    testClap: async () => ({ ok: true, action: 'test-clap', labels: [{ label: '钢琴', score: 0.8 }], ms: 9 }),
    deepStart: async () => ({ ok: true, running: true, loaded: true, pid: 4321, port: 8767, vramMiB: 6100, hint: '已启动' }),
    deepStop: async () => ({ ok: true, stopped: true, pid: 4321, hint: '已停止' }),
    deepUnderstand: async (payload) => {
      if (!payload?.path) return { ok: false, code: 'MUSIC_DEEP_PATH', error: '缺少音频路径', hint: '给数据根内的 wav' };
      return {
        ok: true, action: 'deep-understand', emotion: { label: '治愈', score: 0.7 },
        instruments: ['钢琴'], genre: ['流行'], description: '温柔', ms: 1234, vramMiB: 6100, payload,
      };
    },
    speak: async (payload) => ({
      ok: true, action: 'speak', path: 'C:/data/music/tts/abc.wav', file: 'tts/abc.wav',
      url: '/music/media?path=tts%2Fabc.wav', durationMs: 1200, cached: false,
      chars: 2, truncated: false, sourceId: payload.sourceId || '', payload,
    }),
    ...overrides,
  };
  return { service, calls };
}

async function invoke(handler, method, { body, url = 'http://127.0.0.1/api/music' } = {}) {
  capture.status = 0;
  capture.body = null;
  const req = { method, url };
  const res = { setHeader() {}, end() {} };
  await handler(req, res, new URL(url));
  return { status: capture.status, body: capture.body };
}

try {
  // ── 1) 工厂参数 ──────────────────────────────────────────────────────────
  assert.throws(() => createMusicHandler({ json: () => {}, readBody: async () => ({}), music: null }), /缺少 music 服务/);
  ok(true, '缺 music 服务时构造报错');
  assert.throws(() => createMusicHandler({ json: null, readBody: async () => ({}), music: { status() {} } }), /缺少 json/);
  ok(true, '缺 json 时构造报错');
  assert.throws(() => createMusicHandler({ json: () => {}, readBody: null, music: { status() {} } }), /缺少 readBody/);
  ok(true, '缺 readBody 时构造报错');

  // ── 2) GET 状态 ──────────────────────────────────────────────────────────
  {
    const { service, calls } = makeService();
    const handler = createMusicHandler({ json: json, readBody: async () => ({}), music: service });
    const out = await invoke(handler, 'GET');
    ok(out.status === 200 && out.body.ok === true, 'GET /music 200 + ok');
    ok(out.body.library.songs === 6 && out.body.data.root === 'C:/data/music', 'GET 透传曲库/数据根状态');
    ok(calls.length === 1 && calls[0][1].force === false, 'GET 默认 force=false');
    const forced = await invoke(handler, 'GET', { url: 'http://127.0.0.1/api/music?refresh=1' });
    ok(forced.status === 200 && calls[1][1].force === true, 'GET ?refresh=1 → force=true');
  }
  {
    const { service } = makeService({ status: async () => { throw Object.assign(new Error('读不到状态'), { code: 'MUSIC_STATUS' }); } });
    const handler = createMusicHandler({ json: json, readBody: async () => ({}), music: service });
    const out = await invoke(handler, 'GET');
    ok(out.status === 500 && out.body.ok === false && out.body.code === 'MUSIC_STATUS', 'GET 异常 → 500 + code');
    ok(/宿主日志/.test(out.body.hint), 'GET 异常 hint 指到宿主日志');
  }

  // ── 3) POST 基础校验 ─────────────────────────────────────────────────────
  {
    const { service } = makeService();
    const mk = (payload) => createMusicHandler({ json, readBody: async () => payload, music: service });
    const noAction = await invoke(mk({}), 'POST', {});
    ok(noAction.status === 400 && noAction.body.code === 'MUSIC_ACTION', '缺 action → 400 MUSIC_ACTION');
    ok(/settings/.test(noAction.body.hint) && /test-tags/.test(noAction.body.hint), '缺 action hint 列支持动作');
    const unknown = await invoke(mk({ action: 'nope' }), 'POST', {});
    ok(unknown.status === 400 && unknown.body.code === 'MUSIC_ACTION', '未知 action → 400 MUSIC_ACTION');
    ok(/nope/.test(unknown.body.error), '未知 action 错误带原值');
    const badJson = await invoke(mk('{oops'), 'POST', {});
    ok(badJson.status === 400 && badJson.body.code === 'MUSIC_BODY', '坏 JSON → 400 MUSIC_BODY');
    const readFail = createMusicHandler({ json, readBody: async () => { throw new Error('太大'); }, music: service });
    const tooBig = await invoke(readFail, 'POST', {});
    ok(tooBig.status === 400 && tooBig.body.code === 'MUSIC_BODY', 'readBody 抛错 → 400 MUSIC_BODY');
    const noSettings = await invoke(mk({ action: 'settings' }), 'POST', {});
    ok(noSettings.status === 400 && noSettings.body.code === 'MUSIC_SETTINGS', 'settings 缺对象 → 400 MUSIC_SETTINGS');
    const arraySettings = await invoke(mk({ action: 'settings', settings: [1, 2] }), 'POST', {});
    ok(arraySettings.status === 400 && arraySettings.body.code === 'MUSIC_SETTINGS', 'settings 数组 → 400 MUSIC_SETTINGS');
    const put = await invoke(mk({}), 'PUT');
    ok(put.status === 405 && put.body.code === 'MUSIC_METHOD', 'PUT → 405 MUSIC_METHOD');
  }

  // ── 4) 保存设置 ──────────────────────────────────────────────────────────
  {
    const { service, calls } = makeService();
    const handler = createMusicHandler({ json: json, readBody: bodyReader({ action: 'settings', settings: { language: 'en' }, baseStamp: { unified: 'abc' } }), music: service });
    const out = await invoke(handler, 'POST', {});
    ok(out.status === 200 && out.body.ok === true, '保存成功 200');
    ok(calls[0][0] === 'saveSettings' && calls[0][1].language === 'en', '保存把 settings 原样交给服务');
    ok(calls[0][2] && calls[0][2].unified === 'abc', '保存带 baseStamp');
    ok(out.body.config.language === 'en' && out.body.stamps.unified === 'def', '保存回传新配置/新 stamps');
    ok(!('status' in out.body), '响应不暴露 status 字段');
    const raw = JSON.stringify(out.body);
    ok(!raw.includes('secret') && out.body.config.keys.acoustid.configured === true, '保存响应只回 configured，无 key 值');
  }
  {
    const { service, calls } = makeService();
    const handler = createMusicHandler({ json: json, readBody: bodyReader({ action: 'settings', settings: {}, baseStamp: 'not-object' }), music: service });
    await invoke(handler, 'POST', {});
    ok(calls[0][2] === null, '非对象 baseStamp 归 null');
  }
  {
    const { service } = makeService({
      saveSettings: () => ({ ok: false, status: 409, code: 'CONFIG_STALE', error: '统一配置已被别处修改', hint: '重新读取', stamps: { unified: 'x' } }),
    });
    const handler = createMusicHandler({ json: json, readBody: bodyReader({ action: 'settings', settings: {} }), music: service });
    const out = await invoke(handler, 'POST', {});
    ok(out.status === 409 && out.body.ok === false && out.body.code === 'CONFIG_STALE', '保存冲突透传 409 + code');
    ok(out.body.error && out.body.hint && !('status' in out.body), '冲突响应带 error/hint、去掉 status');
  }

  // ── 5) 测试动作 ──────────────────────────────────────────────────────────
  {
    const { service, calls } = makeService();
    const handler = createMusicHandler({ json: json, readBody: async () => ({ action: 'test-tags' }), music: service });
    const out = await invoke(handler, 'POST', {});
    ok(out.status === 200 && out.body.ok === true && out.body.bpm === 120, 'test-tags 透传结果');
    ok(out.body.action === 'test-tags', 'test-tags 补 action');
    const identify = await invoke(createMusicHandler({ json: json, readBody: async () => ({ action: 'test-identify' }), music: service }), 'POST', {});
    ok(identify.body.action === 'test-identify' && identify.body.code === 'ACOUSTID_KEY_MISSING', 'test-identify 透传失败码');
    const clap = await invoke(createMusicHandler({ json: json, readBody: async () => ({ action: 'test-clap' }), music: service }), 'POST', {});
    ok(clap.body.action === 'test-clap' && clap.body.labels.length === 1, 'test-clap 透传标签');
    ok(calls.filter((call) => call[0] === 'status').length === 0, '测试动作不额外读状态');
  }
  {
    const { service } = makeService({ testTags: async () => { throw Object.assign(new Error('边车没在跑'), { code: 'MUSIC_SIDECAR_DOWN', hint: '先启动边车' }); } });
    const handler = createMusicHandler({ json: json, readBody: async () => ({ action: 'test-tags' }), music: service });
    const out = await invoke(handler, 'POST', {});
    ok(out.status === 200 && out.body.ok === false && out.body.code === 'MUSIC_SIDECAR_DOWN', '测试抛错 → 200 ok:false + code');
    ok(out.body.error === '边车没在跑' && out.body.hint === '先启动边车', '测试抛错保留 error/hint');
  }
  {
    const { service } = makeService();
    const handler = createMusicHandler({ json: json, readBody: async () => ({ action: '  test-tags  ' }), music: service });
    const out = await invoke(handler, 'POST', {});
    ok(out.body.action === 'test-tags', 'action 前后空白被去掉');
  }
  {
    // 未知动作的 allowlist 不包含旧 /video 动作（防止误把音乐路由当视频路由用）。
    const { service } = makeService();
    const handler = createMusicHandler({ json: json, readBody: async () => ({ action: 'test-music' }), music: service });
    const out = await invoke(handler, 'POST', {});
    ok(out.status === 400 && out.body.code === 'MUSIC_ACTION', '旧 test-music 动作不在 /music 白名单');
  }

  // ── 5b) P54-R10：深度听懂启停/理解 ───────────────────────────────────────
  {
    const { service } = makeService();
    const start = await invoke(createMusicHandler({ json, readBody: async () => ({ action: 'deep-start' }), music: service }), 'POST', {});
    ok(start.status === 200 && start.body.ok === true && start.body.running === true, 'deep-start 透传运行状态');
    ok(start.body.vramMiB === 6100 && start.body.hint === '已启动', 'deep-start 带显存/提示');
    const stop = await invoke(createMusicHandler({ json, readBody: async () => ({ action: 'deep-stop' }), music: service }), 'POST', {});
    ok(stop.status === 200 && stop.body.ok === true && stop.body.stopped === true, 'deep-stop 透传停止结果');
    const understand = await invoke(createMusicHandler({
      json,
      readBody: async () => ({ action: 'deep-understand', path: 'C:/data/a.wav', question: '什么情绪？', fromSec: 1, toSec: 30, maxNewTokens: 512 }),
      music: service,
    }), 'POST', {});
    ok(understand.status === 200 && understand.body.ok === true && understand.body.emotion.label === '治愈', 'deep-understand 透传理解结果');
    ok(understand.body.payload.path === 'C:/data/a.wav' && understand.body.payload.question === '什么情绪？', 'deep-understand 透传 path/question');
    ok(understand.body.payload.fromSec === 1 && understand.body.payload.toSec === 30 && understand.body.payload.maxNewTokens === 512, 'deep-understand 透传窗口/预算');
  }
  {
    const { service } = makeService();
    const noMethod = await invoke(createMusicHandler({ json, readBody: async () => ({ action: 'deep-start' }), music: { ...service, deepStart: undefined } }), 'POST', {});
    ok(noMethod.status === 200 && noMethod.body.ok === false && noMethod.body.code === 'MUSIC_DEEP_UNAVAILABLE', '未接入深度听懂 → MUSIC_DEEP_UNAVAILABLE');
  }
  {
    const { service } = makeService({ deepUnderstand: async () => ({ ok: false, code: 'QWEN_AUDIO_OOM', error: '显存不够', hint: '已退回 CLAP' }) });
    const out = await invoke(createMusicHandler({ json, readBody: async () => ({ action: 'deep-understand', path: 'C:/data/a.wav' }), music: service }), 'POST', {});
    ok(out.status === 200 && out.body.ok === false && out.body.code === 'QWEN_AUDIO_OOM', 'deep-understand OOM 透传错误码');
    ok(/CLAP/.test(out.body.hint), 'OOM hint 指向已退回 CLAP');
  }
  {
    const { service } = makeService();
    const noPath = await invoke(createMusicHandler({ json, readBody: async () => ({ action: 'deep-understand' }), music: service }), 'POST', {});
    ok(noPath.body.ok === false && noPath.body.code === 'MUSIC_DEEP_PATH', 'deep-understand 缺 path → MUSIC_DEEP_PATH');
    const hint = await invoke(createMusicHandler({ json, readBody: async () => ({ action: 'nope' }), music: service }), 'POST', {});
    ok(/deep-start/.test(hint.body.hint) && /deep-understand/.test(hint.body.hint), '动作提示包含深度听懂三类');
  }

  // ── 5c) P54-R11：念笔记 speak 动作 ───────────────────────────────────────
  {
    const { service } = makeService();
    const out = await invoke(createMusicHandler({
      json, readBody: async () => ({ action: 'speak', text: '你好', sourceId: 'BV1' }), music: service,
    }), 'POST', {});
    ok(out.status === 200 && out.body.ok === true && out.body.durationMs === 1200, 'speak 透传音频结果');
    ok(out.body.url.startsWith('/music/media?path=tts') && out.body.chars === 2, 'speak 返回媒体 URL/字数');
    ok(out.body.payload.text === '你好' && out.body.payload.sourceId === 'BV1', 'speak 透传 text/sourceId');
    const noMethod = await invoke(createMusicHandler({
      json, readBody: async () => ({ action: 'speak' }), music: { ...service, speak: undefined },
    }), 'POST', {});
    ok(noMethod.body.ok === false && noMethod.body.code === 'MUSIC_TTS_UNAVAILABLE', '未接入 speak → MUSIC_TTS_UNAVAILABLE');
    const hint = await invoke(createMusicHandler({ json, readBody: async () => ({ action: 'nope' }), music: service }), 'POST', {});
    ok(/speak/.test(hint.body.hint), '动作提示包含 speak');
  }

  // ── 5d) P54-R14：角色 deep 的 source 解析在宿主侧（不在 /music 路由里猜 wav 路径）──
  {
    const serviceSrc = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/lib/music-service.js', import.meta.url), 'utf8');
    ok(serviceSrc.includes("resolveSource") && serviceSrc.includes("extractWav"), '宿主用 source/audio 模块解析片源并抽 wav');
    ok(serviceSrc.includes('genzai-music-deep-'), '临时 wav 用 genzai-music-deep-* 前缀');
    ok(serviceSrc.includes('MUSIC_DEEP_SOURCE'), '缺 source/未知 kind 有自己的错误码');
    const apiSrc = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/lib/music-api.js', import.meta.url), 'utf8');
    ok(apiSrc.includes('x-music-token') && apiSrc.includes('/deep') && apiSrc.includes('/speak'), '音乐工具接口只认 x-music-token，四动作齐全');
    const { service } = makeService();
    const out = await invoke(createMusicHandler({
      json, readBody: async () => ({ action: 'deep-understand' }), music: service,
    }), 'POST', {});
    ok(out.body.ok === false && out.body.code === 'MUSIC_DEEP_PATH', '/music deep-understand 仍要 wav path，不让角色猜路径');
  }

  // ── 6) 无密钥泄露（GET）──────────────────────────────────────────────────
  {
    const { service } = makeService({
      status: async () => ({
        ok: true,
        config: { keys: { acoustid: { configured: true } } },
        identify: { configured: true, source: 'env', invalid: false },
      }),
    });
    const handler = createMusicHandler({ json, readBody: async () => ({}), music: service });
    const out = await invoke(handler, 'GET');
    const raw = JSON.stringify(out.body);
    ok(!/GENZAI_ACOUSTID_KEY|secret-value|api_key/i.test(raw), 'GET 响应不含 key 引用名/值');
    ok(raw.includes('configured') && raw.includes('true'), 'GET 响应保留已配置布尔');
  }

  // ── 7) 错误体形状 ────────────────────────────────────────────────────────
  {
    const { service } = makeService();
    const handler = createMusicHandler({ json: json, readBody: async () => ({ action: 'nope' }), music: service });
    const out = await invoke(handler, 'POST', {});
    ok(out.body.ok === false && typeof out.body.code === 'string' && typeof out.body.error === 'string' && typeof out.body.hint === 'string', '错误体 {ok:false,code,error,hint} 齐全');
  }
} finally {
  // 纯内存测试，没有临时目录/文件。
}

console.log(`✅ test-music-route: ${passed} 项断言通过`);
