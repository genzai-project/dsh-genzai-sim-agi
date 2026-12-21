/**
 * GENZAI 桌宠 · 分形态大小 / 鲸鱼全屏停靠 / 2D 飞行 的纯几何（P71-S5 R19–R21）
 *
 * 不 require Electron、不碰 DOM/时间；全部用 DIP（Electron screen 的 bounds/workArea 坐标）。
 * 主进程 main.js 与 window-geometry / ground / whale-renderer 共用这一份算法，测试直接 require。
 *
 * 设计要点：
 *   · 三个形态各自一份大小（pro / flash / 小鲸鱼），范围 30%–300%；按所在屏自动限高（不超过可用区）。
 *   · 角色窗内容区 = 形态基准画布 × 形态大小：pro/flash 基准 300×340，鲸鱼基准 96×80（鲸鱼本体）。
 *     渲染层内层 scale 固定 1（画面铺满内容区），所以「窗口 + 画面」一起缩放，命中/脚底/气泡自动跟着窗口走。
 *   · 鲸鱼按**本体可见框**对整块屏幕 display.bounds（含任务栏/四角）夹取，不再用 300×340 整窗对工作区。
 *   · 旧 settings.scale 迁移到 pro 大小；缺省 pro 0.9（沿用现有默认）、flash 1.0、whale 1.0。
 */
'use strict';

const ground = require('./ground.js');

const SIZE_MIN = 0.3;
const SIZE_MAX = 3.0;
/** 最大不超过所在屏可用区的 98%（留 2% 边，避免 300% 在 1080p 上盖住整屏/超出）。 */
const DISPLAY_FILL = 0.98;
/** 形态基准画布（内容区尺寸 @ 100%）。 */
const BASE_SIZE = Object.freeze({
  pro: Object.freeze({ width: 300, height: 340 }),
  flash: Object.freeze({ width: 300, height: 340 }),
  whale: Object.freeze({ width: 96, height: 80 }),
});
const DEFAULT_FORM_SIZES = Object.freeze({ pro: 0.9, flash: 1.0, whale: 1.0 });
const FORM_KEYS = Object.freeze(['pro', 'flash', 'whale']);

