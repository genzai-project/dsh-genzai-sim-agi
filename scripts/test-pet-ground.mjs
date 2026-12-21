#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-ground.mjs —— P67-S1 桌宠“地面”纯逻辑。
 *
 * 不起 Electron、不读真实屏幕：用假多屏验证任务栏/自动隐藏/前台窗口上沿/负坐标/
 * DPI 100/150/200/拔屏/窗口比地面段还宽，以及脚底偏移（manifest / alpha 掩膜 / 窗口底边）。
 *
 * 运行：node scripts/test-pet-ground.mjs
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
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

const primary = {
  id: '1', primary: true, scaleFactor: 1.75,
  bounds: { x: 0, y: 0, width: 1463, height: 915 },
  workArea: { x: 0, y: 0, width: 1463, height: 867 },
};
const secondaryLeft = {
  id: '2', scaleFactor: 1.5,
  bounds: { x: -1920, y: -200, width: 1920, height: 1080 },
  workArea: { x: -1920, y: -200, width: 1920, height: 1040 },
};
const secondaryRight = {
  id: '3', scaleFactor: 1,
  bounds: { x: 1463, y: 0, width: 2560, height: 1440 },
  workArea: { x: 1463, y: 0, width: 2560, height: 1400 },
};
const displays = [primary, secondaryLeft, secondaryRight];
const size = { width: 300, height: 340 };

// ── 1. 规整：矩形/屏/数据不合法也不崩 ────────────────────────────────────
{
  same(ground.normalizeArea({ x: 1.4, y: 2.6, width: 100.2, height: 50.7 }),
    { x: 1, y: 3, width: 100, height: 51 }, 'normalizeArea 取整');
  same(ground.normalizeRect({ x: 5, y: 6, w: 640, h: 360 }),
    { x: 5, y: 6, width: 640, height: 360 }, 'normalizeRect 兼容 foreground.ps1 的 w/h');
  ok(ground.normalizeArea(null) === null && ground.normalizeRect({ w: 0, h: 0 }) === null, '空矩形返回 null');
  const display = ground.normalizeDisplay({ id: 7, scaleFactor: 9, workArea: { x: 0, y: 0, w: 800, h: 600 } });
  ok(display && display.id === '7' && display.scaleFactor === 4, 'scaleFactor 夹到 0.5–4', JSON.stringify(display));
  const fallback = ground.normalizeDisplays(null, null);
  ok(fallback.length === 1 && fallback[0].bounds.width === 1920, '没有屏信息时用 1920×1080 兜底');
}

// ── 2. 底部任务栏 / 自动隐藏 / 左·上任务栏 ───────────────────────────────
{
  const bar = ground.groundForDisplay(primary);
  ok(bar.kind === 'taskbar' && bar.groundY === 867, `底部任务栏地面 = 工作区底边（${bar.kind}/${bar.groundY}）`);
  same(bar.segment, { x: 0, width: 1463 }, '底部任务栏地面段 = 工作区宽度');
  ok(bar.taskbarHeight === 48, `记录任务栏高度 48px（${bar.taskbarHeight}）`);
  ok(bar.autoHide === false, '工作区比整屏小 48px → 不是自动隐藏');

  const auto = ground.groundForDisplay({
    id: 'a', bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  });
  ok(auto.kind === 'autohide' && auto.groundY === 1080, `自动隐藏时踩屏幕底边（${auto.kind}/${auto.groundY}）`);
  same(auto.segment, { x: 0, width: 1920 }, '自动隐藏地面段 = 整屏宽度');

  const near = ground.groundForDisplay({
    id: 'b', bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1079 },
  });
  ok(near.kind === 'autohide', '工作区与整屏差 1px 仍按自动隐藏（容差 2px）');

  const topBar = ground.groundForDisplay({
    id: 'c', bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 32, width: 1920, height: 1048 },
  });
  ok(topBar.kind === 'screen' && topBar.groundY === 1080, '顶部任务栏不做特殊地面 → 屏幕底边');
  same(topBar.segment, { x: 0, width: 1920 }, '顶部任务栏地面段仍用工作区宽度');

  const leftBar = ground.groundForDisplay({
    id: 'd', bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 48, y: 0, width: 1872, height: 1080 },
  });
  ok(leftBar.kind === 'taskbar' && leftBar.groundY === 1080, '左侧任务栏按屏幕底边当地面');
  same(leftBar.segment, { x: 48, width: 1872 }, '左侧任务栏地面段避开侧栏');
}

