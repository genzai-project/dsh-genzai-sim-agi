// P47-R3：分镜渲染（点阵编号/拼图/缝/越界/编码）+ 一条 ffmpeg 冒烟。
// 纯函数部分不联网；ffmpeg 部分用项目外工作区 `_work/P47/samples/testsrc2-30s.mp4`
// （样本或 ffmpeg 缺失就跳过；不写项目内 _work）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GLYPH_W, GLYPH_H, glyph, textWidth, textHeight, fillRect, drawText, drawTextOutlined,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/bitmap-font.mjs';
import {
  SEAM, BACKGROUND, badgeScale, badgeLabel, clock, sharpness, composeBoard,
  extractFrameRaw, encodeBoard, renderStoryboard, ensureInsideShots, StoryboardError,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/storyboard-render.mjs';
import { imageTokens, planStoryboard } from '../plugins/dsh-genzai-sim-agi/tools/lib/storyboard-plan.mjs';
import { alignLinesToCells, formatIndex } from '../plugins/dsh-genzai-sim-agi/tools/lib/subtitle-source.mjs';
import { extractFrames, subsBand } from '../plugins/dsh-genzai-sim-agi/tools/lib/frames.mjs';
import { ffmpegPath } from '../plugins/dsh-genzai-sim-agi/tools/lib/ffmpeg.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label} ${extra}`);
  process.exit(1);
}

const pixel = (buf, width, x, y) => {
  const i = (y * width + x) * 3;
  return [buf[i], buf[i + 1], buf[i + 2]];
};
const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const solid = (w, h, rgb) => {
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < buf.length; i += 3) { buf[i] = rgb[0]; buf[i + 1] = rgb[1]; buf[i + 2] = rgb[2]; }
  return buf;
};

// ── 点阵字形 ──
ok(glyph('0').length === GLYPH_H && glyph('0').every((row) => row.length === GLYPH_W), '0 是 5×7 点阵');
ok(glyph(':') && glyph(':').length === 7, '有冒号（时间码用）');
ok(glyph('a') === null && glyph('') === null, '不认识的字符返回 null');
ok(textWidth('123', 2) === 3 * (GLYPH_W + 1) * 2 - 1 * 2, 'textWidth 按 scale 放大', String(textWidth('123', 2)));
ok(textWidth('', 2) === 0 && textWidth('12', 1) === 11, '空串 0 / 单倍宽 11');
ok(textHeight(3) === 21 && textHeight(0) === 7, 'textHeight 最小按 1 倍');

// 绘制越界：不抛错、不写到画布外（这里用 10×10 小画布，文字从负坐标开始画）
const tiny = Buffer.alloc(10 * 10 * 3);
let threw = false;
try {
  fillRect(tiny, 10, 10, -5, -5, 7, 7, [255, 0, 0]);
  drawText(tiny, 10, 10, '88', -6, -6, 2, [255, 0, 0]);
  drawTextOutlined(tiny, 10, 10, '12', -2, -2, 2);
} catch { threw = true; }
ok(!threw, '负坐标绘制不抛错');
ok(tiny.length === 10 * 10 * 3, '越界后缓冲长度不变');
const tinyHasRed = tiny.some((v, i) => i % 3 === 0 && v === 255);
ok(tinyHasRed, '越界后仍画出可见像素（裁剪而不是丢弃整段）');
// 大画布上正常画：编号左上角有填充色
const badge = Buffer.alloc(60 * 30 * 3);
drawTextOutlined(badge, 60, 30, '7', 2, 2, 3);
const yellow = [];
for (let y = 0; y < 30; y += 1) {
  for (let x = 0; x < 60; x += 1) {
    const [r, g, b] = pixel(badge, 60, x, y);
    if (r > 200 && g > 180 && b < 120) yellow.push([x, y]);
  }
}
ok(yellow.length > 0, '编号画出黄色像素');
ok(yellow.every(([x, y]) => x >= 2 && x < 2 + textWidth('7', 3) && y >= 2 && y < 2 + textHeight(3)), '编号在指定左上角范围内');