function finite(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/** 大小值归一：有限数 → 夹到 30%–300%；否则 fallback（并夹）。 */
function normalizeSize(value, fallback = DEFAULT_FORM_SIZES.pro) {
  const base = clamp(finite(fallback, DEFAULT_FORM_SIZES.pro), SIZE_MIN, SIZE_MAX);
  const n = Number(value);
  if (!Number.isFinite(n)) return base;
  return Math.round(clamp(n, SIZE_MIN, SIZE_MAX) * 100) / 100;
}

/**
 * 从 settings 解析三个形态大小：
 *   · formSizes.<form> 优先；
 *   · pro 缺失时用旧 settings.scale 迁移（旧值 0.4–1.8 在老范围内，这里保留到 0.3–3.0）；
 *   · flash / whale 缺失用默认 1.0。
 * @param {object} settings
 * @returns {{pro:number, flash:number, whale:number, sources:{pro:string,flash:string,whale:string}}}
 */
function resolveFormSizes(settings) {
  const src = settings && typeof settings === 'object' ? settings : {};
  const raw = src.formSizes && typeof src.formSizes === 'object' ? src.formSizes : {};
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  let pro;
  let proSource;
  if (hasOwn(raw, 'pro') && Number.isFinite(Number(raw.pro))) {
    pro = normalizeSize(raw.pro, DEFAULT_FORM_SIZES.pro);
    proSource = 'formSizes';
  } else if (Number.isFinite(Number(src.scale))) {
    // 旧 scale 迁移到 pro（旧默认 0.9；夹到新范围 0.3–3.0，但 <=1.8 时保持原值）。
    pro = Math.round(clamp(finite(src.scale, DEFAULT_FORM_SIZES.pro), SIZE_MIN, SIZE_MAX) * 100) / 100;
    proSource = 'legacy-scale';
  } else {
    pro = DEFAULT_FORM_SIZES.pro;
    proSource = 'default';
  }
  const flash = hasOwn(raw, 'flash') ? normalizeSize(raw.flash, DEFAULT_FORM_SIZES.flash) : DEFAULT_FORM_SIZES.flash;
  const whale = hasOwn(raw, 'whale') ? normalizeSize(raw.whale, DEFAULT_FORM_SIZES.whale) : DEFAULT_FORM_SIZES.whale;
  return {
    pro,
    flash,
    whale,
    sources: {
      pro: proSource,
      flash: hasOwn(raw, 'flash') ? 'formSizes' : 'default',
      whale: hasOwn(raw, 'whale') ? 'formSizes' : 'default',
    },
  };
}

function baseSizeFor(form) {
  const key = String(form || 'pro');
  return BASE_SIZE[key] || BASE_SIZE.pro;
}

/** 形态 + 大小 → 内容区像素尺寸（四舍五入，与 Electron setContentSize 同口径）。 */
function windowSizeFor(form, size) {
  const base = baseSizeFor(form);
  const s = normalizeSize(size, DEFAULT_FORM_SIZES[String(form)] || DEFAULT_FORM_SIZES.pro);
  return {
    width: Math.max(1, Math.round(base.width * s)),
    height: Math.max(1, Math.round(base.height * s)),
  };
}

/** 某块屏上该形态允许的最大大小（按可用区自动限高/限宽）。 */
function maxSizeForDisplay(form, display) {
  const base = baseSizeFor(form);
  const item = display && typeof display === 'object' ? display : null;
  if (!item) return SIZE_MAX;
  const area = ground.normalizeArea(item.workArea) || ground.normalizeArea(item.bounds) || null;
  if (!area) return SIZE_MAX;
  const maxW = (area.width * DISPLAY_FILL) / base.width;
  const maxH = (area.height * DISPLAY_FILL) / base.height;
  return Math.round(clamp(Math.min(SIZE_MAX, maxW, maxH), SIZE_MIN, SIZE_MAX) * 100) / 100;
}

/** 有效大小：请求值按所在屏限高；返回 requested（持久化值）/ effective / capped / 窗口尺寸。 */
function effectiveSize(form, requested, display) {
  const wanted = normalizeSize(requested, DEFAULT_FORM_SIZES[String(form)] || DEFAULT_FORM_SIZES.pro);
  const maxSize = maxSizeForDisplay(form, display);
  const effective = Math.round(Math.min(wanted, maxSize) * 100) / 100;
  return {
    form: String(form || 'pro'),
    requested: wanted,
    effective,
    maxSize,
    capped: effective < wanted,
    windowSize: windowSizeFor(form, effective),
  };
}

/** 显示矩形（xywh）中心点。 */
function rectCenter(rect) {
  const src = rect && typeof rect === 'object' ? rect : {};
  return {
    x: finite(src.x, 0) + Math.max(0, finite(src.width, 0)) / 2,
    y: finite(src.y, 0) + Math.max(0, finite(src.height, 0)) / 2,
  };
}

/** 点/矩形离哪块屏最近（多屏/拔屏/换屏时按距离选；负坐标副屏同样适用）。 */
function nearestDisplay(displays, primaryId, point) {
  const list = ground.normalizeDisplays(displays, primaryId);
  const px = finite(point && point.x, 0);
  const py = finite(point && point.y, 0);
  const containing = list.find((d) => px >= d.bounds.x && px <= d.bounds.x + d.bounds.width
    && py >= d.bounds.y && py <= d.bounds.y + d.bounds.height);
  if (containing) return containing;
  let best = null;
  let bestDist = Infinity;
  for (const d of list) {
    const b = d.bounds;
    const dx = px < b.x ? b.x - px : (px > b.x + b.width ? px - (b.x + b.width) : 0);
    const dy = py < b.y ? b.y - py : (py > b.y + b.height ? py - (b.y + b.height) : 0);
    const dist = Math.hypot(dx, dy);
    if (dist < bestDist - 1e-9) { best = d; bestDist = dist; }
  }
  return best || list.find((d) => d.primary) || list[0];
}

/** 保存的 displayId 还在就用它；不在 → 按点/中心选最近屏；都没有 → 主屏。 */
function displayForPlacement(displays, primaryId, savedDisplayId, point) {
  const list = ground.normalizeDisplays(displays, primaryId);
  if (savedDisplayId != null && String(savedDisplayId) !== '') {
    const hit = list.find((d) => d.id === String(savedDisplayId));
    if (hit) return hit;
  }
  return nearestDisplay(list, primaryId, point || rectCenter({ x: 0, y: 0, width: 0, height: 0 }));
}

/**
 * 把矩形（x,y,size）夹进某块屏的整块 bounds（含任务栏/四角；不是 workArea）。
 * 窗口比屏幕大时贴屏幕左上（保证至少一部分可见）。
 * @returns {{x:number,y:number,clamped:boolean,displayId:string,bounds:object}}
 */
function clampRectToDisplay(rect, display) {
  const src = rect && typeof rect === 'object' ? rect : {};
  const w = Math.max(1, Math.round(finite(src.width, 1)));
  const h = Math.max(1, Math.round(finite(src.height, 1)));
  const wantX = Math.round(finite(src.x, 0));
  const wantY = Math.round(finite(src.y, 0));
  const b = display && display.bounds ? display.bounds : { x: 0, y: 0, width: w, height: h };
  const maxX = Math.max(b.x, b.x + b.width - w);
  const maxY = Math.max(b.y, b.y + b.height - h);
  const x = Math.round(clamp(wantX, b.x, maxX));
  const y = Math.round(clamp(wantY, b.y, maxY));
  return { x, y, clamped: x !== wantX || y !== wantY, displayId: display && display.id != null ? String(display.id) : '', bounds: b };
}

/**
 * 鲸鱼位置按本体可见框对整块屏幕夹取（含任务栏/四角/负坐标副屏）。
 *   · 有 savedDisplayId 且该屏还在 → 用它；
 *   · 否则按目标点所在（或最近）的屏；
 *   · 传 x/y（窗口=鲸鱼本体），size=鲸鱼窗口尺寸。
 */
function clampWhaleTarget(input) {
  const src = input && typeof input === 'object' ? input : {};
  const displays = Array.isArray(src.displays) ? src.displays : [];
  const primaryId = src.primaryId;
  const size = {
    width: Math.max(1, Math.round(finite(src.size && src.size.width, BASE_SIZE.whale.width))),
    height: Math.max(1, Math.round(finite(src.size && src.size.height, BASE_SIZE.whale.height))),
  };
  const hasXY = Number.isFinite(Number(src.x)) && Number.isFinite(Number(src.y));
  const center = hasXY
    ? { x: Number(src.x) + size.width / 2, y: Number(src.y) + size.height / 2 }
    : { x: 0, y: 0 };
  const display = displayForPlacement(displays, primaryId, src.displayId, center);
  const base = display && display.bounds ? display : null;
  const bounds = base || { id: '', bounds: { x: 0, y: 0, width: Math.max(size.width, 1440), height: Math.max(size.height, 900) } };
  const fallback = {
    x: Math.round(bounds.bounds.x + bounds.bounds.width - size.width - 24),
    y: Math.round(bounds.bounds.y + bounds.bounds.height - size.height - 24),
  };
  const wanted = hasXY ? { x: Number(src.x), y: Number(src.y) } : fallback;
  const clamped = clampRectToDisplay({ x: wanted.x, y: wanted.y, width: size.width, height: size.height }, bounds);
  return {
    x: clamped.x, y: clamped.y, clamped: clamped.clamped,
    displayId: clamped.displayId, bounds: bounds.bounds, size,
  };
}

/** 默认鲸鱼落点：所在屏整块屏幕的右下角（留 margin），不贴工作区。 */
function defaultWhaleTarget(display, size, margin = 24) {
  const w = Math.max(1, Math.round(finite(size && size.width, BASE_SIZE.whale.width)));
  const h = Math.max(1, Math.round(finite(size && size.height, BASE_SIZE.whale.height)));
  const b = display && display.bounds ? display.bounds : { x: 0, y: 0, width: 1440, height: 900 };
  const gap = Math.max(0, finite(margin, 24));
  return {
    x: Math.round(Math.max(b.x, b.x + b.width - w - gap)),
    y: Math.round(Math.max(b.y, b.y + b.height - h - gap)),
    displayId: display && display.id != null ? String(display.id) : '',
  };
}

/**
 * 记住的鲸鱼位置（state.whale）：有效就按保存屏（仍在）或最近屏夹回整屏 bounds；
 * 没有就按「人形所在屏整屏右下」；人形位置也没有就主屏右下。
 * @param {{state?:object, displays?:Array, primaryId?:string, size?:{width:number,height:number}, humanRect?:object, pointFromState?:Function}} input
 */
function rememberedWhaleTarget(input) {
  const src = input && typeof input === 'object' ? input : {};
  const size = {
    width: Math.max(1, Math.round(finite(src.size && src.size.width, BASE_SIZE.whale.width))),
    height: Math.max(1, Math.round(finite(src.size && src.size.height, BASE_SIZE.whale.height))),
  };
  const reader = typeof src.pointFromState === 'function' ? src.pointFromState : null;
  const savedRaw = reader ? reader(src.state) : null;
  const saved = savedRaw && Number.isFinite(Number(savedRaw.x)) && Number.isFinite(Number(savedRaw.y))
    ? { x: Number(savedRaw.x), y: Number(savedRaw.y), displayId: savedRaw.displayId != null ? String(savedRaw.displayId) : '' }
    : null;
  if (saved) {
    const clamped = clampWhaleTarget({ x: saved.x, y: saved.y, size, displays: src.displays, primaryId: src.primaryId, displayId: saved.displayId });
    return {
      x: clamped.x, y: clamped.y, clamped: clamped.clamped, displayId: clamped.displayId,
      source: 'saved', bounds: clamped.bounds,
    };
  }
  // 没有人形位置 → 主屏
  const list = ground.normalizeDisplays(src.displays, src.primaryId);
  const primary = list.find((d) => d.primary) || list[0];
  let display = primary;
  if (src.humanRect && typeof src.humanRect === 'object') {
    const c = rectCenter(src.humanRect);
    display = nearestDisplay(list, src.primaryId, c);
    if (!display) display = primary;
  }
  const fallback = defaultWhaleTarget(display, size);
  return { ...fallback, clamped: false, source: 'default', bounds: display ? display.bounds : null };
}

/**
 * 动作链 move.to → 目标内容区左上角（屏幕 DIP）。
 *   anchor: desk-left-corner / desk-right-corner → 当前屏工作区地面两端（脚底贴地）
 *           screen-left / screen-right → 整屏 bounds 底部两端
 *   或 to.x / to.y（数字，内容区左上角）。
 * @returns {{x:number|null, y:number|null, anchor:string}}
 */
function resolveMoveTarget(input) {
  const src = input && typeof input === 'object' ? input : {};
  const to = src.to && typeof src.to === 'object' ? src.to : {};
  const content = {
    width: Math.max(1, Math.round(finite(src.content && src.content.width, 300))),
    height: Math.max(1, Math.round(finite(src.content && src.content.height, 340))),
  };
  const display = src.display || null;
  const workArea = display && display.workArea ? display.workArea : { x: 0, y: 0, width: 1920, height: 1080 };
  const boundsArea = display && display.bounds ? display.bounds : workArea;
  const feet = clamp(finite(src.feetOffset, content.height), 0, content.height);
  const groundY = Number.isFinite(Number(src.groundY)) ? Number(src.groundY) : (workArea.y + workArea.height);
  const margin = Math.max(0, finite(src.margin, 12));
  const anchor = String(to.anchor || '');
  const hasXY = Number.isFinite(Number(to.x)) || Number.isFinite(Number(to.y));
  let x = Number.isFinite(Number(to.x)) ? Math.round(Number(to.x)) : null;
  let y = Number.isFinite(Number(to.y)) ? Math.round(Number(to.y)) : null;
  if (anchor === 'desk-left-corner') {
    x = Math.round(workArea.x + margin);
    y = Math.round(groundY - feet);
  } else if (anchor === 'desk-right-corner') {
    x = Math.round(workArea.x + workArea.width - content.width - margin);
    y = Math.round(groundY - feet);
  } else if (anchor === 'screen-left' || anchor === 'screen-left-corner') {
    x = Math.round(boundsArea.x + margin);
    y = Math.round(boundsArea.y + boundsArea.height - content.height - margin);
  } else if (anchor === 'screen-right' || anchor === 'screen-right-corner') {
    x = Math.round(boundsArea.x + boundsArea.width - content.width - margin);
    y = Math.round(boundsArea.y + boundsArea.height - content.height - margin);
  } else if (anchor === 'screen-top-left') {
    x = Math.round(boundsArea.x + margin);
    y = Math.round(boundsArea.y + margin);
  } else if (anchor === 'screen-top-right') {
    x = Math.round(boundsArea.x + boundsArea.width - content.width - margin);
    y = Math.round(boundsArea.y + margin);
  } else if (anchor === 'screen-center') {
    x = Math.round(boundsArea.x + (boundsArea.width - content.width) / 2);
    y = Math.round(boundsArea.y + (boundsArea.height - content.height) / 2);
  } else if (anchor && !hasXY) {
    return { x: null, y: null, anchor };
  }
  return { x, y, anchor };
}

/** 飞行路径末端是否超出屏幕：按整屏 bounds 夹回（飞行/悬浮可在任务栏上方任意位置，不掉出屏）。 */
function clampFlightTarget(input) {
  const src = input && typeof input === 'object' ? input : {};
  const size = {
    width: Math.max(1, Math.round(finite(src.size && src.size.width, 300))),
    height: Math.max(1, Math.round(finite(src.size && src.size.height, 340))),
  };
  const displays = Array.isArray(src.displays) ? src.displays : [];
  const center = { x: finite(src.x, 0) + size.width / 2, y: finite(src.y, 0) + size.height / 2 };
  const display = src.displayId != null && String(src.displayId) !== ''
    ? displayForPlacement(displays, src.primaryId, src.displayId, center)
    : nearestDisplay(displays, src.primaryId, center);
  if (!display || !display.bounds) {
    return { x: Math.round(finite(src.x, 0)), y: Math.round(finite(src.y, 0)), clamped: false, displayId: display ? String(display.id) : '' };
  }
  const clamped = clampRectToDisplay({ x: src.x, y: src.y, width: size.width, height: size.height }, display);
  return { x: clamped.x, y: clamped.y, clamped: clamped.clamped, displayId: clamped.displayId };
}

/** 飞行时长：显式 durationMs 优先；否则按距离/速度；夹在 [minMs,maxMs]。 */
function planFlight(input) {
  const src = input && typeof input === 'object' ? input : {};
  const from = { x: finite(src.from && src.from.x, 0), y: finite(src.from && src.from.y, 0) };
  const to = { x: finite(src.to && src.to.x, from.x), y: finite(src.to && src.to.y, from.y) };
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const minMs = Math.max(0, finite(src.minMs, 400));
  const maxMs = Math.max(minMs, finite(src.maxMs, 15000));
  const explicit = Number(src.durationMs);
  let durationMs;
  if (Number.isFinite(explicit) && explicit > 0) durationMs = explicit;
  else {
    const speed = clamp(finite(src.speedPxS, 360), 30, 4000);
    durationMs = (distance / speed) * 1000;
  }
  durationMs = Math.round(clamp(durationMs, minMs, maxMs));
  return { from, to, distance, durationMs, minMs, maxMs, easing: 'easeInOutQuad' };
}

function easeInOutQuad(t) {
  const v = clamp(finite(t, 0), 0, 1);
  return v < 0.5 ? 2 * v * v : 1 - ((-2 * v + 2) ** 2) / 2;
}

/** 飞行中的内容区左上角（缓动）。t 归一化 0..1 或 elapsedMs/durationMs。 */
function flightPoint(input) {
  const src = input && typeof input === 'object' ? input : {};
  const from = { x: finite(src.from && src.from.x, 0), y: finite(src.from && src.from.y, 0) };
  const to = { x: finite(src.to && src.to.x, from.x), y: finite(src.to && src.to.y, from.y) };
  const duration = Math.max(1, finite(src.durationMs, 1000));
  const elapsed = finite(src.elapsedMs, 0);
  const raw = clamp(elapsed / duration, 0, 1);
  const eased = easeInOutQuad(raw);
  return {
    x: Math.round(from.x + (to.x - from.x) * eased),
    y: Math.round(from.y + (to.y - from.y) * eased),
    progress: raw,
    eased,
    done: raw >= 1,
  };
}

module.exports = {
  SIZE_MIN,
  SIZE_MAX,
  DISPLAY_FILL,
  BASE_SIZE,
  DEFAULT_FORM_SIZES,
  FORM_KEYS,
  normalizeSize,
  resolveFormSizes,
  baseSizeFor,
  windowSizeFor,
  maxSizeForDisplay,
  effectiveSize,
  rectCenter,
  nearestDisplay,
  displayForPlacement,
  clampRectToDisplay,
  clampWhaleTarget,
  defaultWhaleTarget,
  rememberedWhaleTarget,
  resolveMoveTarget,
  clampFlightTarget,
  planFlight,
  easeInOutQuad,
  flightPoint,
};
