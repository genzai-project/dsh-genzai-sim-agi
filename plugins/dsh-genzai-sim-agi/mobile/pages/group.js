/**
 * @file mobile/pages/group.js
 * @role P59-R17 手机群房间页；P65-R9 改版：
 *       左角色（头像 + 昵称只在同一人连续发言的第一条）/ 右主人（头像）；时间分段与私聊同一份
 *       `time-divider.js`；群话题条保留；底部功能行（图片/文件真发、语音/视频占位）；
 *       图片/文件气泡（只元数据，打开时加密下载）；失败同 clientId 重试；离线只读。
 * @exports createGroupPage, groupInitialOf, GROUP_TEXT_MAX
 * @deps ../ui.js, ../components.js, ../time-divider.js（无框架、无内联 style）
 * @note 群消息形状来自服务端白名单：{id,at,roomId,role,characterId,name,avatarVersion,text,
 *       replyTo,chainDepth,image?,file?}；本页只读展示，不往服务端写这些字段。
 *       路径永不出现在页面/记录里；图片/文件按 opaque id 走加密下载。
 */

import {
  $, clear, el, formatBytes, scrollBottom, toast,
} from '../ui.js';
import { avatar, bubble } from '../components.js';
import { dividerFor, isGrouped, isSameSender } from '../time-divider.js';
import { isAutoResumeError } from '../client-core.js';

/** 群消息正文上限（与服务端主人单条 4000 一致）。 */
export const GROUP_TEXT_MAX = 4000;
/** 语音/视频通话占位（本轮不做通话本体）。 */
const CALL_PLACEHOLDER = '还没接通，先放这里';

/** 群名的首字（顶栏 48px 群标用；emoji/中文都取一个码点）。 */
export function groupInitialOf(name) {
  const chars = Array.from(String(name || '群').trim());
  return chars.length ? chars[0] : '群';
}

function codepoints(text) {
  return Array.from(String(text ?? ''));
}

function extOf(name = '') {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(String(name).trim());
  return match ? match[1].toLowerCase() : '';
}

/** 文件类型标签（只用于展示；与私聊同一口径）。 */
export function fileBadgeOf(file = {}) {
  const ext = extOf(file.name) || String(file.mime || '').split('/').pop().slice(0, 4);
  return (ext || '文件').toUpperCase().slice(0, 4);
}

/**
 * @param {{root:HTMLElement, onSend:Function, makeClientId:Function, getAvatar?:Function,
 *   onOfflineSend?:Function, onOpenImage?:Function, onOpenFile?:Function}} options
 *   `onSend({text, image, doc, clientId, onProgress})` → `{message}`（服务端群消息）；
 *   `getAvatar(characterId)` → 头像 URL；`onOpenImage(message)`/`onOpenFile(message)`：加密下载/打开。
 */
