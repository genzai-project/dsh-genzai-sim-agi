#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-hitbox.mjs —— P69 命中盒判定收口（rect/ellipse 只此一份）。
 *
 * 覆盖：
 *   · rect：内部/四边/四角（闭区间）/外面；
 *   · ellipse：圆心/边界（dx²+dy²=1）/边界外一点点；rx/ry 缺省不炸；
 *   · hitboxPick：按顺序返回第一个命中的盒子、没有返回 null、非数组安全；
 *   · 接线：5 处调用方都引用 renderer/hitbox.js，自己不再写 ellipse 公式；
 *   · 0 行为变化基线：现有 manifest 风格 fixture（头/身/尾/脸/脚）逐点结果与旧实现一致。
 *
 * 运行：node scripts/test-pet-hitbox.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const PET_APP = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app');
const hitbox = require(path.join(PET_APP, 'src', 'renderer', 'hitbox.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const RECT = { id: 'body', shape: 'rect', x: 0.2, y: 0.3, w: 0.5, h: 0.4 };
const ELLIPSE = { id: 'head', shape: 'ellipse', cx: 0.5, cy: 0.4, rx: 0.25, ry: 0.2 };

console.log('## 1. rect：闭区间');
{
  ok(hitbox.hitboxContains(RECT, 0.45, 0.5) === true, '内部点命中');
  ok(hitbox.hitboxContains(RECT, 0.2, 0.5) === true, '左边（闭区间）命中');
  ok(hitbox.hitboxContains(RECT, 0.7, 0.5) === true, '右边（闭区间）命中');
  ok(hitbox.hitboxContains(RECT, 0.45, 0.3) === true, '上边（闭区间）命中');
  ok(hitbox.hitboxContains(RECT, 0.45, 0.7) === true, '下边（闭区间）命中');
  ok(hitbox.hitboxContains(RECT, 0.2, 0.3) === true, '左上角命中');
  ok(hitbox.hitboxContains(RECT, 0.7, 0.7) === true, '右下角命中');
  ok(hitbox.hitboxContains(RECT, 0.1999, 0.5) === false, '左边外一点点不命中');
  ok(hitbox.hitboxContains(RECT, 0.7001, 0.5) === false, '右边外一点点不命中');
  ok(hitbox.hitboxContains(RECT, 0.45, 0.2999) === false, '上边外一点点不命中');
  ok(hitbox.hitboxContains(RECT, 0.45, 0.7001) === false, '下边外一点点不命中');
}

console.log('\n## 2. ellipse：dx²+dy²≤1');
{
  ok(hitbox.hitboxContains(ELLIPSE, 0.5, 0.4) === true, '圆心命中');
  ok(hitbox.hitboxContains(ELLIPSE, 0.75, 0.4) === true, 'x 边界（dx=1）命中');
  ok(hitbox.hitboxContains(ELLIPSE, 0.5, 0.6) === true, 'y 边界（dy=1）命中');
  ok(hitbox.hitboxContains(ELLIPSE, 0.75, 0.6) === false, '角上（dx=dy=1，2>1）不命中');
  ok(hitbox.hitboxContains(ELLIPSE, 0.7501, 0.4) === false, 'x 边界外一点点不命中');
  ok(hitbox.hitboxContains(ELLIPSE, 0.5, 0.6001) === false, 'y 边界外一点点不命中');
  ok(hitbox.hitboxContains({ id: 'e', shape: 'ellipse', cx: 0.5, cy: 0.5 }, 0.5, 0.5) === true,
    'rx/ry 缺省时按 1e-6 兜底（不炸）');
}

console.log('\n## 3. hitboxPick / 异常输入');
{
  const boxes = [RECT, ELLIPSE];
  ok(hitbox.hitboxPick(boxes, 0.45, 0.5) === RECT, '按顺序返回第一个命中的盒子');
  ok(hitbox.hitboxPick(boxes, 0.5, 0.25) === ELLIPSE, 'rect 不命中时返回后面的 ellipse');
  ok(hitbox.hitboxPick(boxes, 0.95, 0.95) === null, '都不命中返回 null');
  ok(hitbox.hitboxPick(null, 0.5, 0.5) === null, '非数组安全返回 null');
  ok(hitbox.hitboxContains(null, 0.5, 0.5) === false, '空盒子不命中');
  ok(hitbox.hitboxContains({ shape: 'circle' }, 0.5, 0.5) === false, '未知形状不命中');
  ok(hitbox.hitboxContains({ shape: 'rect', x: 'a', y: 'b', w: 'c', h: 'd' }, 0.5, 0.5) === false,
    'NaN 字段不误命中');
}

console.log('\n## 4. 0 行为变化：现有 manifest 风格 fixture 与旧实现逐点一致');
{
  const boxes = [
    { id: 'head', shape: 'ellipse', cx: 0.5, cy: 0.2, rx: 0.18, ry: 0.14 },
    { id: 'face', shape: 'rect', x: 0.36, y: 0.16, w: 0.28, h: 0.2 },
    { id: 'body', shape: 'rect', x: 0.15, y: 0.32, w: 0.7, h: 0.5 },
    { id: 'tail', shape: 'ellipse', cx: 0.78, cy: 0.62, rx: 0.1, ry: 0.12 },
    { id: 'feet', shape: 'rect', x: 0.3, y: 0.82, w: 0.4, h: 0.12 },
  ];
  // 旧实现（P69 前 5 处同构公式）原样抄一份，作为“0 行为变化”的对照。
  const legacy = (nx, ny, list) => {
    for (const box of list) {
      if (!box || typeof box !== 'object') continue;
      if (box.shape === 'ellipse') {
        const dx = (nx - Number(box.cx)) / (Number(box.rx) || 1e-6);
        const dy = (ny - Number(box.cy)) / (Number(box.ry) || 1e-6);
        if (dx * dx + dy * dy <= 1) return box;
      } else if (box.shape === 'rect') {
        if (nx >= Number(box.x) && nx <= Number(box.x) + Number(box.w)
          && ny >= Number(box.y) && ny <= Number(box.y) + Number(box.h)) return box;
      }
    }
    return null;
  };
  let points = 0;
  let mismatches = 0;
  for (let x = 0; x <= 1.0001; x += 0.02) {
    for (let y = 0; y <= 1.0001; y += 0.02) {
      points += 1;
      const a = hitbox.hitboxPick(boxes, x, y);
      const b = legacy(x, y, boxes);
      if (a !== b) mismatches += 1;
    }
  }
  ok(points > 2500 && mismatches === 0, `${points} 个网格点与旧实现完全一致（mismatches=${mismatches}）`);
}

console.log('\n## 5. 接线：5 处调用方共用同一份判定');
{
  const files = {
    'main.js': path.join(PET_APP, 'src', 'main.js'),
    'mesh-engine.js': path.join(PET_APP, 'src', 'renderer', 'engine', 'mesh-engine.js'),
    'live2d-engine.js': path.join(PET_APP, 'src', 'renderer', 'engine', 'live2d-engine.js'),
    'frame-engine.js': path.join(PET_APP, 'src', 'renderer', 'frame-engine.js'),
    'character.js': path.join(PET_APP, 'src', 'renderer', 'character.js'),
  };
  for (const [name, file] of Object.entries(files)) {
    const source = fs.readFileSync(file, 'utf8');
    ok(/hitbox/.test(source), `${name} 引用共用命中盒模块`);
    ok(!/box\.shape === 'ellipse'|box\.shape === 'rect'/.test(source),
      `${name} 不再自己写 rect/ellipse 判定`);
  }
  const html = fs.readFileSync(path.join(PET_APP, 'src', 'renderer', 'character.html'), 'utf8');
  ok(/<script src="hitbox\.js"><\/script>/.test(html), 'character.html 在引擎前加载 hitbox.js');
  ok(html.indexOf('hitbox.js') < html.indexOf('character.js'), 'hitbox.js 在 character.js 之前');
}

if (failures === 0) console.log('\n✅ test-pet-hitbox 通过');
else console.error(`\n❌ test-pet-hitbox 失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
