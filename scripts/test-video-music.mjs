// P53-R9：音乐标签（music.mjs）——schema 合并 / CLAP 缺项 / SenseVoice 事件 / 缓存 / Demucs 临时清理。
// 纯 mock：不连边车、不加载模型、不联网、不碰真实 data/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-music-'));
if (!TMP.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${TMP}`);
process.env.GENZAI_DATA_HOME = TMP;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const store = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/store.mjs');
const identity = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/identity.mjs');
const music = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/music.mjs');
const musicCli = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/music-cli.mjs');

const dataTmp = path.join(TMP, 'video', 'tmp');
fs.mkdirSync(dataTmp, { recursive: true });
const fakeWav = path.join(dataTmp, 'input.wav');
fs.writeFileSync(fakeWav, 'RIFF0000WAVEfmt ');

try {
  // ── 1. 参数解析 ─────────────────────────────────────────────────────────
  {
    const parsed = musicCli.parseMusicArgs(['BV1abc', '--from', '00:10', '--to', '01:20', '--demucs', '--clap', '--json', '--no-cache', '--no-events']);
    ok(parsed.ok === true, 'music 正常参数通过');
    ok(parsed.bvid === 'BV1abc' && parsed.from === '00:10' && parsed.to === '01:20', 'music BV/窗口解析');
    ok(parsed.demucs === true && parsed.clap === true && parsed.json === true && parsed.cache === false && parsed.events === false, 'music 开关解析');
    ok(musicCli.parseMusicArgs(['--local', 'a.mp4']).ok === true, 'music --local 通过');
    ok(musicCli.parseMusicArgs([]).code === 'MUSIC_ARGS', 'music 空参数拒绝');
    ok(musicCli.parseMusicArgs(['BV1', '--local', 'a.mp4']).code === 'MUSIC_ARGS', 'music BV+local 互斥');
    ok(musicCli.parseMusicArgs(['BV1', '--bogus']).code === 'MUSIC_ARGS', 'music 未知参数拒绝');
    ok(musicCli.parseMusicArgs(['BV1', '--from']).code === 'MUSIC_ARGS', 'music 缺值拒绝');
    ok(musicCli.parseMusicArgs(['BV1', '--from', 'abc']).code === 'MUSIC_ARGS', 'music 非法时间拒绝');
    ok(musicCli.parseMusicArgs(['BV1', '--language', 'fr']).code === 'MUSIC_ARGS', 'music 非法语言拒绝');
  }

  // ── 2. 缓存 key / 读写 ──────────────────────────────────────────────────
  {
    const a = music.musicCacheKey({ sourceId: 'BV1', sourceStamp: 'cid', from: 0, to: 70, withClap: false, withEvents: true });
    const b = music.musicCacheKey({ sourceId: 'BV1', sourceStamp: 'cid', from: 0, to: 70, withClap: false, withEvents: true });
    const c = music.musicCacheKey({ sourceId: 'BV1', sourceStamp: 'cid', from: 0, to: 70, withClap: true, withEvents: true });
    const d = music.musicCacheKey({ sourceId: 'BV1', sourceStamp: 'cid', from: 10, to: 70, withClap: false, withEvents: true });
    ok(/^[0-9a-f]{40}$/.test(a), '缓存 key 是 sha1');
    ok(a === b && a !== c && a !== d, '缓存 key 随 CLAP/窗口变化');

    const file = music.musicCacheFile(a);
    ok(file.startsWith(path.join(TMP, 'music', 'tags')), '缓存文件在 data/music/tags（P54-R8 新根）');
    ok(music.writeMusicCache(a, { bpm: 129.2, key: 'F', loudness: -17.8, voice: 0.5, duration: 70, events: ['BGM'], labels: [], source: 'librosa' }).ok === true, '缓存写入');
    const hit = music.readMusicCache(a);
    ok(hit.hit === true && hit.entry.bpm === 129.2 && hit.entry.key === 'F', '缓存命中');
    fs.writeFileSync(file, '{broken');
    ok(music.readMusicCache(a).hit === false, '损坏缓存视为 miss');
  }

  // ── 3. analyzeMusic：schema 合并 + 事件 + 缓存 ─────────────────────────
  const posts = [];
  const healthOk = { ok: true, body: { music: { librosa: true, clap: true, clapCheckpoint: false, clapError: '' } } };
  const makeDeps = (overrides = {}) => ({
    musicHealth: async () => healthOk,
    sidecarPost: async (opts) => {
      posts.push(opts.pathname);
      if (opts.pathname === '/music/tags') {
        return { ok: true, status: 200, body: { bpm: 129.2, key: 'F', loudness: -17.8, voice: 0.504, duration: 70, source: 'librosa' }, ms: 12 };
      }
      return { ok: true, status: 200, body: { labels: [{ label: '温柔', score: 0.31 }] }, ms: 9 };
    },
    transcribe: async () => ({ ok: true, event: 'BGM', provider: 'local-sensevoice', model: 'SenseVoiceSmall-int8', ms: 15 }),
    stageWav: () => ({ ok: true, file: fakeWav, staged: false }),
    probeDuration: () => 70,
    log: () => {},
    ...overrides,
  });
  const source = { id: 'BV1test', duration: 70, video: { kind: 'file', file: fakeWav } };
  const sourceId = identity.sourceIdentity(source);
  {
    const result = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 70, withClap: false, deps: makeDeps(),
      cacheDir: path.join(TMP, 'music-cache-test'),
    });
    ok(result.ok === true, '标签成功', JSON.stringify(result).slice(0, 200));
    ok(result.bpm === 129.2 && result.key === 'F' && result.loudness === -17.8 && result.voice === 0.504, 'BPM/调/响度/人声频带合并');
    ok(Array.isArray(result.events) && result.events[0] === 'BGM', 'SenseVoice 事件合并进 events[]');
    ok(Array.isArray(result.labels) && result.labels.length === 0, '没请求 CLAP 时 labels 为空');
    ok(result.source === 'librosa' && typeof result.ms === 'number', 'source/ms 字段');
    ok(posts.filter((p) => p === '/music/tags').length === 1, '调用了 /music/tags');

    const cached = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 70, withClap: false, deps: makeDeps(),
      cacheDir: path.join(TMP, 'music-cache-test'),
    });
    ok(cached.cached === true && cached.bpm === 129.2, '第二次命中缓存');
    ok(posts.filter((p) => p === '/music/tags').length === 1, '缓存命中不再调边车');
  }

  // ── 4. CLAP 缺失：可读缺项，不缓存 ─────────────────────────────────────
  {
    posts.length = 0;
    const result = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 70, withClap: true, cache: true, deps: makeDeps(),
      cacheDir: path.join(TMP, 'music-cache-clap'),
    });
    ok(result.ok === true, 'CLAP 缺失时标签仍成功');
    ok(result.clap.ok === false && result.clap.code === 'CLAP_CKPT_MISSING', 'CLAP 缺权重给 CLAP_CKPT_MISSING');
    ok(result.labels.length === 0, 'CLAP 缺失时 labels 为空');
    ok(posts.includes('/music/clap') === false, '权重缺失不调 /music/clap');
    const key = music.musicCacheKey({ sourceId: sourceId.id, sourceStamp: sourceId.stamp, from: 0, to: 70, withClap: true, withEvents: true });
    ok(fs.existsSync(music.musicCacheFile(key, { dir: path.join(TMP, 'music-cache-clap') })) === false, 'CLAP 缺项不落缓存');
  }

  // ── 5. CLAP 就绪：调 /music/clap 并缓存 ────────────────────────────────
  {
    posts.length = 0;
    const deps = makeDeps({
      musicHealth: async () => ({ ok: true, body: { music: { librosa: true, clap: true, clapCheckpoint: true } } }),
    });
    const result = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 70, withClap: true, deps, cacheDir: path.join(TMP, 'music-cache-clap-ok'),
    });
    ok(result.clap.ok === true && result.labels[0]?.label === '温柔', 'CLAP 标签合并');
    ok(posts.includes('/music/clap') === true, 'CLAP 就绪时调 /music/clap');
    const key = music.musicCacheKey({ sourceId: sourceId.id, sourceStamp: sourceId.stamp, from: 0, to: 70, withClap: true, withEvents: true });
    ok(fs.existsSync(music.musicCacheFile(key, { dir: path.join(TMP, 'music-cache-clap-ok') })) === true, 'CLAP 成功才落缓存');
  }

  // ── 6. 失败不落盘 ──────────────────────────────────────────────────────
  {
    const dir = path.join(TMP, 'music-cache-fail');
    const result = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 70, deps: makeDeps({
        sidecarPost: async () => ({ ok: false, status: 503, code: 'MUSIC_UNAVAILABLE', error: 'librosa 未安装', hint: '装 librosa' }),
      }), cacheDir: dir,
    });
    ok(result.ok === false && result.code === 'MUSIC_UNAVAILABLE', '标签失败给可读 code');
    ok(fs.existsSync(dir) === false || fs.readdirSync(dir).length === 0, '失败不落缓存');

    const down = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 70, deps: makeDeps({ musicHealth: async () => ({ ok: false, error: '边车没在跑' }) }),
      cacheDir: dir,
    });
    ok(down.ok === false && down.code === 'MUSIC_SIDECAR_DOWN', '边车没跑给 MUSIC_SIDECAR_DOWN');

    let transcoded = 0;
    const noEvents = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 70, events: false,
      deps: makeDeps({ transcribe: async () => { transcoded += 1; return { ok: true }; } }),
      cacheDir: path.join(TMP, 'music-cache-noevents'),
    });
    ok(noEvents.ok === true && noEvents.events.length === 0 && transcoded === 0, '--no-events 不跑 SenseVoice');
  }

  // ── 7. 路径字段（R9 旧根保留 + P54-R8 音乐新根）────────────────────────
  {
    const paths = store.videoPaths();
    ok(paths.music === path.join(TMP, 'video', 'music'), 'videoPaths 有 music 根');
    ok(paths.musicTags === path.join(TMP, 'video', 'music', 'tags'), 'videoPaths 有 music/tags');
    ok(paths.musicAcoustid === path.join(TMP, 'video', 'music', 'acoustid.jsonl'), 'videoPaths 有 acoustid 缓存');
    ok(store.ensureVideoMusicDir().ok === true && fs.existsSync(paths.musicTags), 'ensureVideoMusicDir 建目录');
    // P54-R8：默认读新根；旧 videoMusic* 保留兼容。
    ok(store.musicRoot() === path.join(TMP, 'music'), 'musicRoot 默认 data/music');
    ok(store.musicTagsRoot() === path.join(TMP, 'music', 'tags'), 'musicTagsRoot 默认 data/music/tags');
    ok(store.musicNotesFile() === path.join(TMP, 'music', 'notes.jsonl'), 'musicNotesFile 默认 data/music/notes.jsonl');
    ok(store.musicAcoustidCacheFile() === path.join(TMP, 'music', 'acoustid-cache.json'), 'musicAcoustidCacheFile 默认 JSON');
    ok(store.musicUsageFile() === path.join(TMP, 'music', 'usage.json'), 'musicUsageFile 默认 data/music/usage.json');
    ok(store.musicRootMode() === 'default', 'musicRootMode 默认 default');
    ok(store.videoMusicTagsRoot() === path.join(TMP, 'video', 'music', 'tags'), '旧 videoMusicTagsRoot 仍保留');
  }

  // ── 8. Demucs：路径守门 + 临时清理 ─────────────────────────────────────
  {
    const vocalsOut = path.join(TMP, 'video-root', 'tmp', 'genzai-demucs-test', 'htdemucs', 'input', 'vocals.wav');
    let seenOutDir = '';
    const deps = {
      stageWav: () => ({ ok: true, file: fakeWav, staged: false }),
      sidecarPost: async (opts) => {
        seenOutDir = opts.body.out_dir;
        fs.mkdirSync(path.dirname(vocalsOut), { recursive: true });
        fs.writeFileSync(vocalsOut, 'vocals');
        return { ok: true, status: 200, body: { vocalsPath: vocalsOut, ms: 20030 }, ms: 20030 };
      },
    };
    const target = path.join(dataTmp, 'genzai-vocals-test');
    const result = await music.separateVocals({ wav: fakeWav, outDir: target, deps, log: () => {} });
    ok(result.ok === true, 'Demucs 成功', JSON.stringify(result).slice(0, 200));
    ok(result.vocalsPath === path.join(target, 'vocals.wav') && fs.existsSync(result.vocalsPath), '人声复制到 data/video/tmp');
    ok(seenOutDir.startsWith(path.join(TMP, 'video-root', 'tmp')), '边车输出在视频根 tmp');
    ok(fs.existsSync(seenOutDir) === false, '边车临时输出已清');
    ok(result.sidecarMs === 20030, '返回 sidecar ms');

    const denied = await music.separateVocals({
      wav: fakeWav, outDir: path.join(TMP, 'not-tmp', 'vocals'), deps, log: () => {},
    });
    ok(denied.ok === false && denied.code === 'DEMUCS_PATH_DENIED', '人声输出目录越界拒绝');

    const fallback = await music.separateVocals({ wav: fakeWav, deps, log: () => {} });
    ok(fallback.ok === true, '默认 outDir 走 data/video/tmp', JSON.stringify(fallback).slice(0, 200));
    ok(path.dirname(fallback.vocalsPath).startsWith(dataTmp) && path.basename(path.dirname(fallback.vocalsPath)).startsWith('genzai-'), '默认人声目录是 data/video/tmp/genzai-*');
    fs.rmSync(path.dirname(fallback.vocalsPath), { recursive: true, force: true });

    const missing = await music.separateVocals({ wav: path.join(TMP, 'nope.wav'), deps, log: () => {} });
    ok(missing.ok === false && missing.code === 'DEMUCS_FILE_MISSING', '缺音频给 DEMUCS_FILE_MISSING');
  }
} finally {
  console.log(`将删除临时目录：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-music: ${passed} 项断言通过`);
