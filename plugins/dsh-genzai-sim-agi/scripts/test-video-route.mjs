#!/usr/bin/env node
/**
 * test-video-route.mjs —— P53-R5：`/video` 路由契约。
 *
 * 两段：
 *   1) 假服务 → 路由语义：GET 形状 / settings / 400 / 409 / 未知动作 / 405 / 错误透传；
 *   2) 真服务（临时 GENZAI_DATA_HOME + 假 execFile/边车）→ 状态聚合形状、
 *      数据根模式/迁移/缓存、无 token、测试动作、边车启停、无密钥。
 * 不连真实边车、不碰真实 data/、不下载模型。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVideoHandler } from '../lib/routes/video.js';
import { createVideoService } from '../lib/video-service.js';
import {
  DEFAULT_VIDEO, normalizeVideoSettings, readVideoConfig, publicVideoConfig, videoEnv,
} from '../lib/video-config.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p53-r5-'));
if (!tmpRoot.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${tmpRoot}`);
const home = path.join(tmpRoot, 'home');
const videoRoot = path.join(tmpRoot, 'video-root');
const pythonHome = path.join(tmpRoot, 'python');
const samplesDir = path.join(tmpRoot, 'samples');
process.env.GENZAI_DATA_HOME = home;
process.env.GENZAI_VIDEO_ROOT = videoRoot;
process.env.GENZAI_PYTHON_HOME = pythonHome;
process.env.GENZAI_FFMPEG = path.join(tmpRoot, 'ffmpeg.exe');

function mkdir(dir) { fs.mkdirSync(dir, { recursive: true }); }
mkdir(path.join(home, 'video', 'shots', 'video'));
mkdir(path.join(home, 'shots', 'video'));
mkdir(path.join(home, 'state'));
mkdir(samplesDir);
mkdir(videoRoot);
fs.writeFileSync(path.join(home, 'video', 'shots', 'video', 'a-board.jpg'), 'a');
fs.writeFileSync(path.join(home, 'video', 'shots', 'video', 'b-board.jpg'), 'bb');
fs.writeFileSync(path.join(home, 'shots', 'video', 'old-board.jpg'), 'o');
fs.writeFileSync(path.join(home, 'video', '.migration.json'), JSON.stringify({
  schemaVersion: 1, migratedAt: '2026-12-05T09:41:30.792Z', manifest: '', copied: 500, skipped: 0, conflicts: 0,
}));
fs.writeFileSync(path.join(tmpRoot, 'ffmpeg.exe'), 'fake');

const SAMPLE = path.join(samplesDir, '4s.wav');
fs.writeFileSync(SAMPLE, 'RIFF0000WAVE');

function makeRes() {
  return { status: 0, body: null, writeHead() {}, end() {} };
}

function makeReq(method = 'POST', body = '{}') {
  return { method, __body: body };
}

function makeHandler(video) {
  const handler = createVideoHandler({
    json: (res, status, body) => { res.status = status; res.body = body; },
    readBody: async (req) => req.__body,
    pluginLog: () => {},
    video,
  });
  return handler;
}

const fakeStatus = {
  ok: true,
  checkedAt: '2026-12-05T10:00:00.000Z',
  config: { enabled: true, asr: { provider: 'auto' }, keys: { asrCloud: { configured: false } } },
  stamps: { unified: 'u1' },
  service: { sidecar: { tokenConfigured: true } },
  models: [],
  data: { mode: 'new' },
  gpu: { used: 1, total: 2 },
  usage: { calls: 0 },
};

// ── 0. 配置归一：默认值 / 非法值 code / 公开配置不返回 key 值 ─────────────
{
  const defaults = normalizeVideoSettings(DEFAULT_VIDEO);
  assert.equal(defaults.ok, true);
  assert.deepEqual(defaults.config.asr, {
    provider: 'auto', cloud: false, language: 'zh', enabled: true, auto: true, autoMaxSec: 1800,
  });
  assert.deepEqual(defaults.config.music, { tags: true, clap: false, acoustid: false, demucs: 'on-demand' });
  assert.deepEqual(defaults.config.sidecar, { port: 8765, idleMinutes: 10 });
  assert.equal(defaults.config.preferNew, true);

  const cases = [
    [{ ...DEFAULT_VIDEO, asr: { provider: 'qwen' } }, 'VIDEO_ASR_PROVIDER'],
    [{ ...DEFAULT_VIDEO, asr: { provider: 'auto', language: 'fr' } }, 'VIDEO_ASR_LANGUAGE'],
    [{ ...DEFAULT_VIDEO, asr: { ...DEFAULT_VIDEO.asr, autoMaxSec: 30 } }, 'VIDEO_ASR_AUTO_MAX'],
    [{ ...DEFAULT_VIDEO, asr: { ...DEFAULT_VIDEO.asr, autoMaxSec: 7201 } }, 'VIDEO_ASR_AUTO_MAX'],
    [{ ...DEFAULT_VIDEO, music: { demucs: 'sometimes' } }, 'VIDEO_DEMUCS_MODE'],
    [{ ...DEFAULT_VIDEO, sidecar: { port: 80, idleMinutes: 10 } }, 'VIDEO_SIDECAR_PORT'],
    [{ ...DEFAULT_VIDEO, sidecar: { port: 8765, idleMinutes: 0 } }, 'VIDEO_SIDECAR_IDLE'],
    [{ ...DEFAULT_VIDEO, sidecar: { port: 8765, idleMinutes: 121 } }, 'VIDEO_SIDECAR_IDLE'],
  ];
  for (const [input, code] of cases) {
    const result = normalizeVideoSettings(input);
    assert.equal(result.ok, false, `${code} 应判非法`);
    assert.equal(result.code, code);
    assert.ok(result.error && result.hint, `${code} 缺 error/hint`);
  }

  const broken = readVideoConfig({ video: { asr: { provider: 'bogus' } } });
  assert.equal(broken.valid, false);
  assert.ok(broken.warnings.length && broken.warnings[0].includes('不合法'));
  assert.equal(broken.config.asr.provider, 'auto', '非法配置应回默认值');

  const publicConfig = publicVideoConfig(DEFAULT_VIDEO, { env: { GENZAI_ASR_KEY: 'super-secret-value', GENZAI_ACOUSTID_KEY: 'another-secret' } });
  assert.equal(publicConfig.keys.asrCloud.configured, true);
  assert.equal(publicConfig.keys.acoustid.configured, true);
  assert.ok(!JSON.stringify(publicConfig).includes('super-secret-value'), '公开配置泄露了 ASR key 值');
  assert.ok(!JSON.stringify(publicConfig).includes('another-secret'), '公开配置泄露了 AcoustID key 值');
  assert.deepEqual(publicConfig.callers, ['bili', 'main']);

  const legacyEnv = videoEnv({ A: '1' }, { ...DEFAULT_VIDEO, preferNew: false });
  assert.equal(legacyEnv.GENZAI_VIDEO_LEGACY, '1');
  assert.equal(videoEnv({ A: '1' }, DEFAULT_VIDEO).GENZAI_VIDEO_LEGACY, undefined, 'preferNew=true 不应强制改环境');
}

// ── 1. 假服务：路由语义 ─────────────────────────────────────────────────
{
  const calls = [];
  const video = {
    status: async (opts) => { calls.push(['status', opts]); return fakeStatus; },
    saveSettings: (settings, baseStamp) => {
      calls.push(['saveSettings', settings, baseStamp]);
      if (settings?.force === 'stale') return { ok: false, status: 409, code: 'CONFIG_STALE', error: '配置已被别处修改', hint: '点重新读取', stamps: { unified: 'u2' } };
      if (settings?.force === 'bad') return { ok: false, status: 400, code: 'VIDEO_SIDECAR_PORT', error: '端口不合法', hint: '1024–65535' };
      return { ok: true, config: { ...fakeStatus.config, ...settings }, stamps: { unified: 'u3' }, hint: '已保存' };
    },
    testAsr: async () => { calls.push(['testAsr']); return { ok: true, ms: 110, chars: 16, text: '测试文本' }; },
    testMusic: async () => ({ ok: true, bpm: 129.2, key: 'F', ms: 1170 }),
    testClap: async () => ({ ok: false, code: 'CLAP_CKPT_MISSING', error: 'CLAP 权重未下载', hint: '按需再下' }),
    testIdentify: async () => ({ ok: false, code: 'ACOUSTID_KEY_MISSING', configured: false, fingerprintChars: 4096, ms: 20 }),
    saveAcoustidKey: (key) => {
      calls.push(['saveAcoustidKey', key]);
      if (String(key || '').length < 8) return { ok: false, code: 'ACOUSTID_KEY_INVALID', error: 'key 形状不对', hint: 'acoustid.org' };
      return { ok: true, configured: true, hint: '已保存' };
    },
    understand: async ({ materials, sourceId, title }) => {
      calls.push(['understand', { chars: String(materials || '').length, sourceId, title }]);
      return { ok: true, note: '听懂了：钢琴与思念。', chars: 12, ms: 5, duplicate: false, model: 'mock' };
    },
    qaRecent: async ({ limit } = {}) => {
      calls.push(['qaRecent', { limit }]);
      return {
        ok: true, total: 2, recent: [
          { key: 'k1', at: Date.UTC(2026, 11, 6), atIso: '2026-12-06T00:00:00.000Z', question: '第3分钟为什么好笑', source: 'BV1', answer: '因为……', citations: ['03:20'], model: 'mock', ms: 12, cached: true },
        ],
      };
    },
    clips: async (args) => {
      calls.push(['clips', args]);
      if (String(args?.source || '').startsWith('BV')) {
        return { ok: false, code: 'CLIPS_SOURCE_LOCAL_ONLY', error: 'B站 源暂不支持直接剪', hint: '先下载到本地再剪' };
      }
      return { ok: true, source: { title: 'a' }, clips: [{ id: 'clip-0123456789', clip: 'clips/clip-0123456789/clip.mp4', cover: 'clips/clip-0123456789/cover.jpg', durationSec: 15, score: 0.8 }], shortFilm: false, note: '', stats: { ms: 12 } };
    },
    listClips: async () => {
      calls.push(['listClips']);
      return {
        ok: true, total: 1, clips: [
          { id: 'clip-0123456789', clip: 'clips/clip-0123456789/clip.mp4', cover: 'clips/clip-0123456789/cover.jpg', durationSec: 15, score: 0.8, time: '00:00–00:15', createdAt: 1 },
        ],
        warnings: [], root: 'clips',
      };
    },
    removeClip: async (id) => {
      calls.push(['removeClip', id]);
      if (!/^clip-[0-9a-f]{10}$/.test(id)) return { ok: false, code: 'CLIPS_NOT_FOUND', error: 'id 不合法', hint: '刷新列表' };
      return { ok: true, id, trash: true, movedTo: `trash/20261206/${id}`, hint: '已移到回收站' };
    },
    startSidecar: async () => ({ ok: true, pid: 42, port: 8765, hint: '已启动' }),
    stopSidecar: async () => ({ ok: true, stopped: true, pid: 42 }),
    leaseRelease: async () => ({ ok: true, released: { kind: 'paint' }, hint: '已释放显存租约' }),
    checkEnv: async () => ({ ok: true, install: { ok: true }, hint: '核心就绪' }),
  };
  const handler = makeHandler(video);

  const res = makeRes();
  await handler(makeReq('GET'), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.service.sidecar.tokenConfigured, true);
  assert.equal(calls[0][1].force, false);

  const resRefresh = makeRes();
  await handler(makeReq('GET'), resRefresh, { searchParams: new URLSearchParams('refresh=1') });
  assert.equal(calls[1][1].force, true);

  const resSave = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'settings', settings: { asr: { provider: 'local-qwen' } }, baseStamp: { unified: 'u1' } })), resSave);
  assert.equal(resSave.status, 200);
  assert.equal(resSave.body.ok, true);
  assert.equal(resSave.body.hint, '已保存');
  const saveCall = calls.find((call) => call[0] === 'saveSettings');
  assert.deepEqual(saveCall[2], { unified: 'u1' });

  const resStale = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'settings', settings: { force: 'stale' } })), resStale);
  assert.equal(resStale.status, 409);
  assert.equal(resStale.body.code, 'CONFIG_STALE');
  assert.ok(resStale.body.stamps);

  const resBad = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'settings', settings: { force: 'bad' } })), resBad);
  assert.equal(resBad.status, 400);
  assert.equal(resBad.body.code, 'VIDEO_SIDECAR_PORT');

  const resAsr = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'test-asr' })), resAsr);
  assert.equal(resAsr.status, 200);
  assert.equal(resAsr.body.text, '测试文本');

  const resClap = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'test-clap' })), resClap);
  assert.equal(resClap.body.ok, false);
  assert.equal(resClap.body.code, 'CLAP_CKPT_MISSING');
  assert.ok(resClap.body.hint);

  const resIdentify = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'test-identify' })), resIdentify);
  assert.equal(resIdentify.body.code, 'ACOUSTID_KEY_MISSING');
  assert.equal(resIdentify.body.fingerprintChars, 4096);

  const secretKey = 'superSecretAcoustidKey';
  const resKey = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'acoustid-key', key: secretKey })), resKey);
  assert.equal(resKey.body.ok, true);
  assert.equal(resKey.body.configured, true);
  assert.ok(!JSON.stringify(resKey.body).includes(secretKey), '保存 key 的响应回显了 key 值');
  assert.deepEqual(calls.find((call) => call[0] === 'saveAcoustidKey')?.[1], secretKey, 'key 应原样交给服务');

  const resKeyBad = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'acoustid-key', key: 'short' })), resKeyBad);
  assert.equal(resKeyBad.body.ok, false);
  assert.equal(resKeyBad.body.code, 'ACOUSTID_KEY_INVALID');

  const materialsText = '【标题】《测试》\n【歌词】一句';
  const resUnderstand = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'understand', materials: materialsText, sourceId: 'BV1', title: '测试' })), resUnderstand);
  assert.equal(resUnderstand.status, 200);
  assert.equal(resUnderstand.body.ok, true);
  assert.equal(resUnderstand.body.note, '听懂了：钢琴与思念。');
  assert.ok(!JSON.stringify(resUnderstand.body).includes(materialsText), 'understand 响应回显了材料全文');
  const understandCall = calls.find((call) => call[0] === 'understand');
  assert.deepEqual(understandCall?.[1], { chars: materialsText.length, sourceId: 'BV1', title: '测试' });

  // P54-R7：最近问答 / 高光列表 / 生成 / 删除
  const resQaRecent = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'qa-recent' })), resQaRecent);
  assert.equal(resQaRecent.status, 200);
  assert.equal(resQaRecent.body.ok, true);
  assert.equal(resQaRecent.body.total, 2);
  assert.equal(resQaRecent.body.recent[0].question, '第3分钟为什么好笑');
  assert.deepEqual(calls.find((call) => call[0] === 'qaRecent')?.[1], { limit: 5 });

  const resQaRecentBad = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'qa-recent', limit: 0 })), resQaRecentBad);
  assert.equal(resQaRecentBad.status, 400);
  assert.equal(resQaRecentBad.body.code, 'VIDEO_QA_LIMIT');

  const resClips = makeRes();
  await handler(makeReq('POST', JSON.stringify({
    action: 'clips', source: 'a.mp4', count: 2, minSec: 10, maxSec: 20,
  })), resClips);
  assert.equal(resClips.status, 200);
  assert.equal(resClips.body.ok, true);
  assert.equal(resClips.body.clips[0].id, 'clip-0123456789');
  const clipCall = calls.find((call) => call[0] === 'clips')?.[1];
  assert.equal(clipCall.source, 'a.mp4');
  assert.equal(clipCall.count, 2);
  assert.equal(clipCall.minSec, 10);
  assert.equal(clipCall.maxSec, 20);

  const resClipsBili = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'clips', source: 'BV1YheXzrEAw' })), resClipsBili);
  assert.equal(resClipsBili.status, 200);
  assert.equal(resClipsBili.body.ok, false);
  assert.equal(resClipsBili.body.code, 'CLIPS_SOURCE_LOCAL_ONLY');
  assert.ok(resClipsBili.body.hint.includes('下载'));

  const resClipsNoSource = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'clips' })), resClipsNoSource);
  assert.equal(resClipsNoSource.status, 400);
  assert.equal(resClipsNoSource.body.code, 'CLIPS_SOURCE');

  const resClipsBadOptions = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'clips', source: 'a.mp4', count: 99 })), resClipsBadOptions);
  assert.equal(resClipsBadOptions.status, 400);
  assert.equal(resClipsBadOptions.body.code, 'CLIPS_OPTIONS');

  const resClipsList = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'clips-list' })), resClipsList);
  assert.equal(resClipsList.status, 200);
  assert.equal(resClipsList.body.total, 1);
  assert.equal(resClipsList.body.clips[0].clip, 'clips/clip-0123456789/clip.mp4');

  const resClipsRemove = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'clips-remove', id: 'clip-0123456789' })), resClipsRemove);
  assert.equal(resClipsRemove.status, 200);
  assert.equal(resClipsRemove.body.trash, true);
  assert.equal(resClipsRemove.body.movedTo, 'trash/20261206/clip-0123456789');

  const resClipsRemoveBad = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'clips-remove', id: '../../x' })), resClipsRemoveBad);
  assert.equal(resClipsRemoveBad.status, 400);
  assert.equal(resClipsRemoveBad.body.code, 'CLIPS_NOT_FOUND');

  for (const action of ['test-music', 'start-sidecar', 'stop-sidecar', 'lease-release', 'check-env']) {
    const target = makeRes();
    await handler(makeReq('POST', JSON.stringify({ action })), target);
    assert.equal(target.status, 200, `${action} 应回 200`);
  }

  const resUnknown = makeRes();
  await handler(makeReq('POST', JSON.stringify({ action: 'nope' })), resUnknown);
  assert.equal(resUnknown.status, 400);
  assert.equal(resUnknown.body.code, 'VIDEO_ACTION');

  const resEmpty = makeRes();
  await handler(makeReq('POST', JSON.stringify({})), resEmpty);
  assert.equal(resEmpty.status, 400);
  assert.equal(resEmpty.body.code, 'VIDEO_ACTION');

  const resBadJson = makeRes();
  await handler(makeReq('POST', 'not-json'), resBadJson);
  assert.equal(resBadJson.status, 400);
  assert.equal(resBadJson.body.code, 'VIDEO_BODY');

  const resMethod = makeRes();
  await handler(makeReq('PUT', '{}'), resMethod);
  assert.equal(resMethod.status, 405);
  assert.equal(resMethod.body.code, 'VIDEO_METHOD');
}

// ── 2. 真服务：聚合 / 无 token / 设置 / 动作 ────────────────────────────
const installItems = [
  { id: 'python', ok: true, path: path.join(pythonHome, 'python.exe'), version: '3.12.10' },
  { id: 'venv', ok: true, path: path.join(videoRoot, 'venv', 'Scripts', 'python.exe'), version: '3.12.10' },
  { id: 'packages', ok: true, packages: { torch: { ok: true, version: '2.15.0+cpu' }, librosa: { ok: true, version: '1.0.1' }, laion_clap: { ok: true, version: 'ok' } } },
  { id: 'clap_ckpt', ok: false, optional: true, path: path.join(videoRoot, 'models', 'clap', '630k-audioset-best.pt') },
];
const execFileCalls = [];
const execFile = (file, args, opts, cb) => {
  execFileCalls.push({ file, args });
  const name = String(file).toLowerCase();
  if (name.endsWith('ffmpeg.exe') || name.endsWith('ffmpeg')) return cb(null, 'ffmpeg version 7.1-full_build Copyright', '');
  if (name.includes('nvidia-smi')) return cb(null, '1234, 8151\n', '');
  if (args.includes('--check')) return cb(null, JSON.stringify({ ok: true, root: videoRoot, pythonHome, required: ['python', 'venv', 'packages'], failed: [], items: installItems }), '');
  return cb(null, '{}', '');
};

const sidecarHealthBody = {
  pid: 4242, uptimeSec: 12,
  asr: { provider: 'qwen', model: 'Qwen3-ASR-0.6B', ready: true, warming: false, error: '' },
  music: { librosa: true, clap: false, clapCheckpoint: false },
  demucs: { ready: true }, gpu: { used: 0 },
};
const posted = [];
const sidecar = {
  localStatus: () => ({ pid: 4242, alive: true, tokenConfigured: true }),
  health: async () => ({ ok: true, status: 200, body: sidecarHealthBody }),
  post: async (pathname, body) => {
    posted.push({ pathname, body });
    assert.ok(fs.existsSync(body.wav_path), `样片没落盘：${body.wav_path}`);
    if (pathname === '/asr') return { ok: true, text: '转写文本', lang: 'zh', provider: 'qwen3-asr-0.6b-bf16', ms: 888 };
    if (pathname === '/music/tags') return { ok: true, bpm: 129.2, key: 'F', loudness: -17.8, voice: 0.5, duration: 70, ms: 1170 };
    if (pathname === '/music/clap') return { ok: false, status: 503, code: 'CLAP_CKPT_MISSING', error: 'CLAP 权重未下载（1.86GB，按需）', hint: '运行 install-video-env.mjs --with-clap-model' };
    return { ok: false, code: 'NOT_FOUND' };
  },
  start: async () => ({ ok: true, pid: 4242, port: 8765, already: false, health: { ok: true } }),
  stop: async () => ({ ok: true, stopped: true, pid: 4242 }),
};

// R9：识曲三件套 mock（真跑 fpcalc/AcoustID 留给 CLI 验证；这里只测宿主接线与不回显 key）。
const identifyState = { configured: false };
const identifyApi = {
  fingerprint: () => ({ ok: true, duration: 70, fingerprint: 'FP-DATA-123', chars: 11, ms: 12 }),
  acoustidKeyStatus: () => ({ configured: identifyState.configured, source: identifyState.configured ? 'file' : '', invalid: false }),
  lookupAcoustId: async () => ({ ok: true, matches: [{ score: 0.9, title: '测试歌', artist: '测试人' }], cached: false, ms: 5 }),
  writeAcoustIdKey: (key) => {
    if (String(key || '').length < 8) return { ok: false, code: 'ACOUSTID_KEY_INVALID', error: 'key 形状不对', hint: 'acoustid.org' };
    identifyState.configured = true;
    return { ok: true };
  },
};

let unified = {
  video: {
    enabled: true, preferNew: true,
    asr: { provider: 'auto', cloud: false, language: 'zh' },
    music: { tags: true, clap: false, acoustid: false, demucs: 'on-demand' },
    gpu: { lease: true },
    sidecar: { port: 8765, idleMinutes: 10 },
  },
  localText: { baseUrl: 'http://127.0.0.1:11434' },
};
// P53-R11：共享显存租约/ollama 观测都用假实例，不写真实 state、不连 11434。
const leaseState = {
  enabled: true,
  holder: {
    id: 'lease-page-1', kind: 'paint', priority: 2, pid: 4321,
    at: Date.now() - 1000, ttlMs: 300000, untilMs: Date.now() + 299000, estMB: 4096, note: '测试租约',
  },
  waiting: 1,
  waitTime: 1200,
  lastOom: { at: Date.now() - 5000, kind: 'paint', message: 'CUDA out of memory（测试）' },
};
const gpuLease = {
  status: async () => ({
    ok: true,
    enabled: leaseState.enabled,
    available: Boolean(leaseState.holder),
    holder: leaseState.holder,
    kind: leaseState.holder?.kind || '',
    untilMs: leaseState.holder?.untilMs || 0,
    waiting: leaseState.waiting,
    waitTime: leaseState.waitTime,
    lastOom: leaseState.lastOom,
  }),
  releaseCurrent: async () => {
    const released = leaseState.holder;
    leaseState.holder = null;
    leaseState.waiting = 0;
    return { ok: true, released };
  },
};
const ollamaFetch = async (url) => {
  const u = String(url);
  if (u.endsWith('/api/version')) return { ok: true, json: async () => ({ version: '0.40.20-rc1' }) };
  if (u.endsWith('/api/ps')) return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:7b-instruct', size_vram: 4.7 * 1024 ** 3, expires_at: '2026-12-05T12:00:00Z' }] }) };
  throw new Error(`unexpected ${u}`);
};
let stale = false;
const saves = [];
const service = createVideoService({
  stateDir: path.join(home, 'state'),
  QQBOT_ROOT: path.resolve(import.meta.dirname, '..', '..', '..'),
  unifiedFile: path.join(home, 'config.json'),
  readUnified: () => ({ config: unified }),
  saveUnified: (incoming, opts) => { saves.push({ incoming, opts }); unified = { ...unified, ...incoming }; return { ok: true }; },
  fileStamp: () => 'stamp-1',
  isStale: () => stale,
  pluginLog: () => {},
  execFile,
  fetchImpl: ollamaFetch,
  sidecar,
  identifyApi,
  gpuLease,
  modelComplete: {
    complete: async ({ system, user, maxTokens, task }) => {
      assert.ok(String(system).includes('只引用') && String(system).includes('500 字'), '理解 system 约束不对');
      assert.equal(task, 'videoMusic');
      assert.equal(maxTokens, 900);
      assert.ok(String(user).includes('【标题】'), '理解 user 没有材料');
      return '听懂了：这是一首关于思念的歌。';
    },
    available: () => true,
    resolveModel: () => ({ provider: 'mock', model: 'mock-model' }),
  },
  samplesDir,
  now: () => Date.now(),
});

// 先等一次环境体检落地，再取状态（首屏是 pending + 后台跑，这里是测试同步）。
// P54-R7：在临时数据根里放问答记录 / 片库 / 高光，验证 GET /video 的只读摘要。
const fixedNow = Date.UTC(2026, 11, 6, 4, 0, 0);
mkdir(path.join(home, 'video', 'qa'));
fs.writeFileSync(path.join(home, 'video', 'qa', 'answers.json'), JSON.stringify({
  version: 1,
  entries: {
    aaa: { at: fixedNow - 60_000, question: '第3分钟为什么好笑', source: 'BV1', answer: '因为', citations: ['03:20'], model: 'mock', ms: 10 },
    bbb: {
      at: fixedNow, question: '两版有什么区别', source: 'a.mp4', answer: '很长的答案'.repeat(60),
      citations: ['00:01', '01:02'], model: 'mock2', ms: 20,
    },
  },
}));
mkdir(path.join(home, 'video', 'clips', 'clip-abcdef0123'));
fs.writeFileSync(path.join(home, 'video', 'clips', 'clip-abcdef0123', 'clip.mp4'), 'clip');
fs.writeFileSync(path.join(home, 'video', 'clips', 'clip-abcdef0123', 'cover.jpg'), 'cover');
fs.writeFileSync(path.join(home, 'video', 'clips', 'clip-abcdef0123', 'meta.json'), JSON.stringify({
  version: 1, id: 'clip-abcdef0123',
  source: { kind: 'local', file: 'videos/a.mp4', title: '测试片' },
  startSec: 0, endSec: 15, durationSec: 15, score: 0.8,
  reasons: { energy: 0.9, scene: 0.5, line: 0.2, hitLines: ['哈哈'] },
  width: 1280, height: 720, sizeBytes: 4, createdAt: fixedNow, shortFilm: false,
  clip: path.join(home, 'video', 'clips', 'clip-abcdef0123', 'clip.mp4'),
  cover: path.join(home, 'video', 'clips', 'clip-abcdef0123', 'cover.jpg'),
}));
fs.writeFileSync(path.join(home, 'video', 'library.json'), JSON.stringify({
  version: 1, updatedAt: new Date(fixedNow).toISOString(),
  items: [{
    id: 'lib-l-aaaaaaaaaa', kind: 'local', file: 'videos/a.mp4', bvid: '', title: '测试片',
    durationSec: 30, sizeBytes: 2, tags: ['AI歌'], collections: [], note: '', cover: '',
    addedAt: fixedNow, lastOpenedAt: 0, missingAt: 0,
  }],
  collections: [], scans: { lastAt: fixedNow, found: 1, added: 1 },
}));

await service._internal.runInstallCheck({ force: true });
const status = await service.status({ force: true });
assert.equal(status.ok, true);
assert.equal(status.config.asr.provider, 'auto');
assert.equal(status.config.asr.auto, true, '默认无字幕自动听');
assert.equal(status.config.asr.autoMaxSec, 1800);
assert.equal(status.cloudUsage.calls, 0, '云端记账初始为 0');
assert.equal(status.cloudUsage.cnyLabel, '¥0.0000');
assert.equal(status.config.keys.asrCloud.configured, false);
assert.equal(status.config.keys.acoustid.configured, false);
assert.equal(status.music.tags, true);
assert.equal(status.music.librosa, true, 'install 体检的 librosa 应进音乐状态');
assert.equal(status.music.clapCheckpoint, false);
assert.equal(status.music.acoustidKey.configured, false);
assert.equal(status.music.audioOut, 'fingerprint-only', '识曲只传指纹');
assert.deepEqual(status.music.notes, [], '初始没有音乐笔记');
assert.equal(status.music.understand.available, true, '理解可用性应来自 modelComplete');
assert.equal(status.data.mode, 'new');
assert.equal(status.data.migration.present, true);
assert.equal(status.data.cache.files, 2);
assert.equal(status.data.cache.legacyFiles, 1);
assert.equal(status.data.cache.totalFiles, 3);
assert.equal(status.service.ffmpeg.ok, true);
assert.equal(status.service.ffmpeg.version.startsWith('7.1'), true);
assert.equal(status.service.python.ok, true);
assert.equal(status.service.python.version, '3.12.10');
assert.equal(status.service.sidecar.running, true);
assert.equal(status.service.sidecar.tokenConfigured, true);
assert.equal(status.service.sidecar.ready, true);
assert.equal(status.service.install.ok, true);
assert.equal(status.service.install.pending, false);
assert.equal(status.gpu.used, 1234);
assert.equal(status.gpu.total, 8151);
assert.equal(status.gpu.lease.enabled, true);
assert.equal(status.gpu.lease.available, true, '有租约时页面可见');
assert.equal(status.gpu.lease.holder, 'paint');
assert.equal(status.gpu.lease.kind, 'paint');
assert.ok(status.gpu.lease.untilMs > Date.now(), '租约到期时间');
assert.equal(status.gpu.lease.waitTime, 1200);
assert.equal(status.gpu.lease.waiting, 1);
assert.equal(status.gpu.ollama.running, true);
assert.equal(status.gpu.ollama.loaded.length, 1);
assert.equal(status.gpu.ollama.loaded[0].id, 'qwen2.5:7b-instruct');
assert.ok(status.gpu.lastOom?.message.includes('out of memory'), 'lastOom 进状态');
assert.equal(status.usage.calls, 0);
assert.ok(Array.isArray(status.models) && status.models.length >= 10, '模型清单不完整');
assert.ok(status.service.paths.modelsRoot.endsWith(path.join('video-root', 'models')), '模型根不对');

// P54-R7：GET /video 只读摘要（qa / library / clips）。
assert.equal(status.qa.n, 2, 'qa.n 应等于答案条数');
assert.equal(status.qa.recent.length, 2, 'qa.recent 最近 5 条');
assert.equal(status.qa.recent[0].question, '两版有什么区别', 'qa.recent 按时间倒序');
assert.ok(status.qa.recent[0].answer.length <= 201 && status.qa.recent[0].answer.endsWith('…'), 'qa 答案只留前 200 字');
assert.equal(status.qa.lastAt, new Date(fixedNow).toISOString(), 'qa.lastAt');
assert.equal(status.library.total, 1, 'library.total');
assert.equal(status.library.missing, 0, 'library.missing');
assert.equal(status.library.scans.lastAt, fixedNow, 'library.scans.lastAt');
assert.equal(status.clips.n, 1, 'clips.n');
assert.equal(status.clips.lastAt, new Date(fixedNow).toISOString(), 'clips.lastAt');
assert.ok(!JSON.stringify(status.clips).includes(home), 'clips 摘要不应出现内部绝对路径');

// P54-R7：服务薄封装（相对媒体路径 / 回收站 / B站 本地优先）。
const recent = service.qaRecent({ limit: 1 });
assert.equal(recent.ok, true);
assert.equal(recent.total, 2);
assert.equal(recent.recent.length, 1);
const clipList = service.listClips();
assert.equal(clipList.ok, true);
assert.equal(clipList.total, 1);
assert.equal(clipList.clips[0].clip, 'clips/clip-abcdef0123/clip.mp4', '高光 clip 只回相对路径');
assert.equal(clipList.clips[0].cover, 'clips/clip-abcdef0123/cover.jpg', '高光 cover 只回相对路径');
const noSource = await service.clips({});
assert.equal(noSource.ok, false);
assert.equal(noSource.code, 'CLIPS_SOURCE');
const biliClips = await service.clips({ source: 'BV1YheXzrEAw' });
assert.equal(biliClips.ok, false);
assert.equal(biliClips.code, 'CLIPS_SOURCE_LOCAL_ONLY');
assert.ok(biliClips.hint.includes('下载'), 'B站 剪辑 hint 应提示先下载');
const removed = service.removeClip('clip-abcdef0123');
assert.equal(removed.ok, true);
assert.equal(removed.trash, true);
assert.ok(removed.movedTo.startsWith('trash/'), 'removeClip 只回回收站相对路径');
assert.ok(fs.existsSync(path.join(home, 'video', 'trash')), 'removeClip 真的移到回收站');
const clipListAfter = service.listClips();
assert.equal(clipListAfter.total, 0, '删除后高光列表为空');

// 无 token/key：64 位 hex、token 字段、密钥引用名的值都不该出现。
const serialized = JSON.stringify(status);
assert.ok(!/[0-9a-f]{64}/i.test(serialized), '状态里出现疑似 64 位 token');
assert.ok(!Object.prototype.hasOwnProperty.call(status.service.sidecar, 'token'), 'sidecar 状态不应带 token 字段');
assert.ok(!serialized.includes('Authorization') && !serialized.includes('Bearer '), '状态里出现 Authorization 头');

// 设置：非法端口 400；冲突 409；正常写入只带 video。
const badPort = service.saveSettings({ sidecar: { port: 70000 } }, null);
assert.equal(badPort.status, 400);
assert.equal(badPort.code, 'VIDEO_SIDECAR_PORT');
stale = true;
const conflict = service.saveSettings({ asr: { provider: 'local-qwen' } }, { unified: 'old' });
assert.equal(conflict.status, 409);
assert.equal(conflict.code, 'CONFIG_STALE');
stale = false;
const saved = service.saveSettings({ asr: { provider: 'local-qwen' }, sidecar: { port: 8877, idleMinutes: 20 } }, { unified: 'stamp-1' });
assert.equal(saved.ok, true);
assert.equal(saves.length, 1);
assert.equal(saves[0].incoming.video.asr.provider, 'local-qwen');
assert.equal(saves[0].incoming.video.sidecar.port, 8877);
assert.equal(Object.keys(saves[0].incoming).length, 1, '设置只应写 video 键');

// 测试动作：真跑假边车；样片复制到视频根 tmp 且用完清掉。
const asr = await service.testAsr();
assert.equal(asr.ok, true);
assert.equal(asr.text, '转写文本');
assert.equal(asr.ms >= 0, true);
const stagedAsr = posted.find((item) => item.pathname === '/asr')?.body.wav_path || '';
assert.ok(stagedAsr.startsWith(path.join(videoRoot, 'tmp')), '样片没有落到视频根 tmp');
assert.equal(fs.existsSync(stagedAsr), false, '测试后临时样片没清掉');
const music = await service.testMusic();
assert.equal(music.ok, true);
assert.equal(music.bpm, 129.2);
const clap = await service.testClap();
assert.equal(clap.ok, false);
assert.equal(clap.code, 'CLAP_CKPT_MISSING');
assert.ok(clap.hint.includes('install-video-env'));

// R9：识曲——没 key 也先出指纹；保存 key 后能匹配；响应不回显值。
const identifyNoKey = await service.testIdentify();
assert.equal(identifyNoKey.ok, false);
assert.equal(identifyNoKey.code, 'ACOUSTID_KEY_MISSING');
assert.equal(identifyNoKey.fingerprintChars, 11);
assert.equal(identifyNoKey.configured, false);
const badKey = service.saveAcoustidKey('short');
assert.equal(badKey.ok, false);
assert.equal(badKey.code, 'ACOUSTID_KEY_INVALID');
const savedKey = service.saveAcoustidKey('goodKey12345');
assert.equal(savedKey.ok, true);
assert.equal(savedKey.configured, true);
assert.ok(!JSON.stringify(savedKey).includes('goodKey12345'), '保存结果回显了 key');
const identifyMatch = await service.testIdentify();
assert.equal(identifyMatch.ok, true);
assert.equal(identifyMatch.matches[0].title, '测试歌');

// R10：材料 → 理解 → notes；同材料去重；响应不回材料全文。
const MATERIALS = '【标题】《测试》\n【歌词 · 来源：bili-ai-zh】\n一句';
const understood = await service.understand({ materials: MATERIALS, sourceId: 'BV1', title: '测试' });
assert.equal(understood.ok, true);
assert.ok(understood.note.includes('听懂了') && understood.chars <= 500);
assert.equal(understood.duplicate, false);
const understoodAgain = await service.understand({ materials: MATERIALS, sourceId: 'BV1', title: '测试' });
assert.equal(understoodAgain.duplicate, true, '同源同材料应去重');
const statusWithNote = await service.status({ force: true });
assert.equal(statusWithNote.music.notes.length, 1, '状态应带最近 1 条笔记');
assert.ok(!JSON.stringify(statusWithNote.music.notes).includes('【歌词'), '状态里没有材料原文');
const noMaterials = await service.understand({});
assert.equal(noMaterials.code, 'UNDERSTAND_NO_MATERIALS');
const tooLong = await service.understand({ materials: 'x'.repeat(8001) });
assert.equal(tooLong.code, 'UNDERSTAND_TOO_LONG');
const statusWithKey = await service.status({ force: true });
assert.equal(statusWithKey.config.keys.acoustid.configured, true, '文件 seam 的 key 应显示已配置');
assert.ok(!JSON.stringify(statusWithKey).includes('FP-DATA-123'), '状态里不应出现指纹');
assert.ok(!JSON.stringify(statusWithKey).includes('goodKey12345'), '状态里不应出现 key');

const started = await service.startSidecar();
assert.equal(started.ok, true);
assert.equal(started.pid, 4242);
const stopped = await service.stopSidecar();
assert.equal(stopped.ok, true);
const lease = await service.leaseRelease();
assert.equal(lease.ok, true);
assert.equal(lease.released.kind, 'paint');
assert.ok(lease.hint.includes('释放'));
const statusAfterLease = await service.status({ force: true });
assert.equal(statusAfterLease.gpu.lease.available, false, '释放后页面不再显示租约');

// 真服务 + 路由：GET 形状 / 无 token / settings 409。
const handler = makeHandler(service);
const resGet = makeRes();
await handler(makeReq('GET'), resGet);
assert.equal(resGet.status, 200);
assert.equal(resGet.body.ok, true);
assert.ok(resGet.body.service && resGet.body.data && Array.isArray(resGet.body.models));
assert.ok(!/[0-9a-f]{64}/i.test(JSON.stringify(resGet.body)), 'GET /video 响应里出现疑似 token');

const resSet = makeRes();
await handler(makeReq('POST', JSON.stringify({ action: 'settings', settings: { sidecar: { idleMinutes: 5 } }, baseStamp: { unified: 'stamp-1' } })), resSet);
assert.equal(resSet.status, 200);
assert.equal(resSet.body.ok, true);
assert.equal(resSet.body.config.sidecar.idleMinutes, 5);

const resUnderstand = makeRes();
await handler(makeReq('POST', JSON.stringify({ action: 'understand', materials: MATERIALS, sourceId: 'BV2', title: '测试二' })), resUnderstand);
assert.equal(resUnderstand.status, 200);
assert.equal(resUnderstand.body.ok, true);
assert.ok(!JSON.stringify(resUnderstand.body).includes('【歌词'), 'GET/POST /video 不应回材料全文');
const resUnderstandEmpty = makeRes();
await handler(makeReq('POST', JSON.stringify({ action: 'understand' })), resUnderstandEmpty);
assert.equal(resUnderstandEmpty.body.code, 'UNDERSTAND_NO_MATERIALS');

// 清理（打印 + 断言 + LiteralPath 等价：只用绝对路径常量）。
console.log(`将删除临时目录：${tmpRoot}`);
fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log('✅ test-video-route 通过');
