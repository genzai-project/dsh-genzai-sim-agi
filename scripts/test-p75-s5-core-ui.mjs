// P75-S5（R11–R13）：核心页文案、状态色与间距回归（离线，不读真实 data/config）。
import fs from 'node:fs';
import { SCENARIO_GROUPS } from '../src/prompt-scenarios.js';

const uiDir = new URL('../plugins/dsh-genzai-sim-agi/src-ui/', import.meta.url);
const readUi = (name) => fs.readFileSync(new URL(name, uiDir), 'utf8');
const clientSource = fs.readFileSync(new URL('../plugins/dsh-genzai-sim-agi/lib/client.js', import.meta.url), 'utf8');

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label} ${extra}`); }
}
const includes = (text, needle, label) => ok(String(text).includes(needle), label, `缺少：${needle}`);
const notIncludes = (text, needle, label) => ok(!String(text).includes(needle), label, `仍含：${needle}`);

// ── 极小 React 运行时（与 test-p74-s8-ui 同口径：保留属性 + 跑 effect）──────────────
const Fragment = Symbol('Fragment');
const hookStore = new Map();
const effectQueue = [];
let currentCtx = null;
let dirty = false;
const React = {
  Fragment,
  Component: class Component { constructor(props) { this.props = props ?? {}; this.state = {} } setState(next) { const v = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(v ?? {}) } } },
  createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity) } },
  useState(init) {
    const ctx = currentCtx; const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init;
    return [ctx.hooks[i], (next) => { const value = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirty = true } }];
  },
  useRef(init) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i] },
  useMemo(fn, deps) {
    const ctx = currentCtx; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]));
    if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null };
    return ctx.hooks[i].value;
  },
  useCallback(fn, deps) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i] },
  useEffect(fn) { currentCtx.effects.push(fn) },
  useLayoutEffect(fn) { currentCtx.effects.push(fn) },
};
React.Component.prototype.isReactComponent = true;
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const VOID = new Set(['input', 'br', 'hr', 'img', 'meta', 'link']);
const attrText = (props) => Object.entries(props || {}).filter(([k, v]) => k !== 'children' && k !== 'key' && k !== 'ref' && typeof v !== 'function' && v !== undefined && v !== null && v !== false)
  .map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('');
function render(node, key) {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node);
  if (Array.isArray(node)) return node.map((n, i) => render(n, `${key}.${i}`)).join('');
  if (!node || typeof node !== 'object') return '';
  const { type, props, children } = node;
  if (typeof type === 'function' && type.prototype?.isReactComponent) return render(new type({ ...props, children }).render(), `${key}/class`);
  if (typeof type === 'function') {
    const hooks = hookStore.get(key) ?? [];
    hookStore.set(key, hooks);
    const prev = currentCtx;
    currentCtx = { key, hooks, i: 0, effects: [] };
    let out;
    try { out = type({ ...props, children }); } finally { const effects = currentCtx.effects; currentCtx = prev; effectQueue.push(...effects); }
    return render(out, `${key}/c`);
  }
  if (type === Fragment) return children.map((c, i) => render(c, `${key}.${i}`)).join('');
  const tag = String(type);
  const kids = children.length ? children : (props?.children != null ? [props.children] : []);
  const inner = kids.map((c, i) => render(c, `${key}.${i}`)).join('');
  return VOID.has(tag) ? `<${tag}${attrText(props)}/>` : `<${tag}${attrText(props)}>${inner}</${tag}>`;
}
async function renderWithEffects(vnode) {
  hookStore.clear();
  let html = '';
  for (let pass = 0; pass < 6; pass += 1) {
    effectQueue.length = 0; dirty = false;
    html = render(vnode, 'root');
    for (const effect of effectQueue) { try { effect(); } catch { /* 效果失败不影响静态断言 */ } }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!dirty) break;
  }
  return html;
}
const store = new Map();
const localStorageStub = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)) }, removeItem: (k) => { store.delete(k) } };
const documentStub = { hidden: false, getElementById: () => null, createElement: () => ({ set textContent(v) { this._text = v }, get textContent() { return this._text } }), head: { appendChild: () => {} }, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {} };
const windowStub = { __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory } }, addEventListener: () => {}, removeEventListener: () => {}, open: () => {}, location: { href: 'http://127.0.0.1:3158/' }, localStorage: localStorageStub, dispatchEvent: () => true, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: () => {} };
const fetchStub = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', clientSource);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, localStorageStub, fetchStub, { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval);
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`) });
const T = moduleExports.__test || {};
const pages = moduleExports.__pages || {};
const noop = () => {};

