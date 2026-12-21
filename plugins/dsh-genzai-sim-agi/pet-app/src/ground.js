/**
 * P67-S1：桌宠“地面”纯逻辑（P67 R1）。
 *
 * 为什么单独拆出来：主进程的窗口位置直接读 Electron `screen`，单测没法造多屏/负坐标/
 * 自动隐藏/前台窗口上沿。这里只做纯函数：输入显示器 bounds/workArea、前台窗口矩形、
 * 窗口尺寸、脚底偏移，输出“地面线 + 可走区间 + 窗口内容区左上角”。
 *
 * 约定：
 *   · 全部用 DIP 坐标（和 Electron screen 的 bounds/workArea 一致），不碰物理像素；
 *   · 只认底部任务栏：bottombar 用 workArea 底边，自动隐藏用 bounds 底边；
 *     左/右/上任务栏不特殊处理，按“屏幕底边”当地面（P67 拍板只认底部）；
 *   · 脚底偏移 feetOffset 从窗口**内容区顶部**往下量：窗口内容区 y = groundY - feetOffset；
 *   · 旧帧包没有 ground 字段时由主进程用 alpha 掩膜量；再没有就按窗口底边站在地面。
 *
 * 被 `main.js` 与 `scripts/test-pet-ground.mjs` 共用，不 require Electron。
 */
'use strict';

/** 任务栏与工作区相差这么多像素以内算“自动隐藏”（Windows 一般正好 0）。 */
const AUTO_HIDE_TOLERANCE = 2;
/** 窗口比地面段还宽时，至少留这么点可站区间；再窄就不让爬。 */
const MIN_SEGMENT_WIDTH = 80;
/** 前台窗口小到不像窗口（工具提示/IME 候选框）就不当上沿。 */
const MIN_FOREGROUND_WIDTH = 120;
const MIN_FOREGROUND_HEIGHT = 60;
/** 前台窗口上沿贴到屏幕顶/底时站不上去。 */
const FOREGROUND_TOP_MARGIN = 2;
const FOREGROUND_BOTTOM_MARGIN = 40;
/** 前台窗口矩形覆盖整块屏到这个容差内算全屏（foreground.ps1 也用 2px）。 */
const FULLSCREEN_TOLERANCE = 4;

const FALLBACK_DISPLAY = Object.freeze({
  id: 'fallback',
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  scaleFactor: 1,
  primary: true,
});

function finite(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/** 规整矩形；宽度/高度至少 1。 */
function normalizeArea(area) {
  if (!area || typeof area !== 'object') return null;
  const width = Math.max(1, Math.round(finite(area.width, finite(area.w, 0))));
  const height = Math.max(1, Math.round(finite(area.height, finite(area.h, 0))));
  if (width <= 1 || height <= 1) return null;
  return {
    x: Math.round(finite(area.x, 0)),
    y: Math.round(finite(area.y, 0)),
    width,
    height,
  };
}

/** 前台窗口矩形：兼容 foreground.ps1 的 `{x,y,w,h}` 与内部的 `{x,y,width,height}`。 */
function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const width = Math.round(finite(rect.width, finite(rect.w, 0)));
  const height = Math.round(finite(rect.height, finite(rect.h, 0)));
  if (width <= 1 || height <= 1) return null;
  return { x: Math.round(finite(rect.x, 0)), y: Math.round(finite(rect.y, 0)), width, height };
}

/** 规整一块屏：id 字符串、bounds/workArea、scaleFactor（DPI 100%=1）。 */
function normalizeDisplay(display) {
  if (!display || typeof display !== 'object') return null;
  const workArea = normalizeArea(display.workArea);
  const bounds = normalizeArea(display.bounds) || workArea;
  if (!workArea || !bounds) return null;
  const id = display.id != null ? String(display.id) : '';
  const scaleFactor = clamp(finite(display.scaleFactor, 1), 0.5, 4);
  return {
    id,
    bounds,
    workArea,
    scaleFactor,
    primary: display.primary === true,
  };
}

