// P57-R9–R11：手机 PWA「她的房间」静态门禁（IA / 无内联 / 资源 / JS 语法 / import map / CSS / CSP / 文案）。
//
// 证明什么：
//   · PWA 文件齐全，index 只有「带 nonce 的内联 import map」这一处内联脚本；
//   · import map 与 vendor/noble/importmap.json 一致，模块入口只有 /m/app.js；
//   · 没有内联事件/style、没有 localStorage/sessionStorage、没有 crypto.subtle、没有外部 URL；
//   · 首屏角色列表（私聊/群聊留位）→ 私聊 → 作品 / 我的 + 工具抽屉；底部三入口 chat/works/me；
//   · 我的设备、她的房间、在家/出门、无「成员/群成员」，作品媒体只走 worksId；
//   · manifest/icon/CSS 断点/安全区/44px 点击区/深浅/三档字号；CSP 非 unsafe-inline、media-src 只放 blob。
// 不证明什么：真机/真浏览器渲染（由 mobile-ui-shot.mjs 与 R18 真机签收）。
//
// 运行：node scripts/test-mobile-ui.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MOBILE_CSP, MOBILE_CSP_NONCE, CSP_NONCE_PLACEHOLDER, cspForNonce,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import { MESSAGE_MAX_CHARS } from '../plugins/dsh-genzai-sim-agi/mobile/client-core.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const MOBILE = path.join(PLUGIN, 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');
const exists = (name) => fs.existsSync(path.join(MOBILE, name));

const FILES = [
  'index.html', 'app.js', 'components.js', 'theme.js', 'ui.js', 'switch.js',
  'order.js', 'owner.js', 'sort.js', 'scan.js', 'group-create.js', 'me-data.js',
  'time-divider.js', 'pages/rooms.js', 'pages/chat.js', 'pages/group.js', 'pages/works.js',
  'pages/profile.js', 'pages/me.js', 'pages/detail.js', 'pages/appearance.js',
  'pages/group-settings.js', 'pages/character.js', 'client-core.js', 'db.js', 'boot-guard.js', 'boot-loader.js', 'mobile.css', 'manifest.webmanifest', 'icon.svg',
  // P71-S11 → P72-S7：手机桌宠（角色页「桌宠」子页签；pet-sync.js 含 crypto.subtle + @noble 兜底，不在下方「不用 crypto.subtle」检查名单里）
  'pet-sync.js', 'pet-room.js', 'pet-cache.js', 'pet-motion.js', 'pet-player.js', 'pet-asset-loader.js', 'pet-native-bridge.js',
  'pages/character-pet.js',
];
for (const name of FILES) ok(exists(name), `PWA 文件存在：${name}`);
ok(!exists('room-pet.js'), 'S7：聊天页旧舞台 room-pet.js 已删除');
ok(!exists('placeholder.js'), '占位 placeholder.js 已移除');

const index = read('index.html');
const app = read('app.js');
const components = read('components.js');
const ui = read('ui.js');
const chat = read('pages/chat.js');
const switchJs = read('switch.js');
const rooms = read('pages/rooms.js');
const group = read('pages/group.js');
const works = read('pages/works.js');
const core = read('client-core.js');
const db = read('db.js');
const css = read('mobile.css');
const manifestText = read('manifest.webmanifest');
const icon = read('icon.svg');
const pagesJs = ['pages/me.js', 'pages/detail.js', 'pages/appearance.js'].map((name) => read(name));
const themeJs = read('theme.js');
const orderJs = read('order.js');
const ownerJs = read('owner.js');
const sortJs = read('sort.js');
const scanJs = read('scan.js');
const groupCreateJs = read('group-create.js');
const meDataJs = read('me-data.js');
const timeDividerJs = read('time-divider.js');
const groupSettingsJs = read('pages/group-settings.js');
// P65-R14：角色页（六维/内心/技巧/三类记忆 + 五个开关）。
const characterJs = read('pages/character.js');
const jsFiles = ['app.js', 'components.js', 'theme.js', 'ui.js', 'order.js', 'owner.js', 'sort.js', 'scan.js',
  'group-create.js', 'me-data.js', 'time-divider.js',
  'pages/chat.js', 'pages/rooms.js', 'pages/group.js', 'pages/works.js',
  'pages/profile.js', 'pages/me.js', 'pages/detail.js', 'pages/appearance.js',
  'pages/group-settings.js', 'pages/character.js', 'switch.js', 'client-core.js', 'db.js'];
