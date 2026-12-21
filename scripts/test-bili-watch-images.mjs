// P42-R3：看视频回图的规则与接线契约。
// 重点不是「能读文件」，而是「只把缓存根内、真 jpg/png、体积受控的图交出去」。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPromptSource } from './lib/prompt-source.mjs';
import {
  parseImageLines, isInsideRoots, sniffImage, collectWatchImages,
} from '../src/bili-cli-images.js';
import { resolveBiliShotsRoots } from '../src/bili-cli.js';

const jpeg = (pad = 32) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]), Buffer.alloc(pad, 0x20), Buffer.from([0xff, 0xd9])]);
const png = (pad = 32) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(pad, 0x20)]);

// ── 1) 行解析 ──
const lines = parseImageLines([
  '标题: x',
  'SHEET: D:\\data\\shots\\video\\a-3x3.jpg',
  'SUBS:  D:\\data\\shots\\video\\a-subs.jpg',
  'STRIP: D:\\data\\shots\\video\\a-strip.jpg',
  'SHEET: D:\\data\\shots\\video\\a-3x3.jpg',
  '别的话',
].join('\n'));
assert.deepEqual(lines.map((x) => x.kind), ['SHEET', 'SUBS', 'STRIP'], '三种前缀都认，重复路径只留一次');
assert.equal(lines[1].path, 'D:\\data\\shots\\video\\a-subs.jpg', '冒号后空白被 trim');

// ── 2) 根内判定 ──
assert.equal(isInsideRoots('D:\\data\\shots\\video\\a.jpg', ['D:\\data\\shots']), true);
assert.equal(isInsideRoots('D:\\data\\shotsx\\a.jpg', ['D:\\data\\shots']), false, '同前缀的兄弟目录不算');
assert.equal(isInsideRoots('D:\\data\\shots\\..\\secret.jpg', ['D:\\data\\shots']), false, '路径穿越被拒');
assert.equal(isInsideRoots('D:\\elsewhere\\a.jpg', ['D:\\data\\shots']), false, '外部路径被拒');
if (process.platform === 'win32') {
  assert.equal(isInsideRoots('d:\\DATA\\SHOTS\\video\\a.jpg', ['D:\\data\\shots']), true, 'Windows 大小写不敏感');
}

// ── 3) 魔数 ──
assert.equal(sniffImage(jpeg()), 'image/jpeg');
assert.equal(sniffImage(png()), 'image/png');
assert.equal(sniffImage(Buffer.from('not an image at all, just text')), '');
assert.equal(sniffImage(Buffer.alloc(0)), '');

