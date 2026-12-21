#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-bubble.mjs —— P68-S1：气泡窗「卡片内可点 / 卡片外穿透」纯逻辑门禁。
 *
 * 背景：气泡窗 432×292 = 卡片 368×228 + 四边 32px 投影余量。窗口变大后如果整窗
 * `setIgnoreMouseEvents(false)`，透明边会吞点击；`placeBubble` 让窗口左沿压住角色右侧
 * 22px（rect.width + 10 - 32），她说话时连右键连点都会被吞。
 *
 * 覆盖：卡片矩形、32px 边界、窗口与角色窗重叠 22px 的几何、非法坐标、退化窗口。
 * 不起 Electron（纯 CommonJS 模块），运行：node scripts/test-pet-bubble.mjs
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const { DEFAULT_BUBBLE_PAD, bubbleCardRect, bubbleShouldPassThrough } = require(
  path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'bubble-hit.js'),
);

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

// 1) 模块形状
ok(DEFAULT_BUBBLE_PAD === 32, `默认 pad = 32（实际 ${DEFAULT_BUBBLE_PAD}）`);
ok(typeof bubbleCardRect === 'function' && typeof bubbleShouldPassThrough === 'function',
  '导出 bubbleCardRect / bubbleShouldPassThrough');

// 2) 卡片矩形 = 窗口内缩 pad：432×292 → 368×228 @ +32
const windowBounds = { x: 1278, y: 524, width: 432, height: 292 };
same(bubbleCardRect(windowBounds, 32), { x: 1310, y: 556, width: 368, height: 228 },
  '卡片矩形 = 窗口四边内缩 32（368×228）');
same(bubbleCardRect(windowBounds), bubbleCardRect(windowBounds, 32), '省略 pad 时用默认 32');

// 3) 卡片内 → 不穿透（中心/四角内侧）
const cx = 1310 + 368 / 2;
const cy = 556 + 228 / 2;
for (const [label, point] of [
  ['卡片中心', { x: cx, y: cy }],
  ['左上角内侧 1px', { x: 1311, y: 557 }],
  ['右下角内侧 1px', { x: 1310 + 368 - 1, y: 556 + 228 - 1 }],
]) {
  ok(bubbleShouldPassThrough(point, windowBounds, 32) === false, `${label} → 不穿透`, '期望 false');
}

// 4) 32px 边界：卡片边缘算“内”（左/上闭、右/下开），再外 1px 就穿透
for (const [label, point] of [
  ['左边界 x=card.x', { x: 1310, y: cy }],
  ['上边界 y=card.y', { x: cx, y: 556 }],
  ['右边界 x=card.right-1', { x: 1310 + 367, y: cy }],
  ['下边界 y=card.bottom-1', { x: cx, y: 556 + 227 }],
]) {
  ok(bubbleShouldPassThrough(point, windowBounds, 32) === false, `${label} → 不穿透（闭区间）`, '期望 false');
}
for (const [label, point] of [
  ['左边界外 1px', { x: 1309, y: cy }],
  ['上边界外 1px', { x: cx, y: 555 }],
  ['右边界外 1px（card.right）', { x: 1310 + 368, y: cy }],
  ['下边界外 1px（card.bottom）', { x: cx, y: 556 + 228 }],
  ['透明边角（窗口左上 +10px）', { x: 1288, y: 534 }],
  ['窗口外左侧 1px', { x: 1277, y: cy }],
]) {
  ok(bubbleShouldPassThrough(point, windowBounds, 32) === true, `${label} → 穿透`, '期望 true');
}

// 5) 几何回归：窗口左沿压住角色右侧 22px，但卡片在角色右边 10px
//    角色窗 300×340 @ (1000,500)；wantRight=1310；窗口 x=1310-32=1278。
const character = { x: 1000, y: 500, width: 300, height: 340 };
const placedWindow = {
  x: character.x + character.width + 10 - 32,
  y: character.y + 24 - 32,
  width: 432,
  height: 292,
};
same(placedWindow.x, 1278, '窗口左沿 = 角色右沿 1310 - 10 - 32 = 1278（压住角色 22px）');
same(bubbleCardRect(placedWindow, 32).x, character.x + character.width + 10,
  '卡片左沿 = 角色右沿 + 10（不压角色）');
ok(placedWindow.x < character.x + character.width && placedWindow.x + 32 <= character.x + character.width + 10,
  '窗口与角色窗重叠 22px，但重叠区全在卡片外');
// 重叠区里的点（还在角色身上）必须穿透，否则她说话时右键连点会被吞
ok(bubbleShouldPassThrough({ x: character.x + character.width - 5, y: character.y + 100 }, placedWindow, 32) === true,
  '角色右侧 22px 重叠区（x=1295,y=600）→ 穿透（不吞右键连点）', '期望 true');
ok(bubbleShouldPassThrough({ x: character.x + character.width + 10, y: character.y + 100 }, placedWindow, 32) === false,
  '卡片左沿（x=1310）→ 不穿透（输入框可点）', '期望 false');
ok(bubbleShouldPassThrough({ x: placedWindow.x + 16, y: placedWindow.y + 16 }, placedWindow, 32) === true,
  '窗口左上 16px 投影余量 → 穿透', '期望 true');

// 6) 非法输入 / 退化窗口：宁可穿透，不挡桌面
for (const [label, cursor] of [
  ['null 光标', null],
  ['NaN 坐标', { x: Number.NaN, y: 10 }],
  ['缺 x', { y: 10 }],
  ['字符串坐标', { x: 'a', y: 'b' }],
]) {
  ok(bubbleShouldPassThrough(cursor, windowBounds, 32) === true, `${label} → 穿透`, '期望 true');
}
ok(bubbleShouldPassThrough({ x: 0, y: 0 }, null, 32) === true, '缺 bounds → 穿透', '期望 true');
same(bubbleCardRect({ width: 20, height: 20 }, 32), { x: 32, y: 32, width: 0, height: 0 },
  '窗口比 pad 还小 → 卡片 0×0（不产生负宽）');
ok(bubbleShouldPassThrough({ x: 5, y: 5 }, { width: 20, height: 20 }, 32) === true,
  '退化卡片（0×0）→ 穿透', '期望 true');
same(bubbleCardRect(windowBounds, -10), { x: 1278, y: 524, width: 432, height: 292 },
  '负 pad 按 0 处理（不放大卡片）');
ok(bubbleShouldPassThrough({ x: 1278, y: 524 }, windowBounds, -10) === false,
  '负 pad → 窗口左上角算卡片内', '期望 false');

if (failures === 0) console.log('\n✅ test-pet-bubble 通过');
else console.error(`\n❌ test-pet-bubble 失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
