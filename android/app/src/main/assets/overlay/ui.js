/**
 * @file mobile/ui.js
 * @role P56-R9 手机 PWA 的 DOM 小工具：创建节点、屏幕切换、页签、弹层、toast、时间/字节格式化、复制。
 * @exports $, $$, el, clear, setCssVar, showScreen, setTab, toast, confirmDialog, formatClock,
 *          formatDay, formatBytes, copyText, scrollBottom
 * @deps 无（只用浏览器 DOM；不写内联 style/事件）
 * @note 所有用户内容只用 textContent 写入；隐藏状态一律用 hidden 属性 + CSS [hidden]。
 */

export function $(selector, root = document) {
  return root.querySelector(selector);
}

export function $$(selector, root = document) {
  return [...root.querySelectorAll(selector)];
}

/**
 * 创建元素。
 * @param {string} tag
 * @param {{className?:string, text?:string, attrs?:object, children?:Node[]}} [options]
 */
export function el(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined && options.text !== null) node.textContent = String(options.text);
  for (const [key, value] of Object.entries(options.attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of options.children || []) {
    if (child) node.append(child);
  }
  return node;
}

export function clear(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

/**
 * 只通过 CSSOM 写自定义属性（P65-R3 允许的唯一内联样式写法：不拼 style 字符串）。
 * 没有 CSSOM 的替身节点退化成属性，便于纯 DOM 测试读取。
 * @param {HTMLElement} node
 * @param {string} name 形如 `--crop-x`
 * @param {string|number} value
 */
export function setCssVar(node, name, value) {
  if (!node) return;
  if (node.style && typeof node.style.setProperty === 'function') {
    node.style.setProperty(name, String(value));
    return;
  }
  if (typeof node.setAttribute === 'function') node.setAttribute(name, String(value));
}

const SCREENS = ['boot', 'pair', 'revoked', 'shell'];

/** 只显示一个顶层屏幕（boot/pair/revoked/shell）。 */
export function showScreen(name) {
  const target = String(name ?? '');
  for (const item of SCREENS) {
    const node = document.getElementById(`screen-${item}`);
    if (node) node.hidden = item !== target;
  }
}

/** 底部三页签：chat / switch / me。 */
export function setTab(tab) {
  const target = String(tab ?? 'chat');
  for (const button of $$('[data-tab]')) {
    const on = button.getAttribute('data-tab') === target;
    button.classList.toggle('on', on);
    button.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  for (const page of $$('[data-page]')) {
    page.hidden = page.getAttribute('data-page') !== target;
  }
  return target;
}

let toastTimer = null;

/** 顶部轻提示；kind: '' | 'ok' | 'error'。 */
export function toast(text, kind = '') {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = String(text ?? '');
  node.className = `toast${kind ? ` is-${kind}` : ''}`;
  node.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 2800);
}

/**
 * 二次确认弹层。返回 Promise<boolean>；不写内联 style。
 * @param {{title:string, body:string, confirmText?:string, cancelText?:string, danger?:boolean,
 *   strong?:boolean, note?:string}} options
 */
export function confirmDialog(options = {}) {
  const root = document.getElementById('modal-root');
  if (!root) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (value) => {
      root.hidden = true;
      clear(root);
      document.removeEventListener('keydown', onKey, true);
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); done(false); }
    };
    const title = el('h2', { className: 'modal-title', text: options.title || '确认一下' });
    const body = el('p', { className: 'modal-body', text: options.body || '' });
    const note = options.note ? el('p', { className: 'modal-note', text: options.note }) : null;
    const cancel = el('button', {
      className: 'btn btn-ghost',
      text: options.cancelText || '取消',
      attrs: { type: 'button' },
    });
    const confirm = el('button', {
      className: `btn ${options.danger ? 'btn-danger' : 'btn-primary'}`,
      text: options.confirmText || (options.strong ? '我确认' : '确定'),
      attrs: { type: 'button' },
    });
    const panel = el('div', { className: 'modal', attrs: { role: 'dialog', 'aria-modal': 'true' } });
    panel.append(title, body);
    if (note) panel.append(note);
    if (options.strong) panel.append(el('p', { className: 'modal-strong', text: '这是危险动作，需要再确认一次。' }));
    const actions = el('div', { className: 'modal-actions' });
    actions.append(cancel, confirm);
    panel.append(actions);
    const backdrop = el('div', { className: 'modal-backdrop' });
    backdrop.append(panel);
    backdrop.addEventListener('click', (event) => { if (event.target === backdrop) done(false); });
    cancel.addEventListener('click', () => done(false));
    confirm.addEventListener('click', () => done(true));
    document.addEventListener('keydown', onKey, true);
    clear(root);
    root.append(backdrop);
    root.hidden = false;
    confirm.focus();
  });
}

function toDate(value) {
  if (value === undefined || value === null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** HH:MM（本地时区）。 */
export function formatClock(value) {
  const date = toDate(value);
  if (!date) return '';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 日期分隔：今天 / 昨天 / M 月 D 日。 */
export function formatDay(value) {
  const date = toDate(value);
  if (!date) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diff = Math.round((today - day) / 86_400_000);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/** 字节数 → 可读大小（只用于展示，不参与协议）。 */
export function formatBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 复制文本：优先 Clipboard API，退化到临时 textarea（HTTP 下也能用）。 */
export async function copyText(text) {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {}
  try {
    const area = el('textarea', { className: 'offscreen', attrs: { readonly: true, 'aria-hidden': 'true' } });
    area.value = value;
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok === true;
  } catch {
    return false;
  }
}

/** 只在用户已经在底部附近时自动滚动，避免打断向上翻历史。 */
export function scrollBottom(container, { force = false } = {}) {
  if (!container) return;
  const near = container.scrollHeight - container.scrollTop - container.clientHeight < 96;
  if (force || near) container.scrollTop = container.scrollHeight;
}
