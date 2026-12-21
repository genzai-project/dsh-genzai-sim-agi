// P72-S8：把 S7 手机桌宠运行时（纯 ESM，无第三方依赖）原样复制进 APK assets/overlay/，
// 供悬浮 WebView 经 shouldInterceptRequest 同源加载；不改源文件、不下载任何依赖。
//
// 用法（仓库根目录）：
//   node scripts/build-android-overlay-assets.mjs           # 复制/同步
//   node scripts/build-android-overlay-assets.mjs --check   # 只核对打包副本与 mobile/ 源逐字节一致（CI/门禁）
//
// 手写文件（index.html/overlay.css/overlay-core.js/overlay.js）只存在 assets/overlay/，不属于复制清单。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const DEST = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'overlay');

/** 复制清单：S7 素材缓存/校验 + 动作图内核/本地引擎 + 播放器 + ui 小工具（见各文件头 @deps）。 */
export const OVERLAY_VENDOR_FILES = Object.freeze([
  'playback-tempo.js',
  'pet-tempo.js',
  'pet-cache.js',
  'pet-sync.js',
  'pet-asset-loader.js',
  'motion-graph.js',
  'pet-motion.js',
  'pet-player.js',
  'ui.js',
]);

/** 手写悬浮页文件（必须存在，不参与复制）。 */
export const OVERLAY_HAND_FILES = Object.freeze([
  'index.html',
  'overlay.css',
  'overlay-core.js',
  'overlay.js',
]);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function checkOverlayAssets() {
  const issues = [];
  for (const name of OVERLAY_HAND_FILES) {
    if (!fs.existsSync(path.join(DEST, name))) issues.push(`缺少手写悬浮页文件：${name}`);
  }
  for (const name of OVERLAY_VENDOR_FILES) {
    const src = path.join(MOBILE, name);
    const dst = path.join(DEST, name);
    if (!fs.existsSync(src)) { issues.push(`缺少源模块：mobile/${name}`); continue; }
    if (!fs.existsSync(dst)) { issues.push(`缺少打包副本：assets/overlay/${name}`); continue; }
    if (sha256(fs.readFileSync(src)) !== sha256(fs.readFileSync(dst))) {
      issues.push(`打包副本与 mobile/${name} 不一致（跑 node scripts/build-android-overlay-assets.mjs 同步）`);
    }
  }
  return issues;
}

function vendorDoc() {
  const lines = [
    '# 悬浮页打包副本（P72-S8）',
    '',
    '本目录里以下文件是 `plugins/dsh-genzai-sim-agi/mobile/` 的**逐字节副本**（由 `node scripts/build-android-overlay-assets.mjs` 生成，勿手改）：',
    '',
  ];
  for (const name of OVERLAY_VENDOR_FILES) {
    const file = path.join(MOBILE, name);
    const hash = fs.existsSync(file) ? sha256(fs.readFileSync(file)) : '(missing)';
    lines.push(`- \`${name}\` ← \`plugins/dsh-genzai-sim-agi/mobile/${name}\` · sha256 \`${hash}\``);
  }
  lines.push(
    '',
    '手写文件：`index.html`、`overlay.css`、`overlay-core.js`、`overlay.js`。',
    '悬浮页只读共享 IndexedDB `genzai-mobile-pet` 的已校验素材，离线本地动；不加载聊天/配对/同步模块、不发网络请求、不拿密钥。',
    '门禁：`node scripts/build-android-overlay-assets.mjs --check` 与 `node scripts/test-android-overlay.mjs`。',
    '',
  );
  return lines.join('\n');
}

function main() {
  const check = process.argv.includes('--check');
  fs.mkdirSync(DEST, { recursive: true });
  const changed = [];
  for (const name of OVERLAY_VENDOR_FILES) {
    const src = path.join(MOBILE, name);
    if (!fs.existsSync(src)) {
      console.error(`❌ 找不到 mobile/${name}`);
      process.exit(1);
    }
    const dst = path.join(DEST, name);
    const srcBuf = fs.readFileSync(src);
    const same = fs.existsSync(dst) && sha256(fs.readFileSync(dst)) === sha256(srcBuf);
    if (check) continue;
    if (!same) { fs.writeFileSync(dst, srcBuf); changed.push(name); }
  }
  const docPath = path.join(DEST, 'VENDORED.md');
  if (!check && (!fs.existsSync(docPath) || fs.readFileSync(docPath, 'utf8') !== vendorDoc())) fs.writeFileSync(docPath, vendorDoc());
  if (check) {
    const issues = checkOverlayAssets();
    if (fs.existsSync(docPath) && fs.readFileSync(docPath, 'utf8') !== vendorDoc()) {
      issues.push('VENDORED.md 与当前源哈希不一致（重跑同步脚本）');
    }
    if (issues.length) {
      for (const issue of issues) console.error(`❌ ${issue}`);
      console.log(`overlay assets --check: FAIL（${issues.length} 项）`);
      process.exit(1);
    }
    console.log(`overlay assets --check: OK（手写 ${OVERLAY_HAND_FILES.length} 个 + 打包副本 ${OVERLAY_VENDOR_FILES.length} 个与 mobile/ 逐字节一致）`);
    return;
  }
  console.log(`overlay assets 同步完成：更新 ${changed.length} 个打包副本（${changed.join(', ') || '无变化'}）→ android/app/src/main/assets/overlay/`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
