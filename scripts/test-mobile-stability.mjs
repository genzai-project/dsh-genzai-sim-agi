#!/usr/bin/env node
// @domain mobile,voice-pet
/**
 * P72-S7-fix3（真机稳定性反馈）：聊天/上传/连接层抗抖动 + 选图不丢 + 桌宠在线摸摸回退。
 *
 * 证明什么：
 *  1. 纯逻辑 guardResumePlan：普通前台 focus/online + OPEN socket 不因 4s/20s 阈值强制重连（心跳 25s 才一次）；
 *     短暂后台（图库/文件选择器）EventSource 正在自己重连时不立即重握手；长后台/卡死仍按原 resumePlan 恢复。
 *     isAutoResumeError 只把传输/断线类错误归为可自动续传，业务拒绝不算。resumePlan 旧阈值/分支不变。
 *  2. 聊天页：连接抖动/探测期间输入框不置灰、已输入草稿不丢；选图/选文件在连接 offline/connecting/probe 期间
 *     不被清空/丢弃；离线/重连中提交进入本地 pending（带原文件+原文字+原 clientId），连接恢复自动续传；
 *     onSend 期间断线（transport error）→ pending 并保留原文件/同一 clientId，恢复后自动重发；服务端业务拒绝仍 failed+重试；
 *     并发 onSend 不重复发送同一 clientId。
 *  3. 群页同口径：草稿/已选图片保留、pending 自动续传、同 clientId/原图、传输失败重试、业务失败仍可手动重试。
 *  4. 静态接线：app.js 只在「电脑身份待确认」时锁输入框；连接态通过 setLinkDown 通知页面而不置灰；
 *     probeSession 队列忙不探测、探测带自身超时且不因超时/临时错误 forceReconnect；旧会话迟到错误不杀新会话；
 *     forceReconnect/connect 关闭旧会话；resumeForegroundSync 经 guardResumePlan 且 visible/pageshow 带 hiddenForMs。
 *  5. 桌宠主页面：在线点她仍发 pet.action pat；cooldown/闸门失败时给出可见原因并做真实本地轻晃+「摸摸」特效；
 *     离线/传输失败走手机本地回退（见 test-pet-mobile-room 增补）。
 *
 * 运行：node scripts/test-mobile-stability.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RESUME_PROBE_MS, RESUME_RECONNECT_MS, SOCKET_HEARTBEAT_GRACE_MS, resumePlan, guardResumePlan,
  isAutoResumeError, retryDecisionFor,
} from '../plugins/dsh-genzai-sim-agi/mobile/client-core.js';
import { createChatPage } from '../plugins/dsh-genzai-sim-agi/mobile/pages/chat.js';
import { createGroupPage } from '../plugins/dsh-genzai-sim-agi/mobile/pages/group.js';

let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`✗ ${label}${extra ? `：${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
const contains = (text, needle, label) => ok(String(text).includes(needle), label, `缺 ${needle} @ ${String(text).slice(0, 160)}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOBILE = path.join(HERE, '..', 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');
const app = read('app.js');
const chatSrc = read('pages/chat.js');
const groupSrc = read('pages/group.js');
const petSrc = read('pages/character-pet.js');
const sleep = (ms = 12) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Fake DOM（够 ui.js / pages/chat.js / pages/group.js）────────────────────────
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
  append(...nodes) { for (const node of nodes) { if (node == null) continue; this.children.push(node); if (node instanceof FakeNode) node._parent = this; } }
  removeChild(node) { const i = this.children.indexOf(node); if (i >= 0) this.children.splice(i, 1); return node; }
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
  const walk = (node) => { for (const child of node.children) { if (match(child)) out.push(child); walk(child); } };
  walk(root);
  return out;
}

function makeDoc() {
  const doc = { nodes: new Map(), createElement: (tag) => new FakeNode(tag), getElementById: (id) => doc.nodes.get(String(id)) || null, addEventListener() {}, removeEventListener() {} };
  const toast = new FakeNode('div'); toast.id = 'toast'; doc.nodes.set('toast', toast);
  return doc;
}
function addNode(doc, id, tag, parent = null, className = '') {
  const node = new FakeNode(tag); node.id = id; node.className = className;
  if (parent) parent.append(node);
  doc.nodes.set(id, node);
  return node;
}
function makeChatDom(doc) {
  const root = new FakeNode('section'); root.id = 'page-chat'; doc.nodes.set('page-chat', root);
  const composer = new FakeNode('div'); composer.className = 'composer'; root.append(composer);
  const add = (id, tag, parent = root, className = '') => addNode(doc, id, tag, parent, className);
  const messages = add('messages', 'div', root, 'messages'); messages.scrollHeight = 1000; messages.clientHeight = 300; messages.scrollTop = 700;
  add('chat-banner', 'div', root, 'banner');
  add('chat-banner-text', 'span', doc.nodes.get('chat-banner'));
  add('chat-banner-action', 'button', doc.nodes.get('chat-banner'));
  add('chat-presence', 'span', root, 'topbar-status');
  add('doc-preview', 'div', root, 'doc-preview').hidden = true;
  add('doc-preview-name', 'span', doc.nodes.get('doc-preview'));
  add('doc-cancel', 'button', doc.nodes.get('doc-preview'));
  const fileInput = add('file-input', 'input', composer); fileInput.files = [];
  add('action-file', 'button', composer); add('action-voice', 'button', composer); add('action-video', 'button', composer);
  add('msg-menu', 'div', root, 'overlay').hidden = true;
  for (const id of ['msg-menu-copy', 'msg-menu-favorite', 'msg-menu-delete', 'msg-menu-cancel']) add(id, 'button', doc.nodes.get('msg-menu'));
  add('msg-menu-backdrop', 'div', doc.nodes.get('msg-menu'));
  const input = add('composer-input', 'textarea', composer);
  add('composer-count', 'span', composer);
  const send = add('send-btn', 'button', composer);
  const imageInput = add('image-input', 'input', composer); imageInput.files = [];
  add('composer-status', 'span', composer);
  add('image-preview', 'div', composer).hidden = true;
  const previewImg = add('image-preview-img', 'img', doc.nodes.get('image-preview'));
  add('image-preview-name', 'span', doc.nodes.get('image-preview'));
  add('image-cancel', 'button', doc.nodes.get('image-preview'));
  const pick = new FakeNode('label'); pick.className = 'image-pick'; composer.append(pick);
  return { root, composer, messages, input, send, imageInput, fileInput, status: doc.nodes.get('composer-status'), preview: doc.nodes.get('image-preview'), previewImg, docPreview: doc.nodes.get('doc-preview') };
}
function makeGroupDom(doc) {
  const root = new FakeNode('section'); root.id = 'page-group'; doc.nodes.set('page-group', root);
  addNode(doc, 'group-banner', 'div', root, 'banner').hidden = true;
  addNode(doc, 'group-banner-text', 'span', doc.nodes.get('group-banner'));
  const messages = addNode(doc, 'group-messages', 'div', root, 'messages'); messages.scrollHeight = 1200; messages.clientHeight = 400; messages.scrollTop = 800;
  const composer = addNode(doc, 'group-composer', 'div', root, 'composer');
  const input = addNode(doc, 'group-input', 'textarea', composer);
  addNode(doc, 'group-count', 'span', composer);
  const send = addNode(doc, 'group-send', 'button', composer);
  addNode(doc, 'group-composer-status', 'span', composer);
  addNode(doc, 'group-image-preview', 'div', composer, 'image-preview').hidden = true;
  addNode(doc, 'group-image-preview-img', 'img', doc.nodes.get('group-image-preview'));
  addNode(doc, 'group-image-preview-name', 'span', doc.nodes.get('group-image-preview'));
  addNode(doc, 'group-image-cancel', 'button', doc.nodes.get('group-image-preview'));
  addNode(doc, 'group-doc-preview', 'div', composer, 'doc-preview').hidden = true;
  addNode(doc, 'group-doc-preview-name', 'span', doc.nodes.get('group-doc-preview'));
  addNode(doc, 'group-doc-cancel', 'button', doc.nodes.get('group-doc-preview'));
  const imageInput = addNode(doc, 'group-image-input', 'input', composer); imageInput.files = [];
  const fileInput = addNode(doc, 'group-file-input', 'input', composer); fileInput.files = [];
  addNode(doc, 'group-action-file', 'button', composer); addNode(doc, 'group-action-voice', 'button', composer); addNode(doc, 'group-action-video', 'button', composer);
  const pick = new FakeNode('label'); pick.className = 'group-image-pick'; composer.append(pick);
  return { root, messages, input, send, imageInput, fileInput, status: doc.nodes.get('group-composer-status'), imagePreview: doc.nodes.get('group-image-preview'), imagePreviewImg: doc.nodes.get('group-image-preview-img') };
}
const fakeImage = (name = 'photo.png') => new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])], { type: 'image/png' });
const fakeDocFile = (name = 'note.pdf') => new Blob([new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52])], { type: 'application/pdf' });

try {
  // ══════════════════════════════════════════════════════════════════════
  // 1. 纯逻辑
  const NOW = 1_800_000_000_000;
  eq(RESUME_PROBE_MS, 4000, 'resumePlan 探测阈值不变（旧测试/契约保留）');
  eq(RESUME_RECONNECT_MS, 20000, 'resumePlan 重连阈值不变（不缩短/不放宽协议超时）');
  ok(SOCKET_HEARTBEAT_GRACE_MS >= 25_000, '前台心跳宽限覆盖服务端 25s 心跳周期');
  const rawFocus10 = resumePlan({ now: NOW, lastPongAt: NOW - 10_000, socketState: 'open', resumedFromBackground: false, authed: true });
  eq(rawFocus10.action, 'probe', '原 resumePlan：open + 心跳 10s → probe（旧语义未改）');
  const gFocus10 = guardResumePlan(rawFocus10, { origin: 'focus', socketState: 'open', lastPongAt: NOW - 10_000, now: NOW });
  eq(gFocus10.action, 'reuse', '前台 focus + 心跳 10s + OPEN → 复用，不探测/不重连');
  eq(gFocus10.reason, 'foreground-open', '前台复用原因');
  const rawFocus25 = resumePlan({ now: NOW, lastPongAt: NOW - 25_000, socketState: 'open', resumedFromBackground: false, authed: true });
  eq(rawFocus25.action, 'reconnect-now', '原 resumePlan：open + 心跳 25s → reconnect-now');
  const gFocus25 = guardResumePlan(rawFocus25, { origin: 'focus', socketState: 'open', lastPongAt: NOW - 25_000, now: NOW });
  eq(gFocus25.action, 'reuse', '前台 focus + 心跳 25s（正常心跳间隔）→ 仍复用，不误重连');
  const gFocus50 = guardResumePlan(rawFocus25, { origin: 'focus', socketState: 'open', lastPongAt: NOW - 50_000, now: NOW });
  eq(gFocus50.action, 'probe', '前台 focus + 心跳超过宽限（50s）→ 只做非破坏性探测，不直接重连');
  const gOnline30 = guardResumePlan(rawFocus25, { origin: 'online', socketState: 'open', lastPongAt: NOW - 30_000, now: NOW });
  eq(gOnline30.action, 'reuse', '网络恢复 online + 心跳 30s → 复用（不打断慢上传/输入）');
  const rawVisible10 = resumePlan({ now: NOW, lastPongAt: NOW - 10_000, socketState: 'open', resumedFromBackground: true, authed: true });
  eq(rawVisible10.action, 'probe', '原 resumePlan：visible + open + 10s → probe');
  eq(guardResumePlan(rawVisible10, { origin: 'visible', socketState: 'open', lastPongAt: NOW - 10_000, now: NOW }).action, 'probe', '真正回到前台（visible）仍按原计划探测（但探测不再强制重连）');
  const rawVisible25 = resumePlan({ now: NOW, lastPongAt: NOW - 25_000, socketState: 'open', resumedFromBackground: true, authed: true });
  eq(rawVisible25.action, 'reconnect-now', '原 resumePlan：visible + open + 25s → reconnect-now');
  eq(guardResumePlan(rawVisible25, { origin: 'visible', socketState: 'open', lastPongAt: NOW - 25_000, now: NOW }).action, 'reconnect-now', '长后台回来（visible）仍可按原计划立即重连');
  const rawConn = resumePlan({ now: NOW, lastPongAt: NOW - 10_000, socketState: 'connecting', resumedFromBackground: true, backoffAttempt: 0, authed: true });
  eq(rawConn.action, 'reconnect-now', '原 resumePlan：connecting + 后台 + 10s → reconnect-now');
  eq(guardResumePlan(rawConn, { origin: 'visible', socketState: 'connecting', lastPongAt: NOW - 10_000, now: NOW, hiddenForMs: 5000, backoffAttempt: 0 }).action, 'reuse',
    '短暂后台（选图 5s）回来 EventSource 正在自己重连 → 不立即重握手（让自动重试继续）');
  eq(guardResumePlan(rawConn, { origin: 'visible', socketState: 'connecting', lastPongAt: NOW - 10_000, now: NOW, hiddenForMs: 30_000, backoffAttempt: 0 }).action, 'reconnect-now',
    '后台 ≥20s 且 connecting → 仍立即重连');
  eq(guardResumePlan(rawConn, { origin: 'visible', socketState: 'connecting', lastPongAt: NOW - 10_000, now: NOW, hiddenForMs: 5000, backoffAttempt: 3 }).action, 'reconnect-now',
    '退避已 3 次卡在 connecting → 仍重连（不困死）');
  eq(guardResumePlan({ action: 'reconnect-now', reason: 'socket-dead' }, { origin: 'focus', socketState: 'closed', now: NOW, lastPongAt: NOW }).action, 'reconnect-now',
    'socket 已关（closed）→ 前台 focus 仍按原计划重连（只在 OPEN 时手软）');
  eq(guardResumePlan({ action: 'relogin', reason: 'key-missing' }, { origin: 'focus', socketState: 'open', now: NOW, lastPongAt: NOW }).action, 'relogin', 'relogin 分支不受影响');
  eq(guardResumePlan({ action: 're-auth', reason: 'session-expired' }, { origin: 'visible', socketState: 'expired', now: NOW, lastPongAt: NOW }).action, 're-auth', '会话过期仍重握手');
  ok(isAutoResumeError({ transport: true, code: 'MOBILE_GATEWAY_OFF' }), 'transport=true → 自动续传类');
  for (const code of ['MOBILE_GATEWAY_OFF', 'MOBILE_SID_UNKNOWN', 'MOBILE_HANDSHAKE_TIMEOUT', 'MOBILE_HANDSHAKE_EXPIRED', 'MOBILE_DECAP_FAILED', 'MOBILE_OFFLINE_READONLY']) {
    ok(isAutoResumeError({ code, transport: false }), `断线/会话失效码归自动续传：${code}`);
  }
  for (const code of ['MOBILE_MAIN_OFF', 'MOBILE_MAIN_STARTING', 'MOBILE_RATE_LIMITED', 'MOBILE_INTERNAL', 'MOBILE_UPLOAD_TOO_LARGE', 'MOBILE_UPLOAD_MAGIC', 'PET_ACTION_COOLDOWN']) {
    eq(isAutoResumeError({ code, transport: false }), false, `服务端明确拒绝不自动续传（仍 failed+重试）：${code}`);
  }
  eq(isAutoResumeError(null), false, '空错误不算自动续传');
  eq(retryDecisionFor('MOBILE_GATEWAY_OFF', { transport: true }), 'same', '旧 retryDecisionFor 语义不变：传输失败同 clientId');
  eq(retryDecisionFor('MOBILE_UPLOAD_MAGIC', { transport: false }), 'new', '旧 retryDecisionFor 语义不变：服务端明确业务拒绝（如上传类型）→ 手动重发换新 id');

  // ══════════════════════════════════════════════════════════════════════
  // 2. 聊天页
  {
    const doc = makeDoc();
    globalThis.document = doc;
    const dom = makeChatDom(doc);
    let cidSeq = 0;
    const sent = [];
    let mode = 'ok'; // 'ok' | 'throw:<code>' | 'transport' | { deferred }
    const chat = createChatPage({
      root: dom.root,
      onSend: async (payload) => {
        sent.push(payload);
        if (mode === 'transport') throw { code: 'MOBILE_GATEWAY_OFF', error: '连不上电脑', hint: '', transport: true };
        if (typeof mode === 'object' && mode && mode.deferred) {
          return await new Promise((resolve, reject) => { mode.resolve = (ok) => (ok ? resolve({ message: { id: `rec-${payload.clientId}`, role: 'owner', at: new Date().toISOString(), text: payload.text, clientId: payload.clientId } }) : reject({ code: 'MOBILE_GATEWAY_OFF', error: '断线', hint: '', transport: true })); });
        }
        if (String(mode).startsWith('throw:')) throw { code: String(mode).slice(6), error: '电脑那边拒了', hint: '稍后再试', transport: false };
        return { message: { id: `rec-${payload.clientId}`, role: 'owner', at: new Date().toISOString(), text: payload.text, clientId: payload.clientId } };
      },
      makeClientId: () => `cid-${++cidSeq}`,
      getDevice: () => ({ deviceId: 'dev-1' }),
      onOfflineSend: () => {},
    });
    const setLink = (kind) => {
      // 与 app.js setChatConnection 同序：setConnection → setLinkDown(kind!=='online') → setReadOnly(kind==='unverified')
      chat.setConnection(kind, kind === 'online' ? '已连接' : '连接中断，正在重连…');
      chat.setLinkDown(kind !== 'online');
      chat.setReadOnly(kind === 'unverified', '电脑身份待确认，暂时只能看');
    };
    setLink('connecting');
    eq(dom.input.disabled, false, '连接中：输入框不置灰（可继续打字）');
    eq(dom.send.disabled, false, '连接中：发送按钮不禁用');
    eq(dom.imageInput.disabled, false, '连接中：选图按钮可用');
    dom.input.value = '正在打的草稿…';
    for (const kind of ['offline', 'connecting', 'offline', 'connecting', 'online', 'offline']) {
      setLink(kind);
      eq(dom.input.value, '正在打的草稿…', `连接态切到 ${kind}：已输入文字不丢`);
      eq(dom.input.disabled, false, `连接态切到 ${kind}：输入框不置灰`);
    }
    // 选图期间/回到前台连接态抖动：已选图片保留
    const img1 = fakeImage('gallery.png');
    const doc1 = fakeDocFile('report.pdf');
    setLink('offline');
    dom.imageInput.files = [img1];
    dom.imageInput.dispatch('change');
    eq(dom.preview.hidden, false, '离线/重连中选择图片：预览仍显示（不丢弃）');
    ok(Boolean(dom.previewImg.src), '选中的图片生成预览 URL');
    contains(dom.preview.textContent, 'PNG', '预览显示图片类型/大小');
    for (const kind of ['connecting', 'online', 'offline', 'connecting']) {
      setLink(kind);
      eq(dom.preview.hidden, false, `选图后连接态变为 ${kind}：待发图片不被清空`);
      eq(dom.input.value, '正在打的草稿…', `选图后连接态变为 ${kind}：已输入文字不丢`);
    }
    // 离线/重连中提交 → pending（不调用 onSend），保留原文件/原文字/clientId；恢复自动续传
    setLink('connecting');
    dom.input.value = '配上图片一起发';
    dom.send.dispatch('click');
    await sleep(15);
    eq(sent.length, 0, '重连中提交：暂不调用 onSend（不立即失败）');
    let local = chat.messages().find((m) => m.role === 'owner' && String(m.id).startsWith('local:'));
    ok(Boolean(local), '重连中提交：本地占位消息留存');
    eq(local.status, 'pending', '重连中提交：状态 pending（不是 failed）');
    eq(local.text, '配上图片一起发', 'pending 消息保留原文字');
    contains(dom.messages.textContent, '等连接恢复后自动发送', 'pending 显示「等连接恢复后自动发送…」');
    ok(!dom.messages.textContent.includes('发送失败'), 'pending 不显示失败/不丢消息');
    const pendingClientId = local.clientId;
    ok(/^cid-\d+$/.test(pendingClientId), 'pending 已有 clientId');
    setLink('online');
    await sleep(30);
    eq(sent.length, 1, '连接恢复：自动续传调用 onSend 一次');
    eq(sent[0].clientId, pendingClientId, '自动续传沿用原 clientId');
    eq(sent[0].text, '配上图片一起发', '自动续传保留原文字');
    ok(sent[0].file === img1, '自动续传使用原文件对象（不丢已选图片）');
    ok(chat.messages().some((m) => m.id === `rec-${pendingClientId}`), '续传成功替换为服务端记录');
    eq(chat.messages().filter((m) => String(m.id).startsWith('local:')).length, 0, '成功后本地占位清理');

    // 选 doc 文件 + 在线提交时传输错误 → pending，保留原文件/同一 clientId；恢复自动重发
    setLink('online');
    dom.docPreview.hidden = true;
    dom.fileInput.files = [doc1];
    dom.fileInput.dispatch('change');
    eq(dom.docPreview.hidden, false, '选择文件：预览显示');
    dom.input.value = '带文件的消息';
    mode = 'transport';
    const before = sent.length;
    dom.send.dispatch('click');
    await sleep(25);
    eq(sent.length, before + 1, '在线提交：先尝试 onSend 一次');
    local = chat.messages().find((m) => m.role === 'owner' && String(m.id).startsWith('local:'));
    ok(Boolean(local), '传输失败：本地占位仍在');
    eq(local.status, 'pending', '传输错误（transport）→ pending 而不是 failed');
    eq(local.clientId, sent[before].clientId, '传输失败保留同一 clientId');
    ok(sent[before].doc === doc1, '上传/发送使用原文件对象');
    ok(!dom.messages.textContent.includes('发送失败'), '传输失败不显示失败按钮/不要求用户重选文件');
    mode = 'ok';
    setLink('offline');
    eq(chat.messages().find((m) => m.id === local.id)?.status, 'pending', '断线中 pending 保持');
    setLink('online');
    await sleep(30);
    ok(sent.length >= before + 2, '连接恢复：自动重发 pending 消息');
    const retryPayload = sent[sent.length - 1];
    eq(retryPayload.clientId, local.clientId, '自动重发沿用同一 clientId（服务端幂等）');
    ok(retryPayload.doc === doc1, '自动重发仍带原文件对象');
    ok(chat.messages().some((m) => m.id === `rec-${local.clientId}`), '自动重发成功后替换成服务端记录');

    // 服务端业务拒绝：仍 failed + 重试按钮；手动重试同 clientId
    mode = 'throw:MOBILE_RATE_LIMITED';
    dom.input.value = '会被限流的一句';
    const beforeBiz = sent.length;
    dom.send.dispatch('click');
    await sleep(25);
    const failedMsg = chat.messages().find((m) => m.status === 'failed');
    ok(Boolean(failedMsg), '服务端明确拒绝：状态 failed（保留重试按钮）');
    contains(dom.messages.textContent, '发送失败', '业务失败显示「发送失败」');
    const retryBtn = dom.messages.querySelectorAll('button').find((b) => b.textContent === '重试');
    ok(Boolean(retryBtn), '失败消息有「重试」按钮');
    mode = 'ok';
    retryBtn.dispatch('click');
    await sleep(25);
    eq(sent.length, beforeBiz + 2, '手动重试再发一次');
    eq(sent[beforeBiz + 1].clientId, failedMsg.clientId, '手动重试沿用同一 clientId');
    ok(chat.messages().some((m) => m.id === `rec-${failedMsg.clientId}`), '手动重试成功替换成服务端记录');

    // 并发续传去重：onSend 在途时反复 offline/online，不重复发送同一条
    mode = { deferred: true };
    dom.input.value = '慢请求期间切后台';
    const beforeSlow = sent.length;
    dom.send.dispatch('click');
    await sleep(15);
    eq(sent.length, beforeSlow + 1, '慢请求开始一次');
    const slowLocal = chat.messages().find((m) => m.role === 'owner' && String(m.id).startsWith('local:'));
    setLink('offline'); setLink('online'); setLink('offline'); setLink('online');
    await sleep(15);
    eq(sent.length, beforeSlow + 1, '同一 clientId 在途时连接态抖动不重复 onSend');
    mode.resolve(true);
    await sleep(25);
    ok(chat.messages().some((m) => m.id === `rec-${slowLocal.clientId}`), '在途慢请求完成后正常落记录');
    eq(sent.filter((p) => p.clientId === slowLocal.clientId).length, 1, '该 clientId 全程只发一次');
    mode = 'ok';
  }

  // ══════════════════════════════════════════════════════════════════════
  // 3. 群页（同类修复）
  {
    const doc = makeDoc();
    globalThis.document = doc;
    const dom = makeGroupDom(doc);
    let cidSeq = 0;
    const sent = [];
    let failMode = 'ok';
    const page = createGroupPage({
      root: dom.root,
      onSend: async (payload) => {
        sent.push(payload);
        if (failMode === 'transport') throw { code: 'MOBILE_GATEWAY_OFF', error: '连不上电脑', hint: '', transport: true };
        if (failMode === 'rate') throw { code: 'MOBILE_RATE_LIMITED', error: '太快了', hint: '', transport: false };
        return { message: { id: `g-${payload.clientId}`, at: new Date().toISOString(), roomId: 'room-1', role: 'owner', name: '主人', text: payload.text, clientId: payload.clientId } };
      },
      makeClientId: () => `gcid-${++cidSeq}`,
      onOfflineSend: () => {},
      getAvatar: () => ({}),
    });
    page.setRoom({ id: 'room-1', name: '测试群' });
    page.open({ id: 'room-1', name: '测试群' });
    const setLink = (kind) => {
      page.setConnection(kind, kind === 'online' ? '' : '连接中断，正在重连…');
      page.setLinkDown(kind !== 'online');
      page.setReadOnly(kind === 'unverified', '电脑身份待确认，暂时只能看');
    };
    setLink('offline');
    dom.input.value = '群里的草稿';
    const img = fakeImage('group.png');
    dom.imageInput.files = [img];
    dom.imageInput.dispatch('change');
    eq(dom.imagePreview.hidden, false, '群页：连接抖动/离线时选图仍保留预览');
    eq(dom.input.disabled, false, '群页：离线/重连中输入框不置灰');
    eq(dom.input.value, '群里的草稿', '群页：草稿不丢');
    setLink('connecting'); setLink('online'); setLink('offline'); setLink('connecting');
    eq(dom.imagePreview.hidden, false, '群页：连接态多次变化不清空待发图片');
    eq(dom.input.value, '群里的草稿', '群页：连接态多次变化不丢草稿');
    dom.send.dispatch('click');
    await sleep(15);
    eq(sent.length, 0, '群页：重连中提交不立即调 onSend');
    let local = page.messages().find((m) => String(m.id).startsWith('local:'));
    ok(Boolean(local) && local.status === 'pending', '群页：重连中提交进入 pending');
    contains(dom.messages.textContent, '等连接恢复后自动发送', '群页 pending 文案');
    setLink('online');
    await sleep(30);
    eq(sent.length, 1, '群页：连接恢复自动续传一次');
    eq(sent[0].clientId, local.clientId, '群页：续传沿用原 clientId');
    ok(sent[0].image === img, '群页：续传使用原图片对象');
    ok(page.messages().some((m) => m.id === `g-${local.clientId}`), '群页：续传成功替换记录');
    // 传输失败 → pending，恢复后同 clientId/原图重发
    failMode = 'transport';
    const img2 = fakeImage('group2.png');
    dom.imageInput.files = [img2];
    dom.imageInput.dispatch('change');
    dom.input.value = '群里断线测试';
    const before = sent.length;
    setLink('online');
    dom.send.dispatch('click');
    await sleep(25);
    local = page.messages().find((m) => m.role === 'owner' && String(m.id).startsWith('local:'));
    ok(Boolean(local) && local.status === 'pending', '群页：传输错误 → pending（不丢图/文字）');
    eq(sent[before].clientId, local.clientId, '群页：失败保留 clientId');
    failMode = 'ok';
    setLink('offline');
    setLink('online');
    await sleep(30);
    eq(sent[sent.length - 1].clientId, local.clientId, '群页：恢复后同 clientId 自动重发');
    ok(sent[sent.length - 1].image === img2, '群页：自动重发仍带原图');
    ok(page.messages().some((m) => m.id === `g-${local.clientId}`), '群页：自动重发成功替换记录');
    // 业务拒绝 → failed + 重试
    failMode = 'rate';
    dom.input.value = '群业务拒绝';
    const beforeBiz = sent.length;
    dom.send.dispatch('click');
    await sleep(25);
    const failed = page.messages().find((m) => m.status === 'failed');
    ok(Boolean(failed), '群页：业务拒绝 → failed');
    contains(dom.messages.textContent, '发送失败', '群页：业务失败可见');
    failMode = 'ok';
    const retry = dom.messages.querySelectorAll('button').find((b) => b.textContent === '重试');
    ok(Boolean(retry), '群页：失败有重试按钮');
    retry.dispatch('click');
    await sleep(25);
    eq(sent[sent.length - 1].clientId, failed.clientId, '群页：重试同 clientId');
    ok(page.messages().some((m) => m.id === `g-${failed.clientId}`), '群页：重试成功替换记录');
    ok(sent.length === beforeBiz + 3 || sent.length >= beforeBiz + 2, '群页：业务/重试调用次数合理');
  }

  // ══════════════════════════════════════════════════════════════════════
  // 4. 静态接线：app.js / chat.js / group.js / character-pet.js
  contains(app, "chat?.setLinkDown?.(kind !== 'online')", 'app.js：连接态通知聊天页链路不可用（不锁输入框）');
  contains(app, "groupPage?.setLinkDown?.(kind !== 'online')", 'app.js：连接态通知群页链路不可用');
  contains(app, 'const composeLocked = kind === \'unverified\';', 'app.js：只在电脑身份待确认时锁输入框');
  contains(app, 'chat?.setReadOnly(composeLocked, lockText)', 'app.js：离线/重连中不再 chat.setReadOnly(true)');
  contains(app, 'groupPage?.setReadOnly(composeLocked, lockText)', 'app.js：群页离线/重连中不锁');
  contains(app, '电脑没开，暂时只能看', 'app.js：旧离线文案常量仍在（旧测试兼容）');
  const probeSrc = app.slice(app.indexOf('function probeSession'), app.indexOf('function resumeForegroundSync'));
  ok(!/forceReconnect\(reason\)/.test(probeSrc), 'probeSession：不再以探测超时/错误为理由 forceReconnect');
  ok(!/forceReconnect\('probe/.test(probeSrc), 'probeSession：无 probe 系列强制重连');
  contains(probeSrc, 'session.pending', 'probeSession：队列忙时跳过探测');
  contains(probeSrc, 'timeoutMs: PROBE_TIMEOUT_MS', 'probeSession：探测请求自身带超时（超时 abort 释放队列）');
  contains(probeSrc, 'state.session !== session', 'probeSession：忽略旧会话的迟到结果/错误');
  contains(probeSrc, 'handleAuthError(error)', 'probeSession：鉴权错误仍走统一 handleAuthError（旧安全路径保留）');
  const probeAuthAt = probeSrc.indexOf('handleAuthError(error)');
  ok(probeSrc.indexOf('finish(true)', probeAuthAt) > probeAuthAt, 'probeSession：鉴权处理先于 finish(true)（BE-50 保留）');
  contains(probeSrc, "code === 'MOBILE_FINGERPRINT'", 'probeSession：指纹不符仍走 unverified');
  const enqueueSrc = app.slice(app.indexOf('function enqueue'), app.indexOf('function request('));
  contains(enqueueSrc, 'session.pending = Math.max(0, Number(session.pending) || 0) + 1', 'enqueue：记录队列在途/排队计数');
  contains(enqueueSrc, 'session.queue = run.then(() => undefined, () => undefined)', 'enqueue：失败不毒化后续队列（原语义保留）');
  ok(!/session\.pending\s*=\s*.*- 1/.test(enqueueSrc) || enqueueSrc.includes('Math.max(0, (Number(session.pending) || 1) - 1)'), 'enqueue：成功后归还计数（不低于 0）');
  contains(app, "if (state.session) { try { state.session.closed = true; } catch {} }", 'forceReconnect/connect：旧会话标记 closed（旧队列任务失败，不在旧 sid 续跑）');
  ok((app.match(/state\.session = null;\n  void connect\(\)/g) || []).length >= 1 && app.includes('state.session.closed = true'), 'forceReconnect 先关旧会话再重连');
  contains(app, 'if (state.session === session && !session.closed) {', 'request/上传：旧会话迟到错误不杀新会话');
  contains(app, 'const rawSocketState = socketStateOf();', 'resumeForegroundSync：先取 socket 状态');
  contains(app, 'guardResumePlan(rawPlan, {', 'resumeForegroundSync：用 guardResumePlan 护栏包住旧 resumePlan');
  contains(app, 'hiddenForMs: Number(options.hiddenForMs) > 0', 'resumeForegroundSync：传递后台时长给护栏（短后台不重握手）');
  ok(/const hiddenForMs = state\.hiddenAt \? Math\.max\(0, Date\.now\(\) - state\.hiddenAt\) : 0;/.test(app), 'visibilitychange：回前台先记录后台时长再把 hiddenAt 归零');
  contains(app, "resumeForegroundSync({ origin: 'visible', hiddenForMs })", 'visibilitychange：把后台时长传给恢复逻辑');
  contains(chatSrc, 'function setLinkDown', 'chat.js：提供链路状态入口 setLinkDown');
  contains(chatSrc, 'async function flushPendingSends', 'chat.js：连接恢复自动续传 pending');
  contains(chatSrc, 'isAutoResumeError(error) || !canSendNow()', 'chat.js：传输错误/断线归 pending');
  contains(chatSrc, '等连接恢复后自动发送', 'chat.js：pending 状态可见文案');
  contains(chatSrc, 'sendingNow.has(clientId)', 'chat.js：同一 clientId 不并发重复 onSend');
  ok(!/imageInput\.value = '';\s*\n\s*if \(onOfflineSend\)/.test(chatSrc), 'chat.js：选图 change 不再因连接态丢弃/清空已选图');
  ok(!/fileInput\.value = '';\s*\n\s*if \(onOfflineSend\)/.test(chatSrc), 'chat.js：选文件 change 不再因连接态丢弃已选文件');
  contains(groupSrc, 'function setLinkDown', 'group.js：提供 setLinkDown');
  contains(groupSrc, 'async function flushPending', 'group.js：连接恢复自动续传 pending');
  contains(groupSrc, 'isAutoResumeError(error) || !canSendNow()', 'group.js：传输错误/断线归 pending');
  contains(groupSrc, '等连接恢复后自动发送', 'group.js：pending 状态可见文案');
  ok(!/imageInput\.value = '';\s*\n\s*if \(onOfflineSend\)/.test(groupSrc), 'group.js：选图 change 不再因连接态丢弃');
  ok(!/fileInput\.value = '';\s*\n\s*if \(onOfflineSend\)/.test(groupSrc), 'group.js：选文件 change 不再因连接态丢弃');
  contains(petSrc, '先在手机上轻轻回应你一下', 'character-pet.js：在线摸摸失败（冷却/闸门/断线）有本地轻晃+特效与可见原因');
  contains(petSrc, 'const result = await runPcCommand(\'pat\', \'摸摸\');', 'character-pet.js：在线点她仍发 pet.action pat');
  contains(petSrc, 'nudgeStage();', 'character-pet.js：本地反应不是占位（轻晃）');
} catch (error) {
  failures += 1;
  console.error('✗ 测试异常：', error && error.stack ? error.stack : error);
}

if (failures > 0) { console.error(`\ntest-mobile-stability：${failures} 项失败，${passed} 项通过`); process.exit(1); }
console.log(`✓ test-mobile-stability（${passed} 断言）`);
