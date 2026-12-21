/**
 * @file mobile/pages/rooms.js
 * @role P65-R4 首屏「她的房间」混排聊天列表：私聊角色卡 + 群聊卡合并成一个列表，
 *       按本机自定义顺序（settings.roomOrder）覆盖，缺省项按最后活动时间补在后面；
 *       每行「头像 / 昵称 / 签名 / 最后一句 / 时间 / 未读点 / 在线点 / 群标」；
 *       点整行进私聊/群页，点头像进资料页，长按 500ms 进排序浮层。
 * @exports createRoomsPage, roomDisplayName, roomInitialOf, LONG_PRESS_MS
 * @deps ../ui.js, ../order.js（mergeRoomOrder/roomKeyOf）
 * @note 手机端只读：这里不发任何写请求；用户内容只用 textContent；不写内联 style。
 */
import { $, clear, el, formatClock, formatDay } from '../ui.js';
import { mergeRoomOrder, roomKeyOf } from '../order.js';

/** 长按多久进排序（毫秒）。 */
export const LONG_PRESS_MS = 500;
/** 手指移动超过这个距离就不算长按（让列表还能正常滚动）。 */
const LONG_PRESS_SLOP = 8;

/** 对外昵称优先，空则角色名。 */
export function roomDisplayName(room) {
  const display = String(room?.displayName || '').trim();
  if (display) return display;
  return String(room?.name || 'ta');
}

/** 默认头像首字（按码点取，emoji/中文都取一个）。 */
export function roomInitialOf(room) {
  const chars = Array.from(roomDisplayName(room).trim());
  return chars.length ? chars[0] : '?';
}

function previewOf(message) {
  if (!message) return '';
  if (message.image && !message.text) return '发来一张图片';
  return String(message.text || '').replace(/\s+/g, ' ').trim();
}

function timeLabel(at) {
  if (!at) return '';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay ? formatClock(at) : formatDay(at);
}

/** 头像地址：优先 app.js 从加密缓存水合出的 blob URL；否则服务端给 hasAvatar/avatarVersion。 */
function avatarUrlOf(room) {
  const cached = String(room?.avatarUrl || '').trim();
  if (cached) return cached;
  const id = String(room?.characterId || room?.id || '').trim();
  if (!id || room?.hasAvatar !== true) return '';
  const version = String(room?.avatarVersion || '').trim();
  return `/m/avatar/${encodeURIComponent(id)}${version ? `?v=${encodeURIComponent(version)}` : ''}`;
}

/**
 * @param {{root:HTMLElement, onOpen:Function, onOpenProfile:Function, onLongPress?:Function,
 *   getView:Function}} options
 *   `getView()` → {rooms, characters, groups, roomOrder, activeCharacterId, characterName,
 *                  lastMessage, unread, connection, main, connectionMode}
 */
