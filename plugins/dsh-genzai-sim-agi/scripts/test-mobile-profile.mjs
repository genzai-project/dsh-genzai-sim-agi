// P59-R5：手机资料页（mobile/profile.js）+ 服务端 profile 动作（lib/mobile-chat.js）。
//
// 覆盖：72px 头像 / 对外昵称 / 签名 / 在线与主循环状态 / 记忆三个数（取不到给 null，不编 0）/
// 最近 3 件作品（按角色名唯一匹配，重名不显示）/ 上次说话时间 / 离线缓存说明；
// status.characters[] 增 displayName/signature/hasAvatar/avatarVersion；profile 动作字段白名单。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(HERE, '..');
const ROOT = path.join(PLUGIN, '..', '..');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

// ── 最小 DOM 替身 ─────────────────────────────────────────────────────────
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.className = '';
    this._text = '';
  }
  get firstChild() { return this.children[0] || null; }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  setAttribute(name, value) { this.attrs[String(name)] = String(value); if (name === 'id') this.id = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  append(...nodes) { for (const node of nodes) { if (node == null) continue; this.children.push(node); } }
  removeChild(node) { const i = this.children.indexOf(node); if (i >= 0) this.children.splice(i, 1); return node; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  get classList() {
    const self = this;
    const list = () => String(self.className).split(/\s+/).filter(Boolean);
    const write = (items) => { self.className = items.join(' '); };
    return {
      toggle(name, on) {
        const items = list();
        const has = items.includes(name);
        const next = on === undefined ? !has : on === true;
        if (next && !has) items.push(name);
        if (!next && has) items.splice(items.indexOf(name), 1);
        write(items);
      },
      contains(name) { return list().includes(name); },
      add(name) { const items = list(); if (!items.includes(name)) items.push(name); write(items); },
      remove(name) { write(list().filter((item) => item !== name)); },
    };
  }
  querySelector(selector) {
    const wanted = String(selector || '');
    const match = (node) => wanted.startsWith('#') ? node.attrs.id === wanted.slice(1)
      : wanted.startsWith('.') ? String(node.className).split(/\s+/).includes(wanted.slice(1)) : false;
    const walk = (node) => {
      for (const child of node.children) { if (match(child)) return child; const hit = walk(child); if (hit) return hit; }
      return null;
    };
    return walk(this);
  }
  findAll(predicate, out = []) { for (const c of this.children) { if (predicate(c)) out.push(c); c.findAll?.(predicate, out); } return out; }
  set class(value) { this._class = String(value); }
  get class() { return this._class; }
}
globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { createProfilePage, profileInitialOf, profileStatusText, profileMemoryText, profileLastText } = await import(
  pathToFileURL(path.join(PLUGIN, 'mobile', 'pages', 'profile.js')).href
);
const { createMobileChatBridge } = await import(
  pathToFileURL(path.join(PLUGIN, 'lib', 'mobile-chat.js')).href
);

const IDS = ['profile-avatar', 'profile-name', 'profile-signature', 'profile-status', 'profile-memory',
  'profile-works', 'profile-last', 'profile-note'];
function makeRoot() {
  const root = new FakeNode('section');
  for (const id of IDS) { const node = new FakeNode('div'); node.setAttribute('id', id); root.append(node); }
  return root;
}

// ── 纯函数 ────────────────────────────────────────────────────────────────
{
  ok(profileInitialOf('小鲸鱼') === '小', '首字取第一个字');
  ok(profileInitialOf('') === '?', '空名字给 ?');
  const on = profileStatusText({ connection: 'online', character: { enabled: true } });
  ok(on.text.includes('在线') && on.kind === 'on', '在线 + 主循环开着');
  const off = profileStatusText({ connection: 'offline', character: { enabled: true } });
  ok(off.text.includes('电脑没开') && off.kind === 'off', '离线写「电脑没开」');
  const disabled = profileStatusText({ connection: 'online', character: { enabled: false } });
  ok(disabled.text === '还没开机' && disabled.kind === 'off', '未启用写「还没开机」');
  const connecting = profileStatusText({ connection: 'connecting', character: { enabled: true } });
  ok(connecting.kind === 'warn', '连接中给 warn');
  ok(profileMemoryText(null) === '记忆数暂时取不到（电脑没回）', '记忆数取不到不编 0');
  ok(profileMemoryText({ bytes: 'x' }).includes('取不到'), '记忆数字段非法也算取不到');
  const mem = profileMemoryText({ bytes: 2048, bodyTokens: 123, injectedTokens: 9 });
  ok(mem.includes('2.0 KB') && mem.includes('≈123 tok') && mem.includes('≈9 tok'), '记忆三个数格式正确', mem);
  ok(profileLastText('') === '还没有说过话', '没有上次说话');
  const last = profileLastText('2026-12-07T10:00:00.000Z');
  ok(/昨天|月/.test(last) || last.includes('今天'), '上次说话给人读的时间', last);
}

// ── 资料页 DOM ─────────────────────────────────────────────────────────────
{
  const root = makeRoot();
  const page = createProfilePage({ root, getConnection: () => 'online' });
  page.open({
    id: 'char-a', characterId: 'char-a', name: '小鲸鱼', displayName: '鲸鱼酱',
    signature: '今天也在认真听你说话。', hasAvatar: false, avatarVersion: '', enabled: true,
  });
  ok(page.isOpen() === true, 'open 后资料页是打开态');
  ok(root.querySelector('#profile-avatar').textContent === '鲸', '没头像用对外昵称首字');
  ok(root.querySelector('#profile-name').textContent === '鲸鱼酱', '标题用对外昵称');
  ok(root.querySelector('#profile-signature').textContent.includes('认真听你说话'), '显示签名');
  ok(root.querySelector('#profile-status').textContent.includes('在线'), '显示在线状态');
  ok(root.querySelector('#profile-memory').textContent.includes('取不到'), '还没数据时记忆写「取不到」');
  ok(root.querySelector('#profile-works').textContent.includes('还没有记在 ta 名下'), '没有作品时空态文案');
  ok(root.querySelector('#profile-last').textContent === '还没有说过话', '没有上次说话');

  page.setData({
    action: 'profile',
    character: { id: 'char-a', name: '小鲸鱼', enabled: true, isForeground: true },
    profile: { displayName: '鲸鱼酱', signature: '改过的签名', hasAvatar: true, avatarVersion: 'abcdef123456' },
    memory: { bytes: 1024, bodyTokens: 50, injectedTokens: 5 },
    works: [
      { id: 'p_1', type: 'image', title: '海边', at: '2026-12-07T10:00:00.000Z' },
      { id: 'p_2', type: 'music', title: '夜曲', at: '2026-12-06T10:00:00.000Z' },
    ],
    lastMessageAt: '2026-12-07T10:00:00.000Z',
  });
  const avatar = root.querySelector('#profile-avatar').querySelector('.profile-avatar-img');
  ok(avatar && avatar.tagName === 'IMG', '有头像时渲染 <img>');
  ok(String(avatar.getAttribute('src')).includes('/m/avatar/char-a?v=abcdef123456'), '头像地址带版本号');
  ok(root.querySelector('#profile-signature').textContent === '改过的签名', '签名被服务端数据覆盖');
  ok(!root.querySelector('#profile-signature').className.includes('is-empty'), '有签名时去掉空态样式');
  ok(root.querySelector('#profile-memory').textContent.includes('1.0 KB'), '资料页显示记忆占用');
  ok(root.querySelector('#profile-memory').textContent.includes('≈50 tok'), '资料页显示正文 token');
  ok(root.querySelector('#profile-works').textContent.includes('海边'), '作品第一条显示');
  ok(root.querySelector('#profile-works').textContent.includes('夜曲'), '作品第二条显示');
  ok(root.querySelector('#profile-works').textContent.includes('画') && root.querySelector('#profile-works').textContent.includes('音乐'), '作品带类型');
  ok(root.querySelector('#profile-last').textContent.length > 0, '上次说话有时间');

  page.setOffline();
  ok(root.querySelector('#profile-note').textContent.includes('离线'), '离线时页脚说明用缓存');
  ok(!root.querySelector('#profile-note').textContent.includes('联网'), '离线说明不误导');
  page.setTargetEnabled(false);
  ok(root.querySelector('#profile-status').textContent === '还没开机', '状态跟着 enabled 变');
  page.close();
  ok(page.isOpen() === false, 'close 后是关闭态');
  ok(page.target() === null, 'close 清掉目标');
}

// ── 离线：连不上电脑也能用列表行垫底 ───────────────────────────────────────
{
  const root = makeRoot();
  const page = createProfilePage({ root, getConnection: () => 'offline' });
  page.open({ characterId: 'char-b', name: '大肥鱼', hasAvatar: false, enabled: true });
  ok(root.querySelector('#profile-name').textContent === '大肥鱼', '离线也能显示角色名');
  ok(root.querySelector('#profile-status').textContent.includes('电脑没开'), '离线状态明确');
  page.setOffline();
  ok(root.querySelector('#profile-note').textContent.includes('上次看到'), '离线说明写清是上次看到的');
}

// ── 服务端：status 字段 + profile 动作 ─────────────────────────────────────
function makeBridge(overrides = {}) {
  const chars = [
    { id: 'char-a', name: '小鲸鱼', dir: 'D:/x/char-a' },
    { id: 'char-b', name: '大肥鱼', dir: 'D:/x/char-b' },
  ];
  return createMobileChatBridge({
    consoleChat: { sendOwner: async () => ({ ok: true }) },
    supervisor: { consoleState: () => ({ running: true }) },
    store: { readDevices: () => ({ ok: true, devices: [] }) },
    service: { status: () => null, onlineDevices: () => [], broadcast: async () => ({ ok: true }) },
    readCurrentCharacter: () => ({ id: 'char-a', name: '小鲸鱼', dir: 'D:/x/char-a' }),
    characterPaths: (id) => ({ dir: `D:/x/${id}` }),
    listCharacters: () => (overrides.characters || chars),
    fleetSnapshot: () => ({ foregroundId: 'char-a', characters: [{ id: 'char-a', enabled: true }, { id: 'char-b', enabled: true }] }),
    readConsoleLog: () => ({ messages: overrides.messages === undefined
      ? [{ id: 'm1', at: '2026-12-08T12:00:00.000Z', role: 'assistant', text: '在呢。' }]
      : overrides.messages }),
    profiles: overrides.profiles || {
      summary: (id, name) => (id === 'char-a'
        ? { ok: true, displayName: '鲸鱼酱', signature: '签名一句', hasAvatar: true, avatarVersion: 'v1abc' }
        : { ok: true, displayName: name, signature: '', hasAvatar: false, avatarVersion: '' }),
    },
    works: overrides.works || {
      list: () => ({ ok: true, items: [
        { id: 'p_1', type: 'image', title: '画一', at: '2026-12-07T10:00:00.000Z', character: '小鲸鱼' },
        { id: 'p_2', type: 'image', title: '画二', at: '2026-12-06T10:00:00.000Z', character: '大肥鱼' },
        { id: 'p_3', type: 'image', title: '画三', at: '2026-12-05T10:00:00.000Z', character: '小鲸鱼' },
        { id: 'p_4', type: 'image', title: '画四', at: '2026-12-04T10:00:00.000Z', character: '小鲸鱼' },
        { id: 'p_5', type: 'image', title: '画五', at: '2026-12-03T10:00:00.000Z', character: '小鲸鱼' },
      ] }),
    },
    memoryView: overrides.memoryView || ((id) => (id === 'char-a'
      ? { ok: true, total: { bytes: 123456, bodyTokens: 789, injectedTokens: 21 } }
      : { ok: false, code: 'MEMORY_INJECT_NO_CHARACTER' })),
    replyWindowMs: 0,
    log: () => {},
  });
}

{
  const bridge = makeBridge();
  const status = await bridge.onAction({ action: 'status', payload: { characterId: 'char-a' }, session: { deviceId: 'dev-1' } });
  ok(status.ok === true, 'status 动作成功');
  const rows = status.payload.characters;
  const a = rows.find((row) => row.id === 'char-a');
  ok(a && a.displayName === '鲸鱼酱', 'status.characters 带对外昵称');
  ok(a && a.signature === '签名一句', 'status.characters 带签名');
  ok(a && a.hasAvatar === true && a.avatarVersion === 'v1abc', 'status.characters 带头像标记/版本');
  const b = rows.find((row) => row.id === 'char-b');
  ok(b && b.displayName === '大肥鱼' && b.hasAvatar === false, '没资料的回落角色名/无头像');
  ok(!JSON.stringify(rows).includes('account') && !JSON.stringify(rows).includes('bili'), 'status 不带 QQ/B站 字段');
  ok(!JSON.stringify(rows).includes('D:/x'), 'status 不带角色目录');
}

{
  const bridge = makeBridge();
  const reply = await bridge.onAction({ action: 'profile', payload: { characterId: 'char-a' }, session: {} });
  ok(reply.ok === true && reply.payload.action === 'profile', 'profile 动作返回 action=profile');
  const body = reply.payload;
  ok(body.character.id === 'char-a' && body.character.name === '小鲸鱼', '资料页带角色 id/名字');
  ok(body.character.enabled === true && body.character.isForeground === true, '资料页带主循环/前台状态');
  ok(body.profile.displayName === '鲸鱼酱' && body.profile.signature === '签名一句', '资料页带昵称/签名');
  ok(body.profile.hasAvatar === true && body.profile.avatarVersion === 'v1abc', '资料页带头像标记/版本');
  ok(body.profile.avatarUrl === '/m/avatar/char-a?v=v1abc', '资料页头像走 /m/avatar/<id> 带版本');
  ok(body.memory && body.memory.bytes === 123456 && body.memory.bodyTokens === 789 && body.memory.injectedTokens === 21, '记忆三个数原样返回');
  ok(Array.isArray(body.works) && body.works.length === 3, '只给最近 3 件作品');
  ok(body.works.every((w) => w.title !== '画二'), '别的角色的作品不混进来');
  ok(body.works[0].id === 'p_1' && body.works[0].type === 'image', '作品字段白名单（id/type/title/at）');
  ok(!JSON.stringify(body.works).includes('character'), '作品列表不回角色名串');
  ok(body.lastMessageAt === '2026-12-08T12:00:00.000Z', '上次说话时间取最后一条记录');
  ok(!JSON.stringify(body).includes('D:/x'), 'profile 响应不带角色目录');
  ok(!JSON.stringify(body.profile).includes('account'), 'profile 响应不带 QQ 号');
}

{
  const bridge = makeBridge({ memoryView: () => ({ ok: false, code: 'X' }) });
  const body = (await bridge.onAction({ action: 'profile', payload: { characterId: 'char-a' } })).payload;
  ok(body.memory === null, '记忆取不到给 null（不是 0）');
}
{
  const bridge = makeBridge({ messages: [] });
  const body = (await bridge.onAction({ action: 'profile', payload: { characterId: 'char-b' } })).payload;
  ok(body.lastMessageAt === '', '没有记录时上次说话为空串');
  ok(body.memory === null, 'char-b 记忆取不到也是 null');
}
{
  // 重名：名字不唯一时宁可不显示作品，也不硬塞给谁。
  const bridge = makeBridge({
    characters: [
      { id: 'char-a', name: '小鲸鱼', dir: 'D:/x/char-a' },
      { id: 'char-b', name: '小鲸鱼', dir: 'D:/x/char-b' },
    ],
  });
  const body = (await bridge.onAction({ action: 'profile', payload: { characterId: 'char-a' } })).payload;
  ok(Array.isArray(body.works) && body.works.length === 0, '角色重名时不显示作品（不猜）');
}
{
  const bridge = makeBridge({ works: { list: () => { throw new Error('坏库'); } } });
  const body = (await bridge.onAction({ action: 'profile', payload: { characterId: 'char-a' } })).payload;
  ok(Array.isArray(body.works) && body.works.length === 0, '作品库坏掉不影响资料页');
}

// ── 静态：页面 / 导航 / 样式 / 卫生 ────────────────────────────────────────
{
  const html = fs.readFileSync(path.join(PLUGIN, 'mobile', 'index.html'), 'utf8');
  ok(html.includes('id="page-profile"'), 'index.html 有资料页容器');
  ok(html.includes('id="profile-avatar"') && html.includes('class="profile-avatar"'), '资料页有大头像容器');
  ok(html.includes('id="profile-name"') && html.includes('id="profile-signature"'), '资料页有昵称/签名');
  ok(html.includes('id="profile-memory"') && html.includes('id="profile-works"') && html.includes('id="profile-last"'), '资料页有记忆/作品/上次说话');
  ok(html.includes('id="topbar-profile"') && html.includes('id="profile-back"'), '资料页有顶栏与返回按钮');
  ok(!/<script(?![^>]*src=)(?![^>]*type="importmap")[^>]*>[^<]/.test(html.replace(/<script type="module" src="\/m\/app.js"><\/script>/, '')), 'index.html 没有新增内联脚本');

  const css = fs.readFileSync(path.join(PLUGIN, 'mobile', 'mobile.css'), 'utf8');
  ok(css.includes('.profile-avatar {') && css.includes('width: 72px;'), '资料页大头像 72px');
  ok(css.includes('.room-avatar {') && css.includes('width: 48px;'), '列表头像 48px');
  ok(css.includes('.room-avatar-fallback'), '首字色块样式在');
  ok(!/https?:\/\//.test(css), '手机 CSS 不引外部资源');

  const app = fs.readFileSync(path.join(PLUGIN, 'mobile', 'app.js'), 'utf8');
  ok(app.includes("from './pages/profile.js'"), 'app.js 引入资料页');
  ok(app.includes('profileOpen') && app.includes('profileTarget'), 'app.js 有资料页状态');
  ok(app.includes('openProfile') && app.includes('closeProfile'), 'app.js 有打开/关闭资料页');
  ok(app.includes("action: 'profile'"), 'app.js 用 profile 动作取资料');
  ok(app.includes('onOpenProfile'), 'app.js 把点头像接到资料页');
  ok(app.includes('state.profileCache'), 'app.js 有离线资料缓存');
  ok(app.includes('setOffline'), '取不到时标记离线（不白屏）');
  ok(app.includes("history.state?.profile"), '返回手势能关资料页');
  const popIndex = app.indexOf('if (state.profileOpen) { closeProfile');
  const roomIndex = app.indexOf('if (state.activeRoom) { closeRoom');
  ok(popIndex > 0 && roomIndex > popIndex, 'popstate 先关资料页再关私聊（顺序稳定）');
  ok(app.includes('restoreScroll') || app.includes('profileCursor'), '返回时记列表滚动位置');

  const profileSource = fs.readFileSync(path.join(PLUGIN, 'mobile', 'pages', 'profile.js'), 'utf8');
  ok(!/\.innerHTML\s*=/.test(profileSource), '资料页不写 innerHTML');
  ok(!/\bfetch\(/.test(profileSource) && !/localStorage/.test(profileSource), '资料页自己不发请求/不用 localStorage');

  const chatSource = fs.readFileSync(path.join(PLUGIN, 'lib', 'mobile-chat.js'), 'utf8');
  ok(chatSource.includes('handleProfile') && chatSource.includes("name === 'profile'"), 'mobile-chat 有 profile 动作');
  ok(chatSource.includes('displayName: summary.displayName'), 'status 行带 displayName');
  ok(chatSource.includes('avatarVersion'), 'status 行带 avatarVersion');
  ok(chatSource.includes('名字必须唯一对应一个角色'), '作品按名字唯一匹配的注释在位');
  ok(chatSource.includes('memory === null') || chatSource.includes('memory = null'), '记忆取不到给 null');
}

if (failures) {
  console.error(`\n❌ test-mobile-profile 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-mobile-profile 通过');
