/**
 * 设置页契约（不启浏览器）：
 *   · 加载 client.js 的 factory，检查 B站页确实暴露了「额度」「四类动态」字段；
 *   · 检查 QQ 分享段的字段指向 biliBridge.share / biliBridge.dynamics；
 *   · 检查自动化快照接口被调用。
 *
 * 运行：node scripts/test-client-contract.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const idle = () => {};
const React = {
  Component: class Component { constructor(props) { this.props = props ?? {}; this.state = {}; } setState() {} render() { return null; } },
  createElement: () => null,
  useCallback: (fn) => fn,
  useEffect: idle,
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useState: (value) => [typeof value === 'function' ? value() : value, idle],
};

let client = null;
globalThis.window = {
  __ModuleLoader__: {
    load({ factory }) {
      const module = { exports: {} };
      client = factory((name) => (name === 'react' ? React : {}));
    },
  },
};

await import('../lib/client.js');
assert.ok(client, 'client.js 没有被 ModuleLoader 加载');
assert.ok(Array.isArray(client.BILI_FIELDS), 'BILI_FIELDS 没有导出');
assert.ok(Array.isArray(client.QQ_BILI_SHARE_FIELDS), 'QQ_BILI_SHARE_FIELDS 没有导出');

const biliPaths = client.BILI_FIELDS.flatMap((group) => group.fields.map((field) => field.path.join('.')));
for (const wanted of [
  'limits.daily',
  'limits.replyDaily',
  'limits.taDaily',
  'limits.mineDaily',
  'limits.minePerPerson',
  'limits.globalMin',
  'limits.perUpMin',
  'limits.perVideoMin',
  'limits.perThreadMin',
  'dynamics.enabled',
  'dynamics.gapMin',
  'dynamics.kinds.best.enabled',
  'dynamics.kinds.best.slot',
  'dynamics.kinds.best.minLen',
  'dynamics.kinds.best.maxLen',
  'dynamics.kinds.best.prefix',
  'dynamics.kinds.gaming.slot',
]) {
  assert.ok(biliPaths.includes(wanted), `B站页缺少可编辑字段：${wanted}`);
}

const sharePaths = client.QQ_BILI_SHARE_FIELDS.map((field) => field.path.join('.'));
for (const wanted of [
  'biliBridge.enabled',
  'biliBridge.share.enabled',
  'biliBridge.share.times',
  'biliBridge.share.groups',
  'biliBridge.share.gapMs',
  'biliBridge.share.cardMode',
  'biliBridge.dynamics.enabled',
  'biliBridge.dynamics.pollIntervalMs',
  'biliBridge.dynamics.groups',
]) {
  assert.ok(sharePaths.includes(wanted), `QQ 分享段缺少字段：${wanted}`);
}

const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'client.js'), 'utf8');
assert.ok(source.includes('"/bili/automation"'), '设置页没有调用 /bili/automation');
assert.ok(source.includes('AutomationCard'), '设置页没有今天用量卡片');
assert.ok(source.includes('QqShareSection'), '设置页没有 QQ 分享段');
// PITFALLS #21：QQ 分享段以前藏在 B站 页最底部、还是折叠的，用户找不到。
assert.ok(source.includes('视频分享'), 'QQ 分享段标题必须写人话（「视频分享」）');
assert.ok(source.includes('"/bili/share-now"'), '缺少「立即分享一次」接口调用');
assert.ok(source.includes('goTab'), 'QQ 页缺少跳转到 B站 页的入口');
const cardModeField = client.QQ_BILI_SHARE_FIELDS.find((f) => f.path.join('.') === 'biliBridge.share.cardMode');
assert.equal(cardModeField?.kind, 'select', '分享形式必须是下拉，不是布尔开关');
// P69-S4 FE-22：miniapp 已下架，不再是可选项；旧值仍要能在界面里显示（列表映射 + 下拉补项）。
assert.deepEqual((cardModeField.options ?? []).map(([v]) => v), ['text', 'off'], '已下架的小程序卡片不能再被选中');
assert.ok(source.includes('miniapp: "小程序卡片（已下架）"'), '旧 cardMode=miniapp 仍要能显示标签');
assert.ok(source.includes('小程序卡片（已下架，仅旧值）'), '旧 cardMode=miniapp 在分享设置里仍要能显示');
assert.ok(!source.includes('小程序卡片（已下架，不推荐）'), '旧的下拉可选项文案不能再出现');

// QQ 白名单必须在设置页有一张常驻卡片（PITFALLS #27：以前只藏在折叠的「白名单与权限」组里）。
assert.ok(source.includes('WhitelistCard'), 'QQ 页缺少白名单卡片');
assert.ok(source.includes('QQ 白名单（群 / 人）'), '白名单卡片标题必须写人话');
assert.ok(source.includes('allow.groups') && source.includes('allow.private'), '白名单卡片没有绑定 allow.groups / allow.private');
assert.ok(source.includes('把管理员加进去'), '缺少「管理员不在私聊白名单」的修复入口');
// QQ 黑名单（2026-10-23 用户要求：白名单底下加黑名单，无论什么群都不响应黑名单里的人）。
assert.ok(source.includes('BlacklistCard'), 'QQ 页缺少黑名单卡片');
assert.ok(source.includes('QQ 黑名单（人 / 群 / 私聊）'), '黑名单卡片标题必须写人话');
assert.ok(source.includes('deny.users'), '黑名单卡片没有绑定 deny.users（人的黑名单）');
assert.ok(source.includes('把管理员移出黑名单'), '缺少「管理员在黑名单里」的修复入口');
// 2026-10-23 实测踩坑：把要「彻底拉黑」的人填进了私聊黑名单，群里却还在回。
// 卡片必须把「仅拦私聊」说清楚，并给一键迁移到「拉黑的人」。
assert.ok(source.includes('仅拦私聊'), '私聊黑名单没有标明「只在私聊里生效」');
assert.ok(source.includes('加到「拉黑的人」'), '缺少「只填在私聊黑名单」的一键迁移按钮');
const qqPaths = client.QQ_FIELDS.flatMap((group) => group.fields.map((field) => field.path.join('.')));
for (const dup of ['deny.private', 'deny.groups', 'deny.users']) {
  assert.ok(!qqPaths.includes(dup), `黑名单应只在卡片里编辑（${dup} 不能被高级参数重复一份）`);
}
assert.ok(source.includes('h(BlacklistCard'), 'QQ 页没有渲染黑名单卡片');
assert.ok(source.includes('onDenyChange: (key, list) => set(["deny", key], list)'), '黑名单卡片没有接线到 deny.*');
for (const key of ['users', 'groups', 'private']) {
  assert.ok(source.includes(`setList("${key}")`), `黑名单卡片缺少 ${key} 的输入框`);
  assert.ok(source.includes(`deny.${key}`), `黑名单卡片的标题/提示里没有写出 deny.${key}`);
}
assert.ok(!qqPaths.includes('allow.groups') && !qqPaths.includes('allow.private'), '白名单应只在卡片里编辑，避免两处输入框');

// 内心活动：规划/情绪/情感/心念；前代目的 UI 已删除；规划可设闹钟。
assert.ok(source.includes('function InnerActivityTab'), '缺少「内心活动」页入口组件');
assert.ok(source.includes('function InnerActivityPanel'), '缺少内心活动（规划/情绪/情感/心念）面板');
assert.ok(source.includes('["inner", "内心活动"'), '设置页缺少「内心活动」入口（inner）');
// 心念（P2-R2）：第四块、置顶+流水、只读、两项设置。
assert.ok(source.includes('["thoughts", "心念"]'), '内心活动缺少「心念」页签');
assert.ok(source.includes('qbw-thought-pinned') && source.includes('qbw-thought-list'), '心念缺少置顶卡/流水列表结构');
assert.ok(source.includes('只有角色能写'), '心念缺少只读说明');
assert.ok(source.includes('characterHome.thoughts.pinSlots') && source.includes('characterHome.thoughts.maxTokens'), '详细设置缺少心念置顶/预算');
assert.ok(source.includes('thoughtsStats') && source.includes('thoughtCaps'), '心念页没有读宿主统计/配置');
assert.ok(source.includes('function PlanAlarm') && source.includes('alarmAt'), '规划缺少闹钟控件/字段');
assert.ok(source.includes('planAlarms.enabled') && source.includes('planAlarms.quietStart'), '规划详细设置缺少闹钟配置');
// 情绪/情感：自定义维度也只能看不能改；七档刻度必须在源码里。
assert.ok(!source.includes('function CustomMoodValue'), '自定义情绪/情感不能再有数值输入组件');
assert.ok(!source.includes('qbw-mood-value'), '自定义情绪/情感不能再有数值输入样式');
assert.ok(source.includes('function MoodScaleLegend'), '缺少七档刻度图例');
assert.ok(source.includes('极低') && source.includes('超级高'), '缺少七档刻度文案');
assert.ok(source.includes('数值只由角色更新'), '情绪/情感页缺少「数值只由角色更新」提示');
assert.ok(!source.includes('function PurposeCard') && !source.includes('function PurposeCarrierCard'), '前代目的 UI 必须删除');
assert.ok(!source.includes('"/purpose/status"') && !source.includes('"/purpose/preview"') && !source.includes('"/purpose/run"'), '前端不应再调用前代 purpose 接口');
// P66-R1：第三方桌宠模块卡已退役（安装器/下载地址/移除入口全部删除）；
// 新「桌宠」页在 R4 接 /pet/status|start|stop|settings，不再走第三方安装流程。
assert.ok(!source.includes('function PetModuleSection'), '技巧库第三方桌宠模块卡应已退役');
assert.ok(!source.includes('/pet/install') && !source.includes('remove-module'), '前端不应再调用第三方桌宠安装器接口');
// P66-R4：技能组「桌宠」独立页 + 只走新控制面接口。
assert.ok(source.includes('function PetTab') && /\[\s*"pet"\s*,\s*"桌宠"/.test(source), '技能组缺少独立「桌宠」页');
assert.ok(source.includes('"/pet/status"') && source.includes('"/pet/settings"') && source.includes('/pet/${action}'), '桌宠页没有走 /pet/status|settings|action');
// 宿主侧接线：代码早就从 lib/index.js 拆到 lib/routes/* 与 lib/services/*（结构拆分第 8~31 刀）。
// 只扫 index.js 会让"前端 ↔ 宿主接线"这条守门人在代码搬迁后**静默失守**——它红过，
// 但红的原因是测试找错文件，不是接线断了。这里按"宿主源码整体"扫描，断言仍锚定真实符号。
const libDir = path.join(import.meta.dirname, '..', 'lib');
const hostSourceFiles = [
  path.join(libDir, 'index.js'),
  ...['routes', 'services'].flatMap((dir) => {
    const abs = path.join(libDir, dir);
    if (!fs.existsSync(abs)) return [];
    return fs.readdirSync(abs, { recursive: true })
      .map((name) => path.join(abs, name))
      .filter((file) => file.endsWith('.js') && fs.statSync(file).isFile());
  }),
];
const pluginHostSource = hostSourceFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
const voicePetSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'routes', 'voice-pet.js'), 'utf8');
const petRouteSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'routes', 'pet.js'), 'utf8');
assert.ok(pluginHostSource.includes('createPetApiService') && pluginHostSource.includes('path: deps.petApi.prefix'), '插件没有注册桌宠专用 pet-api');
assert.ok(petRouteSource.includes('petChat.emit({'), '页面测试消息没有推给桌宠气泡');
assert.ok(pluginHostSource.includes('createPetChatService'), '插件没有装配桌宠对话服务');
assert.ok(petRouteSource.includes("suffix === '/focus'") && petRouteSource.includes('petChat.setFocus'), '插件缺少专注模式接口');
assert.ok(!voicePetSource.includes('petService.install'), '第三方桌宠安装器端点应已退役');
assert.ok(!pluginHostSource.includes('createPurposeHandler') && !pluginHostSource.includes('createPetPurposeService'), '前代目的机制已删除，不应再装配');

// 平台启动开关（2026-11-07 用户要求：自动启动跟各自启动键放在一起；P36-R3 改成 /processes）：
//   · 开关页进程行每行一个「随 DSH 启动」勾选；
//   · 勾选走 POST /processes {action:'auto-start',id,enabled}，不再直接改 unified.platforms.start；
//   · 原来的独立 PlatformStartCard 移除，避免两个写入口。
assert.ok(!source.includes('function PlatformStartCard'), '不应再有独立的 PlatformStartCard');
assert.ok(!source.includes('h(PlatformStartCard'), 'QQ / B站 页不应再渲染启动开关卡片');
assert.ok(source.includes('className: "qbw-launch-auto"'), '开关页缺少启动键后的「自动启动」选项');
assert.ok(source.includes('action: "auto-start", id, enabled'), '自动启动没有走 /processes 的 auto-start');
assert.ok((source.match(/auto: true/g) ?? []).length >= 3, '一键启动三项（QQ/B站/语音）都要有自动启动选项');
assert.ok(!source.includes('QQ 启动开关已关闭；先打开再重启'), '自动启动关闭不应再禁用「保存并生效」');
// P77-S3：保存后的 warnings 进下栏常驻消息台（warn 级），每条都能单独关闭；不再有 body 顶部黄框。
assert.ok(source.includes('className: "qbw-msg-close"') && source.includes('"关闭这条消息"') && source.includes('关闭${label}消息'), '消息台里的每条消息（含保存后的警告）必须可单独关闭');
for (const label of ['启动所选', '停止所选', '运行参数']) {
  assert.ok(source.includes(label), `开关页缺少：${label}`);
}
for (const action of ['start-selected', 'stop-selected']) {
  assert.ok(source.includes(`"${action}"`), `设置页没有调用 ${action}`);
  assert.ok(pluginHostSource.includes(`action === '${action}'`), `插件代理缺少 ${action} 动作`);
}
assert.ok(source.includes('voiceBranch'), '语音缺少本地/云端分支选择');
assert.ok(source.includes('start-selected'), '开关页缺少启动入口');
assert.ok(!source.includes('一键启动（含 SnowLuma）'), '旧的一键启动按钮应被整合');
assert.ok(!source.includes('随 DSH 启动自动拉起 QQ 桥接'), '旧 bridge.autoStart 开关不应恢复');
assert.ok(!source.includes('板块总开关'), '开关页不应再有鸡肋的「板块总开关」列表');
assert.ok(source.includes('qbw-launch-row') && source.includes('qbw-p48-param-table') && source.includes('qbw-metric'), '开关页缺少合并后的板块行/运行参数表');
assert.ok(source.includes('还在读取状态') && source.includes('const mainTruth = deriveSubsystemStatus({') && source.includes('const qqTruth = deriveQqStatus({'), '开关页缺少加载态/真值表状态（P77-S7 起关闭与桥接异常都走共享真值表）');
// P29/P36：语音分支已收进开关页的启动选项；存在 voiceBranch 状态即可（见上一条）。
// 2026-11-14 R10.1：主编排不再单独占开关卡，收进四子系统卡脚注。
assert.ok(source.includes('角色之家上下文') && source.includes('"characterHome", "enabled"'), '开关页缺少角色之家上下文开关');
assert.ok(!source.includes('角色之家 · 主编排'), '开关页不应再有独立主编排卡');
assert.ok(source.includes('h(OverviewTab, {') && source.includes('qq: normalizedQq, setQq: setQqPath'), 'OverviewTab 必须收到主编排所需的 qq/setQq');
assert.ok(pluginHostSource.includes('createOrchestratorService') && pluginHostSource.includes('orchestrator.status('), '宿主没有装配主编排/overview 状态');
// 2026-11-14 四子系统总控：四个开关默认关，保存不自动启动桥接。
// P73-S7 加微信、P80-S9 加游戏：七子系统口径（跟 src/subsystems/catalog.js：main/qq/wechat/bili/work/paint/game）。
assert.ok(source.includes('qbw-subsys-card') && source.includes('总控 · 七个子系统'), '开关页缺少七子系统总控卡');
assert.ok(source.includes('overview?.subsystems'), '总控卡没有读宿主 subsystems 运行态');
assert.ok(source.includes('main?.running') || source.includes('subStatus.main'), '总控卡没有主循环运行态');
assert.ok(pluginHostSource.includes('createSubsystemSupervisor'), '宿主没有装配四子系统总控');
assert.ok(source.includes('qbw-subsys-grid') && source.includes('qbw-subsys-tile'), '总控卡缺少 2×2 对称网格/卡片');
assert.ok(source.includes('action: "apply", switches') && source.includes('applySubsystems'), '四子系统没有走勾选 + 启动/停止所选');
assert.ok(source.includes('MAIN_REQUIRED') && source.includes('stopAllSubsystems'), '四子系统缺少主循环优先级/一起停止');
assert.ok(source.includes('默认全关'), '总控卡没有说明默认全关');
assert.ok(source.includes('桥接是所有子系统的工具通道'), '总控卡没有说明 QQ 开关与桥接的分工');
assert.ok(source.includes('叫醒一次') && source.includes('"wake-main"'), '总控卡缺少主循环「叫醒一次」');
assert.ok(source.includes('promptCountToday') && source.includes('lastPromptAt'), '总控卡没有显示主循环醒次数/上次醒');
// P2-R7：提示词注入卡（角色卡页四板块；平台页只留跳转）。
assert.ok(source.includes('function PromptInjectionCard') && source.includes('function PromptLinkCard'), '缺少提示词注入卡/平台跳转');
assert.ok(source.includes('/prompt-modules'), '提示词注入没有读宿主 API');
assert.ok(source.includes('action: "reset"') && source.includes('action: "reset-factory"'), '提示词注入缺少恢复默认/恢复出厂');
assert.ok(source.includes('action: "set-default"') && source.includes('action: "reorder"'), '提示词注入缺少设为默认/排序');
assert.ok(source.includes('action: "add-custom"') && source.includes('action: "remove-custom"'), '提示词注入缺少自定义段新建/删除');
assert.ok(source.includes('action: "copy-to"'), '提示词注入缺少复制');
assert.ok(!source.includes('action: "gate"'), 'P5-R1 起门禁界面应已下线');
assert.ok(source.includes('action: "preview"') && source.includes('最终提示词预览'), '提示词工作区缺少最终预览');
assert.ok(source.includes('action: "preset-save"') && source.includes('action: "preset-reset"'), '预设层缺少保存/单节恢复');
assert.ok(source.includes('action: "preset-reorder"') && source.includes('action: "preset-diff"'), '预设层缺少排序/差异');
assert.ok(source.includes('系统预设') && source.includes('注入层'), '提示词注入缺少注入层/系统预设页签');
assert.ok(source.includes('presetOverrideBlock') && source.includes('覆盖 '), '最终预览缺少预设覆盖块/改动计数');
assert.ok(source.includes('action: "language-save"') && source.includes('action: "language-reset"'), '语言模式缺少正文保存/恢复');
assert.ok(source.includes('action: "language-default"') && source.includes('action: "language-init"'), '语言模式缺少默认/初始化');
assert.ok(source.includes('languageModes') && source.includes('home_language_mode'), '语言模式缺少列表/工具指针');
assert.ok(source.includes('action: "save-examples"') && source.includes('对话参考（JSONL）'), '技巧页缺少语言模式对话参考编辑');
assert.ok(source.includes('语言模式正文') && source.includes('去提示词注入改正文'), '技巧页缺少语言模式正文只读说明');
assert.ok(source.includes('工具指针：正文是指针行') && source.includes('{{变量}}'), '动态段没有类型/模板说明');
assert.ok(!source.includes('initialVariablesOpen') && !source.includes('qbw-pi-vars') && !source.includes('qbw-var-row'), '变量面板（顶部按钮/面板/徽章/速查）应已删除');
assert.ok(!source.includes('1 全文') && !source.includes('5 工具') && !source.includes('类型5'), '类型标签不应再带编号');
assert.ok(source.includes('提示词注入') && source.includes('主循环') && source.includes('B站') && source.includes('工作'), '提示词注入缺少四板块');
assert.ok(source.includes('按 groupLabel 加分组标题') && source.includes('未启用段收进底部'), '提示词分组/其他段说明缺失');
// P73-S7：提示词页签补上第六面「微信」后，分组/其他段对六个板块一视同仁。
assert.ok(source.includes('分组对六个板块一视同仁'), '分组/其他段不只作用在 QQ 板块');
assert.ok(source.includes('两侧已一起收起') && source.includes('联动的'), '提示词注入缺少两侧同步收起/展开说明');
assert.ok(source.includes('restartBridgeIfRunning') === false, '前端不应直接调用 restartBridgeIfRunning（它是宿主守卫）');
assert.ok(pluginHostSource.includes('restartBridgeIfRunning'), '配置保存没有接桥接重启守卫');
// P64-R2：桥接在跑时才分「保存并生效 / 仅保存（不重启）」；没在跑只留一个「保存」。
assert.ok(source.includes('const primaryLabel = saving ? "保存中…" : bridgeRunning ? "保存并生效" : "保存"') && source.includes('"仅保存（不重启）"') && source.includes('bridge.running === true ? save(true) : save(false)'),
  '保存按钮没有按桥接是否在跑切换文案/行为');
assert.ok(source.includes('桥接未运行'), '保存按钮/提示缺少“桥接未运行”文案');
// 2026-11-09 非结构升级：切页草稿保护、页面错误边界、诊断遥测。
assert.ok(source.includes('onDirtyChange') && source.includes('当前页有未保存的改动'), '切页缺少草稿保护');
assert.ok(source.includes('PageErrorBoundary') && source.includes('这一页出错了'), '缺少页面错误边界');
assert.ok(source.includes('最近唤醒'), '诊断页缺少最近唤醒卡');
assert.ok(source.includes('snapshotNote'), '角色卡存档缺少 append-only 语义提示');
assert.ok(source.includes('主循环 + QQ + 微信 + B站 + 工作 + 画画 + 游戏 + 后台其他'), '额度页缺少八类口径提示');
assert.ok(source.includes('/token-budget-history'), '额度页缺少历史接口');

// 设置页 IA（2026-10-24 大清理）：人设/角色合并，关键设置常驻，其余进「高级设置」。
assert.ok(source.includes('function AdvancedSettings'), '缺少统一的「高级设置」折叠组件');
assert.ok(source.includes('function Section({ title, note, children, defaultOpen = false, collapsible = true, actions })'), 'Section 必须支持 collapsible + actions（高级设置里不再折叠套折叠，操作进组头）');
// v2：角色卡是六维结构化卡，不再是四层 textarea。
assert.ok(source.includes('function CharactersTab'), '「角色之家 · 角色卡」页没有挂上');
assert.ok(source.includes('六维已填'), '角色卡页要有六维填写统计');
assert.ok(source.includes('/character-card'), '角色卡页要走 /character-card 接口');
assert.ok(source.includes('保存角色卡'), '角色卡页要能保存整张卡');
assert.ok(source.includes('最终提示词预览'), '角色卡页要有「最终提示词预览」');
assert.ok(!source.includes('实际注入预览'), '旧的「实际注入预览」应已删除');
assert.ok(source.includes('function PromptWorkspace') && source.includes('function FinalPromptPreviewCard'), '角色卡页缺少提示词工作区/最终预览组件');
assert.ok(source.includes('qbw-prompt-workspace') && source.includes('qbw-final-preview'), '提示词工作区缺少左右并排结构');
assert.ok(source.includes('刷新预览') && source.includes('换板块'), '最终预览缺少手动刷新/换板块');
assert.ok(source.includes('✎ 重命名') || source.includes('重命名'), '角色卡页要能改按钮上的名字');
assert.ok(source.includes('从记忆生成'), '角色卡页要有「从记忆生成」');
assert.ok(source.includes('旧版人格补充'), '角色卡页要保留旧版人格补充');
assert.ok(source.includes('际') && source.includes('形') && source.includes('喜') && source.includes('识') && source.includes('业') && source.includes('神'), '六维缺项');
assert.ok(source.includes('data-dim') && source.includes('aria-selected'), '六维按钮缺少可访问的 tab 标记（改回只有「际」会立刻报）');
assert.ok(source.includes('qbw-role-bar') && source.includes('新建角色'), '角色卡页缺少角色选择/新建行');
assert.ok(source.includes('qbw-role-grid') && source.includes('qbw-role-card'), '角色切换必须是大卡片按钮，不能只剩小 chip');
assert.ok(!source.includes('选择当前角色'), '角色切换不应再同时保留下拉框');
assert.ok(source.includes('add-field') && source.includes('remove-field') && source.includes('restore-fields'), '角色卡缺少字段增删/补全接口');
assert.ok(source.includes('qbw-field-tools') && source.includes('添加自定义项'), '角色卡缺少子维添加自定义项入口');
assert.ok(source.includes('qbw-archive') && source.includes('h("details"'), '存档与回档必须默认折叠');
assert.ok(source.includes('removeCharacter') && source.includes('action: "delete"'), '角色卡页缺少删除角色入口');
// 技巧页：系统示例已移除（2026-11-25 主人要求）；只保留真实技巧。
assert.ok(source.includes('function SkillsTab'), '缺少「技巧」页组件');
assert.equal(source.includes('群友版提示词'), false, '技巧页不应再有群友版提示词示例');
assert.equal(source.includes('example-qq-chat-v2'), false, '技巧页不应再引用系统示例 id');
assert.ok(source.includes('技巧库'), '技巧页缺少技巧库');
assert.ok(source.includes('重要度') && source.includes('qbw-plan-importance'), '规划缺少重要度参数/排序提示');
assert.ok(source.includes('重要度 0–10'), '规划重要度没有标成 0–10');
assert.ok(source.includes('qbw-plan-list') && source.includes('qbw-plan-completed'), '规划缺少固定滚动列表/完成区');
assert.ok(source.includes('近21天') && source.includes('近3个月') && source.includes('近2年'), '规划完成区缺少三档区间');
assert.ok(source.includes('详细设置') && source.includes('characterHome.planCaps.short'), '规划页缺少上限详细设置');
assert.ok(source.includes('新增情绪维度') && source.includes('新增情感维度'), '情绪/情感缺少自定义维度入口');
assert.ok(source.includes('基础 · 锁定'), '基础情绪/情感必须显示为锁定不可改');
assert.ok(source.includes('function MemoryV2Panel'), '缺少四层记忆面板');
assert.ok(source.includes('/memory-v2'), '记忆页没有接 /memory-v2');
assert.ok(source.includes('瞬时') && source.includes('短时') && source.includes('长时') && source.includes('关键'), '四层记忆缺层名');
// 四层四种看法：终端 / 轮次对话 / 日记 / 书页+评论。
// P64-R5：MemoryTerminal 死组件已删（瞬时层 P46-R5 起改成控制台对话，终端组件不再渲染）；
// 终端回放样式（qbw-term*）暂时保留给旧回放外观，别再往回加组件。
assert.ok(!source.includes('function MemoryTerminal'), '瞬时终端死组件 MemoryTerminal 应该删掉');
assert.ok(source.includes('qbw-term') && source.includes('transientSpeed'), '终端回放样式/速度配置应保留');
// P46-R5：瞬时层改成控制台对话（终端样式保留，MemoryTerminal 代码保留但不再渲染）。
assert.ok(source.includes('function ConsoleChat') && source.includes('qbw-console'), '缺控制台对话组件/样式');
assert.ok(source.includes('qbw-console-status') && source.includes('consoleHeadText') && !source.includes('TRANSIENT // MAIN LINK'), '控制台页头应用中文状态，不再写 TRANSIENT // MAIN LINK');
assert.ok(source.includes('consoleMessages') && source.includes('consoleStream'), '记忆设置缺少控制台条数/流式开关');
assert.ok(source.includes('"/console-chat"'), '控制台没有接 /console-chat 接口');
// P46-R6：80 条、空闲回放、1 秒轮询（隐藏暂停/3 秒超时/单在途）、减少动态。
assert.ok(source.includes('consoleMessages: 80'), '控制台默认 80 条缺失');
assert.ok(source.includes('更早的记录在短时记忆里'), 'hasMore 提示缺失');
assert.ok(source.includes('CONSOLE_IDLE_MS = 60_000'), '空闲回放应为 60 秒');
assert.ok(source.includes('CONSOLE_POLL_MS = 1000') && source.includes('CONSOLE_TIMEOUT_MS = 3000'), '轮询 1 秒/3 秒超时缺失');
assert.ok(source.includes('inFlight.current') && source.includes('document.hidden'), '轮询应单在途/隐藏暂停');
assert.ok(source.includes('prefersReducedMotion') && source.includes('prefers-reduced-motion'), '减少动态偏好未处理');
// P77-S12 把用户可见文案的泛称统一成小写 ta（docs/UI-TEXT-RULES §6）；旧断言里的「她正在做事…」
// 已经不是当前文案。这里改钉现在的四种状态文案，并顺手拦回退：不许再出现「她」。
assert.ok(source.includes('主循环未开启') && source.includes('正在启动') && source.includes('ta 正在做事…') && source.includes('空闲回放中'), '控制台状态文案不全');
assert.equal(source.includes('她正在做事'), false, '控制台状态文案应统一小写 ta（不再用「她」）');
assert.ok(source.includes('qbw-mem-cards') && source.includes('function MemoryStatCard'), '缺静止参数卡');
assert.ok(source.includes('qbw-mem-seg') && !source.includes('qbw-mem-stat'), '记忆页只能保留一个切换入口');
// P48-R4：页签只留四层（数字生命卡改成汇总/合计行按钮）；默认瞬时；瞬时填满；回放开关默认开。
const memLayersBlock = (source.match(/const MEM_LAYERS = \[([\s\S]*?)\];/) || [])[1] || '';
assert.equal((memLayersBlock.match(/\["/g) || []).length, 4, `MEM_LAYERS 应只有四层：${memLayersBlock}`);
assert.equal(memLayersBlock.includes('"digital"'), false, 'MEM_LAYERS 不应再有 digital 页签');
assert.ok(!/\[\s*"digital"\s*,\s*"数字生命卡"\s*\]/.test(source), '数字生命卡不应再出现在 MEM_LAYERS');
assert.ok(source.includes('initialLayer = "transient"'), '记忆页默认层应为瞬时');
assert.ok(source.includes('qbw-p48-mem-summary') && source.includes('qbw-p48-mem-digital'), '数字生命卡按钮入口/瞬时汇总行缺失');
assert.ok(source.includes('← 返回记忆'), '数字生命卡面板缺少「返回记忆」');
assert.ok(source.includes('qbw-p48-mem-fill'), '记忆页填满 class 链路缺失');
assert.ok(source.includes('consoleReplay: true') && source.includes('consoleReplay: raw.consoleReplay !== false'), '空闲回放默认开缺失');
assert.ok(source.includes('characterHome.memoryUi.consoleReplay') && source.includes('"空闲回放"'), 'MEMORY_UI_FIELDS 缺少「空闲回放」');
// P48-R5：岛屿输入 + 自动滚动/回放 + 回到底部；滚轮不再退出回放。
assert.ok(source.includes('qbw-p48-composer-island') && source.includes('qbw-p48-composer-bar'), '岛屿输入/细栏缺失');
assert.ok(source.includes('qbw-p48-jump') && source.includes('stickRef') && source.includes('showJump'), '回到底部/跟随状态缺失');
assert.ok(source.includes('CONSOLE_COUNT_VISIBLE_AT'), '字数阈值常量缺失');
assert.ok(source.includes('onOpenSettings'), '显示设置未传进控制台');
assert.equal(source.includes('addEventListener("wheel"'), false, '滚轮不应再退出回放');
assert.ok(source.includes('window.addEventListener("pointerdown", wake)') && source.includes('window.addEventListener("touchstart", wake'), '回放退出监听缺失');
assert.ok(source.includes('uiRef.current?.consoleReplay === false'), 'consoleReplay=false 未生效');
assert.ok(source.includes('if (mode !== "replay" || !stickRef.current) return;'), '回放跟随滚动缺失');
assert.ok(source.includes('transientSpeed') && source.includes('qbw-term-speed'), '缺终端速度控件/配置');
assert.ok(!source.includes('repeating-linear-gradient'), '终端不应再用老电视扫描线');
assert.ok(source.includes('function ShortRoundCard') && source.includes('qbw-chat-bubble'), '缺短时轮次对话卡');
assert.ok(source.includes('function LongDiaryCard') && source.includes('qbw-diary-thought'), '缺长时日记卡');
assert.ok(source.includes('function CriticalMemoryPage') && source.includes('qbw-crit-reader') && source.includes('qbw-comment-add'), '缺关键两栏书页/评论');
assert.ok(source.includes('"title-short"') && source.includes('"add-comment"'), '缺短时取名/关键评论接口');
assert.ok(source.includes('memoryUi.shortMaxRounds') && source.includes('memoryUi.criticalMaxEntries'), '缺记忆页显示上限');
assert.ok(source.includes('全部收起'), '记忆页要有全部收起（默认不展开全部）');
assert.ok(source.includes('h(SkillsTab'), '「角色之家 · 技巧」页没有挂上');
// 程序技巧 UI：类型切换、代码、试运行、启用、全局总开关（2026-11-13）。
assert.ok(source.includes('文本层 · 开') && source.includes('程序层 · 开') && source.includes('module.exports'), '技巧页缺少双层编辑');
assert.ok(source.includes('待确认的技巧提议') && source.includes('resolve-proposal'), '技巧页缺少提议确认');
assert.ok(source.includes('permissionLevels') && source.includes('程序权限'), '技巧页缺少权限级别');
// 2026-11-14 R8：工作执行态 + 验证码说明（P33-R3：12 位码改为主人私聊发，工作会话看不到）。
assert.ok(source.includes('执行中') && source.includes('6 位计划码显示在工作会话里'), '工作卡缺少执行态/验证码说明');
assert.ok(source.includes('pendingCommands'), '工作卡缺少待执行命令数');
// R9/P79：只保留二代模式；旧入口不再出现在下拉里。运行模式已是预留位，说明用当前人话，不再露出内部值 reserved2。
assert.ok(source.includes('工具仿真"') && source.includes('没有可切换的模式') && source.includes('运行模式是预留位'), '运行模式缺少只读说明');
assert.ok(!source.includes('closed-agent（封闭）') && !source.includes('chat（一代普通）'), '旧模式仍出现在下拉里');
// R10.1：开关页只留“四子系统 + 进程启动”两层；主编排不再单独占开关卡。
assert.ok(source.includes('进程层 · 不是角色开关') && source.includes('角色之家上下文'), '开关页缺少两层说明/上下文开关');
assert.ok(!source.includes('"角色之家 · 主编排"'), '主编排仍作为独立开关卡出现');
assert.ok(source.includes('set-enabled') && source.includes('允许模型运行'), '技巧页缺少主人启用程序的入口');
assert.ok(source.includes('runProgram') && source.includes('试运行'), '技巧页缺少程序试运行');
assert.ok(source.includes('programsEnabled') && source.includes('允许程序技巧运行'), '技巧页缺少程序技巧总开关');
assert.ok(source.includes('h(SkillsTab, { qq, setQq: setQqPath'), '技巧页没有接配置，总开关无法保存');
assert.ok(!source.includes('["persona", "人设"]'), '「人设」标签必须并入「角色」，不能留第二个入口');
assert.ok(!source.includes('function PersonaTab'), '旧的 PersonaTab 必须删掉，避免两套人格卡入口');
assert.ok(!source.includes('goTab?.("persona")'), '还有按钮跳去已删除的「人设」页');
for (const [marker, page] of [
  ['h(QqFishGuardStatusCard, { busy, embedded: true })', 'QQ'],
  ['h(FishGuardStatusCard, { busy, toast, compact: true })', 'B站'],
  ['h(MemoryV2Panel, props)', '记忆'],
  ['title: `备份', '诊断'],
]) {
  assert.ok(source.includes(marker), `${page}页的关键/高级组件缺失：${marker}`);
}
assert.ok(!source.includes('ExtensionsTab') && !source.includes('配置 JSON（高级）') && !source.includes('api("/extensions"'), 'P76-S8：旧扩展页/旧扩展 API 已退场，不留隐藏占位');
assert.ok(source.includes('qbw-diag-grid'), '诊断页缺少「体检 / 待处理 / 路径」网格');
assert.ok(source.includes('className: "qbw-diag-col qbw-diag-col-left"') && source.includes('className: "qbw-diag-col qbw-diag-col-right"'), '诊断页两栏没有独立堆叠');
assert.ok(source.includes('className: "qbw-seg"'), '诊断日志缺少插件/桥接切换');
assert.ok(source.includes('需要你处理'), '诊断页缺少「需要你处理」卡片');
assert.ok(source.includes('/logs?lines=160'), '诊断页日志卡没有读取日志');
// 2026-11-13：日志顶部最新、从上到下从新到旧；刷新有扫描线；右栏固定长度。
assert.ok(source.includes('qbw-log-panel') && source.includes('qbw-log-line'), '诊断日志没有终端式行渲染');
assert.ok(source.includes('qbw-diag-log-card') && source.includes('qbw-log-shell'), '日志卡缺少终端外壳');
assert.ok(source.includes('logStickRef') && source.includes('scrollHeight'), '日志没有「默认跟随最新」的滚动逻辑');
assert.ok(source.includes('qbw-log-scan') && source.includes('is-refreshing'), '日志刷新缺少科幻扫描线效果');
assert.ok(source.includes('jumpToNewest'), '日志缺少「回到最新（顶部）」入口');
assert.ok(source.includes('.split("\\n").reverse()'), '日志应从新到旧渲染');
assert.ok(source.includes('el.scrollTop = 0'), '日志默认应停在顶部最新一行');
assert.ok(source.includes('socialV2.turnGuard.maxSteps') && source.includes('单轮保护'), '单轮保护设置没有暴露到参数中心');
assert.ok(source.includes('ev.gate === "turn-guard"') && source.includes('去改设置'), '诊断止血事件缺少去改设置入口');
// 2026-11-13 排版：左只体检；右按「待处理→日志→备份→唤醒→队列→路径」；后四个默认折叠。
assert.ok(source.includes('qbw-diag-col-left') && source.includes('checkCard'),
  '诊断页左栏应只放体检');
assert.ok(source.includes('qbw-diag-col-right') && source.includes('gateCard') && source.includes('backupCard'),
  '诊断页右栏缺少待处理/备份');
for (const [component, title] of [['backupCard', '备份'], ['telemetryCard', '最近唤醒'], ['queueCard', '队列 / 延迟'], ['pathCard', '路径']]) {
  assert.ok(source.includes(`h(DiagFold, {`) && source.includes(component), `诊断页缺少折叠卡 ${component}`);
}
assert.ok(!source.includes('AdvancedSettings, { note: "备份恢复'), '诊断页不应再有高级设置（备份已解放）');
assert.ok(source.includes('className: "qbw-live-toggle"') && source.includes('qbw-live-dot'), '诊断日志缺少自动刷新开关/状态点');
assert.ok(source.includes('}, 20_000)'), '诊断日志自动刷新应每 20 秒一次');
assert.ok(source.includes('/gate-events?limit=30'), '诊断页没有拉取闸门提醒');
// R38：体检按四组显示；「新手安装」只补基础环境，四子系统项只体检。
assert.ok(source.includes('qbw-diag-group') && source.includes('checkRow'), '诊断页缺少分组体检渲染');
for (const group of ['基础环境', '主循环', 'QQ', '微信', 'B站', '工作', '画画', '平台 / 需自备', '安全与可选']) {
  assert.ok(source.includes(group), `诊断页缺少分组：${group}`);
}
assert.ok(!source.includes('"基础环境", "子系统", "平台", "安全与可选"'), '诊断页旧四分组兜底应已移除');
assert.ok(source.includes('新手安装（基础环境）'), '诊断页的一键安装应明确只补基础环境');
assert.ok(!source.includes('一键安装（全部）'), '不应再宣称一键安装全部');
assert.ok(source.includes('只补基础项'), '诊断页缺少「只补基础项」按钮');
assert.ok(source.includes('dist/installer/install.bat') && source.includes('不下载 GENZAI 本体') && source.includes('不安装 SnowLuma'), '基础环境修复入口要如实说明不下载项目本体/SnowLuma，首次安装指向发布包安装器');
assert.ok(source.includes('data-install-honesty') && source.includes('data-diag-summary'), 'P77-S7 诊断页缺少诚实说明/汇总标记');
// 「身份对齐」已从导航删除（v1.0 用户要求）；数据与后端接口保留，页面组件不再打进前端。
assert.ok(!source.includes('function AlignTab'), '身份对齐页应已从界面移除');
assert.ok(source.includes('function MemoryV2Panel') && source.includes('h(MemoryV2Panel, props)'), '记忆页没有使用四层记忆面板');
assert.ok(!source.includes('function MemoryCardPanel') && !source.includes('function LegacyMemoryTab'), '旧记忆卡 UI 应已从客户端移除');
assert.ok(source.includes('"短时"') && source.includes('"长时"') && source.includes('"关键"'), '四层记忆缺少短/长/关键入口');

// 角色人格：设置页必须有「角色卡」页，能创建/加载/改名/存档/回档。
assert.ok(source.includes('function CharactersTab'), '设置页缺少角色卡页');
assert.ok(source.includes('"角色卡"'), '设置页缺少「角色卡」入口');
assert.ok(source.includes('创建并加载'), '角色页缺少新建并加载入口');
assert.ok(source.includes('action: "load"') || source.includes('act("load"'), '角色页缺少加载角色动作');
assert.ok(source.includes('action: "rename"') || source.includes('act("rename"'), '角色页缺少重命名动作');
assert.ok(source.includes('act("snapshot"'), '角色页缺少立即存档');
assert.ok(source.includes('act("restore"'), '角色页缺少回档');
assert.ok(source.includes('action: "create"') || source.includes('act("create"'), '角色页缺少创建动作');

// P77-S9：B站 页版式——统一平台头部（唯一可编辑开关）→ 四张状态卡（登录 / 状态 / 登录核查 / 依赖体检）→ 三名单统一卡（管理员紫 / 私信回复白名单绿 / 黑名单红）→ 视频分享/作息/待审核一排 → 观看历史
assert.ok(source.includes("biliStatusBar") && source.includes("h(PlatformHeader, { platform: \"bili\", cfg: qq, set: setQqPath, overview, busy, refreshing, onRefresh: refreshBili, refreshLabel: \"刷新状态\" })"), "B站 页缺少统一平台头部 / 状态栏（开关读写外壳 qq 草稿的 subsystems.bili.enabled）");
assert.ok(source.includes('title: "B站登录"') && source.includes('title: "B站 状态"') && source.includes('title: "登录核查"') && source.includes('title: "依赖体检"'), "B站 状态栏四张卡片标题不全（只读 B站 开关并入头部）");
assert.ok(!source.includes("BiliBoundaryPlaceholder") && !/B站[^\n]{0,24}待更新/.test(source.replace(/\/\*[\s\S]*?\*\//g, "")), "B站 两张「待更新」占位已退役（接 S8 真可编辑名单）");
assert.ok(source.includes("h(BiliDmWhitelistCard, {") && source.includes("h(BiliBlacklistCard, {") && source.includes('h(CardGrid, { cols: 3, id: "bili-lists" }'), "B站 三名单并排（管理员 AdminCard + 私信回复白名单 + 全渠道忽略黑名单）");
assert.ok(source.includes('platform: "bili", role: "allow", title: "私信回复白名单"') && source.includes('platform: "bili", role: "deny", title: "黑名单"') && source.includes("B站 私信回复白名单：只约束私信回复"), "B站 白名单写明只约束私信回复、黑名单写明全渠道忽略（本地闸门）");
assert.ok(/h\("div", \{ className: "qbw-bili-row" \},\s*h\(QqShareSection[\s\S]{0,200}scheduleCard[\s\S]{0,80}pendingCard/.test(source), "视频分享 / 作息 / 待审核应排成一行三卡");
assert.ok(source.includes('width: "32%"'), "观看历史标题列应收窄到 32%");
assert.ok(source.includes('whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis"'), "观看历史副行应单行省略");
// P47-R6：观看历史能看出这次是分镜（几格/图多大/有没有台词/本地还是在线），不新增设置卡。
assert.ok(source.includes('item.mode === "storyboard"'), "观看历史缺少分镜读法");
assert.ok(source.includes("`分镜 · ${cellCountOf(item)}格`"), "分镜应显示「分镜 · N格」");
assert.ok(source.includes('storyboardMeta(item)') && source.includes('imageBytes') && source.includes('hasLines') && source.includes('item.local'),
  "分镜 hover 缺几格/图大小/台词/本地元数据");
assert.ok(!source.includes('点击查看大图'), "观看历史不做点开大图");

// ── P49-R6：看视频三卡 + 观看历史详情抽屉 + 本地视频上传/回收站 ──
assert.ok(/h\("div", \{ className: "qbw-bili-row qbw-p49-row" \}/.test(source), '看视频三卡没有复用对称行 class');
assert.ok(/h\(BiliStoryboardCard[\s\S]{0,200}h\(BiliWatchSettingsCard[\s\S]{0,200}h\(BiliLocalVideosCard/.test(source), '看视频三卡顺序应为 分镜与放大 → 档位与预算 → 本地视频');
assert.ok(source.includes('function WatchDetailDrawer'), '缺少观看历史详情抽屉组件');
assert.ok(source.includes('qbw-p49-drawer-backdrop') && source.includes('qbw-p49-drawer'), '抽屉缺少遮罩/面板 class');
assert.ok(source.includes('event.key === "Escape"') && source.includes('document.body.style.overflow = "hidden"'), '抽屉要 Esc 关闭并锁背景滚动');
assert.ok(source.includes('detailReturnRef.current?.focus'), '抽屉关闭后焦点要回到原行');
assert.ok(source.includes('分镜图') && source.includes('字幕条'), '抽屉缺少「分镜图/字幕条」页签');
assert.ok(source.includes('图已过期（缓存 7 天）'), '抽屉缺过期图文案');
assert.ok(source.includes('/bili/media?path='), '抽屉没有走 /bili/media 读图/清单');
assert.ok(source.includes('apiUpload("/bili/videos"'), '上传没有走 apiUpload（进度用 XHR）');
assert.ok(source.includes('"x-filename": encodeURIComponent(name)'), '上传没有带 x-filename');
assert.ok(source.includes('api("/bili/videos/delete"'), '删除没有调 /bili/videos/delete');
assert.ok(source.includes('api("/bili/videos/restore"'), '撤回没有调 /bili/videos/restore');
assert.ok(source.includes('api("/bili/cache"'), '档位与预算卡没有读缓存占用');
assert.ok(source.includes('500 * 1024 * 1024'), '前端缺少 500MB 预检查');
for (const watchPath of ['watch.hd', 'watch.budget', 'watch.maxCells']) {
  assert.ok(client.BILI_FIELDS.some((group) => group.fields.some((field) => field.path.join('.') === watchPath)), `BILI_FIELDS 缺少 ${watchPath}`);
}
const watchHd = client.BILI_FIELDS.flatMap((group) => group.fields).find((field) => field.path.join('.') === 'watch.hd');
const watchCell = client.BILI_FIELDS.flatMap((group) => group.fields).find((field) => field.path.join('.') === 'watch.maxCells');
assert.equal(watchHd.kind, 'switch');
assert.equal(watchCell.kind, 'number');
assert.equal(watchCell.min, 0);
assert.equal(watchCell.max, 24);
assert.ok(source.includes('qbw-wh-row') && source.includes('onOpenDetail'), '观看历史行没有接抽屉点击');


// ── R36：工作子系统页面（技能升级第一项，只读）──
assert.ok(source.includes('["work", "工作", "⚒"]'), '工作页必须是「技能升级」第一项');
assert.ok(source.includes("function WorkTab"), '缺少工作子系统页面');
assert.ok(/api\("\/work"\)/.test(source), '工作页没有调用只读 /work 接口');
assert.ok(source.includes('待处理命令') && source.includes('最近完成'), '工作页缺少待处理/最近完成两块');
assert.ok(source.includes('关键节点待批'), '工作页缺少关键节点提示');
assert.ok(source.includes('6 位计划码') && source.includes('12 位危险码'), '工作页缺少码状态说明');
assert.ok(!source.includes('codeHash'), '工作页不能拿到或显示 codeHash');
assert.ok(source.includes('页面只读') || source.includes('这里只读'), '工作页必须说明只读、不提供第二个写入口');
// R37：模型/提示词/详细设置 + 备份回滚；总控页不再有第二个审批入口。
assert.ok(source.includes('工作的提示词段') && source.includes('PromptLinkCard'), '工作页缺少提示词注入入口');
assert.ok(source.includes('subsystem: "work"'), '工作页模型卡必须指向 work 子系统');
assert.ok(source.includes('看回滚与验证'), '工作页缺少回滚/验证展示');
// R37 修补：最近完成默认折叠 + 每条命令可归档。
assert.ok(source.includes('qbw-work-head is-toggle') && source.includes('setRecentOpen'), '「最近完成」必须像其他折叠区一样整块可点、默认折叠');
assert.ok(source.includes('action: "archive"'), '归档按钮必须调用 /work 的 archive 动作');
assert.ok(source.includes('归档这条'), '最近完成缺少每条命令的归档按钮');
assert.ok(!source.includes('工作页 →'), '总控页不应再有重复工作页入口（左侧栏已有「工作」）');
assert.ok(!source.includes('批准进入计划'), '总控页不应再有第二个工作审批按钮');
assert.ok(source.includes('WORK_FIELDS'), '工作页详细设置缺少 WORK_FIELDS');

// 观看历史 + 鱼群运行状态：用户明确要求「设置里能看到她看过什么 / 到底点没点赞」。
assert.ok(source.includes('function WatchTab'), '设置页缺少观看历史页');
assert.ok(source.includes('withWatch') && source.includes('h(WatchTab'), '观看历史应并入「B站」（withWatch）');
assert.ok(source.includes('"/watch-history'), '观看历史页没有调用 /watch-history');
assert.ok(source.includes('"操作"'), '观看历史缺少「操作」列');
assert.ok(source.includes('仅看了'), '观看历史缺少「仅看了」状态');
const watchActionsSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'tools', 'lib', 'watch-actions.mjs'), 'utf8');
assert.ok(watchActionsSource.includes('鱼群保护·聚拢回复'), '观看历史缺少鱼群聚拢标记');
assert.ok(source.includes('function FishGuardStatusCard'), 'B站页缺少鱼群保护运行状态卡');
assert.ok(source.includes('"/bili/fish-guard"'), '鱼群状态卡没有调用 /bili/fish-guard');
assert.ok(source.includes('上次点赞'), '鱼群状态卡没有显示上次点赞结果');
assert.ok(source.includes('最近同类保护检查'), 'bilibili 状态卡没有显示同类保护检查记录（P77-S5 显示名统一）');
assert.ok(source.includes('点赞历史'), 'B站状态卡没有显示点赞历史');
assert.ok(source.includes('likeHistory'), 'B站状态卡没有接 likeHistory');
assert.ok(source.includes('同类账号识别（bilibili）'), 'bilibili 页没有独立的同类账号识别组');
assert.ok(source.includes('同类账号识别（QQ）'), 'QQ 页没有独立的同类账号识别组');
assert.ok(source.includes('function ListInput'), '缺少允许输入逗号的 ListInput（旧实现会吞逗号）');
const biliFishPaths = client.BILI_FIELDS.filter((g) => g.group.includes('同类账号') || g.group.includes('同类保护')).flatMap((g) => g.fields.map((f) => f.path.join('.')));
for (const wanted of ['fishGuard.namePrefixes', 'fishGuard.nameContains', 'fishGuard.nameSuffixes', 'fishGuard.forceGather']) {
  assert.ok(biliFishPaths.includes(wanted), `B站鱼群保护缺少字段：${wanted}`);
}
const qqFishPaths = client.QQ_FIELDS.filter((g) => g.group.includes('同类账号') || g.group.includes('同类保护')).flatMap((g) => g.fields.map((f) => f.path.join('.')));
for (const wanted of ['fishGuard.namePrefixes', 'fishGuard.nameContains', 'fishGuard.nameSuffixes', 'fishGuard.groupNameSuffixes']) {
  assert.ok(qqFishPaths.includes(wanted), `QQ鱼群保护缺少字段：${wanted}`);
}
// 上线补历史消息（2026-10-24 用户要求：设置里可关，默认勾选打开）。
const qqHistoryPaths = client.QQ_FIELDS.filter((g) => g.group.includes('上线补历史')).flatMap((g) => g.fields.map((f) => f.path.join('.')));
for (const wanted of ['socialV2.history.enabled', 'socialV2.history.limit', 'socialV2.history.maxAgeMinutes', 'socialV2.history.wake', 'socialV2.history.includePrivate']) {
  assert.ok(qqHistoryPaths.includes(wanted), `QQ 上线补历史缺少字段：${wanted}`);
}
assert.ok(client.QQ_FIELDS.find((g) => g.group.includes('上线补历史'))?.note.includes('默认开'), '上线补历史必须标明默认开启');
// 对话收尾判断（2026-10-24 用户要求：发完最后一句可判断这段是否结束，不必每句都回）。
const qqClosurePaths = client.QQ_FIELDS.filter((g) => g.group.includes('对话收尾')).flatMap((g) => g.fields.map((f) => f.path.join('.')));
for (const wanted of [
  'socialV2.closure.enabled', 'socialV2.closure.cooldownMs',
  'socialV2.closure.requireNoOpenQuestion', 'socialV2.closure.promptInWake',
  'socialV2.closure.maxSummaryChars', 'socialV2.closure.maxNextOpeningChars',
]) {
  assert.ok(qqClosurePaths.includes(wanted), `QQ 对话收尾缺少字段：${wanted}`);
}
assert.ok(client.QQ_FIELDS.find((g) => g.group.includes('对话收尾'))?.note.includes('不是潜水'), '对话收尾必须向用户说明「不是潜水」');
assert.ok(source.includes('closeConversation: "对话收尾"'), '工具开关缺少「对话收尾」标签');
assert.ok(source.includes('function ClosureCard'), '设置页缺少对话收尾卡片组件');
assert.ok(source.includes('h(ClosureCard, { cfg, set, overview, busy, reload, embedded: true })'), 'QQ 页没有渲染对话收尾卡片');
assert.ok(source.includes('让每段对话有自然终点') && source.includes('下次怎么接'), '对话收尾卡片缺少收尾/下次接法的边界说明（P76-S8 修正陈旧断言为当前文案）');
const qqTokenPaths = client.QQ_FIELDS.find((g) => g.group === '唤醒次数保护')?.fields.map((f) => f.path.join('.')) ?? [];
for (const wanted of ['socialV2.tokenGuard.enabled', 'socialV2.tokenGuard.maxWakesPerDay', 'socialV2.tokenGuard.privateMaxWakesPerDay', 'socialV2.tokenGuard.minWakeGapMs', 'socialV2.tokenGuard.directBypassGap', 'socialV2.tokenGuard.maxOutboundPerTurn']) {
  assert.ok(qqTokenPaths.includes(wanted), `QQ 唤醒次数保护缺少字段：${wanted}`);
}
// 2026-10-23：花费上限从 QQ 页迁到「Token 额度」页（按自然日，QQ/B站/总额分开管），
// 旧字段不能再在 QQ 页出现第二个入口（PITFALLS #27：同一份数据只留一处可改）。
assert.ok(!qqTokenPaths.includes('socialV2.tokenGuard.maxDailyCostCNY'), 'QQ 页不应再有旧的近 24h 花费上限字段');
assert.ok(client.QQ_FIELDS.find((g) => g.group === '唤醒次数保护')?.note.includes('用量与额度'), '唤醒次数保护组没有指向新的额度页');
assert.ok(source.includes('function TokenTab'), '设置页缺少 Token 额度页组件');
assert.ok(source.includes('["tokens", "用量与额度"'), '设置页缺少「用量与额度」入口');
assert.ok(source.includes('function LimitField') && source.includes('function SystemCard'), 'Token 额度页缺少额度输入 / 系统卡组件');
assert.ok(!source.includes('function BudgetChips') && !source.includes('+1元'), 'Token 额度页不应再有快捷加数字按钮');
assert.ok(source.includes('qbw-budget-grid-auto') && source.includes('qbw-p48-token-hero') && source.includes('qbw-token-history'), 'Token 额度页缺少总额 hero / 六卡网格 / 历史布局');
assert.ok(!source.includes('qbw-budget-grid-3') && !source.includes('qbw-token-breakdown'), 'Token 额度页仍保留旧的三列小计结构');
assert.ok((source.match(/保存这张卡/g) ?? []).length >= 1 && source.includes('保存总额') && source.includes('qbw-scope-save'), 'Token 额度页缺少每卡独立保存 / hero 保存总额');
assert.ok(source.includes('onSaveScope("total")') && source.includes('ALL_TOKEN_SCOPES.find'), 'hero 保存总额没有按 total 卡提交/缺少中文标题查找');
// 2026-11-21 热修：每卡编辑必须是 onChange(scope, pair) 的合并器；直接传 setLimitDraft 会把草稿变成字符串，
// 表现就是「额度输不进去 / 保存没反应」。这里钉住接线方式，别再退回去。
assert.ok(source.includes('onChange: (scope, pair) =>'), '额度卡 onChange 必须是 (scope, pair) 合并器');
assert.ok(source.includes('Array.isArray(prev)'), '额度草稿必须防非对象（热修回归）');
// 行为回归：草稿合并本身（不渲染，直接调纯函数）
const mergeLimitDraft = client.__test?.mergeLimitDraft;
assert.equal(typeof mergeLimitDraft, 'function', '缺少 mergeLimitDraft（额度草稿合并）');
const serverLimits = { main: { cny: null, tokens: null }, qq: { cny: 3, tokens: null }, total: { cny: 4, tokens: null } };
const merged1 = mergeLimitDraft(null, 'main', { cny: 5, tokens: null }, serverLimits);
assert.equal(merged1.main.cny, 5, '改的那格要写进去');
assert.equal(merged1.qq.cny, 3, '没改的格沿用服务器值');
const merged2 = mergeLimitDraft('main', 'qq', { cny: 6 }, serverLimits);
assert.equal(typeof merged2, 'object', 'prev 被写成字符串时必须恢复成对象');
assert.equal(merged2.qq.cny, 6, '恢复后仍能改目标格');
assert.equal(merged2.main.cny, null, 'prev 坏掉时用服务器值兜底，而不是保留垃圾');
const merged3 = mergeLimitDraft({ ...serverLimits, work: { cny: 9, tokens: null } }, 'qq', { cny: 7 }, serverLimits);
assert.equal(merged3.work.cny, 9, '别的卡没保存的草稿不能被这次合并冲掉');
assert.equal(merged3.qq.cny, 7, '目标格用新值');
assert.ok(source.includes('80% 弹窗每天只弹第一次'), 'Token 额度页没有说明每天只提醒一次');
assert.ok(!source.includes('只留总额度'), '总额度不应再有一键数字按钮');
assert.ok(!source.includes('onReplace'), 'Token 总额度按钮引用了未定义/已删除的 onReplace');
assert.ok(source.includes('/token-budget'), '设置页没有接 /token-budget 接口');

// QQ 鱼群触发记录 + B站 会话权限（2026-10-23 用户要求“都做”）。
assert.ok(source.includes('function QqFishGuardStatusCard'), 'QQ 页缺少鱼群触发记录卡');
assert.ok(source.includes('"/fish-guard/qq"'), 'QQ 鱼群卡没有调用 /fish-guard/qq');
assert.ok(source.includes('最近触发'), 'QQ 鱼群卡标题没有写人话');
const biliAgentField = client.BILI_FIELDS.flatMap((g) => g.fields).find((f) => f.path.join('.') === 'agent.sandbox');
assert.ok(biliAgentField, 'B站页缺少 agent.sandbox 会话权限设置');
assert.equal(biliAgentField.kind, 'select');
assert.deepEqual((biliAgentField.options ?? []).map(([v]) => v), ['danger-full-access', 'workspace-write']);

// 2026-10-23 用户定：每日分享默认发自己的动态（视频卡片），下拉第一项必须是 dynamic。
const shareViaField = client.BILI_FIELDS.flatMap((g) => g.fields).find((f) => f.path.join('.') === 'share.via');
assert.ok(shareViaField, 'B站页缺少 share.via');
assert.equal(shareViaField.kind, 'select');
assert.equal(shareViaField.options?.[0]?.[0], 'dynamic', 'share.via 默认项必须是 dynamic');
assert.ok(source.includes('night.minGapMin'), '作息页缺少 night.minGapMin');
assert.ok(source.includes('每窗至少 1'), '作息页提示没有写清 C 的每窗至少 1');
assert.ok(source.includes('shortTermHours') && source.includes('shortTermMaxEvents'), '四层记忆缺少短时保留时长/条数设置');
assert.ok(source.includes('被 @/叫到时越过间隔'), 'Token 防爆破缺少 @ 越过间隔开关');

// P28-R4：设置里只留指引卡，控制台只从左侧栏进入。
assert.ok(source.includes('SettingsPointer'), '缺少设置页指引卡组件');
assert.ok(/settings\.section[\s\S]{0,300}SettingsPointer/.test(source), '设置页应注册 SettingsPointer 而不是控制台');
assert.ok(source.includes('sidebar.panellist') && source.includes('h(SidebarPanel)'), '左侧栏面板入口丢失');
assert.ok(source.includes('function SidebarPanel'), '缺少侧栏面板组件');

// 2026-10-23 用户要求：每个偏好能调权重；新用户能「一键抓取」关键词。
assert.ok(source.includes('function TasteEditor'), 'B站页缺少口味权重编辑器');
assert.ok(source.includes('/preferences/scan?'), '口味编辑器没有调用 /preferences/scan');
assert.ok(source.includes('一键抓取我的偏好'), '缺少「一键抓取」按钮');
assert.ok(source.includes('抓取账号'), '抓取结果没有显示「抓的是哪个账号」');
assert.ok(source.includes('不读浏览器登录的账号'), '抓取说明没有写清不读浏览器账号');
assert.ok(source.includes('function BiliQrModal'), '缺少扫码登录弹窗');
assert.ok(source.includes('"/bili/qr/start"'), '扫码弹窗没有调用 /bili/qr/start');
assert.ok(source.includes('/bili/qr/poll'), '扫码弹窗没有轮询 /bili/qr/poll');
assert.ok(source.includes('扫码登录小肥鱼'), 'B站 凭据卡缺少「扫码登录小肥鱼」');
assert.ok(source.includes('扫码登录主人的 B站 账号'), '主人扫码弹窗标题缺失');
assert.ok(source.includes('抓取主人'), '抓取目标缺少「抓取主人」');
assert.ok(source.includes('["preferences", "weights"]'), '口味权重没有落到 preferences.weights');
assert.ok(source.includes('权重 0 = 停用'), '口味权重缺少 0=停用 的说明');
const tasteGroup = client.BILI_FIELDS.find((g) => g.group.includes('口味'));
assert.ok(tasteGroup, 'B站参数里缺少口味分组');
assert.ok(tasteGroup.fields.some((f) => f.path.join('.') === 'preferences.like'), '口味分组缺少 preferences.like');

// ── 跨平台互认 + 微博下线（2026-10-23）────────────────────────────────────────
// B站 侧唤醒必须先注入「自己是谁」：QQ 昵称/号（桥接落盘）+ B站 昵称/UID。
// 没有它，别人递来她的 QQ 主页截图，她只会当陌生人（PITFALLS #40）。
const schedulerSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'scheduler.js'), 'utf8');
assert.ok(schedulerSource.includes("from '../../../src/self-identity.js'"), 'B站 侧没有引用统一自我卡模块');
assert.ok(schedulerSource.includes('selfIdentityBlockForBili'), 'B站 唤醒缺少自我锚点块');
assert.ok(schedulerSource.includes('readQqSelfIdentity'), 'B站 侧没有读桥接落的 QQ 自我身份');
assert.ok(/commonBiliProviders[\s\S]{0,800}selfIdentityBlockForBili/.test(schedulerSource), '自我锚点没有接进每轮唤醒的上下文');
// 微博明确不做：注册表里不能再有占位，设置页也不能再提。
const platformsSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'platforms.js'), 'utf8');
assert.ok(!/weibo/.test(platformsSource), 'platforms.js 里还留着 weibo 占位');
assert.ok(!/微博/.test(source), '设置页还在提微博（用户明确不做）');

// ── 设置页“非只读项必须能改”回归（2026-10-24）──────────────────────────────
// 用户反馈：B站 作息窗口加不了/删不了、输入框打字弹回；同一类问题以前也反复出现。
// 根因是 setPath 收到字符串路径后按字符遍历，生成 n.i.g.h.t... 垃圾键：
// 界面看似改了，但读的仍是旧值，下次渲染立刻弹回。这里从三个层面钉住。
assert.ok(client.__test?.setPath, 'client 没有导出 setPath 测试钩子');
{
  const target = {};
  client.__test.setPath(target, 'night.windows', [{ start: '20:00', end: '22:00', wakes: 1 }]);
  assert.deepEqual(target, { night: { windows: [{ start: '20:00', end: '22:00', wakes: 1 }] } },
    '字符串路径必须按点号展开，不能按字符拆成 n.i.g.h.t');
  const target2 = {};
  client.__test.setPath(target2, ['socialV2', 'closure', 'enabled'], false);
  assert.deepEqual(target2, { socialV2: { closure: { enabled: false } } }, '数组路径仍必须正常工作');
  const target3 = {};
  client.__test.setPath(target3, '', 1);
  assert.deepEqual(target3, {}, '空路径不能写入垃圾键');
}
assert.ok(source.includes('set(["night", "windows"], v)'), '作息窗口没有用数组路径绑定 night.windows');
assert.ok(!source.includes('set("night.windows"'), '作息窗口还在传字符串路径（会退化成字符级嵌套）');
assert.ok(source.includes('onAllowAllChange: (value) => set(["allowAllWhenEmpty"], value)'), '「白名单为空时全部放行」没有用数组路径绑定');
assert.ok(!source.includes('set("allowAllWhenEmpty"'), '「白名单为空时全部放行」还在传字符串路径');
// 旧记忆页的 B站→QQ 同步开关已随旧 UI 退役；四层记忆页不再渲染这部分。

// ── 通知函数接线（2026-10-30 用户反馈：语音页保存后红字 "toast is not a function"）──
// 根因：Settings 里 toast 是"浮层文案字符串"，真正的函数叫 notify；
// VoiceTab 那一处只传了 { toast }，字符串被当函数调用 → 保存成功却显示失败。
assert.ok(source.includes('h(VoiceTab, { toast: notify, qq: normalizedQq, setQq: setQqPath, onSave: save, busy, overview, goTab: navigate })'), 'VoiceTab 必须收到 notify 函数、配置/保存接线，以及状态兜底所需的 overview/goTab');
assert.ok(!/h\(VoiceTab, \{ toast \}\)/.test(source), 'VoiceTab 不能收裸 toast（字符串）');
{
  // 通用：所有 Tab 的 props 里出现 toast 的，都必须是 toast: notify
  const tabs = [...source.matchAll(/h\((\w+Tab), \{([^}]*)\}/g)];
  const bad = tabs.filter(([, , props]) => /(^|[,{]\s*)toast\s*[,}]/.test(props));
  assert.equal(bad.length, 0, `有 Tab 把字符串 toast 当函数传：${bad.map((m) => m[1]).join(', ')}`);
}
// P77-S3：toast/err/warnings/notes 四份提示状态合并成消息台 messages；旧浮动 toast 已退役。
assert.ok(source.includes('const [messages, setMessages] = useState([])'), '提示统一存在消息台 messages 里');
assert.ok(!source.includes('setToastText') && !source.includes('setWarnings(') && !source.includes('className: "qbw-toast"'), '旧的浮动 toast / body 顶部全局警告框不应回潮');
assert.ok(source.includes('if (tab === "voice") return h(VoiceTab, { toast: notify, qq: normalizedQq, setQq: setQqPath, onSave: save, busy, overview, goTab: navigate });'), '语音页接线固定为 notify + 配置/保存 + overview/goTab 状态兜底');

// ── 语音页：网盘与在线下载链路已删除（2026-11-12，前代遗留）；P76-FIX S3 起旧兼容/旧语音包/旧云端表单整套前端退役 ──
assert.ok(!source.includes('pan.quark.cn'), '语音页不得再出现网盘链接');
assert.ok(!source.includes('/voice/packs/netdisk'), '语音页不得再调用网盘打开接口');
assert.ok(!source.includes('打开网盘下载'), '语音页不得再有网盘下载按钮');
assert.ok(!source.includes('api("/voice/packs/install"'), '语音页不得再走在线安装接口');
// 注意：「下载链路」四个字桌宠页仍合法保留（Electron/桌宠安装包），不能全局断言。
assert.ok(!source.includes('ghfast.top'), '语音页不得再出现前代镜像选择');
assert.ok(!source.includes('导入离线包…') && !source.includes('LegacyVoicePanel') && !source.includes('voice-legacy-compat') && !source.includes('data-voice-legacy'), 'P76-FIX S3：旧语音包导入/兼容面板/旧云端表单已从产物删除（后端旧本地包仅 QQ/微信发送内部使用）');
assert.ok(!source.includes('云端（火山引擎）') && !source.includes('语音自检') && !source.includes('genzai-cloud-voice-form') && !source.includes('qbw-voice-pick') && !source.includes('qbw-voice-pack-list'), '旧火山表单/旧语音包列表/旧语音自检不再出现在发声页产物中（其它页面的「测试连接」不受影响）');
assert.ok(source.includes('function VoiceVolcConfigForm(') && source.includes('function VoiceTab({ toast, goTab })'), '发声页只保留新架构 VoiceTab + 新架构火山备选配置组件');
assert.ok(source.includes('qbw-voice-page') && source.includes('data-voice-volc-form') && source.includes('/voice/providers/cloud.volcengine.tts/config') && source.includes('data-voice-go-budget'), '发声页新架构：qbw-voice-page 布局 + 火山备选配置表单（新主人接口）+ 去「用量与额度」入口');
assert.ok(source.includes('保存配置') && source.includes('检查填写（不发送请求）') && source.includes('本地说话与歌曲'), '发声页新架构：保存配置/本地检查（不发送请求）/本地说话与歌曲说明');

// ── 桌宠：第三方安装器已退役（P66-R1）；R4 起页面只走 /pet/status|start|stop|settings ──
assert.ok(!source.includes('"/pet/install"') && !source.includes('"remove-module"'), '第三方桌宠安装/移除请求应已退役');
assert.ok(!source.includes('用官方最新版') && !source.includes('下载地址（只给地址，不自动下载）'), '第三方桌宠下载地址卡应已退役');

// ── SnowLuma 已并入 QQ 页（R34）：不再有独立页；状态卡在顶部，连接与启动在详细设置 ──
assert.ok(!source.includes('function SnowlumaTab'), 'R34 起不应再有独立 SnowLuma 页');
assert.ok(source.includes('function SnowLumaStatusBar'), 'QQ 页缺少 SnowLuma 三张状态卡');
assert.ok(source.includes('function SnowLumaConnectionCard'), 'QQ 页详细设置缺少 SnowLuma 连接与启动');
assert.ok(source.includes('浏览…选择启动文件'), '必须能手选 SnowLuma 启动文件');
assert.ok(source.includes('detect-snowluma'), '选择后要调用检测接口');
assert.ok(source.includes('start-snowluma'), '要能请求启动 SnowLuma');
assert.ok(source.includes('只探测与拉起') || source.includes('不会下载、不会安装'), '页面要说明不会改动文件');
assert.ok(/browseNative\("file",[^)]*"snowluma"\)/.test(source), '文件选择必须用 snowluma 过滤器');
assert.ok(!/browseNative\("file",[^)]*filter:/.test(source), '不得把原始 filter 串传给宿主');
assert.ok(!source.includes('["snowluma", "SnowLuma"'), '左侧导航不应再有 SnowLuma 独立项');



// ── 更新后必须提示完全退出 DSH 后生效（P77-S11 起接真实发行版更新引擎）──
assert.ok(source.includes('api("/release-update"') && source.includes('function describeReleaseUpdate('), '关于页必须读/发真实 /api/release-update 状态机');
assert.ok(source.includes('待完全退出 DSH 后生效') && source.includes('完全退出 DSH'), '更新/回滚完成后要提示完全退出 DSH 后生效（不是刷新页面）');
assert.ok(source.includes('刷新页面或重启桥接不会应用更新'), '暂存态要常驻说明刷新页面不会应用');
assert.ok(source.includes('下载更新') && source.includes('取消待应用更新') && source.includes('回滚到上一版本') && source.includes('重试回滚'), '新引擎操作（下载/取消待应用/回滚/重试回滚）齐备');
assert.ok(!source.includes('restartHint') && !source.includes('api("/updates"'), '旧组件更新模型 restartHint / 旧 /updates 读取已从 About 退役');

// ── B站 登录核查 + 管理员 UID 核查 + 长 UID（2026-10-30 用户要求）──
assert.ok(source.includes('B站登录'), 'B站 页要有登录账号卡片');
assert.ok(source.includes('核查登录'), '登录账号卡片要有「核查登录」');
assert.ok(/api\("\/bili\/account\/verify"/.test(source), '核查登录要调后端');
assert.ok(source.includes('✅ 登录成功'), '扫码成功后弹窗要显示成功账号');
assert.ok(source.includes('核查 UID 与昵称'), '管理员卡片要有 UID/昵称核查');
assert.ok(/api\("\/bili\/verify-user"/.test(source), 'UID 核查要调后端');
assert.ok(source.includes('4~20 位数字'), 'UID 输入要提示位数范围');
assert.ok(source.includes('用 B站 昵称填上'), '昵称不一致要能一键填上');



// ── 断线不再弹假告警（2026-10-31 / v1.0 改为状态卡）──
// 旧实现是「弹 L2 弹窗 + 过滤 stale 事件」；v1.0 把连接状态放进开关页的指标卡，
// 没有已连接就不可能出现「明明连着还弹断线」的问题。断言改为检查状态卡来源。
assert.ok(source.includes('title: "SnowLuma"') || source.includes('title: "SnowLuma 网关"'), '开关页要用指标卡展示 SnowLuma 连接状态');
assert.ok(source.includes('live.connected'), '状态卡必须读实时连接状态');
assert.ok(source.includes('everConnected'), '要区分「从未连过」与「曾经连过后断开」');



// ── L3 弹窗要能看出是哪个工具/哪个会话（2026-10-31）──
assert.ok(source.includes('ev.evidence?.tool'), '安全提醒要显示工具名');
assert.ok(source.includes('ev.evidence?.fingerprint'), '安全提醒要显示错误摘要');
assert.ok(source.includes('ev.subject?.key'), '安全提醒要显示会话');

// ── 更新下载（P77-S11）：按需触发、真实进度/取消/暂存/待重启，不再沿用旧「安装更新」模型 ──
assert.ok(source.includes('case "applying"') && source.includes('正在应用更新') && source.includes('正在下载更新'), '应用/下载要有真实进行中状态');
assert.ok(source.includes('下载更新') && source.includes('下载中…') && source.includes('progressbar') && source.includes('取消下载'), '下载要有主按钮/进行中文案/进度条/取消');
assert.ok(source.includes('待完全退出 DSH 后生效') && source.includes('请完全重启 DSH'), '暂存/应用完成后要提示重启生效');

// ── 更新不再自动弹窗（v1.0：更新整体搬到「更新与关于」页，只在用户点击时检查）──
assert.ok(!/setUpdateOpen\(true\)/.test(source), '更新不应在打开界面时自动弹窗');
assert.ok(source.includes('function AboutTab'), '更新入口在「更新与关于」页');
assert.ok(source.includes('检查更新'), '「更新与关于」要有检查更新按钮');

// ── DSH 注册修复入口已移除（2026-11-07：当前版本没有维护价值）──
assert.ok(!source.includes("/dsh/repair"), '前端不应再调用 DSH 注册修复');
assert.ok(!source.includes("修复 DSH 注册"), '前端不应再有「修复 DSH 注册」按钮');
assert.ok(!source.includes("DshRepairCard"), '不应再保留 DshRepairCard');
// ── 更新通道（前代遗留，2026-11-21 P15-R5 小修移除）──
// 本项目没有上游仓库、也不发 dev 预发布，所以通道单选与它的接口一起删掉；
// 这条断言用来防止它被"顺手加回来"。
assert.ok(!source.includes("update-channel"), '不应再有 main/dev 更新通道单选');
assert.ok(!source.includes("switchUpdateChannel"), '不应再有切通道逻辑');
// ── 保存按钮/提示（2026-11-02）──
assert.ok(source.includes("保存并生效"), "主保存按钮必须明确“保存并生效”");
assert.ok(source.includes("仅保存（不重启）"), "必须保留明确的“仅保存”次按钮");
assert.ok(source.includes('className: "qbw-msgdesk"') && source.includes('"data-msg-level": level') && source.includes('"aria-live": "assertive"'), "保存结果必须进下栏常驻消息台（分级 + 读屏播报）");
assert.ok(!source.includes("function AreaModalCard") && !source.includes("function SettingsModal"), "旧弹窗组件必须移除");
assert.ok(!source.includes("onSaveReady"), "群分层不应再依赖弹窗底栏保存");
// P77-S9：三名单统一 RoleListCard 皮肤（管理员紫 / 白名单绿 / 黑名单红），QQ 与微信三卡、B站三卡都走同一组件；不再用 WhoCanUseCard 组合壳。
assert.ok(source.includes("function RoleListCard(") && source.includes("className: `qbw-rl-card is-${roleClass}`") && source.includes('"data-role-list": roleClass'), "三名单缺少共用 RoleListCard 原语（色条/卡头/徽章/说明/页脚）");
assert.ok(source.includes("function TokenListEditor(") && source.includes("function IdListEditor(") && source.includes("function WechatIdListEditor("), "三平台名单编辑共用 TokenListEditor（QQ/微信为薄包装）");
assert.ok(source.includes('h(RoleListCard, {') && source.includes('platform: "wechat", role: "admin"') && source.includes('platform: "wechat", role: "allow"') && source.includes('platform: "wechat", role: "deny"'), "微信三张名单接入统一 RoleListCard 皮肤（真实编辑 w.admin/w.allow/w.deny）");
assert.ok(source.includes("h(AdminCard") && source.includes("h(WhitelistCard") && source.includes("h(BlacklistCard") && source.includes("h(BiliDmWhitelistCard") && source.includes("h(BiliBlacklistCard"), "QQ 与 B站 三名单都包含在统一皮肤内");
assert.ok(!source.includes("qbw-admin-toggle") && !source.includes("qbw-admin-fold-hint"), "不再有卡头右侧小展开按钮/小胶囊");
assert.ok(source.includes('className: "qbw-rl-head"') && source.includes('className: "qbw-rl-icon"') && source.includes('className: "qbw-rl-title"') && source.includes('qbw-rl-badge'), "统一名单卡头含图标 + 标题 + 徽章（固定 40px 头高）");
assert.ok(source.includes("function PlatformHeader(") && source.includes("h(PlatformHeader, { platform: \"qq\"") && source.includes('className: "qbw-platform-switch"') && source.includes('"data-platform-switch": platform'), "三平台统一 PlatformHeader（平台身份 + 唯一一个可编辑子系统开关 + 刷新状态）");
assert.ok(source.includes("h(SnowLumaStatusBar, { overview, busy, reload, enabled: qqOn, onRetry: reload })"), "QQ 页顶部缺少 SnowLuma 三张状态卡（enabled 走真实运行态）");
assert.ok(!source.includes('className: "qbw-qq-quick"'), "QQ 页不应再有视频分享/早安问候的快捷卡行");
assert.ok(source.includes('title: "详细设置"'), "QQ 页要有默认折叠的「详细设置」卡片");
assert.ok(!source.includes('"重启 QQ 桥接"'), "底部重复的重启 QQ 桥接按钮应删除");
// P64-R6：「保存管理员并重启桥接」是死按钮（09/10 都没传 onSave），已删；保存统一走页面底部保存条。
assert.ok(!source.includes("保存管理员并重启桥接"), "AdminCard 不应再有死按钮「保存管理员并重启桥接」");
assert.ok(source.includes("管理操作记录（最近 50 条）"), "AdminCard 的审计入口要保留");
// ── 模型与思考强度（R34：QQ 子系统自己的 model/effort，桥接离线也能选）──
assert.ok(source.includes("function ModelSettingsCard"), "设置页要有模型/思考强度卡");
assert.ok(source.includes("dshModelSelect"), "模型必须是目录驱动的下拉框");
assert.ok(source.includes("dshEffortSelect"), "思考强度必须是下拉框");
assert.ok(!source.includes("low / medium / high / max"), "不能再提示后端不支持的 medium");
assert.ok(source.includes("不会改掉 DSH 全局默认模型"), "模型卡必须说明不再改 DSH 全局默认模型");
assert.ok(source.includes("subsystems\", subsystem, \"model"), "模型卡必须写子系统自己的 model（QQ/工作共用）");
assert.ok(source.includes("offline"), "模型卡必须处理桥接离线时的目录缓存");
assert.ok(!source.includes("bridgeRunning: overview?.bridge?.running"), "模型卡不应再因桥接未启动而整卡隐藏");
// ── P53-R5 / P54-R7/R8：「视频」「音乐」页（四状态卡 + 显存紧凑条 + 页签/两栏）──
// P60-R11 起技能导航三元组不再手写在 17-app，而是 `CAPABILITY_CATALOG`（05b）派生：
// 这里断言「派生结果 + 顺序」，不再找旧字面量 `["text", "文字", "字"]`（那样会在派生后假红）。
const capabilitySource = fs.readFileSync(path.join(import.meta.dirname, '..', 'src-ui', '05b-capabilities.js'), 'utf8');
// 05b 是生成物：`const CAPABILITY_CATALOG = Object.freeze([ …JSON… ]);`，直接抽出数组按 JSON 读，
// 这样页签/标题都按「目录真源」断言，不抄第二份。
const catalogStart = capabilitySource.indexOf('Object.freeze([') + 'Object.freeze(['.length - 1;
const catalogEnd = capabilitySource.lastIndexOf(']);');
const capabilities = JSON.parse(`${capabilitySource.slice(catalogStart, catalogEnd)}]`);
const capabilityNav = capabilities.map((cap) => ({ id: cap.id, label: cap.label, icon: cap.icon }));
assert.deepEqual(capabilityNav.map((item) => item.id), ['text', 'video', 'music'], '能力目录 id/顺序仍为 text → video → music（内部 id 不变）');
assert.deepEqual(capabilityNav[0], { id: 'text', label: '文字', icon: '字' }, '导航「文字」项标签/图标不对');
assert.deepEqual(capabilityNav[1], { id: 'video', label: '观影', icon: '▣' }, '导航「观影」项标签/图标不对');
assert.deepEqual(capabilityNav[2], { id: 'music', label: '听音', icon: '♫' }, '导航「听音」项标签/图标不对');
assert.ok(source.includes('const CAPABILITY_NAV = Object.freeze(CAPABILITY_CATALOG.map('), 'NAV 三元组必须由能力目录派生，不许手写');
assert.ok(source.includes('function capabilityNavItems()') && source.includes('return CAPABILITY_NAV;'), 'capabilityNavItems() 没返回派生结果');
assert.ok(capabilityNav.findIndex((item) => item.id === 'video') > capabilityNav.findIndex((item) => item.id === 'text'), '观影项必须排在文字后面');
assert.ok(capabilityNav.findIndex((item) => item.id === 'music') > capabilityNav.findIndex((item) => item.id === 'video'), '导航「听音」应排在观影后面');
assert.ok(source.includes('if (tab === "video") return h(VideoTab, { busy, toast: notify, reload, goTab: navigate });'), '视频页渲染分支缺失');
assert.ok(source.includes('if (tab === "music") return h(MusicTab, { busy, toast: notify, goTab: navigate });'), '音乐页渲染分支缺失');
assert.ok(source.includes('function VideoTab'), '缺少「视频」页组件');
assert.ok(source.includes('function MusicTab'), '缺少「音乐」页组件');
for (const title of ['看懂视频', '问答', '片库', '高光', '看懂视频要用的本地模型', '能力与开关', '服务与接入']) {
  assert.ok(source.includes(`"${title}"`), `视频页缺少标题：${title}`);
}
// 页签从 05b 目录派生（P60-R13 起「视频」页走通用 CapabilityPage），断言目录里的 id/文案/默认页签。
const videoCapability = capabilities.find((cap) => cap.id === 'video');
assert.ok(videoCapability && Array.isArray(videoCapability.page.tabs), '视频页缺少目录里的页签定义');
assert.deepEqual(videoCapability.page.tabs.map((tab) => tab.id), ['library', 'qa', 'clips', 'settings'], '视频页页签顺序应为 片库 → 问答 → 高光 → 设置');
assert.deepEqual(videoCapability.page.tabs.map((tab) => tab.label), ['片库', '问答', '高光', '设置'], '视频页页签文案不对');
assert.equal(videoCapability.page.defaultTab, 'library', '视频页默认页签应为片库');
assert.equal(videoCapability.page.className, 'qbw-video-page', '视频页容器 class 不对');
assert.ok(source.includes('className: "qbw-cap-tabs"') && /(?:bodyRef\.current|body)\.scrollTop = 0/.test(source), '页签行/切页归零缺失（通用 CapabilityPage 页签）');
assert.ok(source.includes('qbw-gpu-strip') && source.includes('function capabilityGpuExtraNode') && source.includes('释放租约'), '缺少两页共用显存紧凑条（通用 extras.gpu 槽）');
assert.ok(source.includes('"扫描本地视频"') && source.includes('"收进片库"') && source.includes('"删除到回收站"'), '片库缺少扫描/收进/删除动作');
assert.ok(source.includes('"qa-recent"') && source.includes('"发送问题"') && source.includes('"试问"'), '问答页签缺少最近问答/试问');
assert.ok(source.includes('"clips-list"') && source.includes('"生成高光"') && source.includes('"播放"'), '高光页签缺少列表/生成/播放');
assert.ok(source.includes('当前只看文字证据') && source.includes('关键帧请在观影页的「片库」查看画面'), '问答页缺少 usedFrames=0 说明');
assert.ok(source.includes('高光只剪本地片：先把要剪的视频加进「片库」，再点「扫描」。') && source.includes('只剪本地片'), 'B站 源缺少「高光只剪本地片」提示（P76-S8 修正陈旧断言）');
for (const model of ['Qwen3-ASR 0.6B', 'SenseVoice', 'Demucs', 'CLAP', 'fpcalc', 'librosa']) {
  assert.ok(source.includes(model), `视频页模型清单缺少：${model}`);
}
assert.ok(source.includes('谁能调用') && source.includes('看懂视频只给主循环与 B站 使用；页面只读，不会自己动用模型'), '观影页缺少「谁能调用」只读徽标');
assert.ok(source.includes('start-sidecar') && source.includes('stop-sidecar') && source.includes('check-env'), '视频页缺少边车启停/体检动作');
assert.ok(source.includes('baseStamp: data?.stamps ?? null'), '视频页保存没有带 baseStamp');
assert.ok(/if \(dirty\) return;\s*\n\s*if \(modelRef\.current === model\) return;/.test(source), '视频页静默刷新会覆盖草稿（通用设置编辑器必须在 dirty 时不重灌草稿）');
assert.ok(source.includes('Boolean(config.keys && config.keys.asrCloud && config.keys.asrCloud.configured === true)'), '视频页没有读 key 状态（只读已配置/未配置）');
// ── P54-R8 / P60-R14：「音乐」页已迁到能力目录 + CapabilityPage + 16z-music 接线 ──
for (const title of ['曲库', '识曲', '标签', '深度听懂']) {
  assert.ok(source.includes(`"title": "${title}"`), `音乐页缺少状态卡：${title}`);
}
assert.ok(source.includes('className: "qbw-status-grid"'), '音乐页四卡没有复用 qbw-status-grid');
assert.ok(source.includes('"id": "library"') && source.includes('"id": "recent"'), '音乐页缺少曲库/最近听懂');
assert.ok(source.includes('"id": "service"') && source.includes('"title": "服务与接入"'), '音乐页缺少服务面板');
assert.ok(source.includes('音乐数据根') && source.includes('数据迁移'), '音乐页缺少底部服务/数据根/迁移');
assert.ok(source.includes('music/settings') && source.includes('music/test-tags') && source.includes('music/test-identify') && source.includes('music/test-clap'), '音乐页缺少设置/测试动作');
assert.ok(source.includes('baseStamp') && source.includes('capabilityMusicSettings'), '音乐页保存契约缺失');
assert.ok(source.includes('还没有曲…') && source.includes('看过的音乐类视频会自动出现在这里'), '音乐页缺少空状态');
assert.ok(source.includes('都在「听音」页设置和查看') && source.includes('onNavigate: (tab) => { if (typeof goTab === "function") goTab(tab); }'), '观影页缺少听音设置指针（导航动作走通用 onNavigate → goTab）');
assert.ok(source.includes('测标签') && source.includes('测 CLAP') && source.includes('测识曲'), '音乐页缺少测试入口');
assert.ok(source.includes('已退回 CLAP'), '深度听懂没有真实状态/退回 CLAP 文案');
assert.ok(!source.includes('GENZAI_ASR_KEY') && !source.includes('GENZAI_ACOUSTID_KEY'), '音乐页不应显示密钥引用名');
assert.ok(!/token\s*[:=]\s*["'][0-9a-f]{32,}/i.test(source), '视频页不应内嵌 token 值');

console.log('client contract tests OK');