function normalizeDisplays(displays, primaryId) {
  const list = Array.isArray(displays) ? displays.map(normalizeDisplay).filter(Boolean) : [];
  if (!list.length) {
    return [{ ...FALLBACK_DISPLAY, bounds: { ...FALLBACK_DISPLAY.bounds }, workArea: { ...FALLBACK_DISPLAY.workArea } }];
  }
  if (primaryId != null && String(primaryId) !== '') {
    const wanted = String(primaryId);
    const hit = list.find((display) => display.id === wanted);
    for (const display of list) display.primary = display === hit;
    if (!hit) list[0].primary = true;
  } else if (!list.some((display) => display.primary)) {
    list[0].primary = true;
  }
  return list;
}

function primaryDisplay(displays, primaryId) {
  const list = normalizeDisplays(displays, primaryId);
  return list.find((display) => display.primary) || list[0];
}

/** 保存的 displayId 还在就用它；拔屏后回主屏（P67 要求不跑到屏外）。 */
function displayForSaved(displays, primaryId, savedDisplayId) {
  const list = normalizeDisplays(displays, primaryId);
  if (savedDisplayId != null && String(savedDisplayId) !== '') {
    const hit = list.find((display) => display.id === String(savedDisplayId));
    if (hit) return hit;
  }
  return list.find((display) => display.primary) || list[0];
}

/** 点在哪块屏（找不到就主屏）。 */
function displayForPoint(displays, primaryId, x, y) {
  const list = normalizeDisplays(displays, primaryId);
  const pointX = finite(x, 0);
  const pointY = finite(y, 0);
  const hit = list.find((display) => {
    const area = display.bounds;
    return pointX >= area.x && pointX <= area.x + area.width
      && pointY >= area.y && pointY <= area.y + area.height;
  });
  return hit || list.find((display) => display.primary) || list[0];
}

/** 是否“工作区≈整屏”（任务栏自动隐藏 / 全屏）。 */
function isAutoHide(display, tolerance = AUTO_HIDE_TOLERANCE) {
  const item = normalizeDisplay(display);
  if (!item) return false;
  const gap = Math.max(
    Math.abs(item.workArea.x - item.bounds.x),
    Math.abs(item.workArea.y - item.bounds.y),
    Math.abs((item.workArea.x + item.workArea.width) - (item.bounds.x + item.bounds.width)),
    Math.abs((item.workArea.y + item.workArea.height) - (item.bounds.y + item.bounds.height)),
  );
  return gap <= Math.max(0, finite(tolerance, AUTO_HIDE_TOLERANCE));
}

/**
 * 一块屏的地面线。
 *   · 底部任务栏：workArea 底边（任务栏上沿）；
 *   · 自动隐藏：bounds 底边（屏幕底边）；
 *   · 左/右/上任务栏：仍按 bounds 底边当屏幕底边（只认底部任务栏）。
 *
 * @returns {{ok:boolean,kind:string,displayId:string,groundY:number,segment:{x:number,width:number},
 *   bounds:object,workArea:object,scaleFactor:number,autoHide:boolean,taskbarHeight:number}}
 */
