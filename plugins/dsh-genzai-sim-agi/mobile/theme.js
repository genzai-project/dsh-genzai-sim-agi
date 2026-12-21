/**
 * @file mobile/theme.js
 * @role P65-R3 手机端主题：6 套预设 + 背景/主色/动效/图标色调 + 主题包 JSON 校验/导入/导出。
 * @exports THEME_PRESETS, THEME_PACK_FIELDS, THEME_VARS, presetPack, normalizeThemePack,
 *          validateThemePack, parseThemePack, exportThemePack, themeVarsOf, applyTheme, clearTheme,
 *          colorIsValid, effectiveDark
 * @deps 无（纯逻辑；applyTheme 只碰 document.documentElement 的 CSS 变量与 data-* 属性）
 * @note ① 主题包只允许白名单字段/变量名；颜色只认 #rgb / #rrggbb / rgba()；
 *       ② 任何字符串里出现 url( / expression / < / javascript: 一律拒绝（防注入）；
 *       ③ 背景图只接受本机压缩后的 data:image/(jpeg|png|webp)（≤4MB），不引用外部 URL；
 *       ④ 默认不发请求、不写 data/；存本机 IndexedDB（调用方用 db.saveSettings）。
 */

/** 颜色字段 → CSS 变量（颜色的唯一白名单）。 */
export const COLOR_VARS = Object.freeze({
  bg: '--m-bg',
  surface: '--m-surface',
  surface2: '--m-surface-2',
  overlay: '--m-overlay',
  text: '--m-text',
  muted: '--m-muted',
  line: '--m-line',
  lineSoft: '--m-line-soft',
  accent: '--m-accent',
  accentSoft: '--m-accent-soft',
  accentLine: '--m-accent-line',
  onAccent: '--m-on-accent',
  ok: '--m-ok',
  warn: '--m-warn',
  err: '--m-err',
  okText: '--m-ok-text',
  warnText: '--m-warn-text',
  errText: '--m-err-text',
  dangerSoft: '--m-danger-soft',
  scrim: '--m-scrim',
});

/** 其它结构化字段 → CSS 变量。 */
export const THEME_VARS = Object.freeze({
  '--m-radius-sm': { field: 'radius.sm', unit: 'px', min: 0, max: 24 },
  '--m-radius-md': { field: 'radius.md', unit: 'px', min: 0, max: 24 },
  '--m-radius-lg': { field: 'radius.lg', unit: 'px', min: 0, max: 24 },
  '--m-font-sm': { field: 'font.sm', unit: 'px', min: 10, max: 20 },
  '--m-font-md': { field: 'font.md', unit: 'px', min: 10, max: 20 },
  '--m-font-lg': { field: 'font.lg', unit: 'px', min: 10, max: 20 },
  '--m-font-xl': { field: 'font.xl', unit: 'px', min: 10, max: 20 },
  '--m-bubble-max': { field: 'bubble.max', unit: 'px', min: 200, max: 600 },
  '--m-motion-fast': { field: 'motion.fast', unit: 'ms', min: 0, max: 600 },
  '--m-motion-base': { field: 'motion.base', unit: 'ms', min: 0, max: 600 },
  '--m-motion-slow': { field: 'motion.slow', unit: 'ms', min: 0, max: 600 },
  '--m-icon-tint': { field: 'icon.tint', unit: '', min: 0, max: 0 },
});

/** 主题包顶层字段白名单（未知字段忽略 + 提示）。 */
export const THEME_PACK_FIELDS = Object.freeze(['version', 'name', 'colors', 'colorsDark', 'radius', 'font', 'bubble', 'background', 'motion', 'icon']);

