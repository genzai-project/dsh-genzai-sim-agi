#!/usr/bin/env node
/**
 * P79-S10 · GENZAI 品牌资产生成器（B 方案：浅蓝渐变圆角底 + 整只水彩鲸）
 * ---------------------------------------------------------------------------
 * 单一母版：brand/source/whale-watercolor-alpha.png（主人 2026-12-21 提供的水彩鲸，
 * 已抠透明底、白肚皮保留；原图 whale-watercolor.png 一并留在 source/ 里只作存证）。
 * 本脚本把母版裁到内容框、重采样成内嵌位图，再派生仓库里所有品牌位：
 *   · brand/genzai-mark.svg / genzai-mark-maskable.svg / genzai-mark-round.svg
 *     / genzai-wordmark.svg / genzai-glyph.svg / brand-sheet.svg
 *   · brand/exports/*.png（审图各档位图）与 brand/brand-sheet.png
 *   · mobile/icon.svg、mobile/icons/*.png、mobile/favicon.ico
 *   · 插件根 icon.svg（DSH 插件列表）
 *   · android/app/src/main/res：自适应三层（背景/前景/单色 PNG）+ 各密度 legacy mipmap + icon 底色
 *   · pet-app/assets/icons/tray(.@2x).png（托盘，32/64）
 *
 * 设计约束（主人拍板，不要改）：
 *   · 底：竖向渐变 #F8FBFF → #DCEBFF，圆角 = 20% 边长；
 *   · 鲸：整只居中、不裁头；大尺寸鲸宽占瓦片 80%，≤48px 放大到 87%（只放大、不换构图）；
 *   · maskable 全出血方底，鲸收进 80% 安全圆（实测 76%）；
 *   · 不用旧的蓝底白鲸矢量，不改页面其它设计 token。
 *
 * 纯本地、零 npm 依赖：PNG 解码/裁剪/重采样/编码用 Node zlib 手写；
 * 位图栅格化仍走本机 Edge 无头截图（EDGE_PATH 可覆盖）。
 * 用法：node plugins/dsh-genzai-sim-agi/brand/build-brand.mjs [--no-raster]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const ROOT = path.resolve(PLUGIN, '..', '..');
const BRAND = HERE;
const SOURCE = path.join(BRAND, 'source', 'whale-watercolor-alpha.png');
const MOBILE = path.join(PLUGIN, 'mobile');
const ANDROID_RES = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');
const PET_ICONS = path.join(PLUGIN, 'pet-app', 'assets', 'icons');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const NO_RASTER = process.argv.includes('--no-raster');

/** 瓦片与鲸的几何（512 母版坐标；所有输出都由这一组数派生）。 */
const TILE = 512;
const RADIUS = TILE * 0.2;            // 圆角 20%
const RATIO_LARGE = 0.8;              // ≥64px：鲸宽 80%
const RATIO_SMALL = 0.87;             // ≤48px：鲸宽 87%（86–88%，只放大不换构图）
const RATIO_ROUND = 0.8;              // 圆形 legacy：与主标同比例
const SAFE_CIRCLE = TILE * 0.4;       // maskable 80% 安全圆半径（204.8）
const RATIO_ANDROID = 0.62;           // 自适应前景：鲸宽 = 108dp 的 62%
const EMBED_WIDTH = 448;              // 内嵌位图宽度（512 输出时鲸宽 409.6，始终是缩小）
const BG_TOP = '#F8FBFF';
const BG_BOTTOM = '#DCEBFF';
const INK = '#0f172a';
const MUTED = '#5b6577';

