#!/usr/bin/env node
// @domain mobile,ui
// @fast
// P77-S10：手机端「状态」第三页签 + 顶部唯一主循环状态模型 + 原创 LOGO「星汐鲸」全端资产一致性。
//   覆盖：① LOGO 母版/PWA manifest 多规格 PNG（真实解码尺寸/像素：maskable 四角不透明品牌蓝、any 圆角透明）/
//   favicon/apple-touch/Android 自适应 vector+单色+各密度 mipmap（新图非旧 G）/插件图标/桌面侧栏内联 glyph（保留 S3 刷新按钮）；
//   ② 聊天页顶部状态真值表（离线/未验证/恢复/未知/关闭/启动/typing 优先/缓冲/思考/空闲/typing 撤下/切房/重载）；
//   ③ 角色页第三按钮「状态」→ life-card 整卡在第三面板；唯一实例、切走停表、切回刷新、闹铃后台轮询不重建焦点、
//   离线/重试降级、新增/改/取消带当前 characterId、离开销毁、换角色不串数据。
// 纯本地离线（Fake DOM + 文件/PNG 读取）；不连网关、不写 data/。运行：node scripts/test-p77-s10-mobile-brand.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const MOBILE = path.join(PLUGIN, 'mobile');
const BRAND = path.join(PLUGIN, 'brand');
const RES = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');
const MANIFEST = path.join(ROOT, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
const BLUE = [77, 107, 254];

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
const includes = (text, needle, label) => ok(String(text).includes(needle), label, `缺少 ${needle}`);
const excludes = (text, needle, label) => ok(!String(text).includes(needle), label, `不应包含 ${needle}`);
const readText = (file) => fs.readFileSync(file, 'utf8');
const waits = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// ── PNG 解码（够校验 8bit RGBA/RGB、非隔行；Edge 输出） ─────────────────────
function decodePng(file) {
  const buf = fs.readFileSync(file);
  ok(buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47, `PNG 文件存在：${path.basename(file)}`);
  let off = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12]; }
    if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || ![2, 6].includes(colorType)) throw new Error(`PNG 格式不支持：${file} (depth=${bitDepth}, type=${colorType}, interlace=${interlace})`);
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp; const pixels = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos++];
    for (let x = 0; x < stride; x += 1) {
      const value = raw[pos++];
      const left = x >= bpp ? pixels[y * stride + x - bpp] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[(y - 1) * stride + x - bpp] : 0;
      let out = value;
      if (filter === 1) out = (value + left) & 255;
      else if (filter === 2) out = (value + up) & 255;
      else if (filter === 3) out = (value + ((left + up) >> 1)) & 255;
      else if (filter === 4) {
        const p = left + up - upLeft; const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        out = (value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 255;
      }
      pixels[y * stride + x] = out;
    }
  }
  return { width, height, bpp, pixels, at(x, y) { const i = (y * width + x) * bpp; return [pixels[i], pixels[i + 1], pixels[i + 2], bpp === 4 ? pixels[i + 3] : 255]; } };
}
function isBlue(px) { return Math.abs(px[0] - BLUE[0]) <= 8 && Math.abs(px[1] - BLUE[1]) <= 8 && Math.abs(px[2] - BLUE[2]) <= 8; }
function isWhite(px) { return px[0] >= 245 && px[1] >= 245 && px[2] >= 245; }
function stats(img) {
  let blue = 0, white = 0; const total = img.width * img.height;
  for (let y = 0; y < img.height; y += 1) for (let x = 0; x < img.width; x += 1) { const p = img.at(x, y); if (p[3] > 240 && isBlue(p)) blue += 1; if (p[3] > 240 && isWhite(p)) white += 1; }
  return { blue: blue / total, white: white / total, corner: img.at(0, 0), cornerTR: img.at(img.width - 1, 0), cornerBL: img.at(0, img.height - 1), cornerBR: img.at(img.width - 1, img.height - 1) };
}
function pngInfo(file, w, h) { const img = decodePng(file); eq(img.width, w, `${path.basename(file)} 宽 ${w}`); eq(img.height, h, `${path.basename(file)} 高 ${h}`); return img; }

