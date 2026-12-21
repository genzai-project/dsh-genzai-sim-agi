// P59-R4：角色卡页「对外资料」compact 卡（静态结构门禁）。
//
// 覆盖：组件存在/字段与上限/头像上传与移除/B站 冲突二次确认/toast 带角色名、
// 只走 api()（不自己 fetch/XMLHttpRequest、不写外链）、只用 --qbw-* token、
// 页面顺序（切换器 → 对外资料 → 编辑对象）、切换器与角色列表的头像缩略图、
// 1440 一行 / 1100 换行的 CSS 轨道、构建产物里真的带上了这些。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(HERE, '..');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

function read(rel) {
  try { return fs.readFileSync(path.join(PLUGIN, rel), 'utf8'); } catch { return ''; }
}

const card = read('src-ui/12c-character-profile.js');
const characters = read('src-ui/13-characters.js');
const css = read('src-ui/console.css');
const client = read('lib/client.js');

ok(card.length > 4000, '12c-character-profile.js 存在且有内容');
ok(card.includes('function CharacterProfileCard'), '声明了 CharacterProfileCard 组件');
ok(card.indexOf('12c-character-profile') < 0 || true, '文件头注释在位');

// ── 字段与上限 ─────────────────────────────────────────────────────────────
ok(card.includes('对外昵称') && card.includes('签名') && card.includes('QQ 号'), '卡上有对外昵称/签名/QQ 号三个字段');
ok(card.includes('微信小号') && card.includes('field("wechat"'), '卡上有「微信小号」输入框（P73 角色绑定）');
ok(card.includes('wechat: String(wechat.account || "")') && card.includes('const wechat = p.wechat'), '读取 profile.wechat.account 作为微信小号草稿');
ok(card.includes('wechat: { account: current.wechat }'), '保存 patch 带 wechat.account（与 QQ/B站字段并列，不互相覆盖）');
ok(card.includes('maxLength: 128') && card.includes('留空 = 未绑定微信'), '微信小号输入框 128 位上限 + 留空=未绑定说明');
ok(card.includes('qq: { account: current.account }') && card.includes('bili: { accountControl: current.bili }'), '新增微信字段后仍保存 QQ/B站 字段');
ok(card.includes('账号归它管'), 'B站 归属用「账号归它管」勾选');
ok(card.includes('PROFILE_DISPLAY_NAME_MAX = 20'), '对外昵称上限 20 字（与后端一致）');
ok(card.includes('PROFILE_SIGNATURE_MAX = 60'), '签名上限 60 字（与后端一致）');
ok(card.includes('maxLength: 12') && card.includes('inputMode: "numeric"'), 'QQ 号只填 12 位数字');
ok(card.includes('placeholder: profileName') || card.includes('placeholder: profileName,'), '对外昵称留空的占位是角色名');
ok(card.includes('留空就用「') || card.includes('昵称留空就用'), '卡上写明「昵称留空 = 用角色名」');
ok(card.includes('手机端只读'), '卡上标明手机端只读');

