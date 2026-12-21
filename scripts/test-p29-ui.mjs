// P29：参数中心并入「更新与关于」的源码契约（渲染见 test-ui-render / test-ui-contract）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// P60-R11：文字/视频/音乐的 NAV/PAGES 从能力目录派生。
// P61-R9：05b 改成生成物（数据来自 src/capabilities/catalog.js），NAV/PAGES 派生在 05c；
// 读取方式改成「求值一次拿运行时同一份 NAV/PAGES」，断言语义不变。
const frontData = read('plugins/dsh-genzai-sim-agi/src-ui/05b-capabilities.js');
const frontHelpers = read('plugins/dsh-genzai-sim-agi/src-ui/05c-capability-helpers.js');
const app = read('plugins/dsh-genzai-sim-agi/src-ui/17-app.js') + frontData + frontHelpers;
const frontApi = new Function(
  `${frontData}\n${frontHelpers}\n;return { capabilityNavItems, capabilityPageMetas };`,
)();
const frontNav = frontApi.capabilityNavItems();
const frontPages = frontApi.capabilityPageMetas();
const about = read('plugins/dsh-genzai-sim-agi/src-ui/16c-about.js');
const params = read('plugins/dsh-genzai-sim-agi/src-ui/16e-params.js');
const memoryTabs = read('plugins/dsh-genzai-sim-agi/src-ui/12-tabs-memory.js');
const schema = read('plugins/dsh-genzai-sim-agi/src-ui/05-schema.js');
const inner = read('plugins/dsh-genzai-sim-agi/src-ui/08-inner.js');
const qq = read('plugins/dsh-genzai-sim-agi/src-ui/09-qq.js');
const memory = read('plugins/dsh-genzai-sim-agi/src-ui/11b-memory-v2.js');
const skills = read('plugins/dsh-genzai-sim-agi/src-ui/13b-skills.js');
const turn = read('src/bridge/turn.js');
const overview = read('plugins/dsh-genzai-sim-agi/src-ui/07-overview.js');

// 导航：5 组，不再有参数中心入口。
for (const label of ['总控制台', '角色之家', '平台', '技能', '系统']) {
  assert.ok(app.includes(`group: "${label}"`), `缺少导航组：${label}`);
}
assert.ok(!app.includes('["advanced", "参数中心"'), '左侧栏不应再有参数中心入口');
assert.ok(app.includes('bilibili'), '平台项应写 bilibili');
// P76-S8：技能组 7 项显示名（文字 / 观影 / 听音 / 画画 / 桌宠 / 工作 / 发声）；内部 id 不变，旧「扩展」退场。
// 前三项由能力目录派生（05c），这里按运行时数据核对；其余仍是 17-app 里的字面量。
for (const [id, label] of [['text', '文字'], ['video', '观影'], ['music', '听音']]) {
  const item = frontNav.find((entry) => entry[0] === id);
  assert.ok(item && item[1] === label, `技能组缺少导航项：${id}/${label}`);
}
for (const item of ['["paint", "画画"', '["pet", "桌宠"', '["work", "工作"', '["voice", "发声"']) {
  assert.ok(app.includes(item), `技能组缺少导航项：${item}`);
}
assert.ok(!app.includes('["extensions", "扩展"') && !app.includes('ExtensionsTab'), '旧「扩展」页应已退场');
assert.ok(frontPages.music?.title === '听音' && frontPages.music?.desc.includes('只负责听懂，不负责发声'), '听音页缺少标题/说明');

// About 底部挂参数折叠；Shell 传 paramsIntent。
assert.ok(about.includes('AboutParamsFold'), 'AboutTab 没有挂参数中心折叠');
assert.ok(app.includes('paramsIntent: aboutIntent') && app.includes('openParams'), 'Shell 没有传参数深链意图');
assert.ok(app.includes('next === "advanced"'), '缺少旧 advanced 深链的兼容映射');

// 参数中心：搜索在折叠条上，原始树和“不在这里改”保留。
for (const text of ['function ParameterCenter', 'function AboutParamsFold', '搜索参数', '原始参数树', '这些不在这里改', '只看和默认不同']) {
  assert.ok(params.includes(text), `参数中心缺少：${text}`);
}
assert.ok(!memoryTabs.includes('function AdvancedTab') && !memoryTabs.includes('ADV_FIELD_GROUPS'), '旧 AdvancedTab 仍留在 12-tabs-memory');

// 元数据收口：页面只引用 schema 数组。
for (const name of ['INNER_FIELDS', 'QQ_EXTRA_FIELDS', 'MEMORY_UI_FIELDS', 'MEMORY_CLARITY_FIELDS', 'SKILLS_FIELDS', 'PLATFORM_START_FIELDS']) {
  assert.ok(schema.includes(`const ${name}`), `schema 缺少 ${name}`);
}
// P54-R8：音乐参数进统一配置（分组「音乐」）。
assert.ok(schema.includes('const MUSIC_FIELDS') && schema.includes('group: "音乐"'), 'schema 缺少 MUSIC_FIELDS/音乐分组');
assert.ok(params.includes('...MUSIC_FIELDS') && params.includes('title: "音乐"'), '参数中心没有收录 MUSIC_FIELDS');
assert.ok(inner.includes('groups: INNER_FIELDS'), '内心页没有引用 INNER_FIELDS');
assert.ok(qq.includes('QQ_EXTRA_FIELDS') && qq.includes('goTab("tools")'), 'QQ 页没有引用 schema 额外组 / 工具页入口（P40 起工具开关搬到「工具」页）');
assert.ok(memory.includes('MEMORY_UI_FIELDS') && memory.includes('MEMORY_CLARITY_FIELDS'), '记忆页没有引用 schema 数组');
assert.ok(skills.includes('SKILLS_FIELDS'), '技巧页没有引用 SKILLS_FIELDS');

// 止血提示指到新位置。
assert.ok(turn.includes('更新与关于 → 高级参数 → 单轮保护'), '止血提示没有指到新位置');
assert.ok(turn.includes("tab: 'about'"), '止血证据 tab 没有改 about');
assert.ok(memoryTabs.includes('goTab?.("about", { openParams: true, query: "单轮工具步数" })'), '诊断按钮没有带关键词跳到参数中心');

// P29 补丁：上下文开关在总控卡标题右侧；关闭有提示；旧主编排死代码已删。
assert.ok(overview.includes('qbw-subsys-context-head'), '角色之家上下文开关没有搬到总控卡标题');
assert.ok(overview.includes('qbw-subsys-context-warn'), '上下文关闭时缺少常显警告');
assert.ok(!overview.includes('orchestratorCard'), '旧主编排死代码仍在');
// P69-S4：关闭上下文的原生 confirm 已迁站内 askConfirm（确认键用动作词，不再写「确定」）。
assert.ok(overview.includes('title: "关闭角色之家上下文？"') && overview.includes('confirmText: "关闭"'), '关闭上下文缺少确认');
assert.ok(params.includes('CollapsibleCard') && params.includes('qbw-params-fold') && params.includes('id: "about-params"') && !params.includes('qbw-card qbw-params-fold'), '高级参数外层走统一 CollapsibleCard（不再套旧 qbw-card）');

console.log('✓ test-p29-ui');