// ── 3. 多屏 / 负坐标 / 拔屏 ───────────────────────────────────────────────
{
  const left = ground.groundForDisplay(secondaryLeft);
  ok(left.groundY === 840, `负坐标副屏地面（-200+1040=${left.groundY}）`);
  same(left.segment, { x: -1920, width: 1920 }, '负坐标副屏地面段保留负 x');
  const right = ground.groundForDisplay(secondaryRight);
  ok(right.groundY === 1400 && right.segment.x === 1463, '右侧副屏地面按自己的工作区');

  ok(ground.displayForSaved(displays, '1', '2').id === '2', '保存的副屏还在 → 恢复副屏');
  ok(ground.displayForSaved(displays, '1', '9').id === '1', '保存的屏拔掉 → 回主屏');
  ok(ground.displayForSaved(displays, '1', '').id === '1', '没保存屏 → 主屏');
  ok(ground.displayForPoint(displays, '1', -1000, 100).id === '2', '负坐标点落左侧副屏');
  ok(ground.displayForPoint(displays, '1', 3000, 500).id === '3', '右侧远点落右侧副屏');
  ok(ground.displayForPoint(displays, '1', 500, 500).id === '1', '主屏内点落主屏');
}

// ── 4. DPI 100/150/200：几何用 DIP，地面线不变 ───────────────────────────
{
  for (const scaleFactor of [1, 1.5, 2]) {
    const display = {
      id: `dpi-${scaleFactor}`, scaleFactor,
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      workArea: { x: 0, y: 0, width: 1280, height: 760 },
    };
    const line = ground.groundForDisplay(display);
    ok(line.groundY === 760 && line.segment.width === 1280 && line.scaleFactor === scaleFactor,
      `DPI ${Math.round(scaleFactor * 100)}% 地面仍是 DIP 760（${line.groundY}/${line.scaleFactor}）`);
    const resolved = ground.resolveGround({
      displays: [display], primaryId: display.id, mode: 'taskbar',
      windowX: 900, windowSize: size, feetOffset: 312,
    });
    ok(resolved.x === 900 && resolved.y === 448, `DPI ${Math.round(scaleFactor * 100)}% 窗口 y=760-312=448`);
  }
}

