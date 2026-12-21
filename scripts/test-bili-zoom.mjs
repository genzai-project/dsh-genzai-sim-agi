// P49-R2：单帧放大（--at/--cell）的纯逻辑 + 本地视频 ffmpeg 冒烟 + 参数互斥。
// 不联网、不碰真实 data/：子进程用 GENZAI_DATA_HOME 指到临时目录，本地视频也在临时目录生成。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseClock, parseWatchArgs } from '../plugins/dsh-genzai-sim-agi/tools/lib/frame-plan.mjs';
import { pickZoomTarget, zoomBadgeLabel, resolutionNote, zoomFileName } from '../plugins/dsh-genzai-sim-agi/tools/lib/zoom.mjs';
import { normalizeWatchEntry } from '../plugins/dsh-genzai-sim-agi/tools/lib/watch-history.mjs';
import { ffmpegPath } from '../plugins/dsh-genzai-sim-agi/tools/lib/ffmpeg.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BILI = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'bili.mjs');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const CELLS = [
  { index: 1, from: 0, to: 5.29, frameAt: 2.65 },
  { index: 2, from: 5.29, to: 10.57, frameAt: 7.93 },
  { index: 3, from: 10.57, to: 15.1, frameAt: 12.84 },
  { index: 4, from: 15.1, to: 20.79, frameAt: 17.95 },
  { index: 5, from: 20.79, to: 26.3, frameAt: 23.55 },
  { index: 6, from: 26.3, to: 31, frameAt: 28.65 },
];

// ── 参数解析 ──
const at = parseWatchArgs(['BV1', '--at', '03:29']);
ok(at.at === '03:29' && at.cell === null && at.unknown.length === 0, '--at 解析');
ok(parseClock(at.at) === 209, '--at 03:29 = 209 秒');
ok(parseWatchArgs(['BV1', '--at', '209']).at === '209', '--at 也收纯秒数');
const cell = parseWatchArgs(['BV1', '--cell', '5']);
ok(cell.cell === 5 && cell.at === '', '--cell 解析（1 起）');
ok(cell.unknown.length === 0, '--cell 合法值不进 unknown');
ok(parseWatchArgs(['BV1', '--cell', '0']).cell === null && parseWatchArgs(['BV1', '--cell', '0']).unknown.includes('cell'), '--cell 0 非法');
ok(parseWatchArgs(['BV1', '--cell', '3.5']).unknown.includes('cell'), '--cell 非整数非法');
ok(parseWatchArgs(['BV1', '--cell', 'abc']).unknown.includes('cell'), '--cell 非数字非法');
ok(parseWatchArgs(['BV1', '--at', '03:29', '--cell', '5']).at === '03:29', '两个都解析（互斥在命令层）');
ok(parseWatchArgs(['BV1']).at === '' && parseWatchArgs(['BV1']).cell === null, '默认不放大');

// ── 选格 ──
const byCell = pickZoomTarget({ cells: CELLS, cell: 3, offset: 0 });
ok(byCell.ok && byCell.cellIndex === 3 && Math.abs(byCell.atAbs - 12.84) < 1e-6, '--cell 3 选中第 3 格中点', JSON.stringify(byCell));
const byAt = pickZoomTarget({ cells: CELLS, at: 7, offset: 0 });
ok(byAt.ok && byAt.cellIndex === 2 && byAt.atAbs === 7, '--at 7 落第 2 格（取原时间，不吸中点）');
const byAt2 = pickZoomTarget({ cells: CELLS, at: 12.84, offset: 0 });
ok(byAt2.ok && byAt2.cellIndex === 3, '--at 12.84 落第 3 格');
const byAtEnd = pickZoomTarget({ cells: CELLS, at: 30.99, offset: 0 });
ok(byAtEnd.ok && byAtEnd.cellIndex === 6, '--at 末尾落最后一格');
const windowed = pickZoomTarget({ cells: [{ index: 1, from: 0, to: 20, frameAt: 10 }], at: 310, offset: 300 });
ok(windowed.ok && windowed.cellIndex === 1 && windowed.atAbs === 310, '窗口偏移：--at 是原片绝对时间');
const outOfRange = pickZoomTarget({ cells: CELLS, cell: 99 });
ok(outOfRange.ok === false && outOfRange.code === 'CELL_RANGE' && /超出/.test(outOfRange.error), '--cell 超范围报 CELL_RANGE');
ok(pickZoomTarget({ cells: [] }).code === 'NO_CELLS', '没有格报 NO_CELLS');
ok(pickZoomTarget({ cells: CELLS, at: null }).code === 'BAD_AT', '没有 at/cell 报 BAD_AT');

// ── 角标 / 分辨率说明 / 命名 ──
ok(zoomBadgeLabel({ atSec: 209, cellIndex: 5 }) === '03:29 5', '角标 = 03:29 5', zoomBadgeLabel({ atSec: 209, cellIndex: 5 }));
ok(zoomBadgeLabel({ atSec: 12, cellIndex: 3 }) === '00:12 3', '角标补零 00:12 3');
ok(/源只有 720P/.test(resolutionNote(1280, 720)) && /不放大/.test(resolutionNote(1280, 720)), '720p 注明不放大');
ok(resolutionNote(1920, 1080) === '1920x1080', '1080p 只写尺寸');
ok(zoomFileName('BV1xx', 'stamp') === 'BV1xx-stamp-zoom.jpg', 'zoom 文件名');

