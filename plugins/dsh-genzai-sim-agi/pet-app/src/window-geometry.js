/**
 * P66-S7：桌宠窗口位置纯逻辑（多屏/DPI 恢复）。
 *
 * 为什么单独拎出来：主进程的 `clampBounds` 直接读 Electron `screen`，单测只能看源码；
 * 抽成纯函数后可以用「假多屏」直接验：主屏/副屏、负坐标、拔掉副屏后回落主屏、
 * 保存位置越界、窗口比工作区还大。主进程行为不变（同一套算法）。
 */
'use strict';

function finite(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizeArea(area) {
  if (!area || typeof area !== 'object') return null;
  const width = Math.max(1, Math.round(finite(area.width, 0)));
  const height = Math.max(1, Math.round(finite(area.height, 0)));
  if (!width || !height) return null;
  return {
    x: Math.round(finite(area.x, 0)),
    y: Math.round(finite(area.y, 0)),
    width,
    height,
  };
}

function normalizeDisplays(displays) {
  if (!Array.isArray(displays)) return [];
  return displays
    .map((display) => ({
      id: display && display.id != null ? String(display.id) : '',
      workArea: normalizeArea(display && display.workArea),
    }))
    .filter((display) => display.workArea);
}

function pickDisplay(bounds, displays, primary) {
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  const hit = displays.find((display) => {
    const area = display.workArea;
    return centerX >= area.x && centerX <= area.x + area.width
      && centerY >= area.y && centerY <= area.y + area.height;
  });
  if (hit) return hit.workArea;
  if (primary) return primary;
  return displays.length ? displays[0].workArea : null;
}

/**
 * 把窗口矩形夹进它中心所在那块屏（找不到就主屏）的工作区。
 * @param {{x:number,y:number,width:number,height:number}} bounds
 * @param {Array<{id?:string,workArea:{x:number,y:number,width:number,height:number}}>} displays
 * @param {{x:number,y:number,width:number,height:number}} [primaryArea]
 */
function clampBoundsToDisplays(bounds, displays, primaryArea) {
  const list = normalizeDisplays(displays);
  const primary = normalizeArea(primaryArea) || (list.length ? list[0].workArea : { x: 0, y: 0, width: 1920, height: 1080 });
  const source = bounds && typeof bounds === 'object' ? bounds : {};
  const wantedWidth = Math.max(1, Math.round(finite(source.width, 300)));
  const wantedHeight = Math.max(1, Math.round(finite(source.height, 340)));
  const normalized = {
    x: Math.round(finite(source.x, primary.x)),
    y: Math.round(finite(source.y, primary.y)),
    width: wantedWidth,
    height: wantedHeight,
  };
  const area = pickDisplay(normalized, list, primary);
  // 窗口比目标屏工作区还大时先缩到工作区，再夹位置（避免右边/下边越界）。
  const width = Math.min(wantedWidth, area.width);
  const height = Math.min(wantedHeight, area.height);
  return {
    x: Math.max(area.x, Math.min(normalized.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(normalized.y, area.y + area.height - height)),
    width,
    height,
  };
}

/** 默认位置：主屏工作区右下角，留 24px 边距。 */
function defaultPosition(primaryArea, width, height, margin = 24) {
  const area = normalizeArea(primaryArea) || { x: 0, y: 0, width: 1920, height: 1080 };
  const w = Math.max(1, Math.round(finite(width, 300)));
  const h = Math.max(1, Math.round(finite(height, 340)));
  return {
    x: area.x + area.width - w - margin,
    y: area.y + area.height - h - margin,
    width: w,
    height: h,
  };
}

/**
 * 启动位置：有保存的 x/y 就恢复（再 clamp），没有就用默认右下角（再 clamp）。
 * 副屏被拔掉/分辨率变了时，落在主屏可见区内，不会跑到屏幕外找不回来。
 */
function resolveWindowPosition(saved, displays, primaryArea, width, height) {
  const list = normalizeDisplays(displays);
  // 没传主屏时用第一块屏（不拿 1920×1080 假值算默认位置，否则双屏会偏）。
  const primary = normalizeArea(primaryArea) || (list.length ? list[0].workArea : null);
  const pos = saved && typeof saved === 'object' ? saved : null;
  if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y))) {
    return clampBoundsToDisplays({
      x: Math.round(Number(pos.x)),
      y: Math.round(Number(pos.y)),
      width,
      height,
    }, list, primary);
  }
  return clampBoundsToDisplays(defaultPosition(primary, width, height), list, primary);
}

module.exports = {
  clampBoundsToDisplays,
  defaultPosition,
  resolveWindowPosition,
};
