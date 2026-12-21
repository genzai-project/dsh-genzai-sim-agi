#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-geometry.mjs —— P66-S7 桌宠窗口位置纯逻辑（多屏/DPI 恢复）。
 *
 * 不起 Electron、不读真实屏幕：用假多屏验证「保存位置恢复 → 落屏 → clamp」。
 * 覆盖：单屏默认右下角、主屏/副屏/负坐标副屏、拔掉副屏回主屏、越界/比屏还大、
 * 非法保存值回默认、小数取整。
 *
 * 运行：node scripts/test-pet-geometry.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const geo = require(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'window-geometry.js'));
const ground = require(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'ground.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const same = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(a === b, label, `实际 ${a}，期望 ${b}`);
};

const primary = { x: 0, y: 0, width: 1920, height: 1040 };
const secondaryRight = { id: '2', workArea: { x: 1920, y: 0, width: 2560, height: 1400 } };
const secondaryLeft = { id: '3', workArea: { x: -1920, y: 0, width: 1920, height: 1040 } };
const displays = [{ id: '1', workArea: primary }, secondaryRight];
const size = { width: 300, height: 340 };

// ── 1. 默认位置：主屏右下角，留 24px ─────────────────────────────────────
{
  const pos = geo.resolveWindowPosition(null, displays, primary, size.width, size.height);
  same(pos, { x: 1920 - 300 - 24, y: 1040 - 340 - 24, width: 300, height: 340 }, '单屏默认落在右下角（留 24px）');
  const noPrimary = geo.resolveWindowPosition(null, displays, null, size.width, size.height);
  ok(noPrimary.x === 1920 - 300 - 24 && noPrimary.y === 1040 - 340 - 24, '没传主屏时用第一块屏', JSON.stringify(noPrimary));
}

// ── 2. 保存位置：主屏恢复 ─────────────────────────────────────────────────
{
  const pos = geo.resolveWindowPosition({ x: 100, y: 200 }, displays, primary, size.width, size.height);
  same(pos, { x: 100, y: 200, width: 300, height: 340 }, '主屏内保存位置原样恢复');
  const rounded = geo.resolveWindowPosition({ x: 100.6, y: 200.2 }, displays, primary, size.width, size.height);
  same(rounded, { x: 101, y: 200, width: 300, height: 340 }, '小数位置取整');
}

// ── 3. 多屏：副屏（右）/负坐标副屏（左）──────────────────────────────────
{
  const right = geo.resolveWindowPosition({ x: 2200, y: 300 }, displays, primary, size.width, size.height);
  ok(right.x === 2200 && right.y === 300, '右侧副屏位置保持（不被拉回主屏）', JSON.stringify(right));
  const withLeft = [...displays, secondaryLeft];
  const left = geo.resolveWindowPosition({ x: -1500, y: 100 }, withLeft, primary, size.width, size.height);
  ok(left.x === -1500 && left.y === 100, '负坐标副屏位置保持', JSON.stringify(left));
}

// ── 4. 拔掉副屏/换分辨率：回主屏可见区（不跑到屏外）─────────────────────
{
  const gone = geo.resolveWindowPosition({ x: 2600, y: 600 }, [{ id: '1', workArea: primary }], primary, size.width, size.height);
  ok(gone.x === 1920 - 300 && gone.y === 600, '副屏被拔掉后回主屏右边缘（y 保留）', JSON.stringify(gone));
  const bigY = geo.resolveWindowPosition({ x: 100, y: 5000 }, displays, primary, size.width, size.height);
  ok(bigY.y === 1040 - 340, 'y 越界夹回主屏下边缘', JSON.stringify(bigY));
  const negative = geo.resolveWindowPosition({ x: -500, y: -500 }, displays, primary, size.width, size.height);
  same(negative, { x: 0, y: 0, width: 300, height: 340 }, '越界左上角夹回 (0,0)');
}

// ── 5. 窗口比工作区还大：先缩窗口再夹位置 ─────────────────────────────────
{
  const huge = geo.resolveWindowPosition({ x: 10, y: 10 }, [{ id: '1', workArea: { x: 0, y: 0, width: 280, height: 300 } }], { x: 0, y: 0, width: 280, height: 300 }, 300, 340);
  same(huge, { x: 0, y: 0, width: 280, height: 300 }, '窗口大于工作区时缩到工作区');
  const tinyWin = geo.clampBoundsToDisplays({ x: 500, y: 500, width: 300, height: 340 }, [{ id: '1', workArea: { x: 0, y: 0, width: 200, height: 200 } }], { x: 0, y: 0, width: 200, height: 200 });
  same(tinyWin, { x: 0, y: 0, width: 200, height: 200 }, '窗口大于屏幕时夹回 (0,0) 并按工作区缩');
}