const p08c = readUi('08c-prompt-inject.js');
const p07b = readUi('07b-processes.js');
const p04 = readUi('04-admin.js');
const p11c = readUi('11c-console-chat.js');
const p07c = readUi('07c-life-status.js');
const p07o = readUi('07-overview.js');
const p11p = readUi('11-persona-memory.js');
const p12t = readUi('12-tabs-memory.js');
const p12c = readUi('12c-character-profile.js');
const p13c = readUi('13-characters.js');
const p13b = readUi('13b-skills.js');
const p08i = readUi('08-inner.js');
const p16e = readUi('16e-params.js');
const p16s = readUi('16-security.js');
const p05 = readUi('05-schema.js');
const p17 = readUi('17-app.js');
const prim = readUi('03-primitives.js');
const css = readUi('console.css');

// ── R11：M1–M5 + 状态色 ──────────────────────────────────────────────────────
ok(SCENARIO_GROUPS.length === 7 && SCENARIO_GROUPS.map((g) => g.label).join(',') === '主循环,QQ,微信,B站,工作,画画,游戏', '场景分组实际为七板块（scenarioGroups；P80-S6 末尾加游戏）');
notIncludes(p08c, '五板块', '08c 提示词页不再出现「五板块」');
includes(p08c, '"全局（七板块共享）"', '08c 全局作用域选项写七板块');
includes(p08c, '默认七板块共用', '08c 共享段 title/HoverHint 写七板块');
includes(p07b, '{ id: "pet", name: "桌宠", icon: "⚘", tab: "pet", auto: false }', '07b 桌宠行进参数页指向 pet');
includes(p07b, '未安装：去「桌宠」页看状态', '07b 桌宠未安装文案指向桌宠页');
notIncludes(p07b, '技能 → 桌宠', '07b 不再提示旧路径「技能 → 桌宠」');

// P77-S9：三名单统一 RoleListCard，管理员徽标改为 qbw-rl-badge + is-ok/is-warn/is-bad（中性无 is-*）。
const badgeOf = (html, text) => {
  const tag = html.match(new RegExp('<span className="qbw-rl-badge[^"]*"[^>]*>' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '<'));
  if (!tag) return null;
  return /className="qbw-rl-badge is-(ok|warn|bad)"/.exec(tag[0])?.[1] ?? '';
};
const adminBase = { onChange: noop, toast: noop, qqPrivate: ['10001'] };
const adminNone = await renderWithEffects(React.createElement(T.AdminCard, { ...adminBase, admin: {}, qqPrivate: [] }));
ok(badgeOf(adminNone, '未设置') === '' && !/className="qbw-rl-badge is-(bad|warn)"[^>]*>未设置/.test(adminNone), '管理员两边都未设置 → 中性徽标（无 warn/bad）', String(badgeOf(adminNone, '未设置')));
const adminOne = await renderWithEffects(React.createElement(T.AdminCard, { ...adminBase, admin: { qq: '10001' } }));
ok(badgeOf(adminOne, '只填了一边') === 'warn', '管理员只填一边 → warn');
const adminOk = await renderWithEffects(React.createElement(T.AdminCard, { ...adminBase, admin: { qq: '10001', biliMid: '12345' } }));
ok(badgeOf(adminOk, 'QQ ⇄ B站 已对齐') === 'ok', '管理员两边对齐 → ok');
const adminBlocked = await renderWithEffects(React.createElement(T.AdminCard, { ...adminBase, admin: { qq: '10001' }, qqPrivate: [] }));
ok(badgeOf(adminBlocked, '会被私聊拦截') === 'bad', '管理员不在私聊白名单（真异常）→ bad');

