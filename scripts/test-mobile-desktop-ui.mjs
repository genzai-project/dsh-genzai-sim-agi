#!/usr/bin/env node
/**
 * P57-R15：电脑端「系统 → 手机端」页重做成四块 + 一条紧凑更新行 + 回环路由契约。
 *
 * 钉住：
 * 1. 页面结构：四块（房间总开关 / 我的设备 / 安全检查 / 大白话说明）+ 折叠高级参数；
 *    房间总开关（启停/端口/只允许我的设备/出门连接/复制地址/最近启动错误）；
 *    我的设备（配对码二维码 + 复制链接、6 位确认码、改名/撤销/全部踢出、安卓壳更新行）；
 *    安全检查（一键自检五行/测试连接/去安全与隐私/最近事件只显示事件·结果·时间）；
 *    大白话说明（在家/出门（Tailscale）/出问题/隐私）；二维码只走 data URL 的 <img>；
 *    页面不出现 secret/pendingToken/pairSecret/路径；保留原有真实动作，不新增危险动作；
 *    后端缺 app/online 字段时页面不炸（R16 新字段可选）。
 * 2. 导航：「系统」组「同类账号保护」之后是「手机端」，渲染分支把 goTab 传进去。
 * 3. 布局矩阵：1440/1920 两列、1100 单列、页面 max-width 1600、卡片等高（stretch）、
 *    无 height:100%、不写死颜色（全 var(--qbw-*)）、URL/名称可换行（不横向溢出）。
 * 4. 装配：index.js 默认关闭（enabled=true 才 start）、onRecord 可变转接、rebuildMobile 停旧再建、
 *    ctx.effect 关网关；register.js 挂 `/api/mobile`。
 * 5. 路由契约（假 json/readBody/gateway/store/service）：
 *    GET 关闭时不读盘、开启时只回白名单字段（含 app/online）；enable/disable/settings 保存+重建+回滚；
 *    CONFIG_STALE 409；pair 只回 SVG 不回 secret；确认/取消/改名/撤销/全部踢出；test 试连；
 *    未知动作/非法 JSON/非 GET/POST；所有响应无路径/密钥。
 *
 * 不启动真实网关/DSH、不联网、不写项目 data/；本测试不落盘。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createMobileHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/mobile.js';
import { DEFAULT_MOBILE, MOBILE_CONFIG_KEYS } from '../plugins/dsh-genzai-sim-agi/lib/mobile-config.js';
import { decodePairPayload } from '../src/mobile/pairing.js';

/** 截获路由真正交给 qrcode 的文本（二维码内容 = url#pair=payload）。 */
const qrcodeModule = createRequire(import.meta.url)('qrcode');

let failures = 0;
function ok(condition, label, extra = '') {
  if (condition) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const uiFile = read('plugins/dsh-genzai-sim-agi/src-ui/16l-mobile.js');
const appFile = read('plugins/dsh-genzai-sim-agi/src-ui/17-app.js');
const cssFile = read('plugins/dsh-genzai-sim-agi/src-ui/console.css');
const clientFile = read('plugins/dsh-genzai-sim-agi/lib/client.js');
const indexFile = read('plugins/dsh-genzai-sim-agi/lib/index.js');
const registerFile = read('plugins/dsh-genzai-sim-agi/lib/routes/register.js');

function allKeys(value, out = []) {
  if (Array.isArray(value)) { for (const item of value) allKeys(item, out); }
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) { out.push(key); allKeys(item, out); }
  }
  return out;
}

const BANNED_KEYS = /^(seed|secret|pairsecret|pendingtoken|token|privatekey|serverkeys|ed25519pub|ua|pairid|path|file)$/i;
const BANNED_TEXT = /(seed|pendingToken|pairSecret|ed25519Pub|PUBKEY|C:\\\\)/;