// ── PNG 编解码（8bit、非隔行、RGB/RGBA） ─────────────────────────────────────
function decodePng(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let off = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (off + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(off);
    const type = buffer.toString('ascii', off + 4, off + 8);
    const data = buffer.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`PNG 格式不支持：depth=${bitDepth} type=${colorType} interlace=${interlace}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos++];
    for (let x = 0; x < stride; x += 1) {
      const value = raw[pos++];
      const left = x >= bpp ? cur[x - bpp] : 0;
      const up = prev[x];
      const upLeft = x >= bpp ? prev[x - bpp] : 0;
      let v = value;
      if (filter === 1) v = (value + left) & 255;
      else if (filter === 2) v = (value + up) & 255;
      else if (filter === 3) v = (value + ((left + up) >> 1)) & 255;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        v = (value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 255;
      }
      cur[x] = v;
    }
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const i = x * bpp;
      if (bpp === 4) {
        out[o] = cur[i]; out[o + 1] = cur[i + 1]; out[o + 2] = cur[i + 2]; out[o + 3] = cur[i + 3];
      } else {
        out[o] = cur[i]; out[o + 1] = cur[i + 1]; out[o + 2] = cur[i + 2]; out[o + 3] = 255;
      }
    }
    const swap = prev; prev = cur; cur = swap;
  }
  return { width, height, rgba: out };
}

function filterRow(type, cur, prev, bpp) {
  const n = cur.length;
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i += 1) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let v = cur[i];
    if (type === 1) v = (v - a) & 255;
    else if (type === 2) v = (v - b) & 255;
    else if (type === 3) v = (v - ((a + b) >> 1)) & 255;
    else if (type === 4) {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      v = (v - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
    }
    out[i] = v;
  }
  return out;
}

/** 逐行选「绝对值和最小」的滤波（PNG 编码器常用启发式），zlib 9 压缩。 */
function encodePng(width, height, rgba) {
  const stride = width * 4;
  const parts = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const cur = Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride);
    let best = null, bestScore = Infinity, bestType = 0;
    for (const type of [0, 1, 2, 3, 4]) {
      const row = filterRow(type, cur, prev, 4);
      let score = 0;
      for (let i = 0; i < row.length; i += 1) score += row[i] < 128 ? row[i] : 256 - row[i];
      if (score < bestScore) { bestScore = score; best = row; bestType = type; }
    }
    parts.push(Buffer.from([bestType]), best);
    prev = cur;
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(parts), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 面积加权重采样（预乘 alpha，避免透明边缘发黑）。 */
function resample(source, sw, sh, dw, dh) {
  const pre = new Float32Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i += 1) {
    const a = source[i * 4 + 3] / 255;
    pre[i * 4] = source[i * 4] * a;
    pre[i * 4 + 1] = source[i * 4 + 1] * a;
    pre[i * 4 + 2] = source[i * 4 + 2] * a;
    pre[i * 4 + 3] = source[i * 4 + 3];
  }
  const tmp = new Float32Array(dw * sh * 4);
  const xScale = sw / dw;
  for (let y = 0; y < sh; y += 1) {
    for (let dx = 0; dx < dw; dx += 1) {
      const x0 = dx * xScale, x1 = x0 + xScale;
      let acc0 = 0, acc1 = 0, acc2 = 0, acc3 = 0, wsum = 0;
      for (let sx = Math.floor(x0); sx < Math.min(sw, Math.ceil(x1)); sx += 1) {
        const w = Math.min(sx + 1, x1) - Math.max(sx, x0);
        if (w <= 0) continue;
        const o = (y * sw + sx) * 4;
        acc0 += pre[o] * w; acc1 += pre[o + 1] * w; acc2 += pre[o + 2] * w; acc3 += pre[o + 3] * w;
        wsum += w;
      }
      const t = (y * dw + dx) * 4;
      tmp[t] = acc0 / wsum; tmp[t + 1] = acc1 / wsum; tmp[t + 2] = acc2 / wsum; tmp[t + 3] = acc3 / wsum;
    }
  }
  const out = new Uint8Array(dw * dh * 4);
  const yScale = sh / dh;
  for (let dy = 0; dy < dh; dy += 1) {
    const y0 = dy * yScale, y1 = y0 + yScale;
    for (let x = 0; x < dw; x += 1) {
      let acc0 = 0, acc1 = 0, acc2 = 0, acc3 = 0, wsum = 0;
      for (let sy = Math.floor(y0); sy < Math.min(sh, Math.ceil(y1)); sy += 1) {
        const w = Math.min(sy + 1, y1) - Math.max(sy, y0);
        if (w <= 0) continue;
        const o = (sy * dw + x) * 4;
        acc0 += tmp[o] * w; acc1 += tmp[o + 1] * w; acc2 += tmp[o + 2] * w; acc3 += tmp[o + 3] * w;
        wsum += w;
      }
      const t = (dy * dw + x) * 4;
      const a = acc3 / wsum;
      const o = a > 0.5 ? 255 / a : 0;
      out[t] = Math.min(255, Math.round((acc0 / wsum) * o));
      out[t + 1] = Math.min(255, Math.round((acc1 / wsum) * o));
      out[t + 2] = Math.min(255, Math.round((acc2 / wsum) * o));
      out[t + 3] = Math.round(a);
    }
  }
  return out;
}

/**
 * 读母版：裁到 alpha>0 的内容框（整只鲸，含喷水），重采样成内嵌位图。
 * 顺带算出「剪影最远点 / 内容框宽」比例，用来把 maskable / Android 前景塞进安全圆。
 */
function loadWhale() {
  const png = decodePng(fs.readFileSync(SOURCE));
  const { width, height, rgba } = png;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (rgba[(y * width + x) * 4 + 3] > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) throw new Error(`母版没有不透明像素：${SOURCE}`);
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const cx = x0 + cw / 2, cy = y0 + ch / 2;
  let rMax = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (rgba[(y * width + x) * 4 + 3] < 8) continue;
      const r = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (r > rMax) rMax = r;
    }
  }
  const crop = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y += 1) {
    const from = ((y0 + y) * width + x0) * 4;
    crop.set(rgba.subarray(from, from + cw * 4), y * cw * 4);
  }
  const embedW = Math.min(EMBED_WIDTH, cw);
  const embedH = Math.max(1, Math.round((embedW * ch) / cw));
  const color = embedW === cw ? crop : resample(crop, cw, ch, embedW, embedH);
  const mono = new Uint8Array(embedW * embedH * 4);
  for (let i = 0; i < embedW * embedH; i += 1) {
    mono[i * 4] = 255; mono[i * 4 + 1] = 255; mono[i * 4 + 2] = 255; mono[i * 4 + 3] = color[i * 4 + 3];
  }
  return {
    aspect: cw / ch,
    rMaxRatio: rMax / cw,
    box: { cx: cw / 2, cy: ch / 2, w: cw, h: ch },
    color: { width: embedW, height: embedH, uri: `data:image/png;base64,${encodePng(embedW, embedH, color).toString('base64')}` },
    mono: { width: embedW, height: embedH, uri: `data:image/png;base64,${encodePng(embedW, embedH, mono).toString('base64')}` },
  };
}

const WHALE = loadWhale();

/** maskable：鲸塞进 80% 安全圆（留 2px 余量），取整成百分之一。 */
const RATIO_MASKABLE = Math.min(RATIO_LARGE, Math.floor(((SAFE_CIRCLE - 2) / (TILE * WHALE.rMaxRatio)) * 100) / 100);

/** 鲸在 size×size 画布里的摆放（等比、内容框居中）。 */
function whalePlacement(size, ratio) {
  const w = size * ratio;
  const h = w / WHALE.aspect;
  return { x: (size - w) / 2, y: (size - h) / 2, w, h };
}

const f = (n) => String(Math.round(Number(n) * 1000) / 1000);

/** 内嵌位图（内容框就是整只鲸；裁好的图按内容框宽高摆放）。 */
function whaleImage(size, ratio, uri = WHALE.color.uri) {
  const box = whalePlacement(size, ratio);
  return `<image x="${f(box.x)}" y="${f(box.y)}" width="${f(box.w)}" height="${f(box.h)}" href="${uri}" preserveAspectRatio="none"/>`;
}

const gradientDef = (id) =>
  `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${BG_TOP}"/><stop offset="1" stop-color="${BG_BOTTOM}"/></linearGradient>`;

const svgOpen = (w, h, title) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TILE} ${TILE}" width="${w}" height="${h}" role="img" aria-label="${title}">`;

/** 主标：圆角瓦片 + 整只鲸居中（any / 插件图标 / 桌面侧栏位图母版）。 */
export function markSvg({ size = TILE, ratio = RATIO_LARGE, uid = 'mark' } = {}) {
  return `${svgOpen(size, size, 'GENZAI')}
  <defs>${gradientDef(`genzai-bg-${uid}`)}</defs>
  <rect width="${TILE}" height="${TILE}" rx="${f(RADIUS)}" fill="url(#genzai-bg-${uid})"/>
  ${whaleImage(TILE, ratio)}
</svg>
`;
}

/** maskable / Apple touch：全出血方底，鲸收进 80% 安全圆。 */
export function maskableSvg({ size = TILE, uid = 'maskable' } = {}) {
  return `${svgOpen(size, size, 'GENZAI')}
  <defs>${gradientDef(`genzai-bg-${uid}`)}</defs>
  <rect width="${TILE}" height="${TILE}" fill="url(#genzai-bg-${uid})"/>
  ${whaleImage(TILE, RATIO_MASKABLE)}
</svg>
`;
}

/** 圆形底（Android 圆形 legacy / 圆形头像位）。 */
export function roundSvg({ size = TILE, uid = 'round' } = {}) {
  return `${svgOpen(size, size, 'GENZAI')}
  <defs>${gradientDef(`genzai-bg-${uid}`)}</defs>
  <circle cx="${TILE / 2}" cy="${TILE / 2}" r="${TILE / 2}" fill="url(#genzai-bg-${uid})"/>
  ${whaleImage(TILE, RATIO_ROUND)}
</svg>
`;
}

/** 透明底白色单色剪影（alpha 遮罩 → 外观随 currentColor）。 */
export function glyphSvg({ size = TILE, uid = 'glyph' } = {}) {
  const box = whalePlacement(TILE, RATIO_LARGE);
  return `${svgOpen(size, size, 'GENZAI')}
  <defs>
    <mask id="genzai-glyph-${uid}" maskUnits="userSpaceOnUse" x="0" y="0" width="${TILE}" height="${TILE}" style="mask-type:alpha">
      <image x="${f(box.x)}" y="${f(box.y)}" width="${f(box.w)}" height="${f(box.h)}" href="${WHALE.mono.uri}" preserveAspectRatio="none"/>
    </mask>
  </defs>
  <rect width="${TILE}" height="${TILE}" fill="currentColor" mask="url(#genzai-glyph-${uid})"/>
</svg>
`;
}

/** 横向 lockup（仅文档/README）：新图标 + GENZAI + 原副标题。 */
export function wordmarkSvg({ width = 860, height = 220 } = {}) {
  const icon = { x: 18, y: 30, size: 160, radius: 32 };
  const box = whalePlacement(icon.size, RATIO_LARGE);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 220" width="${width}" height="${height}" role="img" aria-label="GENZAI · 星汐鲸">
  <defs>${gradientDef('genzai-bg-wordmark')}</defs>
  <rect x="${icon.x}" y="${icon.y}" width="${icon.size}" height="${icon.size}" rx="${icon.radius}" fill="url(#genzai-bg-wordmark)"/>
  <image x="${f(icon.x + box.x)}" y="${f(icon.y + box.y)}" width="${f(box.w)}" height="${f(box.h)}" href="${WHALE.color.uri}" preserveAspectRatio="none"/>
  <text x="212" y="118" font-family="'Segoe UI','Microsoft YaHei',Arial,sans-serif" font-size="82" font-weight="800" letter-spacing="5" fill="${INK}">GENZAI</text>
  <text x="216" y="166" font-family="'Segoe UI','Microsoft YaHei',Arial,sans-serif" font-size="25" font-weight="600" letter-spacing="3" fill="${MUTED}">星汐鲸 · 模拟 AGI，此刻在场</text>
</svg>
`;
}

// ── 总览图（一份内嵌位图，靠 <use> 复用） ────────────────────────────────────
export function brandSheetSvg() {
  const W = 1440, H = 1040;
  const parts = [];
  const label = (x, y, text, size = 14, fill = MUTED, weight = 600) =>
    `<text x="${x}" y="${y}" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${text}</text>`;
  /** 一个瓦片：圆角/方形/圆形，比例与原图一致。 */
  const tile = (x, y, size, ratio, shape = 'round-rect') => {
    const k = size / TILE;
    const box = whalePlacement(TILE, ratio);
    const bg = shape === 'circle'
      ? `<circle cx="${TILE / 2}" cy="${TILE / 2}" r="${TILE / 2}" fill="url(#sheet-bg)"/>`
      : `<rect width="${TILE}" height="${TILE}" ${shape === 'square' ? '' : `rx="${f(RADIUS)}"`} fill="url(#sheet-bg)"/>`;
    return `<g transform="translate(${x} ${y}) scale(${f(k)})">${bg}<use href="#sheet-whale" transform="translate(${f(box.x)} ${f(box.y)}) scale(${f(box.w / WHALE.box.w)} ${f(box.h / WHALE.box.h)})"/></g>`;
  };
  const mono = (x, y, size, color) => `<g transform="translate(${x} ${y}) scale(${f(size / TILE)})"><rect width="${TILE}" height="${TILE}" fill="${color}" mask="url(#sheet-mono)"/></g>`;
  const wordmarkIcon = (() => {
    const icon = { x: 18, y: 30, size: 160, radius: 32 };
    const box = whalePlacement(icon.size, RATIO_LARGE);
    return `<rect x="${icon.x}" y="${icon.y}" width="${icon.size}" height="${icon.size}" rx="${icon.radius}" fill="url(#sheet-bg)"/>`
      + `<use href="#sheet-whale" transform="translate(${f(icon.x + box.x)} ${f(icon.y + box.y)}) scale(${f(box.w / WHALE.box.w)} ${f(box.h / WHALE.box.h)})"/>`;
  })();

  parts.push(`<rect width="${W}" height="${H}" fill="#eef1f6"/>`);
  parts.push(label(48, 54, 'GENZAI 品牌图标 · 浅蓝渐变 + 水彩鲸', 26, INK, 800));
  parts.push(label(48, 84, '主人 2026-12-21 定稿（B 方案）：整只水彩鲸居中、不裁头；底为竖向渐变 #F8FBFF → #DCEBFF；圆角 20%。', 14));
  // 第一行：主标各档 + maskable + 圆形（底边统一对齐 372，标签同一基线 396）
  const BASE = 372, LABEL_Y = 396;
  parts.push(tile(48, BASE - 256, 256, RATIO_LARGE));
  parts.push(label(48, LABEL_Y, '主标 256（鲸宽 80%）'));
  parts.push(tile(340, BASE - 96, 96, RATIO_LARGE));
  parts.push(label(340, LABEL_Y, '96'));
  parts.push(tile(470, BASE - 48, 48, RATIO_SMALL));
  parts.push(label(470, LABEL_Y, '48（鲸 87%）'));
  parts.push(tile(600, BASE - 24, 24, RATIO_SMALL));
  parts.push(label(600, LABEL_Y, '24'));
  parts.push(tile(700, BASE - 192, 192, RATIO_MASKABLE, 'square'));
  parts.push(label(700, LABEL_Y, 'maskable 192（全出血）'));
  parts.push(tile(960, BASE - 192, 192, RATIO_ROUND, 'circle'));
  parts.push(label(960, LABEL_Y, '圆形 legacy 192'));
  // 侧栏按钮模拟
  parts.push(`<rect x="1180" y="${BASE - 120}" width="212" height="120" rx="12" fill="#ffffff"/>`);
  parts.push(tile(1200, BASE - 75, 30, RATIO_SMALL));
  parts.push(label(1246, BASE - 68, '桌面侧栏按钮 30px', 13, INK, 600));
  parts.push(label(1246, BASE - 46, '图标即按钮：', 12.5));
  parts.push(label(1246, BASE - 28, 'hover/focus 环不变', 12.5));
  // 深色底
  parts.push(`<rect x="48" y="440" width="600" height="232" rx="20" fill="#15171c"/>`);
  parts.push(label(72, 474, '深色底（桌宠托盘 / 深色桌面）', 15, '#e8ecf3', 700));
  let x = 72;
  for (const [size, ratio] of [[96, RATIO_LARGE], [48, RATIO_SMALL], [32, RATIO_SMALL], [24, RATIO_SMALL], [16, RATIO_SMALL]]) {
    parts.push(tile(x, 610 - size, size, ratio));
    parts.push(label(x, 632, `${size}px`, 12.5, '#cbd5e1'));
    x += size + 28;
  }
  parts.push(label(72, 660, '小尺寸只把整只鲸放大到 87%，构图不变；24/32px 仍能看出鲸身、尾鳍与白肚皮。', 12.5, '#cbd5e1'));
  // 单色 / wordmark
  parts.push(label(48, 722, '单色剪影（Android 13+ 主题图标 / 反白场景）', 17, INK, 700));
  parts.push(mono(48, 742, 120, INK));
  parts.push(`<rect x="196" y="742" width="120" height="120" rx="20" fill="#15171c"/>`);
  parts.push(mono(196, 742, 120, '#ffffff'));
  parts.push(label(48, 886, 'genzai-glyph.svg（currentColor，alpha 遮罩）· 120px', 13));
  parts.push(`<rect x="680" y="700" width="712" height="240" rx="20" fill="#ffffff"/>`);
  parts.push(label(704, 734, '横向 lockup（仅文档 / README）', 15, INK, 700));
  parts.push(`<g transform="translate(704 736) scale(0.78)">${wordmarkIcon}`
    + `<text x="212" y="118" font-family="'Segoe UI','Microsoft YaHei',Arial,sans-serif" font-size="82" font-weight="800" letter-spacing="5" fill="${INK}">GENZAI</text>`
    + `<text x="216" y="166" font-family="'Segoe UI','Microsoft YaHei',Arial,sans-serif" font-size="25" font-weight="600" letter-spacing="3" fill="${MUTED}">星汐鲸 · 模拟 AGI，此刻在场</text></g>`);
  parts.push(label(704, 898, 'genzai-wordmark.svg · 新图标 + GENZAI + 原副标题', 13));
  parts.push(label(704, 920, '不改页面其它设计 token；App 内仍用 --qbw-brand / --qbw-accent 做强调色。', 12.5));
  parts.push(label(48, 984, '母版：brand/source/whale-watercolor-alpha.png（主人提供，项目内使用）· 生成器：build-brand.mjs', 13));
  parts.push(label(48, 1012, '© 2026 The GENZAI Project Authors · 随项目以 Apache-2.0 授权（以仓库根 LICENSE 为准）', 13));

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <defs>
    ${gradientDef('sheet-bg')}
    <image id="sheet-whale" x="0" y="0" width="${f(WHALE.box.w)}" height="${f(WHALE.box.h)}" href="${WHALE.color.uri}" preserveAspectRatio="none"/>
    <mask id="sheet-mono" maskUnits="userSpaceOnUse" x="0" y="0" width="${TILE}" height="${TILE}" style="mask-type:alpha">
      <image x="${f(whalePlacement(TILE, RATIO_LARGE).x)}" y="${f(whalePlacement(TILE, RATIO_LARGE).y)}" width="${f(whalePlacement(TILE, RATIO_LARGE).w)}" height="${f(whalePlacement(TILE, RATIO_LARGE).h)}" href="${WHALE.mono.uri}" preserveAspectRatio="none"/>
    </mask>
  </defs>
  ${parts.join('\n  ')}
</svg>
`;
}

// ── Android 资源（自适应三层都改成 bitmap；层内仍 108dp 画布） ────────────────
const adaptiveIconXml = (label) => `<?xml version="1.0" encoding="utf-8"?>
<!-- P79-S10 · GENZAI 品牌图标自适应层（${label}）：浅蓝渐变底 + 水彩鲸前景 + Android 13+ 主题单色。
     三层都是位图，源：plugins/dsh-genzai-sim-agi/brand/build-brand.mjs（母版 brand/source/whale-watercolor-alpha.png）。
     前景/单色画布 108dp，鲸宽 62%（最远点约 34.9dp < 36dp 可视圆），圆/方由启动器蒙版决定。 -->
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
`;

// ── 栅格化（Edge 无头） ─────────────────────────────────────────────────────
function pngDims(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error(`不是 PNG：${file}`);
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

function rasterize(svgSource, width, height, outFile, { background = 'transparent' } = {}) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-brand-'));
  try {
    const svgFile = path.join(tmp, 'art.svg');
    fs.writeFileSync(svgFile, svgSource, 'utf8');
    const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:${background}}img{display:block}</style><img src="${pathToFileURL(svgFile).href}" width="${width}" height="${height}">`;
    const htmlFile = path.join(tmp, 'art.html');
    fs.writeFileSync(htmlFile, html, 'utf8');
    const profile = path.join(tmp, 'edge-profile');
    execFileSync(EDGE, [
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--force-device-scale-factor=1',
      `--window-size=${width},${height}`, `--user-data-dir=${profile}`,
      '--default-background-color=00000000', `--screenshot=${outFile}`, pathToFileURL(htmlFile).href,
    ], { stdio: 'ignore', timeout: 120000 });
    const dims = pngDims(outFile);
    if (dims.w !== width || dims.h !== height) throw new Error(`截图尺寸不符 ${outFile}: ${dims.w}x${dims.h} != ${width}x${height}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 多尺寸 PNG 打包成 .ico（每帧直接内嵌 PNG，Vista+ 通用）。 */
function writeIco(frames, outFile) {
  const buffers = frames.map((item) => fs.readFileSync(item.file));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(frames.length, 4);
  const dir = Buffer.alloc(16 * frames.length);
  let offset = 6 + dir.length;
  frames.forEach((item, i) => {
    const o = i * 16;
    dir.writeUInt8(item.size >= 256 ? 0 : item.size, o);
    dir.writeUInt8(item.size >= 256 ? 0 : item.size, o + 1);
    dir.writeUInt8(0, o + 2); dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4); dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(buffers[i].length, o + 8); dir.writeUInt32LE(offset, o + 12);
    offset += buffers[i].length;
  });
  fs.writeFileSync(outFile, Buffer.concat([header, dir, ...buffers]));
}

function main() {
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, 'utf8'); };
  const writeAll = (file, buffer) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buffer); };

  // 1) 矢量母版与派生 SVG
  const mark = markSvg();
  write(path.join(BRAND, 'genzai-mark.svg'), mark);
  write(path.join(BRAND, 'genzai-mark-maskable.svg'), maskableSvg());
  write(path.join(BRAND, 'genzai-mark-round.svg'), roundSvg());
  write(path.join(BRAND, 'genzai-glyph.svg'), glyphSvg());
  write(path.join(BRAND, 'genzai-wordmark.svg'), wordmarkSvg());
  write(path.join(BRAND, 'brand-sheet.svg'), brandSheetSvg());
  write(path.join(MOBILE, 'icon.svg'), mark);
  write(path.join(PLUGIN, 'icon.svg'), markSvg({ size: 64, uid: 'plugin' }));

  // 2) Android：自适应 XML + 底色
  for (const [name, label] of [['ic_launcher.xml', '方形/圆角'], ['ic_launcher_round.xml', '圆形']]) {
    write(path.join(ANDROID_RES, 'mipmap-anydpi-v26', name), adaptiveIconXml(label));
  }
  for (const rel of ['values/colors.xml', 'values-night/colors.xml']) {
    const file = path.join(ANDROID_RES, rel);
    let text = fs.readFileSync(file, 'utf8');
    text = text.replace(/<color name="icon_bg">#[0-9A-Fa-f]{6}<\/color>/, '<color name="icon_bg">#DCEBFF</color>');
    write(file, text);
  }
  // 旧的自适应矢量层与新的同名位图会冲突（aapt2 认为同名资源重复），必须清掉
  for (const stale of ['ic_launcher_foreground.xml', 'ic_launcher_monochrome.xml']) {
    fs.rmSync(path.join(ANDROID_RES, 'drawable', stale), { force: true });
  }

  if (NO_RASTER) { console.log('矢量与 Android XML 已写入（--no-raster，跳过位图）'); return; }
  if (!fs.existsSync(EDGE)) throw new Error(`找不到 Edge：${EDGE}（可用 EDGE_PATH 指定）`);

  // 3) 位图：同一份 SVG 同一尺寸只栅格化一次，需要的地方直接复用
  const cache = new Map();
  const shot = (svgSource, key, size, outFile, opts) => {
    const id = `${key}@${size}`;
    if (!cache.has(id)) {
      const tmpFile = path.join(os.tmpdir(), `genzai-brand-${id.replace(/[^a-z0-9@]/gi, '_')}.png`);
      rasterize(svgSource, size, size, tmpFile, opts);
      cache.set(id, fs.readFileSync(tmpFile));
      fs.rmSync(tmpFile, { force: true });
    }
    writeAll(outFile, cache.get(id));
  };

  const exp = path.join(BRAND, 'exports');
  const mobileIcons = path.join(MOBILE, 'icons');
  const markLarge = markSvg({ uid: 'mark-lg' });
  const markSmall = markSvg({ uid: 'mark-sm', ratio: RATIO_SMALL });
  const maskable = maskableSvg({ uid: 'maskable-export' });
  const round = roundSvg({ uid: 'round-export' });

  // 3.1 PWA 图标
  shot(markLarge, 'mark', 512, path.join(mobileIcons, 'icon-512.png'));
  shot(markLarge, 'mark', 384, path.join(mobileIcons, 'icon-384.png'));
  shot(markLarge, 'mark', 192, path.join(mobileIcons, 'icon-192.png'));
  shot(maskable, 'maskable', 512, path.join(mobileIcons, 'icon-maskable-512.png'));
  shot(maskable, 'maskable', 192, path.join(mobileIcons, 'icon-maskable-192.png'));
  shot(maskable, 'maskable', 180, path.join(mobileIcons, 'apple-touch-icon.png'));
  shot(markSmall, 'mark-sm', 48, path.join(mobileIcons, 'favicon-48.png'));
  shot(markSmall, 'mark-sm', 32, path.join(mobileIcons, 'favicon-32.png'));
  shot(markSmall, 'mark-sm', 16, path.join(mobileIcons, 'favicon-16.png'));
  writeIco([16, 32, 48].map((size) => ({ size, file: path.join(mobileIcons, `favicon-${size}.png`) })), path.join(MOBILE, 'favicon.ico'));

  // 3.2 Android 各密度 legacy mipmap（48 用 87% 构图，其余 80%）
  const densities = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
  for (const [density, size] of Object.entries(densities)) {
    const dir = path.join(ANDROID_RES, `mipmap-${density}`);
    if (size <= 48) {
      shot(markSmall, 'mark-sm', size, path.join(dir, 'ic_launcher.png'));
      shot(roundSvg({ uid: `round-sm-${density}`, ratio: RATIO_SMALL }), `round-sm-${density}`, size, path.join(dir, 'ic_launcher_round.png'));
    } else {
      shot(markLarge, 'mark', size, path.join(dir, 'ic_launcher.png'));
      shot(round, 'round', size, path.join(dir, 'ic_launcher_round.png'));
    }
  }

  // 3.3 Android 自适应三层（108dp 画布；背景全出血、前景/单色透明）
  const bgSize = 1024;
  const fgSize = 512;
  const fgSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TILE} ${TILE}" width="${fgSize}" height="${fgSize}">${whaleImage(TILE, RATIO_ANDROID)}</svg>`;
  const monoBox = whalePlacement(TILE, RATIO_ANDROID);
  const monoSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TILE} ${TILE}" width="${fgSize}" height="${fgSize}"><defs><mask id="genzai-android-mono" maskUnits="userSpaceOnUse" x="0" y="0" width="${TILE}" height="${TILE}" style="mask-type:alpha"><image x="${f(monoBox.x)}" y="${f(monoBox.y)}" width="${f(monoBox.w)}" height="${f(monoBox.h)}" href="${WHALE.mono.uri}" preserveAspectRatio="none"/></mask></defs><rect width="${TILE}" height="${TILE}" fill="#ffffff" mask="url(#genzai-android-mono)"/></svg>`;
  const bgSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TILE} ${TILE}" width="${bgSize}" height="${bgSize}"><defs>${gradientDef('genzai-android-bg')}</defs><rect width="${TILE}" height="${TILE}" fill="url(#genzai-android-bg)"/></svg>`;
  const drawable = path.join(ANDROID_RES, 'drawable');
  rasterize(bgSvg, bgSize, bgSize, path.join(drawable, 'ic_launcher_background.png'));
  rasterize(fgSvg, fgSize, fgSize, path.join(drawable, 'ic_launcher_foreground.png'));
  rasterize(monoSvg, fgSize, fgSize, path.join(drawable, 'ic_launcher_monochrome.png'));

  // 3.4 审图导出（24/32/48 用 87% 构图，其余 80%）
  for (const size of [512, 256, 192, 128, 96, 64]) {
    shot(markLarge, 'mark', size, path.join(exp, `genzai-mark-${size}.png`));
  }
  for (const size of [48, 32, 24]) {
    shot(markSmall, 'mark-sm', size, path.join(exp, `genzai-mark-${size}.png`));
  }
  // 桌面侧栏按钮的 data URI 源（30 CSS px，2x 屏也要锐 → 96px 的 87% 构图）
  shot(markSmall, 'mark-sm', 96, path.join(exp, 'genzai-mark-96-small.png'));
  shot(maskable, 'maskable', 192, path.join(exp, 'maskable-192.png'));
  shot(maskable, 'maskable', 512, path.join(exp, 'maskable-512.png'));
  shot(round, 'round', 256, path.join(exp, 'round-256.png'));
  shot(round, 'round', 512, path.join(exp, 'round-512.png'));
  rasterize(wordmarkSvg(), 860, 220, path.join(exp, 'wordmark.png'));

  // 3.5 深色底预览
  const dark = 900, darkH = 300;
  const darkTiles = [[112, 40], [64, 190], [48, 300], [32, 384], [24, 452]];
  const darkPreview = `<svg xmlns="http://www.w3.org/2000/svg" width="${dark}" height="${darkH}" viewBox="0 0 ${dark} ${darkH}">
  <defs>${gradientDef('dark-bg')}</defs>
  <rect width="${dark}" height="${darkH}" rx="28" fill="#15171c"/>
  ${darkTiles.map(([size, x]) => {
    const box = whalePlacement(TILE, size <= 48 ? RATIO_SMALL : RATIO_LARGE);
    const k = size / TILE;
    return `<g transform="translate(${x} 118) scale(${f(k)})"><rect width="${TILE}" height="${TILE}" rx="${f(RADIUS)}" fill="url(#dark-bg)"/><image x="${f(box.x)}" y="${f(box.y)}" width="${f(box.w)}" height="${f(box.h)}" href="${WHALE.color.uri}" preserveAspectRatio="none"/></g>`;
  }).join('')}
  <text x="40" y="66" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="19" font-weight="700" fill="#e8ecf3">深色底：112 / 64 / 48 / 32 / 24px</text>
  <text x="40" y="250" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="14" fill="#9aa6b8">浅蓝瓦片自带对比，不用反白版；托盘取 32/64px（87% 构图）。</text>
</svg>`;
  rasterize(darkPreview, dark, darkH, path.join(exp, 'dark-preview.png'));

  // 3.6 总览
  rasterize(brandSheetSvg(), 1440, 1040, path.join(BRAND, 'brand-sheet.png'), { background: '#eef1f6' });

  // 3.7 桌宠托盘（Windows 16px@1x / 32px@2x）
  // release-privacy:allow email-address 不是邮箱：桌宠托盘文件名 tray@2x.png 的 @2x 是分辨率后缀
  shot(markSmall, 'mark-sm', 32, path.join(PET_ICONS, 'tray.png'));
  shot(markSmall, 'mark-sm', 64, path.join(PET_ICONS, 'tray@2x.png'));

  console.log('GENZAI 品牌资产已生成：mark/maskable/round/glyph/wordmark + PWA PNG + Android 自适应三层/各密度 mipmap + exports + 桌宠托盘');
  console.log(`  鲸内容框 ${WHALE.box.w}×${WHALE.box.h}（宽高比 ${WHALE.aspect.toFixed(3)}，最远点 ${(WHALE.rMaxRatio * 100).toFixed(1)}% 宽）`);
  console.log(`  内嵌位图 ${WHALE.color.width}×${WHALE.color.height}；比例：大 ${RATIO_LARGE} / 小 ${RATIO_SMALL} / maskable ${RATIO_MASKABLE} / Android ${RATIO_ANDROID}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