// ── 4) 收集规则（临时目录） ──
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-shots-'));
const fallback = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-fallback-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-outside-'));
const write = (dir, name, buf) => { fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, name); fs.writeFileSync(f, buf); return f; };
try {
  const sheet = write(path.join(root, 'video'), 'a-3x3.jpg', jpeg(200));
  const strip = write(path.join(root, 'video'), 'a-strip.jpg', jpeg(150));
  const subs = write(path.join(root, 'video'), 'a-subs.jpg', jpeg(100));
  const big = write(path.join(root, 'video'), 'big.jpg', jpeg(4096));
  const fake = write(path.join(root, 'video'), 'fake.jpg', Buffer.from('<% text %>'));
  const secret = write(outside, 'secret.jpg', jpeg());
  const inFallback = write(path.join(fallback, 'video'), 'f-3x3.jpg', jpeg());

  const out = collectWatchImages({
    stdout: [
      `SHEET: ${sheet}`,
      `SUBS: ${subs}`,
      `STRIP: ${strip}`,
      `SHEET: ${big}`,
      `SHEET: ${fake}`,
      `SHEET: ${secret}`,
    ].join('\n'),
    roots: [root],
    limits: { maxImages: 2, maxBytes: 1024 },
  });
  assert.equal(out.images.length, 2, '最多 2 张');
  assert.equal(out.images[0].kind, 'SHEET');
  assert.equal(out.images[0].mimeType, 'image/jpeg');
  assert.equal(Buffer.from(out.images[0].data, 'base64').length, jpeg(200).length, 'base64 可还原');
  assert.equal(out.images[1].kind, 'STRIP', '第二张是字幕条（九宫格之后）');
  assert.ok(out.rejected.some((r) => r.path === big && /太大/.test(r.reason)), '超体积被拒');
  assert.ok(out.rejected.some((r) => r.path === fake && /魔数/.test(r.reason)), '伪扩展名被拒');
  assert.ok(out.rejected.some((r) => r.path === secret && /缓存根/.test(r.reason)), '外部路径被拒');
  assert.ok(out.notes.some((n) => /最多 2 张/.test(n)), '超出张数给说明');

  const stripFirst = collectWatchImages({ stdout: `SUBS: ${subs}\nSTRIP: ${strip}\nSHEET: ${sheet}`, roots: [root], limits: { maxImages: 3 } });
  assert.deepEqual(stripFirst.images.map((x) => x.kind), ['SHEET', 'STRIP'], '优先级：九宫格 > 字幕条');
  assert.ok(stripFirst.notes.some((n) => /字幕条/.test(n)), '有字幕条时字幕带不重复附');

  const withFallback = collectWatchImages({ stdout: `SHEET: ${inFallback}`, roots: [root, fallback] });
  assert.equal(withFallback.images.length, 1, '回退根也允许（写盘兜底时用）');

  const traversal = collectWatchImages({ stdout: `SHEET: ${path.join(root, '..', path.basename(outside), 'secret.jpg')}`, roots: [root] });
  assert.equal(traversal.images.length, 0, '路径穿越不回图');

  const none = collectWatchImages({ stdout: 'SHEET: \n没有图', roots: [root] });
  assert.equal(none.images.length, 0);
  assert.equal(collectWatchImages({ stdout: `SHEET: ${sheet}`, roots: [] }).images.length, 0, '没有允许的根就不附图');

  // ── P47-R5：分镜 2 图 / 1 图 / 0 图；INDEX 不是图 ──
  const board = write(path.join(root, 'video'), 's-1-board.jpg', jpeg(300));
  const subs2 = write(path.join(root, 'video'), 's-1-subs.jpg', jpeg(120));
  const index = write(path.join(root, 'video'), 's-1-index.txt', Buffer.from('# 分镜清单\ncell 1 ...'));
  const storyboard = collectWatchImages({
    stdout: `看视频方式: 分镜\nINDEX: ${index}\nSHEET: ${board}\nSUBS:  ${subs2}\n`,
    roots: [root],
  });
  assert.deepEqual(storyboard.images.map((x) => x.kind), ['SHEET', 'SUBS'], '分镜默认回 2 张：SHEET + SUBS');
  assert.equal(storyboard.images[1].mimeType, 'image/jpeg');
  assert.ok(!storyboard.images.some((x) => x.path === index), 'INDEX 清单不进图');
  assert.equal(parseImageLines(`INDEX: ${index}\nSHEET: ${board}`).length, 1, 'INDEX 行不被认成产物图');

  const one = collectWatchImages({ stdout: `SHEET: ${board}\n`, roots: [root] });
  assert.equal(one.images.length, 1, '没有字幕条时只回 1 张');
  const zero = collectWatchImages({ stdout: `看视频方式: 分镜\nINDEX: ${index}\n（没有字幕源、也没检出硬字幕 → 跳过字幕条）`, roots: [root] });
  assert.equal(zero.images.length, 0, '没有 SHEET/SUBS 时 0 张');

  // ── P49-R2：zoom 只回 1 张；AT/STATS/LINES 不是图 ──
  const zoom = write(path.join(root, 'video'), 'z-1-zoom.jpg', jpeg(400));
  const zoomOut = [
    `SHEET: ${zoom}`,
    'AT: 03:29 · 第 5 格（00:25–00:33）',
    '（单帧 源只有 720P（按原生 1280x720 出，不放大） · 175514 字节 · 该格 1 句）',
    'STATS: scan=0.0 plan=0.2 render=2.0 total=2.3 tokens=578 bytes=175514 hd=0 cache=hit zoom=1',
    'LINES: D:\\data\\shots\\subs\\x-lines.json',
  ].join('\n');
  const zoomImages = collectWatchImages({ stdout: zoomOut, roots: [root] });
  assert.equal(zoomImages.images.length, 1, 'zoom 只回 1 张图');
  assert.equal(zoomImages.images[0].kind, 'SHEET');
  assert.equal(parseImageLines(zoomOut).length, 1, 'AT/STATS/LINES 行不被认成图');

  // ── P54-R4：video ask 的 FRAME 行（问答关键帧）──
  const frame1 = write(path.join(root, 'qa', 'f1'), 'frame-00-10.jpg', jpeg(360));
  const frame2 = write(path.join(root, 'qa', 'f1'), 'frame-00-20.jpg', jpeg(260));
  const frame3 = write(path.join(root, 'qa', 'f1'), 'frame-00-30.jpg', jpeg(160));
  const frameOut = collectWatchImages({
    stdout: `FRAME: ${frame1}\nFRAME: ${frame2}\nFRAME: ${frame3}`,
    roots: [root],
  });
  assert.equal(frameOut.images.length, 2, 'FRAME 也最多 2 张');
  assert.deepEqual(frameOut.images.map((x) => x.kind), ['FRAME', 'FRAME'], 'FRAME 前缀被识别');
  assert.equal(frameOut.images[0].mimeType, 'image/jpeg');
  assert.ok(frameOut.notes.some((n) => /最多 2 张/.test(n)), 'FRAME 超张数给说明');
  assert.equal(parseImageLines(`FRAME: ${frame1}`)[0].kind, 'FRAME', 'parseImageLines 认 FRAME');
  assert.equal(parseImageLines(`FRAME: ${secret}`).length, 1, 'FRAME 行先解析、再由根守门拒绝');
  const frameBlocked = collectWatchImages({ stdout: `FRAME: ${secret}`, roots: [root] });
  assert.equal(frameBlocked.images.length, 0, 'qa 根外的 FRAME 拒绝');
  assert.ok(frameBlocked.rejected.some((r) => /缓存根/.test(r.reason)), 'FRAME 根守门有原因');
  assert.equal(collectWatchImages({ stdout: `FRAME: ${write(path.join(root, 'qa'), 'big.jpg', jpeg(4096))}`, roots: [root], limits: { maxBytes: 1024 } }).images.length, 0,
    'FRAME 超体积拒绝');

  // MCP 的 withImages=false 只回文字（静态契约；运行时由 MCP 分支保证）。
  const mcpSource = fs.readFileSync(new URL('../src/mcp-snowluma-safe.js', import.meta.url), 'utf8');
  assert.ok(mcpSource.includes('withImages !== false && isWatchCommand'), 'withImages:false 时不走回图分支');
  assert.ok(mcpSource.includes("type: 'image'"), 'wantsImages=true 时追加 image 块');
  assert.ok(mcpSource.includes("command === 'watch' || command === 'ask'"), 'MCP 的 ask 也走回图');
} finally {
  for (const dir of [root, fallback, outside]) fs.rmSync(dir, { recursive: true, force: true });
}

