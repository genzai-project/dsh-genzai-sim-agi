#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-behavior.mjs —— P67-S1 桌宠行为状态机（纯逻辑，R3）。
 *
 * 不起 Electron：用固定时间和假地面/前台/光标验证
 *   · 10–20 分钟挪一次 / 键鼠 30s 无动作才活泼；
 *   · working/thinking/helper 不走；全屏/锁屏/拖拽/菜单/专注/安静/隐藏互锁；
 *   · 鼠标停 3s + 距离 <260px → 凑近 80–120px（180s 冷却）；
 *   · 同一前台窗口 >5min → 爬窗（300s 冷却）；切窗/最小化/超时 → 回地面；
 *   · 种子确定性、设置夹紧、打断冷却。
 *
 * 运行：node scripts/test-pet-behavior.mjs
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const behavior = require(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'behavior.js'));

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

const T = 1_000_000;
const BASE_SETTINGS = {
  resumeCooldownMs: 1000,
  userActiveMs: 30000,
  wander: {
    enabled: true, minIntervalMs: 1000, maxIntervalMs: 1000,
    speedPxPerSec: 80, minDistancePx: 100, maxDistancePx: 200, edgeMarginPx: 24,
  },
  approachCursor: {
    enabled: true, distancePx: 260, stillMs: 3000, cooldownMs: 1000,
    settleMinPx: 80, settleMaxPx: 120, speedPxPerSec: 120,
  },
  climb: {
    enabled: true, onlyForeground: true, dwellMs: 300000, cooldownMs: 1000, maxStayMs: 10000,
  },
};

const GROUND = {
  kind: 'taskbar', displayId: '1', groundY: 867,
  segment: { x: 0, width: 1463 }, windowWidth: 300, windowHeight: 340,
};
const TOP_GROUND = {
  kind: 'windowtop', displayId: '1', groundY: 100, fallback: false,
  segment: { x: 100, width: 1200 }, windowWidth: 300, windowHeight: 340,
};
const FOREGROUND = { key: 'w1', pid: 42, process: 'notepad', since: T - 300000, rect: { x: 100, y: 100, width: 1200, height: 800 }, fullscreen: false };

function makeInput(overrides = {}) {
  return {
    now: T,
    mode: {},
    mainPhase: 'idle',
    userIdleMs: 31000,
    foreground: null,
    cursor: null,
    ground: GROUND,
    window: { x: 500, width: 300, height: 340 },
    windowTopGround: null,
    ...overrides,
  };
}

function newBehavior(settings = BASE_SETTINGS, seed = 42) {
  return behavior.createBehavior({ seed, settings });
}

// ── 1. 默认：不到 10 分钟原地等 ──────────────────────────────────────────
{
  const b = newBehavior();
  const first = b.planNext(makeInput({ now: T }));
  ok(first.action === 'idle' && first.reason === 'wait' && first.priority === 0,
    `启动先原地等（${first.action}/${first.reason}）`);
  const before = b.planNext(makeInput({ now: T + 500 }));
  ok(before.action === 'idle', '未到 10 分钟不动');
}

// ── 2. 10–20 分钟到点 + 键鼠 30s 空闲 → 沿地面走一段 ───────────────────
{
  const b = newBehavior();
  b.planNext(makeInput({ now: T }));
  const walk = b.planNext(makeInput({ now: T + 1000 }));
  ok(walk.action === 'walk' && walk.reason === 'wander', `到点自主走（${walk.action}/${walk.reason}）`);
  ok(walk.priority === 20 && walk.ground === 'taskbar' && walk.speed === 80,
    `走路优先级/地面/速度正确（${walk.priority}/${walk.ground}/${walk.speed}）`);
  const distance = Math.abs(walk.targetX - 500);
  ok(distance >= 100 && distance <= 200, `走 100–200px（${distance}）`);
  ok(walk.targetX >= 24 && walk.targetX <= 1139, `目标不越出地面段（${walk.targetX}）`);
  ok(Number(walk.durationMs) > 0, `带预计时长（${walk.durationMs}ms）`);
  const after = b.planNext(makeInput({ now: T + 1500 }));
  ok(after.action === 'idle' && after.reason === 'wait', '走完/计划冷却内不再走');
}

// ── 3. 用户刚回来（键鼠 <30s）→ 安静；空闲够 30s 再活泼 ─────────────────
{
  const b = newBehavior();
  b.planNext(makeInput({ now: T }));
  const active = b.planNext(makeInput({ now: T + 1000, userIdleMs: 5000 }));
  ok(active.action === 'idle' && active.reason === 'user-active', '用户刚动过 → 不溜达');
  const later = b.planNext(makeInput({ now: T + 1500, userIdleMs: 31000 }));
  ok(later.action === 'walk', '键鼠空闲 30s 后补上这次溜达');
}

