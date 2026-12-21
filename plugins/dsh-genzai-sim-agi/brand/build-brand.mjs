#!/usr/bin/env node
/**
 * P77-S10 · GENZAI 原创品牌「星汐鲸 / Star-spout Whale」资产生成器
 * ---------------------------------------------------------------------------
 * 单一矢量母版（本文件里的 glyph/tile 常量）→ 仓库内所有品牌图标：
 *   · brand/genzai-mark.svg / genzai-mark-maskable.svg / genzai-mark-round.svg / genzai-glyph.svg / genzai-wordmark.svg
 *   · mobile/icon.svg、mobile/icons/*.png、mobile/favicon.ico
 *   · 插件根 icon.svg（DSH 插件列表用）
 *   · android/app/src/main/res 下自适应前景/单色 vector、各密度 mipmap PNG、icon 背景色
 *   · brand/exports/*.png（审图用几档位图）与 brand/brand-sheet.png（总览）
 *
 * 纯本地：只调用本机 Edge（无头截图把矢量栅格化到像素）；不联网、不碰 data/。
 * 用法：node plugins/dsh-genzai-sim-agi/brand/build-brand.mjs [--no-raster]
 *   Edge 路径取 EDGE_PATH，默认 C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe。
 * 生成物已入库；本脚本用于复现/改图，不是门禁。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const ROOT = path.resolve(PLUGIN, '..', '..');
const BRAND = HERE;
const MOBILE = path.join(PLUGIN, 'mobile');
const ANDROID_RES = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const NO_RASTER = process.argv.includes('--no-raster');

export const BRAND_BLUE = '#4d6bfe';
export const BRAND_BLUE_UPPER = '#4D6BFE';
const GLYPH_SHIFT = -10;

const f = (n) => (Math.round(Number(n) * 1000) / 1000).toString();

/** 四角星（吐出的那口“星汽”）：四条内凹曲线，尺寸小也保持锐利。 */
function sparkPath(cx, cy, r) {
  const a = r * 0.16, b = r * 0.24, o = r;
  return `M${f(cx)} ${f(cy - o)}C${f(cx + a)} ${f(cy - b)} ${f(cx + b)} ${f(cy - a)} ${f(cx + o)} ${f(cy)}`
    + `C${f(cx + b)} ${f(cy + a)} ${f(cx + a)} ${f(cy + b)} ${f(cx)} ${f(cy + o)}`
    + `C${f(cx - a)} ${f(cy + b)} ${f(cx - b)} ${f(cy + a)} ${f(cx - o)} ${f(cy)}`
    + `C${f(cx - b)} ${f(cy - a)} ${f(cx - a)} ${f(cy - b)} ${f(cx)} ${f(cy - o)}Z`;
}
function ellipsePath(cx, cy, rx, ry) {
  return `M${f(cx - rx)},${f(cy)}a${f(rx)},${f(ry)} 0 1,0 ${f(rx * 2)},0a${f(rx)},${f(ry)} 0 1,0 ${f(-rx * 2)},0Z`;
}
function circlePath(cx, cy, r) {
  return ellipsePath(cx, cy, r, r);
}

/** 几何常量（512 母版坐标；所有输出都由这一组数缩放）。 */
export const GLYPH = Object.freeze({
  body: { cx: 232, cy: 306, rx: 137, ry: 93, rot: -7 },
  stem: 'M342 306 C 380 304 402 274 402 214',
  stemWidth: 58,
  flukeA: 'M402 220 C 376 214 350 194 340 158 C 336 146 346 138 357 143 C 384 155 402 174 411 196 Z',
  flukeB: 'M402 220 C 420 198 446 178 478 166 C 490 162 496 174 487 184 C 470 202 440 218 410 226 Z',
  eye: { cx: 164, cy: 296, r: 15 },
  smile: 'M121 326 Q 138 340 158 331',
  smileWidth: 11,
  star: { cx: 206, cy: 136, r: 34 * 1.22 },
  dot: { cx: 300, cy: 112, r: 11 * 0.72 },
});