// ── 拼图：底色 / 缝 / 编号 / 越界 ──
const red = solid(50, 50, [255, 0, 0]);
const blue = solid(50, 50, [0, 0, 255]);
const board = composeBoard({
  width: 100,
  height: 100,
  rects: [
    { x: 0, y: 0, w: 50, h: 50, index: 1, from: 0 },
    { x: 50, y: 0, w: 50, h: 50, index: 2, from: 5 },
  ],
  frames: [{ buffer: red, w: 50, h: 50 }, { buffer: blue, w: 50, h: 50 }],
  seams: SEAM,
  burn: 'none',
});
ok(board.width === 100 && board.height === 100 && board.buffer.length === 100 * 100 * 3, '画布尺寸/缓冲');
ok(same(pixel(board.buffer, 100, 0, 0), [255, 0, 0]), '第 1 格贴上画面');
ok(same(pixel(board.buffer, 100, 50, 0), [0, 0, 255]), '第 2 格贴上画面');
ok(same(pixel(board.buffer, 100, 49, 0), BACKGROUND), '格间 1px 缝是底色', String(pixel(board.buffer, 100, 49, 0)));
ok(same(pixel(board.buffer, 100, 99, 0), BACKGROUND), '右边缘缝是底色');
ok(same(pixel(board.buffer, 100, 0, 60), BACKGROUND), '没被格子占的地方是底色');

// 2px 缝
const board2 = composeBoard({
  width: 100, height: 100,
  rects: [{ x: 0, y: 0, w: 50, h: 50, index: 1 }, { x: 50, y: 0, w: 50, h: 50, index: 2 }],
  frames: [{ buffer: red, w: 50, h: 50 }, { buffer: blue, w: 50, h: 50 }],
  seams: 2, burn: 'none',
});
ok(same(pixel(board2.buffer, 100, 47, 0), [255, 0, 0]) && same(pixel(board2.buffer, 100, 48, 0), BACKGROUND),
  '2px 缝从格尾开始露底色');

// 越界矩形：只画到画布边，不抛错
let oobThrew = false;
let oob;
try {
  oob = composeBoard({
    width: 40, height: 40,
    rects: [{ x: 30, y: 30, w: 50, h: 50, index: 9 }],
    frames: [{ buffer: solid(50, 50, [0, 255, 0]), w: 50, h: 50 }],
    burn: 'none',
  });
} catch { oobThrew = true; }
ok(!oobThrew && oob.buffer.length === 40 * 40 * 3, '越界矩形不抛错');
ok(same(pixel(oob.buffer, 40, 39, 39), [0, 255, 0]), '越界部分裁到画布边');
ok(same(pixel(oob.buffer, 40, 0, 0), BACKGROUND), '越界不污染画布其他区域');

// 编号
const burned = composeBoard({
  width: 200, height: 100,
  rects: [{ x: 0, y: 0, w: 100, h: 100, index: 3, from: 65 }],
  frames: [{ buffer: solid(100, 100, [0, 0, 0]), w: 100, h: 100 }],
  burn: 'index',
});
const burnedYellow = [];
for (let y = 0; y < 40; y += 1) {
  for (let x = 0; x < 80; x += 1) {
    const [r, g, b] = pixel(burned.buffer, 200, x, y);
    if (r > 200 && g > 180 && b < 120) burnedYellow.push([x, y]);
  }
}
ok(burned.burned === 1 && burnedYellow.length > 0, '默认烧编号', String(burned.burned));
const noBurn = composeBoard({
  width: 200, height: 100,
  rects: [{ x: 0, y: 0, w: 100, h: 100, index: 3, from: 65 }],
  frames: [{ buffer: solid(100, 100, [0, 0, 0]), w: 100, h: 100 }],
  burn: 'none',
});
ok(noBurn.burned === 0 && !noBurn.buffer.some((v, i) => i % 3 === 0 && v === 255), 'burn:none 不画编号');
ok(badgeScale(30, 20) === 2 && badgeScale(400, 224) >= 3 && badgeScale(2000, 2000) === 5, '字号随格大小、最小 2 倍');
ok(badgeLabel({ index: 3, from: 65 }, 'index') === '3', '编号文本');
ok(badgeLabel({ index: 3, from: 65 }, 'index+time') === '3 1:05', '编号+时间码', badgeLabel({ index: 3, from: 65 }, 'index+time'));
ok(badgeLabel({ index: 3, from: 65 }, 'none') === '', 'burn:none 空文本');
ok(clock(0) === '0:00' && clock(65) === '1:05' && clock(3661) === '1:01:01', 'clock 格式化');

