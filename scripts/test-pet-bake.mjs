#!/usr/bin/env node
// @domain voice-pet
// @slow 真跑 ffmpeg 编码（VP9 + alpha，两个包共 7 次）与 ffprobe / libvpx alpha 解码
/**
 * test-pet-bake.mjs —— P68-S6 门禁：烘焙工具链（RGBA PNG 序列 → 透明 WebM 帧包 + manifest）。
 *
 * 为什么：S6 正式烘焙要等 S4 的 PSD 层；但工具链必须现在就能自证。这个门禁用**纯 node 手写的
 * RGBA PNG**（zlib，零第三方）造 240×270 合成 fixture（圆 + 中心十字，24 帧，idle/walk 两段，
 * 圆上下移动），真跑 `bake-frames.mjs`：
 *   · 产物存在、ffprobe 实测 vp9 / 240×270 / 24fps / 24 帧 / 1.000s / AlphaMode=1；
 *   · alpha 是真的：用 `-c:v libvpx-vp9` 解码首帧 alpha 平面，透明像素占比 >0、bbox 落在圆上；
 *   · manifest 过 `frame-engine.js` 的 validateManifest()，feetOffset 与实测 alpha 底行按
 *     引擎 fitRect 口径复算一致（±2px）；
 *   · 幂等：二次运行 skip、产物/ manifest/.bake.json 字节不变；改一帧后 skip 失效、只重编该动作；
 *   · --check 通过且不写盘；源变了 --check 判死；参数不符 --check 判死；
 *   · 640×720 + --crop + --actions 路径；--rebuild 重编字节一致（-fflags +bitexact 的可复现）；
 *   · 负例：缺帧 / 编号有洞 / 尺寸不一致 / 非 RGBA / --only 排除 idle 都带错误码退出 1。
 *
 * 没有 ffmpeg（GENZAI_FFMPEG 或 <本机路径> 或 PATH）时打印
 * `⏭️ 跳过（找不到 ffmpeg）` 退出 0（与 test-pet-edge-alpha 缺 Electron 同款）。
 *
 * 临时目录只从 os.tmpdir() 派生、前缀 genzai-、删前打印并断言；不写仓库内任何文件。
 *
 * 运行：node scripts/test-pet-bake.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TOOL = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'tools', 'bake-frames.mjs');
const FRAME_ENGINE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'renderer', 'frame-engine.js');
const require = createRequire(import.meta.url);
const engine = require(FRAME_ENGINE);
// 工具的纯函数（源指纹/复核）直接从模块 import，门禁用假目录模拟"两次哈希不同"，不往编码中途注入。
const toolApi = await import(pathToFileURL(TOOL).href);

// ── 找 ffmpeg / ffprobe（缺了就跳过）──────────────────────────────────────
function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function fromPath(bin) {
  const exe = process.platform === 'win32' ? `${bin}.exe` : bin;
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, exe);
    if (isFile(candidate)) return candidate;
  }
  return '';
}

const FFMPEG = (() => {
  const env = String(process.env.GENZAI_FFMPEG || '').trim();
  if (env) return path.resolve(env);
  return fromPath('ffmpeg');
})();
const FFPROBE = (() => {
  const env = String(process.env.GENZAI_FFPROBE || '').trim();
  if (env) return path.resolve(env);
  // 本机约定路径（与任务书一致）；PATH 上没有 ffmpeg 时也认它。
  const preset = process.platform === 'win32'
    ? path.join('<本机路径>', 'ffmpeg.exe')
    : '';
  const ffmpeg = isFile(FFMPEG) ? FFMPEG : isFile(preset) ? preset : '';
  if (!ffmpeg) return fromPath('ffprobe');
  const sibling = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  return isFile(sibling) ? sibling : fromPath('ffprobe');
})();
const FFMPEG_OK = isFile(FFMPEG) ? FFMPEG : (isFile(process.platform === 'win32' ? '<本机路径>' : '') ? '<本机路径>' : '');

if (!FFMPEG_OK || !isFile(FFPROBE)) {
  console.log('⏭️  跳过（找不到 ffmpeg/ffprobe）—— 设 GENZAI_FFMPEG / GENZAI_FFPROBE，或放到 <本机路径>\\');
  process.exit(0);
}
const FF = FFMPEG_OK;
const FP = FFPROBE;

// ── 断言 ──────────────────────────────────────────────────────────────────
let failures = 0;
let passes = 0;
const ok = (cond, label, extra = '') => {
  if (cond) {
    passes += 1;
    console.log(`✅ ${label}`);
  } else {
    failures += 1;
    console.error(`❌ ${label}${extra ? ` — ${extra}` : ''}`);
  }
};
const eq = (actual, expected, label) => {
  ok(actual === expected, label, `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
};
const near = (actual, expected, tolerance, label) => {
  ok(Number.isFinite(Number(actual)) && Math.abs(Number(actual) - Number(expected)) <= tolerance,
    label, `实际 ${actual}，期望 ${expected} ±${tolerance}`);
};
const includes = (text, needle, label) => ok(String(text).includes(needle), label, `没找到「${needle}」`);
const matches = (text, pattern, label) => ok(pattern.test(String(text)), label, `没匹配 ${pattern}`);

// ── 手写 PNG（零第三方：zlib + CRC32）─────────────────────────────────────
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let k = 0; k < 8; k += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value;
  }
  return table;
})();
function crc32(buf) {
  let crc = 0xffffffff;
  for (let index = 0; index < buf.length; index += 1) crc = CRC_TABLE[(crc ^ buf[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}
/** channels=4/colorType=6（RGBA）或 channels=1/colorType=0（灰度，做负例）。 */
function encodePng(width, height, pixels, channels, colorType) {
  const stride = width * channels + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter: none
    pixels.copy(raw, y * stride + 1, y * width * channels, (y + 1) * width * channels);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 240×270：半径 90 的圆 + 中心十字（十字在圆内，不改变 alpha bbox）。 */
function drawFrame({ cx, cy, radius, crossColor }) {
  const width = 240;
  const height = 270;
  const rgba = Buffer.alloc(width * height * 4);
  const put = (x, y, [r, g, b]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 4;
    rgba[offset] = r;
    rgba[offset + 1] = g;
    rgba[offset + 2] = b;
    rgba[offset + 3] = 255;
  };
  for (let y = Math.max(0, cy - radius); y <= Math.min(height - 1, cy + radius); y += 1) {
    const dy = y - cy;
    const dx = Math.floor(Math.sqrt(Math.max(0, radius * radius - dy * dy)));
    for (let x = Math.max(0, cx - dx); x <= Math.min(width - 1, cx + dx); x += 1) put(x, y, [79, 195, 247]);
  }
  for (let y = cy - 4; y <= cy + 4; y += 1) for (let x = cx - 60; x <= cx + 60; x += 1) put(x, y, crossColor);
  for (let y = cy - 60; y <= cy + 60; y += 1) for (let x = cx - 4; x <= cx + 4; x += 1) put(x, y, crossColor);
  return rgba;
}

const FRAME_COUNT = 24;
const WHITE = [255, 255, 255];
const RED = [255, 64, 64];
function writeFrameInto(dir, index, crossColor, amplitude, phase) {
  const cy = 135 + Math.round((amplitude || 6) * Math.sin(((index - 1) / FRAME_COUNT) * Math.PI * 2 + (phase || 0)));
  const rgba = drawFrame({ cx: 120, cy, radius: 90, crossColor });
  fs.writeFileSync(path.join(dir, `frame-${String(index).padStart(4, '0')}.png`), encodePng(240, 270, rgba, 4, 6));
}
function writeAction(root, action, amplitude, phase) {
  const dir = path.join(root, action);
  fs.mkdirSync(dir, { recursive: true });
  for (let index = 1; index <= FRAME_COUNT; index += 1) writeFrameInto(dir, index, WHITE, amplitude, phase);
  return dir;
}

// ── ffprobe / alpha 解码（门禁自己量，不信工具自报）────────────────────────
function probe(file) {
  const result = spawnSync(FP, [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries',
    'stream=codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,nb_read_frames,nb_frames:stream_tags=alpha_mode:format=duration',
    '-of', 'json', file,
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`ffprobe 失败：${(result.stderr || '').slice(-400)}`);
  const parsed = JSON.parse(result.stdout || '{}');
  const stream = parsed.streams && parsed.streams[0] || {};
  const tags = stream.tags || {};
  const [num, den] = String(stream.r_frame_rate || '0/1').split('/').map(Number);
  return {
    codec: stream.codec_name,
    width: stream.width,
    height: stream.height,
    pixFmt: stream.pix_fmt,
    alphaMode: String(tags.alpha_mode || tags.ALPHA_MODE || '') === '1',
    fps: den ? num / den : 0,
    fpsText: `${num}/${den}`,
    frames: Number(stream.nb_read_frames || stream.nb_frames || 0),
    duration: Number(parsed.format && parsed.format.duration),
  };
}
function decodeAlpha(file, width, height) {
  const result = spawnSync(FF, [
    '-v', 'error', '-c:v', 'libvpx-vp9', '-i', file, '-frames:v', '1',
    '-vf', 'alphaextract,format=gray', '-f', 'rawvideo', 'pipe:1',
  ], { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0 || !result.stdout || result.stdout.length !== width * height) {
    throw new Error(`解 alpha 失败：${(result.stderr || '').slice(-400)}`);
  }
  return result.stdout;
}
function planeBBox(plane, width, height, threshold = 12) {
  let top = -1;
  let bottom = -1;
  let left = -1;
  let right = -1;
  let transparent = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (plane[y * width + x] < threshold) {
        transparent += 1;
        continue;
      }
      if (top < 0) top = y;
      bottom = y;
      if (left < 0 || x < left) left = x;
      if (x > right) right = x;
    }
  }
  return { top, bottom, left, right, transparent, total: width * height };
}
function shaFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function runTool(args) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GENZAI_FFMPEG: FF, GENZAI_FFPROBE: FP },
  });
}
function countFrames(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => /^frame-\d{4}\.png$/.test(name)).length;
  } catch {
    return 0;
  }
}