/** 彩色瓦片内的鲸形（吐出眼/笑为品牌蓝负形）+ 星汽。 */
function glyphMarkup({ cut = BRAND_BLUE } = {}) {
  const g = GLYPH;
  return `<g transform="translate(${GLYPH_SHIFT} 0)">
  <g fill="#fff">
    <ellipse cx="${g.body.cx}" cy="${g.body.cy}" rx="${g.body.rx}" ry="${g.body.ry}" transform="rotate(${g.body.rot} ${g.body.cx} ${g.body.cy})"/>
    <path d="${g.stem}" fill="none" stroke="#fff" stroke-width="${g.stemWidth}" stroke-linecap="round"/>
    <path d="${g.flukeA}"/>
    <path d="${g.flukeB}"/>
    <path d="${sparkPath(g.star.cx, g.star.cy, g.star.r)}"/>
    <circle cx="${g.dot.cx}" cy="${g.dot.cy}" r="${f(g.dot.r)}"/>
  </g>
  <circle cx="${g.eye.cx}" cy="${g.eye.cy}" r="${g.eye.r}" fill="${cut}"/>
  <path d="${g.smile}" fill="none" stroke="${cut}" stroke-width="${g.smileWidth}" stroke-linecap="round"/>
</g>`;
}

/** 单色/透明底用的遮罩（眼与笑是真镂空，透出底层）。 */
function glyphMask(id) {
  const g = GLYPH;
  return `<mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
  <rect width="512" height="512" fill="#000"/>
  <g transform="translate(${GLYPH_SHIFT} 0)">
    <g fill="#fff">
      <ellipse cx="${g.body.cx}" cy="${g.body.cy}" rx="${g.body.rx}" ry="${g.body.ry}" transform="rotate(${g.body.rot} ${g.body.cx} ${g.body.cy})"/>
      <path d="${g.stem}" fill="none" stroke="#fff" stroke-width="${g.stemWidth}" stroke-linecap="round"/>
      <path d="${g.flukeA}"/>
      <path d="${g.flukeB}"/>
      <path d="${sparkPath(g.star.cx, g.star.cy, g.star.r)}"/>
      <circle cx="${g.dot.cx}" cy="${g.dot.cy}" r="${f(g.dot.r)}"/>
    </g>
    <circle cx="${g.eye.cx}" cy="${g.eye.cy}" r="${g.eye.r}" fill="#000"/>
    <path d="${g.smile}" fill="none" stroke="#000" stroke-width="${g.smileWidth}" stroke-linecap="round"/>
  </g>
</mask>`;
}

const svgOpen = (w, h, vb = '0 0 512 512', title = 'GENZAI') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${w}" height="${h}" role="img" aria-label="${title}">`;

/** 圆角方形主标（PWA any / 插件图标 / 文档主图）。 */
export function markSvg({ size = 512, radius = 120, scale = 1 } = {}) {
  const g = scale === 1 ? glyphMarkup() : `<g transform="translate(256 256) scale(${scale}) translate(-256 -256)">${glyphMarkup()}</g>`;
  return `${svgOpen(size, size)}
  <rect width="512" height="512" rx="${radius}" fill="${BRAND_BLUE}"/>
  ${g}
</svg>
`;
}

/** maskable / 全出血方形（glyph 缩到 80%，落在 80% 安全圆内）。 */
export function maskableSvg({ size = 512, scale = 0.8 } = {}) {
  return `${svgOpen(size, size, '0 0 512 512', 'GENZAI')}
  <rect width="512" height="512" fill="${BRAND_BLUE}"/>
  <g transform="translate(256 256) scale(${scale}) translate(-256 -256)">${glyphMarkup()}</g>
</svg>
`;
}

/** 圆形（Android 圆形 legacy / 圆形预览）。 */
export function roundSvg({ size = 512, scale = 0.85 } = {}) {
  return `${svgOpen(size, size)}
  <circle cx="256" cy="256" r="256" fill="${BRAND_BLUE}"/>
  <g transform="translate(256 256) scale(${scale}) translate(-256 -256)">${glyphMarkup()}</g>
</svg>
`;
}

/** 透明底单色 glyph（currentColor）；给文档/inline 用。 */
export function glyphSvg({ size = 512 } = {}) {
  return `${svgOpen(size, size)}
  <defs>${glyphMask('genzai-glyph-cut')}</defs>
  <rect width="512" height="512" fill="currentColor" mask="url(#genzai-glyph-cut)"/>
</svg>
`;
}

