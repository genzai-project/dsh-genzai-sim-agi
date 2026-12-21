#!/usr/bin/env node
/**
 * 标签：gate（纯数据/纯函数 + mock 边车；不联网、不加载模型、不碰真实 data/）
 *
 * P54-R10：CLAP 语义标签扩到 情绪 20 / 乐器 20 / 流派 10 / 场景 10。
 * 钉住：
 *   · 词表四组数量、键/中文/英文/prompt 都齐全、prompt 全局唯一、中英映射；
 *   · `aggregateClapLabels` 按组取 top3（降序/去重取最大/忽略未知/空结果）；
 *   · `analyzeMusic` 在 CLAP 未就绪时 `clap.ready=false`、四组为空、BPM/调性照常、不调 /music/clap、不落缓存；
 *   · CLAP 就绪时把 60 条英文 prompt 发给边车，四组 top3 进结果与 `data/music/tags/<hash>.json`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-music-clap-'));
if (!TMP.startsWith(path.join(os.tmpdir(), 'genzai-music-clap-'))) throw new Error(`临时目录越界：${TMP}`);
process.env.GENZAI_DATA_HOME = TMP;
process.env.GENZAI_VIDEO_ROOT = path.join(TMP, 'video-root');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const labels = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/music-labels.mjs');
const identity = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/identity.mjs');
const music = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/music.mjs');

const dataTmp = path.join(TMP, 'video', 'tmp');
fs.mkdirSync(dataTmp, { recursive: true });
const fakeWav = path.join(dataTmp, 'input.wav');
fs.writeFileSync(fakeWav, 'RIFF0000WAVEfmt ');
const source = { id: 'BV1clap', duration: 30, video: { kind: 'file', file: fakeWav } };
const sourceId = identity.sourceIdentity(source);

try {
  // ── 1) 词表形状 ──────────────────────────────────────────────────────────
  ok(labels.MUSIC_LABEL_GROUPS.join(',') === 'emotion,instruments,genre,scene', '四组固定顺序');
  ok(labels.MUSIC_LABELS.emotion.length === 20, '情绪 20 条');
  ok(labels.MUSIC_LABELS.instruments.length === 20, '乐器 20 条');
  ok(labels.MUSIC_LABELS.genre.length === 10, '流派 10 条');
  ok(labels.MUSIC_LABELS.scene.length === 10, '场景 10 条');
  ok(labels.MUSIC_LABEL_PROMPTS.length === 60, '英文 prompt 共 60 条');
  ok(labels.MUSIC_LABEL_TOP_N === 3, '默认 top3');

  const all = labels.MUSIC_LABEL_GROUPS.flatMap((group) => labels.MUSIC_LABELS[group].map((item) => ({ group, ...item })));
  ok(all.length === 60, '词表条目总数 60');
  ok(all.every((item) => item.key && item.label && item.en && item.prompt), '每条都有 key/label/en/prompt');
  ok(all.every((item) => /[\u4e00-\u9fff]/.test(item.label)), 'label 都是中文（显示用）');
  ok(all.every((item) => /^[a-z0-9][a-z0-9 -]*$/.test(item.en) && /^[a-z0-9][a-z0-9 -]*$/.test(item.prompt)), 'en/prompt 都是英文小写短语');
  ok(new Set(all.map((item) => item.prompt)).size === 60, 'prompt 全局唯一（不串组）');
  ok(new Set(all.map((item) => `${item.group}:${item.key}`)).size === 60, '组内 key 唯一');
  ok(new Set(all.map((item) => `${item.group}:${item.label}`)).size === 60, '组内中文标签唯一');
  ok(labels.labelGroupOf('solo piano')?.group === 'instruments' && labels.labelGroupOf('solo piano')?.item.label === '钢琴', '中英映射：solo piano → 钢琴');
  ok(labels.labelGroupOf('  SOLO PIANO  ')?.item.label === '钢琴', '映射大小写/空白不敏感');
  ok(labels.labelGroupOf('piano') === null && labels.labelGroupOf('') === null && labels.labelGroupOf(null) === null, '未知/空 prompt 返回 null');

  // ── 2) 聚合 top3 ─────────────────────────────────────────────────────────
  const raw = [
    { label: 'solo piano', score: 0.81 },
    { label: 'string ensemble', score: 0.62 },
    { label: 'violin', score: 0.55 },
    { label: 'cello', score: 0.41 },
    { label: 'pop music', score: 0.7 },
    { label: 'healing and soothing music', score: 0.66 },
    { label: 'not in the vocabulary', score: 0.99 },
    { label: 'solo piano', score: 0.9 },
    { label: 'solo piano', score: 0.2 },
    { label: 'drum kit', score: 'nope' },
  ];
  const groups = labels.aggregateClapLabels(raw);
  ok(groups.instruments.length === 3, '乐器组截到 top3');
  ok(groups.instruments[0].label === '钢琴' && groups.instruments[0].score === 0.9, '重复 prompt 取最高分并排第一');
  ok(groups.instruments[1].label === '弦乐' && groups.instruments[2].label === '小提琴', '乐器按分数降序');
  ok(groups.genre.length === 1 && groups.genre[0].label === '流行', '流派组只保留命中的');
  ok(groups.emotion.length === 1 && groups.emotion[0].label === '治愈', '情绪组映射中文');
  ok(groups.scene.length === 0, '没命中的组是空数组');
  ok(groups.matched === 6 && groups.ignored === 2, 'matched/ignored 统计（未知 + 非数字）');
  ok(JSON.stringify(groups.emotion[0]) === JSON.stringify({ label: '治愈', key: 'healing', score: 0.66 }), '聚合项形状 {label,key,score}');
  ok(labels.aggregateClapLabels([]).emotion.length === 0 && labels.aggregateClapLabels(null).instruments.length === 0, '空/非法输入安全');
  const top1 = labels.aggregateClapLabels(raw, { top: 1 });
  ok(top1.instruments.length === 1 && top1.instruments[0].label === '钢琴', 'top 可调');
  ok(raw[0].score === 0.81 && raw.length === 10, '聚合不改输入');

  const clamped = labels.normalizeLabelGroups({
    emotion: [{ label: '治愈', score: 3 }, { label: '', score: 0.5 }, { label: '温暖', score: -1 }],
    instruments: 'bad',
  });
  ok(clamped.emotion.length === 2 && clamped.emotion[0].score === 1 && clamped.emotion[1].score === 0, '归一钳制 0–1、过滤空 label');
  ok(clamped.instruments.length === 0 && clamped.genre.length === 0, '缺组/坏组 → 空数组');
  ok(labels.labelGroupSummary(groups).includes('情绪 治愈') && labels.labelGroupSummary(groups).includes('乐器 钢琴/弦乐/小提琴'), '一句话摘要按组拼');
  ok(labels.labelGroupSummary({}) === '', '全空摘要为空串');

  // ── 3) analyzeMusic：CLAP 未就绪 ────────────────────────────────────────
  const posts = [];
  const readyHealth = { ok: true, body: { music: { librosa: true, clap: true, clapCheckpoint: true } } };
  const missingHealth = { ok: true, body: { music: { librosa: true, clap: true, clapCheckpoint: false, clapError: '' } } };
  const makeDeps = (overrides = {}) => ({
    musicHealth: async () => missingHealth,
    sidecarPost: async (opts) => {
      posts.push({ pathname: opts.pathname, body: opts.body });
      if (opts.pathname === '/music/tags') {
        return { ok: true, status: 200, body: { bpm: 128.5, key: 'A', loudness: -14.2, voice: 0.48, duration: 30, source: 'librosa' }, ms: 11 };
      }
      return { ok: true, status: 200, body: { labels: [] }, ms: 9 };
    },
    transcribe: async () => ({ ok: true, event: 'BGM', provider: 'local-sensevoice', model: 'SenseVoiceSmall-int8', ms: 12 }),
    stageWav: () => ({ ok: true, file: fakeWav, staged: false }),
    probeDuration: () => 30,
    log: () => {},
    ...overrides,
  });

  {
    posts.length = 0;
    const result = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 30, withClap: true, deps: makeDeps(),
      cacheDir: path.join(TMP, 'cache-missing'),
    });
    ok(result.ok === true, 'CLAP 未就绪时标签仍成功');
    ok(result.bpm === 128.5 && result.key === 'A', 'CLAP 未就绪不影响 BPM/调性');
    ok(result.clap.ok === false && result.clap.ready === false && result.clap.code === 'CLAP_CKPT_MISSING', 'clap.ready=false + 可读缺项');
    ok(result.emotion.length === 0 && result.instruments.length === 0 && result.genre.length === 0 && result.scene.length === 0, '四组为空');
    ok(result.labels.length === 0, 'labels 为空');
    ok(posts.some((post) => post.pathname === '/music/clap') === false, '未就绪不调 /music/clap');
    ok(result.notes.some((note) => note.includes('可选')), 'notes 明确可选');
    const key = music.musicCacheKey({ sourceId: sourceId.id, sourceStamp: sourceId.stamp, from: 0, to: 30, withClap: true, withEvents: true });
    ok(fs.existsSync(music.musicCacheFile(key, { dir: path.join(TMP, 'cache-missing') })) === false, 'CLAP 未就绪不落缓存');
  }

  // ── 4) analyzeMusic：CLAP 就绪 → 60 prompt + 四组 top3 + 缓存 ────────────
  {
    posts.length = 0;
    const replyLabels = [
      { label: 'solo piano', score: 0.84 },
      { label: 'string ensemble', score: 0.61 },
      { label: 'violin', score: 0.58 },
      { label: 'cello', score: 0.4 },
      { label: 'pop music', score: 0.71 },
      { label: 'acoustic folk music', score: 0.52 },
      { label: 'healing and soothing music', score: 0.67 },
      { label: 'bedtime sleep music', score: 0.63 },
    ];
    const deps = makeDeps({
      musicHealth: async () => readyHealth,
      sidecarPost: async (opts) => {
        posts.push({ pathname: opts.pathname, body: opts.body });
        if (opts.pathname === '/music/tags') {
          return { ok: true, status: 200, body: { bpm: 96, key: 'C', loudness: -20.1, voice: 0.32, duration: 30, source: 'librosa' }, ms: 10 };
        }
        return { ok: true, status: 200, body: { labels: replyLabels }, ms: 45 };
      },
    });
    const dir = path.join(TMP, 'cache-ready');
    const result = await music.analyzeMusic({ source, wav: fakeWav, from: 0, to: 30, withClap: true, deps, cacheDir: dir });
    const clapPost = posts.find((post) => post.pathname === '/music/clap');
    ok(Boolean(clapPost), '就绪时调 /music/clap');
    ok(clapPost.body.labels.length === 60, '请求带全部 60 条英文 prompt');
    ok(clapPost.body.labels[0] === 'healing and soothing music' && clapPost.body.labels.includes('solo piano'), 'prompt 顺序/内容来自词表');
    ok(result.clap.ok === true && result.clap.ready === true, 'clap.ready=true');
    ok(result.instruments.length === 3 && result.instruments[0].label === '钢琴' && result.instruments[1].label === '弦乐', '乐器 top3 聚合');
    ok(result.genre[0].label === '流行' && result.genre.length === 2, '流派 top（两条）');
    ok(result.emotion[0].label === '治愈', '情绪 top1');
    ok(result.scene[0].label === '睡前', '场景 top1');
    const key = music.musicCacheKey({ sourceId: sourceId.id, sourceStamp: sourceId.stamp, from: 0, to: 30, withClap: true, withEvents: true });
    const cachedFile = music.musicCacheFile(key, { dir });
    ok(fs.existsSync(cachedFile) === true, 'CLAP 成功落缓存');
    const cached = JSON.parse(fs.readFileSync(cachedFile, 'utf8'));
    ok(cached.emotion?.[0]?.label === '治愈' && cached.instruments?.[0]?.label === '钢琴', '缓存写四组 top3');
    ok(cached.clap?.ready === true && Array.isArray(cached.clap?.labels) && cached.clap.labels.length === 8, '缓存写 clap.ready/labels');

    const before = posts.length;
    const hit = await music.analyzeMusic({ source, wav: fakeWav, from: 0, to: 30, withClap: true, deps, cacheDir: dir });
    ok(hit.cached === true && posts.length === before, '缓存命中不再调边车');
    ok(hit.emotion?.[0]?.label === '治愈' && hit.scene?.[0]?.label === '睡前', '缓存命中返回四组');
  }

  // ── 5) CLAP 调用失败：可读失败但不拖垮 BPM/调性 ─────────────────────────
  {
    posts.length = 0;
    const deps = makeDeps({
      musicHealth: async () => readyHealth,
      sidecarPost: async (opts) => {
        posts.push({ pathname: opts.pathname, body: opts.body });
        if (opts.pathname === '/music/tags') {
          return { ok: true, status: 200, body: { bpm: 120, key: 'D', duration: 30, source: 'librosa' }, ms: 8 };
        }
        return { ok: false, status: 503, code: 'CLAP_FAILED', error: 'CLAP 推理失败', hint: '看边车日志' };
      },
    });
    const result = await music.analyzeMusic({
      source, wav: fakeWav, from: 0, to: 30, withClap: true, deps, cacheDir: path.join(TMP, 'cache-fail'),
    });
    ok(result.ok === true && result.bpm === 120, 'CLAP 失败时标签仍成功');
    ok(result.clap.ok === false && result.clap.ready === false && result.clap.code === 'CLAP_FAILED', 'CLAP 失败给可读 code');
    ok(result.instruments.length === 0 && result.emotion.length === 0, '失败时四组为空');
  }
} finally {
  if (TMP.startsWith(path.join(os.tmpdir(), 'genzai-music-clap-'))) {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
}

console.log(`✅ test-music-clap: ${passed} 项断言通过`);
