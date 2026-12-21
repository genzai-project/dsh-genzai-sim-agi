/**
 * @file mobile/components.js
 * @role P65-R2 手机端通用组件：头像（含首字色块）/ 卡片 / 列表行 / 气泡壳 / 封面 / 空态 /
 *       开关钮 / 分段控件 / 折叠块 / 确认条 / 底部功能键。
 * @exports avatar, card, listRow, bubble, cover, emptyState, switchButton, segmented,
 *          collapsible, confirmBar, bottomActions
 * @deps ./ui.js（el / textContent）
 * @note ① 全部用 `el()` 构建，用户内容只用 textContent，不写 HTML 字符串 / 内联 style；
 *       ② 尺寸/颜色/间距全部落 CSS 类（`cmp-*`），组件不接收像素参数；
 *       ③ 组件不含业务请求，事件只回调用方；同一个组件在浅/深色下同构（只换变量）。
 */
import { el } from './ui.js';

const AVATAR_SIZES = new Set(['sm', 'md', 'lg']);

/** 首字：按码点取第一个字符（emoji / 中文都只取一个）。 */
export function initialOf(name) {
  const chars = Array.from(String(name || '?').trim());
  return chars.length ? chars[0] : '?';
}

/** 稳定的色块序号 0–5：同一个昵称永远同一个颜色。 */
export function colorIndexOf(name) {
  let hash = 0;
  for (const char of String(name || '')) hash = (hash * 31 + char.codePointAt(0)) % 997;
  return hash % 6;
}

/**
 * 头像：有图用 img，没图用首字色块（正常状态，不是错误）。
 * @param {{name?:string, url?:string, size?:'sm'|'md'|'lg', className?:string, alt?:string}} options
 */
export function avatar(options = {}) {
  const size = AVATAR_SIZES.has(options.size) ? options.size : 'md';
  const className = `avatar avatar-${size}${options.className ? ` ${options.className}` : ''}`;
  const url = String(options.url || '').trim();
  if (url) {
    return el('img', { className, attrs: { src: url, alt: options.alt || '', loading: 'lazy' } });
  }
  return el('span', {
    className: `${className} avatar-initial avatar-c${colorIndexOf(options.name)}`,
    text: initialOf(options.name),
    attrs: { 'aria-hidden': 'true' },
  });
}

/**
 * 卡片：一节 `.card`，可选标题 + 说明 + 子节点 + 底部动作。一屏一主卡由页面自己控制。
 * @param {{title?:string, note?:string, children?:Node[], actions?:Node[], className?:string}} options
 */
export function card(options = {}) {
  const node = el('section', { className: `card${options.className ? ` ${options.className}` : ''}` });
  if (options.title) {
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: options.title }));
    node.append(head);
  }
  for (const child of options.children || []) if (child) node.append(child);
  if (options.note) node.append(el('p', { className: 'card-note', text: options.note }));
  if (Array.isArray(options.actions) && options.actions.length) {
    const actions = el('div', { className: 'card-actions' });
    for (const action of options.actions) if (action) actions.append(action);
    node.append(actions);
  }
  return node;
}

/**
 * 列表行：QQ 那样一行一件事（头像/标题/副标题/右侧元信息）。
 * @param {{title?:string, subtitle?:string, meta?:string, leading?:Node, trailing?:Node,
 *   onClick?:Function, className?:string, attrs?:object}} options
 */
export function listRow(options = {}) {
  const tag = typeof options.onClick === 'function' ? 'button' : 'div';
  const attrs = { ...(options.attrs || {}) };
  if (tag === 'button') attrs.type = 'button';
  const row = el(tag, { className: `list-row${options.className ? ` ${options.className}` : ''}`, attrs });
  if (options.leading) row.append(el('span', { className: 'list-row-leading', children: [options.leading] }));
  const body = el('span', { className: 'list-row-body' });
  if (options.title) body.append(el('span', { className: 'list-row-title', text: options.title }));
  if (options.subtitle) body.append(el('span', { className: 'list-row-subtitle', text: options.subtitle }));
  row.append(body);
  if (options.meta) row.append(el('span', { className: 'list-row-meta', text: options.meta }));
  if (options.trailing) row.append(el('span', { className: 'list-row-trailing', children: [options.trailing] }));
  if (tag === 'button') row.addEventListener('click', () => options.onClick());
  return row;
}

