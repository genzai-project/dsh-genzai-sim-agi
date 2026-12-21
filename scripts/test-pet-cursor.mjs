#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P67-S2 R5 · 全屏光标纯逻辑回归（不启动 Electron、不读真实光标）。
 *
 * 钉住：
 *   · 屏幕坐标 → 内容区归一化（窗口移动/DPI 缩放/边界/离屏/零尺寸）；
 *   · gaze / proximity / startle 的距离与速度判定；
 *   · 隐藏/全屏/锁屏/菜单/拖拽/穿透时停发；
 *   · 20–30Hz 节流、位移阈值、心跳、reduced-motion 降频。
 *
 * 运行：node scripts/test-pet-cursor.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const g = require('../plugins/dsh-genzai-sim-agi/pet-app/src/renderer/gesture.js');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const near = (a, b, eps = 1e-9) => Math.abs(Number(a) - Number(b)) <= eps;

console.log('## 1. 屏幕 → 内容区归一化');
{
  const bounds = { x: 100, y: 200, width: 300, height: 340 };
  const center = g.normalizeCursorPoint({ x: 250, y: 370 }, bounds);
  ok(near(center.x, 0.5) && near(center.y, 0.5) && center.inside && center.valid, '窗口中心 → (0.5, 0.5)');
  const topLeft = g.normalizeCursorPoint({ x: 100, y: 200 }, bounds);
  ok(near(topLeft.x, 0) && near(topLeft.y, 0) && topLeft.inside, '左上角 → (0,0) 且算命中');
  const bottomRightInside = g.normalizeCursorPoint({ x: 399, y: 539 }, bounds);
  ok(bottomRightInside.x < 1 && bottomRightInside.y < 1 && bottomRightInside.inside, '右下内沿 <1 且算命中');
  const rightEdge = g.normalizeCursorPoint({ x: 400, y: 370 }, bounds);
  ok(near(rightEdge.x, 1) && rightEdge.inside === false, '右边界 x=1 算窗外（半开区间）');
  const outside = g.normalizeCursorPoint({ x: 1000, y: 370 }, bounds);
  ok(near(outside.x, 3) && outside.inside === false, '窗外坐标保留 >1（远处光标仍能算方向）');
  const negative = g.normalizeCursorPoint({ x: -200, y: -140 }, bounds);
  ok(negative.x < 0 && negative.y < 0 && negative.inside === false, '负坐标/左侧副屏不出 NaN');
}

console.log('## 2. 窗口移动 / DPI / 零尺寸');
{
  const base = { x: 100, y: 200, width: 300, height: 340 };
  const moved = { x: 400, y: 500, width: 300, height: 340 };
  const a = g.normalizeCursorPoint({ x: 250, y: 370 }, base);
  const b = g.normalizeCursorPoint({ x: 550, y: 670 }, moved);
  ok(near(a.x, b.x) && near(a.y, b.y), '窗口整体平移后同一相对位置归一化不变');
  const sameScreen = g.normalizeCursorPoint({ x: 250, y: 370 }, moved);
  ok(sameScreen.x < 0 && sameScreen.y < 0, '窗口移走后同一屏幕点变成窗外（不会误命中）');

  // Electron 的屏幕/窗口坐标都是 DIP：DPI 150% 时物理像素 ×1.5 → 两边同时缩放，归一化相等。
  const dpr15 = { x: 150, y: 300, width: 450, height: 510 };
  const dprPoint = { x: 375, y: 555 };
  const n15 = g.normalizeCursorPoint(dprPoint, dpr15);
  const n100 = g.normalizeCursorPoint({ x: 250, y: 370 }, base);
  ok(near(n15.x, n100.x) && near(n15.y, n100.y), 'DPI 150%（DIP 坐标）与 100% 归一化一致');

  const zero = g.normalizeCursorPoint({ x: 1, y: 2 }, { x: 0, y: 0, width: 0, height: 0 });
  ok(zero.valid === false && zero.x === 0.5 && zero.y === 0.5, '零尺寸窗口回中心，不产生 Infinity/NaN');
  const bad = g.normalizeCursorPoint(null, null);
  ok(bad.valid === false && bad.inside === false, '非法输入安全回退');
}