function groundForDisplay(display, options = {}) {
  const item = normalizeDisplay(display)
    || normalizeDisplay(primaryDisplay(options.displays, options.primaryId))
    || normalizeDisplay(FALLBACK_DISPLAY);
  const tolerance = finite(options.autoHideTolerance, AUTO_HIDE_TOLERANCE);
  const autoHide = isAutoHide(item, tolerance);
  const bottomTaskbar = item.workArea.y <= item.bounds.y + tolerance
    && item.workArea.y + item.workArea.height <= item.bounds.y + item.bounds.height + tolerance;
  let kind = 'taskbar';
  let groundY = item.workArea.y + item.workArea.height;
  let segment = { x: item.workArea.x, width: item.workArea.width };
  if (autoHide) {
    kind = 'autohide';
    groundY = item.bounds.y + item.bounds.height;
    segment = { x: item.bounds.x, width: item.bounds.width };
  } else if (!bottomTaskbar) {
    // 左/右/上任务栏：不做特殊地面，落到屏幕底边；横向仍用工作区宽度避免站到侧栏里。
    kind = 'screen';
    groundY = item.bounds.y + item.bounds.height;
    segment = { x: item.workArea.x, width: item.workArea.width };
  }
  return {
    ok: true,
    kind,
    displayId: item.id,
    groundY,
    segment,
    bounds: item.bounds,
    workArea: item.workArea,
    scaleFactor: item.scaleFactor,
    autoHide,
    taskbarHeight: Math.max(0, (item.bounds.y + item.bounds.height) - (item.workArea.y + item.workArea.height)),
  };
}

/** 前台窗口是不是我们自己的角色窗/气泡/菜单（按 pid/标题/hwnd 过滤）。 */
function isOwnForeground(foreground, options = {}) {
  if (!foreground || typeof foreground !== 'object') return false;
  const ownPid = Number(options.ownPid);
  if (Number.isFinite(ownPid) && ownPid > 0 && Number(foreground.pid) === ownPid) return true;
  const ownHwnd = options.ownHwnd != null ? String(options.ownHwnd) : '';
  if (ownHwnd && foreground.hwnd != null && String(foreground.hwnd) === ownHwnd) return true;
  const ownTitles = Array.isArray(options.ownTitles) ? options.ownTitles.map(String) : [];
  if (foreground.title && ownTitles.includes(String(foreground.title))) return true;
  return false;
}

/** 前台窗口矩形是否像“可以站上去”的普通窗口（排除全屏/最小化/自己/贴屏幕顶底）。 */
function foregroundTopSegment(foreground, display, options = {}) {
  if (!foreground || foreground.ok === false) return null;
  if (isOwnForeground(foreground, options)) return null;
  const item = normalizeDisplay(display)
    || normalizeDisplay(primaryDisplay(options.displays, options.primaryId))
    || normalizeDisplay(FALLBACK_DISPLAY);
  const rect = normalizeRect(foreground.rect);
  if (!rect) return null;
  if (rect.width < Math.max(MIN_FOREGROUND_WIDTH, finite(options.minWidth, MIN_FOREGROUND_WIDTH))) return null;
  if (rect.height < Math.max(MIN_FOREGROUND_HEIGHT, finite(options.minHeight, MIN_FOREGROUND_HEIGHT))) return null;
  const tolerance = Math.max(0, finite(options.fullscreenTolerance, FULLSCREEN_TOLERANCE));
  const coversWidth = rect.width >= item.bounds.width - tolerance;
  const coversHeight = rect.height >= item.bounds.height - tolerance;
  if (foreground.fullscreen === true || (coversWidth && coversHeight)) return null;
  if (rect.y <= item.bounds.y + Math.max(0, finite(options.topMargin, FOREGROUND_TOP_MARGIN))) return null;
  if (rect.y >= item.bounds.y + item.bounds.height - Math.max(0, finite(options.bottomMargin, FOREGROUND_BOTTOM_MARGIN))) return null;
  const left = Math.max(rect.x, item.bounds.x);
  const right = Math.min(rect.x + rect.width, item.bounds.x + item.bounds.width);
  const width = right - left;
  if (width < Math.max(MIN_SEGMENT_WIDTH, finite(options.minSegmentWidth, MIN_SEGMENT_WIDTH))) return null;
  return {
    ok: true,
    kind: 'windowtop',
    displayId: item.id,
    groundY: rect.y,
    segment: { x: left, width },
    bounds: item.bounds,
    workArea: item.workArea,
    scaleFactor: item.scaleFactor,
    foreground: {
      hwnd: foreground.hwnd != null ? foreground.hwnd : null,
      pid: Number(foreground.pid) || 0,
      process: String(foreground.process || '').slice(0, 40),
      key: String(foreground.key || ''),
    },
  };
}