try {
  // ── 1. 页面结构：四块 ─────────────────────────────────────────────────
  for (const title of ['房间总开关', '我的设备', '安全检查', '大白话说明']) {
    ok(uiFile.includes(`title: "${title}"`), `页面：四块之一「${title}」在`);
  }
  for (const gone of ['手机网关', '"配对"', 'title: "设备"', '"安全"', '"排查"']) {
    ok(!uiFile.includes(`title: ${gone}`) && !uiFile.includes(`title: "${gone}"`),
      `页面：旧卡标题 ${gone} 不再当卡片（技术细节收进折叠）`);
  }
  ok(uiFile.includes('qbw-mobile-grid'), '页面：四块共用的网格容器在');
  ok(uiFile.includes('qbw-mobile-advanced') && uiFile.includes('MOBILE_SETTING_FIELDS') && uiFile.includes('requireConfirmForDanger'),
    '页面：高级参数折叠区（字段 + 危险动作二次确认）在');
  for (const key of ['pairingWindowSec', 'maxDevices', 'imageMaxBytes', 'replyWindowMs', 'uploadRetentionDays', 'outboxRetentionDays', 'auditRetentionDays']) {
    ok(uiFile.includes(`key: "${key}"`), `页面：高级参数 ${key}`);
  }
  ok(!uiFile.includes('key: "port",') || !uiFile.includes('label: "网关端口"'), '页面：端口不在高级参数里（在房间总开关）');

  // ① 房间总开关
  ok(uiFile.includes('打开房间') && uiFile.includes('关掉房间'), '房间：有「打开房间/关掉房间」');
  ok(uiFile.includes('qbw-mobile-port') && uiFile.includes('保存端口'), '房间：端口就地可改 + 保存端口');
  ok(uiFile.includes('只允许我的设备') && uiFile.includes('公网地址一律拒绝'), '房间：固定说明「只允许我的设备」');
  ok(uiFile.includes('允许出门连接') && uiFile.includes('只放行 Tailscale 地址段'), '房间：出门连接开关 + allowTailnet');
  ok(uiFile.includes('toggleRemote') && uiFile.includes('remote: { ...(settings.remote ?? {})'), '房间：出门连接走 settings 保存（不新增动作）');
  ok(uiFile.includes('在家地址') && uiFile.includes('出门地址') && uiFile.includes('没检测到 Tailscale 地址'),
    '房间：在家/出门地址 + 未装提示');
  // P65-R15：出门连接旁的只读检测行（未装/装了没运行/没登录/已登录 + 复制出门地址）。
  ok(uiFile.includes('Tailscale 检测') && uiFile.includes('tailscale.com/download'),
    '房间：Tailscale 检测行 + 官方安装页');
  ok(uiFile.includes('电脑上还没装 Tailscale') && uiFile.includes('装了，但 Tailscale 没在运行')
    && uiFile.includes('装了，但还没登录') && uiFile.includes('已登录'),
  '房间：检测四种状态人话');
  ok(uiFile.includes('复制出门地址') && uiFile.includes('tailnet'),
    '房间：可复制 tailnet 地址');
  ok(uiFile.includes('tailscale?.hint') && uiFile.includes('不写审计'),
    '房间：检测提示 + 地址不写审计');
  ok(uiFile.includes('复制地址') && uiFile.includes('mobileCopyText'), '房间：复制地址');
  ok(uiFile.includes('最近一次启动错误') && uiFile.includes('data?.lastError'), '房间：最近一次启动错误');
  ok(uiFile.includes('gatewayMode') && uiFile.includes('正好在家') === false, '房间：连接方式来自 gatewayMode');
  ok(uiFile.includes('默认关着；只在你打开后才监听'), '房间：默认关着说明');
  ok(uiFile.includes('X25519 + ML-KEM-768') === false, '安全：密码学细节不再常显（收进安全页/文档）');

  // ② 我的设备
  ok(uiFile.includes('生成配对码') && uiFile.includes('重新生成'), '设备：生成/重新生成配对码');
  ok(uiFile.includes('复制链接') && uiFile.includes('pair-link'), '设备：复制配对链接（走 pair-link 取带 #pair 的一次性链接）');
  ok(uiFile.includes('mobileQrDataUrl') && uiFile.includes('data:image/svg+xml;base64'), '设备：二维码走 data URL');
  ok(uiFile.includes('h("img"') && uiFile.includes('alt: "手机配对二维码"'), '设备：二维码是 <img>（不注入 SVG）');
  ok(!uiFile.includes('dangerouslySetInnerHTML') && !/\binnerHTML\s*=/.test(uiFile), '设备：不用 innerHTML');
  ok(uiFile.includes('待确认（') && uiFile.includes('pairCode') && uiFile.includes('确认配对') && uiFile.includes('取消'),
    '设备：待确认 0–1 行有 6 位码/确认/取消');
  ok(uiFile.includes('visibilityState === "hidden"') && /setInterval\([\s\S]{0,220}?2000\)/.test(uiFile),
    '设备：2 秒自动刷新（隐藏时停）');
  ok(uiFile.includes('改名') && uiFile.includes('"rename"') && uiFile.includes('renameDraft'), '设备：改名（行内输入，不弹窗）');
  ok(uiFile.includes('撤销') && uiFile.includes('撤销是墓碑'), '设备：撤销 + 墓碑说明');
  ok(uiFile.includes('全部踢出'), '设备：全部踢出');
  ok(uiFile.includes('device.online') && uiFile.includes('qbw-mobile-dot'), '设备：在线/离线标记');
  ok(uiFile.includes('最后在线') && uiFile.includes('lastSeenAt'), '设备：最后在线');
  ok(uiFile.includes('安卓壳') && uiFile.includes('复制下载地址') && uiFile.includes('mobileShortSha'), '设备：安卓壳紧凑更新行（短 SHA + 复制下载地址）');
  ok(uiFile.includes('mobileFormatSize') && uiFile.includes('app.sha256'), '设备：更新行显示大小/SHA-256');
  ok(uiFile.includes('还没有可安装的版本'), '设备：没有安装包时的空态');

  // ③ 安全检查
  ok(uiFile.includes('一键自检') && uiFile.includes('mobileCheckRows'), '安全：一键自检');
  for (const needle of ['房间状态', '公网对端', '最近被拒对端', '审计记录', '证书与钥匙']) {
    ok(uiFile.includes(needle), `安全：自检行「${needle}」`);
  }
  ok(uiFile.includes('mobile-peer-reject'), '安全：被拒对端从审计计数');
  ok(uiFile.includes('测试连接') && uiFile.includes('navigator.clipboard'), '安全：测试连接/剪贴板复制');
  ok(uiFile.includes('goTab("security")') && uiFile.includes('去安全与隐私'), '安全：去「安全与隐私」页入口');
  ok(uiFile.includes('MOBILE_AUDIT_LABELS') && uiFile.includes('mobileAuditLabel'), '安全：事件动作翻成人话');
  ok(uiFile.includes('最近事件') && uiFile.includes('成功') && uiFile.includes('失败'), '安全：最近事件摘要（结果徽标）');
ok(uiFile.includes('MOBILE_AUDIT_NEUTRAL_CODES') && uiFile.includes('mobileAuditBadge') && uiFile.includes('已换新'),
  '安全：正常换钥匙（SESSION_REPLACED/EXPIRED）不再显示「失败」');
  ok(uiFile.includes('不显示消息正文') && uiFile.includes('IP 原文'), '安全：只显示事件/结果/时间（不显示正文与 IP）');
  ok(uiFile.includes('自检时间'), '安全：自检时间');

  // ④ 大白话说明
  ok(uiFile.includes('MOBILE_HOME_STEPS') && uiFile.includes('在家怎么连'), '说明：在家怎么连');
  ok(uiFile.includes('MOBILE_REMOTE_STEPS') && uiFile.includes('出门怎么连（Tailscale）'), '说明：出门怎么连（Tailscale 步骤）');
  ok(uiFile.includes('MOBILE_TROUBLE') && uiFile.includes('出问题怎么办'), '说明：出问题怎么办');
ok(uiFile.includes('MOBILE_PRIVACY_SUMMARY') && uiFile.includes('MOBILE_PRIVACY_DETAIL') && uiFile.includes('隐私说明'), '说明：隐私说明');
  ok(uiFile.includes('IndexedDB') && uiFile.includes('系统锁'), '说明：手机存什么 + 锁在 App 本机');
  ok(uiFile.includes('不读、不存生物数据'), '说明：不读不存生物数据');
  ok(uiFile.includes('qbw-mobile-explain'), '说明：两列/1100 单列的小块');

  // 兼容：后端缺新字段时不炸
  ok(uiFile.includes('data?.app ?? null') || uiFile.includes('const app = data?.app ?? null'), '兼容：app 字段可选');
  ok(uiFile.includes('device.online'), '兼容：online 字段可选（缺了当离线）');

  // 原有真实动作仍在
  ok(uiFile.includes('post(qr?.svg ? "regen" : "pair")'), '动作：生成/重生成配对码仍走 pair/regen');
  for (const action of ['"enable"', '"disable"', '"settings"', '"confirm-pair"', '"cancel-pair"', '"rename"', '"revoke"', '"revoke-all"', '"test"']) {
    ok(uiFile.includes(`post(${action}`), `动作：仍会调用 ${action}`);
  }
  ok(!uiFile.includes('dangerouslySetInnerHTML') && !uiFile.includes('eval('), '页面：无 innerHTML/eval');
  ok(!uiFile.includes('pendingToken') && !uiFile.includes('pairSecret'), '页面：不引用 secret/pendingToken');
  ok(!uiFile.includes('height: "100%"') && !uiFile.includes("height: '100%'"), '页面：不写 height:100%');
  ok(uiFile.includes('读取手机端状态…') && uiFile.includes('重试'), '页面：加载态与错误重试');

  // ── 2. 导航与产物 ────────────────────────────────────────────────────
  const sameIdx = appFile.indexOf('["same-account", "同类保护", "⚑"]');
  const mobileIdx = appFile.indexOf('["mobile", "手机端", "▤"]');
  const toolsIdx = appFile.indexOf('["tools", "工具", "⚙"]');
  ok(sameIdx > 0 && mobileIdx > sameIdx && toolsIdx > mobileIdx, '导航：手机端在「同类账号保护」之后、「工具」之前');
  ok(appFile.includes('mobile: { title: "手机端"'), '导航：PAGES 有手机端标题');
  ok(appFile.includes('if (tab === "mobile") return h(MobileTab, { toast: notify, goTab: navigate });'),
    '导航：渲染分支把 goTab 传给 MobileTab');
  ok(appFile.includes('MobileTab,') && appFile.includes('SameAccountTab,'), '导出：MobileTab 已导出（__pages）');
  ok(clientFile.includes('房间总开关') && clientFile.includes('MobileTab'), '产物：client.js 已含新手机端页');
  ok(clientFile.includes('qbw-mobile-grid') && clientFile.includes('qbw-mobile-app-row'), '产物：client.js 已含四块与更新行');

  // ── 3. 布局矩阵（1440/1920 两列；1100 单列；卡片等高；浅深色走变量）────
  const cssBlock = cssFile.slice(cssFile.indexOf('/* P57-R15：系统 → 手机端'));
  ok(cssBlock.length > 1500, 'CSS：手机端样式块存在');
  ok(/\.qbw-v3 \.qbw-mobile-grid\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/.test(cssBlock),
    'CSS：1440/1920 两列');
  ok(cssBlock.includes('align-items:stretch'), 'CSS：四块等高（stretch，不用 height:100%）');
  ok(cssBlock.includes('.qbw-mobile-page{max-width:1600px'), 'CSS：页面 max-width 1600（1920 不无限拉宽）');
  ok(/@media\(max-width:1100px\)\{[\s\S]{0,400}\.qbw-mobile-grid[^{]*\{grid-template-columns:minmax\(0,1fr\)\}/.test(cssBlock),
    'CSS：1100 单列');
  ok(cssBlock.includes('.qbw-mobile-explain{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))') &&
    /@media\(max-width:1100px\)\{[\s\S]{0,600}\.qbw-mobile-explain/.test(cssBlock), 'CSS：说明块 1440 两列、1100 单列');
  // 只看真正生效的声明：CSS 注释里的「子卡不写 height:100%」这类规矩说明不是规则，不该被当成违规。
  ok(!cssBlock.replace(/\/\*[\s\S]*?\*\//g, '').includes('height:100%'), 'CSS：无 height:100%（注释已剥离，只查声明）');
  ok(!/#[0-9a-fA-F]{3,8}\b/.test(cssBlock) && !/rgba?\(/.test(cssBlock), 'CSS：不写死颜色（全变量）');
  ok(cssBlock.includes('var(--qbw-surface)') && cssBlock.includes('var(--qbw-line-soft)'), 'CSS：浅深色语义变量');
  ok(cssBlock.includes('overflow-wrap:anywhere'), 'CSS：URL/名称可换行（0 横向溢出）');
  ok(cssBlock.includes('.qbw-mobile-qr{display:grid;grid-template-columns:220px minmax(0,1fr)'), 'CSS：二维码与说明两栏');
  ok(cssBlock.includes('min-width:0'), 'CSS：网格子项 min-width:0（不撑破）');
  ok(cssBlock.includes('.qbw-mobile-app-row') && cssBlock.includes('border-top'), 'CSS：紧凑更新行（顶部细线）');
  ok(cssBlock.includes('.qbw-mobile-switch') && cssBlock.includes('.qbw-mobile-check'), 'CSS：出门开关/自检行');
  ok(cssBlock.includes('.qbw-mobile-advanced'), 'CSS：高级参数折叠');
  ok(cssBlock.includes('var(--qbw-ok)') && cssBlock.includes('var(--qbw-muted)'),
    'CSS：在线/状态色走变量（不写死颜色）');

  // ── 3.1 作品回收站与分组（P65-R12 最小卡，R17 补断言）────────────────
  const worksRouteFile = read('plugins/dsh-genzai-sim-agi/lib/routes/mobile-works.js');
  ok(uiFile.includes('title: "作品回收站与分组"'), '作品卡：卡在（最小卡，不新增页面）');
  ok(uiFile.includes('qbw-mobile-works') && uiFile.includes('className: "qbw-mobile-works"'),
    '作品卡：挂独立容器 qbw-mobile-works');
  ok(uiFile.includes('${Number(works?.groupCount) || 0} 组 · ${Number(works?.hiddenCount) || 0} 件收起'),
    '作品卡：卡头徽标 = 分组数 · 收起数');
  ok(uiFile.includes('label: "分组"') && uiFile.includes('手机「作品 → 分组」里管理'),
    '作品卡：分组行（计数 + 去哪管理）');
  ok(uiFile.includes('label: "回收站"') && uiFile.includes('${Number(works?.hiddenCount) || 0} 件'),
    '作品卡：回收站行（收起件数）');
  ok(uiFile.includes('const worksRecent = Array.isArray(works?.recent) ? works.recent : []')
    && uiFile.includes('worksRecent.map') && uiFile.includes('qbw-mobile-works-row')
    && uiFile.includes('row.title || "（无标题）"') && uiFile.includes('fmtTime(row.at)'),
    '作品卡：最近条目（标题 + 时间，按服务端给的 5 条渲染）');
  ok(uiFile.includes('回收站是空的') && uiFile.includes('收进回收站」会出现在这里'),
    '作品卡：空态人话（作品查看器里「收进回收站」）');
  ok(uiFile.includes('title: "全部还原？"') && uiFile.includes('postWorks("restore-all")'),
    '作品卡：全部还原入口 + 二次确认');
  ok(uiFile.includes('title: "清空回收站？"') && uiFile.includes('postWorks("clear", { confirm: true })')
    && uiFile.includes('danger: true'),
    '作品卡：清空入口（confirm 位 + 危险样式）');
  ok((uiFile.match(/disabled: !!busy \|\| !\(Number\(works\?\.hiddenCount\) > 0\)/g) ?? []).length === 2,
    '作品卡：回收站为空时两个按钮都禁用');
  ok(uiFile.includes('不移动、不删除电脑上的作品文件') && uiFile.includes('不显示路径')
    && !uiFile.includes('row.path') && !uiFile.includes('row.file'),
    '作品卡：只改收起名单、不显示路径');
  ok(uiFile.includes('const worksRes = await api("/mobile-works")') && uiFile.includes('api("/mobile-works", { method: "POST", body: { action, ...extra } })'),
    '作品卡：走既有 /mobile-works 路由（GET 读 / POST 写，不新增页面）');
  ok(uiFile.includes('setWorks(worksRes?.ok === false ? null : worksRes)') && uiFile.includes('catch {')
    && uiFile.includes('setWorks(null)'),
    '作品卡：旧宿主（接口 404/报错）降级为 null，不拖垮整页');
  ok(uiFile.includes('async (action, extra = {}) => {') && uiFile.includes('toast(action === "restore-all"'),
    '作品卡：成功后提示（已还原/已全部还原/已清空）');
  ok(worksRouteFile.includes("const ACTIONS = Object.freeze(['restore', 'restore-all', 'clear'])"),
    '作品路由：只支持 restore / restore-all / clear 三个动作');
  ok(worksRouteFile.includes('trashed.items.slice(0, 5)')
    && worksRouteFile.includes('.map(({ id, title, type, at }) => ({ id, title, type, at }))'),
    '作品路由：recent 最多 5 条且只回 id/title/type/at（无路径）');
  ok(worksRouteFile.includes('groupCount:') && worksRouteFile.includes('hiddenCount:'),
    '作品路由：GET 回 groupCount/hiddenCount/recent');
  ok(cssBlock.includes('.qbw-mobile-works') && cssBlock.includes('.qbw-mobile-works-row')
    && cssBlock.includes('.qbw-mobile-works-title'), 'CSS：作品卡容器/行/标题样式在');
  ok(!/#[0-9a-fA-F]{3,8}\b/.test(cssBlock.slice(cssBlock.indexOf('.qbw-mobile-works'), cssBlock.indexOf('.qbw-mobile-works') + 600)),
    'CSS：作品卡不写死颜色');

  // ── 4. 装配契约（index/register 源码）────────────────────────────────
  ok(indexFile.includes("import { createMobileStore } from '../../../src/mobile/store.js'"), '装配：引入 createMobileStore');
  ok(indexFile.includes("import { createMobileGateway } from './mobile-gateway.js'"), '装配：引入 gateway');
  ok(indexFile.includes("import { createMobileChatBridge } from './mobile-chat.js'"), '装配：引入聊天桥');
  ok(indexFile.includes("import { createMobileControl } from './mobile-control.js'"), '装配：引入控制面');
  ok(indexFile.includes("createMobileStore({ root: DATA_HOME, mobileRoot: path.join(DATA_HOME, 'mobile') })"),
    '装配：store root=数据根 + mobileRoot 显式（不叠两层 mobile）');
  ok(indexFile.includes('onRecord: (record) => { try { mobileOnRecord?.(record); } catch {} }'),
    '装配：console-chat 的 onRecord 可变转接');
  ok(indexFile.includes('mobileOnRecord = (record) => { try { stack.chat.onRecord(record); } catch {} }'),
    '装配：聊天桥建好后才设置扇出');
  ok(indexFile.includes("'MOBILE_ACTION_UNKNOWN'") && indexFile.includes('control.onAction(args)'),
    '装配：先 chat 后 control 的组合动作');
  ok(indexFile.includes('async function rebuildMobile(nextConfig)') && indexFile.includes('await previous.stop()'),
    '装配：rebuildMobile 先停旧网关');
  ok(indexFile.includes('mobileInitial?.config?.enabled === true'), '装配：只有 enabled=true 才启动网关');
  ok(indexFile.includes('void mobileGateway?.stop()'), '装配：ctx.effect 里关网关');
  ok(indexFile.includes('mobileGateway: () => mobileGateway') && indexFile.includes('rebuildMobile,'),
    '装配：路由拿到 gateway getter 与 rebuildMobile');
  ok(registerFile.includes("import { createMobileHandler } from './mobile.js'"), '路由：register 引入 mobile handler');
  ok(registerFile.includes("if (pathname === `${API_PREFIX}/mobile`)"), '路由：挂 /api/mobile');
  ok(registerFile.includes('mobileGateway: deps.mobileGateway') && registerFile.includes('rebuildMobile: deps.rebuildMobile'),
    '路由：把手机端依赖透传给 handler');
  const startupCount = (indexFile.match(/mobileStore\.startup\(\)/g) ?? []).length;
  ok(startupCount === 2 && /enabled === true[\s\S]{0,200}mobileStore\.startup\(\)/.test(indexFile),
    '装配：startup 只在 enabled 分支（不写 data/mobile）');

  // ── 5. 路由契约 ─────────────────────────────────────────────────────
  const NOW = Date.UTC(2026, 11, 7, 3, 0, 0);
  const IDENTITY = {
    fingerprint: 'a'.repeat(32), storage: 'dpapi', encrypted: true, hardened: true,
    publicKey: 'PUBKEY', createdAt: '2026-12-06T00:00:00.000Z',
  };
  const DEVICES = [
    { id: 'dev-aaaaaaaaaaaaaaaaaa', name: '主人的手机', state: 'active', createdAt: '2026-12-06T00:00:00.000Z', lastSeenAt: '2026-12-07T01:00:00.000Z', revokedAt: 0, ed25519Pub: 'PUBKEY', ua: 'UA', pairId: 'PID' },
    { id: 'dev-bbbbbbbbbbbbbbbbbb', name: '旧手机', state: 'active', createdAt: '2026-12-05T00:00:00.000Z', lastSeenAt: '', revokedAt: NOW, ed25519Pub: '', ua: 'UA' },
  ];
  const PENDING = [{ id: 'dev-cccccccccccccccccc', name: '新手机', createdAt: '2026-12-07T02:59:00.000Z', expiresAt: '2026-12-07T03:04:00.000Z', pairCode: '012345', hasTicket: true, expired: false }];
  const AUDIT = [{ at: '2026-12-07T02:00:00.000Z', action: 'pair-code', ok: true, code: '', deviceId: '', note: '', meta: { ip: '1.2.3.4' } }];
  const APP = {
    version: '1.16.0', versionCode: 11600, size: 12345678,
    sha256: 'b'.repeat(64), notes: '更新说明', at: '2026-12-07T00:00:00.000Z', fileName: 'genzai-1.16.0.apk',
  };

  function makeHarness(opts = {}) {
    const config = { mobile: { ...DEFAULT_MOBILE, ...(opts.mobile ?? {}) } };
    const saved = [];
    const saveQqConfig = (incoming) => {
      if (opts.conflict) return { conflict: true };
      saved.push(incoming);
      if (incoming?.mobile) config.mobile = { ...config.mobile, ...incoming.mobile };
      return { config: {} };
    };
    const calls = {
      createPairing: 0, confirm: [], cancel: [], rename: [], revoke: [], revokeAll: 0,
      status: 0, readDevices: 0, readAudit: 0, rebuild: 0, start: 0, stop: 0, appVersion: 0,
    };
    const gateway = {
      service: {
        createPairing: () => {
          calls.createPairing += 1;
          return {
            ok: true, pairId: 'A'.repeat(22), secret: 'A'.repeat(43),
            expiresAt: Date.now() + 300_000, pairingWindowSec: 300,
            fingerprint: IDENTITY.fingerprint, serverEd25519Pub: IDENTITY.publicKey,
          };
        },
        listPending: () => (opts.enabled === false ? [] : PENDING),
        confirmPairing: (id) => { calls.confirm.push(id); return { ok: true, device: { id } }; },
        cancelPairing: (id) => { calls.cancel.push(id); return { ok: true }; },
        renameDevice: (id, name) => { calls.rename.push({ id, name }); return { ok: true, already: false, device: { id, name } }; },
        revokeDevice: (id) => { calls.revoke.push(id); return { ok: true, already: false, notice: { sig: 'SECRETSIG' } }; },
        revokeAll: () => { calls.revokeAll += 1; return { ok: true, removed: 2, notices: [{ sig: 'S' }, { sig: 'S' }] }; },
      },
      status: () => {
        calls.status += 1;
        return {
          enabled: config.mobile.enabled === true, running: opts.running === true,
          port: config.mobile.port, lanUrls: opts.noLan ? [] : ['http://192.168.1.5:3199/m/'],
          tailnetUrls: opts.tailnetUrls ?? [],
          onlineDevices: opts.onlineDevices ?? ['dev-aaaaaaaaaaaaaaaaaa'],
          identity: IDENTITY, lastError: opts.lastError ?? '',
        };
      },
      appVersion: () => {
        calls.appVersion += 1;
        return opts.noApp ? null : { ...APP };
      },
      start: async () => { calls.start += 1; return { ok: true, port: 3199 }; },
      stop: async () => { calls.stop += 1; return { ok: true }; },
    };
    const store = {
      readDevices: () => { calls.readDevices += 1; return { ok: true, devices: DEVICES, counts: { active: 1, pending: 1, revoked: 1, total: 2 } }; },
      readAudit: (limit) => { calls.readAudit += 1; return AUDIT.slice(-limit); },
      audit: () => true,
    };
    const rebuildResults = Array.isArray(opts.rebuild) ? [...opts.rebuild] : null;
    const rebuildMobile = async () => {
      calls.rebuild += 1;
      if (rebuildResults?.length) return rebuildResults.shift();
      return opts.rebuildResult ?? { ok: true, started: { ok: true, port: 3199 }, warnings: [] };
    };
    const responses = [];
    const handler = createMobileHandler({
      json: (res, status, body) => { responses.push({ status, body }); },
      readBody: async (req) => req.__raw ?? '',
      readQqConfig: () => ({ config }),
      saveQqConfig,
      readMobileConfigFromDisk: opts.readMobileConfigFromDisk,
      saveMobileConfig: opts.saveMobileConfig,
      mobileStore: store,
      mobileGateway: gateway,
      rebuildMobile,
      connectTcpFn: opts.connectTcp ?? (async () => true),
      lanAddressesFn: opts.lanAddresses ?? (() => [{ address: '192.168.1.5', family: 'IPv4' }]),
      // P65-R15：出门检测（fake 探测，不真跑 sc/tailscale 命令）。
      tailscaleStatus: async () => ({
        installed: false, running: false, loggedIn: false, addresses: [],
        hint: '电脑上还没装 Tailscale：去 tailscale.com/download 装 Windows 版',
        checkedAt: '2026-12-12T00:00:00.000Z',
        ...(opts.tailscale || {}),
      }),
      pluginLog: () => {},
    });
    return { handler, config, calls, saved, responses, gateway, store };
  }

  async function call(h, method, body, raw) {
    const req = { method, __raw: raw !== undefined ? raw : (body === undefined ? '' : JSON.stringify(body)) };
    await h.handler(req, {}, new URL('http://127.0.0.1/dsh-genzai-sim-agi/api/mobile'));
    return h.responses.at(-1);
  }

  // 5a) GET 关闭：不读盘、不泄漏、app 仍可选返回。
  {
    const h = makeHarness();
    const res = await call(h, 'GET');
    ok(res.status === 200 && res.body.ok === true, 'GET：ok');
    ok(res.body.enabled === false && res.body.running === false, 'GET 关闭：enabled/running=false');
    ok(h.calls.readDevices === 0 && h.calls.readAudit === 0 && h.calls.status === 0,
      'GET 关闭：不读 store/gateway 状态（不建 data/mobile）');
    ok(Array.isArray(res.body.devices) && res.body.devices.length === 0, 'GET 关闭：设备列表为空');
    ok(res.body.identity === null, 'GET 关闭：不生成身份');
    ok(res.body.settings?.enabled === false && res.body.settings.allowPublicPeer === false, 'GET：settings 公开视图');
    ok(Array.isArray(res.body.warnings), 'GET：warnings 数组');
    ok(Object.keys(res.body).sort().join(',') === 'app,audit,deviceCounts,devices,enabled,gatewayMode,identity,lanUrls,lastError,ok,pending,port,remote,running,settings,tailnetUrls,tailscale,warnings',
      'GET：字段白名单（新增 app/tailscale，其余不变）');
    ok(h.calls.appVersion === 1, 'GET 关闭：仍读一次 app 版本（只读 version.json）');
    ok(res.body.tailscale?.installed === false && res.body.tailscale?.loggedIn === false,
      'GET 关闭：仍给 Tailscale 检测（未安装）');
    ok(res.body.tailscale?.hint.includes('还没装'), 'GET 关闭：未安装给安装说明');
    ok(!JSON.stringify(res.body.tailscale).includes('8.8.8.8'), 'GET：检测不含公网 IP');
    const keys = allKeys(res.body).filter((key) => BANNED_KEYS.test(key));
    ok(keys.length === 0, 'GET 关闭：无密钥/路径键', keys.join(','));
  }

  // 5b) GET 开启：白名单身份/设备/待确认/审计/在线/app。
  {
    const h = makeHarness({
      mobile: { enabled: true }, running: true,
      tailnetUrls: ['http://100.64.0.2:3199/m/'],
      // P65-R15：装了/登录了 → 页面能显示 tailnet 地址（fake 探测）。
      tailscale: { installed: true, running: true, loggedIn: true, addresses: ['100.64.0.2', 'fd7a:115c:a1e0::1'] },
    });
    const res = await call(h, 'GET');
    ok(res.body.enabled === true && res.body.running === true, 'GET 开启：状态正确');
    ok(Object.keys(res.body.identity).sort().join(',') === 'encrypted,fingerprint,hardened,storage', 'GET：identity 只白名单');
    ok(res.body.identity.fingerprint === IDENTITY.fingerprint, 'GET：指纹可见');
    ok(!JSON.stringify(res.body).includes('PUBKEY'), 'GET：服务端公钥不进响应');
    ok(res.body.devices.length === 2 && res.body.devices.every((d) => Object.keys(d).sort().join(',') === 'createdAt,id,lastSeenAt,name,online,revokedAt,state'),
      'GET：设备白名单 + online');
    ok(res.body.devices[0].online === true && res.body.devices[1].online === false, 'GET：在线设备来自 SSE 在线列表');
    ok(!JSON.stringify(res.body).includes('ed25519Pub') && !JSON.stringify(res.body).includes('"ua"') && !JSON.stringify(res.body).includes('pairId'),
      'GET：设备公钥/UA/pairId 不出现');
    ok(res.body.devices[1].state === 'revoked', 'GET：撤销设备标 revoked');
    ok(res.body.pending.length <= 1 && res.body.pending[0].pairCode === '012345', 'GET：pending 0–1 行且带 6 位码');
    ok(res.body.audit.length === 1 && Object.keys(res.body.audit[0]).sort().join(',') === 'action,at,code,deviceId,note,ok', 'GET：审计白名单（meta/IP 去掉）');
    ok(res.body.deviceCounts.active === 1 && res.body.deviceCounts.revoked === 1, 'GET：设备计数');
    ok(res.body.lanUrls[0] === 'http://192.168.1.5:3199/m/', 'GET：局域网地址');
    ok(res.body.tailnetUrls[0] === 'http://100.64.0.2:3199/m/', 'GET：Tailscale 地址');
    ok(res.body.tailscale?.installed === true && res.body.tailscale?.running === true && res.body.tailscale?.loggedIn === true,
      'GET：Tailscale 检测（已装/在跑/已登录）');
    ok(res.body.tailscale?.addresses?.length === 2 && res.body.tailscale.addresses[0] === '100.64.0.2',
      'GET：检测给 tailnet 地址（IPv4 在前）');
    ok(!JSON.stringify(res.body.tailscale).includes('192.168.1.5'), 'GET：检测不含局域网地址');
    ok(res.body.tailscale?.checkedAt === '2026-12-12T00:00:00.000Z', 'GET：检测带 checkedAt（缓存时间）');
    ok(res.body.remote?.enabled === false && res.body.remote?.allowTailnet === true, 'GET：remote 默认关/允许 Tailscale');
    ok(res.body.app?.version === '1.16.0' && res.body.app?.size === APP.size && res.body.app?.sha256 === APP.sha256,
      'GET：安卓壳更新行（版本/大小/SHA-256）');
    ok(res.body.app?.url === 'http://192.168.1.5:3199/m/api/app/download', 'GET：更新行下载地址（LAN）');
    ok(res.body.app?.tailnetUrl === 'http://100.64.0.2:3199/m/api/app/download', 'GET：更新行下载地址（Tailscale）');
    ok(!JSON.stringify(res.body.app).includes('genzai-1.16.0.apk'), 'GET：更新行不回文件名');
    ok(!BANNED_TEXT.test(JSON.stringify(res.body.app)), 'GET：更新行不含路径/密钥');
  }

  // 5c) 没有安装包时 app=null（页面显示空态）。
  {
    const h = makeHarness({ mobile: { enabled: true }, running: true, noApp: true });
    const res = await call(h, 'GET');
    ok(res.body.app === null, 'GET：没有 version.json → app=null（页面空态）');
  }

  // 5d) POST 未知动作 / 非 GET/POST / 非法 JSON。
  {
    const h = makeHarness();
    const unknown = await call(h, 'POST', { action: 'nope' });
    ok(unknown.status === 400 && unknown.body.code === 'MOBILE_ACTION_UNKNOWN', 'POST：未知动作 → MOBILE_ACTION_UNKNOWN');
    const method = await call(h, 'PUT');
    ok(method.status === 405, 'POST：PUT → 405');
    const bad = await call(h, 'POST', undefined, '{not json');
    ok(bad.status === 400 && bad.body.ok === false, 'POST：非法 JSON → 400');
    ok(!JSON.stringify(h.responses).includes('C:\\\\'), 'POST：错误无路径');
  }

  // 5e) enable / disable / settings 保存 + 重建。
  {
    const h = makeHarness();
    const enable = await call(h, 'POST', { action: 'enable' });
    ok(enable.status === 200 && enable.body.enabled === true, 'enable：保存打开');
    ok(h.saved.length === 1 && h.saved[0].mobile.enabled === true, 'enable：saveQqConfig 只写 mobile');
    ok(h.calls.rebuild === 1, 'enable：触发 rebuild');
    const beforeDisable = h.calls.readDevices;
    const disable = await call(h, 'POST', { action: 'disable' });
    ok(disable.status === 200 && disable.body.enabled === false, 'disable：保存关闭');
    ok(h.calls.rebuild === 2 && h.calls.readDevices === beforeDisable, 'disable：rebuild 且关闭后不读设备');
  }
  {
    const h = makeHarness({ mobile: { enabled: true }, running: true });
    const res = await call(h, 'POST', { action: 'enable' });
    ok(res.status === 200 && res.body.already === true, 'enable 已开：already=true');
    ok(h.calls.rebuild === 0 && h.saved.length === 0, 'enable 已开：0 保存/0 重建');
  }
  {
    const h = makeHarness({ mobile: { enabled: false }, running: false });
    const res = await call(h, 'POST', { action: 'disable' });
    ok(res.status === 200 && res.body.already === true, 'disable 已关：already=true');
    ok(h.calls.rebuild === 0 && h.saved.length === 0, 'disable 已关：0 保存/0 重建');
  }
  {
    const fastSaved = [];
    const h = makeHarness({
      readMobileConfigFromDisk: () => ({ config: { ...DEFAULT_MOBILE }, warnings: [] }),
      saveMobileConfig: (next) => { fastSaved.push(next); return { ok: true, config: next }; },
    });
    const res = await call(h, 'POST', { action: 'enable' });
    ok(res.status === 200, 'enable 快路径：200');
    ok(fastSaved.length === 1 && fastSaved[0].enabled === true, 'enable 快路径：saveMobileConfig 收到 enabled=true');
    ok(h.saved.length === 0, 'enable 快路径：不调用 saveQqConfig');
  }
  {
    const h = makeHarness();
    const res = await call(h, 'POST', { action: 'settings', settings: { port: 70000, maxDevices: 99, imageMaxBytes: 1024, pairingWindowSec: 30, bogus: 'x' } });
    ok(res.status === 200, 'settings：保存成功');
    const written = h.saved[0].mobile;
    ok(Object.keys(written).sort().join(',') === [...MOBILE_CONFIG_KEYS].sort().join(','), 'settings：只写已知键');
    ok(written.port === DEFAULT_MOBILE.port && written.maxDevices === 8, 'settings：端口/设备上限归一');
    ok(written.imageMaxBytes === 64 * 1024 && written.pairingWindowSec === 60, 'settings：图片/配对窗口钳制');
    ok(written.enabled === false, 'settings：不改变 enabled');
  }
  {
    // 出门连接：只改 remote.* 也走同一保存/重建，不新增动作。
    const h = makeHarness({ mobile: { enabled: true }, running: true });
    const res = await call(h, 'POST', { action: 'settings', settings: { remote: { enabled: true, allowTailnet: true } } });
    ok(res.status === 200 && res.body.remote?.enabled === true, 'settings：出门连接保存');
    ok(h.calls.rebuild === 1, 'settings：出门连接触发重建（即时生效）');
    ok(h.saved[0].mobile.remote.enabled === true, 'settings：remote.enabled 写盘');
  }
  {
    const h = makeHarness({ conflict: true });
    const res = await call(h, 'POST', { action: 'enable' });
    ok(res.status === 409 && res.body.code === 'CONFIG_STALE', 'settings：配置冲突 → CONFIG_STALE 409');
    ok(h.calls.rebuild === 0, 'settings：冲突时不重建');
  }
  {
    const h = makeHarness({ rebuildResult: { ok: false, code: 'MOBILE_PORT_IN_USE' } });
    const res = await call(h, 'POST', { action: 'enable' });
    ok(res.status === 500 && res.body.code === 'MOBILE_PORT_IN_USE', 'enable 失败：端口占用报错');
    ok(h.saved.length === 2 && h.saved[1].mobile.enabled === false, 'enable 失败：回滚 enabled=false');
    ok(h.calls.rebuild === 2, 'enable 失败：回滚后重建（保持关闭）');
    ok(!JSON.stringify(res.body).includes('C:\\\\'), 'enable 失败：无路径');
  }
  {
    const h = makeHarness({ rebuildResult: { ok: true, started: { ok: false, code: 'MOBILE_PORT_IN_USE' }, warnings: [] } });
    const res = await call(h, 'POST', { action: 'enable' });
    ok(res.status === 500 && res.body.code === 'MOBILE_PORT_IN_USE' && h.saved.at(-1).mobile.enabled === false,
      'enable 启动失败：回滚为关闭');
  }

  // 5f) pair：只回 SVG，不回 secret。
  {
    const off = makeHarness();
    const res = await call(off, 'POST', { action: 'pair' });
    ok(res.status === 409 && res.body.code === 'MOBILE_GATEWAY_OFF', 'pair：关闭时拒绝');
    ok(off.calls.createPairing === 0, 'pair：关闭时不生成 secret');
  }
  {
    const h = makeHarness({ mobile: { enabled: true } });
    const originalToString = qrcodeModule.toString;
    const captured = [];
    qrcodeModule.toString = async (text, opts) => {
      captured.push({ text, opts });
      return originalToString.call(qrcodeModule, text, opts);
    };
    try {
      const res = await call(h, 'POST', { action: 'pair' });
      ok(res.status === 200 && res.body.ok === true, 'pair：成功');
      ok(String(res.body.svg).startsWith('<svg') && String(res.body.svg).length > 300, 'pair：返回 SVG');
      ok(res.body.url === 'http://192.168.1.5:3199/m/', 'pair：url 来自 lanUrls');
      ok(Number.isFinite(new Date(res.body.expiresAt).getTime()), 'pair：expiresAt 是 ISO');
      ok(res.body.pairingWindowSec === 300, 'pair：窗口秒数');
      const qrText = captured[0]?.text ?? '';
      ok(qrText.startsWith('http://192.168.1.5:3199/m/#pair='),
        'pair：二维码内容是 url#pair=（手机相机扫出来直接打开 PWA）');
      ok(captured[0]?.opts?.type === 'svg' && captured[0]?.opts?.width === 220,
        'pair：二维码入参 type=svg / width=220');
      const decoded = decodePairPayload(qrText);
      ok(decoded.ok === true, 'pair：二维码可被 decodePairPayload 解出');
      ok(decoded.payload?.url === 'http://192.168.1.5:3199/m/'
        && decoded.payload?.fingerprint === IDENTITY.fingerprint
        && decoded.payload?.v === 1, 'pair：payload 的 url/指纹/版本正确');
      ok(!JSON.stringify(res.body).includes(decoded.payload?.secret ?? 'x'),
        'pair：secret 不在 JSON 响应里（只在二维码 SVG 里）');
      ok(!JSON.stringify(res.body).includes(IDENTITY.publicKey) && !JSON.stringify(res.body).includes('pendingToken'),
        'pair：不回服务端公钥/pendingToken');
      const regen = await call(h, 'POST', { action: 'regen' });
      ok(regen.status === 200 && h.calls.createPairing === 2, 'regen：重新生成（旧码由 service 作废）');
      ok(captured.length === 2 && captured[1].text.startsWith('http://192.168.1.5:3199/m/#pair='),
        'regen：同样 url#pair= 形式');
      // P57-R18-fix1：复制链接走 pair-link，必须等于最近一次二维码内容（含 #pair=），且能解出 payload。
      const link = await call(h, 'POST', { action: 'pair-link' });
      ok(link.status === 200 && link.body.ok === true, 'pair-link：成功');
      ok(String(link.body.url) === captured[1].text, 'pair-link：与最近一次二维码内容一致');
      ok(String(link.body.url).startsWith('http://192.168.1.5:3199/m/#pair='), 'pair-link：带 #pair= 片段');
      const linked = decodePairPayload(String(link.body.url || ''));
      ok(linked.ok === true && linked.payload?.url === 'http://192.168.1.5:3199/m/',
        'pair-link：链接能被 PWA 解出 url');
      ok(!JSON.stringify(res.body).includes(linked.payload?.secret ?? 'x'),
        'pair-link：链接只在显式动作里出现，pair 响应仍不含 secret');
    } finally {
      qrcodeModule.toString = originalToString;
    }
  }
  {
    const h = makeHarness({ mobile: { enabled: true }, noLan: true, lanAddresses: () => [] });
    const res = await call(h, 'POST', { action: 'pair' });
    ok(res.status === 409 && res.body.code === 'MOBILE_NO_LAN', 'pair：无局域网地址 → MOBILE_NO_LAN');
  }
  {
    const h = makeHarness({ mobile: { enabled: true } });
    h.gateway.service.createPairing = () => ({ ok: false, code: 'MOBILE_INTERNAL', status: 500, error: '没生成', hint: '重试' });
    const res = await call(h, 'POST', { action: 'pair' });
    ok(res.status === 500 && res.body.code === 'MOBILE_INTERNAL' && res.body.hint === '重试', 'pair：service 失败原样回 code/hint');
  }

  // 5g) 设备动作（确认/取消/改名/撤销/全部踢出）。
  {
    const off = makeHarness();
    const res = await call(off, 'POST', { action: 'revoke-all' });
    ok(res.status === 409 && res.body.code === 'MOBILE_GATEWAY_OFF', '设备：关闭时拒绝');
    ok(off.calls.revokeAll === 0, '设备：关闭时不写');
  }
  {
    const h = makeHarness({ mobile: { enabled: true } });
    const confirm = await call(h, 'POST', { action: 'confirm-pair', deviceId: 'dev-cccccccccccccccccc' });
    ok(confirm.status === 200 && confirm.body.ok === true && h.calls.confirm[0] === 'dev-cccccccccccccccccc', 'confirm-pair：调 service');
    const cancel = await call(h, 'POST', { action: 'cancel-pair', deviceId: 'dev-cccccccccccccccccc' });
    ok(cancel.status === 200 && h.calls.cancel[0] === 'dev-cccccccccccccccccc', 'cancel-pair：调 service');
    const rename = await call(h, 'POST', { action: 'rename', deviceId: 'dev-aaaaaaaaaaaaaaaaaa', name: ' 我的手机 ' });
    ok(rename.status === 200 && rename.body.ok === true && rename.body.name === '我的手机', 'rename：成功且去掉首尾空格');
    ok(h.calls.rename[0].id === 'dev-aaaaaaaaaaaaaaaaaa' && h.calls.rename[0].name === '我的手机', 'rename：service 收到 id 与新名字');
    const renameMissing = await call(h, 'POST', { action: 'rename', deviceId: 'dev-aaaaaaaaaaaaaaaaaa', name: '   ' });
    ok(renameMissing.status === 409 && renameMissing.body.code === 'MOBILE_STATE_CONFLICT', 'rename：空名字 → 状态冲突');
    const renameNoId = await call(h, 'POST', { action: 'rename', name: 'x' });
    ok(renameNoId.status === 409 && renameNoId.body.code === 'MOBILE_STATE_CONFLICT', 'rename：缺 deviceId → 状态冲突');
    const revoke = await call(h, 'POST', { action: 'revoke', deviceId: 'dev-aaaaaaaaaaaaaaaaaa' });
    ok(revoke.status === 200 && revoke.body.notice === true, 'revoke：只回有没有签名通知');
    ok(!JSON.stringify(revoke.body).includes('SECRETSIG') && !JSON.stringify(revoke.body).includes('sig'), 'revoke：不回签名内容');
    const all = await call(h, 'POST', { action: 'revoke-all' });
    ok(all.status === 200 && all.body.removed === 2 && all.body.notices === 2, 'revoke-all：次数正确（不回签名）');
    const missing = await call(h, 'POST', { action: 'revoke' });
    ok(missing.status === 409 && missing.body.code === 'MOBILE_STATE_CONFLICT', 'revoke：缺 deviceId → 状态冲突');
    const failHarness = makeHarness({ mobile: { enabled: true } });
    failHarness.gateway.service.renameDevice = () => ({
      ok: false, code: 'MOBILE_PAIR_NOT_FOUND', status: 404, error: '设备不存在', hint: '刷新列表',
    });
    const failed = await call(failHarness, 'POST', { action: 'rename', deviceId: 'dev-aaaaaaaaaaaaaaaaaa', name: 'x' });
    ok(failed.status === 404 && failed.body.code === 'MOBILE_PAIR_NOT_FOUND' && failed.body.hint === '刷新列表',
      'rename：service 失败原样回 code/hint');
    const failConfirm = makeHarness({ mobile: { enabled: true } });
    failConfirm.gateway.service.confirmPairing = () => ({
      ok: false, code: 'MOBILE_PAIR_NOT_FOUND', status: 404, error: '配对码不对', hint: '重新生成',
    });
    const failedConfirm = await call(failConfirm, 'POST', { action: 'confirm-pair', deviceId: 'dev-cccccccccccccccccc' });
    ok(failedConfirm.status === 404 && failedConfirm.body.code === 'MOBILE_PAIR_NOT_FOUND' && failedConfirm.body.hint === '重新生成',
      'confirm-pair：service 失败原样回 code/hint');
  }

  // 5h) test。
  {
    const h = makeHarness({ mobile: { enabled: true }, connectTcp: async (host, port) => host === '192.168.1.5' && port === 3199 });
    const res = await call(h, 'POST', { action: 'test' });
    ok(res.status === 200 && res.body.reachable === true, 'test：能连上');
    ok(res.body.url === 'http://192.168.1.5:3199/m/', 'test：回 url');
    const noLan = makeHarness({ mobile: { enabled: true }, noLan: true, lanAddresses: () => [] });
    const res2 = await call(noLan, 'POST', { action: 'test' });
    ok(res2.status === 409 && res2.body.code === 'MOBILE_NO_LAN', 'test：无 LAN → MOBILE_NO_LAN');
  }

  // 5i) 全局不泄漏：所有响应无密钥/路径。
  {
    const h = makeHarness({ mobile: { enabled: true } });
    await call(h, 'GET');
    await call(h, 'POST', { action: 'pair' });
    await call(h, 'POST', { action: 'test' });
    await call(h, 'POST', { action: 'rename', deviceId: 'dev-aaaaaaaaaaaaaaaaaa', name: '手机' });
    await call(h, 'POST', { action: 'revoke', deviceId: 'dev-aaaaaaaaaaaaaaaaaa' });
    await call(h, 'POST', { action: 'nope' });
    const text = JSON.stringify(h.responses);
    ok(!BANNED_TEXT.test(text), '泄漏：响应串无 seed/secret/pendingToken/公钥/路径');
    ok(!text.includes('1.2.3.4'), '泄漏：审计 meta 里的 IP 不回');
    ok(!text.includes('genzai-1.16.0.apk'), '泄漏：更新行不回安装包文件名');
  }
} finally {
  // 本测试不落盘，无需清理。
}

if (failures > 0) {
  console.error(`\n✗ test-mobile-desktop-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-mobile-desktop-ui 通过（四块/更新行/折叠参数/在线/改名/布局矩阵/作品回收站与分组卡/装配/路由契约）');