export function createRoomsPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createRoomsPage 需要 root');
  const onOpen = typeof options.onOpen === 'function' ? options.onOpen : () => {};
  const onOpenProfile = typeof options.onOpenProfile === 'function' ? options.onOpenProfile : () => {};
  const onLongPress = typeof options.onLongPress === 'function' ? options.onLongPress : () => {};
  const getView = typeof options.getView === 'function' ? options.getView : () => ({});

  const list = $('#room-list', root);
  const countNode = $('#rooms-count', root);

  function avatarNode(room) {
    const url = avatarUrlOf(room);
    if (url) {
      return el('img', {
        className: 'avatar avatar-md room-avatar',
        attrs: { src: url, alt: '', loading: 'lazy' },
      });
    }
    return el('span', {
      className: 'avatar avatar-md room-avatar room-avatar-fallback',
      text: roomInitialOf(room),
      attrs: { 'aria-hidden': 'true' },
    });
  }

  /** 长按 / 点击互斥：长按触发后吞掉随后那次 click，避免「拖完顺序顺手进了聊天」。 */
  function bindPress(button, room) {
    let timer = null;
    let longPressed = false;
    let startX = 0;
    let startY = 0;
    const clearTimer = () => {
      if (timer) { clearTimeout(timer); timer = null; }
    };
    const onDown = (event) => {
      if (event?.button !== undefined && event.button !== 0) return;
      longPressed = false;
      startX = Number(event?.clientX) || 0;
      startY = Number(event?.clientY) || 0;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        longPressed = true;
        onLongPress(room);
      }, LONG_PRESS_MS);
    };
    const onMove = (event) => {
      if (!timer) return;
      const dx = Math.abs((Number(event?.clientX) || 0) - startX);
      const dy = Math.abs((Number(event?.clientY) || 0) - startY);
      if (dx > LONG_PRESS_SLOP || dy > LONG_PRESS_SLOP) clearTimer();
    };
    button.addEventListener('pointerdown', onDown);
    button.addEventListener('pointermove', onMove);
    button.addEventListener('pointerup', clearTimer);
    button.addEventListener('pointercancel', clearTimer);
    button.addEventListener('pointerleave', clearTimer);
    button.addEventListener('contextmenu', (event) => { try { event.preventDefault(); } catch {} });
    button.addEventListener('click', (event) => {
      if (longPressed) {
        longPressed = false;
        try { event?.preventDefault?.(); } catch {}
        return;
      }
      onOpen(room);
    });
  }

  function privateCard(room) {
    const view = getView() || {};
    const enabled = room.enabled !== false;
    const online = enabled && view.connection === 'online';
    const unread = enabled && Number(room.unread ?? (room.id === view.activeCharacterId ? view.unread : 0)) > 0;
    const lastMessage = room.lastMessage || (room.id === view.activeCharacterId ? view.lastMessage : null);
    const name = roomDisplayName(room);
    const signature = String(room.signature || '').trim();
    const key = roomKeyOf(room);
    const button = el('button', {
      className: 'room-card',
      attrs: {
        type: 'button',
        'data-kind': 'private',
        'data-room-key': key,
        'aria-label': `${name}，私聊${unread ? '，有新消息' : ''}${enabled ? '' : '，还没开机'}（长按可调顺序）`,
        'aria-disabled': enabled ? 'false' : 'true',
      },
    });
    // 点头像进资料页：必须 stopPropagation，否则会同时进私聊（QQ 手感）。
    const avatarButton = el('button', {
      className: 'room-avatar-btn',
      attrs: { type: 'button', 'aria-label': `看「${name}」的资料` },
    });
    avatarButton.append(avatarNode(room));
    avatarButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onOpenProfile(room);
    });
    button.append(avatarButton);

    const body = el('div', { className: 'room-body' });
    const head = el('div', { className: 'room-head' });
    head.append(el('span', { className: 'room-name', text: name }));
    // P59-R11：QQ 通道小徽标（只在角色挂了自己的 QQ 号时显示；不占签名行）。
    const qq = room.qqChannel && typeof room.qqChannel === 'object' ? room.qqChannel : null;
    if (qq && enabled) {
      const qqOn = qq.connected === true;
      const masked = String(qq.uinMasked || '').trim();
      head.append(el('span', {
        className: `room-qq-badge${qqOn ? ' is-on' : ''}`,
        text: qqOn ? 'QQ 在线' : 'QQ 离线',
        attrs: {
          title: masked ? `这个角色挂的 QQ：${masked}` : '这个角色的 QQ 通道',
          'aria-label': `QQ ${qqOn ? '在线' : '离线'}${masked ? `（${masked}）` : ''}`,
        },
      }));
    }
    const meta = el('span', { className: 'room-meta' });
    if (unread) meta.append(el('i', { className: 'unread-dot', attrs: { 'aria-label': '未读' } }));
    meta.append(el('span', { className: 'room-time', text: timeLabel(lastMessage?.at) }));
    head.append(meta);
    body.append(head);
    if (signature) {
      body.append(el('p', { className: 'room-signature', text: signature }));
    }
    const preview = enabled ? previewOf(lastMessage) : '';
    body.append(el('p', {
      className: `room-preview${preview ? '' : ' is-empty'}`,
      text: preview || (enabled ? (online ? 'ta 在线，等你说第一句。' : view.connection === 'online' ? 'ta 不在；消息会留着。' : '电脑没开；显示的是上次的') : '还没开机'),
    }));
    button.append(body);
    const dot = el('span', {
      className: `presence-dot${online ? ' is-on' : ''}`,
      attrs: { 'aria-label': !enabled ? '还没开机' : online ? 'ta 在线' : 'ta 不在' },
    });
    button.append(dot);
    bindPress(button, room);
    return button;
  }

  // ── P59-R17：真群卡（头像叠 2–3 个 + +N / 房名 / 最后一句带说话人 / 时间 / 未读点）──

  function groupAvatar(member) {
    const url = String(member?.avatarUrl || '').trim();
    if (url) {
      return el('span', {
        className: 'group-avatar-stack-item',
        children: [el('img', { className: 'group-avatar-stack-img', attrs: { src: url, alt: '', loading: 'lazy' } })],
      });
    }
    return el('span', {
      className: 'group-avatar-stack-item is-text',
      text: roomInitialOf(member),
      attrs: { 'aria-hidden': 'true' },
    });
  }

  function groupPreview(room, enabled) {
    const last = room.lastMessage || null;
    if (last) {
      const who = last.role === 'owner' ? '主人' : String(last.name || '群友');
      const body = String(last.text || '').replace(/\s+/g, ' ').trim();
      return `${who}：${body}`;
    }
    if (!enabled) return '电脑没开；显示的是上次的';
    return '还没有消息，说第一句吧。';
  }

  function groupCard(room) {
    const enabled = room.available !== false;
    const last = room.lastMessage || null;
    const members = Array.isArray(room.members) ? room.members : [];
    const total = Math.max(members.length, Number(room.memberCount) || 0);
    const shown = members.slice(0, 3);
    const more = Math.max(0, total - shown.length);
    const unread = room.unread === true;
    const key = roomKeyOf(room);
    const button = el('button', {
      className: 'room-card is-group group-card',
      attrs: {
        type: 'button',
        'data-kind': 'group',
        'data-room-key': key,
        'aria-label': `群聊 ${room.name || '群'}${unread ? '，有新消息' : ''}${enabled ? '' : '，电脑没开'}（长按可调顺序）`,
      },
    });
    const stack = el('span', { className: 'group-avatar-stack', attrs: { 'aria-hidden': 'true' } });
    // P65-R18-fix7：群头像优先；没有才回退角色叠图 +「+N」。
    if (room.hasAvatar) {
      stack.append(el('span', {
        className: 'group-avatar-stack-item',
        children: [el('img', {
          className: 'group-avatar-stack-img',
          attrs: {
            src: `/m/group-avatar/${encodeURIComponent(room.id)}?v=${encodeURIComponent(room.avatarVersion || '')}`,
            alt: '',
            loading: 'lazy',
          },
        })],
      }));
    } else {
      for (const member of shown) stack.append(groupAvatar(member));
      if (more > 0) stack.append(el('span', { className: 'group-avatar-stack-item is-more', text: `+${more}` }));
      if (!shown.length) {
        stack.append(el('span', { className: 'group-mark group-mark-sm', text: '群', attrs: { 'aria-hidden': 'true' } }));
      }
    }
    button.append(stack);
    const body = el('div', { className: 'room-body' });
    const head = el('div', { className: 'room-head' });
    head.append(el('span', { className: 'room-name', text: String(room.name || '群聊') }));
    const meta = el('span', { className: 'room-meta' });
    if (unread) meta.append(el('i', { className: 'unread-dot', attrs: { 'aria-label': '新消息' } }));
    meta.append(el('span', { className: 'room-time', text: timeLabel(last?.at) }));
    head.append(meta);
    body.append(head);
    body.append(el('p', { className: 'room-preview' + (last ? '' : ' is-empty'), text: groupPreview(room, enabled) }));
    button.append(body);
    bindPress(button, room);
    return button;
  }

  function rowOf(room) {
    return room?.kind === 'group' ? groupCard(room) : privateCard(room);
  }

  function render() {
    const view = getView() || {};
    const merged = mixedRoomsOf(view);
    if (list) {
      clear(list);
      for (const room of merged) list.append(rowOf(room));
    }
    if (countNode) countNode.textContent = String(merged.length);
  }

  render();
  return { render };
}