/** 窗口在地面段上的可放位置：左边夹到 [segment.x, segment.x+width-windowWidth]。 */
function placementFor(groundLine, windowX, windowSize, feetOffset) {
  const segment = groundLine && groundLine.segment ? groundLine.segment : { x: 0, width: 0 };
  const winWidth = Math.max(1, Math.round(finite(windowSize && windowSize.width, 300)));
  const winHeight = Math.max(1, Math.round(finite(windowSize && windowSize.height, 340)));
  const minX = Math.round(finite(segment.x, 0));
  const maxX = Math.round(minX + Math.max(0, finite(segment.width, 0) - winWidth));
  const wantedX = Number.isFinite(Number(windowX)) ? Number(windowX) : minX;
  const x = Math.round(clamp(wantedX, minX, maxX));
  const offset = clamp(finite(feetOffset, winHeight), 0, winHeight);
  return {
    x,
    y: Math.round(finite(groundLine && groundLine.groundY, 0) - offset),
    minX,
    maxX,
    feetOffset: offset,
    width: winWidth,
    height: winHeight,
  };
}

/**
 * 解析“现在站在哪”：主屏/指定屏任务栏地面，或当前前台窗口上沿。
 *
 * @param {object} input
 * @param {Array} input.displays Electron screen.getAllDisplays() 形状
 * @param {string|number} [input.primaryId]
 * @param {object} [input.foreground] 前台摘要（foreground.ps1 的 JSON）
 * @param {'taskbar'|'windowtop'|'screen'|'auto'} [input.mode]
 * @param {number} [input.feetOffset] 脚底距窗口内容区顶部
 * @param {{width:number,height:number}} [input.windowSize]
 * @param {number} [input.windowX] 想放的内容区左边（会夹进地面段）
 * @param {string|number} [input.displayId] 指定屏；windowtop 时优先前台窗口所在屏
 * @param {string[]} [input.ownTitles] 自己的窗口标题
 * @param {number} [input.ownPid]
 */
function resolveGround(input = {}) {
  const displays = normalizeDisplays(input.displays, input.primaryId);
  const windowSize = {
    width: Math.max(1, Math.round(finite(input.windowSize && input.windowSize.width, 300))),
    height: Math.max(1, Math.round(finite(input.windowSize && input.windowSize.height, 340))),
  };
  const mode = ['taskbar', 'windowtop', 'screen', 'auto'].includes(String(input.mode)) ? String(input.mode) : 'taskbar';
  const anchorX = input.windowX != null && Number.isFinite(Number(input.windowX)) ? Number(input.windowX) : null;
  let display = null;
  if (input.displayId != null && String(input.displayId) !== '') {
    display = displays.find((item) => item.id === String(input.displayId)) || null;
  }
  if (!display && mode === 'windowtop' && input.foreground) {
    const rect = normalizeRect(input.foreground.rect);
    if (rect) display = displayForPoint(displays, input.primaryId, rect.x + rect.width / 2, rect.y + rect.height / 2);
  }
  if (!display) {
    const primary = displays.find((item) => item.primary) || displays[0];
    if (anchorX != null) {
      display = displays.find((item) => anchorX >= item.bounds.x && anchorX <= item.bounds.x + item.bounds.width) || primary;
    } else {
      display = primary;
    }
  }

  const topOptions = {
    ownPid: input.ownPid,
    ownHwnd: input.ownHwnd,
    ownTitles: input.ownTitles,
    fullscreenTolerance: input.fullscreenTolerance,
  };
  let line = null;
  let fallback = false;
  let reason = '';
  if (mode === 'windowtop') {
    line = foregroundTopSegment(input.foreground, display, topOptions);
    if (!line) {
      fallback = true;
      reason = input.foreground ? 'foreground-unusable' : 'foreground-missing';
    }
  }
  if (!line) {
    line = groundForDisplay(display, {
      autoHideTolerance: input.autoHideTolerance,
      displays,
      primaryId: input.primaryId,
    });
    if (mode === 'screen') {
      const forced = {
        ...line,
        kind: 'screen',
        groundY: line.bounds.y + line.bounds.height,
        segment: { x: line.bounds.x, width: line.bounds.width },
      };
      line = forced;
    }
  }
  const placement = placementFor(line, anchorX, windowSize, input.feetOffset);
  return {
    ok: true,
    mode,
    kind: line.kind,
    displayId: line.displayId,
    groundY: line.groundY,
    segment: line.segment,
    bounds: line.bounds,
    workArea: line.workArea,
    scaleFactor: line.scaleFactor,
    autoHide: line.autoHide === true,
    taskbarHeight: Number(line.taskbarHeight) || 0,
    foreground: line.foreground || null,
    fallback,
    reason,
    x: placement.x,
    y: placement.y,
    minX: placement.minX,
    maxX: placement.maxX,
    feetOffset: placement.feetOffset,
    windowWidth: placement.width,
    windowHeight: placement.height,
  };
}