// ── 4. 种子确定性 ───────────────────────────────────────────────────────
{
  const run = (seed) => {
    const b = behavior.createBehavior({ seed, settings: BASE_SETTINGS });
    b.planNext(makeInput({ now: T }));
    return b.planNext(makeInput({ now: T + 1000 })).targetX;
  };
  ok(run(42) === run(42), '同种子同输入 → 同目标');
  ok(run(7) !== run(42), '不同种子 → 目标不同（随机感）');
}

// ── 5. 互锁优先级：全屏/锁屏 > 隐藏 > 拖拽/菜单 > 主循环 > 专注/安静 ───
{
  const cases = [
    [{ locked: true }, 'lock', 100],
    [{ fullscreen: true }, 'fullscreen', 100],
    [{ hidden: true }, 'hidden', 95],
    [{ userHidden: true }, 'hidden', 95],
    [{ dragging: true }, 'drag', 90],
    [{ menuOpen: true }, 'menu', 90],
    [{ focus: true }, 'focus', 70],
    [{ quiet: true }, 'quiet', 70],
  ];
  for (const [mode, reason, priority] of cases) {
    const b = newBehavior();
    const result = b.planNext(makeInput({ now: T, mode }));
    ok(result.action === 'idle' && result.reason === reason && result.priority === priority && result.cancel === true,
      `${reason} → idle/cancel（priority ${result.priority}）`);
  }
  for (const phase of ['working', 'thinking', 'helper', 'tool']) {
    const b = newBehavior();
    const result = b.planNext(makeInput({ now: T, mainPhase: phase }));
    ok(result.action === 'idle' && result.reason === 'main-phase' && result.priority === 80,
      `主循环 ${phase} → 不走（${result.reason}/${result.priority}）`);
  }

  const fs = newBehavior().planNext(makeInput({ now: T, mode: { fullscreen: true, dragging: true } }));
  ok(fs.reason === 'fullscreen' && fs.priority === 100, '全屏 > 拖拽');
  const drag = newBehavior().planNext(makeInput({ now: T, mode: { dragging: true }, mainPhase: 'working' }));
  ok(drag.reason === 'drag' && drag.priority === 90, '拖拽 > 主循环');
  const main = newBehavior().planNext(makeInput({ now: T, mainPhase: 'thinking', mode: { focus: true } }));
  ok(main.reason === 'main-phase' && main.priority === 80, '主循环 > 专注');
  const menu = newBehavior().planNext(makeInput({ now: T, mode: { menuOpen: true, focus: true } }));
  ok(menu.reason === 'menu' && menu.priority === 90, '菜单 > 专注');
}

// ── 6. 互锁打断后顺延冷却：恢复先安静 ───────────────────────────────────
{
  const settings = { ...BASE_SETTINGS, resumeCooldownMs: 5000 };
  const b = newBehavior(settings);
  b.planNext(makeInput({ now: T, mode: { fullscreen: true } }));
  const still = b.planNext(makeInput({ now: T + 1000, userIdleMs: 31000 }));
  ok(still.action === 'idle' && still.reason === 'wait', '全屏退出后先安静 5s，不立刻溜达');
  const walk = b.planNext(makeInput({ now: T + 5000, userIdleMs: 31000 }));
  ok(walk.action === 'walk', '冷却结束再溜达');
}