const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const RGBA_RE = /^rgba\(\s*(?:\d{1,3})\s*,\s*(?:\d{1,3})\s*,\s*(?:\d{1,3})\s*,\s*(?:0|1|0?\.\d+)\s*\)$/;
const DATA_IMAGE_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const DANGEROUS_RE = /url\s*\(|expression\s*\(|@import|javascript:|<|>/i;
const MAX_PACK_BYTES = 64 * 1024;
const MAX_BACKGROUND_BYTES = 4 * 1024 * 1024;
const MAX_NAME = 40;

export function colorIsValid(value) {
  const text = String(value ?? '');
  return COLOR_RE.test(text) || RGBA_RE.test(text);
}

const MOTION_LEVELS = {
  0: { fast: 0, base: 0, slow: 0 },
  1: { fast: 120, base: 180, slow: 240 },
  2: { fast: 180, base: 240, slow: 320 },
};

const LIGHT_BASE = {
  bg: '#f5f6f8', surface: '#ffffff', surface2: '#f2f4f7', overlay: '#ffffff',
  text: '#1f2328', muted: '#5b6472', line: '#d0d5dd', lineSoft: '#e3e6ee',
  accent: '#4d6bfe', accentSoft: '#eef1ff', accentLine: '#c9d2ff', onAccent: '#ffffff',
  ok: '#1f9d55', warn: '#a86400', err: '#d93a3f',
  okText: '#167a43', warnText: '#8a5400', errText: '#b42328', dangerSoft: '#fdecec',
  scrim: 'rgba(20,26,40,0.42)',
};

const DARK_BASE = {
  bg: '#151517', surface: '#232324', surface2: '#2c2c2e', overlay: '#232324',
  text: '#f9fafb', muted: '#cfd3d6', line: '#3a3a3c', lineSoft: '#2f2f31',
  accent: '#6b8bff', accentSoft: '#232c4d', accentLine: '#3b4a86', onAccent: '#0d1020',
  ok: '#3dd68c', warn: '#f5a623', err: '#ff6369',
  okText: '#7ee2b4', warnText: '#f7c168', errText: '#ff9a9e', dangerSoft: '#3a2022',
  scrim: 'rgba(0,0,0,0.58)',
};

const merge = (base, extra) => ({ ...base, ...(extra || {}) });

/** 6 套预设：每套只给颜色覆盖值 + 动效档 + 图标色调；结构（圆角/字号）走默认。 */
const PRESET_DEFS = [
  {
    id: 'default', name: '默认蓝', note: 'DeepSeek 蓝，跟电脑端一套。', motion: 1,
    light: {}, dark: {},
  },
  {
    id: 'night', name: '夜航', note: '深蓝底，夜里看不刺眼。', motion: 1,
    light: {
      bg: '#0f1626', surface: '#17213a', surface2: '#1e2a47', overlay: '#17213a',
      text: '#e8eeff', muted: '#9fb0d0', line: '#2b3a5c', lineSoft: '#22304d',
      accent: '#7aa2ff', accentSoft: '#1b2949', accentLine: '#33497a', onAccent: '#0b1222',
      ok: '#4fd1a1', warn: '#f0b45a', err: '#ff7b7b',
      okText: '#8fe6c4', warnText: '#f6cd8f', errText: '#ffb0b0', dangerSoft: '#3a222a',
      scrim: 'rgba(0,0,0,0.6)',
    },
    dark: { bg: '#070b14', surface: '#101a2e', surface2: '#16223a', overlay: '#101a2e', line: '#25344f', lineSoft: '#1c2941' },
  },
  {
    id: 'warm', name: '暖纸', note: '米色纸感，白天看着暖。', motion: 1,
    light: {
      bg: '#f6efe3', surface: '#fffaf2', surface2: '#f1e7d7', overlay: '#fffaf2',
      text: '#3f3527', muted: '#7a6a55', line: '#d9c9b2', lineSoft: '#e8ddcb',
      accent: '#b5652d', accentSoft: '#f6e6d7', accentLine: '#e0c3a8', onAccent: '#fffaf2',
      ok: '#3f8f5e', warn: '#a86400', err: '#c1453f',
      okText: '#2f7049', warnText: '#8a5400', errText: '#a83a34', dangerSoft: '#fbe4e0',
      scrim: 'rgba(63,53,39,0.42)',
    },
    dark: {
      bg: '#1b1712', surface: '#262019', surface2: '#312a21', overlay: '#262019',
      text: '#f2e9dc', muted: '#c3b49e', line: '#453b2e', lineSoft: '#382f25',
      accent: '#d79355', accentSoft: '#3a2c1e', accentLine: '#5a4529', onAccent: '#1b1712',
      ok: '#6cc08f', warn: '#e0a860', err: '#ff8f88',
      okText: '#a5e0bc', warnText: '#f0c48c', errText: '#ffb4ae', dangerSoft: '#3a2420',
      scrim: 'rgba(0,0,0,0.6)',
    },
  },
  {
    id: 'celadon', name: '青瓷', note: '青绿瓷色，安静。', motion: 1,
    light: {
      bg: '#eef6f2', surface: '#ffffff', surface2: '#e3f0ea', overlay: '#ffffff',
      text: '#1f3a33', muted: '#5f7d73', line: '#c9ddd4', lineSoft: '#dbeae3',
      accent: '#2f8f7a', accentSoft: '#dff2ec', accentLine: '#b6ded3', onAccent: '#ffffff',
      ok: '#2f8f7a', warn: '#a86400', err: '#c1453f',
      okText: '#24705f', warnText: '#8a5400', errText: '#a83a34', dangerSoft: '#fbe4e0',
      scrim: 'rgba(31,58,51,0.42)',
    },
    dark: {
      bg: '#0d1714', surface: '#16241f', surface2: '#1e302a', overlay: '#16241f',
      text: '#e6f2ee', muted: '#a9c5bc', line: '#2c443c', lineSoft: '#22352f',
      accent: '#5cc0a6', accentSoft: '#1b332c', accentLine: '#33594d', onAccent: '#07110e',
      ok: '#5cc0a6', warn: '#e0a860', err: '#ff8f88',
      okText: '#9fe0cd', warnText: '#f0c48c', errText: '#ffb4ae', dangerSoft: '#3a2420',
      scrim: 'rgba(0,0,0,0.6)',
    },
  },
  {
    id: 'sakura', name: '樱', note: '淡粉，像 ta 挑的。', motion: 1,
    light: {
      bg: '#fff5f7', surface: '#ffffff', surface2: '#fde9ee', overlay: '#ffffff',
      text: '#3f2a31', muted: '#84636d', line: '#ecc9d3', lineSoft: '#f3dbe2',
      accent: '#d9668a', accentSoft: '#fde3eb', accentLine: '#f2c2d2', onAccent: '#ffffff',
      ok: '#3f8f5e', warn: '#a86400', err: '#c1453f',
      okText: '#2f7049', warnText: '#8a5400', errText: '#a83a34', dangerSoft: '#fbe4e0',
      scrim: 'rgba(63,42,49,0.42)',
    },
    dark: {
      bg: '#1a1216', surface: '#261a20', surface2: '#33232b', overlay: '#261a20',
      text: '#f7e8ed', muted: '#cbaeb8', line: '#4a333c', lineSoft: '#3a2830',
      accent: '#ef8fae', accentSoft: '#3a2029', accentLine: '#5c3444', onAccent: '#1a1216',
      ok: '#6cc08f', warn: '#e0a860', err: '#ff8f88',
      okText: '#a5e0bc', warnText: '#f0c48c', errText: '#ffb4ae', dangerSoft: '#3a2420',
      scrim: 'rgba(0,0,0,0.6)',
    },
  },
  {
    id: 'mono', name: '极简黑白', note: '没有彩色，只留灰阶。', motion: 1,
    light: {
      bg: '#ffffff', surface: '#ffffff', surface2: '#f2f2f2', overlay: '#ffffff',
      text: '#111111', muted: '#666666', line: '#cccccc', lineSoft: '#e5e5e5',
      accent: '#333333', accentSoft: '#ededed', accentLine: '#cfcfcf', onAccent: '#ffffff',
      ok: '#3f6b4f', warn: '#7a5a1f', err: '#8c2f2f',
      okText: '#2f523c', warnText: '#6a4d18', errText: '#7a2828', dangerSoft: '#f2e6e6',
      scrim: 'rgba(17,17,17,0.45)',
    },
    dark: {
      bg: '#0d0d0d', surface: '#171717', surface2: '#222222', overlay: '#171717',
      text: '#f5f5f5', muted: '#b5b5b5', line: '#333333', lineSoft: '#262626',
      accent: '#d9d9d9', accentSoft: '#2a2a2a', accentLine: '#4a4a4a', onAccent: '#111111',
      ok: '#9bc3a6', warn: '#d9b877', err: '#e39a9a',
      okText: '#b8d9c1', warnText: '#e8cd9a', errText: '#f0b4b4', dangerSoft: '#2e2020',
      scrim: 'rgba(0,0,0,0.62)',
    },
  },
];

export const THEME_PRESETS = Object.freeze(PRESET_DEFS.map((preset) => Object.freeze({
  id: preset.id,
  name: preset.name,
  note: preset.note,
  motion: preset.motion,
  light: Object.freeze(merge(LIGHT_BASE, preset.light)),
  dark: Object.freeze(merge(DARK_BASE, preset.dark)),
})));

const DEFAULT_RADIUS = { sm: 8, md: 12, lg: 16 };
const DEFAULT_FONT = { sm: 12, md: 13, lg: 15, xl: 17 };
const DEFAULT_BUBBLE = { max: 420 };

/** 预设 → 主题包（导出/保存/回读都用这一份结构）。 */
export function presetPack(id) {
  const preset = THEME_PRESETS.find((item) => item.id === id) || THEME_PRESETS[0];
  return {
    version: 1,
    name: preset.name,
    colors: { ...preset.light },
    colorsDark: { ...preset.dark },
    radius: { ...DEFAULT_RADIUS },
    font: { ...DEFAULT_FONT },
    bubble: { ...DEFAULT_BUBBLE },
    background: {},
    motion: { level: preset.motion },
    icon: {},
  };
}

function utf8Bytes(text) {
  try { return new TextEncoder().encode(text).length; } catch { return String(text).length; }
}

function packBytes(pack) {
  try { return utf8Bytes(JSON.stringify(pack)); } catch { return Infinity; }
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * 校验/规范化主题包。返回 { ok, pack, errors, warnings }；非法时 errors 是中文原因。
 * @param {object|string} input
 */
export function validateThemePack(input) {
  const errors = [];
  const warnings = [];
  let raw = input;
  if (typeof raw === 'string') {
    if (raw.length > MAX_PACK_BYTES) return { ok: false, pack: null, errors: ['主题包太长了（上限 64KB）'], warnings };
    try { raw = JSON.parse(raw); } catch { return { ok: false, pack: null, errors: ['不是合法 JSON：检查括号和引号'], warnings }; }
  }
  if (!isPlainObject(raw)) return { ok: false, pack: null, errors: ['主题包必须是一个 JSON 对象'], warnings };
  if (packBytes(raw) > MAX_PACK_BYTES) return { ok: false, pack: null, errors: ['主题包太长了（上限 64KB）'], warnings };
  for (const key of Object.keys(raw)) {
    if (!THEME_PACK_FIELDS.includes(key)) warnings.push(`未知字段「${key}」已忽略`);
  }
  // 任何字符串都可能被塞进 CSS：先扫危险片段。
  const scan = (value, path) => {
    if (typeof value === 'string') {
      if (DANGEROUS_RE.test(value)) errors.push(`${path} 含不允许的内容（url(/expression/< 等）`);
      return;
    }
    if (Array.isArray(value)) { value.forEach((item, index) => scan(item, `${path}[${index}]`)); return; }
    if (isPlainObject(value)) for (const [key, item] of Object.entries(value)) scan(item, `${path}.${key}`);
  };
  scan(raw, 'theme');

  const name = String(raw.name ?? '').trim();
  if (!name) errors.push('缺少 name（主题名）');
  else if (name.length > MAX_NAME) errors.push(`name 太长（上限 ${MAX_NAME} 字）`);

  const pack = {
    version: 1, name: name.slice(0, MAX_NAME),
    colors: {}, colorsDark: {}, radius: {}, font: {}, bubble: {}, background: {}, motion: {}, icon: {},
  };
  const readColors = (source, target, label) => {
    if (source === undefined) return;
    if (!isPlainObject(source)) { errors.push(`${label} 必须是对象`); return; }
    for (const [key, value] of Object.entries(source)) {
      if (!Object.prototype.hasOwnProperty.call(COLOR_VARS, key)) { warnings.push(`${label}.${key} 不认识，已忽略`); continue; }
      if (!colorIsValid(value)) { errors.push(`${label}.${key} 不是合法颜色（只认 #rgb/#rrggbb/rgba()）`); continue; }
      target[key] = String(value);
    }
  };
  readColors(raw.colors, pack.colors, 'colors');
  readColors(raw.colorsDark, pack.colorsDark, 'colorsDark');

  const readNumbers = (source, target, spec, label) => {
    if (source === undefined) return;
    if (!isPlainObject(source)) { errors.push(`${label} 必须是对象`); return; }
    for (const [key, value] of Object.entries(source)) {
      if (!Object.prototype.hasOwnProperty.call(spec, key)) { warnings.push(`${label}.${key} 不认识，已忽略`); continue; }
      const limit = spec[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < limit.min || value > limit.max) {
        errors.push(`${label}.${key} 超出范围（${limit.min}–${limit.max}）`);
        continue;
      }
      target[key] = value;
    }
  };
  readNumbers(raw.radius, pack.radius, { sm: { min: 0, max: 24 }, md: { min: 0, max: 24 }, lg: { min: 0, max: 24 } }, 'radius');
  readNumbers(raw.font, pack.font, { sm: { min: 10, max: 20 }, md: { min: 10, max: 20 }, lg: { min: 10, max: 20 }, xl: { min: 10, max: 20 } }, 'font');
  readNumbers(raw.bubble, pack.bubble, { max: { min: 200, max: 600 } }, 'bubble');

  if (raw.background !== undefined) {
    if (!isPlainObject(raw.background)) errors.push('background 必须是对象');
    else {
      for (const key of Object.keys(raw.background)) {
        if (!['color', 'image'].includes(key)) warnings.push(`background.${key} 不认识，已忽略`);
      }
      if (raw.background.color !== undefined) {
        if (colorIsValid(raw.background.color)) pack.background.color = String(raw.background.color);
        else errors.push('background.color 不是合法颜色');
      }
      if (raw.background.image !== undefined) {
        const image = String(raw.background.image);
        if (!DATA_IMAGE_RE.test(image)) errors.push('background.image 只接受 data:image/(jpeg|png|webp);base64');
        else if (image.length > MAX_BACKGROUND_BYTES) errors.push('背景图太大（上限 4MB）');
        else pack.background.image = image;
      }
    }
  }

  if (raw.motion !== undefined) {
    if (!isPlainObject(raw.motion)) errors.push('motion 必须是对象');
    else {
      const level = Number(raw.motion.level);
      if (![0, 1, 2].includes(level)) errors.push('motion.level 只能是 0 / 1 / 2');
      else pack.motion.level = level;
      for (const key of Object.keys(raw.motion)) {
        if (!['level', 'fast', 'base', 'slow'].includes(key)) warnings.push(`motion.${key} 不认识，已忽略`);
      }
      for (const key of ['fast', 'base', 'slow']) {
        if (raw.motion[key] === undefined) continue;
        const value = Number(raw.motion[key]);
        if (!Number.isFinite(value) || value < 0 || value > 600) errors.push(`motion.${key} 超出范围（0–600ms）`);
        else pack.motion[key] = value;
      }
    }
  }

  if (raw.icon !== undefined) {
    if (!isPlainObject(raw.icon)) errors.push('icon 必须是对象');
    else {
      for (const key of Object.keys(raw.icon)) if (key !== 'tint') warnings.push(`icon.${key} 不认识，已忽略`);
      if (raw.icon.tint !== undefined) {
        if (colorIsValid(raw.icon.tint)) pack.icon.tint = String(raw.icon.tint);
        else errors.push('icon.tint 不是合法颜色');
      }
    }
  }

  return { ok: errors.length === 0, pack: errors.length === 0 ? pack : null, errors, warnings };
}

/** 字符串入口（粘贴框/文件都用它）。 */
export function parseThemePack(text) {
  return validateThemePack(String(text ?? ''));
}

/** 导出为可回读的 JSON（字段顺序固定，方便 diff / 再导入等价判断）。 */
export function exportThemePack(pack) {
  const normalized = validateThemePack(pack);
  if (!normalized.ok) throw new Error(`主题包不合法：${normalized.errors[0]}`);
  const source = normalized.pack;
  const out = {
    version: 1,
    name: source.name,
    colors: { ...source.colors },
    colorsDark: { ...source.colorsDark },
    radius: { ...source.radius },
    font: { ...source.font },
    bubble: { ...source.bubble },
    background: { ...source.background },
    motion: { ...source.motion },
    icon: { ...source.icon },
  };
  return JSON.stringify(out, null, 2);
}

const DEFAULTS = {
  '--m-radius-sm': 8, '--m-radius-md': 12, '--m-radius-lg': 16,
  '--m-font-sm': 12, '--m-font-md': 13, '--m-font-lg': 15, '--m-font-xl': 17,
  '--m-bubble-max': 420, '--m-motion-fast': 120, '--m-motion-base': 180, '--m-motion-slow': 240,
};

/**
 * 主题包 → CSS 变量表（只含白名单变量名；深浅按 dark 取一套）。
 * @param {object} pack 已校验的主题包
 * @param {{dark?:boolean}} [options]
 */
export function themeVarsOf(pack, options = {}) {
  const vars = {};
  const colors = options.dark === true ? { ...(pack.colors || {}), ...(pack.colorsDark || {}) } : { ...(pack.colors || {}) };
  for (const [key, value] of Object.entries(colors)) {
    const name = COLOR_VARS[key];
    if (name) vars[name] = value;
  }
  const radius = pack.radius || {};
  if (radius.sm !== undefined) vars['--m-radius-sm'] = `${radius.sm}px`;
  if (radius.md !== undefined) vars['--m-radius-md'] = `${radius.md}px`;
  if (radius.lg !== undefined) vars['--m-radius-lg'] = `${radius.lg}px`;
  const font = pack.font || {};
  if (font.sm !== undefined) vars['--m-font-sm'] = `${font.sm}px`;
  if (font.md !== undefined) vars['--m-font-md'] = `${font.md}px`;
  if (font.lg !== undefined) vars['--m-font-lg'] = `${font.lg}px`;
  if (font.xl !== undefined) vars['--m-font-xl'] = `${font.xl}px`;
  if (pack.bubble?.max !== undefined) vars['--m-bubble-max'] = `${pack.bubble.max}px`;
  const level = [0, 1, 2].includes(Number(pack.motion?.level)) ? Number(pack.motion.level) : 1;
  const durations = MOTION_LEVELS[level];
  vars['--m-motion-fast'] = `${pack.motion?.fast ?? durations.fast}ms`;
  vars['--m-motion-base'] = `${pack.motion?.base ?? durations.base}ms`;
  vars['--m-motion-slow'] = `${pack.motion?.slow ?? durations.slow}ms`;
  if (pack.background?.color) vars['--m-bg'] = pack.background.color;
  if (pack.background?.image) vars['--m-bg-image'] = `url("${pack.background.image}")`;
  if (pack.icon?.tint) vars['--m-icon-tint'] = pack.icon.tint;
  return vars;
}

/** 是否该用深色（theme: system | light | dark）。 */
export function effectiveDark(theme, matchMediaFn) {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  try { return typeof matchMediaFn === 'function' ? Boolean(matchMediaFn('(prefers-color-scheme: dark)')?.matches) : false; } catch { return false; }
}

/** 把主题写到 documentElement 的 CSS 变量上（不写内联 style 属性，走 CSSOM）。 */
export function applyTheme(doc, pack, options = {}) {
  if (!doc?.documentElement) return {};
  const root = doc.documentElement;
  const vars = themeVarsOf(pack, { dark: options.dark === true });
  for (const [name, value] of Object.entries(vars)) {
    if (value === null || value === undefined) continue;
    root.style.setProperty(name, String(value));
  }
  root.setAttribute('data-theme-pack', String(pack?.name || '默认'));
  root.setAttribute('data-has-bg', pack?.background?.image ? '1' : '0');
  root.setAttribute('data-motion', String([0, 1, 2].includes(Number(pack?.motion?.level)) ? Number(pack.motion.level) : 1));
  root.setAttribute('data-icon-tint', pack?.icon?.tint ? '1' : '0');
  return vars;
}

/** 恢复默认：清掉主题写下的变量（回到 mobile.css 的默认值）。 */
export function clearTheme(doc) {
  if (!doc?.documentElement) return;
  const root = doc.documentElement;
  const names = new Set([...Object.values(COLOR_VARS), ...Object.keys(THEME_VARS), '--m-bg-image']);
  for (const name of names) root.style.removeProperty(name);
  root.removeAttribute('data-theme-pack');
  root.setAttribute('data-has-bg', '0');
  root.setAttribute('data-motion', '1');
  root.setAttribute('data-icon-tint', '0');
}

/** 从本机设置还原主题包：优先自定义包，其次预设，最后默认。 */
export function packFromSettings(settings = {}) {
  if (settings.themePack && isPlainObject(settings.themePack)) {
    const checked = validateThemePack(settings.themePack);
    if (checked.ok) return checked.pack;
  }
  return presetPack(settings.themePreset || 'default');
}

/** 把设置里的主题（含本机背景图）应用到页面；返回实际写入的变量表。 */
export function applySavedTheme(doc, settings = {}, options = {}) {
  const pack = packFromSettings(settings);
  const background = String(settings.themeBackground || '');
  if (background && DATA_IMAGE_RE.test(background) && background.length <= MAX_BACKGROUND_BYTES) {
    pack.background = { ...(pack.background || {}), image: background };
  }
  return applyTheme(doc, pack, options);
}

export const THEME_PRESET_COUNT = THEME_PRESETS.length;
export { MAX_PACK_BYTES, MAX_BACKGROUND_BYTES, MAX_NAME, DEFAULTS as THEME_DEFAULTS };