/**
 * 从 256×256 alpha 掩膜（renderer 回传的 hitMask）量脚底：
 * 最底一行有像素的行 → 内容区 y。掩膜按整个内容区归一化（frame-engine 的约定）。
 *
 * @returns {{feetOffset:number,bottomRow:number,size:number,found:boolean}}
 */
function feetOffsetFromMask(mask, size, contentHeight) {
  const side = Math.max(1, Math.round(finite(size, 256)));
  const height = Math.max(1, finite(contentHeight, 340));
  if (!mask || typeof mask.length !== 'number' || mask.length < side * side) {
    return { feetOffset: height, bottomRow: -1, size: side, found: false };
  }
  let bottomRow = -1;
  for (let y = side - 1; y >= 0; y -= 1) {
    const start = y * side;
    for (let x = 0; x < side; x += 1) {
      if (mask[start + x] === 1) { bottomRow = y; break; }
    }
    if (bottomRow >= 0) break;
  }
  if (bottomRow < 0) return { feetOffset: height, bottomRow: -1, size: side, found: false };
  return {
    feetOffset: Math.round(((bottomRow + 1) / side) * height),
    bottomRow,
    size: side,
    found: true,
  };
}

/**
 * 帧包 manifest 的 ground.feetOffset（相对 modelHeight，默认内容区 340）换算到当前内容区高度。
 * 旧包没有这个字段 → null，由调用方用掩膜/窗口底边兜底。
 */
function feetOffsetFromManifest(manifest, contentHeight) {
  const ground = manifest && manifest.ground && typeof manifest.ground === 'object' ? manifest.ground : null;
  if (!ground) return null;
  const raw = Number(ground.feetOffset);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const baseHeight = Math.max(1, finite(ground.modelHeight, finite(ground.contentHeight, 340)));
  const height = Math.max(1, finite(contentHeight, baseHeight));
  return clamp(Math.round((raw / baseHeight) * height), 0, height);
}

/**
 * 综合脚底来源：**alpha 掩膜优先**（按当前 scale/letterbox 算，最贴近画出来的脚底），
 * manifest 的 `ground.feetOffset` 只做掩膜到达前/空掩膜的兜底，再没有就按窗口底边。
 *
 * P67-S2 真机：manifest.feetOffset=312 是按 scale=1.0 量的；settings.scale=0.85 时角色缩小
 * 并居中，实际掩膜底行≈217/256→290，manifest 压过掩膜会让鞋底悬空约 22px。
 */