ok(T.consoleWho('assistant') === 'ta' && T.consoleWho('owner') === '主人' && T.consoleWho('user') === '主人', '控制台发言人标签：ta / 主人');
const msgOwner = await renderWithEffects(React.createElement(T.ConsoleMessage, { item: { role: 'owner', text: '你好', at: Date.now() } }));
const msgMain = await renderWithEffects(React.createElement(T.ConsoleMessage, { item: { role: 'assistant', text: '在呢。', at: Date.now() } }));
ok(msgOwner.includes('className="qbw-console-tag">主人<') && msgMain.includes('className="qbw-console-tag">ta<'), '控制台消息标签渲染为中文「主人 / ta」');
ok(!msgOwner.includes('>OWNER<') && !msgMain.includes('>MAIN<'), '控制台消息不再出现 OWNER/MAIN');
ok(T.consoleHeadText({ mainEnabled: true, running: true }, 'live', false) === '已连接' && T.consoleHeadText({ mainEnabled: false }, 'live', false) === '主循环未开启' && T.consoleHeadText({ mainEnabled: true, starting: true }, 'live', false) === '正在启动', '页头状态用中文人话');
notIncludes(p11c, 'TRANSIENT // MAIN LINK', '控制台不再写 TRANSIENT // MAIN LINK');
notIncludes(css, '.qbw-console-state', '控制台合并后旧 .qbw-console-state 样式已清理');
ok(!/consoleWho\(role\)[\s\S]{0,100}MAIN|consoleWho\(role\)[\s\S]{0,100}OWNER/.test(p11c), 'consoleWho 源码不再含英文角色名');
const upgAt = p08c.indexOf('data?.upgradeRequired');
const upgBlock = p08c.slice(upgAt, upgAt + 900);
const detailsAt = upgBlock.indexOf('h("details"');
ok(upgBlock.includes('"提示词数据版本过旧，升级后才能继续使用。"') && detailsAt > 0, 'M5：升级报错主区只留一句人话 + 折叠诊断');
ok(upgBlock.indexOf('upgrade-prompt-modules.mjs') > detailsAt && upgBlock.indexOf('data.registryVersion') > detailsAt, 'M5：升级命令与数据版本只在 details 折叠内');
ok(!upgBlock.slice(0, detailsAt).includes('registry') && !upgBlock.slice(0, detailsAt).includes('node scripts'), 'M5：报错常显文案不含命令/脚本路径/registryVersion');

includes(p07c, 'const mainTruth = mainState && typeof mainState === "object"', 'P77-S7：生命状态卡消费共享主循环真值表');
includes(p07c, 'heroTone = sleeping ? "" : (life ? "good" : "")', '睡眠态 StatusHero 走中性（无 warn）');
includes(p07c, 'tone: life ? (sleeping ? "" : "ok") : ""', '睡眠态徽标走中性，醒着 ok');
includes(p07c, 'id: "life", tone: heroTone', 'P77-S7：StatusHero tone 跟随主循环真值（关闭/启动中/无法确认=中性）');
includes(p07o, 'metric("启动", snow.allowLaunch ? "允许" : "手动", "是否允许插件按需打开 SnowLuma；在「QQ → 详细设置」修改", "")', 'SnowLuma「手动」启动配置为中性色');
ok(!p11p.includes('云端（火山引擎）') && !p11p.includes('LegacyVoicePanel') && p11p.includes('function VoiceVolcConfigForm('), 'P76-FIX S3：旧云端语音表单已删，新架构火山备选配置表单在发声页（未配置徽标走中性 tone）');
notIncludes(p11p, 'className: "qbw-badge warn" }, "未安装"', '11-persona：本地语音包未安装徽标中性');
ok(p11p.includes('minimaxReady ? "ok" : voiceCapStateTone(mini.state)') && p11p.includes('volcReady ? "ok" : voiceCapStateTone(volc.state)'), 'P76-FIX S3：MiniMax/火山备选状态徽标走中性/ok（voiceCapStateTone：未配置中性、不可用才 warn；旧本地模型运行徽标随旧面板退役）');
ok(p11p.includes('voiceCapStateTone(state)') && p11p.includes('state === "ready" ? "ok" : (state === "unavailable" ? "warn" : "")') && !p11p.includes('statusPack') && !p11p.includes('runningPack'), 'P76-FIX S3：新状态徽标 tone helper 中性口径保留，旧状态包变量已随旧面板删除');
ok(!p12t.includes('ExtensionsTab') && !p12t.includes('功能扩展') && !p12t.includes('新建扩展'), 'P76-S8：旧扩展页（平台徽标/新建扩展/功能扩展区）已随退场移除');

