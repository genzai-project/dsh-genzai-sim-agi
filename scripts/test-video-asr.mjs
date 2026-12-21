// P53-R7：本地耳朵管线（音频/切窗/缓存/provider 编排/失败不偷偷上云）。
// 纯离线：假 SenseVoice server、假 Qwen 边车、假 ffmpeg；不碰真实 data/、不联网、不加载模型。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-asr-'));
assert.ok(TMP.startsWith(path.join(os.tmpdir(), 'genzai-video-asr-')));
const VIDEO_ROOT = path.join(TMP, 'video-root');
fs.mkdirSync(path.join(VIDEO_ROOT, 'server'), { recursive: true });
process.env.GENZAI_DATA_HOME = path.join(TMP, 'data');
process.env.GENZAI_VIDEO_ROOT = VIDEO_ROOT;

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const audio = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/audio.mjs');
const cache = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-cache.mjs');
const asr = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr.mjs');
const qwen = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr-qwen.mjs');
const store = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/store.mjs');

function makeWav(seconds = 4, rate = 16000, amplitude = 8000) {
  const n = Math.round(seconds * rate);
  const body = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) body.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * amplitude), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(36 + body.length, 4); header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii'); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii'); header.writeUInt32LE(body.length, 40);
  return Buffer.concat([header, body]);
}
function makeTone(seconds, { rate = 16000, amp = 0.2, silent = [] } = {}) {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / rate;
    const mute = silent.some(([a, b]) => t >= a && t < b);
    out[i] = mute ? 0 : Math.sin(2 * Math.PI * 440 * t) * amp;
  }
  return out;
}
const CACHE_DIR = path.join(TMP, 'cache');

