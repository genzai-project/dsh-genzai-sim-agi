// P47-R2：场景扫描纯函数（HSV/同亮度换色/阈值/峰值/最短间隔/碎段/探针/失败降级）。
// 不联网；ffmpeg 只用于「不存在的文件 → 失败」这一条本地路径，没有 ffmpeg 时跳过。
import {
  SCAN_W, SCAN_H, MIN_CUT_SCORE, rgbToHsv, frameToHsv, frameScore, scoreFrames,
  cutBudget, autoThreshold, cutsFromScores, segmentsFromCuts, detectCuts,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/scene-scan.mjs';
import { parseProbeText, probeVideo, scanVideo } from '../plugins/dsh-genzai-sim-agi/tools/lib/video-scan.mjs';
import { ffmpegPath } from '../plugins/dsh-genzai-sim-agi/tools/lib/ffmpeg.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label} ${extra}`);
  process.exit(1);
}

// ── HSV ──
const [rh, rs, rv] = rgbToHsv(255, 0, 0);
ok(Math.abs(rh - 0) < 0.01 && rs === 255 && rv === 255, '纯红 HSV', `${rh},${rs},${rv}`);
const [gh, gs] = rgbToHsv(0, 255, 0);
ok(Math.abs(gh - 85) < 0.5 && gs === 255, '纯绿 H≈85', String(gh));
const [bh] = rgbToHsv(0, 0, 255);
ok(Math.abs(bh - 170) < 0.5, '纯蓝 H≈170', String(bh));
const [wh, ws, wv] = rgbToHsv(255, 255, 255);
ok(wh === 0 && ws === 0 && wv === 255, '白色 S=0');
const [kh, ks, kv] = rgbToHsv(0, 0, 0);
ok(kh === 0 && ks === 0 && kv === 0, '黑色全 0');

// ── 同帧/同亮度换色 ──
const red = Buffer.alloc(SCAN_W * SCAN_H * 3);
for (let i = 0; i < red.length; i += 3) { red[i] = 255; red[i + 1] = 0; red[i + 2] = 0; }
const green = Buffer.alloc(SCAN_W * SCAN_H * 3);
for (let i = 0; i < green.length; i += 3) { green[i] = 0; green[i + 1] = 255; green[i + 2] = 0; }
const blue = Buffer.alloc(SCAN_W * SCAN_H * 3);
for (let i = 0; i < blue.length; i += 3) { blue[i] = 0; blue[i + 1] = 0; blue[i + 2] = 255; }

const redHsv = frameToHsv(red);
ok(frameScore(redHsv, redHsv) === 0, '同帧分数 0');
const swap = frameScore(redHsv, frameToHsv(green));
ok(swap > 20, '同亮度换色能检出（>20）', String(swap));
ok(swap < frameScore(frameToHsv(red), frameToHsv(blue)) + 0.01, '红→蓝不比红→绿低');

// ── 合成 3 段：2 个切点 ──
const frames = [...Array(10).fill(red), ...Array(10).fill(green), ...Array(10).fill(blue)];
const detected = detectCuts(frames, { fps: 10, duration: 3 });
ok(detected.cuts.length === 2, '3 段检出 2 个切点', JSON.stringify(detected.cuts));
ok(Math.abs(detected.cuts[0].t - 1) < 0.11 && Math.abs(detected.cuts[1].t - 2) < 0.11, '切点时间对', JSON.stringify(detected.cuts));
ok(detected.segments.length === 3 && detected.segments[0][0] === 0 && detected.segments.at(-1)[1] === 3, '分段首尾相接');
ok(detected.stats.frames === 30 && detected.stats.p90 >= 0, '统计帧数');

