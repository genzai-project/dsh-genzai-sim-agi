/**
 * @file mobile/pages/chat.js
 * @role P65-R7 私聊页：左她/右我各一条气泡 + 32px 头像；气泡里不再有「她/我 · 控制台/手机 · 时刻」
 *       三行小字；时间分段走 ../time-divider.js（间隔 ≥5 分钟/跨天才出现）；思考折叠、图片、
 *       发送中/失败/重试保留；底部功能行（图片/文件/语音通话/视频通话）；长按 500ms 菜单
 *       （复制/收藏/删除本机）；离线只读不变。
 * @exports createChatPage
 * @deps ../ui.js, ../components.js, ../time-divider.js, ../client-core.js（无框架、无内联 style）
 * @note ① 网络/加密全部由 app.js 的 onSend 完成；这里只做页面与发送状态；
 *       ② 同一条消息网络失败用同一 clientId 重试；用户点「重发」才换新 clientId；
 *       ③ 用户内容只用 textContent；缺 DOM 节点时静默降级（旧后端/旧页面不白屏）。
 */

import {
  $, clear, el, formatBytes, scrollBottom, toast, copyText, confirmDialog,
} from '../ui.js';
import { avatar, bubble } from '../components.js';
import { dividerFor, isGrouped } from '../time-divider.js';
import { MESSAGE_MAX_CHARS, UPLOAD_DEFAULT_MAX_BYTES, UPLOAD_MAX_BYTES, UPLOAD_MIMES, isAutoResumeError } from '../client-core.js';

const DELIVERY_TEXT = Object.freeze({
  wait: 'ta 在等你说完，回话会接上',
  steer: '已插话，并进这一回合',
  queue: '已排队，ta 忙完就回',
  queued: '已排队，ta 忙完就回',
  deferred: '已收好，稍后处理',
  buffered: 'ta 在听…（还在等你把话说完）',
});
// P68-R2：这些是**降级文案**，只在真正失败/需要主人知道时用 toast；
// 发送成功的「她在等/她在听」不再弹底部浮层——状态统一由顶栏 `#chat-presence` 显示。

/** 语音/视频通话占位（本轮不做通话本体）。 */
const CALL_PLACEHOLDER = '还没接通，先放这里';

/** 长按多久进菜单（毫秒）。 */
export const LONG_PRESS_MS = 500;

function codepoints(text) {
  return Array.from(String(text ?? ''));
}

function extOf(name = '') {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(String(name).trim());
  return match ? match[1].toLowerCase() : '';
}

/** 文件类型标签（只用于展示，取扩展名前 4 个字符大写）。 */
export function fileBadgeOf(file = {}) {
  const ext = extOf(file.name) || String(file.mime || '').split('/').pop().slice(0, 4);
  return (ext || '文件').toUpperCase().slice(0, 4);
}

/**
 * @param {{root:HTMLElement, onSend:Function, makeClientId:Function, getDevice?:Function,
 *   maxImageBytes?:number, onOpenImage?:Function, onOpenFile?:Function, getOwner?:Function,
 *   getCharacter?:Function, onFavorite?:Function, onDeleteLocal?:Function,
 *   onOfflineSend?:Function}} options
 *   `onSend({text, file, doc, clientId, onProgress})`：app.js 负责压缩/加密/上传/投递；
 *   `getOwner()` → `{nickname, avatar}`；`getCharacter()` → `{name, avatarUrl}`；
 *   `onFavorite(message)`：加入本机收藏；`onDeleteLocal(message)`：只删本机缓存；
 *   `onOpenFile(message)`：下载/打开文件（壳内系统打开器 / 浏览器新标签）。
 */
