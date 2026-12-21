#!/usr/bin/env node
/**
 * 标签：gate（mock voice-tts/HTTP；不起 TTS 服务、不联网、不碰真实 data/）
 *
 * P54-R11：TTS 联动（`/music speak` + `/music/media`）。
 * 钉住：默认关 / 空笔记 / 截断 maxChars / 内容寻址缓存字段 / TTS 服务不可用错误码；
 *       媒体根守门只开音乐根 tts/（拒绝 ../、绝对路径、非 tts、非 wav）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMusicService } from '../plugins/dsh-genzai-sim-agi/lib/music-service.js';
import { createMusicHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/music.js';
import {
  resolveMusicMediaPath, createMusicMediaHandler,
} from '../plugins/dsh-genzai-sim-agi/lib/routes/music-media.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-music-speak-'));
if (!TMP.startsWith(path.join(os.tmpdir(), 'genzai-music-speak-'))) throw new Error(`临时目录越界：${TMP}`);
const HOME = path.join(TMP, 'data');
process.env.GENZAI_DATA_HOME = HOME;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const MUSIC = path.join(HOME, 'music');
fs.mkdirSync(path.join(MUSIC, 'tags'), { recursive: true });
fs.mkdirSync(path.join(MUSIC, 'tts'), { recursive: true });
fs.writeFileSync(path.join(MUSIC, 'notes.jsonl'), `${JSON.stringify({ at: '2026-12-06T03:00:00.000Z', sourceId: 'BV1speak', title: '一首歌', note: '这是一条会被念出来的音乐笔记，长度超过十个字。', model: 'm' })}\n`);

function writeConfig(tts, extra = {}) {
  const file = path.join(HOME, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ music: { enabled: true, tts, ...extra } }, null, 2));
  return file;
}

function wavStub(file) {
  const data = Buffer.alloc(2000);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(24000, 24); header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}

const defaultConfig = writeConfig({ enabled: true, maxChars: 10 });
const ttsCalls = [];
const ttsApi = {
  DEFAULT_BASE_URL: 'http://127.0.0.1:8765',
  synthesizeToFile: async (opts) => {
    ttsCalls.push(opts);
    fs.mkdirSync(opts.outDir, { recursive: true });
    const file = path.join(opts.outDir, `${ttsCalls.length}abc.wav`);
    wavStub(file);
    return { path: file, durationMs: 1234, cached: ttsCalls.length > 1 };
  },
};
const videoFake = {
  sharedStatus: async () => ({ paths: { videoRoot: path.join(TMP, 'video-root') }, models: [], install: {}, sidecar: {}, gpu: {} }),
  testMusic: async () => ({ ok: true }), testIdentify: async () => ({ ok: true }), testClap: async () => ({ ok: true }),
};
function makeService({ ttsFile = defaultConfig, tts = ttsApi } = {}) {
  return createMusicService({
    readUnified: () => ({ config: JSON.parse(fs.readFileSync(ttsFile, 'utf8')) }),
    saveUnified: () => ({ ok: true }), fileStamp: () => 's', isStale: () => false,
    video: videoFake, ttsApi: tts,
    now: () => Date.parse('2026-12-06T04:00:00Z'),
  });
}

try {
  // ── 1) 状态：stream/tts 只读 ────────────────────────────────────────────
  {
    const svc = makeService();
    const st = await svc.status({ force: true });
    ok(st.tts.enabled === true && st.tts.maxChars === 10 && st.tts.configured === true, 'status.tts 开关/上限');
    ok(st.tts.dir === path.join(MUSIC, 'tts') && typeof st.tts.files === 'number', 'status.tts 目录/文件数');
    ok(st.stream && st.stream.installed === false && typeof st.stream.model === 'string', 'status.stream 只读（未装也中性）');
    ok(st.stream.note.includes('--streaming'), 'stream 未装提示安装命令');
  }

  // ── 2) speak：默认关 / 空笔记 / 截断 / 成功 ─────────────────────────────
  {
    const offFile = writeConfig({ enabled: false, maxChars: 10 });
    const off = makeService({ ttsFile: offFile });
    const before = ttsCalls.length;
    const r = await off.speak({ text: 'hi' });
    ok(r.ok === false && r.code === 'MUSIC_TTS_OFF', '默认关 → MUSIC_TTS_OFF');
    ok(ttsCalls.length === before, '关着不调 TTS');
    writeConfig({ enabled: true, maxChars: 10 });

    const emptyHome = path.join(TMP, 'empty-data');
    fs.mkdirSync(path.join(emptyHome, 'music'), { recursive: true });
    const emptyFile = path.join(emptyHome, 'config.json');
    fs.writeFileSync(emptyFile, JSON.stringify({ music: { tts: { enabled: true } } }));
    const prevHome = process.env.GENZAI_DATA_HOME;
    process.env.GENZAI_DATA_HOME = emptyHome;
    try {
      const empty = createMusicService({
        readUnified: () => ({ config: JSON.parse(fs.readFileSync(emptyFile, 'utf8')) }),
        saveUnified: () => ({ ok: true }), fileStamp: () => 's', isStale: () => false,
        video: videoFake, ttsApi,
      });
      const r2 = await empty.speak({});
      ok(r2.ok === false && r2.code === 'MUSIC_SPEAK_EMPTY', '没有笔记 → MUSIC_SPEAK_EMPTY');
    } finally {
      if (prevHome === undefined) delete process.env.GENZAI_DATA_HOME;
      else process.env.GENZAI_DATA_HOME = prevHome;
    }

    const svc = makeService();
    const r3 = await svc.speak({});
    ok(r3.ok === true && r3.chars === 10 && r3.truncated === true, '最近一条笔记按 maxChars=10 截断');
    ok(ttsCalls[ttsCalls.length - 1].text.length === 10, '交给 TTS 的文字已截断');
    ok(ttsCalls[ttsCalls.length - 1].outDir === path.join(MUSIC, 'tts'), 'TTS 输出到音乐根 tts/');
    ok(r3.file.startsWith('tts/') && r3.url.startsWith('/music/media?path=tts%2F'), '返回相对 file + 媒体 URL');
    ok(r3.durationMs === 1234 && r3.sourceId === 'BV1speak', '时长/sourceId 透传');
  }

  // ── 3) speak：TTS 服务不可用 ────────────────────────────────────────────
  {
    const svc = makeService({
      tts: { DEFAULT_BASE_URL: 'http://127.0.0.1:8765', synthesizeToFile: async () => { throw new Error('TTS 服务没起来（voxd 是否在运行？）'); } },
    });
    const r = await svc.speak({ text: '你好' });
    ok(r.ok === false && r.code === 'MUSIC_TTS_DOWN', 'TTS 不可用 → MUSIC_TTS_DOWN');
    ok(/语音页/.test(r.hint), 'hint 指到语音页');
  }

  // ── 4) 媒体根守门 ───────────────────────────────────────────────────────
  {
    const good = path.join(MUSIC, 'tts', 'good.wav');
    wavStub(good);
    const okPath = resolveMusicMediaPath({ musicRootDir: MUSIC, rawPath: 'tts/good.wav' });
    ok(okPath.ok === true && okPath.mime === 'audio/wav' && okPath.file === good, '接受 tts/good.wav');
    ok(resolveMusicMediaPath({ musicRootDir: MUSIC, rawPath: '../config.json' }).code === 'MUSIC_MEDIA_TRAVERSAL', '拒绝 ..');
    ok(resolveMusicMediaPath({ musicRootDir: MUSIC, rawPath: 'D:/x.wav' }).code === 'MUSIC_MEDIA_ABSOLUTE', '拒绝绝对路径');
    ok(resolveMusicMediaPath({ musicRootDir: MUSIC, rawPath: 'notes.jsonl' }).code === 'MUSIC_MEDIA_OUTSIDE', '拒绝非 tts 目录');
    ok(resolveMusicMediaPath({ musicRootDir: MUSIC, rawPath: 'tts/x.mp3' }).code === 'MUSIC_MEDIA_TYPE', '拒绝非 wav');
    ok(resolveMusicMediaPath({ musicRootDir: MUSIC, rawPath: 'tts/nope.wav' }).code === 'MUSIC_MEDIA_NOT_FOUND', '不存在 → 404');
    ok(resolveMusicMediaPath({ musicRootDir: '', rawPath: 'tts/good.wav' }).code === 'MUSIC_MEDIA_ROOT', '缺音乐根 → 500');
  }

  // ── 5) 路由：speak 动作 ─────────────────────────────────────────────────
  {
    let spoke = null;
    const fake = {
      status: async () => ({ ok: true }),
      speak: async (arg) => { spoke = arg; return { ok: true, path: 'C:/x.wav', durationMs: 100, chars: 2, truncated: false }; },
      deepStart: async () => ({ ok: true }), deepStop: async () => ({ ok: true }), deepUnderstand: async () => ({ ok: true }),
      saveSettings: () => ({ ok: true }),
    };
    const capture = { status: 0, body: null };
    const handler = createMusicHandler({ json: (res, status, body) => { capture.status = status; capture.body = body; }, readBody: async () => ({ action: 'speak', text: '你好', sourceId: 'BV1' }), music: fake });
    await handler({ method: 'POST' }, {}, new URL('http://127.0.0.1/api/music'));
    ok(capture.status === 200 && capture.body.ok === true && capture.body.chars === 2, 'POST speak 透传结果');
    ok(spoke && spoke.text === '你好' && spoke.sourceId === 'BV1', 'speak 带 text/sourceId');
    const noMethod = createMusicHandler({ json: (res, status, body) => { capture.status = status; capture.body = body; }, readBody: async () => ({ action: 'speak' }), music: { ...fake, speak: undefined } });
    await noMethod({ method: 'POST' }, {}, new URL('http://127.0.0.1/api/music'));
    ok(capture.body.ok === false && capture.body.code === 'MUSIC_TTS_UNAVAILABLE', '未接入 speak → MUSIC_TTS_UNAVAILABLE');
  }

  // ── 6) 媒体 handler：GET/HEAD/405 ──────────────────────────────────────
  {
    const good = path.join(MUSIC, 'tts', 'route.wav');
    wavStub(good);
    const jsonCalls = [];
    const handler = createMusicMediaHandler({
      json: (res, status, body) => jsonCalls.push({ status, body }),
      musicRootDir: MUSIC,
    });
    const headers = {};
    const res = { writeHead: (code, h) => { headers.code = code; headers.h = h; }, end: () => {}, destroy: () => {} };
    const streamLike = { on() {}, pipe() {} };
    handler({ method: 'HEAD' }, res, new URL(`http://127.0.0.1/api/music/media?path=tts/route.wav`));
    ok(headers.code === 200 && headers.h['Content-Type'] === 'audio/wav', 'HEAD 200 + audio/wav');
    ok(jsonCalls.length === 0, 'HEAD 不写 JSON 错误');
    handler({ method: 'POST' }, res, new URL('http://127.0.0.1/api/music/media?path=tts/route.wav'));
    ok(jsonCalls.at(-1).status === 405, 'POST 媒体 → 405');
    handler({ method: 'GET' }, res, new URL('http://127.0.0.1/api/music/media?path=tts/nope.wav'));
    ok(jsonCalls.at(-1).status === 404, 'GET 不存在 → 404');
    void streamLike;
  }
} finally {
  if (TMP.startsWith(path.join(os.tmpdir(), 'genzai-music-speak-'))) fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-music-speak: ${passed} 项断言通过`);