// ══ A. LOGO 资源 / 引用一致性 ═══════════════════════════════════════════════
{
  const master = readText(path.join(BRAND, 'genzai-mark.svg'));
  const maskableSvg = readText(path.join(BRAND, 'genzai-mark-maskable.svg'));
  const roundSvg = readText(path.join(BRAND, 'genzai-mark-round.svg'));
  const glyphSvg = readText(path.join(BRAND, 'genzai-glyph.svg'));
  const wordmark = readText(path.join(BRAND, 'genzai-wordmark.svg'));
  const readme = readText(path.join(BRAND, 'README.md'));
  for (const [name, text] of [['genzai-mark.svg', master], ['maskable', maskableSvg], ['round', roundSvg], ['glyph', glyphSvg], ['wordmark', wordmark]]) {
    ok(text.includes('<svg') && text.includes('</svg>'), `品牌母版 ${name} 是完整 SVG`);
    excludes(text, '<script', `${name} 无脚本`);
    excludes(text.replace('http://www.w3.org/2000/svg', ''), 'https://', `${name} 无外链`);
  }
  ok(master.includes('fill="#4d6bfe"') && master.includes('rx="120"') && master.includes('<ellipse cx="232" cy="306" rx="137" ry="93"'), '主母版：品牌蓝 #4d6bfe 圆角瓦片 + 星汐鲸几何（与小尺寸实测同一母版）');
  ok(master.includes('M206 94.52') && master.includes('M121 326 Q 138 340 158 331') && master.includes('translate(-10 0)'), '主母版：四角星汽 + 负形微笑 + 视觉居中位移');
  ok(maskableSvg.includes('<rect width="512" height="512" fill="#4d6bfe"/>') && maskableSvg.includes('scale(0.8)') && !maskableSvg.includes('rx="120"'), 'maskable 母版：全出血方底 + glyph 0.80 安全区');
  ok(roundSvg.includes('<circle cx="256" cy="256" r="256" fill="#4d6bfe"/>') && roundSvg.includes('scale(0.85)'), '圆形母版：全圆蓝底 + glyph 0.85');
  ok(glyphSvg.includes('<mask') && glyphSvg.includes('fill="currentColor"'), '单色 glyph 母版：currentColor + mask 真镂空');
  ok(wordmark.includes('GENZAI') && wordmark.includes('星汐鲸'), 'wordmark 文档 lockup 包含 GENZAI + 星汐鲸');
  ok(readme.includes('The GENZAI Project Authors') && readme.includes('Apache-2.0') && readme.includes('#4D6BFE') && readme.includes('星汐鲸'), '品牌 README：原创署名 The GENZAI Project Authors / Apache-2.0 / 品牌蓝 / 设计说明');
  includes(readme, 'build-brand.mjs', '品牌 README 指向生成器');

  // 插件图标 / 手机 SVG = 母版派生
  eq(readText(path.join(MOBILE, 'icon.svg')), master, 'mobile/icon.svg 与主母版逐字节一致');
  const pluginIcon = readText(path.join(PLUGIN, 'icon.svg'));
  ok(pluginIcon.includes('width="64" height="64"') && pluginIcon.includes('fill="#4d6bfe"') && pluginIcon.includes('M206 94.52') && !pluginIcon.includes('linearGradient'), 'DSH 插件 icon.svg 已换成新母版（64，无旧渐变环）');
  ok(readText(path.join(PLUGIN, 'package.json')).includes('"icon": "icon.svg"') && readText(path.join(PLUGIN, 'package.json')).includes('"brand"'), '插件 package.json：icon 指向新母版，files 含 brand');

  // PWA manifest
  const manifest = JSON.parse(readText(path.join(MOBILE, 'manifest.webmanifest')));
  const icons = manifest.icons;
  ok(Array.isArray(icons) && icons.length >= 5, 'manifest icons 多规格');
  const bySrc = (src) => icons.find((it) => it.src === src);
  // P77-FIX2：图标 URL 必须带「随版本变化」的占位参数（网关响应时换成 package.json 版本），
  // 不能写死版本号，否则下次 bump 又变成新的长期缓存。
  const ASSET_V = '?v=__ASSET_VERSION__';
  for (const [src, sizes, type, purpose] of [
    [`/m/icons/icon-192.png${ASSET_V}`, '192x192', 'image/png', 'any'], [`/m/icons/icon-512.png${ASSET_V}`, '512x512', 'image/png', 'any'],
    [`/m/icons/icon-maskable-192.png${ASSET_V}`, '192x192', 'image/png', 'maskable'], [`/m/icons/icon-maskable-512.png${ASSET_V}`, '512x512', 'image/png', 'maskable'],
    [`/m/icon.svg${ASSET_V}`, 'any', 'image/svg+xml', 'any'],
  ]) {
    const it = bySrc(src);
    ok(Boolean(it) && it.sizes === sizes && it.type === type && it.purpose === purpose, `manifest：${src} sizes=${sizes} type=${type} purpose=${purpose}`);
  }
  ok(icons.every((it) => it.src.endsWith(ASSET_V) && !/\?v=\d/.test(it.src)), 'manifest 每个 src 带版本占位符（不写死数字）');
  ok(icons.every((it) => it.src.startsWith('/m/') && fs.existsSync(path.join(MOBILE, it.src.split('?')[0].slice('/m/'.length)))), 'manifest 每个图标文件真实存在且在本机 /m/ 下');
  ok(icons.every((it) => it.type === 'image/png' ? /^\d+x\d+$/.test(it.sizes) : it.type === 'image/svg+xml'), 'manifest type/sizes 一致（PNG 写像素尺寸，SVG 写 any）');
  ok(icons.filter((it) => it.purpose === 'maskable').every((it) => it.type === 'image/png'), 'maskable 图标为 PNG（不把 SVG 当 maskable）');
  eq(manifest.theme_color, '#4d6bfe', 'manifest theme_color 仍品牌蓝');
  excludes(manifest.description, '她', 'manifest description 新文案泛称用 ta');

  // PWA 位图尺寸 / 像素
  const iconsDir = path.join(MOBILE, 'icons');
  for (const [name, size] of [['icon-192.png', 192], ['icon-384.png', 384], ['icon-512.png', 512], ['icon-maskable-192.png', 192], ['icon-maskable-512.png', 512], ['apple-touch-icon.png', 180], ['favicon-16.png', 16], ['favicon-32.png', 32], ['favicon-48.png', 48]]) {
    const img = pngInfo(path.join(iconsDir, name), size, size);
    const s = stats(img);
    ok(s.white > 0.04 && s.blue > 0.35, `PWA ${name}：真实新图（品牌蓝 ${(s.blue * 100).toFixed(0)}% / 白鲸 ${(s.white * 100).toFixed(0)}%）`);
    if (name.startsWith('icon-maskable') || name === 'apple-touch-icon.png') {
      ok(s.corner[3] === 255 && s.cornerTR[3] === 255 && s.cornerBL[3] === 255 && s.cornerBR[3] === 255 && isBlue(s.corner) && isBlue(s.cornerTR) && isBlue(s.cornerBL) && isBlue(s.cornerBR), `PWA ${name}：四角不透明品牌蓝（全出血，可被任意蒙版裁切）`);
    } else if (name.startsWith('icon-')) {
      ok(s.corner[3] === 0 && s.cornerTR[3] === 0 && s.cornerBL[3] === 0 && s.cornerBR[3] === 0, `PWA ${name}：圆角外透明（any 方形主标）`);
    }
    // 安全区：中心 50% 宽高区域必须以白鲸/星汽（或眼/笑负形）为主，不是空图
    let centerInk = 0, centerTotal = 0;
    for (let y = Math.floor(size * 0.28); y < Math.floor(size * 0.74); y += 1) for (let x = Math.floor(size * 0.24); x < Math.floor(size * 0.76); x += 1) {
      const p = img.at(x, y); centerTotal += 1; if ((p[3] > 200 && isWhite(p)) || isBlue(p)) centerInk += 1;
    }
    ok(centerInk / centerTotal > 0.5, `PWA ${name}：中心区有完整鲸形（非空白/非旧占位）`);
  }
  const maskable512 = decodePng(path.join(iconsDir, 'icon-maskable-512.png'));
  // 80% 安全圆（r=205 @512）外不应有白色像素（圆裁/方裁都切不到主体）
  let whiteOutsideSafe = 0;
  for (let y = 0; y < 512; y += 1) for (let x = 0; x < 512; x += 1) {
    if ((x - 256) ** 2 + (y - 256) ** 2 > 205 ** 2 && isWhite(maskable512.at(x, y))) whiteOutsideSafe += 1;
  }
  eq(whiteOutsideSafe, 0, 'maskable-512：白色主体完全落在 80% 安全圆内（圆形/圆角裁切不切到鲸）');
  const ico = fs.readFileSync(path.join(MOBILE, 'favicon.ico'));
  ok(ico.readUInt16LE(2) === 1 && ico.readUInt16LE(4) >= 3, 'mobile/favicon.ico：真 ICO，含 ≥3 帧（16/32/48）');

  // index.html 引用
  const index = readText(path.join(MOBILE, 'index.html'));
  includes(index, `rel="manifest" href="/m/manifest.webmanifest${ASSET_V}"`, 'index：manifest 链接带版本占位');
  includes(index, `rel="icon" href="/m/icons/favicon-32.png${ASSET_V}" sizes="32x32" type="image/png"`, 'index：PNG favicon 32 带版本占位');
  includes(index, `rel="icon" href="/m/icons/favicon-16.png${ASSET_V}" sizes="16x16" type="image/png"`, 'index：PNG favicon 16 带版本占位');
  includes(index, `rel="apple-touch-icon" href="/m/icons/apple-touch-icon.png${ASSET_V}" sizes="180x180"`, 'index：apple-touch-icon 180 带版本占位');
  includes(index, `rel="icon" href="/m/icon.svg${ASSET_V}" type="image/svg+xml"`, 'index：保留可选 SVG favicon（带版本占位）');
  excludes(index, '/m/icons/favicon-32.png"', 'index：不再有无版本号的 favicon 引用');
  excludes(index, 'id="chat-life"', 'index：私聊页不再有 #chat-life 节点');
  eq((index.match(/id="chat-presence"/g) || []).length, 1, 'index：顶部状态位 #chat-presence 只有一个');

  // 审图导出
  for (const [name, size] of [['genzai-mark-512.png', 512], ['genzai-mark-256.png', 256], ['genzai-mark-192.png', 192], ['genzai-mark-128.png', 128], ['genzai-mark-96.png', 96], ['genzai-mark-64.png', 64], ['genzai-mark-48.png', 48], ['genzai-mark-32.png', 32], ['genzai-mark-24.png', 24], ['genzai-mark-maskable-512.png', 512], ['genzai-mark-round-256.png', 256], ['genzai-wordmark.png', null]]) {
    const img = decodePng(path.join(BRAND, 'exports', name));
    if (size) { eq(img.width, size, `brand/exports/${name} 宽 ${size}`); eq(img.height, size, `brand/exports/${name} 高 ${size}`); }
  }
  ok(fs.existsSync(path.join(BRAND, 'brand-sheet.png')) && fs.statSync(path.join(BRAND, 'brand-sheet.png')).size > 50000, 'brand-sheet.png 总览图存在');

  // release 打包：brand/ 与 mobile/icons 都进包
  const { isReleasePathAllowed } = await import(pathToFileURL(path.join(HERE, 'release-excludes.mjs')).href);
  for (const rel of ['plugins/dsh-genzai-sim-agi/brand/genzai-mark.svg', 'plugins/dsh-genzai-sim-agi/brand/README.md', 'plugins/dsh-genzai-sim-agi/mobile/icons/icon-512.png', 'android/app/src/main/res/drawable/ic_launcher_monochrome.xml']) {
    ok(isReleasePathAllowed(rel) === true, `release 打包包含 ${rel}`);
  }

  // Android：Manifest / adaptive / 颜色 / vector / 各密度 mipmap
  const am = readText(MANIFEST);
  includes(am, 'android:icon="@mipmap/ic_launcher"', 'AndroidManifest：android:icon 指向 ic_launcher（anydpi-v26 自适应）');
  includes(am, 'android:roundIcon="@mipmap/ic_launcher_round"', 'AndroidManifest：android:roundIcon 指向 ic_launcher_round');
  for (const name of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
    const xml = readText(path.join(RES, 'mipmap-anydpi-v26', name));
    ok(xml.includes('<adaptive-icon') && xml.includes('<background android:drawable="@color/icon_bg" />') && xml.includes('<foreground android:drawable="@drawable/ic_launcher_foreground" />') && xml.includes('<monochrome android:drawable="@drawable/ic_launcher_monochrome" />'), `Android ${name}：background/foreground/monochrome 三层都指向新资源`);
  }
  for (const rel of ['values/colors.xml', 'values-night/colors.xml']) includes(readText(path.join(RES, rel)), '<color name="icon_bg">#4D6BFE</color>', `Android ${rel}：icon_bg = #4D6BFE（浅深一致）`);
  const fg = readText(path.join(RES, 'drawable', 'ic_launcher_foreground.xml'));
  ok(fg.includes('android:viewportWidth="108"') && fg.includes('android:scaleX="0.1225"') && fg.includes('android:translateX="22.64"') && fg.includes('M206 94.52') && fg.includes('#4D6BFE') && fg.includes('rotate') === false && fg.includes('android:rotation="-7"'), 'Android 前景 vector：108dp 画布 + 安全区缩放 + 星汐鲸几何（星/尾/眼/笑），无旧 G 弧');
  ok(!fg.includes('M65,44') && !fg.includes('fillAlpha') && !fg.includes('strokeLineCap="round"') === false, 'Android 前景 vector：旧 G/聊天气泡描边已移除');
  const mono = readText(path.join(RES, 'drawable', 'ic_launcher_monochrome.xml'));
  ok(mono.includes('android:fillType="evenOdd"') && mono.includes('M206 94.52') && !mono.includes('#4D6BFE') && mono.includes('fillColor="#FFFFFF"'), 'Android 单色层：单色剪影 + evenOdd 眼洞（主题图标可由系统着色）');
  const densities = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
  for (const [density, size] of Object.entries(densities)) {
    const sq = pngInfo(path.join(RES, `mipmap-${density}`, 'ic_launcher.png'), size, size); const ss = stats(sq);
    ok(ss.blue > 0.35 && ss.white > 0.04 && ss.corner[3] === 0, `Android mipmap-${density}/ic_launcher.png：新星汐鲸（${size}px，圆角透明，蓝 ${(ss.blue * 100).toFixed(0)}%/白 ${(ss.white * 100).toFixed(0)}%）`);
    const rd = pngInfo(path.join(RES, `mipmap-${density}`, 'ic_launcher_round.png'), size, size); const rs = stats(rd);
    ok(rs.blue > 0.35 && rs.white > 0.04 && rs.corner[3] === 0, `Android mipmap-${density}/ic_launcher_round.png：新圆形星汐鲸（${size}px，角透明）`);
  }
  // 自适应预览（供人看/报告）：以同几何做 108dp 画布中心 72dp 裁切 + 圆形蒙版（近似启动器）
  const adaptivePreview = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="360" viewBox="0 0 360 120"><rect width="360" height="120" fill="#eef1f6"/>${[0, 120, 240].map((ox, i) => `<g transform="translate(${ox + 6} 6)"><svg width="108" height="108" viewBox="0 0 108 108"><rect width="108" height="108" fill="#4d6bfe"/><g transform="translate(22.64 22.64) scale(0.1225)"><g transform="translate(-10 0)"><ellipse cx="232" cy="306" rx="137" ry="93" transform="rotate(-7 232 306)" fill="#fff"/><path d="M342 306 C 380 304 402 274 402 214" fill="none" stroke="#fff" stroke-width="58" stroke-linecap="round"/><path d="M402 220 C 376 214 350 194 340 158 C 336 146 346 138 357 143 C 384 155 402 174 411 196 Z" fill="#fff"/><path d="M402 220 C 420 198 446 178 478 166 C 490 162 496 174 487 184 C 470 202 440 218 410 226 Z" fill="#fff"/><path d="M206 94.52C212.637 126.045 215.955 129.363 247.48 136C215.955 142.637 212.637 145.955 206 177.48C199.363 145.955 196.045 142.637 164.52 136C196.045 129.363 199.363 126.045 206 94.52Z" fill="#fff"/><circle cx="300" cy="112" r="7.92" fill="#fff"/></g><circle cx="164" cy="296" r="15" fill="#4d6bfe"/><path d="M121 326 Q 138 340 158 331" fill="none" stroke="#4d6bfe" stroke-width="11" stroke-linecap="round"/></g></svg></g>`).join('')}</svg>`;

  // 桌面侧栏品牌按钮：内联 SVG，保留 S3 刷新按钮的类/事件/热区
  const appSrc = readText(path.join(PLUGIN, 'src-ui', '17-app.js'));
  const css = readText(path.join(PLUGIN, 'src-ui', 'console.css'));
  const client = readText(path.join(PLUGIN, 'lib', 'client.js'));
  ok(appSrc.includes('const brandGlyph = h("svg", {') && appSrc.includes('className: "qbw-brand-glyph"') && appSrc.includes('viewBox: "52 62 468 376"'), '桌面：brandGlyph 内联 SVG（星汐鲸单色 glyph）已替换 AG 文本');
  excludes(appSrc, '}, "AG");', '桌面：品牌按钮不再写 "AG" 占位');
  ok(appSrc.includes('id: "qbw-brand-glyph-cut"') && appSrc.includes('M206 94.52') && appSrc.includes('fill: "currentColor"'), '桌面内联 SVG：同母版几何（星汽/尾鳍/掩膜镂空）');
  ok(appSrc.includes('const brandButton = h("button", {') && appSrc.includes('className: "qbw-brand-mark"') && appSrc.includes('"data-brand-refresh": "1"') && appSrc.includes('onClick: () => { void refreshGlobal(); }') && appSrc.includes('"aria-label": "重新读取配置并刷新"') && appSrc.includes('}, brandGlyph);'), '桌面品牌按钮：S3 的原生 button.qbw-brand-mark[data-brand-refresh] / 刷新事件 / aria 全部保留');
  ok(css.includes('.qbw-brand-mark{width:30px;height:30px;') && css.includes('.qbw-brand-mark .qbw-brand-glyph{display:block;width:24px;height:24px;pointer-events:none}') && css.includes('.qbw-brand-mark:hover:not(:disabled)') && css.includes('.qbw-brand-mark:focus-visible{'), '桌面 CSS：30px 热区 / 24px glyph / hover / focus-visible 保留');
  ok(client.includes('brandGlyph') && client.includes('qbw-brand-glyph') && !client.includes('}, "AG")'), 'lib/client.js（生成物）已含新内联 glyph，无旧 "AG" 按钮文本');
}

// ══ 最小 DOM（够 ui.js / chat.js / character.js / life-card.js） ═══════════════
class FakeClassList {
  constructor(node) { this.node = node; }
  _set() { return new Set(String(this.node.className || '').split(/\s+/).filter(Boolean)); }
  _save(set) { this.node.className = [...set].join(' '); }
  add(name) { const s = this._set(); s.add(String(name)); this._save(s); }
  remove(name) { const s = this._set(); s.delete(String(name)); this._save(s); }
  contains(name) { return this._set().has(String(name)); }
  toggle(name, force) { const s = this._set(); const on = force === undefined ? !s.has(name) : force === true; if (on) s.add(name); else s.delete(name); this._save(s); return on; }
}
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this.listeners = {};
    this.className = ''; this.classList = new FakeClassList(this); this._text = '';
    this.disabled = false; this.hidden = false; this.value = ''; this.checked = false; this.files = [];
    this.scrollTop = 0; this.scrollHeight = 1000; this.clientHeight = 300; this._parent = null; this.style = { setProperty: (k, v) => { this.attrs[k] = v; } };
  }
  get firstChild() { return this.children[0] || null; }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
  setAttribute(k, v) { this.attrs[String(k)] = String(v); if (k === 'id') this.attrs.id = String(v); if (k === 'disabled') this.disabled = true; if (k === 'hidden') this.hidden = true; }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); }
  append(...nodes) { for (const n of nodes) { if (n === null || n === undefined) continue; this.children.push(n); if (n instanceof FakeNode) n._parent = this; } }
  appendChild(n) { this.append(n); return n; }
  removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); if (n instanceof FakeNode) n._parent = null; return n; }
  replaceChild(next, prev) { const i = this.children.indexOf(prev); if (i >= 0) { this.children[i] = next; if (next instanceof FakeNode) next._parent = this; } return prev; }
  remove() { if (this._parent) this._parent.removeChild(this); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { const a = this.listeners[type] || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
  dispatch(type, event = {}) { for (const fn of [...(this.listeners[type] || [])]) fn({ type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...event }); }
  click() { if (this.disabled) return; this.dispatch('click'); }
  focus() { document.activeElement = this; }
  blur() { if (document.activeElement === this) document.activeElement = null; }
  select() {}
  contains(node) { let cur = node; while (cur) { if (cur === this) return true; cur = cur._parent || null; } return false; }
  _matches(selector) {
    const sel = String(selector || '').trim();
    let m;
    if ((m = /^#([\w-]+)$/.exec(sel))) return this.id === m[1];
    if ((m = /^\.([\w-]+)$/.exec(sel))) return this.classList.contains(m[1]);
    if ((m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(sel))) return m[2] === undefined ? this.hasAttribute(m[1]) : this.getAttribute(m[1]) === m[2];
    if (/^[a-zA-Z]+$/.test(sel)) return this.tagName === sel.toUpperCase();
    return false;
  }
  querySelector(selector) { return walk(this).slice(1).find((n) => n._matches(selector)) || null; }
  querySelectorAll(selector) { return walk(this).slice(1).filter((n) => n._matches(selector)); }
}
function walk(node, out = []) { if (!(node instanceof FakeNode)) return out; out.push(node); for (const c of node.children) if (c instanceof FakeNode) walk(c, out); return out; }
const byId = (root, id) => walk(root).find((n) => n.id === id) || null;
const byClass = (root, cls) => walk(root).filter((n) => n.classList.contains(cls));
const byTag = (root, tag) => walk(root).filter((n) => n.tagName === tag.toUpperCase());
const byAttr = (root, name, value) => walk(root).find((n) => (value === undefined ? n.hasAttribute(name) : n.getAttribute(name) === value)) || null;
const byText = (root, text) => byTag(root, 'button').find((n) => n.textContent.trim() === text) || null;
const docRoot = new FakeNode('document');
globalThis.document = {
  hidden: false, activeElement: null,
  createElement: (tag) => new FakeNode(tag),
  getElementById: (id) => byId(docRoot, id),
  querySelector: (sel) => docRoot.querySelector(sel),
  querySelectorAll: (sel) => docRoot.querySelectorAll(sel),
  addEventListener() {}, removeEventListener() {},
};
function mount(node) { docRoot.append(node); return node; }

// ══ B. 聊天页顶部唯一状态位（真值表 / typing 撤下 / 不重绘消息列表） ═══════════
const chatMod = await import(pathToFileURL(path.join(MOBILE, 'pages', 'chat.js')).href);
const chatSrc = readText(path.join(MOBILE, 'pages', 'chat.js'));
{
  const page = new FakeNode('section'); page.id = 'page-chat'; mount(page);
  const composer = new FakeNode('div'); composer.className = 'composer'; page.append(composer);
  const messages = new FakeNode('div'); messages.id = 'messages'; page.append(messages);
  const banner = new FakeNode('div'); banner.id = 'chat-banner'; banner.hidden = true; page.append(banner);
  const bannerText = new FakeNode('span'); bannerText.id = 'chat-banner-text'; banner.append(bannerText);
  const bannerAction = new FakeNode('button'); bannerAction.id = 'chat-banner-action'; banner.append(bannerAction);
  const input = new FakeNode('textarea'); input.id = 'composer-input'; composer.append(input);
  const count = new FakeNode('span'); count.id = 'composer-count'; composer.append(count);
  const sendBtn = new FakeNode('button'); sendBtn.id = 'send-btn'; composer.append(sendBtn);
  const status = new FakeNode('span'); status.id = 'chat-presence'; status.className = 'topbar-status is-warn'; status.setAttribute('aria-live', 'polite'); mount(status);
  const toastNode = new FakeNode('div'); toastNode.id = 'toast'; toastNode.hidden = true; mount(toastNode);
  const chat = chatMod.createChatPage({ root: page, onSend: async () => ({ ok: true }), makeClientId: () => 'cid-s10' });
  const expect = (text, kind, label) => { ok(status.textContent === text && status.className === `topbar-status is-${kind}`, `${label} → 「${text}」(${kind})`, `实际「${status.textContent}」/「${status.className}」`); };

  expect('连接中', 'warn', '初始：连接中（尚无主循环数据，连接态优先）');
  chat.setConnection('connecting', '连接中…');
  expect('连接中', 'warn', '连接中（尚无主循环数据）');
  chat.setConnection('online', '已连接');
  chat.setMainState(null);
  expect('无法确认', 'off', '在线 + mainState=null（未知）→ 中性「无法确认」');
  chat.setMainState({});
  expect('无法确认', 'off', '在线 + mainState 缺 running → 中性「无法确认」');
  chat.setMainState({ running: false, starting: false, turnActive: false });
  expect('ta 不在', 'off', '主循环关闭 → 中性「ta 不在」');
  chat.setTyping(true);
  expect('ta 不在', 'off', '主循环关闭时 SSE typing=true 不显示假输入');
  ok(chat.isTyping() === true, 'typing 原值仍记着（由主循环状态遮住）');
  chat.setMainState({ running: false, starting: true, turnActive: false });
  expect('启动中', 'warn', '主循环启动中 → 提示「启动中」');
  chat.setTyping(false);
  chat.setMainState({ running: true, starting: false, turnActive: false });
  expect('在线', 'on', '在线空闲 → 绿色「在线」');
  chat.addRecord({ id: 'rec-1', role: 'assistant', at: new Date().toISOString(), text: '在呢' });
  const beforeChildren = messages.children.slice();
  chat.setTyping(true);
  expect('ta 正在输入…', 'busy', 'typing=true（在线 + 主循环运行中）→ 蓝色「ta 正在输入…」');
  ok(chat.isTyping() === true && messages.children.length === beforeChildren.length && messages.children[0] === beforeChildren[0], 'typing 状态变化只刷新顶部标签，不重绘消息列表');
  eq(messages.querySelectorAll('.msg-typing').length, 0, '消息区没有 .msg-typing 底部行（即使 typing=true）');
  eq(messages.querySelectorAll('.typing-indicator').length, 0, '消息区没有 .typing-indicator 底部行');
  chat.setMainState({ running: true, starting: false, turnActive: true });
  expect('ta 正在输入…', 'busy', 'typing 优先于主循环 turnActive');
  chat.setPacing({ buffering: true, count: 1 });
  expect('ta 正在输入…', 'busy', 'typing 优先于缓冲等待');
  chat.setTyping(false);
  expect('ta 正在等你把话说完', 'busy', '缓冲等待（turnActive 时仍优先）→ 蓝色「ta 正在等你把话说完」');
  chat.setPacing({ buffering: false });
  expect('ta 正在思考…', 'busy', 'turnActive → 蓝色「ta 正在思考…」');
  chat.setMainState({ running: true, starting: false, turnActive: false });
  expect('在线', 'on', '思考结束 → 回到在线');
  chat.setTyping(true);
  chat.setMainState({ running: true, starting: true, turnActive: false });
  expect('启动中', 'warn', '启动中优先于 typing');
  chat.setMainState({ running: true, starting: false, turnActive: false });
  expect('ta 正在输入…', 'busy', '恢复运行后 typing 再次显示');
  chat.setConnection('offline', '连接中断，稍后重连…', '', null, '离线');
  expect('离线', 'off', '断线优先于 typing → 离线（不显示假输入/思考）');
  eq(chat.isTyping(), false, '断线立即撤下 typing');
  chat.setMainState({ running: true, starting: false, turnActive: true }); chat.setPacing({ buffering: true });
  expect('离线', 'off', '断线时即使 turnActive/buffering 也不显示思考/等待');
  chat.setConnection('online', '已连接'); chat.setPacing({ buffering: false }); chat.setMainState({ running: true, starting: false, turnActive: false });
  chat.setTyping(true); expect('ta 正在输入…', 'busy', '重连后需宿主重新推 typing 才显示（这里手动推）');
  chat.setConnection('unverified', '电脑身份校验失败，已停止连接');
  expect('待确认', 'warn', '未验证优先于 typing → 「待确认」');
  eq(chat.isTyping(), false, '未验证立即撤下 typing');
  chat.setConnection('online', '已连接');
  chat.setTyping(true); chat.setLinkDown(true);
  expect('连接中', 'warn', 'linkDown（链路断/恢复中）优先于 typing');
  eq(chat.isTyping(), false, 'linkDown 立即撤下 typing');
  chat.setLinkDown(false); chat.setMainState({ running: true, starting: false, turnActive: false });
  expect('在线', 'on', '链路恢复 + 主循环正常 → 在线');
  chat.setConnection('connecting', '正在连电脑…');
  expect('连接中', 'warn', '连接中（重连）优先');
  chat.setConnection('online', '已连接');
  chat.setResumeHint('接一下…');
  expect('接一下…', 'warn', '回前台恢复探测提示「接一下…」最优先（连接类）');
  chat.setTyping(true);
  expect('接一下…', 'warn', '恢复探测期间不显示 typing');
  chat.setResumeHint('');
  expect('ta 正在输入…', 'busy', '探测结束恢复真实 typing 状态');
  chat.setTyping(false);
  expect('在线', 'on', 'typing=false → 在线（撤下输入态）');
  chat.setTyping(true);
  chat.setRoom({ id: 'room-A' });
  expect('ta 正在输入…', 'busy', '同房间重复 setRoom 不清 typing');
  chat.setRoom({ id: 'room-B' });
  expect('在线', 'on', '切房（setRoom 换 id）立即撤下 typing');
  eq(chat.isTyping(), false, '切房后 isTyping=false');
  chat.setTyping(true); chat.reset();
  expect('在线', 'on', '重载/reset 撤下 typing');
  eq(chat.isTyping(), false, '重载后 isTyping=false');
  eq(messages.querySelectorAll('.msg-typing, .typing-indicator').length, 0, 'reset/重绘后消息区仍无 typing 行');
  // 输出层静态：单一状态节点、单一来源、无旧底部 typing 逻辑
  eq(docRoot.querySelectorAll('#chat-presence').length, 1, '整页只有一个 #chat-presence 状态节点');
  excludes(chatSrc, 'typingNode', 'chat.js 无旧 typingNode');
  excludes(chatSrc, 'msg-typing', 'chat.js 无旧 .msg-typing');
  ok(chatSrc.includes("if (typing) return { text: 'ta 正在输入…', kind: 'busy'") && chatSrc.includes("text: 'ta 正在等你把话说完'") && chatSrc.includes("text: 'ta 正在思考…'") && chatSrc.includes("text: '无法确认'") && chatSrc.includes("text: 'ta 不在'"), 'chat.js：新状态词表（ta 正在输入/等你把话说完/思考/无法确认/ta 不在）');
  ok(/if \(next === typing\) return;\s*typing = next;\s*\/\/[^\n]*\n\s*refreshStatusLabel\(\);/.test(chatSrc), 'setTyping 只 refreshStatusLabel（不 render）');
  const mCss = readText(path.join(MOBILE, 'mobile.css'));
  ok(!mCss.includes('.msg-typing') && !mCss.includes('.typing-indicator'), 'mobile.css：旧底部 typing 样式已删');
  ok(mCss.includes('.topbar-status.is-busy') && mCss.includes('max-width: 10em') && mCss.includes('text-overflow: ellipsis') && mCss.includes('min-width: 2.2em'), 'mobile.css：顶部状态单行省略 + 标题最小宽度（不撑破顶栏）');
}

// ══ C. 角色页第三按钮「状态」+ 单实例 life-card ══════════════════════════════
const charMod = await import(pathToFileURL(path.join(MOBILE, 'pages', 'character.js')).href);
const charSrc = readText(path.join(MOBILE, 'pages', 'character.js'));
const lifeSrc = readText(path.join(MOBILE, 'life-card.js'));
const appSrc = readText(path.join(MOBILE, 'app.js'));
ok(!appSrc.includes('createLifeCard') && !appSrc.includes('chat-life') && !appSrc.includes('if (action === \'life'), 'app.js：不再在聊天首屏创建/初始化 lifeCard');
ok(appSrc.includes('life: {') && appSrc.includes('characterPageRef?.life?.()?.refresh()'), 'app.js：角色页注入 life 网关，连上/回前台时按当前状态页签刷新');
ok(charSrc.includes("label: '状态'") && charSrc.includes("value: 'state'") && charSrc.includes("panel: 'char-state-panel'") && charSrc.includes("tabId: 'char-tab-state'"), 'character.js：第三页签 value=state / 文案精确「状态」');
ok(charSrc.includes("className: 'char-state-panel'") && charSrc.includes("'aria-label': 'ta 的状态（睡眠、闹铃、立刻唤醒）'") && charSrc.includes('lifeCard.setVisible(true)') && charSrc.includes('lifeCard.setVisible(false)'), 'character.js：第三面板挂 life-card，切走停/切回显示');
ok(charSrc.split('createLifeCard(').length - 1 === 1, 'character.js：createLifeCard 只有一个调用点（唯一实例）');
ok(charSrc.includes('teardownLifeCard();') && charSrc.includes('lifeCard?.destroy()'), 'character.js：换角色/关闭时销毁 life-card 与计时器');
ok(lifeSrc.includes('setVisible:') && lifeSrc.includes('stopTimers') && lifeSrc.includes('withCharacter') && lifeSrc.includes("characterId"), 'life-card.js：setVisible 启停计时器 + 每个 life.* 带 characterId');
excludes(lifeSrc, '她的状态', 'life-card.js：改动过的状态卡文案不再用泛称「她」');
excludes(lifeSrc, '叫醒她', 'life-card.js：唤醒提示改用 ta');
{
  const pageRoot = new FakeNode('section'); pageRoot.id = 'detail-body'; mount(pageRoot);
  const view = () => ({ character: { id: 'char-A', name: '小鲸', displayName: '小鲸', signature: 'hi', enabled: true }, connection: 'online', lastSpokeAt: '' });
  let ready = true;
  const lifeStates = {
    'char-A': { ok: true, state: 'sleeping', sleeping: true, alarmCount: 1, nextAlarmAt: Date.now() + 3600_000, alarms: [{ id: 'alarm-1', kind: 'once', at: Date.now() + 3600_000, label: '午睡', status: 'pending', enabled: true }] },
    'char-B': { ok: true, state: 'awake', sleeping: false, alarmCount: 0, alarms: [] },
  };
  const lifeCalls = [];
  let failNext = false;
  async function lifeRequest(payload) {
    lifeCalls.push(payload);
    await waits(2);
    if (failNext) { failNext = false; throw Object.assign(new Error('offline'), { code: 'MOBILE_OFFLINE' }); }
    if (payload.action === 'life.status') return { ...lifeStates[payload.characterId] };
    if (payload.action === 'life.wakeNow') { const st = lifeStates[payload.characterId]; st.state = 'awake'; st.sleeping = false; return { ok: true }; }
    if (payload.action === 'life.alarmAdd') { lifeStates[payload.characterId].alarms.push({ id: 'alarm-2', status: 'pending', enabled: true, ...payload.alarm }); return { ok: true }; }
    if (payload.action === 'life.alarmUpdate' || payload.action === 'life.alarmCancel') return { ok: true };
    return { ok: true };
  }
  const actions = [];
  const page = charMod.createCharacterPage({
    root: pageRoot,
    getView: view,
    onAction: async (action, payload) => {
      actions.push({ action, payload });
      if (action === 'profile.detail') return { inner: { emotions: { base: [], custom: [] }, feelings: { base: [], custom: [] } }, skills: [], memory: { counts: {}, short: [], long: [], critical: [] }, card: { groups: [] } };
      if (action === 'control.status') return { subsystems: { main: { enabled: true }, qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } } };
      return { ok: true };
    },
    confirm: async () => true,
    life: { request: lifeRequest, isReady: () => ready, toast: () => {}, pollMs: 35 },
  });
  await page.open({ characterId: 'char-A', displayName: '小鲸', connection: 'online' });
  await waits(15);
  let tabs = walk(pageRoot).filter((n) => n.getAttribute('role') === 'tab');
  eq(tabs.length, 3, '角色页实际渲染 3 个 tab 按钮');
  eq(tabs.map((b) => b.textContent.trim()).join('/'), '档案/桌宠/状态', '三个 tab 文案依次为 档案 / 桌宠 / 状态');
  eq(tabs[2].getAttribute('data-char-tab'), 'state', '第三按钮 data-char-tab=state');
  eq(tabs[1].getAttribute('aria-selected'), 'false', '默认停在档案（桌宠未选中）');
  ok(!byId(pageRoot, 'char-state-panel') && lifeCalls.length === 0 && page.life() === null, '未进入状态页签前不创建 life-card、不发 life.* 请求');

  // 点第三个按钮 → 切到状态面板，真数据上屏
  tabs[2].click(); await waits(20);
  eq(page.activeTab(), 'state', '点击第三按钮 → activeTab=state');
  eq(byAttr(pageRoot, 'role', 'tab').getAttribute('aria-selected'), 'false', '切到状态后档案按钮 aria-selected=false');
  ok(walk(pageRoot).filter((n) => n.getAttribute('role') === 'tab').find((b) => b.getAttribute('data-char-tab') === 'state').getAttribute('aria-selected') === 'true', '状态按钮 aria-selected=true');
  const statePanel = byId(pageRoot, 'char-state-panel');
  ok(Boolean(statePanel) && statePanel.getAttribute('role') === 'tabpanel' && statePanel.getAttribute('aria-labelledby') === 'char-tab-state', '第三面板 #char-state-panel role=tabpanel + aria-labelledby=char-tab-state');
  const lifeRoot = byId(statePanel, 'char-life-card');
  ok(Boolean(lifeRoot) && lifeRoot.classList.contains('life-card') && lifeRoot.textContent.includes('正在睡') && /还有 \d{1,2}:\d{2}(:\d{2})?/.test(lifeRoot.textContent), '状态面板内渲染整张 life-card：睡眠态 + 倒计时');
  ok(lifeRoot.textContent.includes('闹铃 1') && lifeRoot.textContent.includes('下次 ') && byId(lifeRoot, 'life-wake')?.textContent.includes('立刻唤醒') && Boolean(byId(lifeRoot, 'life-refresh')), 'life-card：闹铃数/下次/立刻唤醒/刷新按钮都在');
  eq(lifeCalls.filter((c) => c.action === 'life.status').length, 1, '进入状态页签发一次 life.status');
  ok(lifeCalls.every((c) => c.characterId === 'char-A'), '所有 life.* 请求带当前角色 characterId=char-A');
  const lifeInstance = page.life();
  ok(Boolean(lifeInstance) && lifeInstance.isVisible() === true && lifeInstance.hasTimers() === true, 'lifeCard 单实例可见且计时器已启动');
  eq(walk(pageRoot).filter((n) => n.id === 'char-life-card').length, 1, '页面里只有一张 life-card');

  // 切回档案：面板摘掉、停表、实例保留不重建
  walk(pageRoot).filter((n) => n.getAttribute('role') === 'tab').find((b) => b.getAttribute('data-char-tab') === 'profile').click();
  await waits(10);
  eq(page.activeTab(), 'profile', '点档案 → 回 profile');
  ok(!byId(pageRoot, 'char-state-panel') && !byId(pageRoot, 'char-life-card'), '切回档案后状态面板/life-card 不残留在页面');
  ok(byId(pageRoot, 'char-profile-panel') && walk(pageRoot).some((n) => n.getAttribute('data-char-block')), '档案页签原有内容仍正常');
  ok(page.life() === lifeInstance && lifeInstance.isVisible() === false && lifeInstance.hasTimers() === false, '切走后同一实例停表隐藏（不销毁、不重复创建）');
  const callsWhileHidden = lifeCalls.length; lifeInstance.refresh(); await waits(20);
  eq(lifeCalls.length, callsWhileHidden, '离开状态页签后计时器停、refresh 也不再发 life.status（无后台轮询）');
  // 切回状态：同一实例重启计时器 + 立刻刷新真实数据，不重复实例
  walk(pageRoot).filter((n) => n.getAttribute('role') === 'tab').find((b) => b.getAttribute('data-char-tab') === 'state').click();
  await waits(20);
  ok(page.life() === lifeInstance && lifeInstance.isVisible() === true && lifeInstance.hasTimers() === true, '切回状态：同一实例恢复计时器（无第二个实例）');
  ok(lifeCalls.filter((c) => c.action === 'life.status').length >= 2 && lifeCalls.every((c) => c.characterId === 'char-A'), '切回状态立即再拉一次 life.status（当前角色）');
  eq(walk(pageRoot).filter((n) => n.id === 'char-life-card').length, 1, '切回状态仍只有一张 life-card');
  eq(walk(pageRoot).filter((n) => n.id === 'char-state-panel').length, 1, '切回状态只有一个 char-state-panel');

  // 闹铃表单：后台轮询不重建（保焦点/草稿）；失焦后重建仍保留状态
  let panelNow = byId(pageRoot, 'char-state-panel');
  byId(panelNow, 'life-alarms-toggle').click(); await waits(5);
  ok(panelNow.textContent.includes('新增闹铃') && panelNow.textContent.includes('午睡') && panelNow.querySelectorAll('[data-alarm-id]').length === 1, '闹铃列表 + 新增表单打开');
  const labelInput = walk(panelNow).find((n) => n.getAttribute('aria-label') === '闹铃备注');
  labelInput.focus(); labelInput.value = '喝水'; labelInput.dispatch('input');
  const formBefore = panelNow.querySelector('[data-life-alarm-form]');
  // 轮询路径与 refresh 同一个 load()：手工触发一次“后台轮询”验证焦点保护（不依赖真实 8s 定时器）。
  const callsBeforePoll = lifeCalls.length; lifeInstance.refresh(); await waits(20);
  ok(lifeCalls.length > callsBeforePoll, '表单聚焦期间后台轮询仍会发 life.status（验证轮询请求确实在跑）');
  ok(panelNow.querySelector('[data-life-alarm-form]') === formBefore && walk(panelNow).find((n) => n.getAttribute('aria-label') === '闹铃备注') === labelInput, '闹铃表单聚焦时后台轮询不重建 DOM（节点同一、焦点与草稿不丢）');
  document.activeElement = null; lifeInstance.refresh(); await waits(20);
  const labelAfter = walk(panelNow).find((n) => n.getAttribute('aria-label') === '闹铃备注');
  ok(Boolean(labelAfter) && labelAfter !== labelInput && labelAfter.value === '喝水', '失焦后的后台刷新会重建表单但保留草稿（label=喝水）');
  // 新增（带 characterId）
  const atInput = walk(panelNow).find((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'datetime-local');
  atInput.value = '2030-01-02T03:04'; atInput.dispatch('input');
  byId(panelNow, 'life-alarm-save').click(); await waits(25);
  const addCall = lifeCalls.find((c) => c.action === 'life.alarmAdd');
  ok(Boolean(addCall) && addCall.characterId === 'char-A' && addCall.alarm.label === '喝水' && addCall.alarm.kind === 'once', '新增闹铃走 life.alarmAdd，带 characterId + 本地时间→epoch + 备注');
  // 改
  byText(panelNow, '改').click(); await waits(3);
  ok(panelNow.textContent.includes('改闹铃') && panelNow.textContent.includes('保存修改'), '点「改」进入编辑');
  const kindSel = walk(panelNow).find((n) => n.getAttribute('aria-label') === '闹铃类型'); kindSel.value = 'daily'; kindSel.dispatch('change'); await waits(3);
  ok(Boolean(walk(panelNow).find((n) => n.getAttribute('aria-label') === '每日闹铃时间')) && panelNow.textContent.includes('新增闹铃') === false, '切每日 → 显示 time 输入（编辑态表单标题保持「改闹铃」）');
  // 取消（列表行内「取消」）
  const row = walk(panelNow).find((n) => n.getAttribute('data-alarm-id') === 'alarm-1');
  const cancelBtn = row ? byTag(row, 'button').find((b) => b.textContent.trim() === '取消') : null;
  ok(Boolean(cancelBtn), '闹铃列表行有「取消」按钮');
  if (cancelBtn) { cancelBtn.click(); await waits(25); }
  ok(lifeCalls.some((c) => c.action === 'life.alarmCancel' && c.characterId === 'char-A' && c.alarmId === 'alarm-1'), '取消闹铃走 life.alarmCancel，带 characterId + alarmId');

  // 离线/错误降级 + 重试，不挡其它页签
  panelNow = byId(pageRoot, 'char-state-panel');
  ready = false; lifeInstance.refresh(); await waits(15);
  ok(panelNow.textContent.includes('离线') && panelNow.textContent.includes('不影响聊天') && !byId(panelNow, 'life-retry'), '离线：状态卡只显示「离线」+ 不影响其它页签（不给重试按钮，因为未连电脑）');
  ready = true; failNext = true; lifeInstance.refresh(); await waits(20);
  ok(panelNow.textContent.includes('离线') && panelNow.textContent.includes('不影响聊天') && Boolean(byId(panelNow, 'life-retry')), '错误降级：读不到时显示离线/可读提示 + 重试按钮');
  byId(panelNow, 'life-retry').click(); await waits(25);
  ok(panelNow.textContent.includes('正在睡') || panelNow.textContent.includes('醒着') || panelNow.querySelector('#life-count'), '点重试后恢复真实生命状态');
  // 切到档案/回状态不残留/不重复
  walk(pageRoot).filter((n) => n.getAttribute('role') === 'tab').find((b) => b.getAttribute('data-char-tab') === 'profile').click(); await waits(15);
  ok(page.activeTab() === 'profile' && Boolean(byId(pageRoot, 'char-profile-panel')) && !byId(pageRoot, 'char-state-panel'), '离线/错误不影响切回档案页签');

  // 离开角色页：销毁计时器；换角色重开是全新实例，请求/显示都按新角色
  page.close(); await waits(10);
  ok(page.life() === null && lifeInstance.isVisible() === false && lifeInstance.hasTimers() === false, 'close()：lifeCard 销毁（不可见 + 计时器清空），引用归零');
  const callsAfterClose = lifeCalls.length; await waits(80);
  eq(lifeCalls.length, callsAfterClose, '离开角色页后没有任何后台 life.status 轮询');
  await page.open({ characterId: 'char-B', displayName: '小鲸B', connection: 'online' }); await waits(15);
  eq(page.activeTab(), 'profile', '重新打开（新角色）默认停在档案');
  walk(pageRoot).filter((n) => n.getAttribute('role') === 'tab').find((b) => b.getAttribute('data-char-tab') === 'state').click(); await waits(25);
  const lifeB = page.life();
  ok(Boolean(lifeB) && lifeB !== lifeInstance, '换角色重开：lifeCard 是全新实例（旧实例已销毁）');
  const lastStatus = lifeCalls.filter((c) => c.action === 'life.status').pop();
  eq(lastStatus.characterId, 'char-B', '新角色进入状态页签：life.status 带 characterId=char-B');
  const panelB = byId(pageRoot, 'char-state-panel');
  ok(panelB.textContent.includes('醒着') && !panelB.textContent.includes('午睡'), '新角色状态面板显示自己的数据（醒着、无旧角色闹铃残留）');
  page.close();
}

// ══ D. 交接信息（S12/S13 可读） ═════════════════════════════════════════════
{
  const css = readText(path.join(MOBILE, 'mobile.css'));
  ok(css.includes('.char-tabs {') && css.includes('grid-template-columns: repeat(3, minmax(0, 1fr))') && css.includes('.char-state-panel > .life-card'), 'mobile.css：角色页 tabs 三等分 + 状态面板内 life-card 去重边距');
  ok(css.includes('.seg-btn {') && css.includes('min-height: 44px'), 'mobile.css：复用原 seg-btn 样式（44px 触摸目标）');
}

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s10-mobile-brand：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) { console.error(failures.map((f) => `  - ${f}`).join('\n')); process.exit(1); }
process.exit(0);
