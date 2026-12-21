// P49-R3：STATS 解析/人话行/转发白名单 + 285s 安全网（假 deadline）+ 进度行 + HD 降档函数。
// 不联网；本地视频/临时数据根都在项目外 _work（低完整性 ffmpeg 写不了 C 盘 Temp）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseStatsLine, formatStatsHuman, shouldForwardWatchLine, FORWARD_RE } from '../plugins/dsh-genzai-sim-agi/tools/lib/watch-output.mjs';
import { reencodeDownscale } from '../plugins/dsh-genzai-sim-agi/tools/lib/storyboard-render.mjs';
import { ffmpegPath } from '../plugins/dsh-genzai-sim-agi/tools/lib/ffmpeg.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BILI = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'bili.mjs');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

// ── STATS 解析 / 人话 / 白名单 ──
const line = 'STATS: scan=5.0 plan=0.2 render=12.1 total=21.9 tokens=258 bytes=256000 hd=1 cache=hit';
const stats = parseStatsLine(line);
ok(stats && stats.scan === 5 && stats.render === 12.1 && stats.hd === 1 && stats.cache === 'hit', 'STATS 键值解析', JSON.stringify(stats));
ok(parseStatsLine('分镜: 9 格') === null, '非 STATS 行返回 null');
ok(parseStatsLine('STATS:') === null, '空 STATS 返回 null');
const aborted = parseStatsLine('STATS: scan=1.0 plan=0.1 render=0.0 total=1.1 tokens=222 bytes=0 hd=0 cache=miss aborted=deadline');
ok(aborted && aborted.aborted === 'deadline', 'aborted 解析成字符串');
const human = formatStatsHuman(stats, { cells: 9 });
ok(human === '耗时: 总 21.9s（扫描 5.0s / 渲染 12.1s）· 9 格 · 258 token · 图 250KB', '人话耗时行', human);
ok(formatStatsHuman({ total: 21.9, scan: 5, render: 12.1, tokens: 1, bytes: 1536 }, { cells: 2 }).includes('图 2KB'), '小于 1MB 用 KB');
ok(formatStatsHuman(aborted, { cells: 9 }).includes('超时回退'), 'aborted 人话提示');
ok(shouldForwardWatchLine('STATS: x=1') && shouldForwardWatchLine('LINES: D:\\a.json')
  && shouldForwardWatchLine('AT: 03:29 · 第 5 格') && shouldForwardWatchLine('SLOW: 取帧失败'), 'STATS/LINES/AT/SLOW 转发');
ok(!shouldForwardWatchLine('PROGRESS 2/4 扫描切点'), 'PROGRESS 不转发');
ok(!shouldForwardWatchLine('耗时: 总 1s'), '人话耗时行不重复转发');
ok(!/PROGRESS/.test(FORWARD_RE.source), '白名单正则不含 PROGRESS');

// ── 本地视频冒烟：285s 假 deadline / 进度行 / --no-progress ──
const ffmpeg = ffmpegPath();
ok(Boolean(ffmpeg), '测试机能找到 ffmpeg');
const tmpBase = path.join(ROOT, '..', '_work', '.tmp-tests');
fs.mkdirSync(tmpBase, { recursive: true });
const dataHome = fs.mkdtempSync(path.join(tmpBase, 'p49-deadline-'));
const videosDir = path.join(dataHome, 'videos');
const localName = 'testsrc2-720p-3s.mp4';
const localFile = path.join(videosDir, localName);
const cleanup = () => { try { fs.rmSync(dataHome, { recursive: true, force: true }); } catch {} };
try {
  fs.mkdirSync(videosDir, { recursive: true });
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:duration=3:rate=30',
    '-pix_fmt', 'yuv420p', localFile,
  ], { timeout: 60000 });
  const baseEnv = { ...process.env, GENZAI_DATA_HOME: dataHome, FFMPEG: ffmpeg };
  const run = (env, args) => spawnSync(process.execPath, [BILI, 'watch-video', '--local', localName, ...args, '--no-history'], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, env,
  });

  // 正常跑：进度行 ≤12 且四阶段都在
  const normal = run(baseEnv, []);
  const normalOut = String(normal.stdout ?? '');
  ok(normal.status === 0, '本地正常跑 exit 0', String(normal.stderr).slice(0, 300));
  const progressLines = normalOut.split('\n').filter((l) => l.startsWith('PROGRESS '));
  ok(progressLines.length > 0 && progressLines.length <= 12, '进度行 ≤12', String(progressLines.length));
  ok(progressLines.some((l) => l.includes('1/4 解析片源')) && progressLines.some((l) => l.includes('2/4 扫描切点')),
    '进度含 1/4 解析片源、2/4 扫描切点', progressLines.join(' | '));
  ok(progressLines.some((l) => l.includes('3/4 取帧')) && progressLines.some((l) => l.includes('4/4 拼图编码')),
    '进度含 3/4 取帧、4/4 拼图编码', progressLines.join(' | '));
  ok(/^LINES:\s+.+-lines\.json$/m.test(normalOut), '正常跑输出 LINES');
  ok(/^STATS: .*hd=0 cache=miss/m.test(normalOut), '正常跑 STATS');

  // --no-progress：0 行
  const noProg = run(baseEnv, ['--no-progress']);
  ok(!String(noProg.stdout ?? '').includes('PROGRESS '), '--no-progress 不出进度行');

  // 假 deadline=1ms：文字回退，无 SHEET、aborted=deadline、exit 0
  const dead = run({ ...baseEnv, BILI_WATCH_DEADLINE_MS: '1' }, []);
  const deadOut = String(dead.stdout ?? '');
  ok(dead.status === 0, 'deadline 收口 exit 0', String(dead.stderr).slice(0, 300));
  ok(!/^SHEET:/m.test(deadOut), 'deadline 回退不出 SHEET');
  ok(/^INDEX:/m.test(deadOut) && /^LINES:/m.test(deadOut), 'deadline 回退给 INDEX + LINES');
  ok(/STATS: .*aborted=deadline/.test(deadOut), 'STATS 带 aborted=deadline');
  ok(/超时保护/.test(String(dead.stderr ?? '')), 'stderr 有人话提示');

  // ── HD 降档函数（单测；1.2MB 真触发留给 R4/视频样片）──
  const shotsRoot = path.join(dataHome, 'shots');
  const bigJpg = path.join(shotsRoot, 'video', 'big.jpg');
  fs.mkdirSync(path.dirname(bigJpg), { recursive: true });
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=2000x1000:duration=1:rate=1',
    '-frames:v', '1', '-q:v', '2', bigJpg,
  ], { timeout: 60000 });
  const before = fs.statSync(bigJpg).size;
  const small = await reencodeDownscale(ffmpeg, bigJpg, { maxWidth: 1152, quality: 5, root: shotsRoot });
  ok(small.width === 1152, '降档宽度 1152', String(small.width));
  ok(small.height === 576, '降档保持比例（1152×576）', String(small.height));
  ok(small.bytes > 0 && small.bytes < before, '降档后体积更小', `${before} → ${small.bytes}`);
  ok(fs.existsSync(small.out) && path.basename(small.out).endsWith('-qs.jpg'), '降档产物名 -qs.jpg');
} finally {
  cleanup();
}

console.log(`✅ test-bili-watch-deadline: ${passed} 项断言通过`);