jsFiles.push('pet-room.js', 'pet-cache.js', 'pet-motion.js', 'pet-player.js', 'pet-asset-loader.js', 'pet-native-bridge.js', 'pages/character-pet.js');
const allPwa = [index, app, components, themeJs, orderJs, ownerJs, sortJs, scanJs, groupCreateJs, meDataJs,
  timeDividerJs, groupSettingsJs, characterJs, ...pagesJs, ui, chat, switchJs, rooms, group, works, core, db, css,
  manifestText, icon, read('pet-room.js'), read('pet-cache.js'), read('pet-motion.js'), read('pet-player.js'),
  read('pet-asset-loader.js'), read('pet-native-bridge.js'), read('pages/character-pet.js')].join('\n');

// ── index.html ────────────────────────────────────────────────────────────
ok(/^<!doctype html>/i.test(index.trim()), 'index 有 doctype');
ok(index.includes('<html lang="zh-CN">'), 'index 语言 zh-CN');
ok(index.includes('name="viewport"') && index.includes('width=device-width') && index.includes('viewport-fit=cover'), 'viewport 含设备宽度 + 安全区');
ok(index.includes('name="color-scheme" content="light dark"'), '声明浅/深色');
  ok(index.includes('rel="manifest" href="/m/manifest.webmanifest?v=__ASSET_VERSION__"'), 'manifest 链接（带版本占位，P77-FIX2）');
ok(index.includes('rel="icon" href="/m/icon.svg?v=__ASSET_VERSION__"'), 'icon 链接（带版本占位，P77-FIX2）');
ok(index.includes('href="/m/mobile.css"'), '样式表链接');
ok(!index.includes('<style'), 'index 无内联 <style>');

const importBlock = index.match(/<script type="importmap" nonce="__CSP_NONCE__">([\s\S]*?)<\/script>/);
ok(Boolean(importBlock), 'import map 带 nonce 占位符');
const importMap = JSON.parse(importBlock[1]);
const vendorMap = JSON.parse(fs.readFileSync(path.join(MOBILE, 'vendor', 'noble', 'importmap.json'), 'utf8'));
eq(JSON.stringify(importMap), JSON.stringify(vendorMap), 'import map 与 vendor/noble/importmap.json 一致');
for (const prefix of ['@noble/post-quantum/', '@noble/curves/', '@noble/hashes/', '@noble/ciphers/']) {
  ok(importMap.imports[prefix] === `/m/vendor/noble/${prefix.slice(7)}`, `import map 前缀 ${prefix}`);
}
const withoutImportMap = index.replace(importBlock[0], '');
const withoutScripts = withoutImportMap
  .replace('<script src="/m/boot-loader.js" defer></script>', '')
  .replace('<script src="/m/boot-guard.js" defer></script>', '');
