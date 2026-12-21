// P59-R5：手机 QQ 化角色列表（mobile/rooms.js）。
//
// 覆盖：每行头像/昵称(对外昵称优先)/签名/最后一句/时间/未读点/在线点、点头像进资料页且不进私聊
// （stopPropagation）、点整行进私聊、没头像回退首字色块、头像地址带版本号、禁用角色「还没开机」、
// 群入口保留占位、空视图兜底、只用 textContent（无 innerHTML/fetch/localStorage）。
// 用最小 DOM 替身离线跑，不写 data/、不连网关。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(HERE, '..');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

// ── 最小 DOM 替身（rooms.js 只用 createElement/append/querySelector/addEventListener）──
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.className = '';
    this._text = '';
    this._parent = null;
  }
  get firstChild() { return this.children[0] || null; }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  setAttribute(name, value) {
    this.attrs[String(name)] = String(value);
    if (name === 'id') this.id = String(value);
  }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  append(...nodes) {
    for (const node of nodes) {
      if (node === null || node === undefined) continue;
      this.children.push(node);
      if (node instanceof FakeNode) node._parent = this;
    }
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    return node;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  querySelector(selector) {
    const wanted = String(selector || '');
    const match = (node) => {
      if (wanted.startsWith('#') && node.attrs.id === wanted.slice(1)) return true;
      if (wanted.startsWith('.') && String(node.className).split(/\s+/).includes(wanted.slice(1))) return true;
      return false;
    };
    const walk = (node) => {
      for (const child of node.children) {
        if (match(child)) return child;
        const hit = walk(child);
        if (hit) return hit;
      }
      return null;
    };
    return walk(this);
  }
  querySelectorAll(selector) {
    const wanted = String(selector || '');
    const out = [];
    const match = (node) => {
      if (wanted.startsWith('.') && String(node.className).split(/\s+/).includes(wanted.slice(1))) return true;
      return false;
    };
    const walk = (node) => {
      for (const child of node.children) {
        if (match(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  find(predicate) {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const hit = child.find?.(predicate);
      if (hit) return hit;
    }
    return null;
  }
  findAll(predicate, out = []) {
    for (const child of this.children) {
      if (predicate(child)) out.push(child);
      child.findAll?.(predicate, out);
    }
    return out;
  }
  fire(type, event = {}) {
    for (const fn of this.listeners[type] || []) fn(event);
  }
}

globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { createRoomsPage, roomDisplayName, roomInitialOf } = await import(
  pathToFileURL(path.join(PLUGIN, 'mobile', 'pages', 'rooms.js')).href
);

function makeRoot() {
  const root = new FakeNode('section');
  for (const id of ['room-list', 'rooms-count']) {
    const node = new FakeNode('div');
    node.setAttribute('id', id);
    root.append(node);
  }
  return root;
}

function baseView(overrides = {}) {
  return {
    characters: [
      {
        id: 'char-a', name: '小鲸鱼', displayName: '鲸鱼酱', signature: '今天也在认真听你说话。',
        hasAvatar: true, avatarVersion: 'abc123def456', enabled: true, isForeground: true,
        lastMessage: { id: 'm2', at: new Date().toISOString(), role: 'assistant', text: '我在呢。' },
      },
      {
        id: 'char-b', name: '大肥鱼', displayName: '', signature: '',
        hasAvatar: false, avatarVersion: '', enabled: true, isForeground: false,
        lastMessage: { id: 'm1', at: '2026-12-07T10:00:00.000Z', role: 'assistant', text: '嗯。' },
      },
      {
        id: 'char-c', name: '睡着的鱼', displayName: '躺平鱼', signature: '充电中',
        hasAvatar: false, avatarVersion: '', enabled: false, isForeground: false, lastMessage: null,
      },
    ],
    activeCharacterId: 'char-a',
    characterName: '小鲸鱼',
    lastMessage: { id: 'm2', at: new Date().toISOString(), role: 'assistant', text: '我在呢。' },
    unread: 3,
    connection: 'online',
    main: { running: true },
    ...overrides,
  };
}

function rows(root) {
  const list = root.querySelector('#room-list');
  return list.children;
}

// ── 纯函数 ────────────────────────────────────────────────────────────────
{
  ok(roomDisplayName({ displayName: '对外名', name: '本名' }) === '对外名', '对外昵称优先');
  ok(roomDisplayName({ displayName: '  ', name: '本名' }) === '本名', '对外昵称为空回退角色名');
  ok(roomDisplayName({}) === 'ta', '什么都没有时显示「ta」');
  ok(roomInitialOf({ name: '小鲸鱼' }) === '小', '首字色块取第一个字');
  ok(roomInitialOf({ displayName: '鲸鱼酱', name: '小鲸鱼' }) === '鲸', '首字色块用对外昵称');
  ok(roomInitialOf({ name: '' }) === 't', '空名字回退「ta」的首字（不会显示问号）');
}

// ── 列表渲染 ───────────────────────────────────────────────────────────────
{
  const root = makeRoot();
  const opened = [];
  const profiled = [];
  const page = createRoomsPage({
    root,
    onOpen: (room) => opened.push(room.id),
    onOpenProfile: (room) => profiled.push(room.id),
    getView: () => baseView(),
  });

  const list = rows(root);
  ok(list.length === 3, `每个角色一行（${list.length}）`);
  ok(root.querySelector('#rooms-count').textContent === '3', '列表计数 = 角色数');
  const first = list[0];
  ok(first.className.includes('room-card'), '一行是 .room-card');
  ok(first.querySelector('.room-avatar-btn'), '头像有自己的按钮（点头像开资料）');
  const img = first.querySelector('.room-avatar');
  ok(img && img.tagName === 'IMG', '有头像时渲染 <img>');
  ok(img && String(img.getAttribute('src')).includes('/m/avatar/char-a'), '头像地址指向 /m/avatar/<id>');
  ok(img && String(img.getAttribute('src')).includes('?v=abc123def456'), '头像地址带 avatarVersion（换图不吃旧缓存）');
  ok(first.textContent.includes('鲸鱼酱'), '列表显示对外昵称');
  ok(!first.textContent.includes('小鲸鱼'), '有对外昵称时不再把头显示成角色名');
  ok(first.textContent.includes('今天也在认真听你说话。'), '列表显示签名');
  ok(first.textContent.includes('我在呢。'), '列表显示最后一句');
  ok(first.querySelector('.presence-dot').className.includes('is-on'), '在线角色有在线点');
  ok(first.querySelector('.unread-dot'), '当前房间有未读时显示未读点');

  const second = list[1];
  const fallback = second.querySelector('.room-avatar');
  ok(fallback && fallback.tagName === 'SPAN', '没头像时不是 <img>');
  ok(fallback && fallback.textContent === '大', '没头像时用名字首字色块');
  ok(fallback && fallback.className.includes('room-avatar-fallback'), '首字色块有专用 class');
  ok(!second.textContent.includes('今天也在'), '第二个角色不串别人的签名');
  ok(second.querySelector('.presence-dot').className.includes('is-on'), '已启用角色在连接在线时显示在线点');
  ok(second.querySelector('.presence-dot') !== null, '每行都有在线点');

  const third = list[2];
  ok(third.textContent.includes('还没开机'), '未启用角色写「还没开机」');
  ok(third.getAttribute('aria-disabled') === 'true', '未启用角色标记 aria-disabled');
  ok(third.querySelector('.presence-dot').getAttribute('aria-label') === '还没开机', '未启用角色的在线点提示「还没开机」');
  ok(third.textContent.includes('躺平鱼'), '未启用角色也显示对外昵称');

  // 点头像：进资料、不进私聊（stopPropagation）。
  const avatarBtn = first.querySelector('.room-avatar-btn');
  let stopped = false;
  const fakeEvent = { preventDefault() {}, stopPropagation() { stopped = true; } };
  avatarBtn.fire('click', fakeEvent);
  ok(profiled.length === 1 && profiled[0] === 'char-a', '点头像触发资料页（角色 id 正确）');
  ok(opened.length === 0, '点头像不进私聊（事件被阻止冒泡）');
  ok(stopped === true, '头像点击调用了 stopPropagation');

  // 点整行：进私聊。
  first.fire('click');
  ok(opened.length === 1 && opened[0] === 'char-a', '点整行进私聊（同一角色）');
  ok(profiled.length === 1, '点整行不进资料页');

  // 重新渲染（status 刷新）后仍是 3 行、不重复。
  page.render();
  ok(rows(root).length === 3, '重复 render 不会重复追加行');
}

// ── P65-R4：混排列表 / 群卡 / 空视图 / 长按 ─────────────────────────────────
{
  const root = makeRoot();
  createRoomsPage({ root, onOpen: () => {}, onOpenProfile: () => {}, getView: () => baseView() });
  const list = rows(root);
  ok(list.some((card) => card.className.includes('group-card')) === false, '没有群时不显示群卡');
  ok(list.length === 3, '没有群时只有私聊卡（不再分两段）');
}
{
  const root = makeRoot();
  createRoomsPage({
    root, onOpen: () => {}, onOpenProfile: () => {},
    getView: () => ({ characters: [], rooms: [], characterName: '她', connection: 'offline' }),
  });
  const list = rows(root);
  ok(list.length === 1, '没有名册时保留一张占位卡');
  ok(list[0].textContent.includes('她'), '占位卡名字是「她」');
  ok(root.querySelector('#rooms-count').textContent === '1', '占位时计数 1');
}
{
  const root = makeRoot();
  createRoomsPage({
    root, onOpen: () => {}, onOpenProfile: () => {},
    getView: () => baseView({ characters: null, rooms: [{ kind: 'group', id: 'g1', name: '她的家', note: '群里还没接' }] }),
  });
  const list = rows(root);
  ok(list.length === 1 && list[0].textContent.includes('她的家'), '服务端给群房间时按群卡渲染');
  ok(list[0].className.includes('group-card'), '群卡带 group-card');
  ok(list[0].getAttribute('data-kind') === 'group', '群卡 data-kind=group');
  ok(list[0].getAttribute('data-room-key') === 'g:g1', '群卡 key 是 g:<roomId>');
}
{
  // 私聊 + 群聊真正混在一个列表里，按最后活动时间倒序。
  const root = makeRoot();
  createRoomsPage({
    root, onOpen: () => {}, onOpenProfile: () => {},
    getView: () => baseView({
      characters: [{
        id: 'char-a', name: '小鲸鱼', displayName: '鲸鱼酱', signature: '', hasAvatar: false, enabled: true,
        lastMessage: { id: 'm1', at: '2026-12-01T10:00:00.000Z', role: 'assistant', text: '早' },
      }],
      groups: [{
        kind: 'group', id: 'g1', name: '她的家', members: [], memberCount: 2, available: true,
        lastMessage: { id: 'g9', at: '2026-12-09T10:00:00.000Z', role: 'character', name: '大肥鱼', text: '我来了' },
      }],
    }),
  });
  const list = rows(root);
  ok(list.length === 2, '私聊 + 群聊合成一个列表（两张卡）');
  ok(list[0].className.includes('group-card'), '最近活动的群排在最前');
  ok(list[1].getAttribute('data-kind') === 'private', '私聊排在后面');
  ok(root.querySelector('#rooms-count').textContent === '2', '计数是混排总数');
}

// ── P65-R4：长按 500ms 进排序、不触发点开；拖动/抬起取消 ────────────────────
{
  const root = makeRoot();
  const opened = [];
  const longPressed = [];
  createRoomsPage({
    root,
    onOpen: (room) => opened.push(room.id),
    onOpenProfile: () => {},
    onLongPress: (room) => longPressed.push(room.id),
    getView: () => baseView(),
  });
  const first = rows(root)[0];
  first.fire('pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  await new Promise((resolve) => setTimeout(resolve, 540));
  ok(longPressed.length === 1 && longPressed[0] === 'char-a', '长按 500ms 触发排序');
  first.fire('click');
  ok(opened.length === 0, '长按之后的那次 click 不点开聊天');
  // 抬起前移动超过阈值 → 取消长按（列表还能正常滚动）。
  const second = rows(root)[1];
  second.fire('pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 2 });
  second.fire('pointermove', { clientX: 40, clientY: 10 });
  await new Promise((resolve) => setTimeout(resolve, 540));
  ok(longPressed.length === 1, '移动超过阈值不触发长按');
  // 抬起取消（按一下就松开也不会进排序）。
  const third = rows(root)[2];
  third.fire('pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 3 });
  third.fire('pointerup');
  await new Promise((resolve) => setTimeout(resolve, 540));
  ok(longPressed.length === 1, '提前抬手不触发长按');
}

// ── 离线 / 未读 / 时间 ─────────────────────────────────────────────────────
{
  const root = makeRoot();
  createRoomsPage({
    root, onOpen: () => {}, onOpenProfile: () => {},
    getView: () => baseView({
      connection: 'offline',
      unread: 0,
      activeCharacterId: 'x',
      lastMessage: null,
      characters: [{
        id: 'x', name: '小鱼', displayName: '', signature: '', hasAvatar: false,
        enabled: true, lastMessage: null,
      }],
    }),
  });
  const first = rows(root)[0];
  ok(!first.querySelector('.presence-dot').className.includes('is-on'), '离线时没有在线点');
  ok(!first.querySelector('.unread-dot'), '没有未读时不显示未读点');
  ok(first.textContent.includes('电脑没开；显示的是上次的'), '离线时预览写「电脑没开；显示的是上次的」');
}
{
  const root = makeRoot();
  createRoomsPage({
    root, onOpen: () => {}, onOpenProfile: () => {},
    getView: () => baseView({ characters: [{
      id: 'x', name: '小鱼', displayName: '', signature: '', hasAvatar: false,
      enabled: true, lastMessage: null,
    }] }),
  });
  const row = rows(root)[0];
  ok(row.textContent.includes('等你说第一句'), '在线但没聊过时给一句引导');
  ok(!row.querySelector('.room-signature'), '没有签名时不渲染空签名行');
  ok(row.querySelector('.room-time').textContent === '', '没有最后一句时时间留空');
}

// ── 静态卫生 ───────────────────────────────────────────────────────────────
{
  const source = fs.readFileSync(path.join(PLUGIN, 'mobile', 'pages', 'rooms.js'), 'utf8');
  ok(source.includes('stopPropagation()'), '源码显式 stopPropagation（点头像不进私聊）');
  ok(source.includes('onOpenProfile'), '源码暴露 onOpenProfile');
  ok(!/\.innerHTML\s*=/.test(source), '不写 innerHTML（用户内容只用 textContent）');
  ok(!/\bfetch\(/.test(source) && !/localStorage/.test(source), '列表不发请求、不用 localStorage');
  ok(source.includes("from '../ui.js'"), '复用现有 ui.js 工具');
  ok(source.includes('roomInitialOf'), '首字色块逻辑在列表模块里（可单测）');
}

if (failures) {
  console.error(`\n❌ test-mobile-rooms-qq 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-mobile-rooms-qq 通过');
