#!/usr/bin/env node
/**
 * P59-R19：四页紧凑化静态门禁（结构 + 预算契约，不钉像素）。
 *
 * 钉住：
 *   1. 新原语 CollapsibleCard / ScrollBox：data-collapsed、localStorage 键、aria-expanded、
 *      受控展开、max-height、无 height:100%；
 *   2. 角色卡：切换器 → 对外资料折叠 → 工具行 → 运行态紧凑 → 六维 6 个折叠组（默认第一维）
 *      → 提示词/存档折叠；保存/模板/字段增删/切当前角色等行为调用逐字保留；
 *   3. 音乐：4 张状态卡 + 曲库/设置/服务/标签/深度听懂默认折叠 + ScrollBox；<audio>/测试按钮保留；
 *   4. 同类账号保护：两张状态卡、参数两列收进折叠、触发表 ScrollBox、保存走 onSave；
 *   5. 工具：3 状态卡、按域折叠（默认第一组）、外层 ScrollBox、「每个系统能看到什么」默认折叠；
 *   6. CSS 卫生：只走 --qbw-*、不写 height:100%、顶栏 57px / 滚动条槽位 / 群视图固定高度不动；
 *   7. 测量脚本 scripts/p59-page-budget.mjs 可重复跑并输出 ui-after。
 *
 * 运行：node scripts/test-p59-ui-density.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const contains = (text, marker, label) => ok(String(text).includes(marker), label, `缺少 ${String(marker).slice(0, 80)}`);
const notContains = (text, marker, label) => ok(!String(text).includes(marker), label, `不应出现 ${String(marker).slice(0, 80)}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const UI = 'plugins/dsh-genzai-sim-agi/src-ui/';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const primitives = read(UI + '03-primitives.js');
const characters = read(UI + '13-characters.js');
const music = read(UI + '16z-capability-music.js') + '\n' + read(UI + '16z-capabilities.js') + '\n' + read('src/capabilities/catalog.js');
const same = read(UI + '16k-same-account.js');
const tools = read(UI + '16h-tools.js');
const css = read(UI + 'console.css');
const client = read('plugins/dsh-genzai-sim-agi/lib/client.js');
const budgetScript = read('scripts/p59-page-budget.mjs');

// ── 1. 新原语 ────────────────────────────────────────────────────────────────
contains(primitives, 'function CollapsibleCard', 'CollapsibleCard 原语存在');
contains(primitives, 'function ScrollBox', 'ScrollBox 原语存在');
contains(primitives, 'COLLAPSE_STORAGE_PREFIX = "genzai.collapse."', '折叠状态 localStorage 键前缀');
contains(primitives, 'localStorage.getItem', '折叠状态读 localStorage');
contains(primitives, 'localStorage.setItem', '折叠状态写 localStorage');
contains(primitives, '"data-collapsed": collapsed ? "true" : "false"', '折叠卡输出 data-collapsed');
contains(primitives, '"data-collapse-id"', '折叠卡输出 data-collapse-id（截图/门禁定位）');
contains(primitives, '"aria-expanded": collapsed ? "false" : "true"', '折叠按钮有 aria-expanded');
contains(primitives, 'defaultCollapsed = true', '折叠卡默认收起可配（默认 true）');
contains(primitives, 'controlledOpen', '折叠卡支持受控展开（六维手风琴用）');
contains(primitives, '"data-dim": dataDim', '折叠卡可带 data-dim（六维）');
contains(primitives, 'className: "qbw-collapse-toggle"', '折叠按钮 class（测量脚本按 collapse 匹配）');
contains(primitives, 'className: "qbw-scrollbox-body"', 'ScrollBox 内部滚动体 class');
contains(primitives, 'style: { maxHeight: `${max}px`, overflowY: "auto" }', 'ScrollBox 固定 maxHeight + 内部滚动');
contains(primitives, '共 ${Number(count) || 0} ${unit}', 'ScrollBox 显示「共 N 条」');
notContains(primitives, 'height: "100%"', '原语里不写 height:100%');

// ── 2. 角色卡 ────────────────────────────────────────────────────────────────
contains(characters, 'id: "char-profile"', '对外资料是折叠卡');
contains(characters, 'summary: profileSummary', '对外资料摘要来自名册（昵称/签名/B站）');
contains(characters, 'id: "char-role-switch"', '切换当前角色是折叠卡（默认收起）');
contains(characters, 'id: "char-prompt"', '提示词工作区是折叠卡');
contains(characters, 'id: "char-archive"', '存档与回档是折叠卡');
contains(characters, 'className: "qbw-char-toolrow"', '编辑对象动作合并成工具行');
contains(characters, '"更多操作：生成 · 重命名 · 模板 · 存档 · 补全原版项"', '次要动作收进「更多操作」');
contains(characters, 'qbw-char-runtime', '运行态紧凑行');
contains(characters, '...(viewSchema?.dimensions ?? []).map', '六维仍按服务端 schema 全量渲染');
contains(characters, 'dataDim: item.id', '六维折叠组带 data-dim');
contains(characters, 'open: openDimId === item.id', '六维同一时间只展开一维（手风琴）');
contains(characters, 'summary: `已填 ${s.filled}/${s.total}`', '六维摘要显示已填 x/y');
contains(characters, 'renderDimensionPanel', '六维面板抽成函数（可测）');
contains(characters, 'h(ScrollBox, { key: "dim-scroll", maxHeight: 130', '六维面板限高滚动');
contains(characters, 'qbw-role-grid', '切换当前角色的大卡仍在');
contains(characters, 'className: "qbw-char-prompt-body"', 'P60-R9：提示词工作区固定高度容器');
notContains(characters, 'h(ScrollBox, { maxHeight: 140 }', 'P60-R9：提示词工作区不再外层限高 140');
contains(css, '--qbw-pi-h:clamp(420px,55vh,760px)', 'P60-R9：提示词内容高度 clamp(420px,55vh,760px)');
contains(characters, 'h(ScrollBox, { maxHeight: 60, count: snapshots.length, unit: "份" }', '存档列表限高');
contains(characters, '显示全部 ${totalFields} 项', '「显示全部 173 项」保留');
contains(characters, '只看核心（${stats?.total ?? 107} 项默认可见）', '「只看核心」保留');
// 行为调用必须逐字保留（改的是样子，不是保存/校验）
for (const marker of [
  'action: "save"',
  'action: "load", id: c.id',
  'save-as-template',
  'apply-template',
  'remove-snapshot',
  '"snapshot"',
  'restore-fields',
  'remove-field',
  'add-field',
  'runModelAction("generate"',
  'setRefreshToken((n) => n + 1)',
  'withCharacterId("/character-card", targetId), { method: "POST"',
]) {
  contains(characters, marker, `角色卡行为保留：${marker}`);
}
notContains(characters, 'dim.id', '角色卡已不再用 dim.id（改用手风琴 openDimId）');
notContains(characters, 'height: "100%"', '角色卡不写 height:100%');

// ── 3. 音乐 ──────────────────────────────────────────────────────────────────
for (const title of ['曲库', '识曲', '标签', '深度听懂']) {
  contains(music, `title: '${title}'`, `音乐四状态卡：${title}`);
}
contains(music, 'className: "qbw-status-grid"', '音乐四卡仍复用 qbw-status-grid');
contains(music, "group: entry({ id: 'library', title: '曲库与最近听懂'", '曲库/最近听懂同一折叠卡');
contains(music, "id: 'library'", '曲库列表');
contains(music, "id: 'recent'", '最近听懂列表');
contains(music, "id: 'tags'", '标签明细面板');
contains(music, "id: 'deep'", '深度听懂控制面板');
contains(music, "id: 'service'", '服务与接入面板');
ok((music.match(/defaultCollapsed: true/g) || []).length >= 5, '音乐 5 个次要块默认折叠');
ok((music.match(/maxHeight: \d+/g) || []).length >= 3, '音乐曲库/设置/服务等限高');
contains(music, "placeholder: '搜索标题 / 来源 / 笔记'", '曲库搜索保留');
contains(music, "全部来源", '曲库来源筛选保留');
contains(music, 'qbw-music-audio', '<audio> 控件保留');
contains(music, 'music/test-tags', '测标签保留');
contains(music, 'music/test-clap', '测 CLAP 保留');
contains(music, 'music/test-identify', '测识曲保留');
contains(music, 'music/deep-start', '深度听懂启动保留');
contains(music, 'music/deep-stop', '深度听懂停止保留');
contains(music, 'music/settings', '音乐保存行为不变');
contains(music, 'baseStamp', '音乐保存仍带 baseStamp');
notContains(music, 'height: "100%"', '音乐不写 height:100%');

// ── 4. 同类保护（P77-S5：平台选择 + 默认展开固定高度卡内滚；底部明细仍折叠）──────────
ok(same.includes('const SAME_ACCOUNT_PLATFORM_DEFS = [') && same.includes('...platforms.map((p) => h("button"'), '三平台选择来自登记表 map（不写死三块）');
ok(same.includes('id: "qq"') && same.includes('id: "wechat"') && same.includes('id: "bili"'), '登记表含 QQ / 微信 / B站');
ok(same.includes('defaultOpen: false'), '底部只读明细仍默认折叠');
ok(!same.includes('h(CollapsibleCard'), '参数不再收进需点开的折叠卡（直接在固定高度卡内默认展开）');
contains(same, 'openAll: true', '参数模块默认全部展开');
ok((same.match(/h\(ScrollBox/g) || []).length >= 1 && same.includes('className: "qbw-same-scroll", maxHeight: 124'), '触发表用 ScrollBox 限高 + 共 N 行');
contains(same, 'const bridgeState = bridgeRunning ? "running" : (bridgeAlive ? "unreachable" : "down");', '同类保护页按桥接三态决定保存状态提示');
ok(!same.includes('onSave?.('), '页内不再有自己的保存按钮（统一走底部消息台）');
contains(same, 'data-same-save-state', '保存状态指示（有草稿提示去消息台 / 已保存）');
contains(same, '.slice(0, 10)', '最近触发仍最多 10 行');
contains(same, 'readFailed', '读取失败区分状态（ErrorBar + 「—」）');
contains(same, '无法确认', '读不到时给中性「无法确认」文案');
contains(same, 'todayText', '今日触发未知时显示「—」而不是 0');
contains(same, '"—"', '记录条数/最近一次未知时显示「—」');
notContains(same, 'localStorage', '同类保护页不自己写 localStorage（交给原语）');
notContains(same, 'height: "100%"', '同类保护页不写 height:100%');

// ── 5. 工具（P77-S6 重做：先选系统 → 再看场景；同源 /api/tools；开关收进次级折叠卡）────
contains(tools, 'api("/tools")', '工具页只从 /api/tools 同源视图取数');
contains(tools, '先选系统，再看场景', '工具页顶部是系统 → 场景选择');
contains(tools, 'data-tools-system', '工具页有六个系统选择');
contains(tools, 'data-tools-scene', '工具页有场景选择（主循环回合/工作各级）');
contains(tools, 'data-tools-show-hidden', '工具页可切换只看将拿到 / 同时看被隐藏及原因');
contains(tools, 'hiddenReasons', '工具行展示隐藏原因');
contains(tools, 'set && set(item.path', '工具开关仍写同一份配置（走底部保存）');
contains(tools, 'id: "tools-switches"', '工具开关收进次级折叠卡');
contains(tools, 'id: "tools-notes"', '口径与原因码说明折叠卡');
contains(tools, 'setShowHidden(event.target.checked)', '默认只看将拿到，勾选后同组追加隐藏工具');
contains(tools, 'data-tools-switch', '工具开关行带 data-tools-switch 与真实生效时机标注');
const toolsNoComments = tools.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok(tools.includes('data-tools-system') && tools.includes('data-tools-show-hidden') && tools.includes('setShowHidden'), '工具页有系统选择 + 隐藏切换 + 本地状态');
notContains(toolsNoComments, 'MAIN_RAW', '旧 MAIN_RAW 手抄名单退役');
notContains(toolsNoComments, 'TOOL_SWITCH_GROUPS', '旧 TOOL_SWITCH_GROUPS 手写分组退役');
notContains(tools, '每个系统能看到什么', '旧手抄「每个系统能看到什么」卡片退役');
notContains(tools, '主循环 · B站 · 画画', '旧 KPI 计数卡退役');
notContains(tools, 'height: "100%"', '工具页不写 height:100%');

// ── 6. CSS 卫生 ─────────────────────────────────────────────────────────────
contains(css, '.qbw-v3 .qbw-collapsible{', '折叠卡 CSS');
contains(css, '.qbw-v3 .qbw-scrollbox-body{overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable', 'ScrollBox 内部滚动 + 稳定槽位');
contains(css, '.qbw-v3 .qbw-dim-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr))', '六维 1440 六列');
contains(css, '@media(max-width:1280px){.qbw-v3 .qbw-dim-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}', '六维 1100 三列');
contains(css, '.qbw-v3 .qbw-v3-capability-page .qbw-status-grid{grid-template-columns:repeat(2,minmax(0,1fr))', '能力页 1100 两列');
contains(css, '.qbw-v3 .qbw-same-platforms{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))', '同类保护平台选择三列');
contains(css, '.qbw-v3 .qbw-same-card-body{flex:1 1 0;min-height:0;overflow-y:auto', '同类保护卡身独立滚动');
contains(css, '.qbw-v3 .qbw-tools-switch-scroll', '工具开关滑框 CSS');
contains(css, '.qbw-v3 .qbw-tools-switch-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr))', 'P60-R9：工具网格 CSS');
contains(css, 'min-height:57px', '顶栏 min-height:57px 保留');
contains(css, 'scrollbar-gutter:stable', '切页 scrollbar-gutter:stable 保留');
contains(css, '.qbw-group-console{display:grid;grid-template-columns:minmax(0,1fr) 300px', '群视图固定两列保留');
contains(css, 'max-height:clamp(320px,calc(100vh - 330px),760px)', '群管理卡固定高度 clamp 保留');
contains(css, '@media (max-width:1280px){.qbw-group-console{grid-template-columns:minmax(0,1fr)}', '群视图 1100 单列保留');
// 新增块只允许语义 token，不写死颜色。
const newBlock = css.slice(css.indexOf('P59-R19：四页紧凑化'));
ok(newBlock.length > 1500, 'R19 CSS 块存在');
const newRuleLines = newBlock.split('\n').filter((line) => line.includes('{') && !line.trim().startsWith('/*') && !line.trim().startsWith('*'));
ok(newRuleLines.length > 30, `R19 CSS 规则数量异常：${newRuleLines.length}`);
for (const line of newRuleLines) {
  ok(!/#[0-9a-fA-F]{3,8}\b/.test(line), `R19 CSS 不写死颜色：${line.trim().slice(0, 80)}`);
  ok(!/rgba?\(/.test(line), `R19 CSS 不写死 rgb：${line.trim().slice(0, 80)}`);
  ok(!/height:\s*100%/.test(line), `R19 CSS 不写 height:100%：${line.trim().slice(0, 80)}`);
  ok(line.trim().startsWith('.qbw-v3') || line.trim().startsWith('@media'), `R19 CSS 挂 .qbw-v3 或 @media：${line.trim().slice(0, 80)}`);
}

// ── 7. 测量脚本 + 构建产物 ──────────────────────────────────────────────────
contains(budgetScript, "'ui-after'", '测量脚本默认写 ui-after');
contains(budgetScript, 'firstScreens', '测量脚本记录首屏高度');
contains(budgetScript, 'totalScreens', '测量脚本记录总高');
contains(budgetScript, 'overflowX', '测量脚本记录横向溢出');
contains(budgetScript, "data-collapsed", '测量脚本统计折叠卡');
contains(budgetScript, 'qbw-scrollbox-body', '测量脚本统计 ScrollBox');
contains(client, 'function CollapsibleCard', 'lib/client.js 已包含折叠卡（跑过 build-client）');
contains(client, 'function ScrollBox', 'lib/client.js 已包含 ScrollBox');
contains(client, 'qbw-collapse-toggle', '构建产物带折叠卡结构');
contains(client, 'qbw-char-toolrow', '构建产物带角色卡工具行');
contains(client, 'qbw-v3-capability-lists', '构建产物带能力页列表区');
contains(client, 'qbw-v3-capability-panels', '构建产物带能力页面板区');
contains(client, 'qbw-tools-switch-scroll', '构建产物带工具开关滑框');

console.log(`✓ test-p59-ui-density（${passed} 项断言）`);