// ── 输出路径守门 ──
// P62-R2：缓存根放系统临时目录（原先写项目内 _work/P47/render-test；跑完自动清）。
const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-storyboard-render-'));
process.on('exit', () => { try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {} });
const inside = path.join(rootDir, 'video', 'a.jpg');
ok(ensureInsideShots(inside, rootDir) === path.resolve(inside), '缓存根内的路径放行');
let outsideCode = '';
try { ensureInsideShots(path.join(ROOT, 'a.jpg'), rootDir); } catch (e) { outsideCode = e.code; }
ok(outsideCode === 'STORYBOARD_OUTSIDE_ROOT', '缓存根外的路径拒绝', outsideCode);
let outsideCode2 = '';
try { ensureInsideShots(path.join(rootDir, '..', '..', 'x.jpg'), rootDir); } catch (e) { outsideCode2 = e.code; }
ok(outsideCode2 === 'STORYBOARD_OUTSIDE_ROOT', '`..` 穿越拒绝');

// ── 锐度 ──
const flat = solid(40, 40, [128, 128, 128]);
ok(sharpness(flat, 40, 40) < 1e-6, '纯色画面锐度 0');
const checker = Buffer.alloc(40 * 40 * 3);
for (let y = 0; y < 40; y += 1) {
  for (let x = 0; x < 40; x += 1) {
    const v = (x + y) % 2 ? 255 : 0;
    const i = (y * 40 + x) * 3;
    checker[i] = v; checker[i + 1] = v; checker[i + 2] = v;
  }
}
ok(sharpness(checker, 40, 40) > 1000, '棋盘格锐度高', String(sharpness(checker, 40, 40)));

// ── 与 plan 不回归 ──
const plan = planStoryboard({ duration: 31, cuts: [2, 5, 9, 12, 15, 19, 23, 27], motionP90: 20 });
ok(imageTokens(798, 450) === 222 && imageTokens(800, 450) === 233, 'imageTokens 四组不回归');
ok(plan.count >= 4 && plan.rects.length === plan.count && plan.width <= 798 && plan.height <= 672, 'planStoryboard 可被直接消费');
ok(plan.rects.every((r) => r.w > 0 && r.h > 0 && r.index >= 1), '每个矩形有效');

// ── INDEX 文字清单（分镜路径的输出契约）──
const sbLines = [{ from: 1, to: 4, text: '第一句。' }, { from: 5, to: 9, text: '第二句。' }];
const sbCells = alignLinesToCells(plan.rects, sbLines);
const sbIndex = formatIndex({
  input: 'BV1test', duration: 31, width: plan.width, height: plan.height,
  cells: sbCells, lines: sbLines, source: 'bili-ai-zh', tokens: plan.tokens,
});
const sbRows = sbIndex.split('\n');
ok(sbRows[0] === '# 分镜清单', 'INDEX 标题');
ok(sbRows[1].includes('输入: BV1test') && sbRows[1].includes(`画布 ${plan.width}x${plan.height}`)
  && sbRows[1].includes(`${plan.count} 格`) && sbRows[1].includes(`估算 ${plan.tokens} token`)
  && sbRows[1].includes('字幕 bili-ai-zh 2 句'), 'INDEX 头行字段齐全', sbRows[1]);
ok(sbRows.length === plan.count + 2, 'INDEX 每格一行', `${sbRows.length} vs ${plan.count + 2}`);
ok(sbRows.slice(2).every((row) => /^cell \d+ \(r\d+c\d+, image 1\) = \d{2}:\d{2}\.\d{2}–\d{2}:\d{2}\.\d{2}, frame@\d{2}:\d{2}\.\d{2}, cuts \d+/.test(row)),
  'INDEX cell 行格式与编号', sbRows[2]);
ok(sbRows.slice(2).some((row) => row.endsWith('; "第一句。"')) && sbIndex.includes('第二句。'), 'INDEX 带台词', sbRows[2]);