// ── 5. 前台窗口上沿：普通窗口可用；全屏/自己/最小化/贴边不用 ─────────────
{
  const normal = { ok: true, hwnd: 12, pid: 3456, process: 'notepad', rect: { x: 200, y: 120, w: 1200, h: 800 } };
  const top = ground.foregroundTopSegment(normal, primary);
  ok(top && top.kind === 'windowtop' && top.groundY === 120, `普通前台窗口上沿 = rect.y（${top && top.groundY}）`);
  same(top.segment, { x: 200, width: 1200 }, '窗口上沿地面段 = rect 横向范围');

  const fullscreen = { ...normal, fullscreen: true, rect: { x: 0, y: 0, w: 1463, h: 915 } };
  ok(ground.foregroundTopSegment(fullscreen, primary) === null, '全屏窗口不当地面（看不见/会挡）');
  ok(ground.foregroundTopSegment({ ...normal, rect: { x: 0, y: 0, w: 1463, h: 913 } }, primary) === null,
    '矩形盖满整屏但 fullscreen 标记缺失也拒绝');

  ok(ground.foregroundTopSegment({ ...normal, rect: { x: 10, y: -8, w: 1200, h: 800 } }, primary) === null,
    '最大化窗口上沿在屏幕顶外 → 不站');
  ok(ground.foregroundTopSegment({ ...normal, pid: 999 }, primary, { ownPid: 999 }) === null,
    '自己的窗口不当上沿（pid）');
  ok(ground.foregroundTopSegment({ ...normal, title: 'GENZAI 桌宠' }, primary, { ownTitles: ['GENZAI 桌宠'] }) === null,
    '自己的窗口不当上沿（标题）');
  ok(ground.foregroundTopSegment({ ...normal, rect: { x: 10, y: 10, w: 100, h: 50 } }, primary) === null,
    '太小的工具提示不当上沿');
  ok(ground.foregroundTopSegment({ ...normal, rect: { x: 100, y: 100, w: 0, h: 0 } }, primary) === null,
    '最小化窗口（0×0）不当地面');
  ok(ground.foregroundTopSegment({ ...normal, rect: { x: 100, y: 900, w: 400, h: 15 } }, primary) === null,
    '贴屏幕底的空条不当地面');

  const offLeft = ground.foregroundTopSegment({ ...normal, rect: { x: -100, y: 120, w: 500, h: 800 } }, primary);
  same(offLeft.segment, { x: 0, width: 400 }, '窗口左边出屏时地面段夹进屏内');
  ok(ground.foregroundTopSegment(null, primary) === null, '没有前台信息返回 null');
}

// ── 6. resolveGround：任务栏 / 窗口上沿 / 夹取 / 回退 ─────────────────────
{
  const bar = ground.resolveGround({
    displays, primaryId: '1', mode: 'taskbar', windowX: 500, windowSize: size, feetOffset: 312,
  });
  same({ x: bar.x, y: bar.y, minX: bar.minX, maxX: bar.maxX }, { x: 500, y: 555, minX: 0, maxX: 1163 },
    '任务栏地面：x 保留，y=867-312=555');

  const clampedRight = ground.resolveGround({
    displays, primaryId: '1', mode: 'taskbar', windowX: 5000, windowSize: size, feetOffset: 312,
  });
  ok(clampedRight.x === 1163, `x 超出右端夹到 1163（${clampedRight.x}）`);
  const clampedLeft = ground.resolveGround({
    displays: [primary], primaryId: '1', mode: 'taskbar', windowX: -500, windowSize: size, feetOffset: 312,
  });
  ok(clampedLeft.x === 0, `x 超出左端夹到 0（${clampedLeft.x}）`);

  const normal = { ok: true, hwnd: 12, pid: 3456, process: 'notepad', rect: { x: 200, y: 120, w: 1200, h: 800 } };
  const top = ground.resolveGround({
    displays, primaryId: '1', mode: 'windowtop', foreground: normal, windowX: 300, windowSize: size, feetOffset: 312,
  });
  ok(top.kind === 'windowtop' && top.groundY === 120 && top.y === -192 && top.x === 300,
    `窗口上沿：y=120-312=-192（${top.kind}/${top.y}/${top.x}）`);
  const topClamped = ground.resolveGround({
    displays, primaryId: '1', mode: 'windowtop', foreground: normal, windowX: 1350, windowSize: size, feetOffset: 312,
  });
  ok(topClamped.x === 1100, `窗口上沿右端夹到 rect.x+rect.w-300=1100（${topClamped.x}）`);

  const fallback = ground.resolveGround({
    displays, primaryId: '1', mode: 'windowtop', foreground: { ...normal, fullscreen: true },
    windowX: 500, windowSize: size, feetOffset: 312,
  });
  ok(fallback.kind === 'taskbar' && fallback.fallback === true && fallback.reason === 'foreground-unusable',
    `全屏前台 → 回任务栏地面（${fallback.kind}/${fallback.reason}）`);
  const missing = ground.resolveGround({ displays, primaryId: '1', mode: 'windowtop', windowX: 500, windowSize: size, feetOffset: 312 });
  ok(missing.kind === 'taskbar' && missing.reason === 'foreground-missing', '没有前台 → 回任务栏地面');

  const left = ground.resolveGround({
    displays, primaryId: '1', mode: 'taskbar', displayId: '2', windowX: -1000, windowSize: size, feetOffset: 312,
  });
  ok(left.displayId === '2' && left.y === 528, `负坐标副屏任务栏 y=840-312=528（${left.y}）`);

  // 拔屏：保存的副屏没了，windowX 仍在负坐标 —— 必须回主屏可见区，不能留在屏外。
  const removed = ground.resolveGround({
    displays: [primary], primaryId: '1', mode: 'taskbar', windowX: -1000, windowSize: size, feetOffset: 312,
  });
  ok(removed.displayId === '1' && removed.x === 0 && removed.y === 555,
    `拔屏后回主屏左端（${removed.displayId}/${removed.x}/${removed.y}）`);

  // 窗口比地面段还窄：至少别算出负区间。
  const narrow = ground.resolveGround({
    displays: [{ id: 'small', bounds: { x: 0, y: 0, width: 200, height: 200 }, workArea: { x: 0, y: 0, width: 200, height: 180 } }],
    primaryId: 'small', mode: 'taskbar', windowX: 100, windowSize: size, feetOffset: 312,
  });
  ok(narrow.minX === 0 && narrow.maxX === 0 && narrow.x === 0, '窗口比地面段宽时只能贴左端，不产生负区间');
}