// ── R12：D4-R03 / D4-R11 / 7A / 低危文案 ────────────────────────────────────
notIncludes(p05, 'R30 真机验证前请保持关', 'D4-R03：schema 不再出现 R30 过时提示');
includes(p05, '默认关。开启后会在纯文字首条气泡前尝试显示「正在输入」草稿，但微信侧可能不显示', 'D4-R03：typingDraft 提示改为现行人话');
ok(!p05.split(/\r?\n/).filter((line) => !line.trim().startsWith('//')).some((line) => /F\([^\n]*"[^"]*\b(?:R\d{1,2}|P\d{2,3})\b/.test(line)), 'D4-R03：schema 字段可见文案不含迭代代号');
for (const [name, src] of [['12-tabs-memory', p12t], ['13-characters', p13c]]) {
  ok(!/(?:gap|margin[A-Za-z]*|padding[A-Za-z]*|fontSize)\s*:\s*"[-0-9.]+px"/.test(src), `D4-R11：${name} 内联间距/字号不再写裸 px`);
}
ok(p12t.includes('maxWidth: "620px", maxHeight: "80vh"') && p13c.includes('minWidth: "112px"'), 'D4-R11：弹层/列对齐结构尺寸保留');

ok(!p11p.includes('查看安装路径') && !p11p.includes('导入离线包') && !p11p.includes('qbw-install-block'), 'P76-FIX S3：旧语音包安装路径/导入离线包 UI 随旧兼容面板退役（后端旧本地包仅供 QQ/微信发送）');
notIncludes(p11p, '"路径：", h("code", null, p.dir)', 'L4：语音包列表主区不再直接渲染「路径：」');
notIncludes(p12t, '"文档：", h("code", { className: "qbw-code" }, "plugins/dsh-genzai-sim-agi/extensions/README.md")', 'L8：记忆扩展区主区不再直接渲染 README 路径');
ok(!p12t.includes('extensions/README.md') && !p12t.includes('/extensions"'), 'P76-S8：旧扩展说明路径与 /extensions API 调用已随退场移除');

ok(T.securityPathTail('C:\\Users\\me\\data\\voice-cloud.json') === 'voice-cloud.json' && T.securityPathTail('D:/data/state/') === 'state' && T.securityPathTail('') === '—', 'L10：路径尾段助手工作正常');
includes(p16s, 'securityPathFold(home?.root)', 'L10：我的数据路径主行只露名称 + 展开完整路径');
notIncludes(p16s, '`${item.path} · ${item.bytes', 'L10：受保护文件主行不再拼接完整路径');
notIncludes(p16s, '`${row.path} · ${row.detail}`', 'L10：目录权限主行不再拼接完整路径');
notIncludes(p16s, '路径已脱敏', 'L10：移除与实现矛盾的「路径已脱敏」口径');
includes(p16s, '列表只显示名称，完整路径在展开里。', 'L10：脱敏口径与展开说明统一');

notIncludes(p05, 'D:/Tools/SnowLuma2', 'L12：schema 不再出现真机示例路径');
notIncludes(p05, 'state/console-token', 'L12：schema 不再出现内部令牌文件名');
notIncludes(p05, '黑名单（deny.users / deny.groups / deny.private）', 'L12：安全通知组不再主区挂配置键');
notIncludes(p05, 'memory-card 引擎', 'L12：旧记忆卡说明去内部引擎名');
notIncludes(p05, 'tasks/<代号>/', 'L12：工作区说明去内部目录模板');
notIncludes(p05, '默认 _work。', 'L12：工作区组说明去内部目录名');
includes(p05, '工作只动允许的目录；第一个目录决定任务放在哪。', 'L12：工作区说明改现行人话');
includes(p05, '计划码只在对应会话里显示明文；这里只管有效期与执行超时。', 'L12：验证码说明收成一句');
includes(p05, '（默认 _work）', 'L12：默认目录语义移入字段问号');

