#!/usr/bin/env node
/**
 * P59-R7：手机端离线只读。
 *
 * 钉住：
 * 1. 聊天页离线态：输入框/发送/选图置灰、底部写「电脑没开，暂时只能看」；
 *    点发送只回调（明确 toast）不发请求；连上后恢复；
 * 2. 列表离线仍按缓存名册渲染（不靠服务端），行内写「电脑没开；显示的是上次的」；
 * 3. 重连纯逻辑：每个角色用自己的游标增量、同 id 去重、按时间稳定排序、未读判定；
 * 4. IndexedDB：头像加密缓存可读、坏记录跳过（不炸整库）；
 * 5. 静态门禁：app/index/css 里有离线提示、只读文案、共享 cache-crypto、加密名册。
 *
 * 不连网关、不写 data/；DOM 与 IndexedDB 都用最小替身。
 * 运行：node scripts/test-mobile-offline.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFakeIndexedDB } from './lib/fake-idb.mjs';
import { createChatPage } from '../plugins/dsh-genzai-sim-agi/mobile/pages/chat.js';
import { createRoomsPage } from '../plugins/dsh-genzai-sim-agi/mobile/pages/rooms.js';
import { applyStatusRows, charactersToSync, mergeRecords, planSync, shouldMarkUnread } from '../plugins/dsh-genzai-sim-agi/mobile/sync-plan.js';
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
const PLUGIN = path.join(HERE, '..', 'plugins', 'dsh-genzai-sim-agi');
const MOBILE = path.join(PLUGIN, 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');
const app = read('app.js');
const chatSrc = read('pages/chat.js');
const roomsSrc = read('pages/rooms.js');
const detailSrc = read('pages/detail.js');
const indexHtml = read('index.html');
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
  setAttribute(name, value) {
    this.attrs[String(name)] = String(value);
    if (name === 'id') this.id = String(value);
  }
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

function attrMatch(node, name, value) {
  return node.attrs[name] === value || (name === 'id' && node.id === value);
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

function makeChatDom() {
  const doc = { nodes: new Map(), createElement: (tag) => new FakeNode(tag), getElementById: (id) => doc.nodes.get(String(id)) || null, addEventListener() {} };
  const root = new FakeNode('section');
  root.id = 'page-chat';
  doc.nodes.set('page-chat', root);
  const composer = new FakeNode('div');
  composer.className = 'composer';
  root.append(composer);
  const add = (id, tag, parent = root, className = '') => {
    const node = new FakeNode(tag);
    node.id = id;
    node.className = className;
    if (parent) parent.append(node);
    doc.nodes.set(id, node);
    return node;
  };
  const messages = add('messages', 'div', root, 'messages');
  messages.scrollHeight = 1000;
  messages.clientHeight = 300;
  messages.scrollTop = 700;
  add('chat-banner', 'div', root, 'banner');
  add('chat-banner-text', 'span', doc.nodes.get('chat-banner'));
  add('chat-banner-action', 'button', doc.nodes.get('chat-banner'));
  // P65-R7：状态小字跟在名字后面；底部功能行 + 文件选择 + 长按菜单（本轮新增）。
  add('chat-presence', 'span', root, 'topbar-status');
  add('doc-preview', 'div', root, 'doc-preview').hidden = true;
  add('doc-preview-name', 'span', doc.nodes.get('doc-preview'));
  add('doc-cancel', 'button', doc.nodes.get('doc-preview'));
  const fileInput = add('file-input', 'input', composer);
  fileInput.files = [];
  add('action-file', 'button', composer);
  add('action-voice', 'button', composer);
  add('action-video', 'button', composer);
  add('msg-menu', 'div', root, 'overlay').hidden = true;
  add('msg-menu-copy', 'button', doc.nodes.get('msg-menu'));
  add('msg-menu-favorite', 'button', doc.nodes.get('msg-menu'));
  add('msg-menu-delete', 'button', doc.nodes.get('msg-menu'));
  add('msg-menu-cancel', 'button', doc.nodes.get('msg-menu'));
  add('msg-menu-backdrop', 'div', doc.nodes.get('msg-menu'));
  const input = add('composer-input', 'textarea', composer);
  add('composer-count', 'span', composer);
  const send = add('send-btn', 'button', composer);
  const imageInput = add('image-input', 'input', composer);
  imageInput.files = [];
  add('composer-status', 'span', composer);
  add('image-preview', 'div', composer);
  add('image-preview-img', 'img', doc.nodes.get('image-preview'));
  add('image-preview-name', 'span', doc.nodes.get('image-preview'));
  add('image-cancel', 'button', doc.nodes.get('image-preview'));
  const pick = new FakeNode('label');
  pick.className = 'image-pick';
  composer.append(pick);
  doc.nodes.set('toast', new FakeNode('div'));
  return { doc, root, input, send, imageInput, composer, messages, status: doc.nodes.get('composer-status') };
}

// ── 1. 聊天页离线只读 ────────────────────────────────────────────────────
async function chatSection() {
  const dom = makeChatDom();
  globalThis.document = dom.doc;
  let offlineCalls = 0;
  const sent = [];
  const chat = createChatPage({
    root: dom.root,
    onSend: async (payload) => { sent.push(payload); return { message: { id: 'rec-1', role: 'owner', at: new Date().toISOString(), text: payload.text } }; },
    makeClientId: () => 'cid-1',
    getDevice: () => ({ deviceId: 'dev-1' }),
    onOfflineSend: () => { offlineCalls += 1; },
  });
  chat.loadCached([
    { id: 'rec-old', role: 'assistant', at: '2026-12-08T11:00:00.000Z', text: '上次她说的' },
  ]);
  eq(chat.messages().length, 1, '离线仍能显示缓存消息');
  // P63-R1：SSE 实时记录与周期 sync 同时到达时，同 id 只上屏一次。
  chat.addRecord({ id: 'rec-old', role: 'assistant', at: '2026-12-08T11:00:00.000Z', text: '同一条又到一次' });
  eq(chat.messages().length, 1, '同一 id 只上屏一次（addRecord 幂等）');
  chat.loadCached([{ id: 'rec-old', role: 'assistant', at: '2026-12-08T11:00:00.000Z', text: '缓存重复行' }]);
  eq(chat.messages().length, 1, '同一 id 只上屏一次（缓存不重复插入）');

  chat.setConnection('offline', '连接中断，稍后重连…');
  chat.setReadOnly(true, '电脑没开，暂时只能看');
  eq(dom.input.disabled, true, '离线：输入框置灰');
  eq(dom.send.disabled, true, '离线：发送按钮置灰');
  eq(dom.imageInput.disabled, true, '离线：选图置灰');
  ok(dom.composer.classList.contains('is-readonly'), '离线：输入岛带 is-readonly');
  eq(dom.status.textContent, '电脑没开，暂时只能看', '离线：底部写明确文案');
  eq(dom.status.hidden, false, '离线：文案可见');
  eq(chat.isReadOnly(), true, '离线：isReadOnly=true');

  dom.input.value = '想说一句';
  chat.submit();
  eq(offlineCalls, 1, '离线点发送：给明确提示一次');
  eq(sent.length, 0, '离线点发送：不发请求');

  chat.setReadOnly(false);
  eq(dom.input.disabled, false, '连上：输入框恢复');
  eq(dom.send.disabled, false, '连上：发送恢复');
  eq(dom.imageInput.disabled, false, '连上：选图恢复');
  ok(!dom.composer.classList.contains('is-readonly'), '连上：去掉 is-readonly');
  eq(dom.status.hidden, true, '连上：离线文案隐藏');

  dom.input.value = '现在可以发';
  chat.submit();
  await new Promise((resolve) => setTimeout(resolve, 10));
  eq(sent.length, 1, '连上后发送：发请求一次');
  eq(sent[0].text, '现在可以发', '连上后发送：正文一致');

  // 上翻历史时重绘不跳回底部；在底部时跟随。
  chat.loadCached([
    { id: 'r2', role: 'assistant', at: '2026-12-08T11:01:00.000Z', text: '二' },
    { id: 'r3', role: 'assistant', at: '2026-12-08T11:02:00.000Z', text: '三' },
  ]);
  dom.messages.scrollTop = 120;
  chat.render();
  eq(dom.messages.scrollTop, 120, '上翻历史：重绘不跳到底部');
  dom.messages.scrollHeight = 2000;
  dom.messages.scrollTop = 1700;
  chat.render();
  eq(dom.messages.scrollTop, 2000, '本来在底部：重绘继续跟随');

  // ── P65-R7：气泡不再带「她/我 + 控制台/手机 + 时刻」三行小字 ─────────────
  chat.reset();
  chat.loadCached([
    { id: 'r10', role: 'assistant', at: '2026-12-12T09:00:00.000Z', text: '第一句', characterId: 'char-a' },
    { id: 'r11', role: 'owner', at: '2026-12-12T09:02:00.000Z', text: '第二句', characterId: 'char-a' },
  ]);
  eq(dom.messages.querySelectorAll('.msg-meta').length, 0, '气泡里没有 meta 三行小字');
  eq(dom.messages.querySelectorAll('.msg-name').length, 0, '私聊气泡不显示「她/我」');
  eq(dom.messages.querySelectorAll('.msg-source').length, 0, '私聊气泡不显示「控制台/手机」');
  eq(dom.messages.querySelectorAll('.msg-avatar').length, 2, '左右各有 32px 头像');
  eq(dom.messages.querySelectorAll('.msg-owner').length, 1, '我的消息在右');
  eq(dom.messages.querySelectorAll('.msg-her').length, 1, '她的消息在左');
  eq(dom.messages.querySelectorAll('.msg-divider').length, 1, '同一天只出现一次日期段');
  eq(dom.messages.querySelectorAll('.day-sep').length, 1, '日期段沿用 day-sep 类（样式兼容）');

  // 同人 2 分钟内连发：不重复时刻、间距收紧；换人/超 5 分钟再出现时刻。
  chat.reset();
  chat.loadCached([
    { id: 'r20', role: 'assistant', at: '2026-12-12T09:00:00.000Z', text: 'a', characterId: 'char-a' },
    { id: 'r21', role: 'assistant', at: '2026-12-12T09:02:00.000Z', text: 'b', characterId: 'char-a' },
    { id: 'r22', role: 'assistant', at: '2026-12-12T09:20:00.000Z', text: 'c', characterId: 'char-a' },
  ]);
  eq(dom.messages.querySelectorAll('.msg-divider').length, 2, '2 分钟内不重复；隔 20 分钟再出现');
  eq(dom.messages.querySelectorAll('.is-grouped').length, 1, '同人连发只收紧后一条');

  // ── P65-R7 → P77-S10：顶部唯一状态位（在线/思考/等待/不在/启动中；泛称统一小写 ta）────────────
  const presence = dom.doc.nodes.get('chat-presence');
  chat.setMainState({ running: true, starting: false, turnActive: false });
  chat.setPacing({ buffering: false });
  chat.setConnection('online', '已连接');
  eq(presence.textContent, '在线', '状态：在线');
  chat.setMainState({ running: true, starting: false, turnActive: true });
  eq(presence.textContent, 'ta 正在思考…', '状态：ta 正在思考…');
  chat.setPacing({ buffering: true, count: 2 });
  eq(presence.textContent, 'ta 正在等你把话说完', '状态：ta 正在等你把话说完（缓冲等待优先于思考）');
  chat.setPacing({ buffering: false });
  chat.setMainState({ running: false, starting: false, turnActive: false });
  eq(presence.textContent, 'ta 不在', '状态：ta 不在');
  chat.setMainState({ running: false, starting: true, turnActive: false });
  eq(presence.textContent, '启动中', '状态：启动中');
  chat.setMainState({ running: true, starting: false, turnActive: false });
  ok(dom.doc.nodes.get('chat-banner').hidden === true, '在线时连接横幅不占位（pacing 不再用横幅）');
  chat.setConnection('offline', '连接中断，稍后重连…');
  eq(dom.doc.nodes.get('chat-banner').hidden, false, '连接异常仍用一条细提示');

  // ── P68-R1/R2：回前台探测的顶栏临时状态、连不上短字、横幅手动重试 ──────
  chat.setConnection('online', '已连接');
  chat.setMainState({ running: true, starting: false, turnActive: false });
  eq(presence.textContent, '在线', 'P68：恢复前顶栏是「在线」');
  chat.setResumeHint('接一下…');
  eq(presence.textContent, '接一下…', 'P68：回前台探测时顶栏短暂显示「接一下…」');
  chat.setResumeHint('');
  eq(presence.textContent, '在线', 'P68：探测完顶栏恢复「在线」（不整页闪）');
  const bannerAction = dom.doc.nodes.get('chat-banner-action');
  let retried = 0;
  chat.setConnection('offline', '连接中断，8 秒后重连…', '立即重试', () => { retried += 1; }, '连不上');
  eq(presence.textContent, '连不上', 'P68：退避 3 次后顶栏写「连不上」');
  eq(bannerAction.hidden, false, 'P68：断线时横幅出现手动重试按钮');
  eq(bannerAction.textContent, '立即重试', 'P68：手动重试按钮文案');
  bannerAction.onclick();
  eq(retried, 1, 'P68：点横幅按钮真的触发重连');
  chat.setConnection('offline', '连接中断，8 秒后重连…', '', null, '离线');
  eq(bannerAction.hidden, true, 'P68：没有动作时不显示重试按钮（不占位）');
  eq(presence.textContent, '离线', 'P68：退避 3 次内顶栏仍是「离线」');

}

// ── 2. 列表离线渲染（缓存名册）──────────────────────────────────────────
function roomsSection() {
  const doc = { createElement: (tag) => new FakeNode(tag), getElementById: () => null };
  globalThis.document = doc;
  const root = new FakeNode('section');
  const list = new FakeNode('div'); list.id = 'room-list'; root.append(list);
  const count = new FakeNode('span'); count.id = 'rooms-count'; root.append(count);
  const view = {
    connection: 'offline',
    activeCharacterId: 'char-a',
    unread: 0,
    characters: [
      { id: 'char-a', name: '小鲸鱼', displayName: '鲸鱼酱', signature: '今天也在听', hasAvatar: false, enabled: true, lastMessage: { id: 'a1', at: '2026-12-08T11:00:00.000Z', role: 'assistant', text: '上次说的' }, qqChannel: { connected: true, uinMasked: '2714****12' } },
      { id: 'char-b', name: '大肥鱼', displayName: '', signature: '', hasAvatar: false, enabled: true, lastMessage: null, qqChannel: { connected: false, uinMasked: '3999****99' } },
      { id: 'char-c', name: '睡着的鱼', displayName: '', signature: '', hasAvatar: false, enabled: false, lastMessage: null },
    ],
  };
  createRoomsPage({ root, onOpen: () => {}, onOpenProfile: () => {}, getView: () => view });
  eq(list.children.length, 3, '离线：按缓存名册渲染 3 个角色');
  eq(count.textContent, '3', '离线：角色数正确');
  const first = list.children[0];
  ok(first.textContent.includes('鲸鱼酱'), '离线：显示对外昵称');
  ok(first.textContent.includes('今天也在听'), '离线：显示签名');
  ok(first.textContent.includes('上次说的'), '离线：显示最后一句');
  ok(!first.querySelectorAll('.presence-dot').some((dot) => dot.classList.contains('is-on')), '离线：在线点不亮');
  // P59-R11：QQ 通道小徽标只在有通道时显示，且不挤签名行。
  eq(first.querySelectorAll('.room-qq-badge').length, 1, '有通道：渲染一个 QQ 徽标');
  ok(first.querySelector('.room-qq-badge').textContent === 'QQ 在线', 'A 有通道：徽标「QQ 在线」');
  ok(first.querySelector('.room-qq-badge').classList.contains('is-on'), 'A 通道在线：徽标亮');
  ok(first.querySelector('.room-signature').textContent === '今天也在听', 'QQ 徽标不挤签名行');
  eq(list.children[1].querySelectorAll('.room-qq-badge').length, 1, 'B 也有通道：渲染徽标');
  ok(list.children[1].querySelector('.room-qq-badge').textContent === 'QQ 离线', 'B 通道离线：徽标「QQ 离线」');
  ok(!list.children[1].querySelector('.room-qq-badge').classList.contains('is-on'), 'B 通道离线：徽标不亮');
  ok(list.children[1].textContent.includes('电脑没开；显示的是上次的'), '离线：没有最后一句时写明「显示的是上次的」');
  eq(list.children[2].querySelectorAll('.room-qq-badge').length, 0, '没通道：不显示 QQ 徽标');
  ok(list.children[2].textContent.includes('还没开机'), '离线：禁用角色仍写「还没开机」');
  ok(!list.children.some((card) => card.className.includes('group-card')), '离线：没有群缓存时不显示群卡');
}

// ── 3. 重连纯逻辑：逐角色游标 / 去重 / 排序 / 未读 ───────────────────────
function syncPlanSection() {
  eq(charactersToSync({ characters: [{ id: 'a' }, { id: 'b' }, { id: 'a' }] }).join(','), 'a,b', '同步角色：名册去重保序');
  eq(charactersToSync({ characters: [], activeCharacterId: 'a', fallbackCharacterId: 'b' }).join(','), 'a', '同步角色：无册用当前角色');
  eq(charactersToSync({ characters: [], activeCharacterId: '', fallbackCharacterId: 'b' }).join(','), 'b', '同步角色：最后兜底角色');
  eq(charactersToSync({}).length, 0, '同步角色：都没有就空');

  // P63-R1：status 行只更新名册/最后一句预览，**不把服务端最新 id 写进游标**。
  const statusCursors = { a: 'a-9' };
  const groupCursors = { g1: 'g-5' };
  const status = applyStatusRows({
    characters: [
      { id: 'a', lastMessageId: 'a-99', lastMessage: { id: 'a-99', at: '2026-12-08T13:00:00.000Z', text: '最新一句' } },
      { id: 'b', lastMessageId: 'b-9' },
      { id: '', lastMessageId: 'x' },
    ],
    activeCharacterId: 'a',
    cursors: statusCursors,
  });
  eq(status.cursors.a, 'a-9', 'status：本地游标不被「最新一条」顶走');
  eq(statusCursors.a, 'a-9', 'status：不修改传入的游标对象');
  eq(status.serverLastIds.a, 'a-99', 'status：服务端最新 id 只作参考');
  eq(status.previews.a.id, 'a-99', 'status：最后一句预览仍更新');
  eq(status.characters.length, 2, 'status：空 id 行丢弃、名册保留');
  eq(groupCursors.g1, 'g-5', 'status：群游标是另一份对象，不受私聊 status 影响');
  // 用 status 之后的旧游标 sync，中间那段仍然拿得到。
  const mid = planSync({
    characterId: 'a', since: status.cursors.a, cursors: status.cursors,
    records: [{ id: 'a-10', at: '2026-12-08T12:00:00.000Z' }, { id: 'a-11', at: '2026-12-08T12:00:01.000Z' }],
    lastMessageId: 'a-11',
  });
  eq(mid.records.map((row) => row.id).join(','), 'a-10,a-11', 'status 后 sync：中间那段仍会拉回');

  const cursors = { a: 'a-9', b: 'b-3' };
  const a = planSync({
    characterId: 'a', since: cursors.a, cursors,
    records: [
      { id: 'a-10', at: '2026-12-08T12:00:00.000Z', role: 'owner', text: 'A10' },
      { id: 'a-11', at: '2026-12-08T12:00:01.000Z', role: 'assistant', text: 'A11' },
      { id: 'a-11', at: '2026-12-08T12:00:01.000Z', role: 'assistant', text: 'A11 重复' },
    ],
    lastMessageId: 'a-11',
  });
  eq(a.characterId, 'a', 'planSync：角色 a');
  eq(a.since, 'a-9', 'planSync：用 a 自己的 since');
  eq(a.records.length, 2, 'planSync：同 id 只留一条');
  ok(a.records.every((row) => row.characterId === 'a'), 'planSync：缺 characterId 自动补');
  eq(a.nextCursor, 'a-11', 'planSync：新游标 = 本次交付的最后一条');
  eq(a.lastMessage.text, 'A11 重复', 'planSync：最后一条保留最后内容');
  eq(a.refetchFull, false, 'planSync：有交付就不整窗补拉');

  // P63-R1：服务端 lastMessageId 不能当游标（它是「最新一条」，可能比本次交付更靠后）。
  const trap = planSync({
    characterId: 'a', since: 'a-9', cursors,
    records: [{ id: 'a-10', at: '2026-12-08T12:00:00.000Z' }],
    lastMessageId: 'a-99',
  });
  eq(trap.nextCursor, 'a-10', 'planSync：游标只跟交付的最后一条，不跟服务端最新 id');
  eq(trap.serverLastId, 'a-99', 'planSync：服务端最新 id 只作参考');

  // P63-R1：记录为空但服务端已更新 → 保留本地游标，请调用方整窗补拉一次。
  const gap = planSync({ characterId: 'a', since: 'a-9', cursors, records: [], lastMessageId: 'a-12' });
  eq(gap.nextCursor, 'a-9', 'planSync：没有交付时游标原地不动');
  eq(gap.refetchFull, true, 'planSync：空记录 + 服务端更新 → 整窗补拉');
  const noGap = planSync({ characterId: 'a', since: 'a-9', cursors, records: [], lastMessageId: 'a-9' });
  eq(noGap.refetchFull, false, 'planSync：空记录且服务端没更新 → 不补拉');

  // 补拉回来的记录按 at + id 稳定排序（服务端顺序打乱也不乱序上屏）。
  const sorted = planSync({
    characterId: 'a', since: 'a-9', cursors,
    records: [
      { id: 'a-12', at: '2026-12-08T12:00:02.000Z' },
      { id: 'a-10', at: '2026-12-08T12:00:00.000Z' },
      { id: 'a-11', at: '2026-12-08T12:00:01.000Z' },
    ],
    lastMessageId: 'a-12',
  });
  eq(sorted.records.map((row) => row.id).join(','), 'a-10,a-11,a-12', 'planSync：按 at 稳定排序');
  eq(sorted.nextCursor, 'a-12', 'planSync：排序后取最后一条当游标');

  const b = planSync({ characterId: 'b', since: cursors.b, cursors, records: [], lastMessageId: '' });
  eq(b.since, 'b-3', 'planSync：b 的游标不被 a 污染');
  eq(b.nextCursor, 'b-3', 'planSync：没有新记录时游标不动');
  eq(b.records.length, 0, 'planSync：没有新记录');

  const noLast = planSync({ characterId: 'c', cursors, records: [{ id: 'c-1', at: '2026-12-08T12:00:00.000Z' }] });
  eq(noLast.nextCursor, 'c-1', 'planSync：没给 lastMessageId 时用最后一条');

  const merged = mergeRecords(
    [{ id: 'm1', at: '2026-12-08T12:00:02.000Z', text: '旧' }, { id: 'm3', at: '2026-12-08T12:00:01.000Z', text: '三' }],
    [{ id: 'm1', at: '2026-12-08T12:00:02.000Z', text: '新' }, { id: 'm2', at: '2026-12-08T12:00:00.000Z', text: '二' }],
  );
  eq(merged.map((row) => row.id).join(','), 'm2,m3,m1', 'mergeRecords：按时间排序');
  eq(merged.find((row) => row.id === 'm1').text, '新', 'mergeRecords：同 id 更新内容');
  eq(merged.length, 3, 'mergeRecords：同 id 不重复');

  eq(shouldMarkUnread({ activeRoom: false, recordCharacterId: 'a', activeCharacterId: 'a' }), true, '未读：不在房间且是自己的记录 → 记未读');
  eq(shouldMarkUnread({ activeRoom: true, recordCharacterId: 'a', activeCharacterId: 'a' }), false, '未读：正在这个房间 → 不再加');
  eq(shouldMarkUnread({ activeRoom: false, recordCharacterId: 'b', activeCharacterId: 'a' }), false, '未读：别的角色不加到当前房间');
}

// ── 4. 头像缓存 / 坏记录 ────────────────────────────────────────────────
async function cacheSection() {
  db.resetForTests();
  const fake = createFakeIndexedDB();
  globalThis.indexedDB = fake.indexedDB;
  db.configureCacheCrypto(cache);
  await db.saveDevice({ deviceId: 'dev-offline', seed: new Uint8Array(32).fill(5), serverEd25519Pub: new Uint8Array(32) });
  ok(await db.saveMedia({ characterId: 'char-a', kind: 'avatar', mime: 'image/png', data: Uint8Array.from([1, 2, 3]) }), '头像写入加密 media');
  const avatar = await db.loadMedia('avatar:char-a');
  eq(avatar?.bytes, 3, '头像缓存可读（离线用）');
  eq(avatar?.mime, 'image/png', '头像 mime 保留');

  await db.saveMessage({ id: 'good', characterId: 'char-a', role: 'assistant', at: '2026-12-08T12:00:00.000Z', text: '好记录' });
  await new Promise((resolve, reject) => {
    const req = fake.indexedDB.open('genzai-mobile', 2);
    req.onsuccess = () => {
      const d = req.result;
      const tx = d.transaction('messages', 'readwrite');
      tx.objectStore('messages').put({ id: 'bad', characterId: 'char-a', role: 'assistant', at: '2026-12-08T12:00:01.000Z', order: 2, v: 2, payload: { v: 1, nonce: 'AA', ct: 'BB' } });
      tx.oncomplete = () => { d.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
  const rows = await db.loadMessages({ characterId: 'char-a' });
  eq(rows.length, 1, '坏缓存：坏记录跳过，不炸整库');
  eq(rows[0].text, '好记录', '坏缓存：好记录仍可读');
}

// ── 5. 静态门禁 ─────────────────────────────────────────────────────────
function staticSection() {
  contains(app, '/m/shared/cache-crypto.js', 'app.js 从 /m/shared 载入缓存加密');
  contains(app, 'ensureCacheCrypto', 'app.js 动态载入缓存加密（旧网关 404 也不白屏）');
  contains(app, 'cacheCryptoFailed = true', 'app.js 旧网关缺 cache-crypto 时降级而不是崩');
  contains(app, 'state.cacheAvailable', 'app.js 记录缓存是否可用');
  contains(app, 'configureCacheCrypto', 'app.js 注入缓存加密');
  contains(app, 'readCachedRoster', 'app.js boot 先读缓存名册');
  contains(app, 'db.loadMetaEncrypted(\'roster\')', 'app.js 名册走加密 meta');
  contains(app, 'persistCacheMeta', 'app.js 同步后写名册/游标');
  contains(app, 'charactersToSync', 'app.js 用纯逻辑决定同步角色');
  contains(app, 'planSync', 'app.js 用纯逻辑处理 sync 回包');
  contains(app, 'applyStatusRows', 'app.js 用纯逻辑处理 status 行（不写游标）');
  contains(app, 'SYNC_POLL_MS = 20000', 'app.js 在线兜底 20 秒一拍');
  contains(app, 'SYNC_FULL_EVERY = 3', 'app.js 每 3 拍（60 秒）同步全部角色');
  contains(app, 'syncTickOnce', 'app.js 有周期兜底同步');
  contains(app, 'startSyncLoop', 'app.js 连上才开兜底同步');
  contains(app, 'stopSyncLoop', 'app.js 断开就停兜底同步');
  contains(app, 'resumeForegroundSync', 'app.js 回前台/恢复网络补一次');
  contains(app, "addEventListener('pageshow'", 'app.js pageshow 补一次');
  contains(app, "addEventListener('focus'", 'app.js focus 补一次');
  contains(app, 'refetchFull', 'app.js 空记录时整窗补拉一次');
  contains(app, 'fullSyncInFlight', 'app.js 整窗补拉防重入');
  ok(!/state\.cursors\[[^\]]*\]\s*=\s*String\(row\.lastMessageId\)/.test(app),
    'app.js status 不再把 lastMessageId 写进游标');
  ok(!/rememberCursor/.test(app), 'app.js 不再由 SSE/发送直接推进游标');
  contains(app, 'syncCharacter', 'app.js 按角色增量同步');
  contains(app, 'db.saveMessages', 'app.js 同步记录批量落库');
  contains(app, 'avatar:${id}', 'app.js 头像缓存 key');
  contains(app, 'ensureAvatar', 'app.js 拉头像并缓存');
  contains(app, '离线，看到的是上次的', 'app.js 离线首屏文案');
  contains(app, 'rooms-offline', 'app.js 更新离线提示');
  contains(app, 'MOBILE_OFFLINE_READONLY', 'app.js 用新错误码');
  contains(app, 'chat?.setReadOnly', 'app.js 连不上时置灰输入框');
  contains(app, '电脑没开，暂时只能看', 'app.js 离线只读文案');

  contains(chatSrc, 'setReadOnly', 'chat.js 提供 setReadOnly');
  contains(chatSrc, 'is-readonly', 'chat.js 给输入岛加只读类');
  contains(chatSrc, 'isReadOnly', 'chat.js 暴露 isReadOnly 供测试');
  contains(chatSrc, '电脑没开，暂时只能看', 'chat.js 默认离线文案');
  contains(chatSrc, 'nearBottom', 'chat.js 重绘前记录是否在底部');
  contains(chatSrc, 'previousTop', 'chat.js 重绘保留滚动位置');
  contains(chatSrc, 'byId.has(row.id)', 'chat.js 缓存不重复插入同 id');
  // 群游标是独立一份（state.groupCursors），私聊 status/sync 不许碰。
  const syncBlock = app.slice(app.indexOf('async function refreshStatus'), app.indexOf('function openS2c'));
  ok(syncBlock.length > 0 && !syncBlock.includes('state.groupCursors'), '私聊 status/sync 不碰群游标');

  contains(roomsSrc, 'avatarUrl', 'rooms.js 优先本地缓存头像');
  contains(roomsSrc, '电脑没开；显示的是上次的', 'rooms.js 离线预览文案');
  contains(indexHtml, 'id="rooms-offline"', 'index 有离线提示位');
  // P65-R6：本地缓存卡从「我的」搬到「设置 → 缓存与诊断」（详情页动态渲染），断言语义等价更新。
  contains(indexHtml, 'data-detail="settings"', 'index 有设置入口（缓存与诊断在这里）');
  contains(detailSrc, 'settings-clear', '设置页有清空消息缓存动作');
  contains(detailSrc, '缓存与诊断', '设置页有缓存与诊断卡');
  contains(css, '.offline-note', 'CSS 有离线提示样式');
  contains(css, '.composer.is-readonly', 'CSS 有只读输入岛样式');
  contains(css, '.card-note.is-warn', 'CSS 有缓存告警样式');
  contains(fs.readFileSync(path.join(HERE, '..', 'src', 'mobile', 'cache-crypto.js'), 'utf8'), 'deriveCacheKey', 'cache-crypto 提供派生函数');
}

try {
  await chatSection();
  roomsSection();
  syncPlanSection();
  await cacheSection();
  staticSection();
  console.log(`✅ test-mobile-offline（${passed} 断言）`);
} catch (error) {
  console.error(error);
  process.exit(1);
}