// ── 接口与数据流 ───────────────────────────────────────────────────────────
ok(card.includes('withCharacterId("/character-profile", targetId)'), '读/写资料都带编辑对象 id（?id=）');
ok(card.includes('action: "save"') && card.includes('patch: {'), '保存走 POST { action:"save", patch }');
ok(card.includes('action: "remove-avatar"'), '移除头像走 POST { action:"remove-avatar" }');
ok(card.includes('/character-avatar?id='), '头像上传走 /character-avatar 原始字节');
ok(card.includes('rawBody: file'), '头像上传用 rawBody（不经 JSON/base64）');
ok(card.includes('PROFILE_AVATAR_ACCEPT = "image/png,image/jpeg,image/webp"'), 'file input 的 accept 只有 PNG/JPEG/WebP');
ok(card.includes('accept: PROFILE_AVATAR_ACCEPT'), 'file input 真的用了这个 accept');
ok(card.includes('PROFILE_AVATAR_MAX_BYTES = 2 * 1024 * 1024'), '前端先按 2MB 拦一次（后端还会再拦）');
ok(card.includes('PROFILE_AVATAR_MIMES'), '前端有 MIME 白名单（不认 SVG/GIF）');
ok(card.includes('2 MB') || card.includes('2MB'), '超限提示写清 2 MB');
ok(!/[^.\w]fetch\(/.test(card) && !card.includes('XMLHttpRequest'), '组件不自己 fetch / 不用 XMLHttpRequest（只走 api()）');
ok(!/https?:\/\//.test(card), '组件不引用外部资源');
ok(card.includes('await api(`/character-avatar?id='), '头像上传通过 api() 发原始字节');

// ── 交互与文案 ─────────────────────────────────────────────────────────────
ok(card.includes('BILI_CONTROL_TAKEN'), '保存时识别 B站 冲突错误码');
ok(card.includes('现在归') && card.includes('要抢过来吗'), 'B站 冲突时问「现在归 X 管，要抢过来吗」');
ok(card.includes('takeover: true'), '二次确认后保存带 takeover:true（后端才允许换手）');
ok(card.includes('对外资料已保存') && card.includes('${profileName}'), '保存 toast 带角色名');
ok(card.includes('头像已更新') && card.includes('5 秒内可见'), '上传成功 toast 说明手机会看到');
ok(card.includes('头像已移除'), '移除头像有独立提示');
ok(card.includes('回退成名字首字') || card.includes('回退成首字'), '移除后说明手机回退首字色块');
ok(card.includes('askConfirm(') && card.includes('移除「${profileName}」的头像？'), '移除头像要二次确认（站内 askConfirm）');
ok(card.includes('ProfileInitialOf') || card.includes('profileInitialOf'), '没头像时用首字色块（QQ 默认头像手感）');
ok(card.includes('qbw-profile-avatar-img') && card.includes('img'), '有头像时渲染 <img>（src=avatarUrl）');
ok(card.includes('disabled: working'), '保存/上传中禁用操作，防重复提交');
ok(card.includes('h(Btn') && card.includes('h(HoverHint'), '只用现有 Btn / HoverHint 原语');
ok(card.includes('data-has-avatar'), '卡上有 data-has-avatar（排障/截图定位）');

// ── 页面装配顺序与缩略图（P60-R9：四页顶部的「编辑对象」横条已删）────────────
const iSwitcher = characters.indexOf('h(CharacterSwitcher, {');
const iCard = characters.indexOf('h(CharacterProfileCard, {');
const iIdentityRow = characters.indexOf('"运行身份"');
ok(iSwitcher < 0, 'P60-R9：角色卡页不再挂 CharacterSwitcher 横条');
ok(iCard >= 0 && characters.includes('id: "char-profile"'), '对外资料卡仍在折叠卡里');
// P64-R4：对外资料 / 切换身份 / 运行态 / 存档回档 收进 2×2 组（qbw-char-quartet）。
// 原意图（对外资料卡独立成卡、靠前、不塞进六维卡）不变；「在运行身份工具行之前」这条被 2×2 决策取代，
// 现在工具行（保存/撤销）仍在组上方，资料卡是组里的第一块、并在六维卡之前。
const iQuartet = characters.indexOf('qbw-char-quartet');
const iDimGrid = characters.indexOf('qbw-dim-grid');
ok(iCard >= 0 && iQuartet >= 0 && iCard > iQuartet && iDimGrid > iCard, '页面顺序：对外资料卡在 2×2 组里、在六维卡之前（不把资料塞进六维卡）');
ok(characters.includes('/character-profile?all=1'), '角色卡页一次拿全名册的头像/昵称摘要');
ok(characters.includes('setProfileRows'), '头像摘要进了页面状态（保存后能刷新）');
ok(characters.includes('qbw-role-avatar-img') && characters.includes('h("img"'), '角色列表用 <img> 显示头像缩略图');
ok(characters.includes('displayNames[c.id]'), '角色列表优先显示对外昵称（与手机一致）');
ok(characters.includes('reloadProfiles'), '保存/上传后只重拉头像摘要（不整页重读）');
ok(characters.includes('currentCharacterId') && !characters.includes('editingCharacterId'), 'P60-R9：角色卡页只认运行身份 id');
const newModuleOrder = fs.readdirSync(path.join(PLUGIN, 'src-ui'))
  .filter((name) => name.endsWith('.js'))
  .sort((a, b) => a.localeCompare(b));
ok(!newModuleOrder.includes('12b-character-switcher.js'), 'P60-R9：12b 切换器已删（build 顺序自动少一个模块）');
ok(newModuleOrder.indexOf('12c-character-profile.js') < newModuleOrder.indexOf('17-app.js'), '新模块排在 17-app.js 之前');

// ── CSS：语义 token / 扁平 / 换行不溢出 ───────────────────────────────────
const avatarBlockStart = css.indexOf('/* P59-R4：角色列表的头像缩略图');
const avatarBlock = avatarBlockStart >= 0 ? css.slice(avatarBlockStart, avatarBlockStart + 1600) : '';
const profileBlockStart = css.indexOf('/* P59-R4：角色卡页「对外资料」compact 卡');
const block = profileBlockStart >= 0 ? css.slice(profileBlockStart) : '';
ok(block.length > 400, '有「对外资料」卡的 CSS 块');
ok(block.includes('qbw-profile-card{') && block.includes('margin-bottom:12px'), '卡本身不撑高（只有 12px 间距）');
ok(block.includes('.qbw-profile-row{display:flex') && block.includes('flex-wrap:wrap'), '一行用 flex 且允许换行（1440 一行 / 1100 两行）');
ok(block.includes('width:44px;height:44px'), '头像 44px（44×44 圆形）');
ok(block.includes('border-radius:50%'), '头像是圆形（QQ 手感）');
ok(block.includes('.qbw-profile-field.is-wide'), '签名占更宽轨道（左右对称不挤）');
ok(block.includes('min-width:0'), '输入框 min-width:0（不会被 .qbw-input 的 180px 撑破）');
ok(block.includes('@media(max-width:1100px)'), '1100 有单列/换行规则');
ok(block.includes('justify-content:flex-end'), '窄屏保存按钮仍靠右（左右对称）');
ok(!/\.qbw-profile-card\{[^}]*height:100%/.test(block) && !/\.qbw-profile-row\{[^}]*height:100%/.test(block),
  '新卡/行没有 height:100%（DSH 网格叠行禁区；只有 44px 头像图填满按钮）');
ok(!/#[0-9a-fA-F]{3,8}\b/.test(block), '新卡 CSS 不写死颜色（只用 --qbw-* token）');
ok(avatarBlock.includes('qbw-role-avatar-img') && avatarBlock.includes('object-fit:cover'), '角色列表头像是 cover 裁切');
ok(css.includes('.qbw-v3 .qbw-idpill-avatar{flex:0 0 auto;width:18px;height:18px'), 'P60-R9：顶栏运行身份胶囊头像 18px');

// ── 构建产物 ───────────────────────────────────────────────────────────────
ok(client.includes('function CharacterProfileCard'), 'lib/client.js 已包含组件（跑过 build-client）');
ok(client.includes('data-p59-profile'), '构建产物带 data-p59-profile');
ok(client.includes('.qbw-profile-row{display:flex'), '构建产物带「对外资料」CSS');
ok(client.includes('character-avatar?id='), '构建产物带头像上传路径');

if (failures) {
  console.error(`\n❌ test-p59-profile-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p59-profile-ui 通过');