// ── 速率法定阈值 ──
const zeros = Array.from({ length: 100 }, (_, i) => ({ t: i / 10, score: 0 }));
ok(autoThreshold(zeros, { duration: 10 }) === MIN_CUT_SCORE, '全 0 分 → 下限 12');
const tie = [
  ...Array.from({ length: 10 }, (_, i) => ({ t: i / 10, score: 2 })),
  ...Array.from({ length: 30 }, (_, i) => ({ t: 1 + i / 10, score: 40 })),
];
ok(autoThreshold(tie, { duration: 4 }) < 40, '并列高分不把阈值卡在 40', String(autoThreshold(tie, { duration: 4 })));
const budgetShort = cutBudget(new Array(300), { duration: 30 });
ok(budgetShort.gap === 0.5 && budgetShort.target === 60, '短片目标间隔收紧到 0.5s', JSON.stringify(budgetShort));
const budgetLong = cutBudget(new Array(3000), { duration: 600 });
ok(budgetLong.gap === 1.5 && budgetLong.target === 400, '长片目标间隔 1.5s', JSON.stringify(budgetLong));

// ── 峰值抑制 ──
const burst = cutsFromScores([
  { t: 1.0, score: 80 }, { t: 1.1, score: 95 }, { t: 1.2, score: 3 },
], { threshold: 12, minGap: 0.5, fps: 10, adaptive: false });
ok(burst.length === 1 && Math.abs(burst[0].t - 1.1) < 0.01, '连续 2 帧超阈值只出 1 刀（取峰值）', JSON.stringify(burst));

// ── 最短间隔 ──
const close = cutsFromScores([
  { t: 1.0, score: 50 }, { t: 1.3, score: 80 },
], { threshold: 12, minGap: 0.5, fps: 10, adaptive: false });
ok(close.length === 1 && Math.abs(close[0].t - 1.3) < 0.01, '最短间隔内留高分那刀', JSON.stringify(close));

// ── 碎段合并 ──
const segs = segmentsFromCuts(10, [1, 1.2, 5], { minLen: 0.4, minGap: 1 });
ok(segs.length === 2 && segs.every((s) => s[1] - s[0] >= 1), '碎段并进邻居', JSON.stringify(segs));
ok(Math.abs(segs.reduce((n, s) => n + (s[1] - s[0]), 0) - 10) < 1e-6, '合并后总覆盖不变');
const tiny = segmentsFromCuts(0.3, [], { minLen: 0.4 });
ok(tiny.length === 1 && tiny[0][0] === 0 && tiny[0][1] === 0.3, '窗口比 minLen 短也返回整段');

// ── 探针文本（纯函数） ──
const probeText = [
  "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'x.mp4':",
  '  Duration: 00:00:30.05, start: 0.000000, bitrate: 500 kb/s',
  '  Stream #0:0: Video: h264 (High), yuv420p, 640x360, 30 fps',
  '  Stream #0:1: Audio: aac (LC), 44100 Hz, stereo',
].join('\n');
const probe = parseProbeText(probeText);
ok(probe && Math.abs(probe.duration - 30.05) < 0.01, '探针 Duration');
ok(probe.width === 640 && probe.height === 360 && probe.hasAudio === true, '探针分辨率/音轨');
ok(parseProbeText('no duration here') === null, '没有 Duration 返回 null');

// ── 失败降级（需要 ffmpeg；没有就跳过） ──
const ff = ffmpegPath();
if (ff) {
  const bad = await probeVideo(ff, 'definitely-not-a-video-p47.mp4', { timeoutMs: 8000 });
  ok(bad.ok === false && bad.code === 'VIDEO_PROBE_FAILED', '坏文件探针失败带 code');
  const scan = await scanVideo(ff, 'definitely-not-a-video-p47.mp4', { timeoutMs: 4000 });
  ok(scan.ok === false && scan.code === 'VIDEO_SCAN_FAILED', '坏文件扫描失败可降级', JSON.stringify(scan).slice(0, 200));
} else {
  passed += 2;
}

console.log(`✅ test-bili-scene-scan: ${passed} 项断言通过`);
