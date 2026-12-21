/**
 * @file mobile/sort.js
 * @role P65-R4 首页排序浮层（#sort-overlay）：上下拖动（Pointer Events，不用 HTML5 drag），
 *       另给「上移/下移」按钮兜底（无障碍）；松手保存、退出清理。
 * @exports createSortSheet
 * @deps ./ui.js, ./order.js（mergeRoomOrder/normalizeRoomOrder/roomKeyOf）
 * @note ① 只改本机顺序（settings.roomOrder），不写服务端；
 *       ② 拖拽只移动 DOM 节点 + 记 key，不写内联 style（不跟手画位移）；
 *       ③ 每次变化回调 onSave(keys)，由 app.js 合并进 settings 并落 IndexedDB。
 */
import { $, clear, el } from './ui.js';
import { mergeRoomOrder, normalizeRoomOrder, roomKeyOf } from './order.js';

function titleOf(room) {
  if (room.kind === 'group') return String(room.name || '群聊');
  return String(room.displayName || room.name || room.characterId || room.id || 'ta');
}

function subtitleOf(room) {
  if (room.kind === 'group') return '群聊';
  return '私聊';
}

/**
 * @param {{root:HTMLElement, getRooms:Function, onSave?:Function, onExit?:Function}} options
 *   getRooms() → 当前混排房间数组；onSave(keys) 保存本机顺序；onExit() 退出后的收尾。
 */
export function createSortSheet(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createSortSheet 需要 root');
  const listNode = $('#sort-list', root);
  const emptyNode = $('#sort-empty', root);
  const getRooms = typeof options.getRooms === 'function' ? options.getRooms : () => [];
  const onSave = typeof options.onSave === 'function' ? options.onSave : () => {};
  const onExit = typeof options.onExit === 'function' ? options.onExit : () => {};

  let rows = [];
  let dragging = null;
  let startY = 0;
  let moved = false;

  function keys() {
    if (!listNode) return rows.map((room) => roomKeyOf(room)).filter(Boolean);
    const fromDom = [...listNode.children]
      .map((node) => String(node.getAttribute?.('data-room-key') || ''))
      .filter(Boolean);
    return fromDom.length === rows.length ? fromDom : rows.map((room) => roomKeyOf(room)).filter(Boolean);
  }

  function persist() {
    const next = normalizeRoomOrder(keys(), new Set(rows.map((room) => roomKeyOf(room))));
    onSave(next);
    return next;
  }

  function move(index, delta) {
    const target = index + delta;
    if (index < 0 || target < 0 || index >= rows.length || target >= rows.length) return;
    const [room] = rows.splice(index, 1);
    rows.splice(target, 0, room);
    render();
    persist();
  }

  function rowNode(room, index) {
    const key = roomKeyOf(room);
    const row = el('div', {
      className: 'sort-item',
      attrs: { role: 'listitem', 'data-room-key': key, tabindex: '0' },
    });
    const grip = el('span', { className: 'sort-grip', text: '≡', attrs: { 'aria-hidden': 'true' } });
    const body = el('span', { className: 'sort-item-body' });
    body.append(el('span', { className: 'sort-item-name', text: titleOf(room) }));
    body.append(el('span', { className: 'sort-item-sub', text: subtitleOf(room) }));
    const actions = el('span', { className: 'sort-item-actions' });
    const up = el('button', {
      className: 'btn btn-small btn-ghost sort-move',
      text: '上移',
      attrs: { type: 'button', 'data-move': 'up', 'aria-label': `把「${titleOf(room)}」上移` },
    });
    const down = el('button', {
      className: 'btn btn-small btn-ghost sort-move',
      text: '下移',
      attrs: { type: 'button', 'data-move': 'down', 'aria-label': `把「${titleOf(room)}」下移` },
    });
    if (index === 0) up.disabled = true;
    if (index === rows.length - 1) down.disabled = true;
    up.addEventListener('click', (event) => { event.stopPropagation(); move(index, -1); });
    down.addEventListener('click', (event) => { event.stopPropagation(); move(index, 1); });
    actions.append(up, down);
    row.append(grip, body, actions);

    row.addEventListener('pointerdown', (event) => {
      if (event?.button !== undefined && event.button !== 0) return;
      const tag = String(event?.target?.tagName || '').toUpperCase();
      if (tag === 'BUTTON') return;
      dragging = row;
      moved = false;
      startY = Number(event?.clientY) || 0;
      row.classList.add('is-dragging');
      try { row.setPointerCapture?.(event.pointerId); } catch {}
    });
    row.addEventListener('pointermove', (event) => {
      if (dragging !== row) return;
      const y = Number(event?.clientY) || 0;
      if (!moved && Math.abs(y - startY) < 6) return;
      moved = true;
      const target = document.elementFromPoint?.(Number(event?.clientX) || 0, y)?.closest?.('.sort-item');
      if (!target || target === row || !listNode?.contains(target)) return;
      const rect = target.getBoundingClientRect?.();
      const before = rect ? y < rect.top + rect.height / 2 : false;
      if (before) listNode.insertBefore(row, target);
      else listNode.insertBefore(row, target.nextSibling);
    });
    const finish = () => {
      if (dragging !== row) return;
      dragging = null;
      row.classList.remove('is-dragging');
      if (moved) persist();
    };
    row.addEventListener('pointerup', finish);
    row.addEventListener('pointercancel', finish);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowUp') { event.preventDefault(); move(index, -1); }
      if (event.key === 'ArrowDown') { event.preventDefault(); move(index, 1); }
    });
    return row;
  }

  function render() {
    if (!listNode) return;
    clear(listNode);
    for (let index = 0; index < rows.length; index += 1) listNode.append(rowNode(rows[index], index));
    if (emptyNode) emptyNode.hidden = rows.length > 0;
  }

  /** 打开展示当前顺序（先套用已有本机顺序，再把缺省项按时间补齐）。 */
  function open(order = []) {
    const merged = mergeRoomOrder(getRooms(), Array.isArray(order) ? order : []);
    rows = merged;
    render();
  }

  /** 退出：把当前顺序交回去（拖动中途退出也保存）。 */
  function close() {
    dragging = null;
    return persist();
  }

  return { open, close, keys: () => keys(), render, rows: () => [...rows] };
}
