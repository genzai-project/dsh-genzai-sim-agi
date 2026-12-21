// P53-R10：材料组装（music-materials.mjs）——歌词优先级 / 上限 / 去路径与 token / 缺项 note。
// 纯 mock：不连边车、不加载模型、不联网、不碰真实 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-materials-'));
if (!TMP.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${TMP}`);
process.env.GENZAI_DATA_HOME = TMP;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const materialsMod = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/music-materials.mjs');
const { collectMusicMaterials } = materialsMod;

const dataTmp = path.join(TMP, 'video', 'tmp');
fs.mkdirSync(dataTmp, { recursive: true });
const wav = path.join(dataTmp, 'input.wav');
fs.writeFileSync(wav, 'RIFF0000WAVEfmt ');

const musicOk = {
  ok: true, bpm: 129.2, key: 'F', loudness: -17.8, voice: 0.504,
  events: ['BGM'], labels: [{ label: '温柔', score: 0.31 }],
  clap: { ok: false, code: 'CLAP_CKPT_MISSING' },
};
const identifyMissing = { ok: false, code: 'ACOUSTID_KEY_MISSING', configured: false, matches: [] };
const identifyHit = { ok: true, configured: true, best: { title: '歌', artist: '人', score: 0.9 }, matches: [{ title: '歌', artist: '人', score: 0.9 }] };

function baseDeps(overrides = {}) {
  return {
    probeDuration: () => 70,
    analyzeMusic: async () => musicOk,
    identify: async () => identifyMissing,
    separateVocals: async () => ({ ok: false, code: 'DEMUCS_UNAVAILABLE' }),
    transcribe: async () => ({ ok: false, code: 'ASR_LOCAL_FAILED' }),
    ...overrides,
  };
}

function srcFixture(extra = {}) {
  return {
    id: 'BV1materials', kind: 'bili', title: 'deepseek翻唱《哪里都是你》', owner: '星落落', duration: 198, tname: '音乐',
    video: { kind: 'file', file: wav },
    meta: { bvid: 'BV1materials', desc: '', tags: [], tname: '音乐' },
    ...extra,
  };
}

try {
  // ── 0. 纯函数：脱敏/截断/简介像歌词 ───────────────────────────────────
  {
    const dirty = materialsMod.cleanMaterialText('路径 <本机路径>，链接 https://x.com/v?b=1&t=2，token=abcdef1234567890');
    ok(!dirty.includes('<本机路径>'), '材料去本机路径');
    ok(!dirty.includes('?b=1'), '材料去 URL 查询串');
    ok(!dirty.includes('token=abcdef'), '材料打码 token');
    ok(dirty.includes('https://x.com/v'), '材料保留 URL 主机/路径');
    const long = materialsMod.truncateMaterials('字'.repeat(9000));
    ok(long.length === 8000 && long.endsWith('…（材料已截断）'), '材料硬截断 8000', String(long.length));
    ok(materialsMod.isLyricLikeDesc('原唱：队长\n作词：A\n作曲：B') === true, '简介像歌词');
    ok(materialsMod.isLyricLikeDesc('随便一段简介') === false, '普通简介不算歌词');
  }

  // ── 1. 歌词优先级：字幕 > 简介 > Demucs ────────────────────────────────
  {
    let demucsCalls = 0;
    const src = srcFixture({
      meta: { bvid: 'BV1', desc: '原唱：队长\n作词：A\n作曲：B', tags: ['翻唱', 'AI'] },
      subtitles: async () => ({ ok: true, source: 'bili-ai-zh', lines: [{ text: '第一句歌词' }, { text: '第二句歌词' }] }),
    });
    const result = await collectMusicMaterials({
      src, wav, withDemucs: true,
      deps: baseDeps({ separateVocals: async () => { demucsCalls += 1; return { ok: false, code: 'NO' }; } }),
    });
    ok(result.ok === true, '材料成功', JSON.stringify(result).slice(0, 200));
    ok(result.lyrics.source === 'bili-ai-zh' && result.lyrics.text.includes('第一句歌词'), '字幕优先');
    ok(demucsCalls === 0, '有字幕不跑 Demucs');
    ok(result.materials.includes('【标题】') && result.materials.includes('【歌词 · 来源：bili-ai-zh】'), '材料含标题/歌词来源');
    ok(result.tags.join(',') === '翻唱,AI', '标签进 meta');
    ok(result.notes.some((line) => line.includes('AcoustID 未配置')), '无 key 写 note 不报错');
  }

  // ── 2. 没有字幕时用简介；没有简介歌词时 Demucs→ASR ────────────────────
  {
    const noSub = srcFixture({
      meta: { bvid: 'BV2', desc: '原唱：队长\n作词：A\n作曲：B\n歌词内容很长很长很长', tags: [] },
      subtitles: async () => ({ ok: false, lines: [], source: '', error: '没有字幕' }),
    });
    const descResult = await collectMusicMaterials({ src: noSub, wav, withDemucs: true, deps: baseDeps() });
    ok(descResult.lyrics.source === 'bili-desc', '无字幕用简介歌词', descResult.lyrics.source);

    const vocalsDir = path.join(dataTmp, 'genzai-vocals-materials');
    fs.mkdirSync(vocalsDir, { recursive: true });
    const vocals = path.join(vocalsDir, 'vocals.wav');
    fs.writeFileSync(vocals, 'vocals');
    let transcribed = 0;
    const noLyrics = srcFixture({
      meta: { bvid: 'BV3', desc: '普通简介，不是歌词', tags: [] },
      subtitles: async () => ({ ok: false, lines: [], source: '', error: '没有字幕' }),
    });
    const demucsResult = await collectMusicMaterials({
      src: noLyrics, wav, withDemucs: true, log: () => {},
      deps: baseDeps({
        separateVocals: async () => ({ ok: true, vocalsPath: vocals, ms: 10 }),
        transcribe: async () => { transcribed += 1; return { ok: true, text: '分离后的歌词一句' }; },
      }),
    });
    ok(demucsResult.lyrics.source === 'demucs-asr' && demucsResult.lyrics.text.includes('分离后的歌词'), '无歌词走 Demucs→ASR');
    ok(transcribed === 1, 'Demucs 后转写一次');
    ok(fs.existsSync(vocalsDir) === false, '临时人声目录已清');
  }

  // ── 3. 上限 / 去路径 / 缺项 ───────────────────────────────────────────
  {
    const longSrc = srcFixture({
      meta: {
        bvid: 'BV4',
        desc: `${'很长的简介'.repeat(500)}\nD:\\secret\\path.wav?token=abcdef1234567890`,
        tags: ['标签一', '标签二'],
      },
      subtitles: async () => ({ ok: true, source: 'bili-ai-zh', lines: [{ text: '歌词'.repeat(3000) }] }),
    });
    const result = await collectMusicMaterials({
      src: longSrc, wav, withClap: true,
      deps: baseDeps({ identify: async () => identifyHit }),
    });
    ok(result.ok === true && result.chars <= 8000, '材料总长 ≤8000', String(result.chars));
    ok(result.lyrics.chars === 4000, '歌词段单独截到 4000', String(result.lyrics.chars));
    ok(!result.materials.includes('D:\\secret'), '材料不含本机路径');
    ok(!result.materials.includes('token=abcdef'), '材料不含 token');
    ok(result.identify.ok === true && result.identify.best.title === '歌', '识曲命中进 materials');
  }

  // ── 4. 失败不抛：标签/识曲都挂了也给材料 ──────────────────────────────
  {
    const result = await collectMusicMaterials({
      src: srcFixture({ subtitles: async () => ({ ok: true, source: 'sidecar-srt', lines: [{ text: '本地字幕' }] }) }),
      wav,
      deps: baseDeps({
        analyzeMusic: async () => ({ ok: false, code: 'MUSIC_SIDECAR_DOWN', error: '边车没跑' }),
        identify: async () => ({ ok: false, code: 'FPCALC_NOT_FOUND', error: '没有 fpcalc' }),
      }),
    });
    ok(result.ok === true, '标签/识曲失败仍出材料');
    ok(result.notes.some((line) => line.includes('音乐标签不可用')), '标签失败写 note');
    ok(result.notes.some((line) => line.includes('识曲不可用')), '识曲失败写 note');
    ok(result.materials.includes('没有拿到') === false, '有歌词时不说没拿到');
  }

  // ── 5. 没源/抽音频失败：可读错误 ──────────────────────────────────────
  {
    const noSource = await collectMusicMaterials({});
    ok(noSource.ok === false && noSource.code === 'MATERIALS_NO_SOURCE', '没源给 MATERIALS_NO_SOURCE');
    const badExtract = await collectMusicMaterials({
      src: srcFixture(), withDemucs: false,
      deps: baseDeps({ extractWav: () => ({ ok: false, code: 'ASR_AUDIO_FAILED', error: '坏了' }), makeTempDir: () => dataTmp }),
    });
    ok(badExtract.ok === false && badExtract.code === 'ASR_AUDIO_FAILED', '抽音频失败透传 code');
  }
} finally {
  console.log(`将删除临时目录：${TMP}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-materials: ${passed} 项断言通过`);