console.log('## 3. gaze / proximity');
{
  const content = { width: 300, height: 340 };
  const center = g.cursorFeatures({ point: { x: 0.5, y: 0.5 }, content, at: 1000 });
  ok(near(center.distancePx, 0) && center.proximity === 'near', '正中心：距离 0、near');
  ok(near(center.gaze.x, 0) && near(center.gaze.y, 0), '正中心：视线回正');

  const right = g.cursorFeatures({ point: { x: 1.5, y: 0.5 }, content, at: 1000 });
  ok(right.gaze.x > 0 && near(right.gaze.y, 0), `右侧光标 → gaze.x>0（${right.gaze.x}）`);
  ok(right.distancePx > 0, `右侧距离 >0（${Math.round(right.distancePx)}px）`);

  const up = g.cursorFeatures({ point: { x: 0.5, y: -3 }, content, at: 1000 });
  ok(up.gaze.y < 0 && near(up.gaze.x, 0), `上方光标 → gaze.y<0（${up.gaze.y}）`);
  const down = g.cursorFeatures({ point: { x: 0.5, y: 4 }, content, at: 1000 });
  ok(down.gaze.y > 0, '下方光标 → gaze.y>0');
  const far = g.cursorFeatures({ point: { x: 0.5, y: 6 }, content, at: 1000 });
  ok(far.proximity === 'far' && Math.abs(far.gaze.y) <= 1, '远处光标：far 且视线夹角夹在 [-1,1]');

  // 260px / 520px 两个边界（内容区坐标按 DIP 换算：300px 宽 → 1 个归一化单位 = 300px）。
  const nearEdge = g.cursorFeatures({ point: { x: 0.5 + 260 / 300, y: 0.5 }, content, at: 1000 });
  ok(nearEdge.proximity === 'near', `正好 260px → near（${Math.round(nearEdge.distancePx)}px）`);
  const midEdge = g.cursorFeatures({ point: { x: 0.5 + 400 / 300, y: 0.5 }, content, at: 1000 });
  ok(midEdge.proximity === 'mid', `400px → mid（${Math.round(midEdge.distancePx)}px）`);
  const farEdge = g.cursorFeatures({ point: { x: 0.5 + 900 / 300, y: 0.5 }, content, at: 1000 });
  ok(farEdge.proximity === 'far', `900px → far（${Math.round(farEdge.distancePx)}px）`);
}

console.log('## 4. 快速朝她逼近才 startle（普通晃动/远离/横划不吓）');
{
  const content = { width: 300, height: 340 };
  const still = g.cursorFeatures({ point: { x: 0.5, y: 0.5 }, content, at: 1000, prev: { x: 0.5, y: 0.5, at: 900 } });
  ok(still.startle === false, '不动不吓');
  const slow = g.cursorFeatures({ point: { x: 1.5, y: 0.5 }, content, at: 1000, prev: { x: 0.5, y: 0.5, at: 0 } });
  ok(slow.startle === false && slow.speedPxPerSec === 0, '超出 170ms 窗口的旧点不算速度');

  // 普通 300px 甩鼠标（朝她、够近，但不够快/不够长）→ 不吓。
  const ordinary = g.cursorFeatures({
    point: { x: 0.5, y: 0.5 + 100 / 340 }, content, at: 1100,
    prev: { x: 0.5, y: 0.5 + 400 / 340, at: 1000 },
  });
  ok(ordinary.movedPx >= 299 && ordinary.approachPx > 24 && ordinary.startle === false,
    `普通 300px 甩鼠标（朝她 100ms，${Math.round(ordinary.speedPxPerSec)}px/s）不吓`);
  ok(ordinary.distancePx <= 250, '该点在 250px 内，排除“只因为远”');

  // 远处快速横划（保持远距离、够快够长）→ 距离远，不吓。
  const farSweep = g.cursorFeatures({
    point: { x: 2.5, y: 0.5 }, content, at: 1100,
    prev: { x: 4.0, y: 0.5, at: 1000 },
  });
  ok(farSweep.movedPx >= 340 && farSweep.startle === false,
    `远处快速横划（距离 ${Math.round(farSweep.distancePx)}px）不吓`);

  // 快速远离她（从近到远）→ 不吓。
  const away = g.cursorFeatures({
    point: { x: 0.5, y: 0.5 + 440 / 340 }, content, at: 1060,
    prev: { x: 0.5, y: 0.5 + 100 / 340, at: 1000 },
  });
  ok(away.approachPx < 0 && away.movedPx >= 340 && away.startle === false,
    `快速远离（approach=${Math.round(away.approachPx)}px）不吓`);

  // 横向划过、和她距离没变近 → 不吓。
  const sideways = g.cursorFeatures({
    point: { x: 1.0, y: 0.5 }, content, at: 1060,
    prev: { x: 0.0, y: 0.5, at: 1000 },
  });
  ok(Math.abs(sideways.approachPx) < 1 && sideways.speedPxPerSec >= 5000 && sideways.startle === false,
    '横向划过（approach≈0）不吓');

  // 快速朝她逼近、够近 → 吓。
  const approach = g.cursorFeatures({
    point: { x: 0.5, y: 0.5 + 30 / 340 }, content, at: 1060,
    prev: { x: 0.5, y: 0.5 + 400 / 340, at: 1000 },
  });
  ok(approach.approachPx >= 340 && approach.speedPxPerSec >= 5000 && approach.distancePx <= 250 && approach.startle === true,
    `快速朝她逼近（${Math.round(approach.movedPx)}px/${Math.round(approach.speedPxPerSec)}px/s）→ startle`);

  const reduced = g.cursorFeatures({
    point: { x: 0.5, y: 0.5 + 30 / 340 }, content, at: 1060,
    prev: { x: 0.5, y: 0.5 + 400 / 340, at: 1000 }, reducedMotion: true,
  });
  ok(reduced.startle === false, 'reduced-motion 不触发 startle');

  // 6s 冷却：startleReady 纯逻辑（character.js 触发前调用）。
  ok(g.startleReady({ at: 10000, lastAt: 0 }) === true, '第一次 startle 允许');
  ok(g.startleReady({ at: 15000, lastAt: 10000 }) === false, '5s 内冷却中');
  ok(g.startleReady({ at: 16999, lastAt: 10000 }) === false, '6.999s 仍冷却');
  ok(g.startleReady({ at: 17000, lastAt: 10000 }) === true, '7s 后可再次 startle');
  ok(g.startleReady({ at: 12000, lastAt: 10000, cooldownMs: 1000 }) === true, '冷却可注入（测试用）');
  ok(g.startleReady({ at: NaN, lastAt: 0 }) === false, '非法时间不允许');
}