// ── 临时目录（$TEMP 派生 + genzai- 前缀 + 删前断言/打印）───────────────────
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-bake-'));
const tmpBase = path.resolve(os.tmpdir());
if (!path.resolve(tmpDir).startsWith(tmpBase + path.sep) || !path.basename(tmpDir).startsWith('genzai-')) {
  throw new Error(`临时目录越界：${tmpDir}`);
}

let cleaned = false;
function cleanup() {
  if (cleaned || !fs.existsSync(tmpDir)) {
    cleaned = true;
    return;
  }
  cleaned = true;
  if (!path.resolve(tmpDir).startsWith(tmpBase + path.sep) || !path.basename(tmpDir).startsWith('genzai-')) {
    throw new Error(`拒绝删除非 genzai 临时目录：${tmpDir}`);
  }
  console.log(`将删除临时目录：${tmpDir}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.on('exit', () => {
  try {
    cleanup();
  } catch (error) {
    console.error(`清理临时目录失败：${error.message}`);
  }
});

const FIXTURES = path.join(tmpDir, 'frames');
const PACK_A = path.join(tmpDir, 'pack-a');
const PACK_B = path.join(tmpDir, 'pack-640');
const PACK_DRY = path.join(tmpDir, 'pack-dry');

console.log('## 0. 工具静态契约（零第三方依赖 / alpha 参数写死在工具里）');
{
  const source = fs.readFileSync(TOOL, 'utf8');
  ok(isFile(TOOL), 'bake-frames.mjs 存在');
  ok(!/\bfrom\s+['"](?!node:)/.test(source), '只 import node: 内置模块（零第三方依赖）');
  ok(!/\brequire\s*\(\s*['"]/.test(source), '没有 require("npm 包")');
  includes(source, "'-pix_fmt', PIX_FMT", '编码显式 -pix_fmt yuva420p');
  includes(source, "'-auto-alt-ref', '0'", '编码显式 -auto-alt-ref 0（VP9 alpha 关键坑）');
  includes(source, "'libvpx-vp9'", '解码 alpha 用 libvpx-vp9 解码器（默认 vp9 解码器不吐 alpha）');
  includes(source, "'+bitexact'", 'muxer bitexact（同输入两次编码字节一致）');
  includes(source, "'--crf'", '支持 --crf 开关（18–32，默认 28）');
  for (const code of ['PET_BAKE_NO_FFMPEG', 'PET_BAKE_NO_FRAMES', 'PET_BAKE_SIZE_MISMATCH', 'PET_BAKE_MANIFEST_INVALID', 'PET_BAKE_ENCODE_FAILED', 'PET_BAKE_SOURCE_CHANGED']) {
    includes(source, code, `错误码 ${code} 在工具里`);
  }
  for (const fn of ['snapshotSourceFrames', 'diffSourceSnapshots', 'assertSourcesUnchanged']) {
    ok(new RegExp(`export function ${fn}`).test(source), `导出可测函数 ${fn}`);
  }
  const verifyAt = source.indexOf('assertSourcesUnchanged(ctx.actions');
  const manifestWriteAt = source.indexOf('writeIfChanged(manifestFile');
  ok(verifyAt > 0 && manifestWriteAt > verifyAt, 'runBake 在写 manifest 之前复核源指纹（顺序断言）');
  // P69：清单 JSON 与 webm 同套原子写（tmp + rename），不再直接覆盖半截文件。
  includes(source, 'fs.writeFileSync(temp, text)', '清单先写同目录临时文件');
  includes(source, 'fs.renameSync(temp, file)', '清单临时文件 rename 覆盖（原子）');
  ok(!/fs\.writeFileSync\(file,\s*text\)/.test(source), '不再直接 writeFileSync 目标清单');
  ok(/if \(isFile\(temp\)\) fs\.rmSync\(temp, \{ force: true \}\)/.test(source), '写失败清理临时文件');
  includes(source, 'function orphanWebmFiles', '孤儿 webm 清单驱动清理助手存在');
}

console.log('\n## 1. 合成 fixture（纯 node 写 RGBA PNG）');
{
  writeAction(FIXTURES, 'idle', 6, 0);
  writeAction(FIXTURES, 'walk', 12, Math.PI / 2);
  eq(countFrames(path.join(FIXTURES, 'idle')), FRAME_COUNT, 'idle 24 帧');
  eq(countFrames(path.join(FIXTURES, 'walk')), FRAME_COUNT, 'walk 24 帧');
  const header = fs.readFileSync(path.join(FIXTURES, 'idle', 'frame-0001.png')).subarray(16, 24);
  eq(header.readUInt32BE(0), 240, 'fixture 宽 240');
  eq(header.readUInt32BE(4), 270, 'fixture 高 270');
  ok(fs.readFileSync(path.join(FIXTURES, 'idle', 'frame-0001.png'))[25] === 6, 'fixture 是 RGBA（colorType=6）');
}

console.log('\n## 1b. 源指纹/复核纯函数（确定性，不靠"编码中途改帧"注入）');
{
  const monitorIdle = path.join(tmpDir, 'monitor', 'idle');
  fs.mkdirSync(monitorIdle, { recursive: true });
  for (const name of ['frame-0001.png', 'frame-0002.png']) {
    fs.copyFileSync(path.join(FIXTURES, 'idle', name), path.join(monitorIdle, name));
  }
  const action2 = { id: 'idle', files: [1, 2].map((n) => path.join(monitorIdle, `frame-000${n}.png`)) };
  const before = toolApi.snapshotSourceFrames([action2]);
  eq(before.length, 1, '快照按动作组织');
  eq(before[0].frames.length, 2, '快照逐帧记录');
  eq(before[0].frames[0].name, 'frame-0001.png', '快照记文件名');
  ok(/^[0-9a-f]{64}$/.test(before[0].frames[0].sha256), '快照记 sha256');
  writeFrameInto(monitorIdle, 2, RED, 6, 0); // 合法 RGBA，内容确定性变化
  const after = toolApi.snapshotSourceFrames([action2]);
  eq(after[0].frames[0].sha256, before[0].frames[0].sha256, '未改的帧 sha256 不变');
  ok(after[0].frames[1].sha256 !== before[0].frames[1].sha256, '改过的帧 sha256 变了');
  const diff = toolApi.diffSourceSnapshots(before, after);
  eq(diff.length, 1, 'diff 只报 1 个动作');
  eq(diff[0].id, 'idle', 'diff 点名动作');
  eq(diff[0].changed.join(','), 'frame-0002.png', 'diff 点名改过的帧');
  eq(diff[0].missing.length + diff[0].added.length, 0, 'diff 没有误报缺失/新增');
  let changedError = null;
  try {
    toolApi.assertSourcesUnchanged([action2], before);
  } catch (error) {
    changedError = error;
  }
  ok(changedError && changedError.code === 'PET_BAKE_SOURCE_CHANGED', '复核不一致 → PET_BAKE_SOURCE_CHANGED',
    changedError ? changedError.message : '没有抛错');
  includes(String(changedError && changedError.hint), '没有写 manifest', 'SOURCE_CHANGED 的 hint 说明没写 manifest/.bake.json');
  // 新增帧也判死（added）
  fs.copyFileSync(path.join(FIXTURES, 'idle', 'frame-0003.png'), path.join(monitorIdle, 'frame-0003.png'));
  const action3 = { id: 'idle', files: [1, 2, 3].map((n) => path.join(monitorIdle, `frame-000${n}.png`)) };
  const addedDiff = toolApi.diffSourceSnapshots(toolApi.snapshotSourceFrames([action2]), toolApi.snapshotSourceFrames([action3]));
  ok(addedDiff.length === 1 && addedDiff[0].added.join(',') === 'frame-0003.png', '新增帧 → diff.added');
  // 源帧缺失：不甩裸 ENOENT，统一 NO_FRAMES + 动作/第几帧
  fs.rmSync(path.join(monitorIdle, 'frame-0001.png'));
  let missingError = null;
  try {
    toolApi.snapshotSourceFrames([action3]);
  } catch (error) {
    missingError = error;
  }
  ok(missingError && missingError.code === 'PET_BAKE_NO_FRAMES', '缺帧 → PET_BAKE_NO_FRAMES（不是裸 ENOENT）',
    missingError ? missingError.message : '没有抛错');
  includes(String(missingError && missingError.message), '动作 idle 缺第 1 帧', '缺帧提示点名动作 + 第几帧');
  includes(String(missingError && missingError.message), 'ENOENT', '缺帧提示保留底层原因 ENOENT');
  ok(toolApi.diffSourceSnapshots(before, before).length === 0, '相同快照 diff 为空（无误报）');
}

console.log('\n## 2. 烘焙 A（240×270，自动发现两个动作）');
const bakeA = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT)]);
{
  eq(bakeA.status, 0, 'bake A 退出码 0', (bakeA.stderr || '').slice(-400));
  matches(bakeA.stdout, /bake\s+idle/, '日志 bake idle');
  matches(bakeA.stdout, /bake\s+walk/, '日志 bake walk');
  for (const name of ['idle.webm', 'walk.webm', 'manifest.json', '.bake.json']) {
    ok(isFile(path.join(PACK_A, name)), `产物存在 ${name}`);
  }
  const idle = probe(path.join(PACK_A, 'idle.webm'));
  console.log(`   ffprobe idle.webm：codec=${idle.codec} ${idle.width}×${idle.height} pix_fmt=${idle.pixFmt} ` +
    `tags.alpha_mode=${idle.alphaMode ? 1 : 0} r_frame_rate=${idle.fpsText} nb_read_frames=${idle.frames} duration=${idle.duration.toFixed(6)}`);
  eq(idle.codec, 'vp9', 'idle.webm 是 vp9');
  eq(idle.width, 240, 'idle.webm 宽 240');
  eq(idle.height, 270, 'idle.webm 高 270');
  ok(idle.alphaMode, 'idle.webm 容器带 alpha（AlphaMode=1）');
  near(idle.fps, 24, 0.001, 'idle.webm 24fps');
  eq(idle.frames, 24, 'idle.webm 24 帧');
  near(idle.duration, 1.0, 0.002, 'idle.webm 时长 1.000s');
  const walk = probe(path.join(PACK_A, 'walk.webm'));
  eq(walk.codec, 'vp9', 'walk.webm 是 vp9');
  eq(walk.frames, 24, 'walk.webm 24 帧');
  ok(walk.alphaMode, 'walk.webm 容器带 alpha');
  // alpha 是真的：libvpx 解码首帧
  const plane = decodeAlpha(path.join(PACK_A, 'idle.webm'), 240, 270);
  const bbox = planeBBox(plane, 240, 270);
  const transparentRatio = bbox.transparent / bbox.total;
  console.log(`   alpha 实测 idle 首帧：透明 ${(transparentRatio * 100).toFixed(1)}%，bbox x ${bbox.left}..${bbox.right}、y ${bbox.top}..${bbox.bottom}`);
  ok(transparentRatio > 0.5 && transparentRatio < 0.75, 'alpha 真通道：透明像素约 60%（不是全 255）', transparentRatio.toFixed(4));
  near(bbox.bottom, 225, 2, 'alpha bbox 底行 = 圆的底边 225（±2）');
  near(bbox.top, 45, 2, 'alpha bbox 顶行 = 圆的顶边 45（±2）');
  near(bbox.left, 30, 2, 'alpha bbox 左列 30（±2）');
  near(bbox.right, 210, 2, 'alpha bbox 右列 210（±2）');

  const manifest = readJson(path.join(PACK_A, 'manifest.json'));
  const validation = engine.validateManifest(manifest);
  ok(validation.ok, 'manifest 过 frame-engine.validateManifest()', validation.errors.join('；'));
  eq(manifest.schema, 1, 'manifest schema=1');
  eq(manifest.id, 'genzai-bake-test', 'manifest id');
  ok(manifest.name && manifest.license && typeof manifest.license.commercialUse === 'boolean', 'manifest 有 name/license');
  eq(manifest.source.width, 240, 'manifest.source 宽 240');
  eq(manifest.source.height, 270, 'manifest.source 高 270');
  eq(manifest.source.fps, 24, 'manifest.source fps 24');
  eq(manifest.source.frames, 24, 'manifest.source.frames = idle 帧数');
  eq(JSON.stringify(manifest.crop), JSON.stringify({ x: 0, y: 0, w: 240, h: 270 }), 'manifest.crop = 整帧 240×270');
  eq(JSON.stringify(manifest.ground.windowSize), JSON.stringify({ width: 300, height: 340 }), 'ground.windowSize = 300×340');
  // ctx：底行 225 → fit factor 1.25、top 1.25 → feetOffset=round(226×1.25+1.25)=284
  const expectedFeet = Math.round((225 + 1) * 1.25 + 1.25);
  near(manifest.ground.feetOffset, expectedFeet, 2, 'feetOffset 与引擎 fitRect 口径复算一致（±2）', `期望 ${expectedFeet}`);
  near(manifest.ground.maskBottomRow, bbox.bottom, 2, 'ground.maskBottomRow 与门禁实测一致（±2）');
  eq(manifest.ground.alphaThreshold, 12, 'ground.alphaThreshold=12');
  ok(String(manifest.ground.source).includes('feetOffset'), 'ground.source 写清 feetOffset 口径');
  eq(manifest.hit.maskSize, 256, 'hit.maskSize=256');
  eq(manifest.hit.threshold, 12, 'hit.threshold=12');
  eq(manifest.hit.parts.map((part) => part.id).join(','), 'head,feet,body', 'hit.parts 顺序 head→feet→body（body 兜底）');
  ok(manifest.hit.parts.every((part) => part.x >= 0 && part.y >= 0 && part.x + part.w <= 1.0001 && part.y + part.h <= 1.0001),
    'hit.parts 归一化都在 0..1 内');
  includes(String(manifest.hit.partsSource), 'S7', 'hit.partsSource 标注待 S7 重标');
  eq(manifest.actions.map((action) => action.id).join(','), 'idle,walk', 'manifest 动作 idle,walk');
  ok(manifest.actions.every((action) => action.loop === true && action.oneShot === false), '自动发现：两个动作都 loop');
  eq(manifest.phaseActions.thinking, 'idle', 'phaseActions：没有 work 时 thinking→idle');
  eq(manifest.phaseActions.done, 'idle', 'phaseActions：没有 done 动作时 done→idle');
  eq(manifest.phaseActions.idle, 'idle', 'phaseActions.idle→idle');
  const bakeState = readJson(path.join(PACK_A, '.bake.json'));
  eq(bakeState.schema, 1, '.bake.json schema=1');
  eq(bakeState.toolVersion, 1, '.bake.json toolVersion=1');
  eq(bakeState.params.width, 240, '.bake.json params.width=240');
  eq(bakeState.actions.length, 2, '.bake.json 记录 2 个动作');
  for (const record of bakeState.actions) {
    eq(record.output.sha256, shaFile(path.join(PACK_A, record.file)), `.bake.json 记录的 ${record.file} sha256 与实际一致`);
  }
  eq(bakeState.actions.find((record) => record.id === 'idle').measure.feetOffset, manifest.ground.feetOffset,
    '.bake.json 实测 feetOffset 已写进 manifest');
}

console.log('\n## 3. 幂等：二次运行全 skip，产物/清单字节不变');
{
  const shasBefore = ['idle.webm', 'walk.webm', 'manifest.json', '.bake.json']
    .map((name) => shaFile(path.join(PACK_A, name)));
  const second = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT)]);
  eq(second.status, 0, '二次运行退出码 0');
  matches(second.stdout, /skip\s+idle/, '日志 skip idle');
  matches(second.stdout, /skip\s+walk/, '日志 skip walk');
  ok(!/bake\s+idle/.test(second.stdout), '二次运行没有重编 idle');
  ok(!/bake\s+walk/.test(second.stdout), '二次运行没有重编 walk');
  matches(second.stdout, /skip 全部 2 个动作/, '汇总 skip 全部 2 个动作');
  const shasAfter = ['idle.webm', 'walk.webm', 'manifest.json', '.bake.json']
    .map((name) => shaFile(path.join(PACK_A, name)));
  eq(shasAfter.join(','), shasBefore.join(','), '二次运行后四个文件字节完全不变（幂等）');
}

console.log('\n## 4. --check：通过且不写盘');
let packAShas = {};
{
  const before = ['idle.webm', 'walk.webm', 'manifest.json', '.bake.json']
    .map((name) => shaFile(path.join(PACK_A, name)));
  const check = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--check']);
  eq(check.status, 0, '--check 退出码 0', (check.stderr || '').slice(-400));
  matches(check.stdout, /check idle\.webm/, '--check 打印 idle.webm 实测');
  matches(check.stdout, /check walk\.webm/, '--check 打印 walk.webm 实测');
  includes(check.stdout, 'yuva420p', '--check 报告解码像素格式 yuva420p');
  includes(check.stdout, 'AlphaMode=1', '--check 报告容器 AlphaMode=1');
  includes(check.stdout, '24/1 fps', '--check 报告 ffprobe 实测 24fps');
  matches(check.stdout, /--check 通过/, '--check 通过汇总');
  const after = ['idle.webm', 'walk.webm', 'manifest.json', '.bake.json']
    .map((name) => shaFile(path.join(PACK_A, name)));
  eq(after.join(','), before.join(','), '--check 不写盘（四个文件字节不变）');
}

console.log('\n## 4b. 孤儿 webm：--check 点名、烘焙按 manifest 清掉、不动当前动作');
{
  const orphan = path.join(PACK_A, 'old-action.webm');
  fs.writeFileSync(orphan, Buffer.from('not-a-real-webm'));
  const check = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--check']);
  eq(check.status, 0, '有孤儿时 --check 仍通过（只读）');
  includes(check.stdout, '孤儿 webm', '--check 报告孤儿');
  includes(check.stdout, 'old-action.webm', '--check 点名孤儿文件');
  ok(isFile(orphan), '--check 不删孤儿（只读）');
  const bake = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT)]);
  eq(bake.status, 0, '烘焙（全 skip）退出码 0');
  includes(bake.stdout, '清理孤儿产物 old-action.webm', '烘焙按 manifest 清掉孤儿');
  ok(!isFile(orphan), '孤儿文件已删除');
  ok(isFile(path.join(PACK_A, 'idle.webm')) && isFile(path.join(PACK_A, 'walk.webm')), 'manifest 里的 idle/walk 未误删');
}

console.log('\n## 5. 改一帧：skip 失效、只重编该动作、--check 先判死再通过');
{
  const idleSha = shaFile(path.join(PACK_A, 'idle.webm'));
  const walkSha = shaFile(path.join(PACK_A, 'walk.webm'));
  // 改 walk 第 5 帧的十字颜色（合法 RGBA PNG，内容确定变化）
  writeFrameInto(path.join(FIXTURES, 'walk'), 5, RED, 12, Math.PI / 2);
  const stale = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--check']);
  eq(stale.status, 1, '改帧后 --check 退出码 1');
  matches(stale.stderr, /源内容|不一致|重烘/, '--check 判死并提示重烘', (stale.stderr || '').slice(-400));
  const rebake = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT)]);
  eq(rebake.status, 0, '改帧后重烘退出码 0');
  matches(rebake.stdout, /bake\s+walk/, '只重编改过的 walk');
  matches(rebake.stdout, /skip\s+idle/, '未变的 idle 仍然 skip');
  ok(shaFile(path.join(PACK_A, 'walk.webm')) !== walkSha, 'walk.webm 内容确实变了');
  eq(shaFile(path.join(PACK_A, 'idle.webm')), idleSha, 'idle.webm 字节没变（没有白重编）');
  const checkAgain = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--check']);
  eq(checkAgain.status, 0, '重烘后 --check 通过');
  packAShas = { idle: shaFile(path.join(PACK_A, 'idle.webm')), walk: shaFile(path.join(PACK_A, 'walk.webm')) };
}

console.log('\n## 6. 负例（错误码 + hint，都在写盘前判死）');
{
  // 6.1 缺帧：动作目录为空
  const emptyRoot = path.join(tmpDir, 'empty-root');
  fs.mkdirSync(path.join(emptyRoot, 'idle'), { recursive: true });
  const noFrames = runTool(['--in', emptyRoot, '--out', path.join(tmpDir, 'pack-empty'), '--id', 'genzai-empty']);
  eq(noFrames.status, 1, '缺帧退出码 1');
  includes(noFrames.stderr, 'PET_BAKE_NO_FRAMES', '缺帧错误码 PET_BAKE_NO_FRAMES');
  includes(noFrames.stderr, 'hint:', '缺帧带 hint');

  // 6.2 编号有洞：0001 + 0003
  const gapRoot = path.join(tmpDir, 'gap-root');
  fs.mkdirSync(path.join(gapRoot, 'idle'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, 'idle', 'frame-0001.png'), path.join(gapRoot, 'idle', 'frame-0001.png'));
  fs.copyFileSync(path.join(FIXTURES, 'idle', 'frame-0003.png'), path.join(gapRoot, 'idle', 'frame-0003.png'));
  const gap = runTool(['--in', gapRoot, '--out', path.join(tmpDir, 'pack-gap'), '--id', 'genzai-gap']);
  eq(gap.status, 1, '帧编号有洞退出码 1');
  includes(gap.stderr, 'PET_BAKE_NO_FRAMES', '有洞错误码 PET_BAKE_NO_FRAMES');
  includes(gap.stderr, '编号不连续', '有洞提示编号不连续');

  // 6.3 尺寸不一致：同动作两帧不同高
  const sizeRoot = path.join(tmpDir, 'size-root');
  fs.mkdirSync(path.join(sizeRoot, 'idle'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, 'idle', 'frame-0001.png'), path.join(sizeRoot, 'idle', 'frame-0001.png'));
  const small = drawFrame({ cx: 120, cy: 135, radius: 80, crossColor: WHITE });
  const tall = Buffer.alloc(240 * 268 * 4);
  small.copy(tall, 0, 0, 240 * 268 * 4);
  fs.writeFileSync(path.join(sizeRoot, 'idle', 'frame-0002.png'), encodePng(240, 268, tall, 4, 6));
  const badSize = runTool(['--in', sizeRoot, '--out', path.join(tmpDir, 'pack-size'), '--id', 'genzai-size']);
  eq(badSize.status, 1, '尺寸不一致退出码 1');
  includes(badSize.stderr, 'PET_BAKE_SIZE_MISMATCH', '尺寸错误码 PET_BAKE_SIZE_MISMATCH');

  // 6.4 非 RGBA：灰度 PNG
  const grayRoot = path.join(tmpDir, 'gray-root');
  fs.mkdirSync(path.join(grayRoot, 'idle'), { recursive: true });
  const gray = Buffer.alloc(240 * 270, 200);
  fs.writeFileSync(path.join(grayRoot, 'idle', 'frame-0001.png'), encodePng(240, 270, gray, 1, 0));
  const notRgba = runTool(['--in', grayRoot, '--out', path.join(tmpDir, 'pack-gray'), '--id', 'genzai-gray']);
  eq(notRgba.status, 1, '非 RGBA 退出码 1');
  includes(notRgba.stderr, 'RGBA', '非 RGBA 提示要求 RGBA');

  // 6.5 --only 排除 idle
  const onlyBad = runTool(['--in', FIXTURES, '--out', path.join(tmpDir, 'pack-only'), '--id', 'genzai-only', '--only', 'walk']);
  eq(onlyBad.status, 1, '--only walk 退出码 1');
  includes(onlyBad.stderr, 'idle', '--only 排除 idle 提示 idle 必需');

  // 6.6 crop 越界 / 奇数尺寸
  const cropBad = runTool(['--in', FIXTURES, '--out', path.join(tmpDir, 'pack-crop'), '--id', 'genzai-crop', '--crop', '0,0,240,400']);
  eq(cropBad.status, 1, 'crop 越界退出码 1');
  includes(cropBad.stderr, 'PET_BAKE_SIZE_MISMATCH', 'crop 越界错误码');
  const odd = runTool(['--in', FIXTURES, '--out', path.join(tmpDir, 'pack-odd'), '--id', 'genzai-odd', '--size', '641x720']);
  eq(odd.status, 1, '奇数尺寸退出码 1');
  includes(odd.stderr, 'PET_BAKE_SIZE_MISMATCH', '奇数尺寸错误码');

  // 6.7 --check 指向没烘焙过的目录
  const noPack = runTool(['--in', FIXTURES, '--out', PACK_DRY, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--check']);
  eq(noPack.status, 1, '未烘焙目录 --check 退出码 1');
  matches(noPack.stderr, /输出目录不存在|缺少/, '未烘焙目录 --check 打印人读原因');
}

console.log('\n## 7. 640×720 + --crop + --actions（S6 正式形状）');
{
  const actionsFile = path.join(tmpDir, 'actions.json');
  fs.writeFileSync(actionsFile, JSON.stringify({
    idle: { dir: 'idle', loop: true, oneShot: false, label: '待机' },
    walk: { dir: 'walk', loop: true, oneShot: false, label: '往前走' },
  }, null, 2));
  const bakeB = runTool([
    '--in', FIXTURES, '--out', PACK_B, '--id', 'genzai-whale', '--fps', String(FRAME_COUNT),
    '--crop', '0,2,240,268', '--size', '640x720', '--actions', actionsFile,
  ]);
  eq(bakeB.status, 0, 'bake B 退出码 0', (bakeB.stderr || '').slice(-400));
  const idle = probe(path.join(PACK_B, 'idle.webm'));
  console.log(`   ffprobe idle.webm（640×720）：codec=${idle.codec} ${idle.width}×${idle.height} pix_fmt=${idle.pixFmt} ` +
    `tags.alpha_mode=${idle.alphaMode ? 1 : 0} r_frame_rate=${idle.fpsText} nb_read_frames=${idle.frames} duration=${idle.duration.toFixed(6)}`);
  eq(idle.width, 640, 'B：产物宽 640');
  eq(idle.height, 720, 'B：产物高 720');
  ok(idle.alphaMode, 'B：产物带 AlphaMode=1');
  eq(idle.frames, 24, 'B：24 帧');
  near(idle.fps, 24, 0.001, 'B：24fps');
  near(idle.duration, 1.0, 0.002, 'B：时长 1.000s');
  const bbox = planeBBox(decodeAlpha(path.join(PACK_B, 'idle.webm'), 640, 720), 640, 720);
  console.log(`   alpha 实测（640×720）：透明 ${(bbox.transparent / (640 * 720) * 100).toFixed(1)}%，bbox x ${bbox.left}..${bbox.right}、y ${bbox.top}..${bbox.bottom}`);
  ok(bbox.transparent > 0, 'B：alpha 透明像素 > 0');
  const manifest = readJson(path.join(PACK_B, 'manifest.json'));
  const validation = engine.validateManifest(manifest);
  ok(validation.ok, 'B：manifest 过 validateManifest()', validation.errors.join('；'));
  eq(manifest.source.width, 640, 'B：manifest.source 宽 640');
  eq(manifest.source.height, 720, 'B：manifest.source 高 720');
  eq(JSON.stringify(manifest.crop), JSON.stringify({ x: 0, y: 0, w: 640, h: 720 }), 'B：manifest.crop 整帧 640×720');
  near(manifest.ground.feetOffset, 283, 6, 'B：feetOffset 按 640×720 实测换到 300×340 内容区', `实际 ${manifest.ground.feetOffset}`);
  const walkEntry = manifest.actions.find((action) => action.id === 'walk');
  eq(walkEntry.label, '往前走', 'B：--actions 自定义 label 生效');
  const bakeState = readJson(path.join(PACK_B, '.bake.json'));
  eq(bakeState.params.crop.x, 0, 'B：.bake.json 记录 crop x');
  eq(bakeState.params.crop.h, 268, 'B：.bake.json 记录 crop h');
  ok(bakeState.params.filters.includes('crop=240:268:0:2'), 'B：crop 过滤器先于 scale', bakeState.params.filters.join(','));
  ok(bakeState.params.filters.includes('scale=640:720:flags=lanczos'), 'B：scale 用 lanczos');
}

console.log('\n## 8. --rebuild：可复现（同输入字节一致）');
{
  const before = ['idle.webm', 'walk.webm', 'manifest.json', '.bake.json']
    .map((name) => shaFile(path.join(PACK_B, name)));
  const rebuild = runTool([
    '--in', FIXTURES, '--out', PACK_B, '--id', 'genzai-whale', '--fps', String(FRAME_COUNT),
    '--crop', '0,2,240,268', '--size', '640x720',
    '--actions', path.join(tmpDir, 'actions.json'), '--rebuild',
  ]);
  eq(rebuild.status, 0, '--rebuild 退出码 0', (rebuild.stderr || '').slice(-400));
  matches(rebuild.stdout, /bake\s+idle/, '--rebuild 确实重编 idle');
  const after = ['idle.webm', 'walk.webm', 'manifest.json', '.bake.json']
    .map((name) => shaFile(path.join(PACK_B, name)));
  eq(after.join(','), before.join(','), '同输入重编：webm/manifest/.bake.json 字节一致（可复现）');
}

console.log('\n## 9. --check 参数不符判死；--dry-run 不写盘');
{
  const wrongFps = runTool([
    '--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', '12', '--check',
  ]);
  eq(wrongFps.status, 1, '--check --fps 12 退出码 1');
  matches(wrongFps.stderr, /参数.*不一致/, '--check 判定参数与 .bake.json 不一致');

  const dry = runTool(['--in', FIXTURES, '--out', PACK_DRY, '--id', 'genzai-dry', '--fps', String(FRAME_COUNT), '--dry-run']);
  eq(dry.status, 0, '--dry-run 退出码 0', (dry.stderr || '').slice(-400));
  ok(!fs.existsSync(PACK_DRY), '--dry-run 不创建输出目录');
  matches(dry.stdout, /bake\s+idle/, '--dry-run 打印计划 bake idle');
  includes(dry.stdout, '不写盘', '--dry-run 声明不写盘');
}

console.log('\n## 10. --crf：进 .bake.json 指纹、--check 复核、换 crf 必须重编');
{
  const bakePath = path.join(PACK_A, '.bake.json');
  const state28 = readJson(bakePath);
  eq(state28.params.crf, 28, '默认 crf=28 写进 .bake.json.params');
  eq(state28.actions[0].output.crf, 28, '默认 crf=28 写进逐动作 output');
  const wrong = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--crf', '24', '--check']);
  eq(wrong.status, 1, '--check --crf 24（包是 28）退出码 1');
  matches(wrong.stderr, /crf/, '--check 判死信息点名 crf');
  const sha28 = shaFile(path.join(PACK_A, 'idle.webm'));
  const bake24 = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--crf', '24']);
  eq(bake24.status, 0, '--crf 24 重烘退出码 0', (bake24.stderr || '').slice(-400));
  matches(bake24.stdout, /bake\s+idle/, '换 crf 后 idle 重编（不 skip）');
  matches(bake24.stdout, /bake\s+walk/, '换 crf 后 walk 重编（不 skip）');
  ok(shaFile(path.join(PACK_A, 'idle.webm')) !== sha28, 'crf 24 产物与 crf 28 字节不同');
  const state24 = readJson(bakePath);
  eq(state24.params.crf, 24, '.bake.json params.crf=24');
  eq(state24.actions[0].output.crf, 24, '.bake.json 逐动作 output.crf=24');
  const check24 = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--crf', '24', '--check']);
  eq(check24.status, 0, '同 crf --check 通过', (check24.stderr || '').slice(-400));
  includes(check24.stdout, 'crf=24', '--check 报告 crf=24');
  const skip24 = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--crf', '24']);
  matches(skip24.stdout, /skip\s+idle/, '同 crf 二次运行 skip（crf 在源指纹里）');
  // 旧包没有 crf 记录：只警告不判死
  const original = fs.readFileSync(bakePath, 'utf8');
  const legacyOutput = JSON.parse(original);
  for (const record of legacyOutput.actions) delete record.output.crf;
  fs.writeFileSync(bakePath, `${JSON.stringify(legacyOutput, null, 2)}\n`);
  const legacyCheck = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--crf', '24', '--check']);
  eq(legacyCheck.status, 0, '只有 output 缺 crf → --check 不判死');
  matches(legacyCheck.stdout, /未记录/, '--check 在逐条日志里标 crf=未记录');
  matches(legacyCheck.stdout, /没记 crf|无法反查/, '--check 对"没记 crf"给出警告');
  const legacyParam = JSON.parse(original);
  delete legacyParam.params.crf;
  for (const record of legacyParam.actions) delete record.output.crf;
  fs.writeFileSync(bakePath, `${JSON.stringify(legacyParam, null, 2)}\n`);
  const legacyParamCheck = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--check']);
  eq(legacyParamCheck.status, 0, 'params 也缺 crf → --check 只警告不判死');
  matches(legacyParamCheck.stdout, /没有 crf 记录/, '--check 明确警告"没有 crf 记录"');
  fs.writeFileSync(bakePath, original);
  const restored = runTool(['--in', FIXTURES, '--out', PACK_A, '--id', 'genzai-bake-test', '--fps', String(FRAME_COUNT), '--crf', '24', '--check']);
  eq(restored.status, 0, '恢复 .bake.json 后 --check 通过');
}

if (failures === 0) {
  console.log(`\n✅ test-pet-bake 全部通过（${passes} 项断言）`);
} else {
  console.error(`\n❌ test-pet-bake 失败 ${failures} 项（通过 ${passes} 项）`);
}
process.exit(failures === 0 ? 0 : 1);