/** 横向 lockup（仅文档/README 用；不进应用 UI）。 */
export function wordmarkSvg({ width = 860, height = 220 } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 220" width="${width}" height="${height}" role="img" aria-label="GENZAI · 星汐鲸">
  <defs>${glyphMask('genzai-wordmark-cut')}</defs>
  <rect x="18" y="30" width="160" height="160" rx="38" fill="${BRAND_BLUE}"/>
  <g transform="translate(17.4 22.2) scale(0.3125)">${glyphMarkup()}</g>
  <text x="212" y="118" font-family="'Segoe UI','Microsoft YaHei',Arial,sans-serif" font-size="82" font-weight="800" letter-spacing="5" fill="#0f172a">GENZAI</text>
  <text x="216" y="166" font-family="'Segoe UI','Microsoft YaHei',Arial,sans-serif" font-size="25" font-weight="600" letter-spacing="3" fill="#5b6577">星汐鲸 · 模拟 AGI，此刻在场</text>
</svg>
`;
}

// ── Android VectorDrawable（108dp 画布；glyph 落在 66dp 安全圆内） ───────────
const ADAPTIVE_SCALE = 0.1225;
const ADAPTIVE_T = 54 - 256 * ADAPTIVE_SCALE;

/** 彩色自适应前景：眼/笑用背景同色画出（前景覆盖在纯品牌蓝背景上）。 */
export function androidForegroundXml() {
  const g = GLYPH;
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- P77-S10 · GENZAI 原创「星汐鲸」自适应图标前景（108dp；源：plugins/dsh-genzai-sim-agi/brand/genzai-mark.svg）。
     版权：The GENZAI Project Authors；眼/笑以品牌蓝负形画出，背景色 = @color/icon_bg (#4D6BFE)。 -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <group android:translateX="${f(ADAPTIVE_T)}" android:translateY="${f(ADAPTIVE_T)}"
        android:scaleX="${ADAPTIVE_SCALE}" android:scaleY="${ADAPTIVE_SCALE}">
        <group android:rotation="${g.body.rot}" android:pivotX="${g.body.cx}" android:pivotY="${g.body.cy}">
            <path android:fillColor="#FFFFFF" android:pathData="${ellipsePath(g.body.cx, g.body.cy, g.body.rx, g.body.ry)}" />
        </group>
        <path android:fillColor="#00000000" android:strokeColor="#FFFFFF" android:strokeWidth="${g.stemWidth}"
            android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="${g.stem}" />
        <path android:fillColor="#FFFFFF" android:pathData="${g.flukeA}" />
        <path android:fillColor="#FFFFFF" android:pathData="${g.flukeB}" />
        <path android:fillColor="#FFFFFF" android:pathData="${sparkPath(g.star.cx, g.star.cy, g.star.r)}" />
        <path android:fillColor="#FFFFFF" android:pathData="${circlePath(g.dot.cx, g.dot.cy, g.dot.r)}" />
        <path android:fillColor="#00000000" android:strokeColor="${BRAND_BLUE_UPPER}" android:strokeWidth="${g.eye.r * 2}"
            android:strokeLineCap="round" android:pathData="M${g.eye.cx},${g.eye.cy} l0.01,0" />
        <path android:fillColor="#00000000" android:strokeColor="${BRAND_BLUE_UPPER}" android:strokeWidth="${g.smileWidth}"
            android:strokeLineCap="round" android:pathData="${g.smile}" />
    </group>
</vector>
`;
}