// ── 观看历史：mode=zoom + 嵌套 zoom；不要覆盖顶层 at ──
const zoomEntry = normalizeWatchEntry({
  at: '2026-12-03T13:00:00.000Z',
  bvid: 'BV1jtns6XEvL',
  title: 't',
  mode: 'zoom',
  sheet: 'D:\\x\\zoom.jpg',
  cells: 0,
  cellCount: 0,
  imageBytes: 1234,
  hasLines: true,
  zoom: { at: '03:29', cell: 5, from: 205, to: 213 },
});
ok(zoomEntry.mode === 'zoom', '观看历史 mode=zoom 保留');
ok(zoomEntry.at === '2026-12-03T13:00:00.000Z', '顶层 at 仍是记录时间');
ok(zoomEntry.zoom && zoomEntry.zoom.at === '03:29' && zoomEntry.zoom.cell === 5, 'zoom.at/cell 在嵌套对象里');
ok(zoomEntry.zoom.from === 205 && zoomEntry.zoom.to === 213, 'zoom 起止秒');
ok(zoomEntry.cells === 0 && zoomEntry.cellCount === 0, 'zoom 的 cells/cellCount = 0');
ok(zoomEntry.imageBytes === 1234 && zoomEntry.hasLines === true && zoomEntry.sheet === 'D:\\x\\zoom.jpg', 'zoom 图大小/台词/路径照旧');
ok(normalizeWatchEntry({ at: '2026-12-03T13:00:00.000Z', bvid: 'BV1xx', mode: 'storyboard', cells: 6 }).zoom === undefined, '非 zoom 记录不带 zoom 字段');

// ── 本地视频 ffmpeg 冒烟（临时数据根，不碰 data/） ──
const ffmpeg = ffmpegPath();
ok(Boolean(ffmpeg), '测试机能找到 ffmpeg');
// ⚠️ ffmpeg 是低完整性进程，写不了 <用户目录>\Temp（P42 已知）；临时数据根放项目外 _work（D 盘）。
const tmpBase = path.join(ROOT, '..', '_work', '.tmp-tests');
fs.mkdirSync(tmpBase, { recursive: true });
const dataHome = fs.mkdtempSync(path.join(tmpBase, 'p49-zoom-'));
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

  const env = { ...process.env, GENZAI_DATA_HOME: dataHome, FFMPEG: ffmpeg };
  const runLocal = (args) => spawnSync(process.execPath, [BILI, 'watch-video', '--local', localName, ...args, '--no-history'], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, env,
  });

  const first = runLocal(['--at', '00:01']);
  ok(first.status === 0, '本地 --at 00:01 退出 0', String(first.stderr).slice(0, 300));
  const firstOut = String(first.stdout ?? '');
  ok(/^SHEET:\s+.+\.jpg$/m.test(firstOut), '本地 zoom 输出 1 行 SHEET');
  ok((firstOut.match(/^SHEET:/gm) ?? []).length === 1, 'zoom 只给 1 张图（SHEET 唯一）');
  ok(/^AT: 00:01 · 第 1 格（00:00–00:03）$/m.test(firstOut), '本地 AT 行（时间 · 第 N 格 · 起止）', firstOut.match(/^AT:.*$/m)?.[0] ?? '');
  ok(/源只有 720P/.test(firstOut), '本地 720p 注明「源只有 720P」');
  ok(/STATS: .*zoom=1/.test(firstOut), 'zoom STATS 带 zoom=1');
  ok(/cache=miss/.test(firstOut), '本地首次扫描 cache=miss');
  const sheet = (/^SHEET:\s*(.+)$/m.exec(firstOut) ?? [])[1]?.trim() ?? '';
  ok(Boolean(sheet) && fs.existsSync(sheet), 'SHEET 文件真实存在');
  ok(fs.statSync(sheet).size <= Math.floor(1.2 * 1024 * 1024), '单帧 ≤1.2MB', String(fs.statSync(sheet).size));
  const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', sheet], { encoding: 'utf8', timeout: 30000 });
  ok(/1280x720/.test(String(probe.stderr)), '单帧尺寸 1280x720（不放大）');

  const second = runLocal(['--cell', '1']);
  const secondOut = String(second.stdout ?? '');
  ok(second.status === 0, '本地 --cell 1 退出 0', String(second.stderr).slice(0, 300));
  ok(/扫描: 复用缓存/.test(secondOut), '--cell 命中扫描缓存');
  ok(/cache=hit/.test(secondOut), 'STATS cache=hit');
  const total = Number((/total=([\d.]+)/.exec(secondOut) ?? [])[1] ?? NaN);
  ok(Number.isFinite(total) && total <= 8, '命中缓存时 --cell 总耗时 ≤8s', String(total));
  ok(/^AT: 00:0[0-3] · 第 1 格/m.test(secondOut), '--cell 1 的 AT 行');

  const bothArgs = runLocal(['--at', '00:01', '--cell', '1']);
  ok(bothArgs.status === 2 && /--at 与 --cell 只能给一个/.test(String(bothArgs.stderr)), '--at/--cell 互斥（exit 2）');
  const uniformZoom = runLocal(['--at', '00:01', '--uniform']);
  ok(uniformZoom.status === 2 && /--uniform/.test(String(uniformZoom.stderr)), '--uniform + --at 拒绝（exit 2）');
} finally {
  cleanup();
}

console.log(`✅ test-bili-zoom: ${passed} 项断言通过`);
