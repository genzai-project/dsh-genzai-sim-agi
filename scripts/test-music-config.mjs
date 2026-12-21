// P54-R8：music.* 配置（默认值/钳制/白名单/旧 video.music 回退/数据根）+ 音乐迁移脚本
// （dry-run 不写 / apply 只复制 / 冲突不覆盖 / verify / 旧根保留）。
// 纯函数 + 临时数据根；不碰真实 data/、不读真实 config.json 里的密钥值。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const {
  DEFAULT_MUSIC, MUSIC_LANGUAGES, MUSIC_DEMUCS_MODES,
  normalizeMusicSettings, mergeMusicSettings, readMusicConfig,
  publicMusicConfig, musicRootInfo, musicRootFor,
} = await import('../plugins/dsh-genzai-sim-agi/lib/music-config.js');
const { readDefaults } = await import('../plugins/dsh-genzai-sim-agi/lib/store.js');
const {
  buildMusicMigrationPlan, applyMusicMigration, verifyMusicMigration, listMusicFiles,
} = await import('./migrate-music-data.mjs');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-music-config-'));
function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

try {
  // ── 1) 默认值 ─────────────────────────────────────────────────────────────
  const expected = {
    enabled: true, dataRoot: '', preferLegacy: false,
    tags: { enabled: true, emotion: true, instruments: true, genre: true, scene: true },
    clap: { enabled: false },
    identify: { enabled: false, acoustidKeyRef: 'GENZAI_ACOUSTID_KEY' },
    demucs: 'on-demand',
    speakers: { enabled: false, maxSpeakers: 0 },
    stream: { enabled: false },
    language: 'auto',
    deepListen: { enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 7 },
    tts: { enabled: true, maxChars: 500 },
  };
  assert.deepEqual(DEFAULT_MUSIC, expected);
  ok(true, '默认值逐项等于设计 §3.2');
  const normalized = normalizeMusicSettings(DEFAULT_MUSIC);
  ok(normalized.ok === true, '默认值归一通过');
  assert.deepEqual(normalized.config, expected);
  ok(true, '归一后默认值不变');
  ok(MUSIC_LANGUAGES.includes('yue') && MUSIC_LANGUAGES.length === 6, '语言白名单含 auto/zh/en/ja/ko/yue');
  ok(MUSIC_DEMUCS_MODES.length === 3, 'Demucs 白名单三档');
  const storeDefaults = readDefaults().unified.music;
  assert.deepEqual(storeDefaults, DEFAULT_MUSIC);
  ok(true, 'readDefaults().unified.music 与 DEFAULT_MUSIC 同源');
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  assert.deepEqual(example.music, DEFAULT_MUSIC);
  ok(true, 'config.example.json 的 music.* 与默认值同步');

  // ── 2) 白名单 ─────────────────────────────────────────────────────────────
  const badLanguage = normalizeMusicSettings({ ...DEFAULT_MUSIC, language: 'fr' });
  ok(badLanguage.ok === false && badLanguage.code === 'MUSIC_LANGUAGE', '语言不在白名单 → MUSIC_LANGUAGE');
  const badDemucs = normalizeMusicSettings({ ...DEFAULT_MUSIC, demucs: 'sometimes' });
  ok(badDemucs.ok === false && badDemucs.code === 'MUSIC_DEMUCS', 'Demucs 不在白名单 → MUSIC_DEMUCS');
  const kok = normalizeMusicSettings({ ...DEFAULT_MUSIC, language: 'ko' });
  ok(kok.ok === true && kok.config.language === 'ko', '韩语被接受');

  // ── 3) 钳制 ───────────────────────────────────────────────────────────────
  const low = normalizeMusicSettings({
    ...DEFAULT_MUSIC,
    speakers: { enabled: true, maxSpeakers: -3 },
    deepListen: { enabled: true, port: 1, idleMs: 1, maxMemoryGiB: 0 },
    tts: { enabled: true, maxChars: 0 },
  });
  ok(low.config.speakers.maxSpeakers === 0, 'maxSpeakers 下限 0');
  ok(low.config.deepListen.port === 1024, '端口下限 1024');
  ok(low.config.deepListen.idleMs === 60000, '空闲卸载下限 1 分钟');
  ok(low.config.deepListen.maxMemoryGiB === 1, '显存上限下限 1 GiB');
  ok(low.config.tts.maxChars === 1, 'TTS 字数下限 1');
  const high = normalizeMusicSettings({
    ...DEFAULT_MUSIC,
    speakers: { enabled: true, maxSpeakers: 99 },
    deepListen: { enabled: true, port: 99999, idleMs: 9e9, maxMemoryGiB: 999 },
    tts: { enabled: true, maxChars: 9999 },
  });
  ok(high.config.speakers.maxSpeakers === 8, 'maxSpeakers 上限 8');
  ok(high.config.deepListen.port === 65535, '端口上限 65535');
  ok(high.config.deepListen.idleMs === 7200000, '空闲卸载上限 120 分钟');
  ok(high.config.deepListen.maxMemoryGiB === 24, '显存上限上限 24 GiB');
  ok(high.config.tts.maxChars === 500, 'TTS 字数上限 500');
  const weird = normalizeMusicSettings({ ...DEFAULT_MUSIC, enabled: 'false', deepListen: { port: '8767' } });
  ok(weird.config.enabled === true, '非布尔开关回默认（不把字符串当 false）');
  ok(weird.config.deepListen.port === 8767, '数字字符串被接受');

  // ── 4) 数据目录/引用名/未知键 ─────────────────────────────────────────────
  const longRoot = normalizeMusicSettings({ ...DEFAULT_MUSIC, dataRoot: 'x'.repeat(261) });
  ok(longRoot.ok === false && longRoot.code === 'MUSIC_DATA_ROOT', '数据目录 >260 字被拒');
  const nulRoot = normalizeMusicSettings({ ...DEFAULT_MUSIC, dataRoot: 'a\u0000b' });
  ok(nulRoot.ok === false && nulRoot.code === 'MUSIC_DATA_ROOT', '数据目录含 NUL 被拒');
  const badRef = normalizeMusicSettings({ ...DEFAULT_MUSIC, identify: { enabled: false, acoustidKeyRef: 'bad key!!' } });
  ok(badRef.config.identify.acoustidKeyRef === 'GENZAI_ACOUSTID_KEY', '非法 key 引用名回默认值');
  const mergedUnknown = mergeMusicSettings(DEFAULT_MUSIC, { foo: 1, tags: { emocion: true } });
  ok(!('foo' in mergedUnknown), '未知顶层键被丢弃');
  const normalizedUnknown = normalizeMusicSettings(mergedUnknown);
  ok(!('emocion' in normalizedUnknown.config.tags), '未知分组键在归一后丢弃');

  // ── 5) 旧 video.music 只读回退 ────────────────────────────────────────────
  const legacy = readMusicConfig({ video: { music: { tags: false, clap: true, acoustid: true, demucs: 'always' } } });
  ok(legacy.legacy === true && legacy.source === 'legacy', '缺 music.* 时回退旧键');
  ok(legacy.config.tags.enabled === false, '旧 tags → tags.enabled');
  ok(legacy.config.clap.enabled === true, '旧 clap → clap.enabled');
  ok(legacy.config.identify.enabled === true, '旧 acoustid → identify.enabled');
  ok(legacy.config.demucs === 'always', '旧 demucs 保留');
  const mixed = readMusicConfig({ music: { tags: { enabled: true }, clap: { enabled: false } }, video: { music: { tags: false, clap: true, acoustid: true, demucs: 'always' } } });
  ok(mixed.config.tags.enabled === true, '新键存在时以新键为准');
  ok(mixed.config.clap.enabled === false, '新 clap=false 不被旧 true 覆盖');
  ok(mixed.config.identify.enabled === true && mixed.config.demucs === 'always', '未写的新键仍回退旧值');
  const pureNew = readMusicConfig({ music: { ...DEFAULT_MUSIC, language: 'en' } });
  ok(pureNew.source === 'music' && pureNew.legacy === false && pureNew.config.language === 'en', '纯新键来源=music');
  const invalidNew = readMusicConfig({ music: { language: 'fr' } });
  ok(invalidNew.valid === false && invalidNew.warnings.length === 1, '破坏的手改配置给 warning 并回默认');
  ok(invalidNew.config.language === 'auto', '破坏配置按默认显示');

  // ── 6) 数据根解析 ─────────────────────────────────────────────────────────
  ok(musicRootFor({ dataRoot: '', preferLegacy: false }, { home: 'C:/data' }) === path.join('C:/data', 'music'), '默认根 <数据根>/music');
  ok(musicRootFor({ dataRoot: '', preferLegacy: true }, { home: 'C:/data' }) === path.join('C:/data', 'video', 'music'), 'preferLegacy → data/video/music');
  ok(musicRootFor({ dataRoot: 'songs' }, { home: 'C:/data' }) === path.join('C:/data', 'songs'), '相对 dataRoot 落在数据根内');
  const outside = musicRootInfo({ dataRoot: 'D:/outside/music' }, { home: 'C:/data' });
  ok(outside.outside === true && outside.root === path.join('C:/data', 'music'), '越界 dataRoot 回退 <数据根>/music');
  const custom = musicRootInfo({ dataRoot: 'C:/data/mymusic' }, { home: 'C:/data' });
  ok(custom.mode === 'custom' && custom.root === path.resolve('C:/data/mymusic'), '绝对 dataRoot 在数据根内可用');

  // ── 7) 宿主服务：状态/计数/设置只写 music.*（临时数据根）─────────────────
  {
    const { createMusicService } = await import('../plugins/dsh-genzai-sim-agi/lib/music-service.js');
    const homeSvc = path.join(TMP, 'svc-data');
    const configFile = write(path.join(homeSvc, 'config.json'), JSON.stringify({
      video: { music: { tags: false, clap: true, acoustid: false, demucs: 'always' } },
      music: { enabled: true, language: 'zh' },
    }));
    write(path.join(homeSvc, 'music', 'notes.jsonl'), `${JSON.stringify({ at: '2026-12-05T12:00:00.000Z', sourceId: 'BV1', title: '歌一', note: '治愈', model: 'm' })}\n${JSON.stringify({ at: '2026-12-05T12:01:00.000Z', sourceId: 'local.mp4', title: '歌二', note: '热烈', model: 'm' })}\n`);
    write(path.join(homeSvc, 'music', 'tags', 'dddddddddddddddddddddddddddddddddddddddd.json'), JSON.stringify({ v: 1, createdAt: '2026-12-05T12:00:00.000Z', bpm: 120, key: 'C', labels: [] }));
    const prevHome = process.env.GENZAI_DATA_HOME;
    process.env.GENZAI_DATA_HOME = homeSvc;
    let stamp = 's1';
    const readUnified = () => ({ config: JSON.parse(fs.readFileSync(configFile, 'utf8')) });
    const saveUnified = (patch, opts = {}) => {
      if (opts.baseStamp && opts.baseStamp !== stamp) return { conflict: true };
      const current = readUnified().config;
      const next = { ...current, ...patch };
      fs.writeFileSync(configFile, JSON.stringify(next), 'utf8');
      return { config: next };
    };
    const identifyApi = { acoustidKeyStatus: () => ({ configured: false, source: '', invalid: false }) };
    const videoFake = {
      sharedStatus: async () => ({
        models: [
          { id: 'clap-package', ready: true, sizeLabel: '0 B', path: 'pkg' },
          { id: 'clap-ckpt', ready: false, optional: true, sizeLabel: '0 B', path: 'ckpt' },
          { id: 'fpcalc', ready: true, sizeLabel: '3 MB', path: 'fpcalc.exe' },
        ],
        install: { ok: true, items: [{ id: 'packages', packages: { librosa: { ok: true } } }] },
        sidecar: { running: true, port: 8765, tokenConfigured: true, music: { librosa: true } },
        gpu: { ok: true, usedLabel: '1 MB', totalLabel: '2 MB', lease: { enabled: true, available: false } },
        paths: { videoRoot: 'D:/v', modelsRoot: 'D:/v/models', pythonHome: 'D:/p' },
      }),
      testMusic: async () => ({ ok: true, bpm: 120, key: 'C', ms: 5 }),
      testIdentify: async () => ({ ok: false, code: 'ACOUSTID_KEY_MISSING', error: '未配置', hint: '去配置' }),
      testClap: async () => ({ ok: true, labels: [], ms: 5 }),
    };
    try {
      const svc = createMusicService({
        readUnified, saveUnified, fileStamp: () => stamp, isStale: (a, b) => a !== b,
        video: videoFake, identifyApi, now: () => Date.parse('2026-12-06T04:00:00Z'),
      });
      const st = await svc.status({ force: true });
      ok(st.ok === true && st.library.songs === 2, '服务状态读到 2 首（notes 计数）');
      ok(st.tags.files === 1 && st.library.tagged === 1, '服务状态读到 1 个标签缓存');
      ok(st.configSource === 'legacy' && st.config.tags.enabled === false && st.config.clap.enabled === true && st.config.demucs === 'always', '服务状态回退旧 video.music.*');
      ok(st.data.mode === 'default' && st.data.root === path.join(homeSvc, 'music'), '服务状态数据根默认 data/music');
      ok(st.deepListen.installed === false && st.deepListen.enabled === true, '深度听懂默认开但未安装（调用才加载）');
      ok(st.gpu.usedLabel === '1 MB' && st.service.sidecar.port === 8765, '服务状态复用 video 显存/边车');
      ok(st.identify.fpcalc.ready === true && st.tags.clap.checkpointReady === false, '服务状态读模型就绪');
      const saved = svc.saveSettings({ language: 'en', tags: { enabled: true } }, { unified: 's1' });
      ok(saved.ok === true && saved.config.language === 'en', '保存设置成功');
      const after = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      ok(after.music.language === 'en' && after.music.tags.enabled === true, '保存写 music.* 新键');
      ok(after.video.music.tags === false && after.video.music.demucs === 'always', '保存不删旧 video.music.*');
      stamp = 's2';
      const stale = svc.saveSettings({ language: 'ja' }, { unified: 's1' });
      ok(stale.ok === false && stale.status === 409 && stale.code === 'CONFIG_STALE', '旧 stamps 保存 → 409 CONFIG_STALE');
      const invalid = svc.saveSettings({ language: 'fr' }, { unified: 's2' });
      ok(invalid.ok === false && invalid.status === 400 && invalid.code === 'MUSIC_LANGUAGE', '非法设置 → 400 MUSIC_LANGUAGE');
      const tagsTest = await svc.testTags();
      ok(tagsTest.ok === true && tagsTest.action === 'test-tags', 'testTags 薄封装补 action');
      const notes = svc.notesList({ limit: 10 });
      ok(notes.ok === true && notes.total === 2 && notes.notes.length === 2, 'notesList 只读最近笔记');
    } finally {
      if (prevHome === undefined) delete process.env.GENZAI_DATA_HOME;
      else process.env.GENZAI_DATA_HOME = prevHome;
    }
  }

  // ── 7b) P54-R10：深度听懂服务状态/启停/理解/OOM 冷却（注入假边车，不起进程）──
  {
    const { createMusicService } = await import('../plugins/dsh-genzai-sim-agi/lib/music-service.js');
    const deepHome = path.join(TMP, 'deep-data');
    const deepConfigFile = write(path.join(deepHome, 'config.json'), JSON.stringify({
      music: { enabled: true, deepListen: { enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 6 } },
    }));
    const prevHome = process.env.GENZAI_DATA_HOME;
    process.env.GENZAI_DATA_HOME = deepHome;
    const calls = [];
    let running = false;
    let failOom = false;
    const gpuLeaseFake = {
      acquire: async (opts) => { calls.push(['acquire', opts]); return { ok: true, lease: { id: 'lease-deep', kind: 'voice' } }; },
      release: async (lease) => { calls.push(['release', lease]); return { ok: true }; },
    };
    const deepListenApi = {
      qwenAudioStatus: async () => ({
        installed: true, running, loaded: running, warming: false, pid: running ? 4321 : 0,
        vramMiB: running ? 6100 : 0, uptimeMs: running ? 1000 : 0, idleMs: 0, quant: 'bnb4', device: 'cuda:0',
        code: running ? '' : 'QWEN_AUDIO_DOWN', error: '', hint: '',
        paths: { modelDir: 'D:/v/models/qwen2-audio', python: 'D:/v/venv-qwen/python.exe' },
      }),
      startQwenAudio: async (opts) => {
        calls.push(['start', opts]);
        if (opts.enabled === false) return { ok: false, code: 'QWEN_AUDIO_OFF', error: '关', hint: '开' };
        running = true;
        return { ok: true, already: false, pid: 4321, port: 8767, health: { loaded: true, vramMiB: 6100, quant: 'bnb4' }, lease: { id: 'lease-deep', kind: 'voice' } };
      },
      stopQwenAudio: async (opts) => { calls.push(['stop', opts]); running = false; return { ok: true, stopped: true, hint: '已停止' }; },
      understandQwenAudio: async (opts) => {
        calls.push(['understand', opts]);
        if (failOom) return { ok: false, code: 'QWEN_AUDIO_OOM', error: 'CUDA out of memory', hint: '已退回 CLAP', oom: true };
        return { ok: true, emotion: { label: '治愈', score: 0.7 }, instruments: ['钢琴'], genre: ['流行'], description: '温柔', ms: 1234, vramMiB: 6100 };
      },
    };
    const videoFake = {
      sharedStatus: async () => ({ paths: { videoRoot: path.join(TMP, 'video-root') }, models: [], install: {}, sidecar: {}, gpu: {} }),
      testMusic: async () => ({ ok: true }), testIdentify: async () => ({ ok: true }), testClap: async () => ({ ok: true }),
    };
    const mk = (configFile) => createMusicService({
      readUnified: () => ({ config: JSON.parse(fs.readFileSync(configFile || deepConfigFile, 'utf8')) }),
      saveUnified: () => ({ ok: true }),
      fileStamp: () => 's', isStale: () => false,
      video: videoFake, gpuLease: gpuLeaseFake, deepListenApi,
      now: () => Date.parse('2026-12-06T04:00:00Z'),
    });
    try {
      const svc = mk();
      const before = await svc.status({ force: true });
      ok(before.deepListen.installed === true && before.deepListen.enabled === true, '深度听懂状态：已装/开关开');
      ok(before.deepListen.status === 'ready' && before.deepListen.modelDir.endsWith('qwen2-audio'), '深度听懂状态：已装未跑 + 模型路径');
      ok(before.deepListen.vramMiB === 0, '没跑时显存 0');

      const started = await svc.deepStart();
      const startCall = calls.find((call) => call[0] === 'start');
      ok(started.ok === true && startCall && startCall[1].gpuLease === gpuLeaseFake, 'deepStart 把共享租约传给边车客户端');
      ok(startCall[1].enabled === true && startCall[1].config.maxMemoryGiB === 6, 'deepStart 传开关/显存上限');
      ok(started.running === true && started.vramMiB === 6100, 'deepStart 返回运行/显存');
      const after = await svc.status({ force: true });
      ok(after.deepListen.running === true && after.deepListen.status === 'running' && after.deepListen.leaseHeld === true, '启动后状态 running + 租约标记');

      const understood = await svc.deepUnderstand({ path: 'C:/data/a.wav', question: '什么情绪', fromSec: 0, toSec: 30, maxNewTokens: 256 });
      const understandCall = calls.filter((call) => call[0] === 'understand').pop();
      ok(understood.ok === true && understood.emotion.label === '治愈' && understood.instruments[0] === '钢琴', 'deepUnderstand 透传结果');
      ok(understandCall[1].path === 'C:/data/a.wav' && understandCall[1].question === '什么情绪', 'deepUnderstand 透传路径/问题');
      const usage = JSON.parse(fs.readFileSync(path.join(deepHome, 'music', 'usage.json'), 'utf8'));
      ok(usage.deepListen >= 1 && usage.lastDeepMs === 1234, '深度听懂用量/最近耗时落 usage.json');

      const stopped = await svc.deepStop();
      const stopCall = calls.find((call) => call[0] === 'stop');
      ok(stopped.ok === true && stopped.stopped === true, 'deepStop 成功');
      ok(stopCall[1].lease?.id === 'lease-deep' && stopCall[1].gpuLease === gpuLeaseFake, 'deepStop 带租约 + 共享实例');

      // 开关关：不启动、0 进程。
      const offConfig = write(path.join(deepHome, 'config-off.json'), JSON.stringify({ music: { deepListen: { enabled: false } } }));
      const offSvc = mk(offConfig);
      const beforeStartCalls = calls.filter((call) => call[0] === 'start').length;
      const off = await offSvc.deepStart();
      ok(off.ok === false && off.code === 'QWEN_AUDIO_OFF', '开关关 → QWEN_AUDIO_OFF');
      ok(calls.filter((call) => call[0] === 'start').length === beforeStartCalls, '开关关不调用启动');

      // OOM：置 10 分钟冷却，第二次不再请求。
      failOom = true;
      const oom = await svc.deepUnderstand({ path: 'C:/data/b.wav' });
      ok(oom.ok === false && oom.code === 'QWEN_AUDIO_OOM', '理解 OOM → QWEN_AUDIO_OOM');
      const cooling = await svc.status({ force: true });
      ok(cooling.deepListen.status === 'cooling' && cooling.deepListen.coolingMs > 0, 'OOM 后状态 cooling');
      const understandCount = calls.filter((call) => call[0] === 'understand').length;
      const second = await svc.deepUnderstand({ path: 'C:/data/c.wav' });
      ok(second.ok === false && second.code === 'QWEN_AUDIO_OOM' && calls.filter((call) => call[0] === 'understand').length === understandCount, '冷却期不重试第二次');
    } finally {
      if (prevHome === undefined) delete process.env.GENZAI_DATA_HOME;
      else process.env.GENZAI_DATA_HOME = prevHome;
    }
  }

  // ── 8) 公开配置不泄露 key 值 ──────────────────────────────────────────────
  const pub = publicMusicConfig(DEFAULT_MUSIC, { env: { GENZAI_ACOUSTID_KEY: 'secret-value-123456' } });
  ok(pub.keys.acoustid.configured === true, '公开配置只回 configured=true');
  ok(!JSON.stringify(pub).includes('secret-value-123456'), '公开配置不含 key 值');
  const pubOff = publicMusicConfig(DEFAULT_MUSIC, { env: {}, acoustidConfigured: false });
  ok(pubOff.keys.acoustid.configured === false, '未配置时 configured=false');

  // ── 8) 识曲缓存：新 JSON 对象 + 旧 JSONL 兼容 ─────────────────────────────
  {
    const identify = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/identify.mjs');
    const at = () => Date.parse('2026-12-06T03:00:00Z');
    const jsonFile = path.join(TMP, 'acoustid-cache.json');
    const written = identify.appendAcoustidCache({ key: 'key-a', duration: 70, matches: [], noMatch: true }, { file: jsonFile, now: at });
    ok(written.ok === true && written.format === 'json', '新缓存写 JSON 对象');
    const parsedCache = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    ok(parsedCache.version === 1 && parsedCache.entries['key-a'] && parsedCache.entries['key-a'].noMatch === true, 'JSON 缓存 {version,entries}');
    const hit = identify.readAcoustidCache('key-a', { file: jsonFile, now: at });
    ok(hit.hit === true && hit.format === 'json', 'JSON 缓存可命中');
    const jsonlFile = path.join(TMP, 'acoustid-old.jsonl');
    const writtenOld = identify.appendAcoustidCache({ key: 'key-b', duration: 30, matches: [] }, { file: jsonlFile, now: at });
    ok(writtenOld.ok === true && writtenOld.format === 'jsonl', '旧 .jsonl 仍逐行追加');
    ok(identify.readAcoustidCache('key-b', { file: jsonlFile, now: at }).hit === true, '旧 .jsonl 仍可读');
  }

  // ── 9) 迁移：dry-run / apply / verify / 冲突 / 旧根保留 ────────────────────
  const home = path.join(TMP, 'data');
  const source = path.join(home, 'video', 'music');
  const target = path.join(home, 'music');
  const notes = write(path.join(source, 'notes.jsonl'), '{"note":"a"}\n{"note":"b"}\n');
  const tagA = write(path.join(source, 'tags', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json'), '{"bpm":120,"key":"C"}');
  const tagB = write(path.join(source, 'tags', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json'), '{"bpm":90,"key":"A"}');
  const files = listMusicFiles(source);
  ok(files.length === 3 && files.some((file) => file.rel === 'tags/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json'), '迁移源递归 rel 保留 tags/ 前缀');
  const plan = buildMusicMigrationPlan({ home, now: () => Date.parse('2026-12-06T03:00:00Z') });
  const expectedBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  ok(plan.totals.files === 3 && plan.totals.bytes === expectedBytes, '迁移计划 3 文件/字节数', JSON.stringify(plan.totals));
  ok(plan.totals.copy === 3 && !fs.existsSync(target), 'dry-run 不建目标目录');
  const applied = applyMusicMigration(plan);
  ok(applied.ok === true && applied.copied.length === 3 && applied.skipped.length === 0, 'apply 复制 3 个');
  ok(fs.existsSync(path.join(target, 'tags', path.basename(tagA))), 'tags 复制到新根 tags/');
  ok(fs.existsSync(notes) && fs.existsSync(tagA) && fs.existsSync(tagB), '只复制不删旧根');
  ok(fs.existsSync(path.join(target, '.migration.json')), '写 .migration.json');
  const manifest = JSON.parse(fs.readFileSync(path.join(target, '.migration.json'), 'utf8'));
  ok(manifest.copied === 3 && manifest.files.length === 3, '迁移清单计数/逐文件');
  const verify = verifyMusicMigration(plan);
  ok(verify.ok === true && verify.totals.files === 3 && verify.problems.length === 0, 'verify 逐文件 sha256 通过');
  const plan2 = buildMusicMigrationPlan({ home });
  ok(plan2.totals.skip === 3 && plan2.totals.conflicts === 0, '第二次 apply 前全部已一致');
  const applied2 = applyMusicMigration(plan2);
  ok(applied2.copied.length === 0 && applied2.skipped.length === 3, '第二次 apply 复制 0/跳过 3');
  // 冲突：目标存在且内容不同 → 不覆盖。
  write(path.join(target, 'tags', path.basename(tagA)), '{"changed":true}');
  const plan3 = buildMusicMigrationPlan({ home });
  ok(plan3.totals.conflicts === 1, '冲突目标被识别');
  const applied3 = applyMusicMigration(plan3);
  ok(applied3.conflicts.length === 1 && fs.readFileSync(path.join(target, 'tags', path.basename(tagA)), 'utf8') === '{"changed":true}', '冲突不覆盖目标');
  ok(fs.readFileSync(tagA, 'utf8') === '{"bpm":120,"key":"C"}', '冲突源文件不动');
  ok(verifyMusicMigration(plan3).ok === false, '冲突时 verify 失败');
  // acoustid 空文件可解析（新建，不算迁移文件）。
  ok(JSON.parse(fs.readFileSync(path.join(target, 'acoustid-cache.json'), 'utf8')).version === 1, '新根 acoustid-cache.json 可解析');
  const usageJson = JSON.parse(fs.readFileSync(path.join(target, 'usage.json'), 'utf8'));
  ok(usageJson.version === 1 && usageJson.calls === 0, '新根 usage.json 可解析');

  // ── 9) CLI 退出码/JSON（临时 GENZAI_DATA_HOME）───────────────────────────
  const home2 = path.join(TMP, 'data2');
  write(path.join(home2, 'video', 'music', 'notes.jsonl'), '{"note":"x"}\n');
  write(path.join(home2, 'video', 'music', 'tags', 'cccccccccccccccccccccccccccccccccccccccc.json'), '{"bpm":1}');
  const env2 = { ...process.env, GENZAI_DATA_HOME: home2 };
  const script = path.join(ROOT, 'scripts', 'migrate-music-data.mjs');
  const dry = spawnSync(process.execPath, [script, '--dry-run', '--json'], { cwd: ROOT, env: env2, encoding: 'utf8', timeout: 60000 });
  ok(dry.status === 0, 'CLI --dry-run exit 0', dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  ok(dryJson.mode === 'dry-run' && dryJson.totals.files === 2, 'CLI --dry-run JSON 计数');
  ok(!fs.existsSync(path.join(home2, 'music')), 'CLI --dry-run 不建目录');
  const applyCli = spawnSync(process.execPath, [script, '--apply'], { cwd: ROOT, env: env2, encoding: 'utf8', timeout: 60000 });
  ok(applyCli.status === 0 && /已复制: 2/.test(applyCli.stdout), 'CLI --apply 复制 2', applyCli.stderr);
  const verifyCli = spawnSync(process.execPath, [script, '--verify'], { cwd: ROOT, env: env2, encoding: 'utf8', timeout: 60000 });
  ok(verifyCli.status === 0 && /问题 0 个/.test(verifyCli.stdout), 'CLI --verify 通过', verifyCli.stdout);
} finally {
  console.log(`将删除临时目录：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-music-config: ${passed} 项断言通过`);
