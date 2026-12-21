// P54-R6：高光片段（gate）。
// 纯逻辑 + 临时数据根创建（注入 probe/音频/切点/渲染）+ list/remove + CLI/B站错误。
// 真实 ffmpeg 30s/47s 样片另跑，产物在 _work/P54/clips/；本测试不碰真实 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-clips-'));
const TMP_GUARD = path.join(os.tmpdir(), 'genzai-video-clips-');
if (!DATA.startsWith(TMP_GUARD)) throw new Error(`临时目录越界：${DATA}`);
process.env.GENZAI_DATA_HOME = DATA;
const VIDEO = path.join(DATA, 'video');
const VIDEOS = path.join(VIDEO, 'videos');
fs.mkdirSync(VIDEOS, { recursive: true });

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
  else passed += 1;
}
const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
const jpeg = (pad = 32) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]), Buffer.alloc(pad, 0x20), Buffer.from([0xff, 0xd9])]);
const FIXED = Date.UTC(2026, 11, 6, 4, 0, 0);
const now = () => FIXED;

const {
  CLIPS_VERSION, CLIP_DEFAULT_WEIGHTS, CLIP_DEFAULT_OPTIONS, CLIP_MAX_BYTES,
  normalizeClipWeights, rmsBins, p95, lineScoreForWindow, scoreClipWindows,
  selectHighlightClips, clipsRoot, isInsideClipsRoot, createClips, listClips, removeClip,
} = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/clips.mjs');
const { parseClipsArgs, formatClipsHuman, runClipsCli } = await import('../plugins/dsh-genzai-sim-agi/tools/commands/video-clips.mjs');

const probeFor = (duration) => () => ({ ok: true, duration, width: 1280, height: 720, hasAudio: true });
const rmsFor = (duration, value = 1) => Array.from({ length: Math.ceil(duration) }, () => value);
function fakeRender({ start, end, dir, noCover }) {
  fs.mkdirSync(dir, { recursive: true });
  const clip = path.join(dir, 'clip.mp4');
  fs.writeFileSync(clip, Buffer.alloc(128, 0x41));
  let cover = '';
  if (!noCover) {
    cover = path.join(dir, 'cover.jpg');
    fs.writeFileSync(cover, jpeg(200));
  }
  return { ok: true, clip, cover, sizeBytes: 128 };
}

