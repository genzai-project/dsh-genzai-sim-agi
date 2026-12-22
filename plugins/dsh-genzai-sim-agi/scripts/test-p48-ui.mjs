#!/usr/bin/env node
/**
 * P48-R7：三页（开关 / 记忆 / 用量）+ 顶栏胶囊的**静态结构门禁**。
 *
 * 只钉结构 / 文案 / 配置，不钉像素：
 *   - 顶栏七个子系统胶囊（P73-S7 加「微信」、P80-S9 加「游戏」，跟 catalog 顺序）、旧四胶囊文案已移除、状态/用量 class 与数据源；
 *   - 开关页顺序 总控 → 进程 → 状态卡，合并卡的 class，旧 FaceStrip/FaceBoard 不再渲染；
 *   - 记忆页四页签、默认瞬时、数字生命卡按钮、填满 class、回放配置、岛屿/回放退出键；
 *   - 用量页八卡（P73-S5 加微信桶、P80-S9 加游戏桶）+ 总额 hero + 保存总额、KeyRow 默认收起；
 *   - CSS 卫生：顶栏 min-height、滚动条槽位、P48 新块都在 .qbw-v3 下且网格子卡无 height:100%。
 *
 * 像素/尺寸由 `ui-page-budget.mjs`（非门禁）量，不在本文件里断言。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const UI = 'plugins/dsh-genzai-sim-agi/src-ui/';
const SRC = 'plugins/dsh-genzai-sim-agi/scripts/';

const app = read(UI + '17-app.js');
const overview = read(UI + '07-overview.js');
const processes = read(UI + '07b-processes.js');
const memory = read(UI + '11b-memory-v2.js');
const consoleChat = read(UI + '11c-console-chat.js');
const token = read(UI + '14-token.js');
const schema = read(UI + '05-schema.js');
const css = read(UI + 'console.css');
const renderTest = read(SRC + 'test-ui-render.mjs');
const contractTest = read(SRC + 'test-client-contract.mjs');

const ok = (cond, msg) => assert.ok(cond, msg);

// ── 1. 顶栏七胶囊（P73-S7 加 wechat、P80-S9 加 game；顺序跟 src/subsystems/catalog.js）──────────
const pillIds = [...app.matchAll(/\{ id: "(main|qq|wechat|bili|work|paint|game)", name: "/g)].map((m) => m[1]);
ok(pillIds.length === 7 && new Set(pillIds).size === 7, `顶栏应有七个子系统胶囊，实际：${pillIds.join(',')}`);
ok(pillIds.join(',') === 'main,qq,wechat,bili,work,paint,game', `顶栏胶囊顺序应与 catalog 一致（main/qq/wechat/bili/work/paint/game）：${pillIds.join(',')}`);
for (const id of ['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'game']) {
  ok(pillIds.includes(id), `顶栏缺少子系统胶囊：${id}`);
}
for (const old of ['QQ 在线', 'SnowLuma 已连', 'B站 在跑', '今日花费']) {
  ok(!app.includes(old), `顶栏仍有旧胶囊文案：${old}`);
}
ok(app.includes('qbw-pill-state') && app.includes('qbw-pill-usage'), '顶栏胶囊缺少开/关 chip 或今日用量 class');
ok(app.includes('budget?.usage?.[item.id]') && app.includes('budget.usage'), '顶栏胶囊没有从 budget.usage 取今日用量');
ok(app.includes('"aria-label": pill.aria'), '顶栏胶囊缺少 aria-label');
// P77-S7：顶栏胶囊颜色/状态一律来自共享真值表（关闭/启动中/待任务/无法确认=中性；启用未跑=黄；真实失败=红）。
ok(
  app.includes('truth = deriveSubsystemStatus({') && app.includes('truth = deriveQqStatus({') && app.includes('truth = deriveWechatStatus({')
    && app.includes('const tone = truth.tone || ""') && !app.includes('oldRunning ? "warn"'),
  '顶栏胶囊应走共享真值表（data-tone/data-state-key），不再用旧 error/oldRunning 公式',
);
ok(app.includes('enabled ? "开" : ""'), '顶栏胶囊状态文案不是 开/空（关闭不再显示「关」）');
ok(app.includes('const usageText = hasUsage ? `¥${cost.toFixed(2)}` : "—";'), '顶栏胶囊拿不到预算时没有显示「—」');

// ── 2. 开关页结构 ────────────────────────────────────────────────────────────
// 顺序只看 07 的返回块（注释里也会出现「状态 · 参数 · 上下文」，不能拿全文 indexOf）。
const returnBlock = overview.slice(overview.indexOf('className: "qbw-p48-overview"'));
const iSubsys = returnBlock.indexOf('subsystemCard,');
// 「进程启动」文案在 07b；开关页的渲染顺序看 07 里的 ProcessStartCard 插在哪。
const iProc = returnBlock.indexOf('h(ProcessStartCard,');
const iStatus = returnBlock.indexOf('statusCard);');
ok(iSubsys >= 0 && iProc > iSubsys && iStatus > iProc, '开关页顺序必须是 总控 → 进程 → 状态 · 参数 · 上下文');
ok(overview.includes('总控 · 七个子系统'), '总控卡标题缺失（P80-S9 七子系统口径）');
ok(overview.includes('"h4", null, "状态 · 参数 · 上下文"'), '合并卡标题缺失');
ok(processes.includes('进程启动'), '进程卡缺少「进程启动」标题');
for (const cls of ['qbw-p48-status-card', 'qbw-p48-param-table', 'qbw-p48-context-table', 'qbw-p48-now']) {
  ok(overview.includes(cls), `开关页合并卡缺少：${cls}`);
}
ok(overview.includes('qbw-subsys-grid') && overview.includes('qbw-subsys-tile'), '开关页总控网格/tile 不应被删');
ok(processes.includes('qbw-launch-row'), '开关页进程行 qbw-launch-row 不应被删');
ok(!overview.includes('h(FaceStrip'), '开关页仍渲染独立 FaceStrip');
ok(!overview.includes('h(FaceBoard'), '开关页仍渲染独立 FaceBoard');
ok(overview.includes('h(StatusCard'), '状态卡没有复用 StatusCard 四格');
ok(overview.includes('metricCards') && overview.includes('contextRows'), '状态卡没有复用运行参数/上下文数据');

// ── 3. 记忆页结构 ────────────────────────────────────────────────────────────
const layersMatch = memory.match(/const MEM_LAYERS = \[([\s\S]*?)\];/);
ok(layersMatch, '找不到 MEM_LAYERS');
const layerBlock = layersMatch[1];
ok(!layerBlock.includes('digital'), 'MEM_LAYERS 不应再有 digital 页签');
const layerIds = [...layerBlock.matchAll(/\["([a-z]+)",/g)].map((m) => m[1]);
ok(
  layerIds.length === 4 && layerIds.join(',') === 'transient,short,long,critical',
  `MEM_LAYERS 应为 4 项（瞬时/短时/长时/关键），实际：${layerIds.join(',')}`,
);
ok(memory.includes('initialLayer = "transient"'), '记忆页默认层不是瞬时');
ok(memory.includes('qbw-p48-mem-digital') && memory.includes('数字生命卡'), '缺少「数字生命卡」按钮');
ok(memory.includes('← 返回记忆'), '数字生命卡缺少「返回记忆」入口');
ok(memory.includes('qbw-p48-mem-fill'), '缺少瞬时填满 body class');
ok(memory.includes('consoleReplay: true'), 'MEM_UI_DEFAULTS 缺少 consoleReplay: true');
ok(memory.includes('consoleReplay: raw.consoleReplay !== false'), '旧配置缺 consoleReplay 时没有默认开');
ok(schema.includes('characterHome.memoryUi.consoleReplay'), 'MEMORY_UI_FIELDS 缺少空闲回放配置项');
ok(schema.includes('MEMORY_UI_FIELDS'), '找不到 MEMORY_UI_FIELDS');
ok(memory.includes('qbw-mem-seg') && memory.includes('MEM_LAYERS.map'), '记忆页签渲染缺失');
// P52-R6：页签行固定在页头（在汇总/四卡之前）；1–2 条小轮次并进「当日流水」。
ok(memory.indexOf('className: "qbw-mem-switchrow"') < memory.indexOf('className: "qbw-p48-mem-summary"')
  && memory.indexOf('className: "qbw-mem-switchrow"') < memory.indexOf('className: "qbw-mem-cards"'),
'memory 页签行没有固定在汇总/四卡之前');
ok(memory.includes('shortCompact: true') && memory.includes('shortCompact: raw.shortCompact !== false'),
  'MEM_UI_DEFAULTS/memoryUiOf 缺少 shortCompact（默认开）');
ok(memory.includes('function ShortCompactGroup') && memory.includes('ShortCompactGroup, {') && memory.includes('当日流水'),
  '短时缺少当日流水折叠组组件/接线');
ok(schema.includes('characterHome.memoryUi.shortCompact'), 'MEMORY_UI_FIELDS 缺少短时流水合并配置项');
ok(css.includes('.qbw-v3 .qbw-flow-row') && css.includes('.qbw-v3 .qbw-flow-card'), '当日流水 CSS 缺失');
ok(renderTest.includes('当日流水'), 'test-ui-render 缺少当日流水结构断言');
for (const cls of ['qbw-p48-composer-island', 'qbw-p48-composer-bar', 'qbw-p48-jump']) {
  ok(consoleChat.includes(cls), `控制台缺少岛屿/细栏/回到底部 class：${cls}`);
}
ok(consoleChat.includes('CONSOLE_COUNT_VISIBLE_AT'), '控制台字数没有按接近上限才显示');
ok(consoleChat.includes('"keydown"') && consoleChat.includes('"pointerdown"') && consoleChat.includes('"touchstart"'), '回放退出缺少键盘/点击监听');
ok(!consoleChat.includes('addEventListener("wheel"') && !consoleChat.includes('removeEventListener("wheel"'), '回放退出列表仍包含 wheel（R5 已移除）');

// ── 4. 用量页结构 ────────────────────────────────────────────────────────────
const scopesMatch = token.match(/const TOKEN_SCOPES = \[([\s\S]*?)\n    \];/);
ok(scopesMatch, '找不到 TOKEN_SCOPES');
const scopeIds = [...scopesMatch[1].matchAll(/id: "([a-z]+)"/g)].map((m) => m[1]);
ok(scopeIds.length === 8, `TOKEN_SCOPES 应为 8 项（含 wechat/game），实际 ${scopeIds.length}`);
ok(scopeIds.join(',') === 'main,qq,wechat,bili,work,paint,game,other', `TOKEN_SCOPES 顺序应与后端八桶一致：${scopeIds.join(',')}`);
ok(!scopeIds.includes('total'), 'TOKEN_SCOPES 不应再包含 total');
ok(token.includes('const TOTAL_SCOPE = {') && token.includes('id: "total"'), '缺少独立的 TOTAL_SCOPE');
ok(token.includes('qbw-p48-token-hero'), '用量页缺少总额 hero');
ok(token.includes('保存总额'), '用量页 hero 缺少「保存总额」');
ok(token.includes('const [open, setOpen] = useState(false);'), 'KeyRow 不是默认收起');
ok(token.includes('保存这张卡'), '系统卡缺少「保存这张卡」');
ok(token.includes('qbw-budget-grid-auto'), '八张系统卡网格 class 不应被删');
ok(!token.includes('qbw-token-summary'), '用量页源码仍引用旧 summary（P48-R6 已换 hero）');
ok(token.includes('数字生命卡') === false, '用量页不应出现记忆页文案');

// P62-R7：hero 峰谷一行（有 provider 规则才显示；七卡布局不变；颜色全走 token）。
ok(token.includes('qbw-p48-hero-peak'), 'P62-R7：用量页 hero 缺少峰谷行 class');
ok(token.includes('当前：') && token.includes('空闲（半价）'), 'P62-R7：峰谷行缺少「当前：高峰/空闲（半价）」文案');
ok(token.includes('budget.peak') && token.includes('peak.source !== "none"') && token.includes('peak.known !== false'),
  'P62-R7：峰谷行没有按 provider 规则决定显示');
ok(token.includes('高峰时段外') && token.includes('周末') && token.includes('节假日'), 'P62-R7：峰谷行缺少空闲原因文案');
ok(token.includes('qbw-budget-grid-auto') && scopeIds.includes('paint'), 'P62-R7：七卡布局（含微信/画画）不应被峰谷行改动');
const peakCssRules = css.split('\n').filter((line) => line.includes('qbw-p48-hero-peak') && line.includes('{'));
ok(peakCssRules.length >= 3, `P62-R7：峰谷行 CSS 规则不足（${peakCssRules.length}）`);
for (const line of peakCssRules) {
  ok(line.trim().startsWith('.qbw-v3'), `P62-R7：峰谷行 CSS 没有挂在 .qbw-v3 下：${line.trim().slice(0, 80)}`);
  ok(/#[0-9a-fA-F]{3,8}\b/.test(line) === false, `P62-R7：峰谷行 CSS 写死了颜色：${line.trim().slice(0, 80)}`);
}

// ── 5. CSS 卫生 ─────────────────────────────────────────────────────────────
ok(css.includes('min-height:57px'), '顶栏 min-height:57px 不能丢');
ok(css.includes('scrollbar-gutter:stable'), 'scrollbar-gutter:stable 不能丢');
const p48Rules = css.split('\n').filter((line) => line.includes('qbw-p48-') && line.includes('{'));
ok(p48Rules.length > 40, `P48 新 CSS 块数量异常：${p48Rules.length}`);
for (const line of p48Rules) {
  ok(line.trim().startsWith('.qbw-v3'), `P48 新块没有挂在 .qbw-v3 下：${line.trim().slice(0, 90)}`);
  ok(!line.includes('height:100%'), `P48 网格子卡禁止 height:100%：${line.trim().slice(0, 90)}`);
}
for (const dead of [
  'qbw-token-summary', 'qbw-budget-extra', 'qbw-budget-quick', 'qbw-budget-note',
  'qbw-console-toolbar', 'qbw-console-tools', 'qbw-console-sendrow', 'qbw-console-foot',
]) {
  ok(!css.includes(dead), `死 CSS 未清理：${dead}`);
}
ok(css.includes('.qbw-face-strip') && css.includes('.qbw-face-board'), 'FaceStrip / FaceBoard 仍被其他页使用，CSS 不能删');
ok(css.includes('.qbw-console-speed'), '回放 SPEED 仍在用 qbw-console-speed，CSS 不能删');
for (const cls of ['qbw-p48-mem-summary', 'qbw-p48-composer-island', 'qbw-p48-token-hero']) {
  ok(css.includes(cls), `缺少 CSS：${cls}`);
}

// ── 6. 现有两条 UI 门禁仍钉这些结构（不重复造轮子）──────────────────────────
ok(renderTest.includes('状态 · 参数 · 上下文') && renderTest.includes('此刻'), 'test-ui-render 缺少开关页新结构断言');
ok(renderTest.includes('数字生命卡') && renderTest.includes('空闲回放'), 'test-ui-render 缺少记忆页新结构断言');
ok(renderTest.includes('保存总额'), 'test-ui-render 缺少保存总额断言');
ok(contractTest.includes('qbw-p48-param-table'), 'test-client-contract 缺少参数表断言');
ok(contractTest.includes('qbw-p48-token-hero'), 'test-client-contract 缺少 token hero 断言');

// ── 7. P55-R7：系统 → 同类保护 ─────────────────────────────────────────
ok(app.includes('SameAccountTab,') && app.includes('exports.__pages') && app.includes('h(SameAccountTab'),
  'P55-R7 新页已接进 __pages 与 renderTab');
ok(app.includes('["same-account", "同类保护"') && app.includes('"same-account": { title: "同类保护"'),
  '「系统」组有同名导航项与标题');
for (const cls of ['qbw-same-status', 'qbw-same-params', 'qbw-same-table']) {
  ok(css.includes(cls), `同类账号页缺少 CSS：${cls}`);
}
const sameCss = css.split('\n').filter((line) => line.includes('qbw-same-') && line.includes('{'));
ok(sameCss.length > 8, `同类账号页 CSS 块数量异常：${sameCss.length}`);
for (const line of sameCss) {
  ok(line.trim().startsWith('.qbw-v3') || line.trim().startsWith('@media'), `同类账号 CSS 没有挂在 .qbw-v3 下：${line.trim().slice(0, 90)}`);
  ok(!line.includes('height:100%'), `网格子卡禁止 height:100%：${line.trim().slice(0, 90)}`);
}

console.log(`✓ test-p48-ui（${pillIds.length} 胶囊 / ${layerIds.length} 记忆层 / ${scopeIds.length} 用量卡 / ${p48Rules.length} 条 P48 CSS）`);
