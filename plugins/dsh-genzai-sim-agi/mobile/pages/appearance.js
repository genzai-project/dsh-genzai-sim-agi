/**
 * @file mobile/pages/appearance.js
 * @role P65-R3 外观页：六套预设 / 背景图（本机压缩存 IndexedDB）/ 主色 / 动效三档 /
 *       主题包导入（粘贴或选文件）/ 导出（可回读）/ 恢复默认。
 * @exports createAppearancePage
 * @deps ../theme.js、../db.js、../ui.js（el/textContent；无 HTML 字符串、无内联 CSS 属性）
 * @note ① 主题通过 CSSOM 写 `--m-*` 变量（不是 style 属性），CSP 下允许；
 *       ② 背景图只在本机：读文件 → 长边 ≤2048 → JPEG/PNG → 存 settings.themeBackground（≤4MB）；
 *          导出的主题包只带颜色，不带这张图（图太大，换手机要重选）；
 *       ③ 导入严格走 theme.validateThemePack；非法包给中文原因，坏 JSON 不落地。
 */
import { $, clear, el, toast } from '../ui.js';
import * as db from '../db.js';
import {
  THEME_PRESETS, applySavedTheme, effectiveDark, exportThemePack, parseThemePack, presetPack,
} from '../theme.js';

const BACKGROUND_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_BACKGROUND_BYTES = 4 * 1024 * 1024;
const LONG_EDGE = 2048;

function readFileAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读不了这个文件'));
    reader.readAsDataURL(blob);
  });
}

/** 选中的背景图 → 长边 ≤2048、≤4MB 的 data URL（背景统一转 JPEG，省体积）。 */
async function prepareBackground(file) {
  if (!file) throw new Error('没有选文件');
  if (!BACKGROUND_TYPES.includes(String(file.type))) throw new Error('只支持 jpg / png / webp');
  if (file.size > MAX_BACKGROUND_BYTES) throw new Error('图片超过 4MB，先压一下再选');
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error('这张图读不出来，换一张试试'); }
  const longEdge = Math.max(bitmap.width, bitmap.height);
  const scale = longEdge > LONG_EDGE ? LONG_EDGE / longEdge : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
  if (!blob) throw new Error('压缩失败，换一张试试');
  if (blob.size > MAX_BACKGROUND_BYTES) throw new Error('压缩后还是超过 4MB，换一张小点的');
  return readFileAsDataUrl(blob);
}

/**
 * @param {{root:HTMLElement, getTheme?:Function, onChange?:Function}} options
 *   getTheme() → 'system' | 'light' | 'dark'（当前深色设置）
 */
