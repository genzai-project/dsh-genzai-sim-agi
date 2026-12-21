/**
 * P72-S2 R-DRAG3 · 地面贴放的水平锚点（纯逻辑，无 Electron 依赖；main 与单测共用）
 *
 * ground.resolveGround / placementFor 的 `windowX` 语义是「内容区左边 x（可夹进地面段）」。
 * 旧实现的 currentAnchorX() 返回窗口中心 x+width/2，被 resolveGroundNow 的默认 windowX、moveToGround 的默认 x、
 * pet:hit-mask changed 回贴等省略 x 的调用者当成左边 x 使用 → 把窗口横向移约半个窗宽（真机日志 497→360，跳 166px）。
 *
 * 规则：
 *   · anchorLeftX(bounds, workArea, targetWidth) = 当前内容区左边 bounds.x（不是中心）；没有窗口时回退到工作区右下默认位置的左边 x。
 *   · maskRegroundAnchorX(input) = pet:hit-mask 的 feet 变化回贴应传给 resolveGroundNow 的左边 x；拖动中/测试模式/鲸鱼/无窗口返回 null（不抢位置）。
 *   · legacyCenterX 仅用于回归对照/文档（说明旧 bug 来源），生产代码不得再用中心当左边。
 */
'use strict';

function anchorLeftX(bounds, workArea, targetWidth) {
  if (bounds && Number.isFinite(Number(bounds.x))) return Number(bounds.x);
  const area = workArea && typeof workArea === 'object' ? workArea : null;
  const ax = area && Number.isFinite(Number(area.x)) ? Number(area.x) : 0;
  const aw = area && Number.isFinite(Number(area.width)) ? Number(area.width) : 1440;
  const w = Math.max(1, Number(targetWidth) || 0);
  return ax + aw - w;
}

/** 旧语义（错误来源，回归对照用）：窗口中心 x。 */
function legacyCenterX(bounds) {
  if (!bounds) return 0;
  return Number(bounds.x) + Number(bounds.width) / 2;
}

/**
 * pet:hit-mask feet 重新测量（changed）时的回贴判定。
 * @param {{changed?:boolean, dragging?:boolean, testMode?:boolean, form?:string, hasWindow?:boolean, bounds?:{x:number,width:number}}} input
 * @returns {number|null} 要传给 resolveGroundNow 的「当前内容区左边 x」；null 表示不回贴（拖动中不抢位置等）
 */
function maskRegroundAnchorX(input) {
  const src = input && typeof input === 'object' ? input : {};
  if (src.changed !== true) return null;
  if (src.dragging === true) return null; // 拖动中位置/尺寸由 drag-controller 独占；feet 值已更新供落地用
  if (src.testMode === true) return null;
  if (src.form === 'whale') return null;
  if (src.hasWindow !== true) return null;
  const box = src.bounds;
  if (!box || !Number.isFinite(Number(box.x))) return null;
  return Number(box.x);
}

module.exports = { anchorLeftX, legacyCenterX, maskRegroundAnchorX };