// ── 7. 鼠标停 3s 且 <260px → 凑近到 80–120px；180s 冷却 ────────────────
{
  const b = newBehavior();
  b.planNext(makeInput({ now: T, cursor: { x: 900, y: 500 } }));
  const early = b.planNext(makeInput({ now: T + 1500, cursor: { x: 900, y: 500 } }));
  ok(early.action !== 'approach', '鼠标只停 1.5s 不凑近');
  const approach = b.planNext(makeInput({ now: T + 3100, cursor: { x: 900, y: 500 } }));
  ok(approach.action === 'approach' && approach.reason === 'cursor-still', `鼠标停 3.1s → 凑近（${approach.action}）`);
  const targetCenter = approach.targetX + 150;
  const settle = Math.abs(900 - targetCenter);
  ok(settle >= 80 && settle <= 120, `凑近到 80–120px（${settle}px）`);
  ok(approach.ground === 'taskbar' && approach.priority === 40 && approach.speed === 120, '凑近在地面/优先级 40');
  const cooling = b.planNext(makeInput({ now: T + 4000, cursor: { x: 900, y: 500 } }));
  ok(cooling.action !== 'approach', '冷却内不重复凑近');
  const again = b.planNext(makeInput({ now: T + 9100, cursor: { x: 900, y: 500 } }));
  ok(again.action === 'approach', '冷却结束且仍停住 → 再凑近');

  const moving = newBehavior();
  moving.planNext(makeInput({ now: T, cursor: { x: 900, y: 500 } }));
  moving.planNext(makeInput({ now: T + 2000, cursor: { x: 930, y: 500 } }));
  const afterMove = moving.planNext(makeInput({ now: T + 3500, cursor: { x: 930, y: 500 } }));
  ok(afterMove.action !== 'approach', '鼠标移动会重置“停住”计时，不追');

  const near = newBehavior();
  near.planNext(makeInput({ now: T, cursor: { x: 700, y: 500 } }));
  const alreadyNear = near.planNext(makeInput({ now: T + 3100, cursor: { x: 700, y: 500 } }));
  ok(alreadyNear.action !== 'approach', '已经在 80px 内 → 不用凑近');
}

// ── 8. 同一前台窗口 >5min → 爬窗口上沿；300s 冷却 ───────────────────────
{
  const b = newBehavior();
  b.planNext(makeInput({ now: T, foreground: FOREGROUND, windowTopGround: TOP_GROUND, userIdleMs: 31000 }));
  const climb = b.planNext(makeInput({
    now: T + 1000, foreground: FOREGROUND, windowTopGround: TOP_GROUND, userIdleMs: 31000,
  }));
  ok(climb.action === 'climb' && climb.reason === 'stable-foreground', `稳定前台窗口 → 爬上去（${climb.action}）`);
  ok(climb.ground === 'windowtop' && climb.priority === 30, '爬窗地面/优先级正确');
  ok(climb.targetX >= 100 && climb.targetX <= 1000, `爬窗目标在窗口上沿内（${climb.targetX}）`);

  const cooling = b.planNext(makeInput({
    now: T + 1100, foreground: FOREGROUND, windowTopGround: TOP_GROUND, userIdleMs: 31000,
  }));
  ok(cooling.action === 'idle', '爬窗冷却内不重复');

  const recent = newBehavior();
  const notYet = recent.planNext(makeInput({
    now: T + 1000,
    foreground: { ...FOREGROUND, since: T - 1000 },
    windowTopGround: TOP_GROUND,
    userIdleMs: 31000,
  }));
  ok(notYet.action !== 'climb', '前台窗口才用 1s → 不爬');

  const noTop = newBehavior();
  const groundOnly = noTop.planNext(makeInput({ now: T + 1000, foreground: FOREGROUND, windowTopGround: null }));
  ok(groundOnly.action !== 'climb', '没有可站的上沿 → 不爬');

  const fullscreenForeground = newBehavior();
  const blocked = fullscreenForeground.planNext(makeInput({
    now: T + 1000,
    foreground: { ...FOREGROUND, fullscreen: true },
    windowTopGround: null,
  }));
  ok(blocked.action !== 'climb', '全屏前台 → 不爬');
}

// ── 9. 站在窗口上沿：切窗/最小化/超时 → 回地面；期间不溜达 ─────────────
{
  const b = newBehavior();
  const onTop = b.planNext(makeInput({ now: T, ground: TOP_GROUND, foreground: FOREGROUND, window: { x: 500, width: 300, height: 340 } }));
  ok(onTop.action === 'idle' && onTop.reason === 'on-windowtop', '站在窗口上沿时安静待着');
  const stillTop = b.planNext(makeInput({ now: T + 1000, ground: TOP_GROUND, foreground: FOREGROUND, window: { x: 500, width: 300, height: 340 }, cursor: { x: 900, y: 500 } }));
  ok(stillTop.action === 'idle', '窗沿上不触发溜达/凑近');

  const changed = newBehavior();
  changed.planNext(makeInput({ now: T, ground: TOP_GROUND, foreground: FOREGROUND }));
  const diff = changed.planNext(makeInput({ now: T + 100, ground: TOP_GROUND, foreground: { ...FOREGROUND, key: 'w2' } }));
  ok(diff.action === 'return' && diff.reason === 'foreground-changed', '换了前台窗口 → 回地面');
  ok(diff.targetX === 500 && diff.ground === 'taskbar' && diff.priority === 60, '回地面目标/优先级正确');

  const gone = newBehavior();
  const noForeground = gone.planNext(makeInput({ now: T, ground: TOP_GROUND, foreground: null }));
  ok(noForeground.action === 'return', '前台没了 → 回地面');

  const shortStay = newBehavior({ ...BASE_SETTINGS, climb: { ...BASE_SETTINGS.climb, maxStayMs: 1000 } });
  shortStay.planNext(makeInput({ now: T, ground: TOP_GROUND, foreground: FOREGROUND }));
  const expired = shortStay.planNext(makeInput({ now: T + 1001, ground: TOP_GROUND, foreground: FOREGROUND }));
  ok(expired.action === 'return' && expired.reason === 'max-stay', '坐够时间 → 回地面');
}