// ── 7. 脚底：alpha 掩膜 / manifest / 窗口底边 ────────────────────────────
{
  const mask = new Uint8Array(256 * 256);
  for (let x = 0; x < 256; x += 1) mask[234 * 256 + x] = 1;
  const measured = ground.feetOffsetFromMask(mask, 256, 340);
  ok(measured.found && measured.bottomRow === 234 && measured.feetOffset === 312,
    `alpha 掩膜底行 234 → 脚底 312（${measured.feetOffset}）`);
  const empty = ground.feetOffsetFromMask(new Uint8Array(256 * 256), 256, 340);
  ok(empty.found === false && empty.feetOffset === 340, '空掩膜按窗口底边 340');
  const bad = ground.feetOffsetFromMask(null, 256, 340);
  ok(bad.feetOffset === 340 && bad.found === false, '没有掩膜不崩，按窗口底边');

  ok(ground.feetOffsetFromManifest({ ground: { feetOffset: 312, modelHeight: 340 } }, 340) === 312,
    'manifest ground.feetOffset 直接可用');
  ok(ground.feetOffsetFromManifest({ ground: { feetOffset: 312, modelHeight: 340 } }, 346) === 318,
    '内容区被系统放大到 346 时按比例换算脚底（318）');
  ok(ground.feetOffsetFromManifest({}, 340) === null, '旧包没有 ground → null');

  const withBoth = ground.resolveFeetOffset({
    manifest: { ground: { feetOffset: 312, modelHeight: 340 } }, mask, contentHeight: 340,
  });
  ok(withBoth.source === 'mask' && withBoth.feetOffset === 312 && withBoth.manifest === 312,
    'alpha 掩膜优先（manifest 值作为 fallback 保留）');
  // P67-S2 真机：scale 0.85/0.9 时角色缩小并居中，掩膜底行上移；manifest 312 不能压过它。
  for (const [scale, bottomRow, expected] of [[0.85, 217, 290], [0.9, 223, 298], [1, 233, 311]]) {
    const scaled = new Uint8Array(256 * 256);
    for (let x = 0; x < 256; x += 1) scaled[bottomRow * 256 + x] = 1;
    const resolved = ground.resolveFeetOffset({
      manifest: { ground: { feetOffset: 312, modelHeight: 340 } }, mask: scaled, contentHeight: 340,
    });
    ok(resolved.source === 'mask' && resolved.feetOffset === expected,
      `scale ${scale}：掩膜底行 ${bottomRow} → 脚底 ${expected}（mask 优先，不被 312 压过；实际 ${resolved.feetOffset}）`);
    ok(resolved.manifest === 312, `scale ${scale}：manifest 312 仍作为首帧/空掩膜兜底保留`);
  }
  const emptyWithManifest = ground.resolveFeetOffset({
    manifest: { ground: { feetOffset: 312, modelHeight: 340 } }, mask: new Uint8Array(256 * 256), contentHeight: 340,
  });
  ok(emptyWithManifest.source === 'manifest' && emptyWithManifest.feetOffset === 312,
    '空掩膜（首帧还没画）→ 回 manifest 312');
  const fromMask = ground.resolveFeetOffset({ manifest: {}, mask, contentHeight: 340 });
  ok(fromMask.source === 'mask' && fromMask.feetOffset === 312, '没有 manifest 时用 alpha 掩膜');
  const fromBottom = ground.resolveFeetOffset({ manifest: {}, mask: null, contentHeight: 340 });
  ok(fromBottom.source === 'window-bottom' && fromBottom.feetOffset === 340, '都没有时按窗口底边');
}