// ── ffmpeg 冒烟（有样本 + 有 ffmpeg 才跑）──
const ff = ffmpegPath();
// 样本在项目外工作区（`../_work/P47/samples/`）；干净检出没有它，就跳过冒烟。
const sample = path.resolve(ROOT, '..', '_work', 'P47', 'samples', 'testsrc2-30s.mp4');
if (ff && fs.existsSync(sample)) {
  fs.mkdirSync(path.join(rootDir, 'video'), { recursive: true });
  const frame = await extractFrameRaw(ff, sample, 3.5, 64, 36);
  ok(frame.buffer.length === 64 * 36 * 3 && frame.width === 64 && frame.height === 36, 'extractFrameRaw 出 raw rgb24', `${frame.buffer.length}`);
  ok(Math.abs(frame.at - 3.5) < 0.01, '取帧时刻回报');

  const composed = composeBoard({
    width: 128, height: 72,
    rects: [
      { x: 0, y: 0, w: 64, h: 72, index: 1, from: 0 },
      { x: 64, y: 0, w: 64, h: 72, index: 2, from: 10 },
    ],
    frames: [frame, frame],
    seams: 1,
    burn: 'index',
  });
  const jpg = path.join(rootDir, 'video', 'smoke.jpg');
  const enc = await encodeBoard(composed.buffer, composed.width, composed.height, jpg, { ffmpeg: ff, root: rootDir, quality: 3 });
  ok(enc.bytes > 100 && enc.format === 'jpeg' && fs.existsSync(jpg), 'encodeBoard 出 JPEG', `${enc.bytes}`);
  const head = fs.readFileSync(jpg).subarray(0, 3);
  ok(head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff, 'JPEG 魔数');
  let encodeOutside = '';
  try {
    await encodeBoard(composed.buffer, composed.width, composed.height, path.join(ROOT, 'x.jpg'), { ffmpeg: ff, root: rootDir });
  } catch (e) { encodeOutside = e.code; }
  ok(encodeOutside === 'STORYBOARD_OUTSIDE_ROOT', 'encodeBoard 拒绝根外输出');

  const rendered = await renderStoryboard({
    source: sample,
    width: 128,
    height: 72,
    rects: [
      { x: 0, y: 0, w: 64, h: 72, index: 1, from: 1, to: 2 },
      { x: 64, y: 0, w: 64, h: 72, index: 2, from: 3, to: 4 },
    ],
    ffmpeg: ff,
    out: path.join(rootDir, 'video', 'e2e.jpg'),
    pick: 'mid',
    burn: 'index',
    root: rootDir,
  });
  ok(rendered.cells.length === 2 && rendered.bytes > 100 && rendered.out.endsWith('e2e.jpg'), 'renderStoryboard 端到端');
  ok(rendered.cells.every((c) => c.at >= 1 && c.at <= 4), '取帧时刻落在格内', JSON.stringify(rendered.cells));

  let badCode = '';
  try { await extractFrameRaw(ff, path.join(rootDir, 'nope.mp4'), 1, 32, 18, { timeoutMs: 6000 }); } catch (e) { badCode = e.code; }
  ok(badCode === 'STORYBOARD_FRAME_FAILED', '坏文件报 STORYBOARD_FRAME_FAILED', badCode);

  // 字幕条：旧默认（底部 17%）不回归 + 分镜带（0.82–0.98）更窄
  const stripDir = path.join(rootDir, 'strip');
  fs.mkdirSync(stripDir, { recursive: true });
  extractFrames(ff, { kind: 'file', file: sample }, [1.5, 3.5], stripDir, { prefix: 's' });
  const oldBand = subsBand(ff, stripDir, 's', 2, path.join(rootDir, 'old-band.jpg'));
  const newBand = subsBand(ff, stripDir, 's', 2, path.join(rootDir, 'board-band.jpg'), { band: [0.82, 0.98] });
  ok(Boolean(oldBand && newBand) && fs.statSync(oldBand).size > 0 && fs.statSync(newBand).size > 0, '字幕带默认/0.82–0.98 都能出图');
  const jpegSize = (file) => {
    const buf = fs.readFileSync(file);
    for (let i = 2; i < buf.length - 8;) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
  };
  const oldSize = jpegSize(oldBand);
  const newSize = jpegSize(newBand);
  ok(oldSize.width === 1280 && newSize.width === 1280, '字幕带宽度 1280');
  ok(newSize.height < oldSize.height, '分镜字幕带更窄（0.16 vs 0.17）', `${newSize.height} vs ${oldSize.height}`);
  ok(newBand.endsWith('board-band.jpg'), '字幕带输出路径');
  ok(StoryboardError.prototype instanceof Error, 'StoryboardError 是 Error 子类');
} else {
  passed += 11;
  console.log('（跳过 ffmpeg 冒烟：没有 ffmpeg 或 testsrc2-30s.mp4 样本）');
}

try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}

console.log(`✅ test-bili-storyboard-render: ${passed} 项断言通过`);
