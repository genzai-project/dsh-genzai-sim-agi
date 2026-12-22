#!/usr/bin/env node
/**
 * P54-R14：角色音乐工具 `home_music`。
 *
 * 钉住：
 *  · 工具只给 main/bili（QQ/画画/工作/开发不可见），TOOL_GENERATION >= 5（P55-R5 起 6）；
 *  · src/music-tool.js：host.json 校验、status/deep/speak/stop 请求形状、错误 code/hint 透传；
 *  · lib/music-api.js：回环 + x-music-token 鉴权、四动作参数、source 必填、OOM 透传；
 *  · 格式化：四组/描述截断/大文本不进上下文、OOM 显示「已退回 CLAP」、不输出 token；
 *  · deep 超时给足 240s（第一次 Qwen 加载约 43s），不直接拒绝。
 * 运行：node scripts/test-home-music-tool.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  allowedToolFor, qqAllowedToolFor, HOME_TOOL_NAMES, TOOL_GENERATION,
} from '../src/tool-scope.js';
import {
  musicToolHostPath, readMusicToolHost, requestMusicTool,
  formatMusicStatus, formatMusicDeep, formatMusicSpeak, formatMusicStop, formatMusicError,
} from '../src/music-tool.js';
import { createMusicApiService } from '../plugins/dsh-genzai-sim-agi/lib/music-api.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const NAME = 'mcp__genzai__home_music';

// ── 1) 工具面 ───────────────────────────────────────────────────────────────
ok(TOOL_GENERATION === 17, '工具代际 = 17（P80-S6 第七子系统「游戏」新增 home_game + 独立 mcp__game__*；上代 16 为 P76-S2 home_capability）', String(TOOL_GENERATION));
ok(HOME_TOOL_NAMES.includes(NAME), 'home_music 在 HOME_TOOL_NAMES');
ok(allowedToolFor('main', NAME), 'main 可用 home_music');
ok(allowedToolFor('bili', NAME), 'bili 可用 home_music');
for (const profile of ['qq', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
  ok(!allowedToolFor(profile, NAME), `${profile} 不可用 home_music`);
}
ok(!qqAllowedToolFor(NAME), 'QQ 执行期白名单也拒绝 home_music');

// ── 2) host.json 客户端 ─────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p54-home-music-'));
try {
  const hostFile = musicToolHostPath(tmp);
  ok(hostFile === path.join(tmp, 'music', 'host.json'), 'host.json 在 <数据根>/music/', hostFile);
  let missing = null;
  try { readMusicToolHost(tmp); } catch (error) { missing = error; }
  ok(missing?.code === 'MUSIC_TOOL_NOT_READY', '缺 host.json → MUSIC_TOOL_NOT_READY');
  ok(String(missing?.hint || '').includes('重启 DSH'), '缺 host.json 给可操作 hint');

  fs.mkdirSync(path.dirname(hostFile), { recursive: true });
  const token = 'a'.repeat(48);
  fs.writeFileSync(hostFile, JSON.stringify({ version: 1, baseUrl: 'http://127.0.0.1:5164', token, api: '/dsh-genzai-sim-agi/music-api' }));
  const host = readMusicToolHost(tmp);
  ok(host.baseUrl === 'http://127.0.0.1:5164' && host.token === token, '读 host.json');

  fs.writeFileSync(hostFile, JSON.stringify({ version: 1, baseUrl: 'http://10.0.0.5:1', token, api: '/x' }));
  let bad = null;
  try { readMusicToolHost(tmp); } catch (error) { bad = error; }
  ok(bad?.code === 'MUSIC_TOOL_HOST_INVALID', '非回环 baseUrl 拒绝');
  fs.writeFileSync(hostFile, JSON.stringify({ version: 1, baseUrl: 'http://127.0.0.1:1', token, api: '/x' }));

  // 请求形状：status=GET，其余 POST；错误 code/hint 透传。
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/deep')) return { ok: true, status: 200, json: async () => ({ ok: true, emotion: { label: '治愈' } }) };
    if (url.endsWith('/status')) return { ok: true, status: 200, json: async () => ({ ok: true, deepListen: {} }) };
    return { ok: false, status: 503, json: async () => ({ ok: false, code: 'MUSIC_TTS_DOWN', error: 'TTS 没起', hint: '去语音页' }) };
  };
  const status = await requestMusicTool({ host, action: 'status', fetchImpl: fakeFetch });
  ok(status.ok === true && calls[0].init.method === 'GET', 'status 走 GET');
  ok(calls[0].init.headers['x-music-token'] === token, '令牌只放 x-music-token');
  ok(!String(calls[0].url).includes(token), 'URL 不带令牌');

  await requestMusicTool({ host, action: 'deep', body: { source: 'BV1xx' }, fetchImpl: fakeFetch, timeoutMs: 240000 });
  ok(calls[1].init.method === 'POST' && calls[1].init.headers['content-type'] === 'application/json', 'deep 走 POST JSON');
  ok(JSON.parse(calls[1].init.body).source === 'BV1xx', 'deep body 透传 source');

  let down = null;
  try { await requestMusicTool({ host, action: 'speak', body: { text: 'x' }, fetchImpl: fakeFetch }); } catch (error) { down = error; }
  ok(down?.code === 'MUSIC_TTS_DOWN' && down?.hint === '去语音页', '业务错误 code/hint 透传');

  // ── 3) 格式化 ──────────────────────────────────────────────────────────────
  const statusText = formatMusicStatus({
    deepListen: { enabled: true, installed: true, running: false, model: 'Qwen2-Audio-7B-Instruct', vramMiB: 0 },
    clap: { ready: true, kind: 'native', sizeLabel: '589.3 MB' },
    tts: { enabled: true, ready: false },
    library: { songs: 2, notes: 3, tagged: 1 },
    latestNote: { sourceId: 'BV1aa', title: '样片' },
  });
  ok(statusText.includes('已装未跑（调用时按需加载）'), 'status：已装未跑');
  ok(statusText.includes('CLAP：就绪（native'), 'status：CLAP native');
  ok(statusText.includes('TTS：已开（调用时才请求 8765）'), 'status：TTS 按需');
  ok(statusText.includes('最近笔记：样片'), 'status：最近笔记');
  ok(!statusText.includes('a'.repeat(48)), 'status 不含令牌');

  const deepText = formatMusicDeep({
    ms: 4566, vramMiB: 5964,
    source: { title: '一首歌' },
    emotion: { label: '治愈' },
    instruments: [{ label: '钢琴' }, { label: '小提琴' }],
    genre: [{ label: '流行' }],
    scene: [{ label: '夜晚' }],
    description: '很长的描述'.repeat(300),
    segments: [{ text: '第一段' }, { text: '第二段' }, { text: '第三段' }, { text: '第四段' }],
  });
  ok(deepText.includes('听懂了（4566ms，显存 5964MiB）'), 'deep：耗时/显存');
  ok(deepText.includes('情绪：治愈') && deepText.includes('乐器：钢琴 / 小提琴'), 'deep：情绪/乐器');
  ok(deepText.includes('流派：流行') && deepText.includes('场景：夜晚'), 'deep：流派/场景');
  ok(deepText.includes(`描述：${'很长的描述'.repeat(300).slice(0, 500)}`), 'deep：描述截断 500');
  ok(!deepText.includes('第四段'), 'deep：分段最多 3 条');
  ok(deepText.length < 2000, 'deep：输出不超 2000 字', String(deepText.length));
  const deepFallback = formatMusicDeep({ emotion: { label: '欢快' } }, 'BV1cc');
  ok(deepFallback.includes('源：BV1cc'), 'deep：源标题缺失时用 source');

  ok(formatMusicSpeak({ durationMs: 1234, cached: true, chars: 80, truncated: true, url: '/music/media?path=x' }).includes('1.2s，缓存'),
    'speak：时长/缓存');
  ok(formatMusicSpeak({ chars: 1 }).includes('已截断') === false, 'speak：未截断不写');
  ok(formatMusicStop({ stopped: true, released: true }).includes('voice 租约已释放'), 'stop：租约释放');
  ok(formatMusicStop({ stopped: false }).includes('本来就没跑'), 'stop：没跑也中性');
  const oom = formatMusicError(Object.assign(new Error('CUDA out of memory'), { code: 'QWEN_AUDIO_OOM', hint: '已退回 CLAP；等冷却' }));
  ok(oom.includes('（QWEN_AUDIO_OOM）') && oom.includes('已退回 CLAP'), 'OOM：错误码 + 已退回 CLAP');

  // ── 4) 宿主 music-api ──────────────────────────────────────────────────────
  const stateDir = path.join(tmp, 'state');
  const seen = [];
  const service = {
    status: async () => ({
      deepListen: { enabled: true, installed: true, status: 'ready', port: 8767, vramMiB: 0 },
      tags: { clap: { enabled: true, ready: true, kind: 'native' } },
      tts: { enabled: true, configured: false, ready: false },
      library: { songs: 1, notes: 2, tagged: 1, recent: [{ sourceId: 'BV1bb', title: '最近', at: '2026-12-06T00:00:00Z' }] },
    }),
    deepFromSource: async (input) => { seen.push(['deep', input]); return { ok: true, emotion: { label: '治愈' }, instruments: [{ label: '钢琴' }], ms: 4566, vramMiB: 5964, source: { title: '样片' } }; },
    speak: async (input) => { seen.push(['speak', input]); return { ok: true, path: 'x.wav', url: '/music/media?path=x', durationMs: 1200, cached: false, chars: input.text.length, truncated: false }; },
    deepStop: async () => { seen.push(['stop', {}]); return { ok: true, stopped: true, released: true }; },
  };
  const api = createMusicApiService({
    service, stateDir, currentDshUrl: () => 'http://127.0.0.1:5164', pluginLog: () => {}, version: '1.12.0',
  });
  api.writeHostFile(true);
  ok(fs.existsSync(api.hostFile), 'music-api 写 host.json');
  const hostPayload = JSON.parse(fs.readFileSync(api.hostFile, 'utf8'));
  ok(hostPayload.api === '/dsh-genzai-sim-agi/music-api' && hostPayload.baseUrl.startsWith('http://127.0.0.1:'), 'host.json 有回环 baseUrl/api');
  ok(hostPayload.token === api.token() && hostPayload.token.length >= 32, 'host.json 令牌为 48 hex');

  const makeRes = () => {
    const res = { status: 0, payload: null, headers: {} };
    res.setHeader = (k, v) => { res.headers[k] = v; };
    res.end = (chunk) => { try { res.payload = JSON.parse(String(chunk)); } catch { res.payload = null; } };
    res.writeHead = (code, headers) => { res.status = code; Object.assign(res.headers, headers || {}); };
    res.write = () => {};
    return res;
  };
  const call = async (method, pathname, { body = null, token = api.token() } = {}) => {
    const headers = { host: '127.0.0.1:5164', origin: 'http://127.0.0.1:5164' };
    if (token) headers['x-music-token'] = token;
    if (method === 'POST') headers['content-type'] = 'application/json';
    const req = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = headers;
    const res = makeRes();
    await api.handle(req, res, new URL(`http://127.0.0.1:5164${pathname}`));
    return res;
  };

  let r = await call('GET', '/dsh-genzai-sim-agi/music-api/status', { token: '' });
  ok(r.status === 401, '无令牌 401');
  r = await call('GET', '/dsh-genzai-sim-agi/music-api/status');
  ok(r.status === 200 && r.payload.ok === true, 'status 200');
  ok(r.payload.latestNote?.sourceId === 'BV1bb' && r.payload.clap?.kind === 'native', 'status 摘要含最近笔记/CLAP');
  ok(!JSON.stringify(r.payload).includes(api.token()), 'status 响应不含令牌');

  r = await call('POST', '/dsh-genzai-sim-agi/music-api/deep', { body: { source: 'BV1dd', kind: 'bili', from: 5, to: 25, question: '像什么' } });
  ok(r.payload.ok === true && seen.at(-1)[1].source === 'BV1dd', 'deep 透传 source');
  ok(seen.at(-1)[1].from === 5 && seen.at(-1)[1].to === 25 && seen.at(-1)[1].question === '像什么', 'deep 透传 from/to/question');
  ok(seen.at(-1)[1].kind === 'bili', 'deep kind 透传');

  r = await call('POST', '/dsh-genzai-sim-agi/music-api/deep', { body: { kind: 'bili' } });
  ok(r.payload.ok === false && r.payload.code === 'MUSIC_DEEP_SOURCE', 'deep 缺 source → MUSIC_DEEP_SOURCE');

  r = await call('POST', '/dsh-genzai-sim-agi/music-api/speak', { body: { text: '念这段' } });
  ok(r.payload.ok === true && r.payload.chars === 3, 'speak 透传 text');
  ok(seen.at(-1)[1].text === '念这段', 'speak 文本到 service');

  r = await call('POST', '/dsh-genzai-sim-agi/music-api/stop', { body: {} });
  ok(r.payload.ok === true && r.payload.released === true && seen.at(-1)[0] === 'stop', 'stop 释放');

  // OOM 透传
  service.deepFromSource = async () => ({ ok: false, code: 'QWEN_AUDIO_OOM', error: 'CUDA out of memory', hint: '已退回 CLAP' });
  r = await call('POST', '/dsh-genzai-sim-agi/music-api/deep', { body: { source: 'BV1oo' } });
  ok(r.payload.ok === false && r.payload.code === 'QWEN_AUDIO_OOM' && r.payload.hint === '已退回 CLAP', 'OOM 透传给工具');

  // ── 5) music-service.deepFromSource：宿主取源/抽 30s wav/自动 deepStart/清理 ──
  {
    const { createMusicService } = await import('../plugins/dsh-genzai-sim-agi/lib/music-service.js');
    const dataHome = path.join(tmp, 'deep-home');
    const videoRoot = path.join(tmp, 'video-root');
    fs.mkdirSync(dataHome, { recursive: true });
    fs.mkdirSync(path.join(videoRoot, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(dataHome, 'config.json'), JSON.stringify({
      music: { enabled: true, deepListen: { enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 7 } },
    }));
    const oldHome = process.env.GENZAI_DATA_HOME;
    process.env.GENZAI_DATA_HOME = dataHome;
    const calls = [];
    let oom = false;
    let resolveFail = false;
    const videoFake = {
      sharedStatus: async () => ({
        paths: { videoRoot, ffmpeg: 'D:/ff/ffmpeg.exe' }, models: [], install: {}, sidecar: {}, gpu: {},
      }),
      testMusic: async () => ({ ok: true }), testIdentify: async () => ({ ok: true }), testClap: async () => ({ ok: true }),
    };
    const deepListenApi = {
      qwenAudioStatus: async () => ({ installed: true, running: false, status: 'ready' }),
      startQwenAudio: async () => { calls.push(['start']); return { ok: true, already: false, pid: 1, port: 8767, health: { loaded: true, vramMiB: 5964 }, lease: { id: 'l' } }; },
      stopQwenAudio: async () => ({ ok: true }),
      understandQwenAudio: async (opts) => {
        calls.push(['understand', opts]);
        if (oom) return { ok: false, code: 'QWEN_AUDIO_OOM', error: 'CUDA out of memory', hint: '已退回 CLAP' };
        return { ok: true, emotion: { label: '治愈' }, instruments: ['钢琴'], ms: 4566, vramMiB: 5964 };
      },
    };
    const sourceApi = {
      resolveSource: async (input) => {
        calls.push(['resolve', input]);
        if (resolveFail) return { ok: false, code: 'VIDEO_SOURCE_NOT_FOUND', error: '本地没有这个文件' };
        return { ok: true, src: { id: 'abc', title: '样片', video: { kind: 'file', file: 'x.mp4' } } };
      },
      extractWav: (input) => {
        calls.push(['extract', input]);
        fs.mkdirSync(path.dirname(input.outPath), { recursive: true });
        fs.writeFileSync(input.outPath, 'RIFFfake');
        return { ok: true, outPath: input.outPath, bytes: 8, ms: 12 };
      },
    };
    const svc = createMusicService({
      readUnified: () => ({ config: JSON.parse(fs.readFileSync(path.join(dataHome, 'config.json'), 'utf8')) }),
      saveUnified: () => ({ ok: true }), fileStamp: () => 's', isStale: () => false,
      video: videoFake, deepListenApi, sourceApi,
    });
    try {
      const result = await svc.deepFromSource({ source: 'song.mp4', kind: 'local', question: '像什么' });
      const resolveCall = calls.find((c) => c[0] === 'resolve');
      const extractCall = calls.find((c) => c[0] === 'extract');
      const understandCall = calls.find((c) => c[0] === 'understand');
      ok(result.ok === true && result.action === 'deep', 'deepFromSource ok');
      ok(resolveCall?.[1].kind === 'file' && resolveCall?.[1].spec === 'song.mp4', 'local → file 适配器');
      ok(extractCall?.[1].from === 0 && extractCall?.[1].to === 30, '默认窗口 0–30s');
      ok(String(extractCall?.[1].outPath).startsWith(path.join(videoRoot, 'tmp')), 'wav 抽到视频根 tmp');
      ok(understandCall?.[1].path === extractCall?.[1].outPath && understandCall?.[1].question === '像什么', '理解请求带 wav/question');
      ok(!fs.existsSync(extractCall?.[1].outPath), '请求后删除临时 wav');
      ok(result.source?.title === '样片' && result.window?.to === 30, '结果带源标题/窗口');
      ok(calls.some((c) => c[0] === 'start'), '未启动时自动 deepStart');

      oom = true;
      const oomResult = await svc.deepFromSource({ source: 'song.mp4', kind: 'local' });
      ok(oomResult.ok === false && oomResult.code === 'QWEN_AUDIO_OOM', '深听 OOM 透传');
      oom = false;

      resolveFail = true;
      const failResult = await svc.deepFromSource({ source: 'missing.mp4', kind: 'local' });
      ok(failResult.ok === false && failResult.code === 'VIDEO_SOURCE_NOT_FOUND', '取源失败透传');
      resolveFail = false;

      const noSource = await svc.deepFromSource({ source: '', kind: 'local' });
      ok(noSource.ok === false && noSource.code === 'MUSIC_DEEP_SOURCE', '缺 source → MUSIC_DEEP_SOURCE');
      const badKind = await svc.deepFromSource({ source: 'x', kind: 'screen' });
      ok(badKind.ok === false && badKind.code === 'MUSIC_DEEP_SOURCE', '未知 kind → MUSIC_DEEP_SOURCE');

      // ffmpeg 缺失
      videoFake.sharedStatus = async () => ({ paths: { videoRoot, ffmpeg: '' }, models: [], install: {}, sidecar: {}, gpu: {} });
      const noFfmpeg = await svc.deepFromSource({ source: 'song.mp4', kind: 'local' });
      ok(noFfmpeg.ok === false && noFfmpeg.code === 'MUSIC_DEEP_FFMPEG', '缺 ffmpeg 明确报错');
    } finally {
      if (oldHome === undefined) delete process.env.GENZAI_DATA_HOME;
      else process.env.GENZAI_DATA_HOME = oldHome;
    }
  }

  // source 太长不传进去；未知接口 404。
  service.deepFromSource = async () => { throw new Error('不该调用'); };
  let r2 = await call('POST', '/dsh-genzai-sim-agi/music-api/deep', { body: { source: 'x'.repeat(301) } });
  ok(r2.payload.ok === false && r2.payload.code === 'MUSIC_DEEP_SOURCE', 'source 超长直接拒绝');
  r2 = await call('POST', '/dsh-genzai-sim-agi/music-api/nope', { body: {} });
  ok(r2.status === 404, '未知接口 404');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-home-music-tool 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-home-music-tool 通过');
