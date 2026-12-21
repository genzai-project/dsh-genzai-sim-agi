#!/usr/bin/env node
/**
 * test-capability-catalog.mjs —— P60-R11 能力目录真源门禁（C1–C5 + C6'）。
 *
 * 为什么需要：能力目录是「以后加能力只改一处」的入口；它一旦和页面/工具面/动作表漂移，
 * 表现是「目录里有、界面没有」「按钮点了没反应」，而且都不会在语法检查里报错。
 * 这里把后端的 `src/capabilities/catalog.js`、前端同构副本 `src-ui/05b-capabilities.js`、
 * `17-app.js` 的 NAV/PAGES 派生、`src/tool-scope.js` 的工具名单对在一起。
 *
 * 断言（编号照 _work/P60/R2.md 规格三 §3.3；本轮落 C1–C5 + C6'）：
 *   C1 id 唯一、kebab、`page.id === id`、group/文案形状
 *   C2 `page.id` 出现在 NAV/PAGES：17-app 已改从 05b 派生，NAV 顺序/label/icon 与目录一致
 *   C3 `tools[]` 都在 `src/tool-scope.js` 的名单里（名字是注册后的全名）
 *   C4 `page.actions[]` 都在动作注册表里（真表：`src-ui/16z-capabilities.js` 的 ACTION_REGISTRY）
 *   C5 每个能力 ≥1 张状态卡、`statusCards[].id` 唯一；设置区 source 只允许 schema/action
 *   C6' 后端目录与前端 05b 两份数据逐项一致（id/label/icon/group/page/statusCards/settings/lists/actions/actionBar/lease/tools）
 *
 * 不碰页面实现、不启动浏览器；纯静态 + 两份数据在 Node 里求值。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const BACKEND = 'src/capabilities/catalog.js';
const FRONT = 'plugins/dsh-genzai-sim-agi/src-ui/05b-capabilities.js';
const FRONT_HELPERS = 'plugins/dsh-genzai-sim-agi/src-ui/05c-capability-helpers.js';
const RENDER = 'plugins/dsh-genzai-sim-agi/src-ui/16z-capabilities.js';
const APP = 'plugins/dsh-genzai-sim-agi/src-ui/17-app.js';
const TOOL_SCOPE = 'src/tool-scope.js';

let checks = 0;
const ok = (cond, message) => {
  checks += 1;
  assert.ok(cond, message);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const backend = await import(pathToFileURL(path.join(ROOT, BACKEND)).href);
const toolScope = await import(pathToFileURL(path.join(ROOT, TOOL_SCOPE)).href);
const { renderCapabilities } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'gen-capabilities.mjs')).href);
const CATALOG = backend.CAPABILITY_CATALOG;
const app = read(APP);
const frontCode = read(FRONT);
const helpersCode = read(FRONT_HELPERS);

// 前端不是 ESM：在本进程里求值一次，拿到与 17-app 运行时同一份数据。
// 求值失败（语法/引用错）会直接抛在这里，本身就是一条失败。
const front = new Function(
  `${frontCode}\n${helpersCode}\n;return { CAPABILITY_CATALOG, CAPABILITY_PAGES, CAPABILITY_NAV, capabilityNavItems, capabilityPageMetas };`,
)();
const FRONT_CATALOG = front.CAPABILITY_CATALOG;

// 动作注册表也是前端非 ESM 文件；这里求值一次拿到真表（顶层只有常量/函数定义，不会跑 UI）。
const renderCode = read(RENDER);
const renderUi = new Function(
  `${renderCode}\n;return { ACTION_REGISTRY, CAPABILITY_ACTION_KEYS, capabilityActionHandler };`,
)();
const ACTION_REGISTRY = renderUi.ACTION_REGISTRY;

// ── C1：id / page.id / group / 文案形状 ─────────────────────────────────────
ok(Array.isArray(CATALOG), '后端能力目录必须是数组');
const ids = CATALOG.map((cap) => cap.id);
ok(ids.length >= 3, `能力目录至少 3 条（实际 ${ids.length}）`);
ok(new Set(ids).size === ids.length, `能力 id 必须唯一：${ids.join(', ')}`);
for (const cap of CATALOG) {
  ok(/^[a-z][a-z0-9-]*$/.test(String(cap.id)), `id 必须是 kebab 小写：${cap.id}`);
  ok(cap.page && cap.page.id === cap.id, `page.id 必须等于 id：${cap.id}`);
  ok(cap.group === 'skill', `group 只允许 skill（能力页不是子系统）：${cap.id}`);
  ok(typeof cap.label === 'string' && cap.label.trim().length > 0, `缺少 label：${cap.id}`);
  ok(typeof cap.icon === 'string' && cap.icon.trim().length > 0, `缺少 icon：${cap.id}`);
  ok(typeof cap.page.title === 'string' && cap.page.title.trim().length > 0, `缺少 page.title：${cap.id}`);
  ok(typeof cap.page.desc === 'string' && cap.page.desc.length > 0 && cap.page.desc.length <= 60,
    `page.desc 必填且 ≤60 字（R2 规格写 40；音乐页现有文案 41 字，视觉零变化优先）：${cap.id}（${String(cap.page.desc).length}）`);
}

// ── C2：PAGES / NAV 从 05b 派生，顺序与文案逐字一致 ─────────────────────────
ok(app.includes('...capabilityNavItems()'), '17-app 的 NAV 没有从 capabilityNavItems() 派生');
ok(app.includes('...capabilityPageMetas()'), '17-app 的 PAGES 没有从 capabilityPageMetas() 派生');
const skillGroup = app.slice(app.indexOf('group: "技能"'), app.indexOf('group: "系统"'));
ok(skillGroup.includes('...capabilityNavItems()'), '能力项必须展开在「技能」组里');
const pagesBlock = app.slice(app.indexOf('const PAGES = {'), app.indexOf('// 页面级错误边界'));
ok(pagesBlock.includes('...capabilityPageMetas()'), '能力页标题/描述必须展开在 PAGES 里');
// 旧字面量已搬走；重新手写会让目录失去唯一真源。
for (const literal of ['["text", "文字"', '["video", "视频"', '["music", "音乐"',
  'text: { title: "文字"', 'video: { title: "视频"', 'music: { title: "音乐"']) {
  ok(!app.includes(literal), `17-app 里不应再手写能力项：${literal}`);
}
// 三项之外，「技能」组其余项：内部 id 与顺序不变，显示名按 P76-S8 拍板更新（语音→发声），旧「扩展」退场。
for (const item of ['["paint", "画画", "✎"]', '["pet", "桌宠", "◉"]', '["work", "工作", "⚒"]', '["voice", "发声", "◔"]']) {
  ok(app.includes(item), `「技能」组少了非能力项：${item}`);
}
ok(!app.includes('["extensions", "扩展"') && !app.includes('ExtensionsTab') && !app.includes('extensions: { title: "扩展"'), '旧「扩展」页已退场，不留隐藏占位');
// 三个页面的渲染分支（页面实现）本轮不许动。
for (const id of ['text', 'video', 'music']) {
  ok(app.includes(`if (tab === "${id}") return h(`), `页面渲染分支缺失：${id}`);
}
const frontNav = front.capabilityNavItems();
ok(Array.isArray(frontNav) && frontNav.length === CATALOG.length,
  `NAV 能力项数（${Array.isArray(frontNav) ? frontNav.length : '—'}）与目录（${CATALOG.length}）不一致`);
ok(same(frontNav.map((item) => item[0]), ids), 'NAV 顺序/能力 id 与目录不一致');
const frontPages = front.capabilityPageMetas();
for (const cap of CATALOG) {
  const nav = frontNav.find((item) => item[0] === cap.id);
  ok(Boolean(nav), `NAV 缺少能力项：${cap.id}`);
  ok(nav && nav[1] === cap.label, `NAV 标签与目录不一致：${cap.id}（${nav?.[1]} / ${cap.label}）`);
  ok(nav && nav[2] === cap.icon, `NAV 图标与目录不一致：${cap.id}（${nav?.[2]} / ${cap.icon}）`);
  ok(frontPages && frontPages[cap.id], `PAGES 缺少能力页：${cap.id}`);
  ok(frontPages?.[cap.id]?.title === cap.page.title, `PAGES 标题与目录不一致：${cap.id}`);
  ok(frontPages?.[cap.id]?.desc === cap.page.desc, `PAGES 描述与目录不一致：${cap.id}`);
}

// ── C3：tools[] 都在 src/tool-scope.js 的名单里 ────────────────────────────
const registeredTools = new Set([
  ...toolScope.QQ_TOOL_NAMES,
  ...toolScope.BILI_TOOL_NAMES,
  ...toolScope.VIDEO_TOOL_NAMES,
  ...toolScope.HOME_TOOL_NAMES,
  ...toolScope.GATEWAY_TOOL_NAMES,
  ...toolScope.OFFICE_TOOL_NAMES,
  ...toolScope.WEB_TOOL_NAMES,
  ...toolScope.LOCAL_TOOL_NAMES,
  ...toolScope.MODEL_SAFE_EXACT,
  ...toolScope.DEV_ALLOWED_EXACT,
]);
for (const cap of CATALOG) {
  ok(Array.isArray(cap.tools), `tools[] 必须是数组：${cap.id}`);
  for (const tool of cap.tools) {
    ok(/^mcp__(genzai|paint)__/.test(String(tool)), `工具名必须是注册后的全名：${cap.id} → ${tool}`);
    ok(registeredTools.has(tool), `工具未在 src/tool-scope.js 登记：${cap.id} → ${tool}`);
  }
}

// ── C4：page.actions[] 与动作注册表双向对账（真表来自 16z）──────────────────
const declaredActions = new Set();
for (const cap of CATALOG) {
  ok(Array.isArray(cap.page.actions), `page.actions[] 必须是数组：${cap.id}`);
  for (const action of cap.page.actions) {
    const key = `${cap.id}/${action}`;
    declaredActions.add(key);
    ok(Object.prototype.hasOwnProperty.call(ACTION_REGISTRY, key), `动作没有 handler：${key}`);
    ok(typeof ACTION_REGISTRY[key] === 'function', `动作 handler 不是函数：${key}`);
  }
}
for (const key of Object.keys(ACTION_REGISTRY)) {
  ok(declaredActions.has(key), `动作注册表多出目录里没声明的键：${key}`);
}
ok(
  Object.keys(ACTION_REGISTRY).length === declaredActions.size
  && same(Object.keys(ACTION_REGISTRY).sort(), [...declaredActions].sort()),
  '动作注册表键集与目录 page.actions 不一致',
);
ok(same([...renderUi.CAPABILITY_ACTION_KEYS], Object.keys(ACTION_REGISTRY)),
  'CAPABILITY_ACTION_KEYS 与 ACTION_REGISTRY 键集不一致');

// ── C5：状态卡 ≥1 且 id 唯一；设置源只认 schema/action ─────────────────────
for (const cap of CATALOG) {
  const cards = cap.page.statusCards;
  ok(Array.isArray(cards) && cards.length >= 1, `每个能力至少 1 张状态卡：${cap.id}`);
  const cardIds = cards.map((card) => card.id);
  ok(new Set(cardIds).size === cardIds.length, `状态卡 id 必须唯一：${cap.id} → ${cardIds.join(', ')}`);
  for (const card of cards) {
    ok(typeof card.id === 'string' && card.id.length > 0, `状态卡缺少 id：${cap.id}`);
    ok(typeof card.title === 'string' && card.title.length > 0, `状态卡缺少标题：${cap.id}/${card.id}`);
    if (card.value !== undefined) ok(typeof card.value === 'string', `状态卡 value 必须是表达式字符串：${cap.id}/${card.id}`);
    if (card.sub !== undefined) ok(typeof card.sub === 'string', `状态卡 sub 必须是表达式字符串：${cap.id}/${card.id}`);
    if (card.tone !== undefined) ok(typeof card.tone === 'string', `状态卡 tone 必须是表达式字符串：${cap.id}/${card.id}`);
  }
  const settings = cap.page.settings;
  if (settings) {
    ok(Array.isArray(settings.items), `page.settings.items 必须是数组：${cap.id}`);
    ok(settings.source && typeof settings.source === 'object', `page.settings.source 必填：${cap.id}`);
    ok(['schema', 'action'].includes(settings.source?.kind),
      `page.settings.source.kind 只允许 schema/action：${cap.id} → ${settings.source?.kind}`);
    if (settings.source?.kind === 'schema') {
      ok(typeof settings.source.prefix === 'string' && settings.source.prefix.endsWith('.'),
        `schema 源必须给以 . 结尾的 prefix：${cap.id}`);
      for (const item of settings.items) {
        ok(typeof item.path === 'string' && item.path.startsWith(settings.source.prefix),
          `schema 源的设置 path 必须落在命名空间里：${cap.id} → ${item.path}`);
      }
    }
    if (settings.source?.kind === 'action') {
      ok(typeof settings.source.read === 'string' && settings.source.read.length > 0,
        `action 源必须给 read：${cap.id}`);
      ok(typeof settings.source.write === 'string' && settings.source.write.length > 0,
        `action 源必须给 write：${cap.id}`);
    }
    for (const item of settings.items) {
      ok(typeof item.kind === 'string' && item.kind.length > 0, `设置项缺少 kind：${cap.id}`);
      ok(typeof item.path === 'string' && item.path.length > 0, `设置项缺少 path：${cap.id}`);
      ok(typeof item.label === 'string' && item.label.length > 0, `设置项缺少 label：${cap.id}/${item.path}`);
    }
  }
}

// ── C6''：05b 是生成物（R9）——文件头/产物逐字节/前端专属辅助不掺数据 ─────────
ok(/自动生成/.test(frontCode), '05b 文件头必须写「自动生成，勿手改」');
ok(frontCode.includes('src/capabilities/catalog.js'), '05b 文件头必须写数据源 src/capabilities/catalog.js');
ok(frontCode.includes('node scripts/gen-capabilities.mjs'), '05b 文件头必须写重新生成命令');
ok(!frontCode.includes('手抄') && !frontCode.includes('同构副本'), '05b 不应再自称「手抄副本/同构副本」');
ok(frontCode === renderCapabilities(CATALOG), '05b 必须与 gen-capabilities 从后端目录生成的结果逐字节一致（--check 兜底）');
ok(!helpersCode.includes('"statusCards"') && !helpersCode.includes('"lease"'),
  '05c 只放前端辅助，不许掺能力目录数据');
ok(/capabilityNavItems\(\)/.test(helpersCode) && /capabilityPageMetas\(\)/.test(helpersCode),
  '05c 必须保留 17-app 用到的 NAV/PAGES 派生函数');

// ── C6'：后端目录 与 前端 05b 逐项一致（不一致直接红）─────────────────────
ok(Array.isArray(FRONT_CATALOG), '前端 05b 的 CAPABILITY_CATALOG 必须是数组');
ok(FRONT_CATALOG.length === CATALOG.length,
  `前后端能力条数不一致：后端 ${CATALOG.length} / 前端 ${FRONT_CATALOG.length}`);
for (let index = 0; index < Math.min(CATALOG.length, FRONT_CATALOG.length); index += 1) {
  const back = CATALOG[index];
  const front_cap = FRONT_CATALOG[index];
  ok(front_cap.id === back.id, `C6' 第 ${index + 1} 条 id 不一致：${front_cap.id} / ${back.id}`);
  ok(front_cap.label === back.label, `C6' label 不一致：${back.id}`);
  ok(front_cap.icon === back.icon, `C6' icon 不一致：${back.id}`);
  ok(front_cap.group === back.group, `C6' group 不一致：${back.id}`);
  ok(front_cap.page.id === back.page.id, `C6' page.id 不一致：${back.id}`);
  ok(front_cap.page.title === back.page.title, `C6' page.title 不一致：${back.id}`);
  ok(front_cap.page.desc === back.page.desc, `C6' page.desc 不一致：${back.id}`);
  ok(same(front_cap.page.statusCards, back.page.statusCards), `C6' statusCards 不一致：${back.id}`);
  ok(same(front_cap.page.settings, back.page.settings), `C6' settings（source/stamp/section/items）不一致：${back.id}`);
  ok(same(front_cap.page.actions, back.page.actions), `C6' actions.id 不一致：${back.id}`);
  ok(same(front_cap.page.lists, back.page.lists), `C6' lists 不一致：${back.id}`);
  ok(same(front_cap.page.tabs || [], back.page.tabs || []), `C6' tabs 不一致：${back.id}`);
  ok(same(front_cap.page.defaultTab ?? null, back.page.defaultTab ?? null), `C6' defaultTab 不一致：${back.id}`);
  ok(same(front_cap.page.vocab || null, back.page.vocab || null), `C6' vocab 不一致：${back.id}`);
  ok(same(front_cap.page.panels || [], back.page.panels || []), `C6' panels 不一致：${back.id}`);
  ok(same(front_cap.page.statusNote || null, back.page.statusNote || null), `C6' statusNote 不一致：${back.id}`);
  ok(same(front_cap.page.extras || [], back.page.extras || []), `C6' extras 不一致：${back.id}`);
  ok(same(front_cap.page.actionBar || [], back.page.actionBar || []), `C6' actionBar 不一致：${back.id}`);
  ok(same(front_cap.page.actionBarSection || null, back.page.actionBarSection || null), `C6' actionBarSection 不一致：${back.id}`);
  ok(same(front_cap.page.lease || null, back.page.lease || null), `C6' lease 不一致：${back.id}`);
  ok(same(front_cap.tools, back.tools), `C6' tools 不一致：${back.id}`);
}

// ── C5'：页签内容槽（P61-R14 新增）——页签 id 唯一、内容槽形状合法、页签内动作都登记 ──
for (const cap of CATALOG) {
  const tabs = cap.page.tabs;
  if (tabs === undefined) continue;
  ok(Array.isArray(tabs) && tabs.length >= 1, `page.tabs 必须是数组：${cap.id}`);
  const tabIds = tabs.map((tab) => tab.id);
  ok(new Set(tabIds).size === tabIds.length, `页签 id 必须唯一：${cap.id} → ${tabIds.join(', ')}`);
  if (cap.page.defaultTab !== undefined) {
    ok(tabIds.includes(cap.page.defaultTab), `defaultTab 必须是已登记页签：${cap.id} → ${cap.page.defaultTab}`);
  }
  for (const tab of tabs) {
    ok(typeof tab.id === 'string' && /^[a-z][a-z0-9-]*$/.test(tab.id), `页签 id 必须 kebab：${cap.id} → ${tab.id}`);
    ok(typeof tab.label === 'string' && tab.label.length > 0, `页签缺少标题：${cap.id}/${tab.id}`);
    if (tab.lists !== undefined) ok(Array.isArray(tab.lists), `页签 lists 必须是数组：${cap.id}/${tab.id}`);
    if (tab.results !== undefined) ok(Array.isArray(tab.results), `页签 results 必须是数组：${cap.id}/${tab.id}`);
    if (tab.panels !== undefined) ok(Array.isArray(tab.panels), `页签 panels 必须是数组：${cap.id}/${tab.id}`);
    for (const block of tab.results || []) {
      ok(typeof block.kind === 'string' && ['form', 'detail', 'kv', 'error', 'notes'].includes(block.kind),
        `结果块 kind 只允许 form/detail/kv/error/notes：${cap.id}/${tab.id} → ${block.kind}`);
      if (block.kind === 'form') {
        ok(typeof block.id === 'string' && block.id.length > 0, `表单块缺少 id：${cap.id}/${tab.id}`);
        ok(Array.isArray(block.fields) && block.fields.length > 0, `表单块缺少 fields：${cap.id}/${tab.id}`);
        for (const field of block.fields) {
          ok(typeof field.path === 'string' && field.path.length > 0, `表单字段缺少 path：${cap.id}/${tab.id}`);
        }
        for (const action of block.actions || []) {
          ok(typeof action.action === 'string' && action.action.length > 0, `表单动作缺少 action：${cap.id}/${tab.id}`);
          ok(cap.page.actions.includes(action.action), `表单动作必须登记在 page.actions：${cap.id}/${tab.id} → ${action.action}`);
        }
      }
    }
    for (const list of tab.lists || []) {
      ok(typeof list.id === 'string' && list.id.length > 0, `页签列表缺少 id：${cap.id}/${tab.id}`);
      ok(typeof list.kind === 'string' && list.kind.length > 0, `页签列表缺少 kind：${cap.id}/${tab.id}`);
      if (list.inlineEdit !== undefined) {
        ok(Array.isArray(list.inlineEdit.modes) && list.inlineEdit.modes.length > 0,
          `行内编辑必须给 modes：${cap.id}/${list.id}`);
        for (const mode of list.inlineEdit.modes) {
          ok(typeof mode.id === 'string' && mode.id.length > 0, `行内编辑模式缺少 id：${cap.id}/${list.id}`);
          ok(cap.page.actions.includes(mode.action), `行内编辑动作必须登记在 page.actions：${cap.id}/${list.id} → ${mode.action}`);
        }
      }
      for (const button of list.buttons || []) {
        if (button.action) {
          ok(cap.page.actions.includes(button.action), `列表按钮动作必须登记在 page.actions：${cap.id}/${list.id} → ${button.action}`);
        }
        if (button.inline) {
          const modes = (list.inlineEdit && list.inlineEdit.modes) || [];
          ok(modes.some((mode) => mode.id === button.inline),
            `行内按钮必须对应 inlineEdit.modes：${cap.id}/${list.id} → ${button.inline}`);
        }
        if (button.confirm) ok(typeof button.confirm.text === 'string' && button.confirm.text.length > 0,
          `二次确认必须有文案：${cap.id}/${list.id}`);
      }
      if (list.filter?.remote) ok(list.toolbar, `远程筛选的列表必须有 toolbar：${cap.id}/${list.id}`);
    }
    const tabSettings = tab.settings;
    if (tabSettings) {
      ok(Array.isArray(tabSettings.items) && tabSettings.items.length > 0, `页签设置缺少 items：${cap.id}/${tab.id}`);
      ok(['schema', 'action'].includes(tabSettings.source?.kind),
        `页签设置源只允许 schema/action：${cap.id}/${tab.id}`);
    }
  }
}

for (const cap of CATALOG) {
  const tabCount = Array.isArray(cap.page.tabs) ? cap.page.tabs.length : 0;
  const tabLists = (cap.page.tabs || []).reduce((total, tab) => total + (tab.lists || []).length, 0);
  const tabWithSettings = (cap.page.tabs || []).find((tab) => tab.settings);
  const settingCount = cap.page.settings?.items?.length ?? (tabWithSettings ? tabWithSettings.settings.items.length : 0);
  console.log(`  ${cap.id}: 状态卡 ${cap.page.statusCards.length} / 页签 ${tabCount} / 设置 ${settingCount} / 动作 ${cap.page.actions.length} / 列表 ${(cap.page.lists?.length ?? 0) + tabLists} / 工具 ${cap.tools.length}`);
}
console.log(`✓ test-capability-catalog（${CATALOG.length} 个能力，${checks} 项断言）`);