/**
 * 气泡壳：只负责左右、头像、圆角与最大宽；内容由页面塞（文字/图片/文件卡）。
 * @param {{side?:'left'|'right', avatarNode?:Node, children?:Node[], className?:string,
 *   label?:string}} options
 */
export function bubble(options = {}) {
  const side = options.side === 'right' ? 'right' : 'left';
  const row = el('div', {
    className: `cmp-bubble-row is-${side}${options.className ? ` ${options.className}` : ''}`,
    attrs: options.label ? { 'aria-label': options.label } : {},
  });
  if (options.avatarNode) row.append(el('span', { className: 'cmp-bubble-avatar', children: [options.avatarNode] }));
  const body = el('div', { className: 'cmp-bubble' });
  for (const child of options.children || []) if (child) body.append(child);
  row.append(body);
  return row;
}

/**
 * 封面：作品/相册的方形封面；没有图时给一块底色和首字（不报错、不空白）。
 * @param {{url?:string, name?:string, className?:string, alt?:string}} options
 */
export function cover(options = {}) {
  const className = `cmp-cover${options.className ? ` ${options.className}` : ''}`;
  const url = String(options.url || '').trim();
  if (url) {
    return el('div', {
      className,
      children: [el('img', { className: 'cmp-cover-img', attrs: { src: url, alt: options.alt || '', loading: 'lazy' } })],
    });
  }
  return el('div', {
    className: `${className} is-empty`,
    children: [el('span', { className: `avatar avatar-initial avatar-c${colorIndexOf(options.name)}`, text: initialOf(options.name) })],
  });
}

/**
 * 空态：标题 + 说明 +（可选）下一步按钮；空态只在「确实为空」时用，加载/出错不用它。
 * @param {{title:string, note:string, actionText?:string, onAction?:Function}} options
 */
export function emptyState(options = {}) {
  const box = el('div', { className: 'empty' });
  box.append(el('b', { text: options.title || '这里还是空的' }));
  box.append(el('span', { text: options.note || '' }));
  if (options.actionText && typeof options.onAction === 'function') {
    const button = el('button', { className: 'btn btn-small btn-ghost', text: options.actionText, attrs: { type: 'button' } });
    button.addEventListener('click', () => options.onAction());
    box.append(button);
  }
  return box;
}

/**
 * 开关钮：只用 aria-checked 表达状态，样式走 `.cmp-switch`。
 * @param {{label:string, checked?:boolean, disabled?:boolean, onChange?:Function, name?:string}} options
 */
export function switchButton(options = {}) {
  const on = options.checked === true;
  const button = el('button', {
    className: `cmp-switch${on ? ' is-on' : ''}`,
    attrs: {
      type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false',
      'aria-label': options.label || '', 'data-switch': options.name || '',
    },
  });
  if (options.disabled) button.disabled = true;
  const label = el('span', { className: 'cmp-switch-label', text: options.label || '' });
  const track = el('span', { className: 'cmp-switch-track', attrs: { 'aria-hidden': 'true' } });
  track.append(el('i', { className: 'cmp-switch-knob' }));
  button.append(label, track);
  button.addEventListener('click', () => {
    if (button.disabled) return;
    const next = button.getAttribute('aria-checked') !== 'true';
    button.setAttribute('aria-checked', next ? 'true' : 'false');
    button.classList.toggle('is-on', next);
    if (typeof options.onChange === 'function') options.onChange(next);
  });
  return button;
}

/**
 * 分段控件：一行等宽；value 为当前值，onPick(value)。
 * @param {{items:{value:string,label:string}[], value?:string, label?:string, onPick?:Function}} options
 */
