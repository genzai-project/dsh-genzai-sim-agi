// P47-R5：watch-video / debrief 的参数边界与默认切换（默认分镜，--uniform 回旧路）。
// 纯函数 + 静态接线检查，不联网、不出图。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  parseWatchArgs, parseGrid, resolveWatchMode, BURN_MODES, PICK_MODES,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/frame-plan.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

// ── 默认与旧路 ──
const def = parseWatchArgs(['BV1xx411c7mD']);
ok(def.storyboard === true, '默认分镜');
ok(resolveWatchMode(def).mode === 'storyboard', '默认入口 = storyboard');
const uni = parseWatchArgs(['BV1xx411c7mD', '--uniform']);
ok(uni.uniform === true && resolveWatchMode(uni).mode === 'uniform', '--uniform 回旧九宫格');
ok(resolveWatchMode(uni).notice === '', '只给 --uniform 不提示冲突');
ok(uni.storyboardGiven === false, '默认分镜不算显式 --storyboard');
const both = parseWatchArgs(['BV1xx411c7mD', '--uniform', '--storyboard']);
ok(both.storyboardGiven === true && resolveWatchMode(both).mode === 'uniform' && resolveWatchMode(both).notice.includes('--uniform'), '同给 --uniform/--storyboard 时 --uniform 优先并提示');
ok(resolveWatchMode({ storyboard: true }).mode === 'storyboard' && resolveWatchMode({ storyboard: false }).mode === 'uniform',
  'storyboard 布尔两种都正确');

// ── --grid 只在 uniform 下生效（解析层保留 gridGiven，命令层提示） ──
const gridStory = parseWatchArgs(['BV1', '--grid', '4x4']);
ok(gridStory.grid === '4x4' && gridStory.gridGiven === true, '显式 --grid 记下来');
const gridLegacy = parseWatchArgs(['BV1', '4x4', '--uniform']);
ok(gridLegacy.grid === '4x4' && gridLegacy.uniform, '旧写法 BV 4x4 --uniform 仍解析');
ok(parseGrid('4x4').cols === 4, '4x4 合法');

// ── 新旗标 ──
const local = parseWatchArgs(['--local', '我的 录屏.mp4']);
ok(local.local === '我的 录屏.mp4' && local.bvid === '' && !local.listLocal, '--local 文件名（可带空格）');
const list = parseWatchArgs(['--list-local']);
ok(list.listLocal === true && list.bvid === '' && list.local === '', '--list-local 不需要 BV');
const bothLocal = parseWatchArgs(['--local', 'a.mp4', '--list-local']);
ok(bothLocal.local === 'a.mp4' && bothLocal.listLocal, '两个本地入口都能解析（命令层拒绝同给）');
const sub = parseWatchArgs(['BV1', '--no-subtitle', '--no-strip']);
ok(sub.noSubtitle === true && sub.noStrip === true, '--no-subtitle/--no-strip');
const subFile = parseWatchArgs(['BV1', '--subtitle-file', 'D:\\subs\\a.json']);
ok(subFile.subtitleFile === 'D:\\subs\\a.json', '--subtitle-file 透传');
const extra = parseWatchArgs([
  'BV1', '--burn', 'index+time', '--pick', 'sharp', '--budget', '360000', '--max-cells', '20',
]);
ok(extra.burn === 'index+time' && extra.pick === 'sharp' && extra.budget === 360000 && extra.maxCells === 20,
  '--burn/--pick/--budget/--max-cells');
ok(BURN_MODES.includes('index') && PICK_MODES.includes('mid'), 'burn/pick 白名单');
const audio = parseWatchArgs(['BV1', '--audio']);
ok(audio.audio === true, '--audio 解析（R5 只接参数，默认关）');
// P49-R2：扫描缓存开关（默认开；--no-scan-cache 只解析成布尔）
const noCache = parseWatchArgs(['BV1', '--no-scan-cache']);
ok(noCache.noScanCache === true && noCache.unknown.length === 0, '--no-scan-cache 解析');
ok(parseWatchArgs(['BV1']).noScanCache === false, '默认使用扫描缓存');
// P49-R2：单帧放大参数（互斥/范围在命令层；这里只钉解析）
const zoomAt = parseWatchArgs(['BV1', '--at', '03:29']);
ok(zoomAt.at === '03:29' && zoomAt.cell === null, '--at 解析');
const zoomCell = parseWatchArgs(['BV1', '--cell', '3']);
ok(zoomCell.cell === 3 && zoomCell.at === '', '--cell 3 解析');
ok(parseWatchArgs(['BV1', '--cell', '0']).cell === null && parseWatchArgs(['BV1', '--cell', '0']).unknown.includes('cell'), '--cell 0 非法');
ok(parseWatchArgs(['BV1', '--cell', '3.5']).unknown.includes('cell'), '--cell 非整数非法');
// P49-R3：--hd / --no-progress
ok(parseWatchArgs(['BV1', '--hd']).hd === true && parseWatchArgs(['BV1']).hd === false, '--hd 解析/默认关');
ok(parseWatchArgs(['BV1', '--no-progress']).noProgress === true && parseWatchArgs(['BV1']).noProgress === false,
  '--no-progress 解析/默认开进度');
