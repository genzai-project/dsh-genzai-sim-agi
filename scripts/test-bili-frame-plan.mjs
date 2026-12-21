// P42-R2：B站 看视频的时间规划纯函数（参数/窗口/格子/时间点/转场吸附）。
// 不联网、不碰 ffmpeg；`bili-watch.mjs` 只负责接线。
import assert from 'node:assert/strict';
import {
  parseClock, parseWindow, parseGrid, parseWatchArgs, planTimes, snapTimes, formatTimes, DEFAULT_GRID,
  resolveWatchMode,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/frame-plan.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label} ${extra}`);
  process.exit(1);
}

// ── parseClock ──
ok(parseClock('90') === 90, '纯秒');
ok(parseClock('1:30') === 90, '分:秒');
ok(parseClock('01:02:03') === 3723, '时:分:秒');
ok(parseClock('1.5') === 1.5, '小数秒');
ok(parseClock('') === null && parseClock('abc') === null && parseClock('1:2:3:4') === null, '非法返回 null');
ok(parseClock(' 05:00 ') === 300, '两端空白可有');

// ── parseWindow ──
const full = parseWindow({}, 100);
ok(full.start === 0 && full.end === 100 && !full.error, '缺省 = 全片');
const win = parseWindow({ from: '05:00', to: '08:00' }, 1138);
ok(win.start === 300 && win.end === 480 && !win.error, '窗口解析');
ok(parseWindow({ from: 0, to: 9999 }, 100).end === 100, '--to 越界夹紧');
ok(parseWindow({ from: -5, to: 10 }, 100).start === 0, '--from 负数夹紧');
ok(parseWindow({ from: '08:00', to: '05:00' }, 1138).error, '起点 ≥ 终点要报错');
ok(parseWindow({ from: 'x' }, 100).error, '非法 --from 要报错');
ok(parseWindow({}, 0).error, '0 秒视频没有窗口');

// ── parseGrid ──
ok(parseGrid('3x3').cols === 3 && parseGrid('3x3').rows === 3, '3x3');
ok(parseGrid('4X4').cols === 4, '大小写都收');
ok(parseGrid('0x3') === null && parseGrid('axb') === null && parseGrid('7x7') === null, '非法/过大返回 null');
ok(DEFAULT_GRID === '3x3', '默认 3x3');

// ── parseWatchArgs ──
const a1 = parseWatchArgs(['BV1xx411c7mD', '4x4', 'D:\\out', '--keep-mp4']);
ok(a1.bvid === 'BV1xx411c7mD' && a1.grid === '4x4' && a1.outDir === 'D:\\out' && a1.keepMp4, '旧写法：BV+格子+目录');
const a2 = parseWatchArgs(['BV1xx411c7mD', '--from', '05:00', '--to', '08:00', '--uniform']);
ok(a2.from === '05:00' && a2.to === '08:00' && a2.uniform && a2.grid === '3x3' && !a2.outDir, '带值旗标不被当位置参数');
const a3 = parseWatchArgs(['BV1xx411c7mD', 'D:\\out']);
ok(a3.outDir === 'D:\\out', '第二个位置参数不是格子就当目录');
const a4 = parseWatchArgs(['BV1xx411c7mD', '--grid', '4x4', '--substrip', '5', '--max-mb', '50']);
ok(a4.grid === '4x4' && a4.substrip === '5' && a4.maxMb === 50, '--grid/--substrip/--max-mb');
ok(parseWatchArgs(['BV1', '--substrip']).substrip === '7', '裸 --substrip 默认每 7 秒');
ok(parseWatchArgs(['BV1', '--from']).unknown.includes('from'), '带值旗标缺值算用法错误');
ok(parseWatchArgs(['BV1', '--nope']).unknown.includes('nope'), '未知旗标记进 unknown');
ok(parseWatchArgs(['BV1', '--max-mb', 'abc']).maxMb === null, '非法 --max-mb 落回 null');

// ── P47 参数（R5 起默认分镜） ──
const sb0 = parseWatchArgs(['BV1xx411c7mD']);
ok(sb0.storyboard === true && sb0.burn === 'index' && sb0.pick === 'mid' && sb0.noStrip === false,
  '默认分镜、编号 index、取帧 mid');
ok(sb0.grid === '3x3' && sb0.gridGiven === false, '默认格子 3x3 但不算显式给 --grid');
const sb1 = parseWatchArgs([
  'BV1xx411c7mD', '--burn', 'index+time', '--pick', 'sharp',
  '--budget', '300000', '--max-cells', '12', '--no-strip', '--subtitle-file', 'D:\\sub.srt',
]);
ok(sb1.storyboard && sb1.burn === 'index+time' && sb1.pick === 'sharp', '--burn/--pick');
ok(sb1.budget === 300000 && sb1.maxCells === 12, '--budget/--max-cells 取整');
ok(sb1.noStrip === true && sb1.subtitleFile === 'D:\\sub.srt', '--no-strip/--subtitle-file');
ok(sb1.bvid === 'BV1xx411c7mD' && sb1.grid === '3x3', '带值旗标不影响位置参数');
const sb2 = parseWatchArgs(['BV1', '--burn', 'rainbow', '--pick', 'fast']);
ok(sb2.burn === 'index' && sb2.pick === 'mid' && sb2.unknown.includes('burn') && sb2.unknown.includes('pick'),
  '非法 burn/pick 记 unknown 并落回默认');
const sb3 = parseWatchArgs(['BV1', '--budget', 'abc', '--max-cells', '0']);
ok(sb3.budget === null && sb3.maxCells === null, '非法/0 的 budget/max-cells 落回 null');
const sb4 = parseWatchArgs(['BV1', '--burn']);
ok(sb4.unknown.includes('burn') && sb4.burn === 'index', '带值旗标缺值算用法错误');
const sb5 = parseWatchArgs(['BV1', '--uniform', '--storyboard']);
ok(sb5.uniform === true && sb5.storyboard === true, '两个入口都能解析（冲突由命令脚本判）');
const sb6 = parseWatchArgs(['--local', '录屏 01.mp4', '--list-local', '--no-subtitle', '--audio']);
ok(sb6.local === '录屏 01.mp4' && sb6.listLocal && sb6.noSubtitle && sb6.audio, '--local/--list-local/--no-subtitle/--audio');
const sb7 = parseWatchArgs(['BV1', '--grid', '4x4']);
ok(sb7.grid === '4x4' && sb7.gridGiven === true, '显式 --grid 记 gridGiven');
const sb8 = parseWatchArgs(['BV1', '--local']);
ok(sb8.unknown.includes('local') && sb8.local === '', '--local 缺值算用法错误');
// 入口模式：默认分镜；--uniform 优先；--storyboard 仍可显式给。
ok(resolveWatchMode({}).mode === 'storyboard', '默认入口 = 分镜');
ok(resolveWatchMode({ uniform: true }).mode === 'uniform', '--uniform = 旧路');
ok(resolveWatchMode({ storyboard: true, uniform: true }).mode === 'uniform'
  && resolveWatchMode({ storyboard: true, uniform: true }).notice.includes('--uniform'), '--uniform 与 --storyboard 同给时按 --uniform 并提示');
ok(resolveWatchMode({ storyboard: false }).mode === 'uniform', 'storyboard=false 也回旧路');

// ── planTimes ──
const t4 = planTimes({ duration: 100, count: 4 });
ok(t4.length === 4 && Math.abs(t4[0] - 12.5) < 0.01 && Math.abs(t4[3] - 87.5) < 0.01, '4 帧取每格中点');
ok(planTimes({ duration: 100, count: 1 }).length === 1, '1 帧');
const tw = planTimes({ duration: 100, count: 2, start: 20, end: 40 });
ok(tw.every((t) => t >= 20 && t < 40), '窗口内取点');
ok(planTimes({ duration: 0, count: 9 }).length === 1, '0 秒视频保底 1 帧');

// ── snapTimes ──
const snapped = snapTimes({ times: [10, 20, 30], scenes: [10.4, 30.2], half: 5 });
ok(snapped.times.length === 3 && snapped.snapped === 2, '窗口内吸附');
ok(Math.abs(snapped.times[0] - 10.4) < 0.01 && Math.abs(snapped.times[2] - 30.2) < 0.01, '吸到最近转场');
ok(snapped.times.every((t, i) => i === 0 || t > snapped.times[i - 1]), '吸附后严格递增');
const same = snapTimes({ times: [10, 10.02], scenes: [10, 10.01], half: 1 });
ok(same.times[1] > same.times[0], '撞在一起也要递增');
ok(snapTimes({ times: [1, 2], scenes: [], half: 5 }).snapped === 0, '没有转场就不动');
ok(snapTimes({ times: [1], scenes: [100], half: 1 }).times[0] === 1, '窗口外转场不吸');

// ── formatTimes ──
ok(formatTimes([1, 65]) === '1=00:01  2=01:05', '时间点格式化', formatTimes([1, 65]));

console.log(`✅ test-bili-frame-plan: ${passed} 项断言通过`);
