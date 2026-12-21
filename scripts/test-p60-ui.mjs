#!/usr/bin/env node
/**
 * P60-R9：前端四件事的静态门禁（结构/文案/CSS/构建产物，不钉像素）。
 *
 * 钉住：
 *   1. 四页不再挂「编辑对象」横条：源码无 qbw-chbar / CharacterSwitcher，12b 文件已删且不在清单；
 *      四页只读写运行身份（targetId = currentCharacterId，接口都带 ?id=）。
 *   2. 顶栏「运行身份」胶囊：在 qbw-topbar 内、qbw-body 之前（所有页面共用），
 *      18px 头像 + 名字 + ▾；下拉标「当前」/「已停用」；一次确认；失败显示 code/error/hint；
 *      写入口只复用 /fleet set-foreground，不新增接口。
 *   3. 角色卡提示词卡默认展开，容器高度 clamp(420px,55vh,760px)，1100 以下单栏仍各自滚。
 *   4. 工具开关网格 repeat(auto-fill,minmax(210px,1fr))；1440 面板宽下 ≥3 列；
 *      仍写 socialV2.tools、保留分组折叠卡/底部保存/「关掉不注册」说明。
 *   5. CSS 卫生：新 class 挂 .qbw-v3、只用 --qbw-*、子卡不写 height:100%、
 *      顶栏 min-height:57px 与 scrollbar-gutter:stable 不动。
 *
 * 运行：node scripts/test-p60-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readUi = (name) => fs.readFileSync(path.join(UI, name), 'utf8');

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const contains = (text, marker, label) => ok(String(text).includes(marker), label, `缺少 ${String(marker).slice(0, 80)}`);
const notContains = (text, marker, label) => ok(!String(text).includes(marker), label, `不应出现 ${String(marker).slice(0, 80)}`);
/** 去掉行注释/块注释后再查用户可见文案（注释里的旧术语不算回流）。 */
const stripComments = (text) => String(text)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

const fourPages = ['08-inner.js', '11b-memory-v2.js', '13-characters.js', '13b-skills.js'];
const pageSources = Object.fromEntries(fourPages.map((name) => [name, readUi(name)]));
const characters = pageSources['13-characters.js'];
const tools = readUi('16h-tools.js');
const app = readUi('17-app.js');
const pill = readUi('16m-identity-pill.js');
const runtime = readUi('02-runtime.js');
const css = readUi('console.css');
const manifest = JSON.parse(readUi('build.manifest.json'));
const client = read('plugins/dsh-genzai-sim-agi/lib/client.js');

// ── 1. 四页去掉「编辑对象」横条 ─────────────────────────────────────────────
for (const name of fourPages) {
  const text = pageSources[name];
  notContains(text, 'qbw-chbar', `${name} 仍引用 qbw-chbar`);
  notContains(text, 'CharacterSwitcher', `${name} 仍引用 CharacterSwitcher`);
  notContains(text, 'editingCharacterId', `${name} 仍接收编辑对象 id`);
  notContains(stripComments(text), '编辑对象', `${name} 仍有可见「编辑对象」`);
  notContains(stripComments(text), '当前角色', `${name} 仍有可见「当前角色」`);
  notContains(stripComments(text), '前台角色', `${name} 仍有可见「前台角色」`);
  contains(text, 'currentCharacterId', `${name} 没接运行身份 id`);
}
ok(!fs.existsSync(path.join(UI, '12b-character-switcher.js')), '12b-character-switcher.js 应已删除');
ok(!manifest.files.some((file) => file.name === '12b-character-switcher.js'), '构建清单仍列 12b');
contains(manifest.files.map((file) => file.name).join(','), '16m-identity-pill.js', '构建清单缺少 16m');
contains(runtime, 'function withCharacterId(path, id)', 'withCharacterId 没搬进 02-runtime');
for (const endpoint of ['/character-card', '/inner-state', '/skills', '/memory-v2']) {
  const hit = fourPages.some((name) => pageSources[name].includes(`withCharacterId("${endpoint}", targetId)`));
  ok(hit, `${endpoint} 没有统一带运行身份 id`);
}