/** 单色/主题图标层：单色剪影（眼为 evenOdd 真镂空，不带笑弧——留给系统着色时保持干净）。 */
export function androidMonochromeXml() {
  const g = GLYPH;
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- P77-S10 · GENZAI「星汐鲸」Android 13+ 主题单色图标层（系统着色，仅 alpha 生效；眼为 evenOdd 真镂空）。 -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <group android:translateX="${f(ADAPTIVE_T)}" android:translateY="${f(ADAPTIVE_T)}"
        android:scaleX="${ADAPTIVE_SCALE}" android:scaleY="${ADAPTIVE_SCALE}">
        <group android:rotation="${g.body.rot}" android:pivotX="${g.body.cx}" android:pivotY="${g.body.cy}">
            <path android:fillColor="#FFFFFF" android:fillType="evenOdd"
                android:pathData="${ellipsePath(g.body.cx, g.body.cy, g.body.rx, g.body.ry)}${circlePath(g.eye.cx, g.eye.cy, g.eye.r)}" />
        </group>
        <path android:fillColor="#00000000" android:strokeColor="#FFFFFF" android:strokeWidth="${g.stemWidth}"
            android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="${g.stem}" />
        <path android:fillColor="#FFFFFF" android:pathData="${g.flukeA}" />
        <path android:fillColor="#FFFFFF" android:pathData="${g.flukeB}" />
        <path android:fillColor="#FFFFFF" android:pathData="${sparkPath(g.star.cx, g.star.cy, g.star.r)}" />
        <path android:fillColor="#FFFFFF" android:pathData="${circlePath(g.dot.cx, g.dot.cy, g.dot.r)}" />
    </group>
</vector>
`;
}

export function brandSheetSvg() {
  const tile = (x, y, s, svg) => `<g transform="translate(${x} ${y}) scale(${s / 512})">${svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '')}</g>`;
  const label = (x, y, text, size = 15, fill = '#5b6577', weight = 600) =>
    `<text x="${x}" y="${y}" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${text}</text>`;
  const parts = [];
  parts.push(`<rect width="1440" height="1040" fill="#eef1f6"/>`);
  parts.push(label(48, 52, 'GENZAI 原创 LOGO · 星汐鲸 Star-spout Whale', 26, '#0f172a', 800));
  parts.push(label(48, 82, '一条圆润的小鲸，把想说的话吹成一颗四角星；品牌蓝 #4D6BFE 上是纯白负形。', 15));
  // 大图
  parts.push(tile(48, 112, 330, markSvg()));
  parts.push(label(48, 470, '主标 genzai-mark.svg · 512'));
  parts.push(tile(410, 112, 220, markSvg()));
  parts.push(label(410, 350, '192'));
  parts.push(tile(660, 112, 128, maskableSvg()));
  parts.push(label(660, 258, 'maskable 80%'));
  parts.push(tile(846, 112, 128, roundSvg()));
  parts.push(label(846, 258, '圆形 legacy'));
  // 小尺寸条
  parts.push(label(48, 548, '小尺寸（按实际像素渲染）', 17, '#0f172a', 700));
  let x = 48;
  for (const s of [96, 64, 48, 32, 24]) {
    parts.push(tile(x, 572, s, markSvg()));
    parts.push(label(x, 572 + s + 22, `${s}px`, 13));
    x += s + 34;
  }
  // 深色底
  parts.push(`<rect x="600" y="520" width="792" height="190" rx="20" fill="#15171c"/>`);
  parts.push(label(624, 552, '深色底表现（瓦片自带品牌蓝，不随主题变）', 14, '#cbd5e1', 600));
  x = 624;
  for (const s of [128, 64, 48, 32]) {
    parts.push(tile(x, 566, s, markSvg()));
    x += s + 34;
  }
  parts.push(tile(1010, 566, 30, markSvg()));
  parts.push(label(1000, 622, '瓦片 30px', 13, '#cbd5e1'));
  parts.push(label(1086, 606, '桌面侧栏：同款 glyph + 蓝按钮 · 30px', 12.5, '#cbd5e1'));
  // 单色 glyph
  parts.push(label(48, 758, '单色 / 反白 glyph（镂空眼与笑，可 currentColor）', 17, '#0f172a', 700));
  parts.push(`<svg x="48" y="780" width="120" height="120" viewBox="0 0 512 512" style="color:#0f172a">${glyphSvg().replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '')}</svg>`);
  parts.push(tile(200, 780, 120, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512"><rect width="512" height="512" rx="120" fill="#0f172a"/>${glyphMarkup({ cut: '#0f172a' })}</svg>`));
  parts.push(label(48, 928, '浅底/深底都成立；最小推荐 24px（favicon 16px 仅作浏览器标签）。', 13));
  parts.push(label(48, 1004, '© 2026 The GENZAI Project Authors · 原创资产 · 随项目以 Apache-2.0 授权（以仓库根 LICENSE 为准）', 13));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="1040" viewBox="0 0 1440 1040">${parts.join('\n')}</svg>\n`;
}

// ── 栅格化（Edge headless，无 npm 依赖） ─────────────────────────────────────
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
    ], { stdio: 'ignore', timeout: 60000 });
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

  // 1) 矢量母版与派生 SVG
  write(path.join(BRAND, 'genzai-mark.svg'), markSvg());
  write(path.join(BRAND, 'genzai-mark-maskable.svg'), maskableSvg());
  write(path.join(BRAND, 'genzai-mark-round.svg'), roundSvg());
  write(path.join(BRAND, 'genzai-glyph.svg'), glyphSvg());
  write(path.join(BRAND, 'genzai-wordmark.svg'), wordmarkSvg());
  write(path.join(BRAND, 'brand-sheet.svg'), brandSheetSvg());
  write(path.join(MOBILE, 'icon.svg'), markSvg());
  write(path.join(PLUGIN, 'icon.svg'), markSvg({ size: 64 }));

  // 2) Android vector / adaptive XML
  write(path.join(ANDROID_RES, 'drawable', 'ic_launcher_foreground.xml'), androidForegroundXml());
  write(path.join(ANDROID_RES, 'drawable', 'ic_launcher_monochrome.xml'), androidMonochromeXml());
  for (const name of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
    write(path.join(ANDROID_RES, 'mipmap-anydpi-v26', name), `<?xml version="1.0" encoding="utf-8"?>