/**
 * 把 getView() 的返回归一成一张混排列表（私聊 + 群聊，按本机顺序覆盖）。
 * 页面渲染与排序浮层共用同一份，避免两处顺序不一致。
 * @param {object} view
 * @returns {object[]}
 */
export function mixedRoomsOf(view = {}) {
  const rows = view && typeof view === 'object' ? view : {};
  const characterRows = Array.isArray(rows.characters) && rows.characters.length ? rows.characters : null;
  const privateRooms = characterRows
    ? characterRows.map((item) => ({
      kind: 'private',
      id: item.id,
      characterId: item.id,
      name: item.name,
      // P59-R5：对外昵称/签名/头像（手机只读；没有就回退角色名与首字色块）。
      displayName: item.displayName || '',
      signature: item.signature || '',
      hasAvatar: item.hasAvatar === true,
      avatarVersion: item.avatarVersion || '',
      // P59-R6：app.js 水合出的本地缓存头像（离线也能看）。
      avatarUrl: item.avatarUrl || '',
      enabled: item.enabled === true,
      isForeground: item.isForeground === true,
      // P59-R11：服务端只在有 QQ 通道时给 `{connected, uinMasked}`；没给就不显示徽标。
      qqChannel: item.qqChannel && typeof item.qqChannel === 'object' ? item.qqChannel : null,
      lastMessage: item.lastMessage || null,
    }))
    : (Array.isArray(rows.rooms) && rows.rooms.length ? rows.rooms : []);
  const groupRooms = (Array.isArray(rows.groups) && rows.groups.length
    ? rows.groups
    : privateRooms.filter((room) => room.kind === 'group'))
    // 群房间可能来自本地缓存（没有 kind 字段）；这里统一补上，key 才是 g:<roomId>。
    .map((room) => ({ ...room, kind: 'group' }));
  const privateOnly = privateRooms.filter((room) => room.kind !== 'group');
  // 什么都没有时才给一张「她」的占位卡；只有群时不伪造私聊卡。
  if (!privateOnly.length && !groupRooms.length) {
    privateOnly.push({ kind: 'private', id: 'her', name: rows.characterName || 'ta' });
  }
  return mergeRoomOrder([...privateOnly, ...groupRooms], Array.isArray(rows.roomOrder) ? rows.roomOrder : []);
}