console.log('## 5. 何时停发');
{
  const base = { hasWindow: true, visible: true };
  ok(g.cursorSendable(base) === true, '正常可见 → 发');
  for (const [key, label] of [
    ['forceThrough', '鼠标穿透'],
    ['dragging', '拖拽中'],
    ['menuOpen', '菜单打开'],
    ['fullscreen', '全屏'],
    ['locked', '锁屏'],
    ['userHidden', '用户隐藏'],
    ['hiddenByFullscreen', '全屏隐藏'],
  ]) {
    ok(g.cursorSendable({ ...base, [key]: true }) === false, `${label} → 停发`);
  }
  ok(g.cursorSendable({ hasWindow: false, visible: true }) === false, '没有窗口 → 停发');
  ok(g.cursorSendable({ hasWindow: true, visible: false }) === false, '窗口不可见 → 停发');
}

console.log('## 6. 节流 / 位移 / 心跳 / reduced-motion');
{
  const content = { width: 300, height: 340 };
  ok(g.shouldSendCursor({ now: 1000, lastAt: 0, point: { x: 0.5, y: 0.5 } }) === true, '首帧必发');
  ok(g.shouldSendCursor({ now: 1010, lastAt: 1000, minMs: 40, point: { x: 0.9, y: 0.5 }, lastPoint: { x: 0.5, y: 0.5 } }) === false,
    '40ms 内限频（20–30Hz）');
  ok(g.shouldSendCursor({ now: 1040, lastAt: 1000, minMs: 40, point: { x: 0.9, y: 0.5 }, lastPoint: { x: 0.5, y: 0.5 }, content }) === true,
    '到 40ms 且移动 ≥0.75px → 发');
  ok(g.shouldSendCursor({ now: 1040, lastAt: 1000, minMs: 40, minMovePx: 0.75, point: { x: 0.5001, y: 0.5 }, lastPoint: { x: 0.5, y: 0.5 }, content }) === false,
    '几乎没动 → 省掉这次');
  ok(g.shouldSendCursor({ now: 1600, lastAt: 1000, minMs: 40, minMovePx: 0.75, heartbeatMs: 500, point: { x: 0.5, y: 0.5 }, lastPoint: { x: 0.5, y: 0.5 }, content }) === true,
    '没动但到心跳 → 补一帧');
  ok(g.shouldSendCursor({
    now: 1040, lastAt: 1000, minMs: 40, reducedMotion: true,
    point: { x: 0.9, y: 0.5 }, lastPoint: { x: 0.5, y: 0.5 }, content,
  }) === false, 'reduced-motion 降到 5Hz：40ms 不发');
  ok(g.shouldSendCursor({
    now: 1210, lastAt: 1000, minMs: 40, reducedMotion: true,
    point: { x: 0.9, y: 0.5 }, lastPoint: { x: 0.5, y: 0.5 }, content,
  }) === true, 'reduced-motion 200ms 后发');
  ok(g.shouldSendCursor({ now: NaN }) === false, '非法时间不发');
}

console.log('## 7. 常量与导出');
{
  ok(g.VERSION === 1, '版本 1');
  ok(g.CURSOR.gazePx === 520 && g.CURSOR.turnPx === 260 && g.CURSOR.startlePx === 250,
    `阈值 520/260/250（${g.CURSOR.gazePx}/${g.CURSOR.turnPx}/${g.CURSOR.startlePx}）`);
  ok(g.CURSOR.startleWindowMs === 170 && g.CURSOR.startleMinMovePx === 340
    && g.CURSOR.startleSpeedPxPerSec === 5000 && g.CURSOR.startleMinSampleMovePx === 100,
    `startle 170ms/340px/5000px/s/单帧100px（${g.CURSOR.startleWindowMs}/${g.CURSOR.startleMinMovePx}/${g.CURSOR.startleSpeedPxPerSec}）`);
  ok(g.CURSOR.startleApproachPx === 24 && g.CURSOR.startleCooldownMs === 7000,
    '必须靠近 ≥24px、触发后 7s 冷却');
  ok(g.CURSOR.sendIntervalMs === 40, '发送间隔 40ms（25Hz 上限）');
  ok(g.CURSOR_THRESHOLDS === g.CURSOR, 'CURSOR_THRESHOLDS 与 CURSOR 同一份常量');
  assert.equal(typeof g.cursorFeatures, 'function');
  assert.equal(typeof g.startleReady, 'function');
}

console.log(failures === 0 ? '\n✅ test-pet-cursor 通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