ok(!/<script\b/i.test(withoutScripts), '除 import map、模块入口和启动兜底外没有内联脚本');
// P65-R18-fix20/24：外部启动兜底 boot-guard.js + 带重试的模块入口 boot-loader.js。
eq((index.match(/<script\b/g) || []).length, 3, 'index 只有 importmap + 模块入口 + 启动兜底三处 script');
ok(index.includes('<script src="/m/boot-loader.js" defer></script>'), '模块入口是 /m/boot-loader.js（带重试）');
ok(read('boot-loader.js').includes("import('/m/app.js')"), 'boot-loader 动态 import /m/app.js');
ok(!/\son[a-z]+\s*=/i.test(index), 'index 无内联事件处理器');
ok(!/\sstyle\s*=/i.test(index), 'index 无内联 style');
ok(!/https?:\/\//i.test(index), 'index 无外部 URL');
ok(!/localStorage|sessionStorage/i.test(index), 'index 不用同步本地存储');

for (const id of [
  'screen-boot', 'screen-pair', 'screen-revoked', 'screen-shell', 'pair-code', 'pair-guide',
  'topbar-list', 'topbar-chat', 'chat-back', 'chat-title', 'chat-presence',
  'owner-open', 'owner-avatar', 'owner-name', 'scan-open', 'group-create-open',
  'page-rooms', 'room-list', 'rooms-count',
  'page-chat', 'messages', 'chat-banner', 'chat-banner-text', 'chat-banner-action',
  'composer-input', 'send-btn', 'composer-count', 'image-preview', 'image-input',
  'page-works', 'works-tabs', 'works-tab-image', 'works-tab-video', 'works-tab-music',
  'works-grid', 'works-empty', 'works-status', 'works-refresh',
  'works-viewer', 'works-viewer-title', 'works-viewer-body', 'works-viewer-close',
  'page-me', 'me-owner', 'me-owner-avatar', 'me-owner-name', 'me-owner-signature',
  'me-owner-edit', 'me-owner-form', 'me-owner-name-input', 'me-owner-signature-input',
  'me-owner-save', 'me-owner-cancel', 'me-owner-avatar-input',
  'me-entries', 'me-actions', 'me-unpair', 'me-copy', 'me-diag', 'me-version',
  'scan-overlay', 'scan-close', 'scan-body',
  'create-group-overlay', 'create-group-close', 'create-group-body',
  'photo-viewer', 'photo-viewer-close', 'photo-viewer-body', 'photo-viewer-title',
  'sort-overlay', 'sort-close', 'sort-list', 'sort-empty',
  'tools-host', 'page-switch', 'subsystem-list',
  'switch-updated', 'bridge-card', 'switch-refresh', 'tabbar', 'toast', 'modal-root',
]) ok(index.includes(`id="${id}"`), `index 有 #${id}`);
eq((index.match(/data-tab="/g) || []).length, 3, '底部三个主入口');
for (const tab of ['chat', 'works', 'me']) ok(index.includes(`data-page="${tab}"`), `页面 ${tab} 存在`);
ok(!index.includes('data-page="switch"'), '开关不再是底部页签');
eq((index.match(/data-works-tab="/g) || []).length, 3, '作品三分类 tab');
for (const type of ['image', 'video', 'music']) ok(index.includes(`data-works-tab="${type}"`), `作品分类：${type}`);
for (const choice of ['system', 'light', 'dark']) ok(read('pages/detail.js').includes(`value: '${choice}'`), `主题选项：${choice}`);
for (const choice of ['small', 'normal', 'large']) ok(read('pages/detail.js').includes(`value: '${choice}'`), `字号选项：${choice}`);
ok(allPwa.includes('外观只影响这台手机') && allPwa.includes('不改电脑端端口或服务'), '设置说明不提供改端口');
ok(index.includes('ta 的房间'), '顶栏叫「ta 的房间」');
// P59-R17：占位换成真群卡/群页（群聊 2.0 占位已删）。
ok(!allPwa.includes('群聊 2.0 开放'), '群聊 2.0 占位已删');
ok(rooms.includes('group-avatar-stack') && rooms.includes('groupPreview'), '群卡有头像叠与最后一句');
ok(group.includes('#group-messages') && group.includes('group-send'), '群页有消息流与发送');
ok(app.includes('group-record') && app.includes('group.sync'), 'app.js 接群广播/群同步');
ok(index.includes('ta 还没做过东西'), '作品空态');
ok(index.includes('ta 也能看到这些'), '作品页脚注');
ok(allPwa.includes('我的设备'), '我的页写「我的设备」');
ok(index.includes('系统锁在 App 右上角齿轮里设置'), '我的页指向 App 系统锁');
ok(index.includes('id="works-tab-image"') && index.indexOf('data-works-tab="image"') < index.indexOf('data-works-tab="video"'), '作品默认分类是画');
ok(app.includes('showPairPending') && app.includes('pairCodeNode'), '等待确认页显示手机本地算出的 6 位码');
ok(app.includes('handleRevokedNotice') && index.includes('screen-revoked'), '被移出页有验签清缓存路径');
ok(app.includes('setChatConnection') && app.includes('连接中断'), '断线/离线状态会显示横幅');
ok(css.includes('.pair-code') && css.includes('font-variant-numeric: tabular-nums'), '6 位码等宽数字不被挤断');
for (const text of ['在家', '出门', '未开']) ok(app.includes(text), `连接方式文案：${text}`);
// P65-R10 术语例外（与 test-mobile-security 15d / test-mobile-group-ui 同一口径）：
// DECISIONS 的原意是「不做多人入口」——手机端只有主人 + 主人自己的角色，没有第二个人加入；
// 群设置页列的是主人自己的角色（管理），不是多人入口，所以只允许 pages/group-settings.js 用「群成员」。
const pwaWithoutGroupSettings = allPwa.replace(groupSettingsJs, '');
ok(!/成员/.test(pwaWithoutGroupSettings), '手机端除群设置页外不出现「成员」');
ok(groupSettingsJs.includes('群成员'), '群设置页可用「群成员」（唯一例外）');
ok((allPwa.match(/群成员/g) || []).length === (groupSettingsJs.match(/群成员/g) || []).length,
  '「群成员」只出现在群设置页');
ok(!/群成员|成员/.test(index), '首页仍不许有群成员入口');
ok(!index.includes('chat-members'), '首屏/私聊不再有成员折叠区');

// 资源只允许本机 /m/
const refs = [...index.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
ok(refs.length >= 4, 'index 有资源引用');
for (const ref of refs) ok(ref.startsWith('/m/'), `资源是本机 /m/：${ref}`);
ok(index.includes('src="/m/avatar.png"'), '头像走 GET /m/avatar.png');

// ── JS 语法与禁用面 ───────────────────────────────────────────────────────
for (const name of jsFiles) {
  const file = path.join(MOBILE, name);
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    passed += 1;
  } catch (error) {
    console.error(`❌ JS 语法：${name}`);
    console.error(String(error.stderr || error.message));
    process.exit(1);
  }
}
for (const [name, text] of [['app.js', app], ['components.js', components], ['theme.js', themeJs], ['order.js', orderJs], ['owner.js', ownerJs], ['sort.js', sortJs], ['scan.js', scanJs], ['group-create.js', groupCreateJs], ['me-data.js', meDataJs], ['time-divider.js', timeDividerJs], ['ui.js', ui], ['pages/chat.js', chat], ['switch.js', switchJs], ['pages/rooms.js', rooms], ['pages/works.js', works], ['pages/me.js', pagesJs[0]], ['pages/detail.js', pagesJs[1]], ['pages/appearance.js', pagesJs[2]], ['pages/group-settings.js', groupSettingsJs], ['pages/character.js', characterJs], ['client-core.js', core], ['db.js', db]]) {
  ok(!/localStorage|sessionStorage/i.test(text), `${name} 不用同步本地存储`);
  ok(!/crypto\.subtle/i.test(text), `${name} 不用 crypto.subtle`);
  ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/i.test(text), `${name} 不用 HTML 字符串注入`);
  ok(!/\beval\s*\(|new\s+Function\s*\(/i.test(text), `${name} 不用 eval/new Function`);
  ok(!/https?:\/\//i.test(text), `${name} 无外部 URL`);
  // P65-R3：主题只允许通过 CSSOM 写 `--m-*` 变量（style.setProperty / removeProperty），
  // 其它内联样式写法仍然禁止。
  ok(!/\.style\.(?!setProperty\b|removeProperty\b)|setAttribute\(\s*['"]style['"]/i.test(text), `${name} 不写内联 style`);
}
// P72-S7：桌宠相关模块同样过禁用面检查（pet-sync.js 的 sha256 校验用 crypto.subtle + @noble 兜底，不在此列；pet-motion.js 也只用内核）。
for (const name of ['pet-room.js', 'pet-cache.js', 'pet-motion.js', 'pet-player.js', 'pet-asset-loader.js', 'pet-native-bridge.js', 'pages/character-pet.js']) {
  const text = read(name);
  ok(!/localStorage|sessionStorage/i.test(text), `${name} 不用同步本地存储`);
  ok(!/crypto\.subtle/i.test(text), `${name} 不直接用 crypto.subtle`);
  ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/i.test(text), `${name} 不用 HTML 字符串注入`);
  ok(!/\beval\s*\(|new\s+Function\s*\(/i.test(text), `${name} 不用 eval/new Function`);
  ok(!/https?:\/\//i.test(text), `${name} 无外部 URL`);
  ok(!/\.style\.(?!setProperty\b|removeProperty\b)|setAttribute\(\s*['"]style['"]/i.test(text), `${name} 不写内联 style`);
}
ok(!/^\s*import\s/m.test(core), 'client-core.js 纯逻辑（无 import）');
ok(!/^\s*import\s/m.test(db), 'db.js 无 import（只用 IndexedDB）');

// 关键流程字符串
for (const marker of [
  'location.hash', '#pair=', 'history.replaceState', 'decodePairPayload',
  'verifyPairReply', 'verifyPairActive', 'createHandshakeClient', 'createReplayWindow',
  'openEnvelope', 'sealEnvelope', 'verifyRevokeNotice', 'EventSource',
  '/m/api/pair', '/m/api/pair/status', '/m/api/session/hello', '/m/api/session/finish',
  '/m/api/stream', '/m/api/e', '/m/api/upload', 'x-genzai-sid', 'x-genzai-ctr',
  'uploadAad', 'lastRecordId', 'sync', 'expired', 'reconnect', 'MOBILE_MAIN_OFF',
  '无法确认撤销', 'ta 不在', '启动中', '重新在电脑上生成', '在电脑上确认',
  'control.status', 'subsystems.apply', 'bridge.stop', 'bridge.restart',
  'STOP_MAIN', 'STOP_BRIDGE', 'RESTART_BRIDGE', '清空消息缓存', '退出配对', '复制诊断',
  'X25519', 'ML-KEM-768', 'XChaCha20-Poly1305', 'HKDF-SHA256',
  'loadSettings', 'saveSettings', 'applyAppearance', 'data-theme', 'data-font',
  'turnActive', '我的设备', '在家', '出门', '未开', '系统锁在 App 右上角齿轮',
  // P57-R9：导航/键盘/返回键
  'visualViewport', 'popstate', 'history.pushState', 'data-kb', 'scrollPositions',
  'is-detail', 'room-card', 'group.sync', 'group-record', 'group-messages',
  // P57-R10：作品只读 + 加密媒体
  'works.list', 'worksId', 'WORKS_MIMES', 'WORKS_MAX_BYTES', '/m/avatar.png',
  'downloadWorksMedia', 'loadWorksPage', 'works-viewer', 'ta 还没做过东西', 'ta 也能看到这些',
  // P56-R6b：她发来的图片（按需加密下载 → blob 显示）。
  '查看图片', '/m/api/download', 'openDownloadBody', 'downloadAad', 'postBinary',
  'setImageUrl', 'hasImageUrl', '图片没取回来',
  // P65-R4：首页混排 / 主人资料 / 长按排序。
  'mergeRoomOrder', 'normalizeRoomOrder', 'roomKeyOf', 'mixedRoomsOf', 'onLongPress',
  'maybeShowSortHint', 'sortHintShown', 'ownerProfile', 'compressOwnerAvatar', 'openSort', 'closeSort',
  // P65-R5：扫一扫 + 手机建群。
  'parsePairLink', 'BarcodeDetector', 'group.create', 'createGroupCreatePage', 'groupCreateErrorText',
  '电脑端还没更新', '拍照 / 选图',
  // P65-R6：我的入口 / 相册 / 收藏 / 文件 / 设置 / 关于 / 工具搬入。
  'albumGroups', 'filesOfWorks', 'normalizeFavorites', 'settings.favorites', 'loadAlbumItems',
  '密钥窗口', '还没接通', '我的设备', 'me-entry', 'photo-viewer',
  // P65-R7：气泡头像 / 时间分段 / 状态跟名字 / 底部功能行 / 长按菜单。
  'time-divider', 'dividerFor', 'isGrouped', 'msg-avatar', 'msg-divider', 'msg-menu', 'LONG_PRESS_MS',
  'action-file', 'action-voice', 'action-video', 'topbar-status',
  // P65-R8：发文件（真发）——上传、文件气泡、打开/失败重试。
  'file-input', 'uploadFile', '?kind=file', 'msg-file', 'setFileUrl', 'x-genzai-file-ext',
  // P72-S7：角色页「桌宠」子页签（手机图运行时/本地/设置；不再出现在私聊页）。
  'createCharacterPage', 'createCharacterPetTab', 'char-tabs', 'char-pet-panel', 'pet-stage', 'pet-overlay-switch',
  'pet-reduce-switch', 'pet-auto-switch', 'pet-cache-clear', 'pet-guide', 'GenzaiPetBridge', 'openTab',
  'pet-card-task', 'pet-task-input', 'pet-task-send', 'pet-task-hint', 'pet-task-progress', '派电脑任务',
]) ok(allPwa.includes(marker), `关键字符串：${marker}`);

for (const marker of ['发送中', '发送失败', '重试', '重发', '图片', '思考', '日期', 'empty', '查看图片']) {
  ok(chat.includes(marker), `聊天页包含：${marker}`);
}
ok(MESSAGE_MAX_CHARS === 4000, '正文上限 4000');
ok(chat.includes('MESSAGE_MAX_CHARS'), '聊天页使用统一 4000 上限');
ok(chat.includes('revokeObjectURL'), '聊天页 blob URL 会回收');
ok(works.includes('revokeObjectURL'), '作品页 blob URL 会回收');
ok(!/createObjectURL/.test(db), 'db.js 不存 blob URL');
ok(app.includes("'/m/api/download'") && app.includes('aeadDecrypt'), '下载走 /m/api/download 并解密');
ok(/openDownloadBody\(\{/.test(app), 'app.js 用 openDownloadBody 校验回包');
ok(app.includes('mimes: WORKS_MIMES') && app.includes('maxBytes: WORKS_MAX_BYTES'), '作品媒体用独立 mime/大小白名单');
ok(!app.includes('worksUrl') && !works.includes('/m/api/works'), '作品字节不拼明文 URL');

for (const marker of ['强确认', 'STOP_MAIN', 'STOP_BRIDGE', 'RESTART_BRIDGE', 'control.status', 'subsystems.apply']) {
  ok(switchJs.includes(marker), `工具抽屉包含：${marker}`);
}
ok(!/bridge\.(pause|enable|disable)/.test(switchJs), '工具抽屉没有新增桥接动作');

function parseJson(text, label) {
  try { return JSON.parse(text); } catch { console.error(`❌ ${label} 不是合法 JSON`); process.exit(1); }
}

// ── manifest / icon ──────────────────────────────────────────────────────
const manifest = parseJson(manifestText, 'manifest');
eq(manifest.name, 'GENZAI 手机端', 'manifest name');
eq(manifest.short_name, 'GENZAI', 'manifest short_name');
eq(manifest.start_url, '/m/', 'manifest start_url');
eq(manifest.scope, '/m/', 'manifest scope');
eq(manifest.display, 'standalone', 'manifest display standalone');
eq(manifest.background_color, '#f5f6f8', 'manifest background');
eq(manifest.theme_color, '#4d6bfe', 'manifest theme');
ok(Array.isArray(manifest.icons) && manifest.icons.length >= 1, 'manifest 有图标');
ok(manifest.icons.every((item) => item.src.startsWith('/m/') && ['image/png', 'image/svg+xml'].includes(item.type)), 'manifest 图标都是本机 PNG/SVG（P77-S10：星汐鲸多规格）');
ok(manifest.icons.some((item) => item.purpose === 'maskable'), 'manifest 有 maskable 图标');
ok(!/https?:\/\//i.test(manifestText), 'manifest 无外部 URL');

ok(icon.includes('<svg') && icon.includes('xmlns="http://www.w3.org/2000/svg"'), 'icon 是 SVG');
ok(/viewBox="0 0 512 512"/.test(icon), 'icon 512 视口');
ok(!/<script/i.test(icon), 'icon 无脚本');
ok(!/https?:\/\//i.test(icon.replace('http://www.w3.org/2000/svg', '')), 'icon 无外部 URL');

// ── CSS ──────────────────────────────────────────────────────────────────
ok(css.includes('@media (prefers-color-scheme: dark)'), 'CSS 支持深色');
ok(css.includes(':root[data-theme="dark"]'), 'CSS 支持手动深色主题');
ok(css.includes(':root[data-font="large"]') && css.includes(':root[data-font="small"]'), 'CSS 支持字号三档');
ok(css.includes('--dsw-alias-bg-layer-1') && css.includes('--dsw-alias-label-primary'), '语义 token 对齐 DSH --dsw-alias-*');
// P65-R2：视觉规范把圆角改成 8/12/16（旧 6/10/12 的断言语义是「圆角只有三档」，这里等价更新数值）。
ok(css.includes('--m-radius-sm: 8px') && css.includes('--m-radius-md: 12px') && css.includes('--m-radius-lg: 16px'), '圆角只用 8/12/16');
ok(css.includes('--m-space-1: 4px') && css.includes('--m-space-2: 8px') && css.includes('--m-space-4: 16px'), '4px 栅格');
ok(css.includes('.room-card') && css.includes('.room-preview') && css.includes('.presence-dot') && css.includes('.unread-dot'), 'CSS 有角色列表');
ok(css.includes('.room-list') && css.includes('.owner-open') && css.includes('.owner-name'), 'CSS 有混排列表与顶栏主人');
ok(css.includes('.sort-list') && css.includes('.sort-item') && css.includes('.sort-move'), 'CSS 有排序浮层');
ok(css.includes('.scan-actions') && css.includes('.scan-paste'), 'CSS 有扫一扫');
ok(css.includes('.create-group-member') && css.includes('.create-group-members'), 'CSS 有创建群聊');
ok(css.includes('.work-card') && css.includes('.work-thumb') && css.includes('.viewer-panel'), 'CSS 有作品网格/查看器');
ok(css.includes('.drawer-panel') && css.includes('.page-switch'), 'CSS 有工具抽屉');
ok(css.includes('.me-entry') && css.includes('.album-grid') && css.includes('.fav-row') && css.includes('.file-row'), 'CSS 有我的入口/相册/收藏/文件');
ok(!index.includes('id="drawer"') && !index.includes('id="drawer-open"'), '旧工具抽屉 DOM 已删除');
ok(css.includes('.device-row') && css.includes('.device-state') && css.includes('.kv'), 'CSS 有我的设备/信息行');
ok(css.includes('.msg-image-actions') && css.includes('.msg-image-open'), 'CSS 有「查看图片」按钮');
ok(css.includes('.seg-btn') && css.includes('.settings-row'), 'CSS 有外观分段按钮');
ok(css.includes('env(safe-area-inset-top)') && css.includes('env(safe-area-inset-bottom)'), 'CSS 用安全区');
ok(css.includes('@media (min-width: 720px)'), 'CSS 720px 平板断点');
ok(css.includes('max-width: 720px'), '主壳最宽 720');
ok(css.includes('overflow-x: hidden'), 'CSS 无横向溢出');
ok(css.includes('scrollbar-gutter: stable'), '滚动条占位稳定');
ok(css.includes('[hidden]'), 'CSS 处理 hidden');
ok((css.match(/min-height: 44px/g) || []).length >= 8, '至少 8 处 44px 点击区');
ok(css.includes('min-height: 57px'), '顶栏高度与 DSH 一致');
ok(css.includes('@media (min-width: 420px)'), '宽屏 430 作品三列');
ok(!/@import\b/i.test(css), 'CSS 无 @import');
ok(!/url\(\s*['"]?https?:/i.test(css), 'CSS 无外部 URL');
ok(!/\.(?:card|switch-row|bubble)[^{]*\{[^}]*height:\s*100%/i.test(css), '卡片/气泡不用 height:100%');
for (const token of ['--m-bg', '--m-surface', '--m-surface-2', '--m-text', '--m-muted', '--m-line', '--m-accent', '--m-ok', '--m-warn', '--m-err']) {
  ok(css.includes(token), `语义 token：${token}`);
}

// ── P68-R3：首页私聊卡与群卡头像同尺寸（48px token、同圆、同首字字号）────────
ok(/\.room-avatar \{[^}]*width: var\(--m-avatar-md\)/.test(css), '私聊卡头像宽 = --m-avatar-md');
ok(/\.room-avatar \{[^}]*height: var\(--m-avatar-md\)/.test(css), '私聊卡头像高 = --m-avatar-md');
ok(/\.group-avatar-stack-item \{[^}]*width: var\(--m-avatar-md\)/.test(css), '群卡头像宽 = --m-avatar-md');
ok(/\.group-avatar-stack-item \{[^}]*height: var\(--m-avatar-md\)/.test(css), '群卡头像高 = --m-avatar-md');
ok(/\.group-avatar-stack-item \{[^}]*border-radius: 50%/.test(css), '群卡头像是圆的（与私聊同规则）');
ok(/\.group-avatar-stack-item \{[^}]*font-size: 20px/.test(css) && /\.room-avatar-fallback \{[^}]*font-size: 20px/.test(css),
  '首字兜底字号一致（20px）');
ok(/\.group-avatar-stack-item \{[^}]*font-weight: 650/.test(css) && /\.room-avatar-fallback \{[^}]*font-weight: 650/.test(css),
  '首字兜底字重一致（650）');
ok(/\.group-avatar-stack \.group-mark-sm \{[^}]*width: var\(--m-avatar-md\)/.test(css), '群卡「群」标也统一 48px');
ok(rooms.includes('avatar-md room-avatar'), 'rooms.js 私聊头像用 avatar-md');
ok(rooms.includes('group-avatar-stack-item'), '群卡仍用叠图（只统一单张尺寸）');

// ── CSP ──────────────────────────────────────────────────────────────────
ok(MOBILE_CSP.includes("script-src 'self'"), '基础 CSP script-src self');
ok(!/unsafe-inline|unsafe-eval/i.test(MOBILE_CSP), '基础 CSP 无 unsafe');
ok(MOBILE_CSP.includes("media-src 'self' blob:"), 'CSP 允许 blob 媒体');
ok(MOBILE_CSP_NONCE.includes(`'nonce-${CSP_NONCE_PLACEHOLDER}'`), 'nonce CSP 模板含占位符');
ok(!/unsafe-inline|unsafe-eval/i.test(MOBILE_CSP_NONCE), 'nonce CSP 无 unsafe');
const sampleNonce = 'A'.repeat(22);
const inlineCsp = cspForNonce(sampleNonce);
ok(inlineCsp.includes(`'nonce-${sampleNonce}'`), 'cspForNonce 输出 nonce');
ok(inlineCsp.includes("default-src 'self'") && inlineCsp.includes("frame-ancestors 'none'"), 'nonce CSP 其余指令不变');
ok(inlineCsp.includes("style-src 'self'") && !inlineCsp.includes('unsafe-inline'), 'nonce CSP 不放宽 style');
let badNonce = false;
try { cspForNonce('bad nonce'); } catch { badNonce = true; }
ok(badNonce, '非法 nonce 被拒绝');

// ── 无路径/密钥泄漏 ─────────────────────────────────────────────────────
for (const bad of ['server-keys', 'data/mobile', 'data\\\\mobile', 'C:\\\\', '/Users/']) {
  ok(!allPwa.includes(bad), `PWA 源码不含敏感路径/字段：${bad}`);
}

// ── P57-R12/R13：大图 / 回话节奏 / 配对文案 ─────────────────────────────
ok(index.includes('配对在家 Wi-Fi 或已开的出门连接下有效'), 'R13：配对页写出门连接也能配对');
ok(!index.includes('配对只在家里 Wi-Fi 下有效'), 'R13：旧「只在家里 Wi-Fi」文案已移除');
ok(index.includes('id="composer-status"'), 'R12：输入岛有压缩/发送状态位');
ok(allPwa.includes('正在压缩'), 'R12：压缩进度文案在 PWA 里');
ok(core.includes('decideImageSend') && core.includes('planImageCompression'), 'R12：压缩决策是纯函数');
ok(core.includes('UPLOAD_DEFAULT_MAX_BYTES = 20 * 1024 * 1024'), 'R12：手机端默认 20MB');
ok(core.includes('UPLOAD_MAX_BYTES = 24 * 1024 * 1024'), 'R12：手机端硬顶 24MB');
ok(core.includes('IMAGE_LONG_EDGE_LIMIT = 8192'), 'R12：长边阈值 8192');
ok(allPwa.includes('她在听'), 'R13：缓冲期间显示「她在听」');
ok(allPwa.includes('ta 正在思考'), 'R13：发出后显示「ta 正在思考」');
ok(chat.includes('buffered') && chat.includes('dropBuffered'), 'R13：聊天页接服务端 buffered/flushed');
ok(app.includes('applyPacing') && app.includes('pacingPollTimer'), 'R13：状态从服务端 status 轮询');
ok(app.includes('prepareImageForSend') && app.includes('createImageBitmap'), 'R12：发送前压缩走 canvas/createImageBitmap');

// ── P68-R4：聊天更靠边、每行更多字（8px 行边距 + 78% 气泡 + 长串断行）────────
ok(css.includes('--m-msg-x: 8px'), '消息行左右留白 token = 8px');
ok(/\.messages \{[^}]*padding: var\(--m-space-4\) 0 var\(--m-space-2\)/.test(css),
  '消息区左右不留内边距（头像靠行边距贴边）');
ok(/\.messages \.cmp-bubble-row\.msg \{[^}]*margin: var\(--m-space-2\) var\(--m-msg-x\) 0/.test(css),
  '私聊消息行左右 8px');
ok(/\.messages\.group-messages \.cmp-bubble-row\.group-msg \{[^}]*margin: var\(--m-space-2\) var\(--m-msg-x\) 0/.test(css),
  '群聊消息行左右 8px');
ok(/\.messages \.cmp-bubble \{[^}]*max-width: min\(78%, var\(--m-bubble-max\)\)/.test(css),
  '气泡宽度上限 78%');
ok(/\.cmp-bubble \{[^}]*overflow-wrap: anywhere/.test(css), '长 URL / 长英文能断行');
ok(/\.messages \.cmp-bubble-row\.msg \{[^}]*align-items: flex-start/.test(css), '头像/气泡顶对齐');
ok(chat.includes("size: 'sm'"), '消息头像仍是 32px（sm）');

console.log(`✓ test-mobile-ui（${passed} 断言）`);