export function segmented(options = {}) {
  const group = el('div', { className: 'seg', attrs: { role: 'group', 'aria-label': options.label || '' } });
  for (const item of options.items || []) {
    const on = String(item.value) === String(options.value);
    const button = el('button', {
      className: `seg-btn${on ? ' on' : ''}`,
      text: item.label,
      attrs: { type: 'button', 'aria-pressed': on ? 'true' : 'false', 'data-value': item.value },
    });
    button.addEventListener('click', () => {
      for (const other of group.querySelectorAll('.seg-btn')) {
        const active = other === button;
        other.classList.toggle('on', active);
        other.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      if (typeof options.onPick === 'function') options.onPick(item.value);
    });
    group.append(button);
  }
  return group;
}

/**
 * 折叠块：头一行可点，内容固定高滑框；默认收起，open=true 时展开。
 * @param {{title:string, summary?:string, open?:boolean, children?:Node[]}} options
 */
export function collapsible(options = {}) {
  const open = options.open === true;
  const box = el('section', { className: `cmp-collapse${open ? ' is-open' : ''}` });
  const head = el('button', {
    className: 'cmp-collapse-head',
    attrs: { type: 'button', 'aria-expanded': open ? 'true' : 'false' },
  });
  head.append(el('span', { className: 'cmp-collapse-title', text: options.title || '' }));
  if (options.summary) head.append(el('span', { className: 'cmp-collapse-summary', text: options.summary }));
  const body = el('div', { className: 'cmp-collapse-body' });
  for (const child of options.children || []) if (child) body.append(child);
  if (!open) body.hidden = true;
  head.addEventListener('click', () => {
    const next = head.getAttribute('aria-expanded') !== 'true';
    head.setAttribute('aria-expanded', next ? 'true' : 'false');
    box.classList.toggle('is-open', next);
    body.hidden = !next;
  });
  box.append(head, body);
  return box;
}

/**
 * 确认条：危险动作前的一条内联确认（不弹窗时用）；事件只回调，不做请求。
 * @param {{text:string, confirmText?:string, cancelText?:string, danger?:boolean,
 *   onConfirm?:Function, onCancel?:Function}} options
 */
export function confirmBar(options = {}) {
  const bar = el('div', { className: `cmp-confirm${options.danger ? ' is-danger' : ''}`, attrs: { role: 'group' } });
  bar.append(el('span', { className: 'cmp-confirm-text', text: options.text || '' }));
  const actions = el('div', { className: 'cmp-confirm-actions' });
  const cancel = el('button', { className: 'btn btn-small btn-ghost', text: options.cancelText || '取消', attrs: { type: 'button' } });
  const confirm = el('button', {
    className: `btn btn-small ${options.danger ? 'btn-danger' : 'btn-primary'}`,
    text: options.confirmText || '确定',
    attrs: { type: 'button' },
  });
  cancel.addEventListener('click', () => { if (typeof options.onCancel === 'function') options.onCancel(); });
  confirm.addEventListener('click', () => { if (typeof options.onConfirm === 'function') options.onConfirm(); });
  actions.append(cancel, confirm);
  bar.append(actions);
  return bar;
}

/**
 * 底部功能键行（图片 / 文件 / 语音 / 视频）：只渲染按钮，动作由调用方给。
 * @param {{items:{label:string, icon?:string, key?:string, onClick?:Function}[]}} options
 */
export function bottomActions(options = {}) {
  const bar = el('div', { className: 'cmp-bottom-actions', attrs: { role: 'group', 'aria-label': '消息功能' } });
  for (const item of options.items || []) {
    const button = el('button', {
      className: 'cmp-action-key',
      text: item.label,
      attrs: { type: 'button', 'data-action-key': item.key || item.label },
    });
    if (typeof item.onClick === 'function') button.addEventListener('click', () => item.onClick());
    bar.append(button);
  }
  return bar;
}