// ── 6. 非法保存值：回默认，不崩 ───────────────────────────────────────────
{
  for (const bad of [null, undefined, {}, { x: 'abc', y: 1 }, { x: NaN, y: 2 }, 42]) {
    const pos = geo.resolveWindowPosition(bad, displays, primary, size.width, size.height);
    ok(pos.x === 1920 - 300 - 24 && pos.y === 1040 - 340 - 24, `非法保存值回默认（${JSON.stringify(bad)}）`, JSON.stringify(pos));
  }
  const noDisplays = geo.clampBoundsToDisplays({ x: 5, y: 6, width: 100, height: 100 }, null, null);
  ok(noDisplays.width === 100 && noDisplays.height === 100, '没有屏幕信息也不崩（用 1920×1080 兜底）', JSON.stringify(noDisplays));
}

// ── 7. 工作区边界：中心在副屏边缘时仍可见 ─────────────────────────────────
{
  const edge = geo.clampBoundsToDisplays({ x: 1900, y: 0, width: 300, height: 340 }, displays, primary);
  ok(edge.x === 1920, '跨屏边缘不骑缝（夹进中心点所在的副屏）', JSON.stringify(edge));
  const farRight = geo.clampBoundsToDisplays({ x: 5000, y: 0, width: 300, height: 340 }, displays, primary);
  ok(farRight.x === 1920 - 300, '完全在屏外时夹回主屏右边缘', JSON.stringify(farRight));
}

// ── 8. P67-S1：保存位置恢复后也要落在地面段里（拔屏/DPI/窗口比屏大）──────
{
  const screen = { id: '1', primary: true, scaleFactor: 1.75, bounds: { x: 0, y: 0, width: 1463, height: 915 }, workArea: { x: 0, y: 0, width: 1463, height: 867 } };
  const left = { id: '2', scaleFactor: 1.5, bounds: { x: -1920, y: -200, width: 1920, height: 1080 }, workArea: { x: -1920, y: -200, width: 1920, height: 1040 } };
  const onGround = ground.resolveGround({
    displays: [screen, left], primaryId: '1', mode: 'taskbar',
    windowX: 100, windowSize: { width: 300, height: 340 }, feetOffset: 312,
  });
  ok(onGround.x === 100 && onGround.y === 555, '保存的 x 在地面段内原样恢复（y=867-312）', JSON.stringify({ x: onGround.x, y: onGround.y }));

  const unplugged = ground.resolveGround({
    displays: [screen], primaryId: '1', mode: 'taskbar',
    windowX: -1000, windowSize: { width: 300, height: 340 }, feetOffset: 312,
  });
  ok(unplugged.x === 0 && unplugged.y === 555, '副屏拔掉后保存的负 x 回主屏可见区', JSON.stringify({ x: unplugged.x, y: unplugged.y }));

  for (const scaleFactor of [1, 1.5, 2]) {
    const display = { id: 'dpi', scaleFactor, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 760 } };
    const dpi = ground.resolveGround({ displays: [display], primaryId: 'dpi', mode: 'taskbar', windowX: 900, windowSize: { width: 300, height: 340 }, feetOffset: 312 });
    ok(dpi.x === 900 && dpi.y === 448, `DPI ${scaleFactor} 仍是 DIP 地面（448）`, JSON.stringify({ x: dpi.x, y: dpi.y }));
  }

  const tiny = ground.resolveGround({
    displays: [{ id: 't', bounds: { x: 0, y: 0, width: 200, height: 200 }, workArea: { x: 0, y: 0, width: 200, height: 180 } }],
    primaryId: 't', mode: 'taskbar', windowX: 500, windowSize: { width: 300, height: 340 }, feetOffset: 312,
  });
  ok(tiny.minX === 0 && tiny.maxX === 0 && tiny.x === 0, '窗口比地面段大时只能贴左端', JSON.stringify({ x: tiny.x, minX: tiny.minX, maxX: tiny.maxX }));
}

// ── P69：workAreaForRect 收敛（鲸鱼路径不再另写一份）────────────────────────
{
  const fs = await import('node:fs');
  const mainJs = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'main.js'), 'utf8');
  ok((mainJs.match(/function workAreaForRect\(/g) || []).length === 1, 'workAreaForRect 只有一份实现');
  ok(!/function whaleWorkArea\(/.test(mainJs), 'whaleWorkArea 重复几何已删（鲸鱼直接复用 workAreaForRect）');
  ok((mainJs.match(/workAreaForRect\(/g) || []).length >= 7, '人形/鲸鱼/菜单/气泡都走同一个 workAreaForRect');
}

if (failures) {
  console.error(`\n❌ 窗口位置纯逻辑 ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ 窗口位置纯逻辑通过（多屏/恢复/越界）');