export function createChatPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createChatPage 需要 root');
  const onSend = typeof options.onSend === 'function' ? options.onSend : async () => { throw { code: 'MOBILE_INTERNAL' }; };
  const makeClientId = typeof options.makeClientId === 'function' ? options.makeClientId : () => String(Date.now());
  const getDevice = typeof options.getDevice === 'function' ? options.getDevice : () => null;
  const onOpenImage = typeof options.onOpenImage === 'function' ? options.onOpenImage : null;
  const onOpenFile = typeof options.onOpenFile === 'function' ? options.onOpenFile : null;
  const getOwner = typeof options.getOwner === 'function' ? options.getOwner : () => ({});
  const getCharacter = typeof options.getCharacter === 'function' ? options.getCharacter : () => ({});
  const onFavorite = typeof options.onFavorite === 'function' ? options.onFavorite : null;
  const onDeleteLocal = typeof options.onDeleteLocal === 'function' ? options.onDeleteLocal : null;
  // P59-R7：电脑没开时只能看不能发；点发送给明确 toast，不发网络请求。
  const onOfflineSend = typeof options.onOfflineSend === 'function' ? options.onOfflineSend : null;

  const composerNode = $('.composer', root);
  const list = $('#messages', root);
  const banner = $('#chat-banner', root);
  const bannerText = $('#chat-banner-text', root);
  const bannerAction = $('#chat-banner-action', root);
  const input = $('#composer-input', root);
  const count = $('#composer-count', root);
  const sendBtn = $('#send-btn', root);
  const imageInput = $('#image-input', root);
  const fileInput = $('#file-input', root);
  const composerStatus = $('#composer-status', root);
  const preview = $('#image-preview', root);
  const previewImg = $('#image-preview-img', root);
  const previewName = $('#image-preview-name', root);
  const docPreview = $('#doc-preview', root);
  const docPreviewName = $('#doc-preview-name', root);
  const statusNode = typeof document !== 'undefined' ? document.getElementById('chat-presence') : null;
  const actionImage = $('#action-image', root);
  const actionFile = $('#action-file', root);
  const actionVoice = $('#action-voice', root);
  const actionVideo = $('#action-video', root);
  const menu = typeof document !== 'undefined' ? document.getElementById('msg-menu') : null;
  const menuCopy = typeof document !== 'undefined' ? document.getElementById('msg-menu-copy') : null;
  const menuFavorite = typeof document !== 'undefined' ? document.getElementById('msg-menu-favorite') : null;
  const menuDelete = typeof document !== 'undefined' ? document.getElementById('msg-menu-delete') : null;
  const menuCancel = typeof document !== 'undefined' ? document.getElementById('msg-menu-cancel') : null;
  const menuBackdrop = typeof document !== 'undefined' ? document.getElementById('msg-menu-backdrop') : null;

  const messages = [];
  const byId = new Map();
  const files = new Map();      // clientId -> 待发图片 File
  const docs = new Map();       // clientId -> 待发文件 File
  const previews = new Map();   // messageId -> 图片 blob URL
  const fileUrls = new Map();   // messageId -> 文件 blob URL（打开过一次就记住）
  let pendingImage = null;
  let pendingDoc = null;
  let pendingPreviewUrl = '';
  let maxImageBytes = Math.max(64 * 1024, Number(options.maxImageBytes) || UPLOAD_DEFAULT_MAX_BYTES);
  let connection = { kind: 'connecting', text: '连接中…', actionLabel: '', action: null, short: '' };
  let mainState = null;
  let pacing = null;
  let room = null;
  // P74-S5 R15 → P77-S10：typing 是宿主 SSE 推来的 ephemeral 状态（只在内存、不入库、不耗 token）。
  // 它不再画在消息列表底部，只作为顶部唯一状态位 `#chat-presence` 的一个输入（见 statusView 的优先级）。
  let typing = false;
  function setTyping(on) {
    const next = on === true;
    if (next === typing) return;
    typing = next;
    // 只刷新顶部状态标签，不重绘消息列表（也不会把列表滚动位置带跑）。
    refreshStatusLabel();
  }
  let readOnly = false;
  let readOnlyText = '';
  let menuMessage = null;
  // P68-R1：回前台探测时的临时顶栏字（「接一下…」），只在内存；探测结束清空。
  let resumeHint = '';
  // P72-S7-fix3：正在 onSend 的 clientId（防止自动续传与手动重试并发重复发同一条）；传输抖动失败保留 pending。
  const sendingNow = new Set();
  // 链路不可用（由 app.js 的 setChatConnection → setLinkDown 通知）：此时新消息进 pending，连接恢复自动续传。
  // 与 connection.kind 解耦（保留旧测试直接用 setReadOnly(false) 后立即发送的语义）。
  let linkDown = false;

  /**
   * P59-R7：离线只读。输入框/发送/选图一起置灰，底部状态位写「电脑没开，暂时只能看」。
   * @param {boolean} value
   * @param {string} [text]
   */
  function setReadOnly(value, text = '') {
    const previousText = readOnlyText;
    readOnly = value === true;
    readOnlyText = readOnly ? (String(text || '电脑没开，暂时只能看')) : '';
    if (composerNode) composerNode.classList.toggle('is-readonly', readOnly);
    if (input) {
      input.disabled = readOnly;
      input.setAttribute('placeholder', readOnly ? '电脑没开，暂时只能看' : '和 ta 说点什么…');
    }
    if (sendBtn) sendBtn.disabled = readOnly;
    for (const node of [imageInput, fileInput]) if (node) node.disabled = readOnly;
    for (const node of [$('.image-pick', root), actionImage, actionFile, actionVoice, actionVideo]) {
      if (node) node.classList.toggle('is-disabled', readOnly);
    }
    if (readOnly) {
      setComposerStatus(readOnlyText);
    } else if (composerStatus && previousText && composerStatus.textContent === previousText) {
      setComposerStatus('');
    }
    refreshStatusLabel();
    if (!readOnly && !linkDown) void flushPendingSends();
  }

  /** 输入岛底部的一行状态：压缩/上传进度、发送状态（不写内联 style）。 */
  function setComposerStatus(text) {
    if (!composerStatus) return;
    const value = String(text || '').trim();
    composerStatus.textContent = value;
    composerStatus.hidden = !value;
  }

  /** P72-S7-fix3：只有「已连上且没被锁只读」才直接发；断线/重连中提交会留在本地 pending，恢复后自动续传。 */
  function canSendNow() {
    return readOnly !== true && linkDown !== true;
  }

  /** app.js：当前传输链路是否不可用（offline/connecting/unverified）；false 时自动续传 pending。 */
  function setLinkDown(down) {
    const next = down === true;
    const changed = next !== linkDown;
    linkDown = next;
    // P74-S5 R15 → P77-S10：断线/链路异常 → 立刻撤掉“ta 正在输入…”（不伪造在线/输入/思考）。
    if (linkDown && typing) typing = false;
    if (changed || linkDown) refreshStatusLabel();
    if (!linkDown && canSendNow()) void flushPendingSends();
  }

  /** 服务端 `status.pacing`（缓冲中/已发出）→ 顶栏状态字；不在本地猜。 */
  function setPacing(value) {
    pacing = value && typeof value === 'object' ? value : null;
    refreshStatusLabel();
  }

  function setRoom(value) {
    const next = value && typeof value === 'object' ? value : null;
    const prevId = String(room?.id ?? room?.characterId ?? '');
    const nextId = String(next?.id ?? next?.characterId ?? '');
    room = next;
    // 切房：上一间的 ephemeral 输入态不能跟到新房间；由宿主重新推 typing 才显示。
    if (prevId && nextId && prevId !== nextId && typing) {
      typing = false;
      refreshStatusLabel();
    }
  }

  /**
   * P77-S10：顶部唯一状态位 `#chat-presence` 的单一真值模型（纯派生，不写状态、不猜）。
   * 优先级（高 → 低）：
   *   1. 连接/恢复类：回前台探测提示 → 非 online（未验证 / 离线 / 连接中）或 linkDown；
   *   2. 主循环未知（没有 mainState / running 不是布尔）→ 中性「无法确认」；
   *   3. 主循环启动中 → 提示；运行中关闭（running=false）→ 中性「ta 不在」；
   *   4. SSE typing=true（此时连接正常、主循环运行中）→ 蓝色「ta 正在输入…」；
   *   5. 服务端 pacing.buffering（等主人把话说完）→ 蓝色「ta 正在等你把话说完」；
   *   6. 主循环 turnActive → 蓝色「ta 正在思考…」；
   *   7. 在线空闲 → 绿色「在线」。
   * 断线/未验证/切房/重载/发送完成时由 setConnection / setLinkDown / setTyping / reset 撤下 typing；
   * 连接异常优先于一切主循环/输入/思考态，绝不显示假输入/假思考。
   */
  function statusView() {
    // 1) 连接 / 恢复类永远优先：不显示输入/思考/在线。
    // P68-R1：回前台的「接一下…」只是连接恢复探测提示，探测完（setResumeHint('')）恢复常规状态。
    if (resumeHint) return { text: resumeHint, kind: 'warn', title: '正在确认和电脑的连接' };
    if (connection.kind === 'offline') {
      return { text: connection.short || '离线', kind: 'off', title: connection.text || readOnlyText || '电脑没开' };
    }
    if (connection.kind === 'unverified') {
      return { text: connection.short || '待确认', kind: 'warn', title: connection.text || readOnlyText || '电脑身份待确认' };
    }
    if (linkDown) {
      return { text: connection.short || '连接中', kind: 'warn', title: '和电脑的连接断开了，正在重连' };
    }
    if (connection.kind !== 'online') {
      return { text: connection.short || '连接中', kind: 'warn', title: connection.text || '正在连电脑' };
    }
    // 2) 主循环真值：没有数据 / running 不是布尔 = 无法确认（中性，不假装在线也不假装关闭）。
    const running = mainState && typeof mainState.running === 'boolean' ? mainState.running : null;
    if (running === null) {
      return { text: '无法确认', kind: 'off', title: '读不到主循环状态，无法确认 ta 在不在' };
    }
    // 3) 启动中 / 已关闭（启动提示优先于残留的 running=false）。
    if (mainState.starting === true) {
      return { text: '启动中', kind: 'warn', title: 'ta 正在启动，稍等一下' };
    }
    if (running === false) {
      return { text: 'ta 不在', kind: 'off', title: 'ta 不在：主循环关着' };
    }
    // 4) 正在输入：只有连接正常、主循环运行中（未关闭/未启动）才认 SSE typing=true。
    if (typing) return { text: 'ta 正在输入…', kind: 'busy', title: 'ta 正在输入…' };
    // 5) 缓冲等待：服务端说还在等主人把话说完（不本地猜）。
    if (pacing && pacing.buffering === true) {
      return { text: 'ta 正在等你把话说完', kind: 'busy', title: 'ta 正在等你把话说完' };
    }
    // 6) 主循环正在跑这一回合。
    if (mainState.turnActive === true) {
      return { text: 'ta 正在思考…', kind: 'busy', title: 'ta 正在思考…' };
    }
    // 7) 在线空闲。
    return { text: '在线', kind: 'on', title: '已连接，主循环正常' };
  }

  function refreshStatusLabel() {
    if (!statusNode) return;
    const view = statusView();
    statusNode.className = `topbar-status is-${view.kind}`;
    statusNode.textContent = view.text;
    statusNode.title = view.title;
  }

  /** 只有连接异常/离线才用一条细提示（不挡消息区，也不再显示 pacing 横幅）。 */
  function refreshBanner() {
    if (!banner || !bannerText) return;
    const canAct = Boolean(connection.actionLabel && typeof connection.action === 'function');
    if (bannerAction) {
      bannerAction.hidden = !canAct;
      bannerAction.textContent = canAct ? connection.actionLabel : '';
      // 用 onclick 而不是 addEventListener：状态每变一次都会重设，不会叠监听。
      bannerAction.onclick = canAct ? () => { try { connection.action(); } catch {} } : null;
    }
    if (connection.kind === 'online') { banner.hidden = true; return; }
    if (connection.kind === 'unverified') {
      banner.hidden = false;
      banner.className = 'banner is-warn banner-thin';
      bannerText.textContent = connection.text;
      return;
    }
    banner.hidden = false;
    banner.className = `banner ${connection.kind === 'offline' ? 'is-bad' : 'is-info'} banner-thin`;
    bannerText.textContent = String(connection.text || (connection.kind === 'offline' ? '电脑没开' : '正在连电脑…'));
  }

  function scroll(force = false) {
    scrollBottom(list, { force });
  }

  function updateCount() {
    if (!count) return;
    const size = codepoints(input?.value || '').length;
    count.textContent = `${size}/${MESSAGE_MAX_CHARS}`;
    count.classList.toggle('over', size > MESSAGE_MAX_CHARS);
    // P65-R18-fix5：字数默认不显示，只有接近上限（90%）才提示。
    count.hidden = size <= MESSAGE_MAX_CHARS * 0.9;
  }

  function clearPreview() {
    if (pendingPreviewUrl) { try { URL.revokeObjectURL(pendingPreviewUrl); } catch {} }
    pendingPreviewUrl = '';
    pendingImage = null;
    if (preview) preview.hidden = true;
    if (previewImg) previewImg.removeAttribute('src');
    if (previewName) previewName.textContent = '';
    if (imageInput) imageInput.value = '';
  }

  function clearDocPreview() {
    pendingDoc = null;
    if (docPreview) docPreview.hidden = true;
    if (docPreviewName) docPreviewName.textContent = '';
    if (fileInput) fileInput.value = '';
  }

  function showPreview(file) {
    pendingImage = file;
    if (pendingPreviewUrl) { try { URL.revokeObjectURL(pendingPreviewUrl); } catch {} }
    pendingPreviewUrl = URL.createObjectURL(file);
    if (previewImg) previewImg.src = pendingPreviewUrl;
    if (previewName) previewName.textContent = `${file.type.replace('image/', '').toUpperCase()} · ${formatBytes(file.size)}`;
    if (preview) preview.hidden = false;
  }

  function showDocPreview(file) {
    pendingDoc = file;
    if (docPreviewName) docPreviewName.textContent = `${file.name || '文件'} · ${formatBytes(file.size)}`;
    if (docPreview) docPreview.hidden = false;
  }

  function emptyNode() {
    return el('div', {
      className: 'empty',
      children: [
        el('b', { text: '还没有消息' }),
        el('span', { text: '跟 ta 说第一句吧。ta 忙的时候会排队，不会丢。' }),
      ],
    });
  }

  function thinkingNode(message) {
    const seconds = Math.max(0, Number(message.thinkingMs) || 0) / 1000;
    const summary = seconds > 0 ? `思考过程（${seconds.toFixed(seconds >= 10 ? 0 : 1)} 秒）` : '思考过程';
    const details = el('details', { className: 'thinking' });
    details.append(
      el('summary', { text: summary }),
      el('div', { className: 'thinking-body', text: String(message.thinking || '') }),
    );
    return details;
  }

  function imageNode(message) {
    const holder = el('div', { className: 'msg-image' });
    const own = message.role === 'owner';
    const url = previews.get(message.id) || message.localPreviewUrl || '';
    if (url) {
      const image = el('img', { className: 'msg-image-thumb', attrs: { alt: '图片', src: url, loading: 'lazy' } });
      holder.append(image);
      return holder;
    }
    const image = message.image || {};
    const label = own ? '图片' : 'ta 发来的图片';
    holder.append(
      el('div', { className: 'msg-image-placeholder', children: [
        el('span', { className: 'msg-image-icon', text: '▣' }),
        el('span', { text: `${label} · ${formatBytes(image.bytes) || '未知大小'}` }),
      ] }),
    );
    if (own) {
      holder.append(el('div', { className: 'msg-image-note', text: '手机图片' }));
      return holder;
    }
    // P56-R6b：她发来的图片按需从电脑取回（加密），点了才下载。
    const open = el('button', {
      className: 'btn btn-small msg-image-open', text: '查看图片', attrs: { type: 'button' },
    });
    open.addEventListener('click', () => {
      if (typeof onOpenImage === 'function') onOpenImage(message);
    });
    holder.append(el('div', { className: 'msg-image-actions', children: [open] }));
    holder.append(el('div', { className: 'msg-image-note', text: '点「查看图片」从电脑取回（加密传输）' }));
    return holder;
  }

  /**
   * P65-R8：文件气泡（名字/大小/类型 + 打开）。不显示任何宿主路径。
   * 浏览器里 blob URL 新标签打开；壳里由 app.js 交给系统打开器。
   */
  function fileNode(message) {
    const file = message.file || {};
    const own = message.role === 'owner';
    const name = String(file.name || '文件');
    const card = el('div', { className: `msg-file is-${own ? 'own' : 'her'}` });
    const icon = el('span', {
      className: 'msg-file-icon',
      text: fileBadgeOf({ name, mime: file.mime }),
      attrs: { 'aria-hidden': 'true' },
    });
    const body = el('span', { className: 'msg-file-body' });
    body.append(el('span', { className: 'msg-file-name', text: name }));
    body.append(el('span', { className: 'msg-file-meta', text: formatBytes(file.bytes) || '文件' }));
    const open = el('button', {
      className: 'btn btn-small msg-file-open', text: '打开', attrs: { type: 'button' },
    });
    open.addEventListener('click', () => {
      if (typeof onOpenFile === 'function') onOpenFile(message);
      else toast('文件打开方式还没接好；电脑端更新后再试', 'warn');
    });
    card.append(icon, body, open);
    return card;
  }

  function failedNode(message) {
    const error = message.error || {};
    const wrap = el('div', { className: 'msg-failed' });
    const code = error.code ? ` [${error.code}]` : '';
    wrap.append(el('div', { className: 'msg-error', text: `发送失败：${error.error || '没发出去'}${error.hint ? `（${error.hint}）` : ''}${code}` }));
    const actions = el('div', { className: 'msg-actions' });
    const retry = el('button', { className: 'btn btn-small', text: '重试', attrs: { type: 'button' } });
    retry.addEventListener('click', () => retryMessage(message, 'same'));
    const resend = el('button', { className: 'btn btn-small btn-ghost', text: '重发', attrs: { type: 'button' } });
    resend.addEventListener('click', () => retryMessage(message, 'new'));
    actions.append(retry, resend);
    wrap.append(actions);
    return wrap;
  }

  /** 头像：她用角色头像（没有就首字），我用本机主人资料（没有就「主」）。 */
  function avatarOf(message) {
    const own = message.role === 'owner';
    if (own) {
      const owner = getOwner() || {};
      return avatar({ name: owner.nickname || '主人', url: owner.avatar || '', size: 'sm', className: 'msg-avatar' });
    }
    const character = getCharacter() || {};
    return avatar({ name: character.name || room?.name || 'ta', url: character.avatarUrl || '', size: 'sm', className: 'msg-avatar' });
  }

  function messageNode(message, { grouped = false } = {}) {
    const own = message.role === 'owner';
    const side = own ? 'right' : 'left';
    const content = [];
    if (message.thinking) content.push(thinkingNode(message));
    if (message.image) content.push(imageNode(message));
    if (message.file) content.push(fileNode(message));
    if (message.text) content.push(el('div', { className: 'msg-text', text: String(message.text) }));
    if (own && message.status === 'sending') content.push(el('div', { className: 'msg-status', text: '发送中…' }));
    // P72-S7-fix3：连接抖动/重连中不丢消息：留在本地待发队列，连上后用同一 clientId/原文件自动重发。
    if (own && message.status === 'pending') content.push(el('div', { className: 'msg-status', text: '等连接恢复后自动发送…' }));
    if (own && message.status === 'failed') content.push(failedNode(message));
    const row = bubble({
      side,
      avatarNode: avatarOf(message),
      children: content,
      className: `msg ${own ? 'msg-owner' : 'msg-her'}${grouped ? ' is-grouped' : ''}`,
      label: own ? '我说的' : 'ta 说的',
    });
    bindLongPress(row, message);
    return row;
  }

  function nearBottom() {
    if (!list) return true;
    return list.scrollHeight - list.scrollTop - list.clientHeight < 96;
  }

  function render() {
    if (!list) return;
    // P59-R7：重连/新记录重绘时保留已读位置——在底部就跟随，向上翻历史就不动。
    const stick = nearBottom();
    const previousTop = list.scrollTop || 0;
    clear(list);
    // P77-S10：消息区不再有底部「正在输入」行（typing 统一在顶部 #chat-presence）。
    if (!messages.length) { list.append(emptyNode()); return; }
    let previous = null;
    for (const message of messages) {
      // 日期/时刻：纯函数判定（间隔 ≥5 分钟、跨天、同一分钟不重复）。
      const divider = dividerFor(previous, message);
      if (divider.show) {
        list.append(el('div', {
          className: `day-sep msg-divider is-${divider.kind}`,
          text: divider.text,
          attrs: { 'data-day': divider.day, 'data-clock': divider.clock },
        }));
      }
      list.append(messageNode(message, { grouped: isGrouped(previous, message) }));
      previous = message;
    }
    if (stick) list.scrollTop = list.scrollHeight;
    else list.scrollTop = previousTop;
  }

  // ── 长按菜单（复制 / 收藏 / 删除本机）──────────────────────────────────
  function closeMenu() {
    menuMessage = null;
    if (menu) menu.hidden = true;
  }

  function openMenu(message) {
    if (!message) return;
    menuMessage = message;
    if (!menu) {
      // 没有菜单 DOM（旧页面/测试替身）→ 给一个最常用的动作，不让长按变哑巴。
      void copyMessage(message);
      return;
    }
    if (menuFavorite) {
      const favorite = (message.text || message.file?.name || message.image ? true : false);
      menuFavorite.hidden = !favorite;
      menuFavorite.disabled = !favorite;
    }
    if (menuDelete) menuDelete.disabled = !String(message.id || '').startsWith('local:') && message.role !== 'owner';
    if (menuCopy) menuCopy.disabled = !String(message.text || '').trim();
    menu.hidden = false;
  }

  function bindLongPress(node, message) {
    let timer = null;
    const cancel = () => {
      if (timer) { clearTimeout(timer); timer = null; }
    };
    node.addEventListener('pointerdown', (event) => {
      if (event && event.pointerType === 'mouse' && Number(event.button) !== 0) return;
      cancel();
      timer = setTimeout(() => { timer = null; openMenu(message); }, LONG_PRESS_MS);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave', 'pointermove']) {
      node.addEventListener(type, cancel);
    }
    node.addEventListener('contextmenu', (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      cancel();
      openMenu(message);
    });
  }

  async function copyMessage(message) {
    const text = String(message?.text || '').trim();
    if (!text) { toast('这条没有可以复制的正文', 'warn'); return; }
    const done = await copyText(text);
    toast(done ? '已复制' : '复制失败，长按正文手动选', done ? 'ok' : 'error');
  }

  function favoriteMessage(message) {
    if (!message) return;
    if (typeof onFavorite === 'function') onFavorite(message);
    else toast('收藏还没接好；电脑端更新后可用', 'warn');
  }

  async function deleteMessageLocal(message) {
    if (!message?.id) return;
    const ok = await confirmDialog({
      title: '删除这条消息？',
      body: '只删这台手机上的这一条；电脑上的聊天记录和 ta 的记忆都不动。',
      confirmText: '删除', danger: true,
    });
    if (!ok) return;
    removeMessage(message.id);
    if (typeof onDeleteLocal === 'function') onDeleteLocal(message);
    render();
    toast('只删了这台手机上的这条', 'ok');
  }

  function sorted() {
    messages.sort((a, b) => {
      const left = Date.parse(a?.at) || Number(a?.order) || 0;
      const right = Date.parse(b?.at) || Number(b?.order) || 0;
      return left - right;
    });
  }

  function trim() {
    while (messages.length > 500) {
      const removed = messages.shift();
      if (removed) byId.delete(removed.id);
    }
  }

  function putMessage(message, { renderNow = true } = {}) {
    if (!message || !message.id) return null;
    const existing = byId.get(message.id);
    if (existing) {
      Object.assign(existing, message);
      if (renderNow) render();
      return existing;
    }
    messages.push(message);
    byId.set(message.id, message);
    sorted();
    trim();
    if (renderNow) render();
    return message;
  }

  function removeMessage(id) {
    const index = messages.findIndex((item) => item.id === id);
    if (index >= 0) messages.splice(index, 1);
    byId.delete(id);
    const url = previews.get(id) || fileUrls.get(id);
    if (url) { try { URL.revokeObjectURL(url); } catch {} }
    previews.delete(id);
    fileUrls.delete(id);
  }

  /** P56-R6b：这条消息是否已经有可显示的图片 URL（blob）。 */
  function hasImageUrl(id) {
    return Boolean(previews.get(id));
  }

  /** P56-R6b：她发来的图片解密成功 → 记 blob URL 并重绘（URL 只在内存，不写 IndexedDB）。 */
  function setImageUrl(id, url) {
    if (!id || !url) return false;
    const old = previews.get(id);
    if (old && old !== url) { try { URL.revokeObjectURL(old); } catch {} }
    previews.set(id, url);
    render();
    return true;
  }

  /** R8：文件打开/下载成功 → 记 blob URL（同一消息重开不重复下载）。 */
  function setFileUrl(id, url) {
    if (!id || !url) return false;
    fileUrls.set(id, url);
    return true;
  }

  function getFileUrl(id) {
    return fileUrls.get(id) || '';
  }

  function localMessage({ text, image, doc, clientId }) {
    const device = getDevice() || {};
    const message = {
      id: `local:${clientId}`,
      role: 'owner',
      text,
      at: new Date().toISOString(),
      source: 'mobile',
      deviceId: String(device.deviceId || ''),
      clientId,
      status: 'sending',
    };
    if (image) message.image = { id: `local:${clientId}`, mime: image.type, bytes: image.size };
    if (doc) message.file = { id: `local:${clientId}`, name: doc.name, mime: doc.type, bytes: doc.size };
    return message;
  }

  /**
   * 发送一条本地占位消息。
   * P72-S7-fix3：
   * - 当前不在线（connecting/offline/probe）→ 不调用 onSend，消息置 pending（连接恢复后由 flushPendingSends 自动续传）；
   * - onSend 期间断线/传输抖动（isAutoResumeError）→ 同样保留 pending，不判失败、不清文件/文字；
   * - 服务端明确拒绝 → 仍走 failed + 重试/重发（同 clientId/换新 id 语义不变）；
   * - 同一 clientId 同一时间只允许一个 onSend（自动续传与手动重试不并发重复）。
   */
  async function sendLocal(message, { changeClientId = false } = {}) {
    if (!message) return false;
    if (changeClientId) {
      const oldId = message.clientId;
      const nextId = makeClientId();
      message.clientId = nextId;
      message.id = `local:${nextId}`;
      if (files.has(oldId)) { files.set(nextId, files.get(oldId)); files.delete(oldId); }
      if (docs.has(oldId)) { docs.set(nextId, docs.get(oldId)); docs.delete(oldId); }
      if (previews.has(`local:${oldId}`)) previews.delete(`local:${oldId}`);
    }
    const clientId = String(message.clientId || '');
    if (!clientId || sendingNow.has(clientId)) return false;
    if (message.image && files.has(clientId) && !previews.has(message.id)) {
      try {
        const url = URL.createObjectURL(files.get(clientId));
        previews.set(message.id, url);
        message.localPreviewUrl = url;
      } catch { /* 预览失败不挡发送 */ }
    }
    message.error = null;
    if (!canSendNow()) {
      message.status = 'pending';
      render();
      scroll(true);
      return false;
    }
    sendingNow.add(clientId);
    message.status = 'sending';
    render();
    scroll(true);
    const file = files.get(clientId) || null;
    const doc = docs.get(clientId) || null;
    try {
      setComposerStatus(doc ? '正在发送文件…' : file ? '正在准备图片…' : '发送中…');
      const result = await onSend({
        text: message.text,
        file,
        doc,
        clientId,
        onProgress: (progress) => {
          const text = String(progress?.text || '').trim();
          if (text) setComposerStatus(text);
        },
      });
      setComposerStatus('');
      if (result && result.message) {
        resolveSend({ clientId, ok: true, message: result.message, delivery: result.delivery });
      } else {
        // P57-R13：服务端先回 buffered（她在听），记录要等合并后通过 SSE 补下来。
        const delivery = result?.delivery || null;
        if (delivery?.mode) {
          if (delivery.mode === 'buffered') {
            setPacing({ buffering: true, count: Number(delivery.count) || 1, flushAt: Number(delivery.flushAt) || 0 });
          } else {
            setPacing({ buffering: false });
          }
          // P68-R2：不再弹「她在等/她在听」底部浮层；状态只由顶栏（pacing → 她在等待…）显示。
        }
        message.status = 'sent';
        render();
      }
      return true;
    } catch (error) {
      setComposerStatus('');
      const detail = {
        code: String(error?.code || 'MOBILE_INTERNAL'),
        error: String(error?.error || '没发出去'),
        hint: String(error?.hint || ''),
        transport: error?.transport === true,
      };
      if (isAutoResumeError(error) || !canSendNow()) {
        // 传输抖动/断线：保留 pending + 原文件/文字/同一 clientId，恢复在线后自动重发（服务端 10 分钟按 clientId 幂等）。
        message.status = 'pending';
        message.error = detail;
        message.pendingSince = Date.now();
        setComposerStatus('连接中断，恢复后会自动重试这条');
        render();
        scroll(true);
        return false;
      }
      message.status = 'failed';
      message.error = detail;
      render();
      scroll(true);
      toast(message.error.error, 'error');
      return false;
    } finally {
      sendingNow.delete(clientId);
    }
  }

  /** 连接恢复后把 pending 消息按原顺序逐条续传（同一 clientId/原文件；服务端幂等不重复上屏）。 */
  async function flushPendingSends() {
    if (!canSendNow()) return 0;
    let sent = 0;
    for (const message of [...messages]) {
      if (!canSendNow()) break;
      if (!message || message.role !== 'owner' || message.status !== 'pending') continue;
      if (sendingNow.has(String(message.clientId || ''))) continue;
      const ok = await sendLocal(message);
      if (ok) sent += 1;
    }
    return sent;
  }

  function submit() {
    if (readOnly) {
      if (onOfflineSend) onOfflineSend();
      else toast(readOnlyText || '电脑没开，暂时只能看', 'error');
      return;
    }
    const raw = String(input?.value || '');
    const text = raw.trim() || (pendingDoc ? `（文件：${pendingDoc.name || '文件'}）` : pendingImage ? '（图片）' : '');
    const size = codepoints(text).length;
    if (!size) { toast('先写点什么，或选一张图/一个文件', 'error'); input?.focus(); return; }
    if (size > MESSAGE_MAX_CHARS) { toast(`正文最长 ${MESSAGE_MAX_CHARS} 字`, 'error'); return; }
    const clientId = makeClientId();
    const image = pendingImage;
    const doc = pendingDoc;
    if (image) files.set(clientId, image);
    if (doc) docs.set(clientId, doc);
    const message = localMessage({ text, image, doc, clientId });
    if (image) {
      const url = URL.createObjectURL(image);
      previews.set(message.id, url);
      message.localPreviewUrl = url;
    }
    putMessage(message, { renderNow: false });
    render();
    scroll(true);
    if (input) input.value = '';
    updateCount();
    clearPreview();
    clearDocPreview();
    sendLocal(message);
  }

  function retryMessage(message, mode) {
    if (!message || (message.status !== 'failed' && message.status !== 'pending')) return;
    if (readOnly) {
      if (onOfflineSend) onOfflineSend();
      else toast(readOnlyText || '电脑没开，暂时只能看', 'error');
      return;
    }
    if (mode === 'new') {
      const oldId = message.clientId;
      const nextId = makeClientId();
      message.clientId = nextId;
      message.id = `local:${nextId}`;
      if (files.has(oldId)) { files.set(nextId, files.get(oldId)); files.delete(oldId); }
      if (docs.has(oldId)) { docs.set(nextId, docs.get(oldId)); docs.delete(oldId); }
      byId.delete(`local:${oldId}`);
      byId.set(message.id, message);
    }
    sendLocal(message);
  }

  /**
   * 处理发送回执（HTTP 响应或 SSE `result`）。
   * @param {{clientId:string, ok:boolean, message?:object, delivery?:string, error?:object}} result
   */
  function resolveSend(result = {}) {
    const clientId = String(result.clientId || '');
    if (!clientId) return;
    const local = byId.get(`local:${clientId}`);
    if (result.ok === true && result.message) {
      const record = { ...result.message };
      if (local) {
        const url = local.localPreviewUrl || previews.get(local.id) || '';
        if (previews.has(local.id)) previews.delete(local.id); // 转给记录，不要 revoke
        removeMessage(local.id);
        if (url) record.localPreviewUrl = url;
      }
      putMessage(record);
      files.delete(clientId);
      docs.delete(clientId);
      // P68-R2：发送成功不再弹底部提示（DELIVERY_TEXT 保留作降级文案）；顶栏负责状态。
      scroll(true);
      return;
    }
    if (!local) return;
    local.status = 'failed';
    local.error = {
      code: String(result.error?.code || 'MOBILE_INTERNAL'),
      error: String(result.error?.error || '没发出去'),
      hint: String(result.error?.hint || ''),
      transport: result.error?.transport === true,
    };
    render();
    scroll(true);
    toast(local.error.error, 'error');
  }

  /** 合并一条她的/别人的/自己的记录（按 id 去重）。 */
  function addRecord(record, { renderNow = true } = {}) {
    if (!record || !record.id) return null;
    const local = record.clientId ? byId.get(`local:${record.clientId}`) : null;
    if (local && local.id !== record.id) {
      const url = local.localPreviewUrl || previews.get(local.id) || '';
      if (previews.has(local.id)) previews.delete(local.id); // 转给记录，不要 revoke
      removeMessage(local.id);
      if (url) record.localPreviewUrl = url;
    }
    const exists = byId.get(record.id);
    if (exists) {
      Object.assign(exists, record);
      if (renderNow) render();
      return exists;
    }
    return putMessage(record, { renderNow });
  }

  /** 初始缓存：不重复写存储，只渲染。P63-R1：已在内存里的同 id 记录不重复插入（切角色/同步竞态）。 */
  function loadCached(rows) {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row?.id || byId.has(row.id)) continue;
      messages.push(row);
      byId.set(row.id, row);
    }
    sorted();
    trim();
    render();
    scroll(true);
  }

  function lastRecordId() {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message && message.id && !String(message.id).startsWith('local:')) return message.id;
    }
    return '';
  }

  /** 首屏角色列表用：最后一条非本地消息。 */
  function lastMessage() {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message && message.id && !String(message.id).startsWith('local:')) return message;
    }
    return null;
  }

  /**
   * @param {string} kind
   * @param {string} text 横幅上的完整原因（不截断太狠）
   * @param {string} [actionLabel] 横幅上的手动重试按钮文字
   * @param {Function|null} [action] 点按钮的动作
   * @param {string} [short] 顶栏状态小字（短；默认按 kind 给「离线/连接中」）
   */
  function setConnection(kind, text, actionLabel = '', action = null, short = '') {
    connection = { kind, text, actionLabel, action, short: String(short || '') };
    // P74-S5 R15 → P77-S10：连接断开/重连中/未验证 → 撤掉“ta 正在输入…”（重连后由宿主重新推送才显示）。
    if (String(kind) !== 'online' && typing) typing = false;
    refreshBanner();
    refreshStatusLabel();
    // P72-S7-fix3：连接恢复（online）→ 自动续传断线/选图期间留下的 pending 消息（原 clientId/原文件）。
    if (connection.kind === 'online' && !linkDown && !readOnly) void flushPendingSends();
  }

  /** P68-R1：回前台探测期间顶栏临时显示「接一下…」；传空串恢复。 */
  function setResumeHint(text) {
    const value = String(text || '');
    if (resumeHint === value) return;
    resumeHint = value;
    refreshStatusLabel();
  }

  function setMainState(main) {
    mainState = main && typeof main === 'object' ? main : null;
    refreshStatusLabel();
  }

  function setContext() {
    // 设备/图片上限/主人资料变化时刷新本地状态；已有消息保留。
    refreshBanner();
    refreshStatusLabel();
    render();
  }

  function setImageMaxBytes(value) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 64 * 1024) maxImageBytes = Math.min(n, UPLOAD_MAX_BYTES);
  }

  /** P57-R13：服务端已发出/失败 → 去掉这批本地占位（合并成的一轮记录会按第一条 clientId 补下来）。 */
  function dropBuffered(clientIds, keepClientId = '') {
    const ids = new Set((Array.isArray(clientIds) ? clientIds : []).map(String).filter(Boolean));
    if (!ids.size) return 0;
    let removed = 0;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (!message || message.role !== 'owner') continue;
      if (!String(message.id || '').startsWith('local:')) continue;
      if (!ids.has(String(message.clientId || ''))) continue;
      if (keepClientId && String(message.clientId) === String(keepClientId)) continue;
      removeMessage(message.id);
      removed += 1;
    }
    if (removed) render();
    return removed;
  }

  /** P57-R13：服务端合并失败（例如主循环关着）→ 本地占位改回“失败”，可重试。 */
  function markClientFailed(clientIds, error = {}) {
    const ids = new Set((Array.isArray(clientIds) ? clientIds : []).map(String).filter(Boolean));
    if (!ids.size) return 0;
    let changed = 0;
    for (const message of messages) {
      if (!message || message.role !== 'owner') continue;
      if (!ids.has(String(message.clientId || ''))) continue;
      message.status = 'failed';
      message.error = {
        code: String(error.code || 'MOBILE_INTERNAL'),
        error: String(error.error || '没发出去'),
        hint: String(error.hint || ''),
      };
      changed += 1;
    }
    if (changed) render();
    return changed;
  }

  function reset() {
    for (const url of previews.values()) { try { URL.revokeObjectURL(url); } catch {} }
    for (const url of fileUrls.values()) { try { URL.revokeObjectURL(url); } catch {} }
    previews.clear();
    fileUrls.clear();
    files.clear();
    docs.clear();
    messages.length = 0;
    byId.clear();
    room = null;
    pacing = null;
    typing = false;
    closeMenu();
    setComposerStatus('');
    clearPreview();
    clearDocPreview();
    render();
    refreshStatusLabel();
  }

  // ── 事件 ───────────────────────────────────────────────────────────────
  if (input) {
    input.addEventListener('input', updateCount);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        submit();
      }
    });
  }
  if (sendBtn) sendBtn.addEventListener('click', submit);
  const imageCancel = $('#image-cancel', root);
  if (imageCancel) imageCancel.addEventListener('click', clearPreview);
  const docCancel = $('#doc-cancel', root);
  if (docCancel) docCancel.addEventListener('click', clearDocPreview);
  if (actionImage) {
    actionImage.addEventListener('click', () => {
      if (readOnly) { if (onOfflineSend) onOfflineSend(); else toast(readOnlyText, 'error'); return; }
      imageInput?.click?.();
    });
  }
  if (actionFile) {
    actionFile.addEventListener('click', () => {
      if (readOnly) { if (onOfflineSend) onOfflineSend(); else toast(readOnlyText, 'error'); return; }
      fileInput?.click?.();
    });
  }
  for (const node of [actionVoice, actionVideo]) {
    if (node) node.addEventListener('click', () => toast(CALL_PLACEHOLDER, 'warn'));
  }
  if (imageInput) {
    imageInput.addEventListener('change', () => {
      // P72-S7-fix3：从图库/文件选择器回来时，连接可能正在探测/重连（甚至被暂时标 offline）；
      // 选中的文件一律保留在 pendingImage/pendingDoc（不因 readOnly/连接态清空），连接恢复后照常发送。
      const file = imageInput.files && imageInput.files[0];
      if (!file) return;
      const type = String(file.type || '').toLowerCase();
      if (!UPLOAD_MIMES.includes(type)) { toast('只支持 jpg / png / webp / gif', 'error'); imageInput.value = ''; return; }
      // P57-R12：默认发原图；超过上限/长边交给发送前的压缩；只有大到手机压不动才拦。
      showPreview(file);
      clearDocPreview();
      if (file.size > maxImageBytes) {
        setComposerStatus(`图片 ${formatBytes(file.size)}，发送前会自动压缩`);
      } else {
        setComposerStatus('');
      }
    });
  }
  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      if (file.size <= 0) { toast('这个文件是空的', 'error'); fileInput.value = ''; return; }
      if (file.size > 20 * 1024 * 1024) {
        toast(`文件太大（${formatBytes(file.size)}，最多 20MB）`, 'error');
        fileInput.value = '';
        return;
      }
      showDocPreview(file);
      clearPreview();
      setComposerStatus(`文件 ${formatBytes(file.size)}，发送前会先上传`);
    });
  }
  if (menuCopy) menuCopy.addEventListener('click', () => { const item = menuMessage; closeMenu(); if (item) void copyMessage(item); });
  if (menuFavorite) menuFavorite.addEventListener('click', () => { const item = menuMessage; closeMenu(); if (item) favoriteMessage(item); });
  if (menuDelete) menuDelete.addEventListener('click', () => { const item = menuMessage; closeMenu(); if (item) void deleteMessageLocal(item); });
  if (menuCancel) menuCancel.addEventListener('click', closeMenu);
  if (menuBackdrop) menuBackdrop.addEventListener('click', closeMenu);

  render();
  updateCount();
  refreshStatusLabel();

  return {
    submit,
    addRecord,
    resolveSend,
    loadCached,
    lastRecordId,
    lastMessage,
    setConnection,
    setLinkDown,
    setTyping,
    isTyping: () => typing,
    setResumeHint,
    setMainState,
    setRoom,
    setContext,
    setPacing,
    setComposerStatus,
    setReadOnly,
    isReadOnly: () => readOnly,
    setImageMaxBytes,
    setImageUrl,
    hasImageUrl,
    setFileUrl,
    getFileUrl,
    removeMessage,
    refreshStatus: refreshStatusLabel,
    closeMenu,
    dropBuffered,
    markClientFailed,
    reset,
    render,
    scroll,
    messages: () => messages,
  };
}