notIncludes(p04, '群白名单（allow.groups）', 'L13：群白名单标签去键名');
notIncludes(p04, '私聊白名单（allow.private）', 'L13：私聊白名单标签去键名');
notIncludes(p04, '拉黑的人（deny.users）', 'L13：拉黑的人标签去键名');
notIncludes(p04, '拉黑的群（deny.groups）', 'L13：拉黑的群标签去键名');
notIncludes(p04, '仅拦私聊（deny.private）', 'L13：仅拦私聊标签去键名');
includes(p04, '{ title: "配置项：allow.groups" }, "群白名单"', 'L13：键名保留在行内 title');
notIncludes(p04, '不在私聊白名单 allow.private 里', 'L13：管理员告警去配置键');
notIncludes(p04, '仍受 allow.groups / allow.private 约束', 'L13：黑名单底部说明去配置键');
notIncludes(p04, 'QQ 的 ownerQQ 和 B站 的 owner.mid', 'L13：管理员卡说明去配置键');
includes(p04, 'QQ 和 B站 的管理员会同时写成这两个号', 'L13：管理员卡说明改人话');
notIncludes(p04, '黑名单（deny.*）优先于白名单', 'L13：白名单卡底部说明去配置键占位');

const dur = async (value) => renderWithEffects(React.createElement(T.DurationInput, { value, onChange: noop }));
const dur5m = await dur(300000);
ok(dur5m.includes('= 5 分钟') && dur5m.includes('title="= 300000 毫秒"') && !dur5m.includes('= 300000 ms'), 'L15：时长旁注按人话显示，毫秒数收进 title');
ok((await dur(90000)).includes('= 1.5 分钟') && (await dur(7200000)).includes('= 2 小时') && (await dur(0)).includes('= 0 秒'), 'L15：时长旁注覆盖分钟/小时/零值');

notIncludes(p07o, '改完点底部「保存并生效」', 'L16：概览问号不再承诺固定「保存并生效」');
includes(p07o, '桥接在跑时可选「保存并生效」或「仅保存（不重启）」，没在跑时点「保存」', 'L16：概览问号与底部保存条实际按钮一致');
notIncludes(p08i, '改完点页面底部「保存并生效」', 'L16：内心活动详细设置说明同步现行保存文案');

notIncludes(p08i, '这一行双色标记', '7A-01：内心页悬空图例注释已删');
notIncludes(p08i, 'qbw-inner-scope', '7A-01：内心页不再渲染 qbw-inner-scope');
notIncludes(p08i, '这些会进提示词', '7A-01：内心页不再常显「这些会进提示词」');
notIncludes(p08i, '这些只给你看', '7A-01：内心页不再常显「这些只给你看」');
notIncludes(css, 'qbw-inner-scope', '7A-01：无用的双色胶囊样式已清理');
includes(p17, 'help: "进提示词的只有：进行中规划里最重要的 3 条、置顶心念前 2 条、情绪一行（内容没变就不重发）；其余规划、历史、情感、心念流水只在页面。趋势图只给你看。"', '7A-01：进提示词规则并入内心活动标题问号');
includes(p17, 'page.help ? h(HoverHint, { label: `${page.title}说明`, text: page.help }) : null', '7A-01：顶栏标题支持渲染问号');

includes(p08i, '"重要度 0–10。"', '7A-03：规划常显只留「重要度 0–10」');
includes(p08i, '按重要度 0–10 从高到低排序；主人改过数值后会自动锁定', '7A-03：排序/锁定细则移入问号');
notIncludes(p08i, '按重要度 0–10 降序；主人改数值后自动锁定。', '7A-03：字段旁不再重复常显排序/锁定');

includes(p08i, '置顶 = 还没想好；流水 = 其余想法。', 'L17/7A-05：心念常显精简一句');
includes(p08i, '其余走流水，新的在上。只有角色能写，主人只读', 'L17/7A-05：排序/权限细则留在心念问号');
notIncludes(p08i, '置顶放「暂时没想好的」；流水放其余想法，新的在上。只有角色能写（你只读）。', 'L17/7A-05：重复常显说明已去重');

