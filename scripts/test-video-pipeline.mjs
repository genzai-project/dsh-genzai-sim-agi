// P53-R3：视频管线的纯函数与错误码（输出词法 / 九宫格规划 / 字幕条取点 / 顺序取帧窗口 / runVideo 参数边界）。
// 不跑 ffmpeg、不联网；runVideo 的失败路径在取源/规划前就返回。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-pipeline-'));
process.env.GENZAI_DATA_HOME = TMP;
fs.mkdirSync(path.join(TMP, 'videos'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'videos', 'a.mp4'), Buffer.alloc(2048, 0x41));

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const output = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/output.mjs');
const pipeline = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/pipeline.mjs');
const asr = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/asr.mjs');
const history = await import('../plugins/dsh-genzai-sim-agi/tools/lib/video/history.mjs');
const { parseWatchArgs } = await import('../plugins/dsh-genzai-sim-agi/tools/lib/frame-plan.mjs');

try {
  // ── 输出词法（debrief / MCP 回图依赖，不能改） ──
  ok(output.WATCH_PREFIXES.title === '标题:' && output.WATCH_PREFIXES.stats === 'STATS:', '固定前缀');
  assert.deepEqual(output.headerLines({
    title: 'T', owner: 'U', duration: 96, cid: 44160192449, qualityText: '720P', kind: 'bili',
  }), [
    '标题: T',
    'UP: U   时长: 96s   cid=44160192449',
    '实际画质: 720P',
    '取源方式: 直链逐点抽帧（不下载原片）',
  ], 'B站 头四行');
  assert.deepEqual(output.headerLines({
    title: '本地片', owner: '本地', duration: 47, cid: null, qualityText: '本地文件', kind: 'file',
  }), [
    '标题: 本地片',
    'UP: 本地   时长: 47s',
    '实际画质: 本地文件',
    '取源方式: 本地文件（不联网）',
  ], '本地头四行');
  ok(output.qualityLine({ qualityText: '1080P', dash: true, width: 1920, height: 1080 }) === '实际画质: 1080P（DASH 1920x1080）', 'DASH 画质后缀');
  ok(output.qualityLine({ qualityText: '' }) === '', '空画质省略整行');
  ok(output.subsLine('D:\\x\\a.jpg') === 'SUBS:  D:\\x\\a.jpg', 'SUBS 行保留两个空格（golden）');
  ok(output.sheetLine('D:\\x\\a.jpg') === 'SHEET: D:\\x\\a.jpg', 'SHEET 一个空格');
  ok(output.progressLine('2/4', '扫描切点') === 'PROGRESS 2/4 扫描切点', '进度行');
  ok(output.humanBytes(2048) === '2KB' && output.humanBytes(1.5 * 1024 * 1024) === '1.5MB', '人话字节');
  ok(output.statsLine({
    scanMs: 0.04, planMs: 0.5, renderMs: 19.04, totalSec: '20.3', tokens: 192, bytes: 183858, cache: 'miss', seq: true,
  }) === 'STATS: scan=0.0 plan=0.5 render=19.0 total=20.3 tokens=192 bytes=183858 hd=0 cache=miss seq=1', 'STATS 正常行');
  ok(output.statsLine({
    scanMs: 0, planMs: 0.2, renderMs: 2, totalSec: '2.3', tokens: 578, bytes: 175514, cache: 'hit', zoom: true,
  }) === 'STATS: scan=0.0 plan=0.2 render=2.0 total=2.3 tokens=578 bytes=175514 hd=0 cache=hit zoom=1', 'STATS zoom 行');
  ok(output.statsLine({
    scanMs: 1, planMs: 1, renderMs: 0, totalSec: '1.0', tokens: 1, bytes: 0, cache: 'miss', aborted: 'deadline',
  }).endsWith(' aborted=deadline'), 'STATS aborted 后缀');
  ok(output.elapsedLine({
    totalSec: '20.3', scanMs: 0.04, renderMs: 19.04, cells: '11 格', tokens: 192, imageBytes: 183858,
  }) === '耗时: 总 20.3s（扫描 0.0s / 渲染 19.0s）· 11 格 · 192 token · 图 180KB', '人话耗时行');
  ok(output.OUTPUT_PREFIX_RE.test('SHEET: x') && output.OUTPUT_PREFIX_RE.test('PROGRESS 1/4 x') && !output.OUTPUT_PREFIX_RE.test('台词: x'), '前缀判断');

  // ── 九宫格规划（纯） ──
  const u0 = pipeline.uniformPlan({ duration: 96, count: 9, start: 0, end: 96, uniform: true });
  ok(u0.times.length === 9 && u0.how.startsWith('等间隔（窗口 0.0–96.0s'), '--uniform 等间隔');
  const u1 = pipeline.uniformPlan({ duration: 96, count: 9, start: 0, end: 96, scenes: [10.4, 30.2], uniform: false });
  ok(u1.times.length === 9 && /吸附画面变化点（2 处/.test(u1.how), '转场吸附说明');
  const u2 = pipeline.uniformPlan({ duration: 96, count: 9, start: 0, end: 96, scenes: null, uniform: false });
  ok(/扫描超时\/失败/.test(u2.how), '扫描失败退回纯等间隔');
  const u3 = pipeline.uniformPlan({ duration: 96, count: 9, start: 0, end: 96, scenes: [], uniform: false });
  ok(/未检出画面变化/.test(u3.how), '窗口内无转场');
  ok(pipeline.cellStripTimes([{ from: 0, to: 10, frameAt: 5 }, { from: 10, to: 20, frameAt: 15 }], 0, 24).join(',') === '5,15', '字幕条按格中点');
  const many = Array.from({ length: 40 }, (_, i) => ({ from: i, to: i + 1, frameAt: i + 0.5 }));
  const sampled = pipeline.cellStripTimes(many, 0, 24);
  ok(sampled.length === 24 && sampled[0] === 0.5 && sampled[sampled.length - 1] === 39.5, '字幕条最多 24 行（保首尾）');

  // ── R7：ASR 分支（默认不跑；显式 --asr 才跑；字幕优先；行映射回全片时间轴） ──
  const asrDefault = pipeline.normalizeAsrOptions(null);
  ok(asrDefault.force === false && asrDefault.provider === 'auto' && asrDefault.language === 'zh', 'ASR 默认关');
  const asrOn = pipeline.normalizeAsrOptions({ force: true, provider: 'local-qwen', language: 'auto', contentKind: 'music' });
  ok(asrOn.force === true && asrOn.provider === 'local-qwen' && asrOn.language === 'auto', 'ASR 参数归一');
  ok(asr.shouldRunAsr({ force: true }, { ok: false }) === true, '字幕为空 + --asr → 跑');
  ok(asr.shouldRunAsr({ force: true }, { ok: true }) === false, '有字幕 → 字幕优先');
  ok(asr.shouldRunAsr({ force: false }, { ok: false }) === false, '没有 --asr → 不跑（R8 才自动）');
  const mapped = asr.asrLinesFromResult({
    ok: true, provider: 'local-sensevoice', segments: [{ from: 1, to: 2.5, text: '甲' }],
  }, { offset: 40 });
  ok(mapped.ok === true && mapped.lines[0].from === 41 && mapped.lines[0].to === 42.5 && mapped.source === 'asr-sensevoice', 'ASR 行加回窗口起点');
  const watchAsr = parseWatchArgs(['BV1xx411c7mD', '--asr']);
  ok(watchAsr.asr === true && watchAsr.noAsr === false && watchAsr.asrProvider === '', '--asr 解析');
  ok(parseWatchArgs(['BV1', '--no-asr']).noAsr === true, '--no-asr 解析');
  ok(parseWatchArgs(['BV1', '--asr', '--asr-provider', 'qwen']).asrProvider === 'qwen', '--asr-provider 解析');
  const pipelineSrc = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/tools/lib/video/pipeline.mjs', import.meta.url), 'utf8');
  ok(pipelineSrc.includes('resolveAsrSubtitles') && pipelineSrc.includes('shouldRunAsr') && pipelineSrc.includes('videoAsrSubsRoot'), 'pipeline 接 ASR（显式）');
  ok(pipelineSrc.includes("linesDir = subInfo.asr ? videoAsrSubsRoot() : videoSubsRoot()"), 'ASR 行落 data/video/subs');

  // ── R8：自动听决策（字幕优先 / 长片跳过 / --asr 覆盖 / cloud 默认关） ──
  const autoOn = pipeline.normalizeAsrOptions({ enabled: true, auto: true, autoMaxSec: 1800, provider: 'auto', cloud: false });
  ok(autoOn.auto === true && autoOn.autoMaxSec === 1800 && autoOn.cloud === false, 'R8 自动听参数归一');
  ok(asr.asrDecision(autoOn, { ok: false }, { durationSec: 60 }).run === true, '无字幕 + auto → 跑');
  ok(asr.asrDecision(autoOn, { ok: true }, { durationSec: 60 }).run === false, '有字幕 → 不跑');
  ok(asr.asrDecision({ ...autoOn, noAsr: true }, { ok: false }, { durationSec: 60 }).reason === 'disabled', '--no-asr 关');
  ok(asr.asrDecision(autoOn, { ok: false }, { durationSec: 1801 }).reason === 'too-long', '长片自动跳过');
  ok(asr.asrDecision({ ...autoOn, force: true }, { ok: false }, { durationSec: 1801 }).run === true, '显式 --asr 覆盖长片');
  ok(parseWatchArgs(['BV1', '--kind', 'music']).kind === 'music', 'watch --kind music');
  const pipelineSrc8 = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/tools/lib/video/pipeline.mjs', import.meta.url), 'utf8');
  ok(pipelineSrc8.includes('asrDecision') && pipelineSrc8.includes('台词来源') && pipelineSrc8.includes('超过自动识别上限'), 'pipeline 接自动听/来源/长片提示');

  // ── 顺序取帧窗口（31s 回归线） ──
  ok(pipeline.shouldRunSequential(false, 96, 'mid') === true, '96s 顺序取帧');
  ok(pipeline.shouldRunSequential(false, 31, 'mid') === false, '31s 仍走逐点（回归线）');
  ok(pipeline.shouldRunSequential(false, 32, 'mid') === false && pipeline.shouldRunSequential(false, 33, 'mid') === true, '32s 边界（>32 才顺序）');
  ok(pipeline.shouldRunSequential(false, 240, 'mid') === true && pipeline.shouldRunSequential(false, 241, 'mid') === false, '240s 上限');
  ok(pipeline.shouldRunSequential(false, 96, 'sharp') === false, 'sharp 不走顺序');
  ok(pipeline.shouldRunSequential(true, 96, 'mid') === false, '本地片不走顺序');

  // ── runVideo：没有片源 / 参数错 / 列表 ──
  const noSrc = await pipeline.runVideo({}, { args: parseWatchArgs(['BV1xx411c7mD']), watchOpts: {} });
  ok(!noSrc.ok && noSrc.exitCode === 2 && noSrc.errors.some((e) => /没有片源/.test(e)), '没有片源 exit 2');

  const fakeSrc = {
    id: 'BV1xx411c7mD', kind: 'bili', title: 'T', owner: 'U', duration: 96, cid: 1, aid: '2', upMid: '3',
    qualityText: '720P', video: { kind: 'url', url: 'https://example.invalid/x.mp4', headers: '' },
    fallbacks: [], meta: { bvid: 'BV1xx411c7mD', cid: 1, local: false },
    subtitles: async () => ({ ok: false, lines: [], source: '', error: 'no' }),
  };
  const badAt = await pipeline.runVideo({ src: fakeSrc, ffmpeg: '' }, {
    args: parseWatchArgs(['BV1xx411c7mD', '--at', 'xx']), watchOpts: {},
  });
  ok(!badAt.ok && badAt.exitCode === 2 && badAt.errors.some((e) => /--at 不是合法时间/.test(e)), '--at 非法 exit 2');
  ok(badAt.text[0] === '标题: T' && badAt.text.includes('取源方式: 直链逐点抽帧（不下载原片）'), '出错前已打印头四行');
  const both = await pipeline.runVideo({ src: fakeSrc, ffmpeg: '' }, {
    args: parseWatchArgs(['BV1xx411c7mD', '--at', '00:01', '--cell', '2']), watchOpts: {},
  });
  ok(!both.ok && both.exitCode === 2 && both.errors.some((e) => /只能给一个/.test(e)), '--at/--cell 互斥 exit 2');

  const list = await pipeline.runVideo({ ffmpeg: '' }, { mode: 'list', args: {}, watchOpts: {} });
  ok(list.ok && list.text.some((line) => /本地视频目录:/.test(line)) && list.text.some((line) => /a\.mp4/.test(line)), '--list-local 出清单');

  // ── 历史开关（--no-history / 父命令 / 来源） ──
  ok(history.historyEnabled({ noHistory: true }) === false, '--no-history 不写');
  ok(history.historyEnabled({ env: { SURFCORE_WATCH_PARENT: '1' } }) === false, '父命令在跑不写');
  ok(history.historyEnabled({ env: {} }) === true, '默认写');
  ok(history.historySource({ SURFCORE_WATCH_SOURCE: 'debrief' }) === 'debrief' && history.historySource({}) === 'watch', '历史来源');
  const skipped = history.appendWatchSafe({ bvid: 'BV1xx411c7mD', title: 'x' }, { noHistory: true });
  ok(skipped.ok === false && skipped.skipped === 'disabled', 'appendWatchSafe 尊重 --no-history');
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-pipeline: ${passed} 项断言通过`);