try {
  // ── 1. audio：参数 / 抽音频 / 时长 / 切窗 / 临时目录 ────────────────────
  const urlArgs = audio.buildExtractArgs({
    src: { kind: 'url', url: 'https://example.invalid/a.m4s', headers: 'Referer: x\r\nUser-Agent: y' },
    from: 5, to: 15, outPath: path.join(TMP, 'a.wav'),
  });
  ok(urlArgs.includes('-headers') && urlArgs.includes('Referer: x\r\nUser-Agent: y'), '直链带 -headers');
  ok(urlArgs.join(' ').includes('-ss 5.000') && urlArgs.join(' ').includes('-t 10.000'), '输入侧 seek + 时长');
  ok(urlArgs.join(' ').includes('-ac 1') && urlArgs.join(' ').includes('-ar 16000') && urlArgs.join(' ').includes('pcm_s16le'), '16k 单声道 PCM16');
  ok(urlArgs[urlArgs.length - 1].endsWith('a.wav'), '输出路径在最后');
  const localArgs = audio.buildExtractArgs({ src: { kind: 'file', file: 'D:\\x.mp4' }, outPath: 'o.wav' });
  ok(!localArgs.includes('-headers') && localArgs.includes('D:\\x.mp4'), '本地文件不带 headers');

  let captured = null;
  const outWav = path.join(TMP, 'extract.wav');
  const ex = audio.extractWav({
    src: { kind: 'file', file: 'in.mp4' }, outPath: outWav, ffmpeg: 'ffmpeg',
    spawnSyncImpl: (_bin, args) => { captured = args; fs.writeFileSync(outWav, Buffer.concat([makeWav(0.5), Buffer.alloc(0)])); },
  });
  ok(ex.ok === true && ex.bytes > 100 && ex.bytes === fs.statSync(outWav).size, 'extractWav 成功统计字节');
  ok(captured.includes('-hide_banner') && captured.includes('pcm_s16le'), 'extractWav 参数');
  const badFile = path.join(TMP, 'bad.wav');
  const exBad = audio.extractWav({
    src: { kind: 'file', file: 'in.mp4' }, outPath: badFile, ffmpeg: 'ffmpeg',
    spawnSyncImpl: () => { throw Object.assign(new Error('boom'), { stderr: 'No such file or directory' }); },
  });
  ok(exBad.ok === false && exBad.code === 'ASR_AUDIO_FAILED' && /No such file/.test(exBad.error), 'ffmpeg 失败给可读错误');
  ok(fs.existsSync(badFile) === false, '失败清理半截音频');

  const probe = audio.probeDuration('x.wav', {
    ffmpeg: 'ffmpeg',
    spawnSyncImpl: () => ({ stderr: '  Duration: 00:01:10.25, start: 0.0, bitrate: 1 kb/s' }),
  });
  ok(probe === 70.25, 'probeDuration 解析 70.25s');
  ok(audio.probeDuration('x.wav', { ffmpeg: 'ffmpeg', spawnSyncImpl: () => ({ stderr: 'nope' }) }) === 0, '读不出时长返回 0');

  const chunks = audio.planChunks({ duration: 70, windowSec: 30, overlapSec: 0.3 });
  ok(chunks.length === 3 && chunks[0].start === 0 && chunks[0].end === 30, '30s 窗口 + 0.3s 重叠');
  ok(chunks[1].start === 29.7 && chunks[2].end === 70 && chunks[2].start === 59.4, '窗口起点可回推时间轴');
  const noOverlap = audio.planChunks({ duration: 90, windowSec: 30, overlapSec: 0 });
  ok(noOverlap.length === 3 && noOverlap[1].start === 30 && noOverlap[2].end === 90, '重叠 0 也覆盖完整');
  ok(audio.planChunks({ duration: 0 }).length === 0, '空音频不切窗');
  ok(audio.formatTime(65.4) === '1:05.4' && audio.formatTime(5) === '0:05.0', '时间码格式');

  const chunkDir = path.join(TMP, 'chunks');
  fs.mkdirSync(chunkDir, { recursive: true });
  const chunked = audio.chunkWav({
    wavPath: 'x.wav', outDir: chunkDir, windowSec: 30, overlapSec: 0, ffmpeg: 'ffmpeg',
    probeImpl: () => 70,
    spawnSyncImpl: (_bin, args) => { const dest = args[args.length - 1]; fs.writeFileSync(dest, makeWav(1)); },
  });
  ok(chunked.ok === true && chunked.chunks.length === 3 && chunked.duration === 70, 'chunkWav 切 3 段');
  ok(chunked.chunks[2].file.endsWith('chunk-002.wav') && fs.existsSync(chunked.chunks[2].file), 'chunk 文件落盘');

  const tmpDir = audio.makeTempDir({ baseDir: path.join(TMP, 'work') });
  ok(tmpDir.startsWith(path.join(TMP, 'work')) && path.basename(tmpDir).startsWith('genzai-'), 'makeTempDir 派生安全临时目录');
  ok(audio.tempDirIsSafe(tmpDir, { baseDir: path.join(TMP, 'work') }) === true, '临时目录断言通过');
  ok(audio.tempDirIsSafe(TMP, { baseDir: TMP }) === false, '拒绝非 genzai-* 目录');
  const refused = audio.cleanupTempDir(TMP, { baseDir: TMP, log: () => {} });
  ok(refused.ok === false && fs.existsSync(TMP), '拒绝清理非临时目录');
  const cleaned = audio.cleanupTempDir(tmpDir, { baseDir: path.join(TMP, 'work'), log: () => {} });
  ok(cleaned.ok === true && fs.existsSync(tmpDir) === false, '临时目录删前断言并清理');

  // ── 2. 缓存：key / 命中 / 坏 JSON / 不缓存失败 ─────────────────────────
  const k1 = cache.asrCacheKey({ sourceId: 'BV1', sourceStamp: '1:2', provider: 'local-sensevoice', model: 'm', from: 0, to: 70 });
  const k2 = cache.asrCacheKey({ sourceId: 'BV1', sourceStamp: '1:2', provider: 'local-qwen', model: 'm', from: 0, to: 70 });
  ok(/^[0-9a-f]{40}$/.test(k1) && k1 !== k2, '缓存 key 是 sha1 且随 provider 变');
  ok(cache.asrCacheKey({ sourceId: 'BV1', provider: 'x', from: 0.0001, to: 1 }) === cache.asrCacheKey({ sourceId: 'BV1', provider: 'x', from: 0, to: 1 }), '时间戳 3 位归一');
  ok(cache.asrCacheDir(CACHE_DIR) === path.resolve(CACHE_DIR), '缓存目录可注入');
  const miss = cache.readAsrCache(k1, { dir: CACHE_DIR });
  ok(miss.hit === false && miss.error === '', '没缓存 = miss');
  const wrote = cache.writeAsrCache(k1, { ok: true, text: '你好', segments: [{ from: 0, to: 1, text: '你好' }], provider: 'local-sensevoice', model: 'm', lang: 'zh', ms: 12 }, { dir: CACHE_DIR });
  ok(wrote.ok === true && wrote.bytes > 0, '写缓存成功');
  const hit = cache.readAsrCache(k1, { dir: CACHE_DIR });
  ok(hit.hit === true && hit.entry.text === '你好' && hit.entry.v === 1, '读缓存命中');
  const skipped = cache.writeAsrCache(k2, { ok: false, text: 'x', segments: [] }, { dir: CACHE_DIR });
  ok(skipped.ok === false && skipped.skipped === true, '失败不缓存');
  const emptySkip = cache.writeAsrCache(cache.asrCacheKey({ sourceId: 'e' }), { ok: true, text: '  ', segments: [] }, { dir: CACHE_DIR });
  ok(emptySkip.ok === false && emptySkip.skipped === true, '空文本不缓存');
  fs.writeFileSync(path.join(CACHE_DIR, `${k2}.json`), '{bad json');
  ok(cache.readAsrCache(k2, { dir: CACHE_DIR }).corrupt === true, '坏 JSON 视为 miss');
  ok(cache.asrCacheStats({ dir: CACHE_DIR }).files >= 2, '缓存统计文件数');
  ok(store.videoPaths().asr.endsWith(path.join('video', 'asr')) && store.videoPaths().asrSubs.endsWith(path.join('video', 'subs')), 'store 暴露 asr/subs 新目录');
  ok(store.ensureVideoAsrDir().ok === true && fs.existsSync(store.videoAsrRoot()), 'ensureVideoAsrDir 建目录');

  // ── 3. VAD / 切句规划（纯函数）────────────────────────────────────────
  const two = asr.splitBySilence(makeTone(3, { silent: [[1, 2]] }), 16000);
  ok(two.regions.length === 2 && two.regions[0].start === 0 && two.regions[1].start > 1.8, 'VAD 按静音切两句');
  ok(two.threshold > 0 && two.speechSec > 1.5, 'VAD 阈值/语音时长');
  const short = asr.planSpeechRegions(makeTone(4), 16000);
  ok(short.length === 1 && short[0].start === 0 && short[0].end === 4, '4s 整段不切');
  const long = asr.planSpeechRegions(makeTone(70, { silent: [[10, 11], [20, 21], [40, 41], [55, 56]] }), 16000);
  ok(long.length >= 4 && long.every((r) => r.end - r.start <= 30.001), '70s VAD 多段且每段 ≤30s');
  const music = asr.planSpeechRegions(makeTone(70), 16000);
  ok(music.length === 3 && music[2].end === 70, '连续 BGM 回 30s 窗口');
  const vadOff = asr.planSpeechRegions(makeTone(70), 16000, { vad: false });
  ok(vadOff.length === 3 && vadOff[1].start === 30, 'vad=false 走固定窗口');
  ok(asr.splitBySilence(new Float32Array(16000), 16000).regions.length === 0, '静音没有语音段');

  // ── 4. provider 编排（假 server，不碰模型）────────────────────────────
  const wav4 = path.join(TMP, '4s.wav');
  fs.writeFileSync(wav4, makeWav(4));
  const makeSv = () => {
    const calls = [];
    return {
      calls,
      handle: {
        ok: true,
        async transcribe(samples) {
          calls.push(samples.length);
          return { ok: true, text: '做梦就是空闲时翻回原文', lang: 'zh', event: 'BGM', timestamps: [0.5, 1.5] };
        },
      },
    };
  };
  const makeQwen = (text = '忘了吧忘了吧') => {
    const calls = [];
    return {
      calls,
      api: {
        health: async () => ({ ok: true, ready: true }),
        transcribe: async (opts) => {
          calls.push(opts);
          return { ok: true, provider: 'local-qwen', model: 'Qwen3-ASR-0.6B', text, segments: [{ from: 0, to: opts.durationSec, text }], lang: 'zh', ms: 9 };
        },
      },
    };
  };
  const sv1 = makeSv();
  const r1 = await asr.transcribe({
    wavPath: wav4, durationSec: 4, provider: 'local-sensevoice', cacheDir: CACHE_DIR, cache: false,
    deps: { sensevoice: sv1.handle },
  });
  ok(r1.ok === true && r1.provider === 'local-sensevoice' && r1.model === 'SenseVoiceSmall-int8', 'SenseVoice 结果形状');
  ok(r1.text === '做梦就是空闲时翻回原文' && r1.segments.length === 1, 'SenseVoice 文本/段');
  ok(r1.segments[0].from === 0.5 && r1.segments[0].to === 1.5, 'SenseVoice 时间戳加回窗口');
  ok(r1.cached === false, '首次不是缓存');

  const q1 = makeQwen();
  const rMusic = await asr.transcribe({
    wavPath: wav4, durationSec: 70, provider: 'auto', contentKind: 'music',
    cacheDir: CACHE_DIR, cache: false,
    deps: { sensevoice: sv1.handle, qwen: q1.api, qwenReady: true },
  });
  ok(rMusic.ok === true && rMusic.provider === 'local-qwen' && q1.calls.length === 1, 'auto 音乐 + Qwen 就绪 → Qwen');
  ok(rMusic.segments[0].to === 70, 'Qwen 整段时间轴补全');

  const sv2 = makeSv();
  const rMusicNoQwen = await asr.transcribe({
    wavPath: wav4, durationSec: 70, provider: 'auto', contentKind: 'music',
    cacheDir: CACHE_DIR, cache: false,
    deps: { sensevoice: sv2.handle, qwen: makeQwen().api, qwenReady: false },
  });
  ok(rMusicNoQwen.provider === 'local-sensevoice' && sv2.calls.length === 1, 'auto 音乐但 Qwen 未就绪 → SenseVoice');

  const sv3 = makeSv();
  const q3 = makeQwen();
  q3.api.transcribe = async () => ({ ok: false, code: 'ASR_LOCAL_FAILED', error: 'Qwen 挂了', hint: 'x' });
  const rQwenFail = await asr.transcribe({
    wavPath: wav4, durationSec: 70, provider: 'auto', contentKind: 'music',
    cacheDir: CACHE_DIR, cache: false,
    deps: { sensevoice: sv3.handle, qwen: q3.api, qwenReady: true },
  });
  ok(rQwenFail.ok === true && rQwenFail.provider === 'local-sensevoice' && sv3.calls.length === 1, 'Qwen 失败回 SenseVoice');

  const svFail = { ok: true, transcribe: async () => ({ ok: false, code: 'ASR_TIMEOUT', error: '超时' }) };
  const bothFail = await asr.transcribe({
    wavPath: wav4, durationSec: 70, provider: 'auto', contentKind: 'music',
    cacheDir: CACHE_DIR, cache: false,
    deps: { sensevoice: svFail, qwen: { transcribe: async () => ({ ok: false, code: 'ASR_LOCAL_FAILED', error: 'q' }), health: async () => ({ ok: true, ready: true }) }, qwenReady: true },
  });
  ok(bothFail.ok === false && bothFail.code === 'ASR_LOCAL_FAILED', '本地都失败 → ASR_LOCAL_FAILED');
  ok(bothFail.attempts.length === 2 && /不会偷偷上云/.test(bothFail.hint), '失败带两次尝试 + 不上云 hint');

  const cloud = await asr.transcribe({ wavPath: wav4, durationSec: 4, provider: 'cloud-dashscope', deps: { cloudEnv: {} } });
  ok(cloud.ok === false && cloud.code === 'ASR_CLOUD_KEY_MISSING', 'R8 云端缺 key → ASR_CLOUD_KEY_MISSING');
  const noAudio = await asr.transcribe({ provider: 'auto' });
  ok(noAudio.ok === false && noAudio.code === 'ASR_NO_AUDIO', '没有音频源报错');

  const qlong = makeQwen();
  const rLong = await asr.transcribe({
    wavPath: wav4, durationSec: 700, provider: 'auto', contentKind: 'music',
    cacheDir: CACHE_DIR, cache: false,
    deps: { sensevoice: makeSv().handle, qwen: qlong.api, qwenReady: true },
  });
  ok(rLong.provider === 'local-sensevoice' && qlong.calls.length === 0, '>10 分钟一律 SenseVoice');

  const svFail2 = { ok: true, transcribe: async () => ({ ok: false, code: 'ASR_UNAVAILABLE', error: 'server down' }) };
  const q5 = makeQwen();
  const rSpeechFallback = await asr.transcribe({
    wavPath: wav4, durationSec: 4, provider: 'auto', contentKind: 'speech',
    cacheDir: CACHE_DIR, cache: false,
    deps: { sensevoice: svFail2, qwen: q5.api, qwenReady: true },
  });
  ok(rSpeechFallback.ok === true && rSpeechFallback.provider === 'local-qwen', '说话路径 SenseVoice 失败 → 本地 Qwen 兜底');

  // 取源窗口：抽出的音频时长按窗口算（不是整片时长）——Qwen 时间轴不能跑出窗口
  const srcFake = {
    id: 'BV1xx411c7mD', kind: 'bili', duration: 198,
    video: { kind: 'url', url: 'https://example.invalid/a.mp4', headers: '' },
    meta: { bvid: 'BV1xx411c7mD', cid: 1 },
  };
  let capturedQwen = null;
  const qDur = {
    health: async () => ({ ok: true, ready: true }),
    transcribe: async (opts) => {
      capturedQwen = opts;
      return { ok: true, provider: 'local-qwen', model: 'Qwen3-ASR-0.6B', text: '甲', segments: [{ from: 0, to: opts.durationSec, text: '甲' }], lang: 'zh', ms: 1 };
    },
  };
  const rWindow = await asr.transcribe({
    src: srcFake, from: 60, to: 130, provider: 'local-qwen', cacheDir: path.join(TMP, 'cache-window'), cache: false,
    ffmpeg: 'ffmpeg',
    deps: {
      qwen: qDur,
      spawnSyncImpl: (_bin, args) => {
        const dest = args[args.length - 1];
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, makeWav(70));
      },
    },
  });
  ok(rWindow.ok === true && capturedQwen.durationSec === 70 && rWindow.segments[0].to === 70, '窗口音频时长按窗口算（不是源总时长）');
  const tmpLeft = fs.existsSync(store.videoPaths().tmp) ? fs.readdirSync(store.videoPaths().tmp) : [];
  ok(tmpLeft.length === 0, '取源窗口临时目录已收口');

  const emptySv = { ok: true, transcribe: async () => ({ ok: true, text: '', timestamps: [] }) };
  const emptyCacheDir = path.join(TMP, 'cache-empty');
  const empty = await asr.transcribe({
    wavPath: wav4, durationSec: 4, provider: 'local-sensevoice', cacheDir: emptyCacheDir, cache: true,
    deps: { sensevoice: emptySv },
  });
  ok(empty.ok === true && empty.text === '', '全空文本仍 ok（不算失败）');
  ok(cache.asrCacheStats({ dir: emptyCacheDir }).files === 0, '空文本不写缓存');

  // 缓存命中：同参数第二次不再调 server
  const cacheDir2 = path.join(TMP, 'cache-hit');
  const svHit = makeSv();
  const argsHit = { wavPath: wav4, durationSec: 4, provider: 'local-sensevoice', cacheDir: cacheDir2, cache: true, deps: { sensevoice: svHit.handle } };
  const first = await asr.transcribe(argsHit);
  const callsAfterFirst = svHit.calls.length;
  const second = await asr.transcribe(argsHit);
  ok(first.ok && first.cached === false && second.ok && second.cached === true, '第二次缓存命中');
  ok(svHit.calls.length === callsAfterFirst, '命中后不重复跑模型');

  // 缓存不缓存失败
  const failCacheDir = path.join(TMP, 'cache-fail');
  const failRes = await asr.transcribe({
    wavPath: wav4, durationSec: 4, provider: 'local-sensevoice', cacheDir: failCacheDir, cache: true,
    deps: { sensevoice: svFail2 },
  });
  ok(failRes.ok === false && cache.asrCacheStats({ dir: failCacheDir }).files === 0, '失败不落缓存');

  // provider 纯函数
  ok(asr.normalizeProvider('sensevoice').provider === 'local-sensevoice' && asr.normalizeProvider('qwen').provider === 'local-qwen', 'provider 短名归一');
  ok(asr.normalizeProvider('bad').ok === false && asr.normalizeProvider('bad').code === 'ASR_PROVIDER_INVALID', '非法 provider');
  assert.deepEqual(asr.chooseProviders({ provider: 'auto', contentKind: 'music', durationSec: 70, qwenReady: true }), ['local-qwen', 'local-sensevoice']);
  assert.deepEqual(asr.chooseProviders({ provider: 'auto', contentKind: 'music', durationSec: 700, qwenReady: true }), ['local-sensevoice']);
  assert.deepEqual(asr.chooseProviders({ provider: 'auto', contentKind: 'speech', qwenReady: false }), ['local-sensevoice', 'local-qwen']);
  ok(asr.providerMeta('local-qwen').model === 'Qwen3-ASR-0.6B', 'provider 模型名');

  // 时间轴映射 / pipeline 决策
  const mapped = asr.asrLinesFromResult({ ok: true, provider: 'local-sensevoice', segments: [{ from: 0.5, to: 2, text: '甲' }, { from: 3, to: 4, text: '乙' }] }, { offset: 40 });
  ok(mapped.ok === true && mapped.lines[0].from === 40.5 && mapped.lines[1].to === 44 && mapped.source === 'asr-sensevoice', 'ASR 行映射到全片时间轴');
  ok(asr.asrLinesFromResult({ ok: true, segments: [] }).ok === false, '空段 → ok:false');
  ok(asr.shouldRunAsr({ force: true }, { ok: false }) === true && asr.shouldRunAsr({ force: false }, { ok: false }) === false, '只有显式 force 才跑');
  ok(asr.shouldRunAsr({ force: true }, { ok: true }) === false, '有字幕不覆盖');

  // ── 5. Qwen 边车适配（假 fetch，不真连）──────────────────────────────
  ok(qwen.parseQwenAsrReply({ ok: true, text: '你好', lang: '<|zh|>', segments: [{ start: 0, end: 0, text: '你好' }] }, { durationSec: 4 }).segments[0].to === 4, 'Qwen 0 长度段补全窗口');
  ok(qwen.parseQwenAsrReply({ ok: false, code: 'ASR_LOCAL_FAILED', error: '未就绪' }).ok === false, 'Qwen 错误回包');
  ok(qwen.qwenLanguage('zh') === 'Chinese' && qwen.qwenLanguage('en') === 'English' && qwen.qwenLanguage('auto') === '', 'Qwen 语言短名映射（R2：传 zh 会被拒）');
  const redacted = qwen.redactMessage('token=abc Bearer xyz', 'abc');
  ok(!redacted.includes('abc') && !redacted.includes('xyz') && /token=\*\*\*/.test(redacted), 'redactMessage 不泄露 token');
  const noToken = await qwen.qwenHealth({ root: VIDEO_ROOT });
  ok(noToken.ok === false && noToken.code === 'ASR_SIDECAR_DOWN', '没有 token = 边车未启动');

  const token = 'a'.repeat(64);
  fs.writeFileSync(path.join(VIDEO_ROOT, 'server', 'token'), `${token}\n`);
  const healthFetch = async (url, opts) => {
    ok(String(url).endsWith('/health'), 'health URL');
    ok(String(opts.headers.authorization) === `Bearer ${token}`, 'health 带 token');
    return { ok: true, status: 200, json: async () => ({ ok: true, asr: { ready: true, warming: false, model: 'Qwen3-ASR-0.6B' } }) };
  };
  const health = await qwen.qwenHealth({ root: VIDEO_ROOT, fetchImpl: healthFetch });
  ok(health.ok === true && health.ready === true, 'health ready');
  const badFetch = async () => ({ ok: false, status: 401, json: async () => ({ ok: false, code: 'SIDECAR_TOKEN_REQUIRED' }) });
  ok((await qwen.qwenHealth({ root: VIDEO_ROOT, fetchImpl: badFetch })).code === 'ASR_SIDECAR_TOKEN', '401 → token 错误');

  const stagedWav = path.join(TMP, 'outside.wav');
  fs.writeFileSync(stagedWav, makeWav(1));
  let posted = null;
  const asrFetch = async (url, opts) => {
    posted = { url, opts, body: JSON.parse(opts.body) };
    return { ok: true, status: 200, json: async () => ({ ok: true, text: '你好世界', lang: 'zh', segments: [{ start: 0, end: 0, text: '你好世界' }], ms: 12 }) };
  };
  const qr = await qwen.transcribeQwen({ wavPath: stagedWav, durationSec: 1, root: VIDEO_ROOT, fetchImpl: asrFetch });
  ok(qr.ok === true && qr.text === '你好世界' && qr.ms === 12, 'Qwen 转写结果');
  ok(String(posted.url).endsWith('/asr') && posted.body.wav_path.startsWith(path.join(VIDEO_ROOT, 'tmp')), '外部 wav 先复制进边车允许根');
  ok(posted.body.language === 'Chinese' && posted.body.wait_ms >= 1000, 'Qwen 请求语言映射/等待参数');
  ok(fs.existsSync(posted.body.wav_path) === false, 'Qwen 用完清理临时 wav');
  const timeoutFetch = async () => { throw Object.assign(new Error('timed out'), { name: 'AbortError' }); };
  const qTimeout = await qwen.transcribeQwen({ wavPath: stagedWav, durationSec: 1, root: VIDEO_ROOT, fetchImpl: timeoutFetch });
  ok(qTimeout.ok === false && qTimeout.code === 'ASR_TIMEOUT', 'Qwen 超时给 ASR_TIMEOUT');

  // awaitHealth：warming → ready
  let polls = 0;
  const warmingFetch = async () => ({
    ok: true, status: 200,
    json: async () => {
      polls += 1;
      return { ok: true, asr: { ready: polls >= 3, warming: polls < 3 } };
    },
  });
  const ready = await qwen.waitQwenReady({
    root: VIDEO_ROOT, fetchImpl: warmingFetch, timeoutMs: 5000, intervalMs: 1,
    sleepImpl: async () => {}, now: (() => { let t = 0; return () => (t += 10); })(),
  });
  ok(ready.ok === true && ready.ready === true && polls === 3, 'warming → ready 轮询');
} finally {
  console.log(`将删除：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-asr: ${passed} 项断言通过`);