includes(p08i, '情绪/情感数值只由角色更新；自定义维度由主人命名和增删。"', '7A-06：情绪/情感总问号收成一句');
notIncludes(p08i, '基础 4 情绪 / 8 情感锁定只读，自定义维度由主人命名和增删（各最多 10 个）', '7A-06：总问号不再重复字段级只读/上限说明');

includes(p13b, 'title: detail.app ? "旧版小程序技巧（已停用）" : undefined', 'L18：下架小程序旧值只在 title 保留');
notIncludes(p13b, '小程序 · 未启用', 'L18：技巧详情不再常显已下架 chip');

notIncludes(p12c, 'R9 起按它找频道', 'L19：角色资料字段提示去 R9 代号');
notIncludes(p12c, '微信小号 wxid', 'L19：微信小号提示去 wxid 术语');
includes(p12c, '用来匹配 QQ 频道', 'L19：QQ 字段提示改人话');
includes(p12c, '微信小号原始 ID', 'L19：微信字段提示改「原始 ID」');

includes(p08c, '目标现有的提示词设置会先备份。', 'L20：复制提示词确认框去内部文件名');
notIncludes(p08c, '目标现有的 prompt-modules.json 会先备份。', 'L20：复制确认不再暴露 prompt-modules.json');
includes(p08c, '会删掉主人改过的共用硬边界正文，恢复为默认。', 'L20：恢复硬边界确认框保留后果、去文件路径');
notIncludes(p08c, '会删掉 data/hard-boundary.md 里主人改过的正文。', 'L20：恢复确认框不再暴露 data/hard-boundary.md');
notIncludes(p08c, '保存后写入 data/hard-boundary.md', 'L20：硬边界主区小字不再暴露落盘路径');
notIncludes(p08c, '" 正文在 data/hard-boundary.md。"', 'L20：硬边界主区小字不再暴露落盘路径（已保存态）');
includes(p08c, '纯文本正文（指针模式下不会内联，模型需要时按需读）', 'L20：自定义正文占位改人话，去 home_prompt 工具名');
notIncludes(p08c, '不支持 {{变量}}）。', 'L20：自定义段常显说明不再裸露模板占位名');
includes(p08c, 'data/hard-boundary.md', 'L20：落盘路径仍保留在问号内（排障/测试接线不断）');

includes(p13c, '存档位 ${item.slot}', 'L22：存档行 slot 标成「存档位」');
includes(p13c, '原文件已备份，且可通过快照回档。', 'L22：清空旧版确认保留备份/回档后果、去内部文件名');
notIncludes(p13c, '备份到 persona.legacy.md', 'L22：确认框不再提示内部备份文件名');

includes(p07o, '只提议，等你点头。', '7A-09：自主意图常显收成一句');
includes(p07o, '（在聊天里回 ta 行/不行即可）', '7A-09：互动细则并入已有问号');
notIncludes(p07o, '每天最多 1 件；只提议；在聊天里回她行/不行。', '7A-09：常显不再重复频次/互动细则');

includes(p07b, '勾选后点顶部「启动所选 / 停止所选」。', '7A-11：进程卡常显只留操作句');
notIncludes(p07b, '勾选后点启动/停止；「随 DSH 启动」默认关，只影响下次加载。', '7A-11：开关细则不再混在常显行');
includes(p07b, 'title: "插件随 DSH 启动时自动拉起这个进程；默认关闭。只影响下次加载，不影响现在。"', '7A-11：开关细则留在「随 DSH 启动」提示');

includes(p16e, '"搜索直达参数；改完在下方保存。"', '7A-14：参数中心常显收成一句');
includes(p16e, '「保存当前改动（不重启）」只写配置，不重启 QQ 桥接', '7A-14：两步保存口径移入问号');
notIncludes(p16e, '改完先点下面的「保存当前改动」写配置。要让 QQ 侧立即生效，再用页面底部保存条保存。', '7A-14：旧两段式常显说明已删');

if (failures.length) {
  console.error(`\n❌ test-p75-s5-core-ui：${passed} 项通过，${failures.length} 项失败\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log(`\n✅ test-p75-s5-core-ui：${passed} 项通过`);
