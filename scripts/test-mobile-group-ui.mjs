#!/usr/bin/env node
/**
 * P59-R17：手机群聊 UI 门禁（群卡 / 群页 / 发送失败重发 / clientId / SSE 去重 / 离线只读 / 缓存上限）。
 *
 * 钉住：
 * 1. index.html 有群页 DOM（顶栏/消息流/输入/发送/状态），无内联脚本/style；
 * 2. rooms.js 群卡：头像叠 2–3 个 + +N、房名、最后一句带说话人、时间、未读点；无群时空态；
 * 3. group.js 群页：角色左侧头像+昵称、主人右侧且不带「我」标签、按 id 去重、失败可重发（同一 clientId）、
 *    离线只读（置灰 +「电脑没开，暂时只能看」）、打开滚到底；
 * 4. app.js：接 group-record、group.list、group.sync(limit 200)、group.send 带 clientId、
 *    群元数据（groupLastSeen/groupCursors/groupRooms）进加密缓存；
 * 5. db.js：群消息 kind='group' / characterId=roomId、每房 300 条淘汰、clearRoom 只清群、
 *    clearCharacter 不误删群。
 *
 * 不连网关、不写 data/；DOM 与 IndexedDB 都用最小替身。
 * 运行：node scripts/test-mobile-group-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFakeIndexedDB } from './lib/fake-idb.mjs';
import { createRoomsPage } from '../plugins/dsh-genzai-sim-agi/mobile/pages/rooms.js';
import { createGroupPage, GROUP_TEXT_MAX } from '../plugins/dsh-genzai-sim-agi/mobile/pages/group.js';
import { createGroupSettingsPage } from '../plugins/dsh-genzai-sim-agi/mobile/pages/group-settings.js';
import * as cache from '../src/mobile/cache-crypto.js';
import * as db from '../plugins/dsh-genzai-sim-agi/mobile/db.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const contains = (text, marker, label) => ok(String(text).includes(marker), label, `缺少 ${marker}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOBILE = path.join(HERE, '..', 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');
const indexHtml = read('index.html');
const app = read('app.js');
const roomsSrc = read('pages/rooms.js');
const groupSrc = read('pages/group.js');
const dbSrc = read('db.js');
const css = read('mobile.css');

// ── 最小 DOM ─────────────────────────────────────────────────────────────
class FakeClassList {
  constructor(node) { this.node = node; }
  _set() { return new Set(String(this.node.className || '').split(/\s+/).filter(Boolean)); }
  _save(set) { this.node.className = [...set].join(' '); }
  add(name) { const s = this._set(); s.add(String(name)); this._save(s); }
  remove(name) { const s = this._set(); s.delete(String(name)); this._save(s); }
  contains(name) { return this._set().has(String(name)); }
  toggle(name, force) {
    const s = this._set();
    const on = force === undefined ? !s.has(String(name)) : force === true;
    if (on) s.add(String(name)); else s.delete(String(name));
    this._save(s);
    return on;
  }
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.className = '';
    this.classList = new FakeClassList(this);
    this._text = '';
    this.disabled = false;
    this.hidden = false;
    this.value = '';
    this.files = [];
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this._parent = null;
  }
  get firstChild() { return this.children[0] || null; }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  setAttribute(name, value) { this.attrs[String(name)] = String(value); if (name === 'id') this.id = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  removeAttribute(name) { delete this.attrs[String(name)]; }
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
  remove() { if (this._parent) this._parent.removeChild(this); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, event = {}) { for (const fn of this.listeners[type] || []) fn({ target: this, preventDefault() {}, ...event }); }
  focus() {}
  select() {}
  querySelector(selector) { return queryAll(this, selector)[0] || null; }
  querySelectorAll(selector) { return queryAll(this, selector); }
}

function queryAll(root, selector) {
  const wanted = String(selector || '').trim();
  const out = [];
  const match = (node) => {
    if (wanted.startsWith('#')) return node.id === wanted.slice(1) || node.attrs.id === wanted.slice(1);
    if (wanted.startsWith('.')) return new Set(String(node.className || '').split(/\s+/).filter(Boolean)).has(wanted.slice(1));
    return node.tagName === wanted.toUpperCase();
  };
  const walk = (node) => {
    for (const child of node.children) {
      if (match(child)) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function makeDoc() {
  const doc = {
    nodes: new Map(),
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const node = new FakeNode('#text');
      node.textContent = String(text ?? '');
      return node;
    },
    getElementById: (id) => doc.nodes.get(String(id)) || null,
    addEventListener() {},
    removeEventListener() {},
  };
  const toast = new FakeNode('div');
  toast.id = 'toast';
  doc.nodes.set('toast', toast);
  return doc;
}

function addNode(doc, id, tag, parent = null, className = '') {
  const node = new FakeNode(tag);
  node.id = id;
  node.className = className;
  if (parent) parent.append(node);
  doc.nodes.set(id, node);
  return node;
}

function makeGroupDom(doc) {
  const root = new FakeNode('section');
  root.id = 'page-group';
  doc.nodes.set('page-group', root);
  addNode(doc, 'group-banner', 'div', root, 'banner').hidden = true;
  addNode(doc, 'group-banner-text', 'span', doc.nodes.get('group-banner'));
  const messages = addNode(doc, 'group-messages', 'div', root, 'messages');
  messages.scrollHeight = 1200;
  messages.clientHeight = 400;
  messages.scrollTop = 800;
  const composer = addNode(doc, 'group-composer', 'div', root, 'composer');
  const input = addNode(doc, 'group-input', 'textarea', composer);
  addNode(doc, 'group-count', 'span', composer);
  const send = addNode(doc, 'group-send', 'button', composer);
  addNode(doc, 'group-composer-status', 'span', composer);
  // P65-R9：群内发图/文件（图片预览、文件预览、功能行）。
  addNode(doc, 'group-image-preview', 'div', composer, 'image-preview').hidden = true;
  addNode(doc, 'group-image-preview-img', 'img', doc.nodes.get('group-image-preview'));
  addNode(doc, 'group-image-preview-name', 'span', doc.nodes.get('group-image-preview'));
  addNode(doc, 'group-image-cancel', 'button', doc.nodes.get('group-image-preview'));
  addNode(doc, 'group-doc-preview', 'div', composer, 'doc-preview').hidden = true;
  addNode(doc, 'group-doc-preview-name', 'span', doc.nodes.get('group-doc-preview'));
  addNode(doc, 'group-doc-cancel', 'button', doc.nodes.get('group-doc-preview'));
  const imageInput = addNode(doc, 'group-image-input', 'input', composer);
  imageInput.files = [];
  const fileInput = addNode(doc, 'group-file-input', 'input', composer);
  fileInput.files = [];
  addNode(doc, 'group-action-file', 'button', composer);
  addNode(doc, 'group-action-voice', 'button', composer);
  addNode(doc, 'group-action-video', 'button', composer);
  const pick = new FakeNode('label');
  pick.className = 'group-image-pick';
  composer.append(pick);
  return { root, messages, input, send, composer, status: doc.nodes.get('group-composer-status') };
}

const delay = (ms = 8) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 1. index / 静态契约 ──────────────────────────────────────────────────
{
  for (const id of [
    'topbar-group', 'group-back', 'group-title', 'group-subtitle', 'group-top-mark', 'page-group',
    'group-banner', 'group-banner-text', 'group-messages', 'group-composer', 'group-input',
    'group-count', 'group-send', 'group-composer-status', 'room-list', 'rooms-count',
    // P65-R9：群内发图/文件与底部功能行。
    'group-image-input', 'group-file-input', 'group-image-preview', 'group-doc-preview',
    'group-action-file', 'group-action-voice', 'group-action-video', 'group-topic',
  ]) {
    ok(indexHtml.includes(`id="${id}"`) || indexHtml.includes(`id="${id}" `), `index 有 #${id}`);
  }
  ok((indexHtml.match(/<script\b/g) || []).length === 3, 'index 仍是 importmap + 启动兜底 + 模块入口三处 script');
  ok(!/\son[a-z]+\s*=/i.test(indexHtml), 'index 无内联事件');
  ok(!/\sstyle\s*=/i.test(indexHtml), 'index 无内联 style');
  ok(!/https?:\/\//i.test(groupSrc + indexHtml), '群页无外部 URL');
  ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(groupSrc), 'group.js 不用 HTML 字符串注入');
  ok(!/\.style\.|setAttribute\(\s*['"]style['"]/.test(groupSrc), 'group.js 不写内联 style');
  ok(!/localStorage|sessionStorage|crypto\.subtle/.test(groupSrc), 'group.js 不用同步存储/crypto.subtle');
  // P65-R10 术语例外（与 test-mobile-ui / test-mobile-security 同一口径）：
  // DECISIONS 的原意是「不做多人入口」；群设置页列的是主人自己的角色（管理），不是多人入口，
  // 所以只允许 pages/group-settings.js 用「群成员」，首页/群页/列表仍然不许出现。
  const groupSettingsSrc = read('pages/group-settings.js');
  ok(!/成员/.test(indexHtml + app + roomsSrc + groupSrc), '群页/首页/列表仍无「成员」字样');
  ok(groupSettingsSrc.includes('群成员'), '群设置页可用「群成员」（唯一例外）');
  ok(!/成员/.test(groupSettingsSrc.replace(/群成员/g, '')), '群设置页除「群成员」外不出现「成员」');
  contains(css, '.group-avatar-stack', 'CSS 有头像叠');
  contains(css, '.group-avatar-stack-item.is-more', 'CSS 有 +N');
  contains(css, '.group-msg-avatar', 'CSS 有群消息头像');
  contains(css, '.page-group', 'CSS 有群页');
  contains(css, '--m-space', '群页沿用 4px 栅格 token');
  // P65-R18-fix7：群头像（换/移除 + 只读路由 + 群页/首页回显）。
  ok(groupSettingsSrc.includes('换群头像') && groupSettingsSrc.includes("run('group.avatar'"), '群设置页可换群头像');
  ok(groupSettingsSrc.includes("run('group.avatar-remove'"), '群设置页可移除群头像');
  contains(app, '/m/group-avatar/', '群页顶栏用群头像');
  // P65-R18-fix13：首页群视图必须把 hasAvatar/avatarVersion 带过去（曾经丢字段 → 首页不更新）。
  ok(app.includes('hasAvatar: room?.hasAvatar === true') && app.includes('avatarVersion: String(room?.avatarVersion'),
    '首页群视图带群头像字段');
  contains(roomsSrc, '/m/group-avatar/', '首页群卡用群头像');
  contains(css, '.gs-hero-img', 'CSS 有群头像图');
}

// ── 2. 群卡（rooms.js）──────────────────────────────────────────────────
function roomsSection() {
  const doc = makeDoc();
  globalThis.document = doc;
  const root = new FakeNode('section');
  const list = addNode(doc, 'room-list', 'div', root, 'room-list');
  addNode(doc, 'rooms-count', 'span', root, 'list-count');
  const opened = [];
  const view = {
    connection: 'online',
    characters: [],
    groups: [
      {
        id: 'room-home', name: '她的家', memberCount: 4, enabledCount: 3,
        members: [
          { id: 'c1', name: '小鲸鱼', avatarUrl: 'blob:1' },
          { id: 'c2', name: '大肥鱼' },
          { id: 'c3', name: '睡着的鱼' },
          { id: 'c4', name: '小鱼' },
        ],
        lastMessage: { id: 'g9', at: '2026-12-09T10:00:00.000Z', role: 'character', name: '大肥鱼', text: '我来了' },
        unread: true,
      },
    ],
  };
  createRoomsPage({ root, onOpen: (room) => opened.push(room), getView: () => view });
  eq(list.children.length, 1, '一个群房一张卡');
  eq(doc.nodes.get('rooms-count').textContent, '1', '混排计数显示 1');
  const card = list.children[0];
  ok(card.className.includes('group-card'), '群卡带 group-card');
  eq(card.querySelectorAll('.group-avatar-stack-item').length, 4, '3 个头像 + +1');
  ok(card.querySelectorAll('.group-avatar-stack-img').length === 1, '有头像的用 img');
  ok(card.textContent.includes('+1'), '第四人显示 +1');
  ok(card.textContent.includes('她的家'), '群卡显示房名');
  ok(card.textContent.includes('大肥鱼：我来了'), '最后一句带说话人');
  eq(card.querySelectorAll('.unread-dot').length, 1, '未读点');
  card.dispatch('click');
  eq(opened.length, 1, '点群卡进群页');
  eq(opened[0].id, 'room-home', '点的是这个群');
  // 无群：列表里没有群卡（只剩占位私聊卡，不再单独留一段空态）。
  view.groups = [];
  createRoomsPage({ root, onOpen: () => {}, getView: () => view });
  eq(list.children.filter((row) => row.className.includes('group-card')).length, 0, '无群时没有群卡');
  ok(list.textContent.includes('ta'), '无群时仍有私聊占位卡');
}

// ── 3. 群页（group.js）──────────────────────────────────────────────────
async function groupSection() {
  const doc = makeDoc();
  globalThis.document = doc;
  const dom = makeGroupDom(doc);
  const sends = [];
  let fail = true;
  const page = createGroupPage({
    root: dom.root,
    makeClientId: () => 'cid-fixed',
    getAvatar: () => '',
    onSend: async ({ text, clientId }) => {
      sends.push({ text, clientId });
      if (fail) throw { code: 'MOBILE_GROUP_SEND', error: '没发出去', hint: '重试一次' };
      return { message: { id: 'g-server', at: '2026-12-09T10:02:00.000Z', roomId: 'room-home', role: 'owner', characterId: '', name: '主人', text, replyTo: '', chainDepth: 0 } };
    },
    onOfflineSend: () => { page.__offline = (page.__offline || 0) + 1; },
  });
  page.open({ id: 'room-home', name: '她的家', memberCount: 2 });
  page.setConnection('online', '');
  page.loadCached([
    { id: 'g1', at: '2026-12-09T09:58:00.000Z', roomId: 'room-home', role: 'character', characterId: 'c1', name: '小鲸鱼', text: '早上好' },
    { id: 'g2', at: '2026-12-09T09:59:00.000Z', roomId: 'room-home', role: 'owner', characterId: '', name: '主人', text: '早' },
  ]);
  eq(page.messages().length, 2, '缓存两条都渲染');
  eq(dom.messages.querySelectorAll('.group-msg').length, 2, '两条消息节点');
  const her = dom.messages.querySelectorAll('.msg-her')[0];
  ok(her.querySelector('.group-msg-avatar') !== null, '角色消息左侧有头像');
  ok(her.textContent.includes('小鲸鱼'), '角色消息有昵称');
  eq(dom.messages.querySelectorAll('.msg-divider').length, 1, '群消息也有时间分段（首条）');
  eq(dom.messages.querySelectorAll('.msg-meta').length, 0, '群气泡不再有 meta 三行小字');
  const owner = dom.messages.querySelectorAll('.msg-owner')[0];
  // P65-R9：主人消息右侧也有 32px 头像（与私聊一致）。
  eq(owner.querySelectorAll('.group-msg-avatar').length, 1, '主人消息右侧有头像');
  eq(owner.querySelectorAll('.msg-name').length, 0, '主人自己不显示「我」标签');
  ok(!owner.textContent.includes('我'), '主人消息无「我」');
  eq(dom.messages.scrollTop, dom.messages.scrollHeight, '打开滚到底');

  // P65-R9：昵称只在同一人连续发言的第一条；隔 5 分钟再出现时刻。
  page.loadCached([
    { id: 'g3', at: '2026-12-09T09:59:30.000Z', roomId: 'room-home', role: 'character', characterId: 'c1', name: '小鲸鱼', text: '再说一句' },
    { id: 'g4', at: '2026-12-09T10:20:00.000Z', roomId: 'room-home', role: 'character', characterId: 'c1', name: '小鲸鱼', text: '过了二十分钟' },
  ]);
  eq(dom.messages.querySelectorAll('.group-msg-name').length, 2, '连续发言只在第一条显示昵称');
  eq(dom.messages.querySelectorAll('.msg-divider').length, 2, '隔 20 分钟再出现时刻');

  // P65-R9：群内图片/文件气泡（只元数据 + 打开按钮）。
  page.addRecord({
    id: 'g5', at: '2026-12-09T10:21:00.000Z', roomId: 'room-home', role: 'owner', characterId: '', name: '主人',
    text: '（图片）', image: { id: 'A'.repeat(22), mime: 'image/png', bytes: 1234 },
  });
  page.addRecord({
    id: 'g6', at: '2026-12-09T10:22:00.000Z', roomId: 'room-home', role: 'owner', characterId: '', name: '主人',
    text: '（文件：说明.pdf）', file: { id: 'B'.repeat(22), mime: 'application/pdf', bytes: 2048, name: '说明.pdf' },
  });
  ok(dom.messages.querySelectorAll('.msg-image-placeholder').length >= 1, '群图片气泡有占位（按 id 取回）');
  eq(dom.messages.querySelectorAll('.msg-file').length, 1, '群文件气泡');
  ok(dom.messages.textContent.includes('说明.pdf'), '群文件气泡显示文件名');
  ok(!dom.messages.textContent.includes('uploads') && !dom.messages.textContent.includes('D:'), '群气泡不含宿主路径');

  // 发送失败 → 失败态；重试沿用同一 clientId。
  dom.input.value = '晚上好';
  dom.send.dispatch('click');
  await delay();
  const failed = page.messages().find((item) => item.status === 'failed');
  ok(Boolean(failed), '失败态留在消息流');
  ok(dom.messages.textContent.includes('发送失败'), '失败可读文案');
  eq(sends.length, 1, '失败只请求一次');
  const retry = dom.messages.querySelectorAll('button').find((btn) => btn.textContent === '重试');
  ok(Boolean(retry), '有「重试」按钮');
  fail = false;
  retry.dispatch('click');
  await delay();
  eq(sends.length, 2, '重试再请求一次');
  eq(sends[1].clientId, sends[0].clientId, '重试沿用同一 clientId（服务端幂等）');
  ok(page.messages().some((item) => item.id === 'g-server'), '成功后替换成服务端记录');
  ok(!page.messages().some((item) => String(item.id).startsWith('local:')), '本地占位已清掉');

  // SSE 按 id 去重。
  const before = page.messages().length;
  page.addRecord({ id: 'g-server', at: '2026-12-09T10:02:00.000Z', role: 'owner', text: '晚上好' });
  page.addRecord({ id: 'g-server', at: '2026-12-09T10:02:00.000Z', role: 'owner', text: '晚上好' });
  eq(page.messages().length, before, '同 id 不重复上屏');

  // 离线只读。
  page.setReadOnly(true, '电脑没开，暂时只能看');
  eq(dom.input.disabled, true, '离线：输入置灰');
  eq(dom.send.disabled, true, '离线：发送置灰');
  ok(dom.composer.classList.contains('is-readonly'), '离线：输入岛 is-readonly');
  eq(dom.status.textContent, '电脑没开，暂时只能看', '离线：底部写明确文案');
  dom.input.value = '离线还想发';
  dom.send.dispatch('click');
  await delay();
  eq(page.__offline, 1, '离线点发送只给提示');
  eq(sends.length, 2, '离线不发请求');
  page.setReadOnly(false);
  eq(dom.input.disabled, false, '连上：输入恢复');
  eq(dom.status.hidden, true, '连上：离线文案隐藏');

  // 空群提示。
  page.reset();
  eq(dom.messages.textContent.includes('还没有群消息'), true, '空群有空态');
  eq(GROUP_TEXT_MAX, 4000, '群正文上限 4000');
}

// ── 4. db.js：群缓存（kind / 300 条 / clearRoom）─────────────────────────
async function cacheSection() {
  db.resetForTests();
  const fake = createFakeIndexedDB();
  globalThis.indexedDB = fake.indexedDB;
  db.configureCacheCrypto(cache);
  await db.saveDevice({ deviceId: 'dev-group', seed: new Uint8Array(32).fill(7), serverEd25519Pub: new Uint8Array(32) });
  eq(db.GROUP_MESSAGE_LIMIT_PER_ROOM, 300, '每房 300 条上限');
  await db.saveMessage({ id: 'm1', characterId: 'char-a', role: 'owner', at: '2026-12-09T10:00:00.000Z', text: '私聊' });
  ok(await db.saveMessage({ id: 'g1', characterId: 'room-home', kind: 'group', role: 'owner', at: '2026-12-09T10:00:00.000Z', name: '主人', text: '群聊' }), '群消息写入');
  const groupRows = await db.loadMessages({ characterId: 'room-home', kind: 'group' });
  eq(groupRows.length, 1, '群消息可读');
  eq(groupRows[0].kind, 'group', 'kind 保留');
  eq(groupRows[0].name, '主人', '说话人保留');
  eq((await db.loadMessages({ characterId: 'room-home', kind: 'private' })).length, 0, 'kind 过滤私聊');
  eq((await db.loadMessages({ characterId: 'char-a' })).length, 1, '私聊不受影响');

  // 超 300 条滚动淘汰最旧。
  const rows = [];
  for (let i = 0; i < 320; i += 1) {
    rows.push({
      id: `gb-${i}`, characterId: 'room-home', kind: 'group', role: 'character', characterIdOwner: 'c1',
      name: '小鲸鱼', at: new Date(Date.UTC(2026, 11, 9, 10, 0, i)).toISOString(), text: `第 ${i} 条`,
    });
  }
  await db.saveMessages(rows);
  const kept = await db.loadMessages({ characterId: 'room-home', kind: 'group', limit: 1000 });
  eq(kept.length, 300, '每房只留最近 300 条');
  ok(kept.some((row) => row.text === '第 319 条'), '保留最新一条');
  ok(!kept.some((row) => row.text === '第 0 条'), '淘汰最旧一条');

  // clearCharacter 不误删群；clearRoom 只清群。
  await db.saveMeta('groupLastSeen', { 'room-home': 'gb-319' });
  await db.clearCharacter('char-a');
  eq((await db.loadMessages({ characterId: 'room-home', kind: 'group', limit: 1000 })).length, 300, 'clearCharacter 不删群');
  const cleared = await db.clearRoom('room-home');
  eq(cleared.ok, true, 'clearRoom 成功');
  eq((await db.loadMessages({ characterId: 'room-home', kind: 'group' })).length, 0, 'clearRoom 清掉群消息');
  eq((await db.loadMessages({ characterId: 'char-a' })).length, 0, '私聊仍按 clearCharacter 清过');
}

// ── 5. app.js 静态契约 ──────────────────────────────────────────────────
function staticSection() {
  contains(app, "action: 'group.list'", 'app.js 调 group.list');
  contains(app, "action: 'group.sync'", 'app.js 调 group.sync');
  contains(app, 'limit: 200', 'group.sync 拉最近 200 条');
  contains(app, "action: 'group.send'", 'app.js 调 group.send');
  contains(app, 'clientId', 'group.send 带 clientId');
  contains(app, 'group-record', 'app.js 接 group-record');
  contains(app, 'handleGroupRecord', '群记录单独处理');
  contains(app, 'db.loadMessages({ characterId: id, limit: 300, kind: \'group\' })', '群缓存按 kind 读 300');
  contains(app, "db.saveMeta('groupLastSeen'", '群已读存 meta');
  contains(app, 'db.saveMetaEncrypted(\'groupRooms\'', '群名册加密缓存');
  contains(app, 'group.sync 拉最近 200 条'.replace('group.sync 拉最近 200 条', 'void syncGroup'), '打开群后同步');
  contains(app, '电脑没开，暂时只能看', '群页离线只读文案');
  contains(app, 'openGroup', '有打开群页');
  contains(app, 'closeGroup', '有返回群列表');
  contains(roomsSrc, 'groupPreview', 'rooms.js 最后一句拼说话人');
  contains(roomsSrc, 'group-avatar-stack', 'rooms.js 头像叠');
  contains(dbSrc, 'GROUP_MESSAGE_LIMIT_PER_ROOM', 'db.js 有群上限常量');
  contains(dbSrc, 'clearRoom', 'db.js 有 clearRoom');
}

// ── 4.1 P65-R10：群设置页（11 块 / 邀请移除 / 公告 / 搜索高亮 / 解散强确认）──
async function settingsSection() {
  const doc = makeDoc();
  globalThis.document = doc;
  const root = new FakeNode('section');
  let room = {
    id: 'room-test', name: '测试群', memberCount: 2,
    members: [
      { id: 'char-a', name: '小A', enabled: true, away: false },
      { id: 'char-b', name: '小B', enabled: false, away: true },
    ],
    settings: { maxRepliesPerMinute: 6, maxPerHour: 60, cooldownMs: 8000, allowCharacterToCharacter: true },
    topic: { text: '今晚看什么', by: '主人', mentioned: [] },
    remark: '', myAlias: '',
  };
  const actions = [];
  const locals = [];
  const removed = [];
  let notices = 0;
  const page = createGroupSettingsPage({
    root,
    getRoom: () => room,
    getCharacters: () => [{ id: 'char-a', name: '小A' }, { id: 'char-c', name: '小C' }],
    getLocal: () => ({ groupMute: false, groupSound: true }),
    getMediaCounts: () => ({ image: 2, file: 1 }),
    onAction: async (action, payload) => {
      actions.push({ action, payload });
      if (action === 'group.search') {
        return {
          action: 'group.search', roomId: room.id, keyword: payload.keyword, count: 1,
          messages: [{ id: 'gm-1', at: '2026-12-09T10:00:00.000Z', role: 'owner', name: '主人', text: '今晚看什么番' }],
        };
      }
      if (action === 'group.remove') return { action: 'group.result', roomId: room.id, removed: true };
      return { action: 'group.result', room: { ...room, name: payload.name || room.name, remark: payload.value || room.remark, myAlias: payload.value || room.myAlias } };
    },
    onLocal: (patch) => { locals.push(patch); },
    onChanged: (next) => { room = { ...room, ...next }; },
    onOpenChat: () => {},
    onNotice: () => { notices += 1; },
    onRemoved: (id) => { removed.push(id); },
  });
  const byId = (id) => root.querySelectorAll(`#${id}`)[0] || null;
  const rendered = page.render();
  eq(rendered.id, 'room-test', '群设置页 render 返回房间');
  const text = root.textContent;
  for (const marker of ['群成员', '群名称', '备注', '群公告', '群管理', '群应用', '查找聊天记录',
    '信息设置', '我在本群昵称', '解散群聊', '群文件', '群相册', '精华消息']) {
    ok(text.includes(marker), `群设置页有「${marker}」`);
  }
  ok(root.querySelectorAll('.card').length >= 8, '群设置页多块卡片');
  ok(text.includes('小C'), '名册里没进群的角色可邀请');
  const invite = root.querySelectorAll('.gs-invite')[0];
  invite.dispatch('click');
  await delay();
  ok(actions.some((item) => item.action === 'group.members' && Array.isArray(item.payload.add) && item.payload.add.includes('char-c')), '邀请走 group.members');
  const removeBtn = root.querySelectorAll('button').find((btn) => btn.textContent === '移出');
  removeBtn.dispatch('click');
  await delay();
  ok(actions.some((item) => item.action === 'group.members' && Array.isArray(item.payload.remove) && item.payload.remove.includes('char-a')), '移出走 group.members');

  byId('gs-topic-input').value = '新公告';
  byId('gs-topic-save').dispatch('click');
  await delay();
  ok(actions.some((item) => item.action === 'group.topic' && item.payload.text === '新公告'), '公告设置走 group.topic');
  byId('gs-topic-clear').dispatch('click');
  await delay();
  ok(actions.some((item) => item.action === 'group.topic' && item.payload.text === ''), '公告清空走 group.topic');

  byId('gs-room-alias').value = '阿主';
  byId('gs-room-alias-save').dispatch('click');
  await delay();
  ok(actions.some((item) => item.action === 'group.alias' && item.payload.value === '阿主'), '昵称走 group.alias');
  byId('gs-room-remark').value = '周末看番';
  byId('gs-room-remark-save').dispatch('click');
  await delay();
  ok(actions.some((item) => item.action === 'group.remark' && item.payload.value === '周末看番'), '备注走 group.remark');

  byId('gs-search-input').value = '看什么';
  byId('gs-search-go').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 15));
  ok(actions.some((item) => item.action === 'group.search'), '搜索走 group.search');
  ok(root.querySelectorAll('mark').length >= 1, '搜索结果有关键字高亮');
  ok(!root.textContent.includes('uploads'), '搜索结果显示不含路径');

  const nameInput = byId('gs-remove-name');
  const removeGo = byId('gs-remove-go');
  nameInput.value = '不对的名字';
  removeGo.dispatch('click');
  await delay();
  eq(actions.some((item) => item.action === 'group.remove'), false, '解散：群名不一致不发请求');
  byId('gs-remove-name').value = '测试群';
  byId('gs-remove-go').dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 15));
  ok(actions.some((item) => item.action === 'group.remove' && item.payload.confirm === true), '解散带强确认');
  ok(removed.includes('room-test'), '解散成功回调 onRemoved');

  const switches = root.querySelectorAll('.cmp-switch');
  ok(switches.length >= 2, '信息设置有两个开关');
  const mute = switches.find((node) => node.getAttribute('data-switch') === 'group-mute');
  ok(Boolean(mute), '有免打扰开关');
  mute.dispatch('click');
  ok(locals.some((patch) => patch.groupMute === true), '免打扰只写本机');
  ok(notices >= 1, '保存后有回执');
}

try {
  roomsSection();
  await groupSection();
  await settingsSection();
  await cacheSection();
  staticSection();
  console.log(`✓ test-mobile-group-ui（${passed} 断言）`);
} catch (error) {
  console.error(error);
  process.exit(1);
}
