#!/usr/bin/env node
/**
 * P49-R6：B站「看视频」三卡 + 观看历史详情抽屉 + 本地视频上传/回收站的**静态结构门禁**。
 *
 * 只钉结构 / 文案 / 配置，不钉像素（像素在 `_work/P49/ui-r6|r7` 的无头截图里量）：
 *   - 对称三卡与现有行同 class（qbw-bili-row），顺序 分镜与放大 → 档位与预算 → 本地视频；
 *   - 抽屉：Esc/遮罩/关闭、锁背景滚动、焦点回原行、分镜图/字幕条页签、清单全文、过期文案；
 *   - 上传：文件控件/白名单/500MB 预检/x-filename/进度/删除到回收站/撤回；
 *   - 设置：watch.hd/budget/maxCells 只写在 05-schema，中文标签 + 范围；
 *   - CSS：qbw-p49-* 只用 token（不写死 hex）、没有 height:100%、1100 下三卡 1 列、抽屉 460px。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const UI = 'plugins/dsh-genzai-sim-agi/src-ui/';
const SRC = 'plugins/dsh-genzai-sim-agi/scripts/';

const bili = read(UI + '10-bili.js');
const runtime = read(UI + '02-runtime.js');
const schema = read(UI + '05-schema.js');
const css = read(UI + 'console.css');
const renderTest = read(SRC + 'test-ui-render.mjs');
const contractTest = read(SRC + 'test-client-contract.mjs');
const mediaRoute = read(UI + '../lib/routes/bili-media.js');
const mediaService = read(UI + '../lib/bili-media-service.js');
const apiRoutes = read(UI + '../lib/routes/api.js');

const ok = (cond, msg) => assert.ok(cond, msg);

// ── 1. 三卡结构 ──────────────────────────────────────────────────────────────
for (const fn of ['BiliStoryboardCard', 'BiliWatchSettingsCard', 'BiliLocalVideosCard']) {
  ok(bili.includes(`function ${fn}`), `缺少看视频卡片组件：${fn}`);
}
ok(/h\("div", \{ className: "qbw-bili-row qbw-p49-row" \}/.test(bili), '看视频三卡没有复用行网格（同宽/同间距）');
ok(/h\(BiliStoryboardCard[\s\S]{0,200}h\(BiliWatchSettingsCard[\s\S]{0,200}h\(BiliLocalVideosCard/.test(bili),
  '看视频三卡顺序应为 分镜与放大 → 档位与预算 → 本地视频');
for (const title of ['分镜与放大', '档位与预算', '本地视频']) ok(bili.includes(`"${title}"`), `缺少卡片标题：${title}`);
ok(bili.includes('最近一次分镜') && bili.includes('打开最近一次详情'), '分镜卡缺最近摘要/详情入口');
ok(bili.includes('--at 03:29') && bili.includes('--cell 5') && bili.includes('--hd'), '分镜卡缺 --at/--cell/--hd 用法');
ok(bili.includes('清理扫描缓存') && bili.includes('保留 7 天'), '档位与预算卡缺缓存清理/保留期');
ok(bili.includes('data/videos') && bili.includes('删除进回收站'), '本地视频卡缺目录/回收站说明');
ok(bili.includes('还没有本地视频'), '本地视频卡缺空态');
ok(/withWatch \? h\("div", \{ className: "qbw-category-title"[^\n]*"看视频"/.test(bili), '看视频分区标题缺失');

// ── 2. 观看历史详情抽屉 ──────────────────────────────────────────────────────
ok(bili.includes('function WatchDetailDrawer'), '缺少抽屉组件');
ok(bili.includes('className: "qbw-p49-drawer-backdrop"') && bili.includes('className: "qbw-p49-drawer"'), '抽屉缺遮罩/面板 class');
ok(bili.includes('event.key === "Escape"'), '抽屉没有 Esc 关闭');
ok(bili.includes('event.target === event.currentTarget') && bili.includes('onClose?.()'), '抽屉没有遮罩点击关闭');
ok(bili.includes('document.body.style.overflow = "hidden"') && bili.includes('document.body.style.overflow = previous'), '抽屉没有锁/还原背景滚动');
ok(bili.includes('detailReturnRef.current?.focus'), '抽屉关闭后焦点没有回到原行');
ok(bili.includes('event.key !== "Tab"') && bili.includes('focusable'), '抽屉没有 Tab 焦点圈');
ok(bili.includes('分镜图') && bili.includes('字幕条'), '抽屉缺「分镜图/字幕条」页签');
ok(bili.includes('图已过期（缓存 7 天）'), '抽屉缺过期图文案');
ok(bili.includes('清单全文') && bili.includes('她当时的操作'), '抽屉缺清单全文/她当时的操作');
ok(bili.includes('在 B站 打开'), '抽屉缺「在 B站 打开」');
ok(bili.includes('api(`/bili/media?path=${encodeURIComponent(indexPath)}`, { text: true })'), '抽屉没有用 /bili/media 读清单文本');
ok(bili.includes('mediaSrc(imagePath)') && bili.includes('loading: "lazy"'), '抽屉图片没有懒加载走 /bili/media');
ok(bili.includes('className: "qbw-wh-row"') && bili.includes('onOpenDetail'), '观看历史行没有点开抽屉');
ok(bili.includes('qbw-wh-row') && bili.includes('tabIndex: 0'), '观看历史行没有键盘入口');

// ── 3. 上传 / 删除 / 撤回 ────────────────────────────────────────────────────
ok(bili.includes('type: "file"') && bili.includes('accept: ".mp4,.mkv,.webm,.mov,.avi,.flv"'), '上传控件缺文件选择/白名单');
ok(bili.includes('500 * 1024 * 1024'), '前端缺 500MB 预检查');
ok(runtime.includes('function apiUpload') && runtime.includes('XMLHttpRequest'), 'apiUpload 没有用 XHR 拿上传进度');
ok(bili.includes('"x-filename": encodeURIComponent(name)'), '上传没有带 x-filename');
ok(bili.includes('onProgress: ({ pct }) => setUpload({ name, pct })'), '上传没有进度回调');
ok(bili.includes('busy === "bili-upload" ? "上传中…"'), '上传没有禁用/进度文案');
ok(bili.includes('api("/bili/videos/delete"'), '删除没有调专用接口');
ok(bili.includes('api("/bili/videos/restore"'), '撤回没有调专用接口');
ok(bili.includes('qbw-p49-undo') && bili.includes('撤回中…'), '回收站撤回条缺失');
ok(bili.includes('api("/bili/cache"'), '缓存占用没有走 /bili/cache');
ok(bili.includes('body: { action: "clear-scan" }'), '清理缓存没有限定 clear-scan');

// ── 4. 参数元数据只写 05-schema ──────────────────────────────────────────────
for (const [watchPath, label] of [['watch.hd', '高清分镜（--hd）'], ['watch.budget', '图片预算（字节）'], ['watch.maxCells', '格子数上限']]) {
  ok(schema.includes(`F("${watchPath}", "${label}"`), `BILI_FIELDS 缺少 ${watchPath} 或中文标签`);
}
ok(/F\("watch.budget",[^)]*min: 0, max: 1400000/.test(schema), 'watch.budget 缺 0–1.4M 范围');
ok(/F\("watch.maxCells",[^)]*min: 0, max: 24/.test(schema), 'watch.maxCells 缺 0–24 范围');
ok(schema.includes('"看视频 v3"') && schema.includes('"看视频 v3", "bilibili 视频缓存"'), 'BILI_ADV_CATEGORIES 没有挂看视频组');
ok(bili.includes('BILI_FIELDS.find((group) => group.group === "看视频 v3")'), '看视频卡没有从 BILI_FIELDS 取字段元数据');
ok(!/F\("watch\./.test(bili), '页面里又写了一份 watch.* 元数据（应只在 05-schema）');

// ── 5. 路由安全（静态钉住实现点）────────────────────────────────────────────
for (const suffix of ["exact('bili/media'", "exact('bili/videos'", "exact('bili/videos/delete'", "exact('bili/videos/restore'", "exact('bili/cache'"]) {
  ok(apiRoutes.includes(suffix), `路由表缺少 ${suffix}`);
}
ok(mediaService.includes('realpathSync') && mediaService.includes('isInside('), '媒体服务缺 realpath 根守门');
ok(mediaService.includes('MEDIA_EXTENSIONS') && mediaService.includes("'.jpg', '.png', '.txt', '.json'"), '媒体扩展名白名单不完整');
ok(mediaService.includes('MEDIA_MAX_BYTES = 8 * 1024 * 1024'), '媒体 8MB 上限缺失');
ok(mediaService.includes('UPLOAD_MAX_BYTES = 500 * 1024 * 1024'), '上传 500MB 上限缺失');
ok(mediaService.includes("'.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv'"), '上传白名单不完整');
ok(mediaService.includes('segments.includes(\'..\')'), '媒体/撤回没有拒绝 .. 段');
ok(mediaService.includes(".trash") && mediaService.includes('uniqueName(trashDir, fileName)'), '删除没有进 .trash（或没防重名）');
ok(mediaRoute.includes("'Cache-Control': 'no-store'") && mediaRoute.includes("'X-Content-Type-Options': 'nosniff'"), '媒体响应头缺 no-store/nosniff');
ok(mediaRoute.includes('content-length') && mediaRoute.includes('BILI_UPLOAD_TOO_LARGE'), '上传路由没有 content-length 预检');

// ── 6. CSS 卫生 ─────────────────────────────────────────────────────────────
const p49Rules = css.split('\n').filter((line) => line.includes('qbw-p49-') && line.includes('{'));
ok(p49Rules.length > 30, `P49 CSS 块数量异常：${p49Rules.length}`);
for (const line of p49Rules) {
  ok(!line.includes('height:100%'), `P49 网格子卡禁止 height:100%：${line.trim().slice(0, 90)}`);
  ok(!/#[0-9a-fA-F]{3,8}\b/.test(line), `P49 CSS 写死了 hex 颜色：${line.trim().slice(0, 90)}`);
}
ok(css.includes('.qbw-v3 .qbw-p49-card') && css.includes('.qbw-v3 .qbw-p49-video-list'), 'P49 卡片/列表 CSS 缺失');
ok(css.includes('grid-template-columns:repeat(2,minmax(0,1fr))'), '三卡内部没有两列等宽');
ok(/@media\(max-width:1100px\)\{[\s\S]{0,200}\.qbw-p49-drawer\{width:100%\}/.test(css), '1100 下抽屉没有占满宽');
ok(css.includes('width:min(460px,100vw)'), '抽屉宽度不是 420–480px 档（460）');
ok(css.includes('top:57px') && css.includes('bottom:var(--qbw-p49-savebar,0px)'), '抽屉 top/bottom（含保存条留白）不对');
ok(css.includes('.qbw-v3 .qbw-p49-mini-grid') && css.includes('.qbw-v3 .qbw-p49-undo'), 'P49 小网格/撤回条 CSS 缺失');
// 现有行在 1100 下 1 列；P49 复用同一行 class，不复制媒体查询。
ok(/@media\(max-width:1100px\)\{\.qbw-v3 \.qbw-bili-top,\.qbw-v3 \.qbw-bili-row\{grid-template-columns:minmax\(0,1fr\)\}\}/.test(css),
  '现有 B站 行 1100 下 1 列的规则不能丢');

// ── 7. 现有两条 UI 门禁已同步 ───────────────────────────────────────────────
for (const needle of ['分镜与放大', '档位与预算', '本地视频', '清理扫描缓存']) {
  ok(renderTest.includes(needle), `test-ui-render 缺少新结构断言：${needle}`);
}
for (const needle of ['WatchDetailDrawer', 'qbw-p49-row', '/bili/videos/restore', 'watch.hd']) {
  ok(contractTest.includes(needle), `test-client-contract 缺少新结构断言：${needle}`);
}

console.log(`✓ test-p49-ui（3 卡 / 抽屉 / 上传撤回 / 3 个 watch 参数 / ${p49Rules.length} 条 P49 CSS）`);