export function createAppearancePage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createAppearancePage 需要 root');
  const getTheme = typeof options.getTheme === 'function' ? options.getTheme : () => 'system';
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
  let settings = {};

  async function load() {
    try { settings = await db.loadSettings(); } catch { settings = {}; }
    return settings;
  }

  function isDarkNow() {
    return effectiveDark(getTheme(), (query) => window.matchMedia(query));
  }

  async function persist(patch, { restore = false } = {}) {
    settings = { ...settings, ...patch };
    if (restore) {
      delete settings.themePreset;
      delete settings.themePack;
      delete settings.themeBackground;
    }
    try { await db.saveSettings(settings); } catch { toast('设置没能保存（本机存储不可用）', 'error'); }
    applySavedTheme(document, settings, { dark: isDarkNow() });
    onChange(settings);
  }

  function renderPresets(box) {
    const current = settings.themePack ? '' : String(settings.themePreset || 'default');
    const grid = el('div', { className: 'appearance-presets' });
    for (const preset of THEME_PRESETS) {
      const on = preset.id === current;
      const button = el('button', {
        className: `appearance-preset${on ? ' is-on' : ''}`,
        attrs: { type: 'button', 'data-preset': preset.id, 'aria-pressed': on ? 'true' : 'false' },
      });
      button.append(el('b', { text: preset.name }));
      button.append(el('span', { text: preset.note }));
      if (on) button.append(el('em', { className: 'appearance-current', text: '当前' }));
      button.addEventListener('click', async () => {
        await persist({ themePreset: preset.id, themePack: null });
        render();
        toast(`已换成「${preset.name}」`, 'ok');
      });
      grid.append(button);
    }
    box.append(grid);
  }

  function renderBackground(box) {
    const card = el('section', { className: 'card' });
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: '背景' }));
    card.append(head);
    if (settings.themeBackground) {
      const preview = el('div', { className: 'appearance-preview' });
      preview.append(el('img', { className: 'appearance-preview-img', attrs: { src: settings.themeBackground, alt: '当前背景' } }));
      card.append(preview);
    } else {
      card.append(el('p', { className: 'card-note', text: '还没设背景图；选一张，只放在这台手机上。' }));
    }
    const actions = el('div', { className: 'card-actions' });
    const label = el('label', { className: 'btn btn-small btn-ghost', text: '选背景图' });
    const input = el('input', {
      className: 'sr-only', attrs: { type: 'file', accept: 'image/jpeg,image/png,image/webp' },
    });
    label.append(input);
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      try {
        const dataUrl = await prepareBackground(file);
        await persist({ themeBackground: dataUrl });
        render();
        toast('背景已换（只在这台手机上）', 'ok');
      } catch (error) {
        toast(error?.message || '背景没换成', 'error');
      } finally {
        input.value = '';
      }
    });
    actions.append(label);
    if (settings.themeBackground) {
      const clearButton = el('button', { className: 'btn btn-small btn-ghost', text: '去掉背景', attrs: { type: 'button' } });
      clearButton.addEventListener('click', async () => {
        await persist({ themeBackground: '' });
        render();
        toast('背景已去掉', 'ok');
      });
      actions.append(clearButton);
    }
    card.append(actions);
    card.append(el('p', { className: 'card-note', text: '背景图压到长边 2048、最大 4MB；只存本机，换手机要重选。' }));
    box.append(card);
  }

  function renderAccent(box) {
    const card = el('section', { className: 'card' });
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: '主色' }));
    card.append(head);
    const row = el('div', { className: 'settings-row' });
    row.append(el('span', { className: 'settings-label', text: '换一个主色（只影响这台手机）' }));
    const input = el('input', { className: 'appearance-color', attrs: { type: 'color', 'aria-label': '主色' } });
    input.value = settings.themePack?.colors?.accent || '#4d6bfe';
    input.addEventListener('change', async () => {
      const base = settings.themePack || presetPack(settings.themePreset || 'default');
      const pack = { ...base, colors: { ...base.colors, accent: input.value }, name: base.name };
      await persist({ themePack: pack, themePreset: null });
      toast('主色已换', 'ok');
    });
    row.append(input);
    card.append(row);
    box.append(card);
  }

  function renderMotion(box) {
    const card = el('section', { className: 'card' });
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: '动效' }));
    card.append(head);
    const row = el('div', { className: 'settings-row' });
    row.append(el('span', { className: 'settings-label', text: '界面动起来多少' }));
    const current = Number(settings.themePack?.motion?.level ?? presetPack(settings.themePreset || 'default').motion.level);
    const group = el('div', { className: 'seg', attrs: { role: 'group', 'aria-label': '动效' } });
    for (const [level, label] of [[0, '关'], [1, '轻'], [2, '明显']]) {
      const on = level === current;
      const button = el('button', {
        className: `seg-btn${on ? ' on' : ''}`, text: label,
        attrs: { type: 'button', 'aria-pressed': on ? 'true' : 'false', 'data-motion': String(level) },
      });
      button.addEventListener('click', async () => {
        const base = settings.themePack || presetPack(settings.themePreset || 'default');
        const pack = { ...base, motion: { ...(base.motion || {}), level } };
        await persist({ themePack: pack, themePreset: null });
        render();
        toast(`动效：${label}`, 'ok');
      });
      group.append(button);
    }
    row.append(group);
    card.append(row);
    box.append(card);
  }

  function renderPack(box) {
    const card = el('section', { className: 'card' });
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: '主题包（给 AI 用）' }));
    card.append(head);
    card.append(el('p', {
      className: 'card-note',
      text: '把主题包 JSON 粘进来，或选一个 .json 文件；校验不过会写清哪一项不对。',
    }));
    const area = el('textarea', {
      className: 'appearance-json', attrs: { rows: '5', placeholder: '粘贴主题包 JSON', spellcheck: 'false' },
    });
    const fileLabel = el('label', { className: 'btn btn-small btn-ghost', text: '选文件' });
    const fileInput = el('input', { className: 'sr-only', attrs: { type: 'file', accept: 'application/json,.json' } });
    fileLabel.append(fileInput);
    const importButton = el('button', { className: 'btn btn-small btn-primary', text: '导入', attrs: { type: 'button' } });
    const exportButton = el('button', { className: 'btn btn-small btn-ghost', text: '导出当前主题', attrs: { type: 'button' } });
    const errorBox = el('div', { className: 'form-error', attrs: { role: 'status', 'aria-live': 'polite' } });
    errorBox.hidden = true;
    const actions = el('div', { className: 'card-actions' });
    actions.append(fileLabel, importButton, exportButton);
    card.append(area, actions, errorBox);

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try { area.value = String(await file.text()).slice(0, 120000); } catch { toast('文件读不出来', 'error'); }
      fileInput.value = '';
    });
    importButton.addEventListener('click', async () => {
      const checked = parseThemePack(area.value);
      if (!checked.ok) {
        errorBox.hidden = false;
        clear(errorBox);
        const title = el('b', { text: '这个主题包不能用：' });
        errorBox.append(title);
        for (const line of checked.errors.slice(0, 6)) errorBox.append(el('span', { text: line }));
        return;
      }
      errorBox.hidden = true;
      const pack = { ...checked.pack };
      settings = { ...settings, themePack: pack, themePreset: null, themeBackground: '' };
      try { await db.saveSettings(settings); } catch { toast('主题包没能保存', 'error'); }
      applySavedTheme(document, settings, { dark: isDarkNow() });
      onChange(settings);
      render();
      toast(checked.warnings.length ? `已导入（${checked.warnings[0]}）` : '主题包已导入', 'ok');
    });
    exportButton.addEventListener('click', () => {
      const base = settings.themePack || presetPack(settings.themePreset || 'default');
      const text = exportThemePack({ ...base, background: { color: base.colors?.bg } });
      area.value = text;
      errorBox.hidden = true;
      toast('已生成主题包 JSON，可复制', 'ok');
    });
    card.append(el('p', {
      className: 'card-note',
      text: '格式说明在 docs/MOBILE-THEME.md；导出的 JSON 只带颜色/圆角/字号/动效，不带本机背景图。',
    }));
    box.append(card);
  }

  function renderReset(box) {
    const card = el('section', { className: 'card' });
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: '恢复默认' }));
    card.append(head);
    card.append(el('p', { className: 'card-note', text: '回到默认蓝、动效轻、去掉背景图；字号/深浅设置不动。' }));
    const actions = el('div', { className: 'card-actions' });
    const button = el('button', { className: 'btn btn-small btn-ghost', text: '恢复默认外观', attrs: { type: 'button' } });
    button.addEventListener('click', async () => {
      await persist({}, { restore: true });
      render();
      toast('外观已恢复默认', 'ok');
    });
    actions.append(button);
    card.append(actions);
    box.append(card);
  }

  function render() {
    clear(root);
    const wrap = el('div', { className: 'appearance' });
    const presets = el('section', { className: 'card' });
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: '预设' }));
    presets.append(head);
    renderPresets(presets);
    wrap.append(presets);
    renderBackground(wrap);
    renderAccent(wrap);
    renderMotion(wrap);
    renderPack(wrap);
    renderReset(wrap);
    root.append(wrap);
  }

  return {
    async open() {
      await load();
      render();
    },
    render,
  };
}
