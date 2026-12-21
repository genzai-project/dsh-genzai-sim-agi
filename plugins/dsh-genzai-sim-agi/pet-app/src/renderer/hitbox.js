/**
 * GENZAI 桌宠 · 命中盒判定（P69 收口，唯一一份）
 *
 * 为什么单独一份：rect/ellipse 的归一化判定以前在 5 处各写一遍
 * （main.js / mesh-engine / live2d-engine / frame-engine / character.js），
 * 改边距或形状要改 5 处，漏一处就出现「不同后端命中不一致」。
 *
 * 约束：
 *   · 纯函数、不碰 DOM；主进程 `require('./renderer/hitbox')`；
 *   · renderer 用 `<script src="hitbox.js">` 加载后挂 `window.PetHitbox`；
 *   · 语义与旧实现逐字一致：ellipse 用 dx²+dy²≤1（rx/ry 缺省 1e-6），
 *     rect 用闭区间 [x, x+w] × [y, y+h]，未知 shape 不命中。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PetHitbox = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** 单个命中盒是否包含归一化点 (nx, ny)；形状不认识就当不命中。 */
  function hitboxContains(box, nx, ny) {
    if (!box || typeof box !== 'object') return false;
    if (box.shape === 'ellipse') {
      const dx = (nx - Number(box.cx)) / (Number(box.rx) || 1e-6);
      const dy = (ny - Number(box.cy)) / (Number(box.ry) || 1e-6);
      return dx * dx + dy * dy <= 1;
    }
    if (box.shape === 'rect') {
      return nx >= Number(box.x) && nx <= Number(box.x) + Number(box.w)
        && ny >= Number(box.y) && ny <= Number(box.y) + Number(box.h);
    }
    return false;
  }

  /** 按顺序找第一个命中的盒子；没有就返回 null（调用方决定用哪个 id）。 */
  function hitboxPick(boxes, nx, ny) {
    if (!Array.isArray(boxes)) return null;
    for (const box of boxes) {
      if (hitboxContains(box, nx, ny)) return box;
    }
    return null;
  }

  return { hitboxContains, hitboxPick };
});