<!-- P77-S10 · GENZAI「星汐鲸」自适应图标：品牌蓝底 + 前景鲸（圆/方由启动器蒙版决定）+ Android 13+ 主题单色层。 -->
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/icon_bg" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
`);
  }
  for (const rel of ['values/colors.xml', 'values-night/colors.xml']) {
    const file = path.join(ANDROID_RES, rel);
    let text = fs.readFileSync(file, 'utf8');
    text = text.replace(/<color name="icon_bg">#[0-9A-Fa-f]{6}<\/color>/, `<color name="icon_bg">${BRAND_BLUE_UPPER}</color>`);
    write(file, text);
  }
  {
    const file = path.join(ROOT, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
    let text = fs.readFileSync(file, 'utf8');
    if (!text.includes('android:roundIcon=')) {
      text = text.replace('android:icon="@mipmap/ic_launcher"', 'android:icon="@mipmap/ic_launcher"\n        android:roundIcon="@mipmap/ic_launcher_round"');
      write(file, text);
    }
  }

  if (NO_RASTER) { console.log('矢量与 Android XML 已写入（--no-raster，跳过位图）'); return; }
  if (!fs.existsSync(EDGE)) throw new Error(`找不到 Edge：${EDGE}（可用 EDGE_PATH 指定）`);

  // 3) 移动端 PWA 位图
  const icons = path.join(MOBILE, 'icons');
  const mark = markSvg(), maskable = maskableSvg(), round = roundSvg();
  const plan = [
    [mark, 512, 'icon-512.png'], [mark, 384, 'icon-384.png'], [mark, 192, 'icon-192.png'],
    [maskable, 512, 'icon-maskable-512.png'], [maskable, 192, 'icon-maskable-192.png'],
    [maskable, 180, 'apple-touch-icon.png'],
    [mark, 48, 'favicon-48.png'], [mark, 32, 'favicon-32.png'], [mark, 16, 'favicon-16.png'],
  ];
  for (const [src, size, name] of plan) rasterize(src, size, size, path.join(icons, name));
  writeIco([16, 32, 48].map((size) => ({ size, file: path.join(icons, `favicon-${size}.png`) })), path.join(MOBILE, 'favicon.ico'));

  // 4) Android 各密度 legacy mipmap（圆角方 + 圆）与自适应前景 PNG（可选预览不在 res 里）
  const densities = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
  for (const [density, size] of Object.entries(densities)) {
    const dir = path.join(ANDROID_RES, `mipmap-${density}`);
    rasterize(mark, size, size, path.join(dir, 'ic_launcher.png'));
    rasterize(round, size, size, path.join(dir, 'ic_launcher_round.png'));
  }

  // 5) 审图导出（brand/exports/）+ 总览
  const exp = path.join(BRAND, 'exports');
  for (const size of [512, 256, 192, 128, 96, 64, 48, 32, 24]) rasterize(mark, size, size, path.join(exp, `genzai-mark-${size}.png`));
  rasterize(maskable, 512, 512, path.join(exp, 'genzai-mark-maskable-512.png'));
  rasterize(maskable, 192, 192, path.join(exp, 'genzai-mark-maskable-192.png'));
  rasterize(round, 256, 256, path.join(exp, 'genzai-mark-round-256.png'));
  // 圆形安全区裁切预览：maskable 放进圆形视窗（模拟启动器裁切）
  rasterize(maskableSvg({ scale: 0.8 }), 512, 512, path.join(exp, 'genzai-mark-maskable-512-square.png'));
  rasterize(brandSheetSvg(), 1440, 1040, path.join(BRAND, 'brand-sheet.png'), { background: '#eef1f6' });
  rasterize(roundSvg({ scale: 0.85 }), 512, 512, path.join(exp, 'genzai-mark-round-512.png'));
  // wordmark（透明底）
  rasterize(wordmarkSvg(), 860, 220, path.join(exp, 'genzai-wordmark.png'));
  // 深底反白预览
  const darkPreview = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="300" viewBox="0 0 900 300"><rect width="900" height="300" rx="28" fill="#15171c"/>${[112, 64, 48, 32, 24].map((s, i) => { const x = 40 + [0, 150, 244, 322, 384][i]; return `<g transform="translate(${x} 80) scale(${s / 512})">${mark.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '')}</g>`; }).join('')}<text x="40" y="78" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="18" font-weight="700" fill="#e8ecf3">深色底：112 / 64 / 48 / 32 / 24px</text></svg>`;
  rasterize(darkPreview, 900, 300, path.join(exp, 'genzai-mark-dark-preview.png'));
  console.log('GENZAI 品牌资产已生成：mark/maskable/round/glyph/wordmark + PWA PNG + Android mipmap/vector + exports');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