// P49-R4：--compare-sequential 调试开关
ok(parseWatchArgs(['BV1', '--compare-sequential']).compareSequential === true
  && parseWatchArgs(['BV1']).compareSequential === false, '--compare-sequential 解析/默认关');

// ── 旧参数保留 ──
const old = parseWatchArgs(['BV1', '4x4', 'D:\\out', '--from', '05:00', '--to', '08:00', '--keep-mp4', '--max-mb', '50', '--substrip', '5', '--no-history']);
ok(old.grid === '4x4' && old.outDir === 'D:\\out' && old.from === '05:00' && old.to === '08:00', '旧位置参数/窗口');
ok(old.keepMp4 && old.maxMb === 50 && old.substrip === '5' && old.noHistory, '--keep-mp4/--max-mb/--substrip/--no-history');
ok(parseWatchArgs(['BV1', '--substrip']).substrip === '7', '裸 --substrip 仍默认 7');
ok(parseWatchArgs(['BV1', '--nope']).unknown.includes('nope'), '未知旗标进 unknown');

// ── 接线（静态）：bili-watch 薄壳 / video 核心 / debrief / MCP ──
const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const watchShell = read('plugins/dsh-genzai-sim-agi/tools/commands/bili-watch.mjs');
ok(watchShell.split(/\r?\n/).length <= 300, `bili-watch 薄壳 ≤300 行（实际 ${watchShell.split(/\r?\n/).length}）`);
const watch = [
  'plugins/dsh-genzai-sim-agi/tools/commands/bili-watch.mjs',
  'plugins/dsh-genzai-sim-agi/tools/lib/video/watch-cli.mjs',
  'plugins/dsh-genzai-sim-agi/tools/lib/video/pipeline.mjs',
  'plugins/dsh-genzai-sim-agi/tools/lib/video/adapters/bili.mjs',
  'plugins/dsh-genzai-sim-agi/tools/lib/video/adapters/local.mjs',
  'plugins/dsh-genzai-sim-agi/tools/lib/video/output.mjs',
].map(read).join('\n');
ok(watch.includes('resolveWatchMode(args)') && watch.includes("mode === 'storyboard'"), 'core 用统一入口模式');
ok(watch.includes('--uniform') && watch.includes('分镜模式忽略 --grid'), 'core 有 --uniform 与 --grid 提示');
ok(watch.includes('listLocalVideos') && watch.includes('resolveLocalVideo') && watch.includes('findSidecar'), 'core 接本地视频/列表/sidecar');
ok(watch.includes("args.listLocal") && watch.includes("args.local"), 'core 有 --list-local / --local');
ok(watch.includes('readScanCache') && watch.includes('writeScanCache') && watch.includes('scanCacheKey'),
  'core 接扫描缓存读/写/key');
ok(watch.includes('cache=${cache}'), 'STATS 里带 cache=hit|miss');
ok(watch.includes('扫描: 复用缓存'), '缓存命中打印「扫描: 复用缓存」');
ok(watch.includes('pickZoomTarget') && watch.includes('pullFrameRaw') && watch.includes('zoomFileName'),
  'core 接单帧放大（选格/取帧/命名）');
ok(watch.includes("mode: 'zoom'") && watch.includes('zoom: {'), 'core 记 mode=zoom + 嵌套 zoom');
ok(watch.includes('--at 与 --cell 只能给一个'), '--at/--cell 互斥提示存在');
// P49-R3：LINES / 285s 安全网 / --hd 降档
ok(watch.includes('linesLine') && watch.includes('videoSubsRoot'), 'core 落盘 LINES（shots/subs）');
ok(watch.includes('aborted=') && watch.includes("reason = 'deadline'") && watch.includes('HARD_DEADLINE_MS'),
  'core 有 285s 安全网与 aborted 标记');