export function createGroupPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createGroupPage 需要 root');
  const onSend = typeof options.onSend === 'function'
    ? options.onSend : async () => { throw { code: 'MOBILE_INTERNAL' }; };
  const makeClientId = typeof options.makeClientId === 'function' ? options.makeClientId : () => String(Date.now());
  const getAvatar = typeof options.getAvatar === 'function' ? options.getAvatar : () => '';
  const onOfflineSend = typeof options.onOfflineSend === 'function' ? options.onOfflineSend : null;
  const onOpenImage = typeof options.onOpenImage === 'function' ? options.onOpenImage : null;
  const onOpenFile = typeof options.onOpenFile === 'function' ? options.onOpenFile : null;

  const list = $('#group-messages', root);
  const banner = $('#group-banner', root);
  const bannerText = $('#group-banner-text', root);
  const topicBar = $('#group-topic', root);
  const topicText = $('#group-topic-text', root);
  const composer = $('#group-composer', root);
  const input = $('#group-input', root);
  const count = $('#group-count', root);
  const sendBtn = $('#group-send', root);
  const status = $('#group-composer-status', root);
  const imageInput = $('#group-image-input', root);
  const fileInput = $('#group-file-input', root);
  const imagePreview = $('#group-image-preview', root);
  const imagePreviewImg = $('#group-image-preview-img', root);
  const imagePreviewName = $('#group-image-preview-name', root);
  const imageCancel = $('#group-image-cancel', root);
  const docPreview = $('#group-doc-preview', root);
  const docPreviewName = $('#group-doc-preview-name', root);
  const docCancel = $('#group-doc-cancel', root);
  const actionFile = $('#group-action-file', root);
  const actionVoice = $('#group-action-voice', root);
  const actionVideo = $('#group-action-video', root);

  const messages = [];
  const byId = new Map();
  const images = new Map();   // messageId -> 图片 blob URL
  const fileUrls = new Map(); // messageId -> 文件 blob URL
  const docs = new Map();     // clientId -> 待发文件 File
  const picks = new Map();    // clientId -> 待发图片 File
  let pendingImage = null;
  let pendingDoc = null;
  let pendingImageUrl = '';
  let room = null;
  let readOnly = false;
  let readOnlyText = '';
  let online = true;
  // P72-S7-fix3：正在 onSend 的 clientId；传输抖动/断线时消息留 pending，连接恢复自动用同 clientId/原图续传。
  const sendingNow = new Set();
  // 链路不可用（app.js 的 setChatConnection → setLinkDown）：新消息 pending，恢复自动续传；与 online/banner 解耦。
  let linkDown = false;

  function canSendNow() {
    return readOnly !== true && linkDown !== true;
  }

  function setLinkDown(down) {
    linkDown = down === true;
    if (!linkDown && canSendNow()) void flushPending();
  }

  function setComposerStatus(text) {
    if (!status) return;
    const value = String(text || '').trim();
    status.textContent = value;
    status.hidden = !value;
  }

  /** 离线只读：输入框/发送/选图/选文件一起置灰，底部写「电脑没开，暂时只能看」。 */
  function setReadOnly(value, text = '') {
    const previous = readOnlyText;
    readOnly = value === true;
    readOnlyText = readOnly ? String(text || '电脑没开，暂时只能看') : '';
    if (composer) composer.classList.toggle('is-readonly', readOnly);
    if (input) {
      input.disabled = readOnly;
      input.setAttribute('placeholder', readOnly ? '电脑没开，暂时只能看' : '在群里说点什么…');
    }
    if (sendBtn) sendBtn.disabled = readOnly;
    for (const node of [imageInput, fileInput]) if (node) node.disabled = readOnly;
    for (const node of [$('.group-image-pick', root), actionFile, actionVoice, actionVideo]) {
      if (node) node.classList.toggle('is-disabled', readOnly);
    }
    if (readOnly) setComposerStatus(readOnlyText);
    else if (status && previous && status.textContent === previous) setComposerStatus('');
    if (!readOnly && !linkDown) void flushPending();
  }

  function setConnection(kind, text = '') {
    online = kind === 'online';
    if (online && !linkDown && !readOnly) void flushPending();
    if (!banner) return;
    if (online) { banner.hidden = true; return; }
    banner.hidden = false;
    banner.className = `banner banner-thin${kind === 'offline' ? ' is-bad' : ' is-info'}`;
    if (bannerText) bannerText.textContent = String(text || (kind === 'offline' ? '电脑没开，暂时只能看' : '正在连电脑…'));
  }

  function setRoom(value) {
    room = value && typeof value === 'object' ? value : null;
  }

  /** P62-R10：消息流顶部的小话题条（有话题才渲染，只读）。 */
  function setTopic(topic) {
    const src = topic && typeof topic === 'object' && !Array.isArray(topic) ? topic : null;
    const text = String(src?.text || '').replace(/\s+/g, ' ').trim();
    if (!topicBar) return;
    if (!text) {
      topicBar.hidden = true;
      if (topicText) topicText.textContent = '';
      topicBar.removeAttribute('title');
      return;
    }
    const by = String(src?.by || '').replace(/\s+/g, ' ').trim();
    const mentioned = (Array.isArray(src?.mentioned) ? src.mentioned : [])
      .map((item) => String(item || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 5);
    const tail = [by ? `${by}提起` : '', mentioned.length ? `提到 ${mentioned.join('、')}` : '']
      .filter(Boolean).join('；');
    const line = `当前话题：${text}${tail ? `（${tail}）` : ''}`;
    if (topicText) topicText.textContent = line;
    topicBar.title = line;
    topicBar.hidden = false;
  }

  function roomId() {
    return String(room?.id || '').trim();
  }

  function updateCount() {
    if (!count) return;
    const size = codepoints(input?.value || '').length;
    count.textContent = `${size}/${GROUP_TEXT_MAX}`;
    count.classList.toggle('over', size > GROUP_TEXT_MAX);
    // P65-R18-fix5：字数默认不显示，只有接近上限（90%）才提示。
    count.hidden = size <= GROUP_TEXT_MAX * 0.9;
  }

  function nearBottom() {
    if (!list) return true;
    return list.scrollHeight - list.scrollTop - list.clientHeight < 96;
  }

  function scroll(force = false) {
    scrollBottom(list, { force });
  }

  function avatarNode(message) {
    const own = message?.role === 'owner';
    if (own) return avatar({ name: '主人', size: 'sm', className: 'msg-avatar group-msg-avatar' });
    const characterId = String(message?.characterId || '').trim();
    const url = String(getAvatar(characterId) || '').trim();
    return avatar({ name: message?.name || groupInitialOf(message?.name), url, size: 'sm', className: 'msg-avatar group-msg-avatar' });
  }

  function imageNode(message) {
    const holder = el('div', { className: 'msg-image' });
    const own = message.role === 'owner';
    const url = images.get(message.id) || message.localPreviewUrl || '';
    if (url) {
      holder.append(el('img', { className: 'msg-image-thumb', attrs: { alt: '群图片', src: url, loading: 'lazy' } }));
      return holder;
    }
    const image = message.image || {};
    holder.append(el('div', { className: 'msg-image-placeholder', children: [
      el('span', { className: 'msg-image-icon', text: '▣' }),
      el('span', { text: `群图片 · ${formatBytes(image.bytes) || '未知大小'}` }),
    ] }));
    if (own) { holder.append(el('div', { className: 'msg-image-note', text: '手机图片' })); return holder; }
    const open = el('button', { className: 'btn btn-small msg-image-open', text: '查看图片', attrs: { type: 'button' } });
    open.addEventListener('click', () => { if (onOpenImage) onOpenImage(message); });
    holder.append(el('div', { className: 'msg-image-actions', children: [open] }));
    holder.append(el('div', { className: 'msg-image-note', text: '点「查看图片」从电脑取回（加密传输）' }));
    return holder;
  }

  function fileNode(message) {
    const file = message.file || {};
    const name = String(file.name || '文件');
    const card = el('div', { className: 'msg-file' });
    card.append(el('span', { className: 'msg-file-icon', text: fileBadgeOf({ name, mime: file.mime }), attrs: { 'aria-hidden': 'true' } }));
    const body = el('span', { className: 'msg-file-body' });
    body.append(el('span', { className: 'msg-file-name', text: name }));
    body.append(el('span', { className: 'msg-file-meta', text: formatBytes(file.bytes) || '文件' }));
    const open = el('button', { className: 'btn btn-small msg-file-open', text: '打开', attrs: { type: 'button' } });
    open.addEventListener('click', () => { if (onOpenFile) onOpenFile(message); });
    card.append(body, open);
    return card;
  }

  function messageNode(message, { grouped = false, showName = false } = {}) {
    const own = message.role === 'owner';
    const content = [];
    // P65-R9：昵称只在同一人连续发言的第一条显示（气泡上方小字）。
    if (!own && showName) content.push(el('div', { className: 'group-msg-name', text: String(message.name || '群友') }));
    if (message.image) content.push(imageNode(message));
    if (message.file) content.push(fileNode(message));
    if (message.text) content.push(el('div', { className: 'msg-text', text: String(message.text) }));
    if (own && message.status === 'sending') content.push(el('div', { className: 'msg-status', text: '发送中…' }));
    if (own && message.status === 'pending') content.push(el('div', { className: 'msg-status', text: '等连接恢复后自动发送…' }));
    if (own && message.status === 'failed') content.push(failedNode(message));
    return bubble({
      side: own ? 'right' : 'left',
      avatarNode: avatarNode(message),
      children: content,
      className: `msg ${own ? 'msg-owner' : 'msg-her'} group-msg${grouped ? ' is-grouped' : ''}`,
      label: own ? '主人说的' : `${message.name || '群友'}说的`,
    });
  }

  function failedNode(message) {
    const error = message.error || {};
    const wrap = el('div', { className: 'msg-failed' });
    const code = error.code ? ` [${error.code}]` : '';
    wrap.append(el('div', {
      className: 'msg-error',
      text: `发送失败：${error.error || '没发出去'}${error.hint ? `（${error.hint}）` : ''}${code}`,
    }));
    const retry = el('button', { className: 'btn btn-small', text: '重试', attrs: { type: 'button' } });
    retry.addEventListener('click', () => retryMessage(message));
    wrap.append(el('div', { className: 'msg-actions', children: [retry] }));
    return wrap;
  }

  function render() {
    if (!list) return;
    const stick = nearBottom();
    const previousTop = list.scrollTop || 0;
    clear(list);
    if (!messages.length) {
      list.append(el('div', {
        className: 'empty',
        children: [
          el('b', { text: '还没有群消息' }),
          el('span', { text: online ? '在群里说第一句吧。角色想说话会自己出现。' : '电脑没开时只能看上次缓存的。' }),
        ],
      }));
      return;
    }
    let previous = null;
    for (const message of messages) {
      // 时间分段与私聊同一份纯逻辑（≥5 分钟/跨天才出现）。
      const divider = dividerFor(previous, message);
      if (divider.show) {
        list.append(el('div', {
          className: `day-sep msg-divider is-${divider.kind}`,
          text: divider.text,
          attrs: { 'data-day': divider.day, 'data-clock': divider.clock },
        }));
      }
      const showName = Boolean(previous) && !isSameSender(previous, message)
        ? message.role !== 'owner' : !previous && message.role !== 'owner';
      list.append(messageNode(message, { grouped: isGrouped(previous, message), showName }));
      previous = message;
    }
    if (stick) list.scrollTop = list.scrollHeight;
    else list.scrollTop = previousTop;
  }

  function sorted() {
    messages.sort((a, b) => {
      const left = Date.parse(a?.at) || Number(a?.order) || 0;
      const right = Date.parse(b?.at) || Number(b?.order) || 0;
      if (left !== right) return left - right;
      return String(a?.id || '').localeCompare(String(b?.id || ''));
    });
  }

  function trim() {
    while (messages.length > 320) {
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
    for (const map of [images, fileUrls]) {
      const url = map.get(id);
      if (url) { try { URL.revokeObjectURL(url); } catch {} }
      map.delete(id);
    }
  }

  function hasImageUrl(id) { return Boolean(images.get(id)); }
  function setImageUrl(id, url) {
    if (!id || !url) return false;
    const old = images.get(id);
    if (old && old !== url) { try { URL.revokeObjectURL(old); } catch {} }
    images.set(id, url);
    render();
    return true;
  }
  function setFileUrl(id, url) { if (id && url) fileUrls.set(id, url); return Boolean(id && url); }
  function getFileUrl(id) { return fileUrls.get(id) || ''; }

  function clearPreview() {
    if (pendingImageUrl) { try { URL.revokeObjectURL(pendingImageUrl); } catch {} }
    pendingImageUrl = '';
    pendingImage = null;
    if (imagePreview) imagePreview.hidden = true;
    if (imagePreviewImg) imagePreviewImg.removeAttribute('src');
    if (imagePreviewName) imagePreviewName.textContent = '';
    if (imageInput) imageInput.value = '';
  }

  function clearDocPreview() {
    pendingDoc = null;
    if (docPreview) docPreview.hidden = true;
    if (docPreviewName) docPreviewName.textContent = '';
    if (fileInput) fileInput.value = '';
  }

  function localMessage({ text, image, doc, clientId }) {
    const message = {
      id: `local:${clientId}`,
      role: 'owner',
      text,
      at: new Date().toISOString(),
      source: 'mobile',
      clientId,
      status: 'sending',
    };
    if (image) message.image = { id: `local:${clientId}`, mime: image.type, bytes: image.size };
    if (doc) message.file = { id: `local:${clientId}`, name: doc.name, mime: doc.type, bytes: doc.size };
    return message;
  }

  /**
   * P72-S7-fix3：群消息发送同样支持「离线/重连中保留 pending → 恢复后同 clientId/原图自动续传」；
   * 服务端明确拒绝仍是 failed + 重试；图片/文件引用保留在 picks/docs（仅成功时清理由外层负责）。
   */
  async function sendLocal(message) {
    if (!message) return false;
    const clientId = String(message.clientId || '');
    if (!clientId || sendingNow.has(clientId)) return false;
    if (message.image && picks.has(clientId) && !images.has(message.id)) {
      try {
        const url = URL.createObjectURL(picks.get(clientId));
        images.set(message.id, url);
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
    try {
      setComposerStatus(docs.has(clientId) ? '正在发送文件…' : picks.has(clientId) ? '正在准备图片…' : '发送中…');
      const result = await onSend({
        text: message.text,
        image: picks.get(clientId) || null,
        doc: docs.get(clientId) || null,
        clientId,
        onProgress: (progress) => {
          const text = String(progress?.text || '').trim();
          if (text) setComposerStatus(text);
        },
      });
      setComposerStatus('');
      const record = result?.message;
      if (!record?.id) throw { code: 'MOBILE_INTERNAL', error: '电脑没回群消息', hint: '稍后重试' };
      if (message.localPreviewUrl) record.localPreviewUrl = message.localPreviewUrl;
      resolveSend({ clientId, message: record });
      picks.delete(clientId);
      docs.delete(clientId);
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

  async function flushPending() {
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
    const raw = String(input?.value || '').trim();
    const image = pendingImage;
    const doc = pendingDoc;
    const text = raw || (doc ? `（文件：${doc.name || '文件'}）` : image ? '（图片）' : '');
    if (!text) { toast('先写点什么，或选一张图/一个文件', 'error'); input?.focus(); return; }
    if (codepoints(text).length > GROUP_TEXT_MAX) { toast(`正文最长 ${GROUP_TEXT_MAX} 字`, 'error'); return; }
    if (!roomId()) { toast('还没选群', 'error'); return; }
    const clientId = makeClientId();
    if (image) picks.set(clientId, image);
    if (doc) docs.set(clientId, doc);
    const message = localMessage({ text, image, doc, clientId });
    if (image) {
      const url = URL.createObjectURL(image);
      images.set(message.id, url);
      message.localPreviewUrl = url;
    }
    putMessage(message);
    if (input) input.value = '';
    updateCount();
    clearPreview();
    clearDocPreview();
    void sendLocal(message);
  }

  function retryMessage(message) {
    if (!message || (message.status !== 'failed' && message.status !== 'pending')) return;
    if (readOnly) {
      if (onOfflineSend) onOfflineSend();
      else toast(readOnlyText || '电脑没开，暂时只能看', 'error');
      return;
    }
    void sendLocal(message);
  }

  /** HTTP 响应 / SSE 回来：本地占位替换成服务端记录（按 id 去重）。 */
  function resolveSend({ clientId = '', message = null } = {}) {
    const key = String(clientId || '');
    const local = key ? byId.get(`local:${key}`) : null;
    if (!message?.id) return null;
    const localPreview = local?.localPreviewUrl || '';
    if (local) removeMessage(local.id);
    if (localPreview) message.localPreviewUrl = localPreview;
    return putMessage({ ...message });
  }

  /** SSE 群记录：按 id 去重后追加（自己发的那条也走这里）。 */
  function addRecord(record, { renderNow = true } = {}) {
    if (!record || !record.id) return null;
    const exists = byId.get(record.id);
    if (exists) {
      Object.assign(exists, record);
      if (renderNow) render();
      return exists;
    }
    return putMessage(record, { renderNow });
  }

  function markFailed(clientId, error = {}) {
    const local = byId.get(`local:${String(clientId || '')}`);
    if (!local) return false;
    local.status = 'failed';
    local.error = {
      code: String(error.code || 'MOBILE_INTERNAL'),
      error: String(error.error || '没发出去'),
      hint: String(error.hint || ''),
    };
    render();
    return true;
  }

  /** 初始缓存：只渲染，不再写存储。 */
  function loadCached(rows) {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row?.id) continue;
      messages.push(row);
      byId.set(row.id, row);
    }
    sorted();
    trim();
    render();
    scroll(true);
  }

  function lastMessage() {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message && message.id && !String(message.id).startsWith('local:')) return message;
    }
    return null;
  }

  /** 打开一个群：清空上一房的消息，房间先显示列表缓存（app 再拉同步）。 */
  function open(nextRoom) {
    setRoom(nextRoom);
    setTopic(nextRoom?.topic);
    for (const url of images.values()) { try { URL.revokeObjectURL(url); } catch {} }
    for (const url of fileUrls.values()) { try { URL.revokeObjectURL(url); } catch {} }
    images.clear();
    fileUrls.clear();
    picks.clear();
    docs.clear();
    messages.length = 0;
    byId.clear();
    setComposerStatus('');
    clearPreview();
    clearDocPreview();
    render();
  }

  function reset() {
    for (const url of images.values()) { try { URL.revokeObjectURL(url); } catch {} }
    for (const url of fileUrls.values()) { try { URL.revokeObjectURL(url); } catch {} }
    images.clear();
    fileUrls.clear();
    picks.clear();
    docs.clear();
    messages.length = 0;
    byId.clear();
    room = null;
    setTopic(null);
    setComposerStatus('');
    clearPreview();
    clearDocPreview();
    if (input) input.value = '';
    updateCount();
    render();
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
  if (imageCancel) imageCancel.addEventListener('click', clearPreview);
  if (docCancel) docCancel.addEventListener('click', clearDocPreview);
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
      // P72-S7-fix3：选图回来时连接可能正在探测/重连：保留选中文件（pendingImage），不因连接态清空。
      const file = imageInput.files && imageInput.files[0];
      if (!file) return;
      const type = String(file.type || '').toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type)) {
        toast('只支持 jpg / png / webp / gif', 'error');
        imageInput.value = '';
        return;
      }
      pendingImage = file;
      if (pendingImageUrl) { try { URL.revokeObjectURL(pendingImageUrl); } catch {} }
      pendingImageUrl = URL.createObjectURL(file);
      if (imagePreviewImg) imagePreviewImg.src = pendingImageUrl;
      if (imagePreviewName) imagePreviewName.textContent = `${type.replace('image/', '').toUpperCase()} · ${formatBytes(file.size)}`;
      if (imagePreview) imagePreview.hidden = false;
      clearDocPreview();
      setComposerStatus(`图片 ${formatBytes(file.size)}，发送前会自动压缩`);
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
      pendingDoc = file;
      if (docPreviewName) docPreviewName.textContent = `${file.name || '文件'} · ${formatBytes(file.size)}`;
      if (docPreview) docPreview.hidden = false;
      clearPreview();
      setComposerStatus(`文件 ${formatBytes(file.size)}，发送前会先上传`);
    });
  }

  render();
  updateCount();

  return {
    submit,
    open,
    reset,
    setRoom,
    setTopic,
    setConnection,
    setLinkDown,
    setReadOnly,
    isReadOnly: () => readOnly,
    addRecord,
    resolveSend,
    markFailed,
    loadCached,
    lastMessage,
    lastRecordId: () => String(lastMessage()?.id || ''),
    hasImageUrl,
    setImageUrl,
    setFileUrl,
    getFileUrl,
    messages: () => messages,
    render,
    scroll,
  };
}