// ── 2. 顶栏「运行身份」胶囊（所有页面共用）─────────────────────────────────
const topbarAt = app.indexOf('className: "qbw-topbar"');
const pillAt = app.indexOf('h(IdentityPill, {');
const bodyAt = app.indexOf('className: "qbw-body"', pillAt);
ok(topbarAt >= 0 && pillAt > topbarAt && bodyAt > pillAt, '运行身份胶囊不在顶栏内、内容区之前（所有页面共用）');
ok((app.match(/h\(IdentityPill, \{/g) ?? []).length === 1, '顶栏应只有一个运行身份胶囊');
ok(app.indexOf('h("div", { className: "qbw-pills" }') < pillAt, '胶囊不在五个子系统胶囊所在的 qbw-pills 里');
contains(app, 'characters: identityCharacters', '胶囊没拿名册');
contains(app, 'foregroundId: foregroundCharacterId', '胶囊没拿名册前台（tone/title 判断不一致）');
contains(app, 'avatarUrls: identityAvatarUrls', '胶囊没拿头像 URL');
contains(app, '/character-profile?all=1', '胶囊没有复用现有头像接口');
contains(pill, '"qbw-idpill-avatar"', '胶囊没有头像节点');
contains(css, 'qbw-idpill-avatar{flex:0 0 auto;width:18px;height:18px', '头像不是 18px');
contains(pill, 'ta 是谁：切换后 QQ/B站 会用这个人格；只影响运行身份', '胶囊 title 没写人话');
contains(pill, 'identityInitialOf', '没头像时没有回退名字首字');
contains(pill, '▾', '胶囊没有 ▾');
contains(pill, 'h("span", { className: "qbw-badge ok" }, "当前")', '下拉没标「当前」');
contains(pill, 'h("span", { className: "qbw-badge" }, "已停用")', '下拉标「已停用」（P69-S6 改中性徽标）');
contains(pill, '把运行身份切成『', '确认框标题不是「把运行身份切成」');
contains(pill, 'QQ/B站 会用 ta 的人格；如果 ta 还没启用，会同时把 ta 上线。', '确认框没写清后果');
contains(pill, 'action: "set-foreground"', '胶囊没走 /fleet set-foreground');
ok(!pill.includes('api("/identity') && !pill.includes('api("/identity-switch'), '胶囊自行新增了身份接口');
contains(pill, 'code: String(e?.code', '失败没显示 code');
contains(pill, 'hint: String(e?.hint', '失败没显示 hint');
contains(pill, 'role: "alert"', '失败没有 alert 区域');
contains(pill, 'setConfirmTarget(row)', '选中角色没有进入一次确认');
ok((pill.match(/qbw-modal-backdrop/g) ?? []).length === 1, '停用角色需要同一个确认（不应第二次弹窗）');
ok(!/onClick:\s*\(\)\s*=>\s*\{?\s*api\("\/fleet"/.test(pill), '点选直接调接口（跳过了确认）');

// ── 3. 提示词卡默认展开 + 双栏各自滚 ───────────────────────────────────────
const promptAt = characters.indexOf('id: "char-prompt"');
const promptBlock = promptAt >= 0 ? characters.slice(promptAt, promptAt + 520) : '';
ok(promptAt >= 0, '找不到提示词工作区');
// P64-R4：提示词注入 / 最终预览改成同排两张卡，外面不再套折叠卡；默认展开（PromptWorkspace initialOpen）。
ok(!promptBlock.includes('CollapsibleCard'), '提示词工作区又套回外层折叠卡（应为左右两张卡）');
contains(promptBlock, 'qbw-char-prompt-body', '提示词卡没有固定高度容器');
contains(promptBlock, 'PromptWorkspace', '提示词卡没渲染工作区');
ok(!promptBlock.includes('ScrollBox'), '提示词卡外层还有 ScrollBox');
contains(css, '--qbw-pi-h:clamp(420px,55vh,760px)', '提示词内容高度不是 clamp(420px,55vh,760px)');
contains(css, 'min-height:clamp(420px,55vh,760px)', '提示词容器最小高度不是 420px（高度 <420 就不合格）');
contains(css, '.qbw-v3 .qbw-prompt-workspace{--qbw-pi-h:clamp(420px,55vh,760px)', '提示词工作区没拿到高度变量');
contains(css, '.qbw-v3 .qbw-prompt-workspace > .qbw-pi{height:var(--qbw-pi-h)}', '1100 以下单栏没有各自滚动');
contains(css, '@media(max-width:1100px){', '缺少 1100 以下单栏规则');
ok(/--qbw-pi-h:clamp\(420px,55vh,760px\)[\s\S]{0,220}grid-template-columns:minmax\(0,1\.45fr\)/.test(css), '桌面端不是左右两栏');

// ── 4. 工具页（P77-S6 重做：旧开关网格退役，改为系统→场景同源工具面 + 次级开关区）────────
contains(tools, 'api("/tools")', '工具页没消费 /api/tools 同源视图');
contains(tools, 'data-tools-system', '工具页缺系统选择');
contains(tools, 'data-tools-scene', '工具页缺场景选择');
contains(tools, 'data-tools-switch', '工具页开关区缺 data-tools-switch');
contains(tools, 'set && set(item.path', '工具开关没写同一份配置路径');
contains(tools, 'setShowHidden(event.target.checked)', '工具页缺「同时看被隐藏及原因」切换');
contains(tools, '工具开关（只列真正影响工具面的）', '工具开关收进次级折叠卡标题丢了');
contains(css, '.qbw-v3 .qbw-tools-systems{display:grid;grid-template-columns:repeat(6,minmax(0,1fr))', '六系统选择器不是 6 列对称网格');
contains(css, '.qbw-v3 .qbw-tools-surface{', '工具面固定高度卡 CSS 缺失');
ok(css.includes('.qbw-v3 .qbw-tools-surface-body{flex:1 1 0;min-height:0;overflow-y:auto'), '工具清单不在卡身内滚动');
const toolsNoComments = tools.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok(!toolsNoComments.includes('qbw-tools-switch-grid') && !toolsNoComments.includes('qbw-tools-switch-cell'), '旧工具开关网格（网格小卡）已退役');
ok(!toolsNoComments.includes('MAIN_RAW') && !toolsNoComments.includes('TOOL_SWITCH_GROUPS'), '旧手抄名单/分组已退役');
ok(!/\.qbw-v3 \.qbw-tools-surface\{[^}]*height:100%/.test(css), '工具面子卡写了 height:100%');

// ── 5. CSS 卫生 ────────────────────────────────────────────────────────────
contains(css, '.qbw-v3 .qbw-idpill{', '胶囊 CSS 没挂 .qbw-v3');
contains(css, '.qbw-v3 .qbw-idpill-wrap{position:relative', '胶囊下拉没有定位容器');
contains(css, '.qbw-v3 .qbw-idpill-menu{position:absolute', '胶囊下拉不是轻量弹层');
contains(css, '.qbw-v3 .qbw-char-prompt-body{min-height:clamp(420px,55vh,760px)', '提示词容器 CSS 缺失');
notContains(css, 'qbw-chbar', 'CSS 里还留着 qbw-chbar');
contains(css, 'min-height:57px', '顶栏 min-height:57px 丢了');
contains(css, 'scrollbar-gutter:stable', '切页 scrollbar-gutter:stable 丢了');
const newRules = css.slice(css.indexOf('/* P60-R9：顶栏「运行身份」胶囊'), css.indexOf('/* 总控：宽屏 3 列'));
ok(newRules.length > 400, 'P60-R9 胶囊 CSS 块不存在');
for (const line of newRules.split('\n').filter((item) => item.includes('{') && item.trim().startsWith('.qbw-v3'))) {
  ok(!/#[0-9a-fA-F]{3,8}\b/.test(line), `P60-R9 CSS 写死颜色：${line.trim().slice(0, 70)}`);
  ok(!/rgba?\(/.test(line), `P60-R9 CSS 写死 rgb：${line.trim().slice(0, 70)}`);
  ok(!/height:\s*100%/.test(line), `P60-R9 CSS 写 height:100%：${line.trim().slice(0, 70)}`);
}
contains(client, 'function IdentityPill', 'lib/client.js 没包含 IdentityPill（跑 build-client）');
notContains(client, 'qbw-chbar', 'lib/client.js 还带 qbw-chbar（跑 build-client）');

console.log(`✓ test-p60-ui（${passed} 项断言）`);