try {
  // ── 1) 纯函数：权重 / RMS / 窗口评分 ──
  {
    ok(CLIPS_VERSION === 1 && CLIP_MAX_BYTES === 200 * 1024 * 1024, '版本/200MB 上限');
    ok(CLIP_DEFAULT_WEIGHTS.energy === 0.45 && CLIP_DEFAULT_WEIGHTS.scene === 0.35 && CLIP_DEFAULT_WEIGHTS.line === 0.20, '默认权重 0.45/0.35/0.20');
    ok(CLIP_DEFAULT_OPTIONS.count === 3 && CLIP_DEFAULT_OPTIONS.minSec === 15 && CLIP_DEFAULT_OPTIONS.maxSec === 45, '默认 3 段/15–45s');
    const custom = normalizeClipWeights({ energy: 1, scene: 0, line: 0 });
    ok(custom.energy === 1 && custom.scene === 0 && custom.line === 0, '权重可配');
    ok(normalizeClipWeights({ energy: -1 }).energy === 0.45, '负权重回默认');
    ok(normalizeClipWeights({ energy: 0, scene: 0, line: 0 }).energy === 0.45, '全 0 权重回默认');
    ok(p95([1, 2, 3, 4, 5]) === 5 && p95([]) === 0, 'p95');

    const silence = Buffer.alloc(8000, 0);
    const tone = Buffer.alloc(8000);
    for (let i = 0; i < tone.length; i += 2) tone.writeInt16LE(i % 4 === 0 ? 20000 : -20000, i);
    const r0 = rmsBins(silence);
    const r1 = rmsBins(tone);
    ok(r0.rms.length === 1 && r0.rms[0] === 0, '空音频 RMS=0');
    ok(r1.rms.length === 1 && r1.rms[0] > 0.5, '正弦/方波 RMS > 0.5');

    const line = lineScoreForWindow([
      { t: 1, text: '哈哈哈哈，原来是这样！' },
      { t: 2, text: '其实结果很意外。' },
    ], 0, 4);
    ok(line.line > 0 && line.laugh > 0 && line.turn > 0 && line.punct > 0, '台词分含笑声/转折/标点');
    ok(lineScoreForWindow([], 0, 4).line === 0, '无字幕台词分 0');

    const flat = scoreClipWindows({ duration: 30, energy: rmsFor(30), cuts: [8.3, 16.7], lines: [] });
    ok(flat.windows.length === 30 && flat.stats.maxCuts === 1, '3s 窗/1s 步进 = 30 个窗口');
    ok(flat.windows.every((item) => item.line === 0), '无字幕所有窗口 line=0');
    ok(flat.windows.some((item) => item.energy > 0.9), '能量归一化');
    ok(flat.windows.some((item) => item.scene > 0), '切点归一化');
    const weighted = scoreClipWindows({ duration: 30, energy: rmsFor(30), cuts: [], lines: [], weights: { energy: 1, scene: 0, line: 0 } });
    ok(weighted.windows[0].score === weighted.windows[0].energy, '权重只算能量');
    ok(weighted.windows[0].score !== flat.windows[0].score, '自定义权重改变分数');
  }

  // ── 2) 选段：30s→2、47s→3、短片自适应/非重叠/snap ──
  {
    const windows30 = scoreClipWindows({ duration: 30, energy: rmsFor(30), cuts: [8.3, 16.7, 25], lines: [] }).windows;
    const sel30 = selectHighlightClips({ duration: 30, windows: windows30, cuts: [8.3, 16.7, 25], count: 3, minSec: 15, maxSec: 45 });
    ok(sel30.ok === true && sel30.clips.length === 2, '30s → 2 段');
    ok(sel30.shortFilm === true && /段数\/时长已收/.test(sel30.note), '30s 标 shortFilm + 说明');
    ok(sel30.countRequested === 3 && sel30.countEffective === 2 && sel30.minSec === 15, '30s 自适应 count/min');
    ok(sel30.clips.every((clip) => clip.endSec - clip.startSec >= 14.95), '每段 ≥15s（允许 0.05 误差）');
    ok(sel30.clips.every((clip, index) => index === 0 || clip.startSec >= sel30.clips[index - 1].endSec - 0.05), '段间不重叠');

    const windows47 = scoreClipWindows({ duration: 47, energy: rmsFor(47), cuts: [8.3, 16.7, 25, 33.3, 41.7], lines: [] }).windows;
    const sel47 = selectHighlightClips({ duration: 47, windows: windows47, cuts: [8.3, 16.7, 25, 33.3, 41.7], count: 3, minSec: 15, maxSec: 45 });
    ok(sel47.ok === true && sel47.clips.length === 3 && sel47.shortFilm === false, '47s → 3 段');
    ok(sel47.clips.every((clip) => clip.durationSec <= 45.05), '每段 ≤45s');
    ok(sel47.clips.every((clip, index) => index === 0 || clip.startSec >= sel47.clips[index - 1].endSec - 0.05), '47s 段间不重叠');

    const short = selectHighlightClips({ duration: 20, windows: scoreClipWindows({ duration: 20, energy: rmsFor(20) }).windows, count: 3, minSec: 15, maxSec: 45 });
    ok(short.ok === true && short.shortFilm === true && short.clips.length === 1, '20s 只能 1 段（shortFilm）');
    const tooShort = selectHighlightClips({ duration: 5, windows: [], count: 3, minSec: 15, maxSec: 45 });
    ok(tooShort.ok === false && tooShort.code === 'CLIPS_SELECT', '5s → CLIPS_SELECT');

    const snapped = selectHighlightClips({
      duration: 60,
      windows: scoreClipWindows({ duration: 60, energy: rmsFor(60), cuts: [20, 40] }).windows,
      cuts: [20, 40], count: 1, minSec: 15, maxSec: 45,
    });
    ok(snapped.ok === true && snapped.clips.length === 1, 'snap 切点仍出段');
    ok([20, 40].some((cut) => Math.abs(snapped.clips[0].startSec - cut) <= 5 || Math.abs(snapped.clips[0].endSec - cut) <= 5), '起止在切点 ≤5s 附近');
  }

  // ── 3) 本地片创建：30s→2、47s→3、meta/cover/无封面 ──
  {
    write(path.join(VIDEOS, 'a30.mp4'), 'video-a');
    write(path.join(VIDEOS, 'b47.mp4'), 'video-b');
    const common = { rows: [], cuts: [8.3, 16.7, 25], rms: rmsFor(30), render: fakeRender, now };
    const r30 = await createClips({ source: 'a30.mp4', count: 3, deps: { ...common, probe: probeFor(30) } });
    ok(r30.ok === true && r30.clips.length === 2, 'createClips 30s → 2');
    ok(r30.shortFilm === true && r30.stats.countEffective === 2, 'createClips 30s shortFilm/stats');
    ok(r30.clips.every((clip) => fs.existsSync(clip.clip) && fs.existsSync(clip.cover)), 'CLIP/COVER 文件存在');
    ok(r30.clips.every((clip) => isInsideClipsRoot(clip.clip)), '输出在 video/clips 内');
    const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(r30.clips[0].clip), 'meta.json'), 'utf8'));
    ok(meta.version === 1 && meta.id === r30.clips[0].id && meta.source.file === 'videos/a30.mp4', 'meta schema/source');
    ok(meta.startSec === 0 && meta.endSec === 15 && meta.sizeBytes === 128 && meta.shortFilm === true, 'meta 时间/大小/shortFilm');
    ok(typeof meta.reasons === 'object' && Array.isArray(meta.reasons.hitLines), 'meta reasons');
    ok(r30.stats.cuts >= 1 && r30.stats.windows === 30, 'stats windows/cuts');

    const r47 = await createClips({ source: 'b47.mp4', count: 3, deps: { ...common, probe: probeFor(47), cuts: [8.3, 16.7, 25, 33.3, 41.7], rms: rmsFor(47) } });
    ok(r47.ok === true && r47.clips.length === 3 && r47.shortFilm === false, 'createClips 47s → 3');
    ok(r47.clips.every((clip) => clip.durationSec <= 45.05), '47s 片段长度');
    const noCover = await createClips({ source: 'a30.mp4', count: 1, noCover: true, deps: { ...common, probe: probeFor(30) } });
    ok(noCover.ok === true && noCover.clips[0].cover === '', '--no-cover 不建封面');
    const fromTo = await createClips({ source: 'a30.mp4', count: 1, from: '00:05', to: '00:25', deps: { ...common, probe: probeFor(30), rms: rmsFor(20) } });
    ok(fromTo.ok === true && fromTo.clips[0].startSec >= 5 && fromTo.clips[0].endSec <= 25, '--from/--to 限制在窗口内');
    const weights = await createClips({ source: 'a30.mp4', count: 1, weights: { energy: 1, scene: 0, line: 0 }, deps: { ...common, probe: probeFor(30) } });
    ok(weights.ok === true && weights.stats.weights.energy === 1 && weights.stats.weights.scene === 0, '自定义权重进 stats');
  }

  // ── 4) 错误码 / 路径守门 / B站 ──
  {
    const bili = await createClips({ source: 'BV1YheXzrEAw' });
    ok(bili.ok === false && bili.code === 'CLIPS_SOURCE_LOCAL_ONLY' && /下载/.test(bili.hint), 'B站 → CLIPS_SOURCE_LOCAL_ONLY');
    const missing = await createClips({ source: 'nope.mp4', deps: { probe: probeFor(30), render: fakeRender } });
    ok(missing.ok === false && missing.code === 'CLIPS_SOURCE', '本地不存在 → CLIPS_SOURCE');
    const outside = await createClips({
      source: 'x.mp4',
      deps: { resolveLocal: () => ({ ok: true, file: path.join(DATA, 'outside.mp4'), name: 'x.mp4' }), probe: probeFor(30), render: fakeRender },
    });
    ok(outside.ok === false && outside.code === 'CLIPS_PATH', 'videos/ 外 → CLIPS_PATH');
    const probeBad = await createClips({ source: 'a30.mp4', deps: { probe: () => ({ ok: false, error: 'bad' }) } });
    ok(probeBad.ok === false && probeBad.code === 'CLIPS_PROBE', '探针失败 → CLIPS_PROBE');
    const zero = await createClips({ source: 'a30.mp4', deps: { probe: () => ({ ok: true, duration: 0 }) } });
    ok(zero.ok === false && zero.code === 'CLIPS_PROBE', '时长 0 → CLIPS_PROBE');
    const badTime = await createClips({ source: 'a30.mp4', from: 'bad', deps: { probe: probeFor(30) } });
    ok(badTime.ok === false && badTime.code === 'CLIPS_SELECT', '坏 --from → CLIPS_SELECT');
    const renderFail = await createClips({ source: 'a30.mp4', deps: { probe: probeFor(30), cuts: [], rms: rmsFor(30), render: () => ({ ok: false, error: 'ffmpeg boom' }) } });
    ok(renderFail.ok === false && renderFail.code === 'CLIPS_RENDER', '渲染失败 → CLIPS_RENDER');
    const sizeFail = await createClips({ source: 'a30.mp4', deps: { probe: probeFor(30), cuts: [], rms: rmsFor(30), render: () => ({ ok: false, code: 'CLIPS_SIZE', error: 'too big' }) } });
    ok(sizeFail.ok === false && sizeFail.code === 'CLIPS_SIZE', '超 200MB → CLIPS_SIZE');
  }

  // ── 5) list / remove（trash 不硬删）──
  {
    const listed = listClips();
    ok(listed.ok === true && listed.clips.length >= 4, 'listClips 列出已有片段');
    ok(listed.clips.every((clip) => /^clip-[0-9a-f]{10}$/.test(clip.id)), 'listClips id 形状');
    const badDir = write(path.join(clipsRoot(), 'clip-0000000000', 'meta.json'), '{bad');
    const withBad = listClips();
    ok(withBad.ok === true && withBad.warnings.some((warning) => /读不了/.test(warning)), '坏 meta 只警告');
    fs.rmSync(path.dirname(badDir), { recursive: true, force: true });

    const target = listed.clips[0];
    const removed = removeClip(target.id, { now });
    ok(removed.ok === true && fs.existsSync(removed.movedTo), 'remove 移到 trash');
    ok(!fs.existsSync(path.join(clipsRoot(), target.id)), 'remove 后 clips 目录不在');
    ok(removed.movedTo.includes(`trash${path.sep}`), 'trash 路径');
    ok(removeClip('clip-0000000000', { now }).code === 'CLIPS_NOT_FOUND', '不存在 → CLIPS_NOT_FOUND');
    ok(removeClip('../x', { now }).code === 'CLIPS_NOT_FOUND', '非法 id → CLIPS_NOT_FOUND');
  }

  // ── 6) CLI 参数 / 人话 / JSON / list/remove ──
  {
    const bili = parseClipsArgs(['BV1YheXzrEAw', '--count', '2', '--from', '00:05', '--to', '00:30', '--no-cover', '--json']);
    ok(bili.ok === true && bili.kind === 'bili' && bili.count === 2 && bili.from === '00:05' && bili.to === '00:30' && bili.noCover === true && bili.json === true, 'CLI BV 参数');
    const local = parseClipsArgs(['--local', 'a30.mp4', '--min', '10', '--max', '20']);
    ok(local.ok === true && local.kind === 'local' && local.minSec === 10 && local.maxSec === 20, 'CLI --local/--min/--max');
    ok(parseClipsArgs([]).ok === false, 'CLI 缺片源 → 错误');
    ok(parseClipsArgs(['a30.mp4']).ok === false, 'CLI 本地名必须 --local');
    ok(parseClipsArgs(['--local', 'a.mp4', '--bad']).ok === false, 'CLI 未知参数');
    ok(parseClipsArgs(['a.mp4', '--from', 'bad']).ok === false, 'CLI 坏时间');
    const list = parseClipsArgs(['--list', '--json']);
    ok(list.ok === true && list.action === 'list' && list.json === true, 'CLI --list');
    const rem = parseClipsArgs(['--remove', 'clip-1234567890']);
    ok(rem.ok === true && rem.action === 'remove' && rem.id === 'clip-1234567890', 'CLI --remove');

    const fake = {
      ok: true,
      source: { kind: 'local', file: 'videos/a30.mp4', durationSec: 30 },
      clips: [{ id: 'clip-abcdef0123', startSec: 0, endSec: 15, score: 0.5, clip: 'C:\\x\\clip.mp4', cover: 'C:\\x\\cover.jpg', reasons: { energy: 0.4, scene: 0.3, line: 0, hitLines: [] } }],
      shortFilm: true, note: '片短，段数/时长已收', stats: { windows: 30, cuts: 2, lines: 0, minSec: 15, maxSec: 45, ms: 10 },
    };
    const human = formatClipsHuman(fake);
    ok(human.includes('CLIP: C:\\x\\clip.mp4') && human.includes('COVER: C:\\x\\cover.jpg'), '人话 CLIP/COVER');
    ok(human.includes('时间 00:00–00:15') && human.includes('分数 0.500') && human.includes('STATS:'), '人话 时间/分数/STATS');
    const run = await runClipsCli({ argv: ['--local', 'a30.mp4', '--json'], deps: { createClips: async () => fake } });
    ok(run.ok === true && JSON.parse(run.text.join('\n')).clips.length === 1, 'CLI --json');
    const fail = await runClipsCli({ argv: ['--local', 'a30.mp4'], deps: { createClips: async () => ({ ok: false, code: 'CLIPS_SOURCE_LOCAL_ONLY', error: 'no', hint: 'download' }) } });
    ok(fail.ok === false && fail.exitCode === 3, 'CLI 错误退出码');
    const listRun = await runClipsCli({ argv: ['--list'], deps: { listClips: () => ({ ok: true, clips: [], warnings: [] }) } });
    ok(listRun.ok === true && /片段: 0 个/.test(listRun.text.join('\n')), 'CLI --list 人话');
    const remRun = await runClipsCli({ argv: ['--remove', 'clip-1234567890'], deps: { removeClip: () => ({ ok: true, id: 'clip-1234567890', movedTo: 'trash/x' }) } });
    ok(remRun.ok === true && /回收站/.test(remRun.text.join('\n')), 'CLI --remove 人话');
  }

  // ── 7) 输出根守门 ──
  {
    ok(isInsideClipsRoot(path.join(clipsRoot(), 'clip-1234567890', 'clip.mp4')), 'clips 根内放行');
    ok(!isInsideClipsRoot(path.join(VIDEO, 'clipsx', 'a.mp4')), '同前缀兄弟目录拒绝');
    ok(!isInsideClipsRoot(path.join(DATA, 'outside', 'a.mp4')), '外部路径拒绝');
    ok(clipsRoot() === path.join(VIDEO, 'clips'), 'clipsRoot 在 data/video');
  }
} finally {
  console.log(`临时数据根：${DATA}`);
  if (DATA.startsWith(TMP_GUARD)) fs.rmSync(DATA, { recursive: true, force: true });
  else console.error(`拒绝删除越界临时目录：${DATA}`);
}

if (process.exitCode) console.error(`\n❌ test-video-clips 失败（通过 ${passed} 项）`);
else console.log(`\n✅ test-video-clips: ${passed} 项断言通过`);