ok(watch.includes('reencodeDownscale') && watch.includes('STORYBOARD_TOO_LARGE'), 'core 有 HD 降档/超限报错');
ok(watch.includes('PROGRESS') && watch.includes('noProgress'), 'core 有进度行与 --no-progress');
// P49-R4：DASH 高清源 / 顺序取帧 / 慢源 fallback / 调试对比
ok(watch.includes('resolvePlayInfoHigh') && watch.includes('wantsHighSource'), 'core 接 DASH 高清源（--at/--cell/--hd）');
ok(watch.includes('fallbackSourcesForPlay') && watch.includes('onSlow') && watch.includes('reportSlow'), 'core 接慢源 fallback 与 SLOW 回调');
ok(watch.includes('renderStoryboardSequential') && watch.includes('SLOW: sequential-fallback'),
  'core 接顺序取帧与回退标记');
ok(watch.includes('SEQ-COMPARE') && watch.includes('compareSequential'), 'core 有 --compare-sequential 对比行');
ok(watch.includes('SLOW: skipped') && watch.includes('seq=1'), 'SLOW skipped 与 STATS seq=1');
ok(watch.includes('SEQ_MIN_SPAN_SEC') && watch.includes('SEQ_MAX_SPAN_SEC'), '顺序取帧窗口上下限接线');
// P49-R5：watch.* 配置接线 + debrief 透传 --hd/--at/--cell
ok(watch.includes('normalizeWatchConfig(config().watch)') && watch.includes('applyWatchDefaults') && watch.includes('watchOpts.hd'),
  'core 读 watch.* 并合并 flag');
const debriefSrc = read('plugins/dsh-genzai-sim-agi/tools/commands/debrief.mjs');
ok(debriefSrc.includes('295000'), 'debrief 子进程超时 295s');
ok(debriefSrc.includes('shouldForwardWatchLine') && debriefSrc.includes('formatStatsHuman'), 'debrief 转发 STATS 并打人话耗时');
ok(debriefSrc.includes("index: watchRecord.index"), 'debrief 观看历史写 index');
ok(watch.includes("mode: 'storyboard'") && watch.includes('cellCount') && watch.includes('imageBytes') && watch.includes('hasLines'),
  'core 分镜写观看历史字段');
ok(watch.includes('loaded.empty') && watch.includes('不抓 B站'), '--subtitle-file 空文件不回退抓 B站');

const debrief = read('plugins/dsh-genzai-sim-agi/tools/commands/debrief.mjs');
ok(debrief.includes("'--uniform'") && debrief.includes("'--grid'"), 'debrief 透传 --uniform/--grid');
ok(debrief.includes("'--no-strip'") && debrief.includes("'--burn'") && debrief.includes("'--pick'"), 'debrief 透传 --no-strip/--burn/--pick');
ok(debrief.includes("'--budget'") && debrief.includes("'--max-cells'"), 'debrief 透传 --budget/--max-cells');
ok(debrief.includes("subLinesReady") && debrief.includes("'--subtitle-file'"), 'debrief 字幕抓一次后透传文件');
ok(debrief.includes("'--no-subtitle'"), 'debrief 0 句时显式 --no-subtitle');
ok(debrief.includes('INDEX') && debrief.includes('readFileSync(watchRecord.index'), 'debrief ⑥ 打印 INDEX 全文');
ok(debrief.includes("mode: opt['no-frames'] ? 'meta' : storyboard ? 'storyboard' : 'full'"), 'debrief 观看历史 mode 切 storyboard');
ok(debrief.includes("'--hd'") && debrief.includes("'--at'") && debrief.includes("'--cell'"),
  'debrief 透传 --hd/--at/--cell');
ok(debrief.includes('watchRecord.zoom') && debrief.includes("startsWith('AT:')"), 'debrief 认 AT: 为单帧');

const mcp = read('src/mcp-snowluma-safe.js');
ok(mcp.includes('collectWatchImages') && mcp.includes('withImages') && mcp.includes('resolveBiliShotsRoots'),
  'MCP 仍按 withImages 回图（张数/体积在 bili-cli-images 里）');
const images = read('src/bili-cli-images.js');
ok(images.includes('maxImages: 2') || images.includes('maxImages: 2,'), '回图上限仍是 2 张');
ok(images.includes("KIND_RANK") && images.includes('SHEET: 0'), 'SHEET 优先于 SUBS');

console.log(`✅ test-bili-watch-args: ${passed} 项断言通过`);