// ── 10. 设置夹紧 / interrupt 冷却 ────────────────────────────────────────
{
  const normalized = behavior.normalizeSettings({
    resumeCooldownMs: -5,
    wander: { minIntervalMs: 99999999, maxIntervalMs: 1, speedPxPerSec: 1 },
    approachCursor: { settleMinPx: 500, settleMaxPx: 10, distancePx: 1 },
    climb: { dwellMs: 1, cooldownMs: -1, maxStayMs: 1 },
  });
  ok(normalized.resumeCooldownMs === 0, '负冷却夹到 0');
  ok(normalized.wander.minIntervalMs <= normalized.wander.maxIntervalMs, '最小/最大间隔不倒挂');
  ok(normalized.wander.speedPxPerSec >= 20, '速度下限 20');
  ok(normalized.approachCursor.settleMaxPx >= normalized.approachCursor.settleMinPx, '凑近距离上下限不倒挂');
  ok(normalized.approachCursor.distancePx >= 40, '感应距离下限 40');
  ok(normalized.climb.dwellMs >= 1000 && normalized.climb.cooldownMs === 0 && normalized.climb.maxStayMs >= 1000,
    '爬窗时长/冷却夹紧');

  const b = newBehavior({
    ...BASE_SETTINGS,
    resumeCooldownMs: 60000,
    approachCursor: { ...BASE_SETTINGS.approachCursor, cooldownMs: 180000 },
    climb: { ...BASE_SETTINGS.climb, cooldownMs: 300000 },
  });
  b.interrupt(T, 'manual-test');
  const snap = b.snapshot();
  ok(snap.lastInterrupt && snap.lastInterrupt.reason === 'manual-test', 'interrupt 记录原因');
  ok(snap.nextWanderAt >= T + 60000, `interrupt 顺延溜达（${snap.nextWanderAt - T}ms）`);
  ok(snap.nextApproachAt >= T + 180000, 'interrupt 顺延凑近冷却');
  ok(snap.nextClimbAt >= T + 300000, 'interrupt 顺延爬窗冷却');
}

// ── 11. 输出形态：决策都带 targetX/ground/priority ───────────────────────
{
  const b = newBehavior();
  const walk = b.planNext(makeInput({ now: T }));
  ok(walk.targetX === 500 && walk.ground === 'taskbar', 'idle 也带 targetX/ground（方便主进程兜底）');
  ok(typeof walk.action === 'string' && typeof walk.priority === 'number' && typeof walk.speed === 'number'
    && typeof walk.durationMs === 'number', '决策字段完整（action/priority/speed/durationMs）');
}

// ── P69：reduced-motion 抑制自发移动（游走/凑近/爬窗），安全动作（回地面）保留 ──
{
  const b = newBehavior();
  b.planNext(makeInput({ now: T }));
  const still = b.planNext(makeInput({ now: T + 1000, mode: { reducedMotion: true }, userIdleMs: 31000 }));
  ok(still.action === 'idle' && still.reason === 'reduced-motion', 'reduced-motion：到点也不游走');
  const near = b.planNext(makeInput({ now: T + 4000, mode: { reducedMotion: true }, cursor: { x: 900, y: 500 }, userIdleMs: 31000 }));
  ok(near.action === 'idle', 'reduced-motion：不凑近光标');
  const c = newBehavior();
  c.planNext(makeInput({ now: T, ground: TOP_GROUND, foreground: FOREGROUND }));
  const back = c.planNext(makeInput({ now: T + 1000, mode: { reducedMotion: true }, ground: TOP_GROUND }));
  ok(back.action === 'return' && back.reason === 'foreground-changed', 'reduced-motion 仍允许从窗沿回地面（安全动作）');
}

if (failures) {
  console.error(`\n❌ 行为状态机 ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ 行为状态机通过（溜达/凑近/爬窗/互锁/冷却/种子）');