// ── 8. 移动路径：横/纵拆段、限速、最短/最长时长（R2 主进程 tick 用）────────────
{
  const horizontal = ground.planMotionPath({ x: 0, y: 555 }, { x: 400, y: 555 }, { speed: 80 });
  ok(horizontal.legs.length === 1 && horizontal.twoPhase === false, '纯横向移动 1 段');
  ok(horizontal.legs[0].durationMs === 5000 && horizontal.distance === 400, '400px / 80px/s = 5s');

  const shortHop = ground.planMotionPath({ x: 0, y: 555 }, { x: 8, y: 555 }, { speed: 80 });
  ok(shortHop.legs[0].durationMs === 280, `太短的移动至少 280ms（${shortHop.legs[0].durationMs}）`);

  const diagonal = ground.planMotionPath({ x: 0, y: 555 }, { x: 400, y: 100 }, { speed: 80, verticalSpeed: 150 });
  ok(diagonal.twoPhase === true && diagonal.legs.length === 2, '横向+纵向拆两段（先走后升）');
  ok(diagonal.legs[0].fromY === 555 && diagonal.legs[0].toY === 555 && diagonal.legs[0].toX === 400,
    '第一段沿当前地面走到目标 x（y 不变）');
  ok(diagonal.legs[1].fromX === 400 && diagonal.legs[1].toY === 100, '第二段原地升降到目标地面');
  ok(diagonal.legs[0].durationMs === 5000 && diagonal.legs[1].durationMs === 3033,
    `两段时长 5000/3033（${diagonal.legs[0].durationMs}/${diagonal.legs[1].durationMs}）`);

  const vertical = ground.planMotionPath({ x: 300, y: 555 }, { x: 300, y: 100 }, { speed: 80, verticalSpeed: 150 });
  ok(vertical.legs.length === 1 && vertical.legs[0].durationMs === 3033, '纯升降用 verticalSpeed（3033ms）');

  const capped = ground.planMotionPath({ x: 0, y: 0 }, { x: 10000, y: 0 }, { speed: 20, maxDurationMs: 15000 });
  ok(capped.legs[0].durationMs === 15000, '超长距离时长封顶 15s');

  ok(ground.easeInOutQuad(0) === 0 && ground.easeInOutQuad(0.5) === 0.5 && ground.easeInOutQuad(1) === 1,
    '缓动端点/中点正确');
  ok(ground.easeInOutQuad(-1) === 0 && ground.easeInOutQuad(2) === 1, '缓动越界夹紧');
}

if (failures) {
  console.error(`\n❌ 地面纯逻辑 ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ 地面纯逻辑通过（任务栏/自动隐藏/窗口上沿/多屏/负坐标/DPI/脚底）');