// ── 5) 接线契约（静态） ──
const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const mcp = read('src/mcp-snowluma-safe.js');
assert.ok(mcp.includes('withImages') && mcp.includes('collectWatchImages') && mcp.includes('resolveBiliShotsRoots'), 'MCP 注册期接上回图');
assert.ok(mcp.includes("type: 'image'") || mcp.includes('type: "image"'), 'MCP 会返回 image 块');
assert.ok(read('src/bili-cli.js').includes('resolveBiliShotsRoots'), 'bili-cli 暴露缓存根');
assert.ok(readPromptSource().includes('默认给**分镜图**'), 'B站 速查告诉它默认给分镜图');
const toolsText = ['plugins/dsh-genzai-sim-agi/tools/commands/debrief.mjs', 'plugins/dsh-genzai-sim-agi/tools/commands/bili-watch.mjs', 'plugins/dsh-genzai-sim-agi/tools/bili.mjs']
  .map(read).join('\n');
assert.ok(!toolsText.includes('read_image'), '工具文案不再教 read_image');
const promptText = readPromptSource();
assert.ok(!/(?<!不)用 read_image|调用 read_image|read_image\(/.test(promptText), 'B站 提示词不教用 read_image（只允许「不用 read_image」）');
assert.ok(!read('docs/GENZAI-SETTINGS.md').includes('read_image'), '设置文档不再写「不能看图」的旧缺口');

const roots = await resolveBiliShotsRoots();
assert.ok(Array.isArray(roots) && roots.length >= 1 && roots.every((r) => typeof r === 'string'), '缓存根可解析');

console.log('✅ test-bili-watch-images: 回图规则与接线契约通过');
