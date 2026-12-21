/**
 * P72-S2 后续 · 拖动控制器（纯逻辑，零 Electron 依赖；main.js 与单测共用同一份实现）
 *
 * 背景（R-DRAG2）：旧实现每 tick `outer = win.getBounds()` 再 `setBounds({width: outer.width, height: outer.height})`。
 * Windows 透明窗在 175% DPI 下 getBounds() 的外框 DIP 尺寸会被取整/累计放大（内容 331×375 → 336×380 → 336×381 …），
 * 再回填给 setBounds 就形成正反馈：越拖越大 → 脚底/落点偏、拖完还得被 drag-end 重置尺寸。
 *
 * 规则：
 *   1. `beginDrag` **只在拖动开始捕获一次**稳定外框尺寸 outer（优先 main 传的 windowOuterLock —— setContentSize 后锁定的真实外框；
 *      没有就捕获当前 getBounds 一次）。之后 `moveDrag` 绝不读取 getBounds 回填尺寸：每次 setBounds 的宽高恒等于 session.outer，
 *      位置 = 光标 - 固定 offset（= grab × outer）。所以连续拖 100 次尺寸也绝不增长。
 *   2. `resizeDrag` 只在**形态/尺寸真的改变**时（applyFormWindowSize 在拖动中执行，例如收回权限→任务结束→automatic pro）调用：
 *      接收新的一次捕获稳定外框，按 dragGrab 重算 offset，并置 session.sizeChanged=true。
 *   3. `endDrag` 只在「sizeChanged 或 目标尺寸变了 或 形态变了 或 换了屏」且内容尺寸确实超出容差时才 needsResize=true；
 *      普通拖动（即使 getContentSize 有 DPI 取整抖动）绝不触发 drag-end 尺寸重置/重定心。
 *
 * session = { outer:{width,height}, offset:{dx,dy}, grab:{fx,fy}, startTarget:{width,height}|null, startForm, startDisplayId, sizeChanged }
 */
'use strict';

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0, Math.min(1, v));
}

function validSize(box) {
  return Boolean(box && Number.isFinite(Number(box.width)) && Number.isFinite(Number(box.height)) && Number(box.width) > 0 && Number(box.height) > 0);
}

/** 稳定外框尺寸：只做一次捕获（四舍五入到整数 DIP）；之后整个拖动会话只读这份值。 */
function captureOuter(box) {
  if (!validSize(box)) return null;
  return { width: Math.max(1, Math.round(Number(box.width))), height: Math.max(1, Math.round(Number(box.height))) };
}

/**
 * 拖动开始：捕获一次外框尺寸 outer + 光标相对外框的像素 offset + 0..1 抓取比例 grab。
 * @param {object} input {box:{x,y,width,height}, cursor:{x,y}, stableOuter?:{width,height}, target?:{width,height}, form?:string, displayId?:string}
 */
function beginDrag(input) {
  const src = input && typeof input === 'object' ? input : {};
  const box = src.box;
  if (!validSize(box)) return null;
  const cursor = src.cursor && Number.isFinite(Number(src.cursor.x)) && Number.isFinite(Number(src.cursor.y)) ? { x: Number(src.cursor.x), y: Number(src.cursor.y) } : { x: 0, y: 0 };
  const provided = src.stableOuter && validSize(src.stableOuter) ? captureOuter(src.stableOuter) : null;
  const outer = provided || captureOuter(box);
  const dx = cursor.x - Number(box.x);
  const dy = cursor.y - Number(box.y);
  return {
    outer,
    offset: { dx, dy },
    grab: { fx: clamp01(dx / Number(box.width)), fy: clamp01(dy / Number(box.height)) },
    startTarget: validSize(src.target) ? { width: Math.round(Number(src.target.width)), height: Math.round(Number(src.target.height)) } : null,
    startForm: String(src.form || ''),
    startDisplayId: String(src.displayId || ''),
    sizeChanged: false,
  };
}

/**
 * 跟手一帧：只用 session.outer 的稳定宽高 setBounds；位置 = round(cursor - offset)。不读 getBounds / getContentSize / 不累加。
 * @returns {{x:number,y:number,width:number,height:number}|null} setBounds 使用的目标外框矩形
 */
function moveDrag(session, win, cursor) {
  if (!session || !validSize(session.outer) || !session.offset) return null;
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return null;
  const c = cursor && Number.isFinite(Number(cursor.x)) && Number.isFinite(Number(cursor.y)) ? cursor : { x: 0, y: 0 };
  const x = Math.round(Number(c.x) - session.offset.dx);
  const y = Math.round(Number(c.y) - session.offset.dy);
  const rect = { x, y, width: session.outer.width, height: session.outer.height };
  try {
    win.setBounds(rect);
  } catch (error) {
    try { win.setPosition(x, y); } catch { /* ignore */ }
  }
  return rect;
}

/**
 * 只有形态/尺寸真的改变时调用（包含 main 的 applyFormWindowSize 拖动中分支）：更新稳定外框为一次捕获的新尺寸，
 * 并用拖动开始时的抓取比例 grab 重算 offset（光标下的角色相对位置保持不变）。
 * @returns {boolean} 是否更新成功
 */
function resizeDrag(session, nextOuter) {
  if (!session || !session.grab) return false;
  const o = captureOuter(nextOuter);
  if (!o) return false;
  session.outer = o;
  session.offset = { dx: session.grab.fx * o.width, dy: session.grab.fy * o.height };
  session.sizeChanged = true;
  return true;
}

/**
 * 结束判定（不改窗口）：决定 finishDrag 是否需要校正内容尺寸/重定抓取点。
 * 普通拖动没有形态/目标/跨屏变化时永远 needsResize=false（即便 curSize 与 wantSize 因 DPI 取整差几 px）。
 */
function endDrag(session, input) {
  if (!session) return null;
  const src = input && typeof input === 'object' ? input : {};
  const want = validSize(src.wantSize) ? src.wantSize : null;
  const cur = validSize(src.curSize) ? src.curSize : null;
  const tolerance = Number.isFinite(Number(src.tolerance)) && Number(src.tolerance) >= 0 ? Number(src.tolerance) : 4;
  const targetChanged = Boolean(want && session.startTarget && (Math.abs(Number(want.width) - session.startTarget.width) > 0 || Math.abs(Number(want.height) - session.startTarget.height) > 0));
  const formChanged = Boolean(src.formNow != null && session.startForm && String(src.formNow) !== session.startForm);
  const crossScreen = Boolean(src.displayNow != null && session.startDisplayId && String(src.displayNow) !== session.startDisplayId);
  const withinTolerance = !cur || !want ? true : Math.abs(Number(cur.width) - Number(want.width)) <= tolerance && Math.abs(Number(cur.height) - Number(want.height)) <= tolerance;
  const genuineChange = session.sizeChanged === true || targetChanged || formChanged || crossScreen;
  return {
    grabAtEnd: session.grab ? { ...session.grab } : null,
    cursorAtEnd: src.cursor && Number.isFinite(Number(src.cursor.x)) ? { x: Number(src.cursor.x), y: Number(src.cursor.y) } : null,
    needsResize: Boolean(genuineChange && !withinTolerance),
    withinTolerance,
    genuineChange,
    reasons: { sizeChanged: session.sizeChanged === true, targetChanged, formChanged, crossScreen, withinTolerance },
  };
}

module.exports = { clamp01, captureOuter, beginDrag, moveDrag, resizeDrag, endDrag };