function resolveFeetOffset({ manifest, mask, maskSize, contentHeight } = {}) {
  const height = Math.max(1, finite(contentHeight, 340));
  const manifestOffset = feetOffsetFromManifest(manifest, height);
  const measured = feetOffsetFromMask(mask, maskSize, height);
  if (measured.found) {
    return { feetOffset: measured.feetOffset, source: 'mask', mask: measured, manifest: manifestOffset };
  }
  if (manifestOffset != null) {
    return { feetOffset: manifestOffset, source: 'manifest', mask: measured, manifest: manifestOffset };
  }
  return { feetOffset: height, source: 'window-bottom', mask: measured, manifest: null };
}

/** 移动缓动：先慢后快再慢（窗口走路）。 */
function easeInOutQuad(t) {
  const value = clamp(finite(t, 0), 0, 1);
  return value < 0.5 ? 2 * value * value : 1 - ((-2 * value + 2) ** 2) / 2;
}

/**
 * 移动路径：横向/纵向拆两段，避免斜着“飘”过去像被拎。
 *   · 有横向 + 纵向：先沿当前地面走到目标 x（y 不变），再升降到目标地面；
 *   · 只有横向/纵向：一段。
 * 每段按速度限时（默认 280ms–15s），由 main 的 33ms tick 消费。
 *
 * @param {{x:number,y:number}} from 内容区左上角
 * @param {{x:number,y:number}} to 内容区左上角
 * @param {{speed?:number,verticalSpeed?:number,minDurationMs?:number,maxDurationMs?:number}} [options]
 * @returns {{legs:Array<{fromX:number,fromY:number,toX:number,toY:number,distance:number,durationMs:number}>,
 *   distance:number,durationMs:number,twoPhase:boolean}}
 */
function planMotionPath(from, to, options = {}) {
  const start = { x: finite(from && from.x, 0), y: finite(from && from.y, 0) };
  const end = { x: finite(to && to.x, 0), y: finite(to && to.y, 0) };
  const speed = clamp(finite(options.speed, 80), 20, 2000);
  const verticalSpeed = clamp(finite(options.verticalSpeed, Math.max(speed, 150)), 20, 2000);
  const minDuration = clamp(finite(options.minDurationMs, 280), 0, 10000);
  const maxDuration = clamp(finite(options.maxDurationMs, 15000), minDuration, 120000);
  const make = (fromX, fromY, toX, toY, legSpeed) => {
    const distance = Math.hypot(toX - fromX, toY - fromY);
    return {
      fromX,
      fromY,
      toX,
      toY,
      distance,
      durationMs: Math.round(clamp((distance / legSpeed) * 1000, minDuration, maxDuration)),
    };
  };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const legs = [];
  if (Math.abs(dx) > 1 && Math.abs(dy) > 1) {
    legs.push(make(start.x, start.y, end.x, start.y, speed));
    legs.push(make(end.x, start.y, end.x, end.y, verticalSpeed));
  } else {
    legs.push(make(start.x, start.y, end.x, end.y, Math.abs(dy) > Math.abs(dx) ? verticalSpeed : speed));
  }
  const distance = legs.reduce((sum, leg) => sum + leg.distance, 0);
  return {
    legs,
    distance,
    durationMs: legs.reduce((sum, leg) => sum + leg.durationMs, 0),
    twoPhase: legs.length > 1,
  };
}

module.exports = {
  AUTO_HIDE_TOLERANCE,
  MIN_SEGMENT_WIDTH,
  MIN_FOREGROUND_WIDTH,
  MIN_FOREGROUND_HEIGHT,
  FULLSCREEN_TOLERANCE,
  FALLBACK_DISPLAY,
  finite,
  clamp,
  normalizeArea,
  normalizeRect,
  normalizeDisplay,
  normalizeDisplays,
  primaryDisplay,
  displayForSaved,
  displayForPoint,
  isAutoHide,
  groundForDisplay,
  isOwnForeground,
  foregroundTopSegment,
  placementFor,
  resolveGround,
  feetOffsetFromMask,
  feetOffsetFromManifest,
  resolveFeetOffset,
  easeInOutQuad,
  planMotionPath,
};
