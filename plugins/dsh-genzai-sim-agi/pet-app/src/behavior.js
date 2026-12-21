/**
 * P67-S1：桌宠自主行为状态机（纯逻辑，P67 R3）。
 *
 * 输入：时间、互锁状态（全屏/锁屏/专注/安静/拖拽/菜单/隐藏）、主循环相位、
 * 键鼠空闲、前台窗口、光标、当前地面/窗口位置、设置、种子。
 * 输出：`{action:'idle'|'walk'|'approach'|'climb'|'return', targetX, ground, speed, durationMs, ...}`。
 *
 * 规则（P67 计划 §4.2）：
 *   · 全屏/锁屏 > 拖拽/菜单 > 主循环 working/thinking/helper > 专注/安静 > 主动靠近 > 爬窗 > 自主溜达 > idle；
 *   · 10–20 分钟挪一次；键鼠 30 秒无动作才活泼；
 *   · 鼠标停 3 秒且离她 <260px → 凑近到 80–120px，180 秒冷却；
 *   · 连续同一前台窗口 >5 分钟且她在地面 → 偶尔爬上去，300 秒冷却；窗口切换/最小化/超时 → 回地面；
 *   · 任何高优先级进来自动取消移动，恢复后等冷却再动。
 *
 * 纯函数 + 内部计时器；不 require Electron，不读真实时间（now 由调用方传）。
 */
'use strict';

const MAIN_PHASES = new Set(['working', 'thinking', 'helper', 'tool']);
const ACTIONS = new Set(['idle', 'walk', 'approach', 'climb', 'return']);

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  resumeCooldownMs: 60000,
  userActiveMs: 30000,
  wander: {
    enabled: true,
    minIntervalMs: 600000,
    maxIntervalMs: 1200000,
    speedPxPerSec: 80,
    minDistancePx: 60,
    maxDistancePx: 260,
    edgeMarginPx: 24,
  },
  approachCursor: {
    enabled: true,
    distancePx: 260,
    stillMs: 3000,
    cooldownMs: 180000,
    settleMinPx: 80,
    settleMaxPx: 120,
    speedPxPerSec: 120,
  },
  climb: {
    enabled: true,
    onlyForeground: true,
    dwellMs: 300000,
    cooldownMs: 300000,
    maxStayMs: 120000,
  },
});

function finite(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function toBool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 'true' || value === 1;
}

function mergeRange(raw, base, min, max) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return clamp(finite(source, base), min, max);
}

/** 默认设置 + 宿主/页面配置；所有数字夹紧，配置写错也不崩。 */
function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const wander = source.wander && typeof source.wander === 'object' ? source.wander : {};
  const approach = source.approachCursor && typeof source.approachCursor === 'object' ? source.approachCursor : {};
  const climb = source.climb && typeof source.climb === 'object' ? source.climb : {};
  const d = DEFAULT_SETTINGS;
  const minInterval = clamp(finite(wander.minIntervalMs, d.wander.minIntervalMs), 1000, 24 * 60 * 60 * 1000);
  const maxInterval = Math.max(minInterval, clamp(finite(wander.maxIntervalMs, d.wander.maxIntervalMs), 1000, 24 * 60 * 60 * 1000));
  const minDistance = clamp(finite(wander.minDistancePx, d.wander.minDistancePx), 8, 4000);
  const maxDistance = Math.max(minDistance, clamp(finite(wander.maxDistancePx, d.wander.maxDistancePx), 8, 4000));
  const settleMin = clamp(finite(approach.settleMinPx, d.approachCursor.settleMinPx), 20, 800);
  const settleMax = Math.max(settleMin, clamp(finite(approach.settleMaxPx, d.approachCursor.settleMaxPx), 20, 800));
  return {
    enabled: toBool(source.enabled, d.enabled),
    resumeCooldownMs: clamp(finite(source.resumeCooldownMs, d.resumeCooldownMs), 0, 3600000),
    userActiveMs: clamp(finite(source.userActiveMs, d.userActiveMs), 0, 3600000),
    wander: {
      enabled: toBool(wander.enabled, d.wander.enabled),
      minIntervalMs: minInterval,
      maxIntervalMs: maxInterval,
      speedPxPerSec: clamp(finite(wander.speedPxPerSec, d.wander.speedPxPerSec), 20, 1200),
      minDistancePx: minDistance,
      maxDistancePx: maxDistance,
      edgeMarginPx: clamp(finite(wander.edgeMarginPx, d.wander.edgeMarginPx), 0, 800),
    },
    approachCursor: {
      enabled: toBool(approach.enabled, d.approachCursor.enabled),
      distancePx: clamp(finite(approach.distancePx, d.approachCursor.distancePx), 40, 4000),
      stillMs: clamp(finite(approach.stillMs, d.approachCursor.stillMs), 200, 600000),
      cooldownMs: clamp(finite(approach.cooldownMs, d.approachCursor.cooldownMs), 0, 3600000),
      settleMinPx: settleMin,
      settleMaxPx: settleMax,
      speedPxPerSec: clamp(finite(approach.speedPxPerSec, d.approachCursor.speedPxPerSec), 20, 1200),
    },
    climb: {
      enabled: toBool(climb.enabled, d.climb.enabled),
      onlyForeground: toBool(climb.onlyForeground, d.climb.onlyForeground),
      dwellMs: clamp(finite(climb.dwellMs, d.climb.dwellMs), 1000, 24 * 60 * 60 * 1000),
      cooldownMs: clamp(finite(climb.cooldownMs, d.climb.cooldownMs), 0, 24 * 60 * 60 * 1000),
      maxStayMs: clamp(finite(climb.maxStayMs, d.climb.maxStayMs), 1000, 24 * 60 * 60 * 1000),
    },
  };
}

function normalizeMode(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    fullscreen: source.fullscreen === true,
    locked: source.locked === true,
    focus: source.focus === true,
    quiet: source.quiet === true,
    dragging: source.dragging === true,
    menuOpen: source.menuOpen === true,
    hidden: source.hidden === true,
    userHidden: source.userHidden === true,
    reducedMotion: source.reducedMotion === true,
  };
}

function normalizeGround(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const segment = source.segment && typeof source.segment === 'object' ? source.segment : null;
  const width = Math.max(1, finite(segment && segment.width, 1920));
  return {
    kind: String(source.kind || 'taskbar'),
    displayId: source.displayId != null ? String(source.displayId) : '',
    groundY: finite(source.groundY, 0),
    segment: { x: finite(segment && segment.x, 0), width },
    windowWidth: Math.max(1, finite(source.windowWidth, 300)),
    windowHeight: Math.max(1, finite(source.windowHeight, 340)),
    fallback: source.fallback === true,
  };
}

function normalizeWindow(raw, ground) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const width = Math.max(1, finite(source.width, ground ? ground.windowWidth : 300));
  const x = finite(source.x, ground ? ground.segment.x : 0);
  return { x, width, height: Math.max(1, finite(source.height, ground ? ground.windowHeight : 340)) };
}

function normalizeForeground(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rect = raw.rect && typeof raw.rect === 'object' ? raw.rect : null;
  return {
    key: String(raw.key || ''),
    pid: Number(raw.pid) || 0,
    process: String(raw.process || ''),
    since: finite(raw.since, 0),
    rect: rect ? {
      x: finite(rect.x, 0), y: finite(rect.y, 0),
      width: Math.max(0, finite(rect.width, finite(rect.w, 0))),
      height: Math.max(0, finite(rect.height, finite(rect.h, 0))),
    } : null,
    fullscreen: raw.fullscreen === true,
  };
}

function normalizeCursor(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function createRandom(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function idle(reason, priority, ground, targetX) {
  return {
    action: 'idle',
    reason: String(reason || 'wait'),
    priority: Number(priority) || 0,
    targetX: finite(targetX, 0),
    ground: ground ? (ground.kind === 'windowtop' ? 'windowtop' : 'taskbar') : 'taskbar',
    speed: 0,
    durationMs: 0,
  };
}

/** 互锁：全屏/锁屏 > 隐藏 > 拖拽/菜单 > 主循环 > 专注/安静。 */
function interlockOf(mode, mainPhase) {
  if (mode.locked) return { reason: 'lock', priority: 100 };
  if (mode.fullscreen) return { reason: 'fullscreen', priority: 100 };
  if (mode.hidden || mode.userHidden) return { reason: 'hidden', priority: 95 };
  if (mode.dragging) return { reason: 'drag', priority: 90 };
  if (mode.menuOpen) return { reason: 'menu', priority: 90 };
  if (MAIN_PHASES.has(String(mainPhase || ''))) return { reason: 'main-phase', priority: 80 };
  if (mode.focus) return { reason: 'focus', priority: 70 };
  if (mode.quiet) return { reason: 'quiet', priority: 70 };
  return null;
}

/**
 * 创建行为控制器。`planNext(input)` 每次返回一个决策；内部记录下次可动时间/光标停住时间。
 * `interrupt(now, reason)` 由主进程在主循环/拖拽/菜单打断移动后调用，统一顺延冷却。
 */
function createBehavior(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let settings = normalizeSettings(opts.settings);
  const random = createRandom(opts.seed != null ? opts.seed : 0x51ed270b);
  let nextWanderAt = 0;
  let nextApproachAt = 0;
  let nextClimbAt = 0;
  let cursorStillSince = 0;
  let lastCursor = null;
  let topSince = 0;
  let topForegroundKey = '';
  let lastAction = null;
  let lastInterrupt = null;

  function randRange(min, max) {
    const low = finite(min, 0);
    const high = Math.max(low, finite(max, low));
    return low + (high - low) * random();
  }

  function noteInterrupt(now, reason) {
    const t = finite(now, Date.now());
    nextWanderAt = Math.max(nextWanderAt, t + settings.resumeCooldownMs);
    nextApproachAt = Math.max(nextApproachAt, t + settings.approachCursor.cooldownMs);
    nextClimbAt = Math.max(nextClimbAt, t + settings.climb.cooldownMs);
    lastInterrupt = { at: t, reason: String(reason || '').slice(0, 40) };
  }

  function currentX(ground, win) {
    return finite(win && win.x, ground ? ground.segment.x : 0);
  }

  function estimateDuration(distance, speed) {
    return Math.round(clamp((Math.abs(distance) / Math.max(20, speed)) * 1000, 280, 15000));
  }

  function planNext(input = {}) {
    const now = finite(input.now, Date.now());
    const mode = normalizeMode(input.mode);
    const ground = normalizeGround(input.ground);
    const win = normalizeWindow(input.window, ground);
    const foreground = normalizeForeground(input.foreground);
    const cursor = normalizeCursor(input.cursor);
    const currentXValue = currentX(ground, win);

    if (nextWanderAt === 0) nextWanderAt = now + randRange(settings.wander.minIntervalMs, settings.wander.maxIntervalMs);
    if (nextApproachAt === 0) nextApproachAt = now + settings.approachCursor.cooldownMs;
    if (nextClimbAt === 0) nextClimbAt = now + settings.climb.cooldownMs;

    if (!settings.enabled) return idle('disabled', 0, ground, currentXValue);

    const stop = interlockOf(mode, input.mainPhase);
    if (stop) {
      // 高优先级期间把可动时间往后推：恢复后先安静一会儿。
      noteInterrupt(now, stop.reason);
      lastAction = idle(stop.reason, stop.priority, ground, currentXValue);
      lastAction.cancel = true;
      lastAction.stop = true;
      return lastAction;
    }

    // 站在前台窗口上沿：窗口切换/最小化/超时 → 回地面；否则安静待着（不沿窗沿溜达）。
    if (ground.kind === 'windowtop') {
      if (topSince === 0) {
        topSince = now;
        topForegroundKey = foreground ? foreground.key : '';
      }
      const key = foreground ? foreground.key : '';
      const changed = Boolean(topForegroundKey) && key !== topForegroundKey;
      const gone = !foreground || !key;
      const expired = now - topSince >= settings.climb.maxStayMs;
      if (changed || gone || expired) {
        topSince = 0;
        topForegroundKey = '';
        nextClimbAt = Math.max(nextClimbAt, now + settings.climb.cooldownMs);
        nextWanderAt = Math.max(nextWanderAt, now + settings.resumeCooldownMs);
        lastAction = {
          action: 'return',
          reason: expired ? 'max-stay' : 'foreground-changed',
          priority: 60,
          targetX: currentXValue,
          ground: 'taskbar',
          speed: 120,
          durationMs: estimateDuration(ground.groundY - win.y, 120),
        };
        return lastAction;
      }
      return idle('on-windowtop', 10, ground, currentXValue);
    }
    topSince = 0;
    topForegroundKey = '';

    // P69：reduced-motion 不做自发移动（游走/凑近/爬窗），只保留上面的回地面；
    // 用户刚回来/在操作时本来就安静，这里把“她突然走起来”整类动作关掉。
    if (mode.reducedMotion) return idle('reduced-motion', 0, ground, currentXValue);

    // 光标停住 + 距离 <260px → 凑近到 80–120px（有冷却）；鼠标还在动就不追。
    if (settings.approachCursor.enabled) {
      if (cursor) {
        if (!lastCursor || Math.abs(cursor.x - lastCursor.x) > 3 || Math.abs(cursor.y - lastCursor.y) > 3) {
          cursorStillSince = now;
          lastCursor = cursor;
        }
      } else {
        lastCursor = null;
      }
      if (cursor && lastCursor) {
        const centerX = win.x + win.width / 2;
        const distance = Math.abs(cursor.x - centerX);
        const stillMs = now - cursorStillSince;
        const nearEnough = distance >= settings.approachCursor.settleMinPx;
        if (now >= nextApproachAt
          && stillMs >= settings.approachCursor.stillMs
          && distance <= settings.approachCursor.distancePx
          && nearEnough) {
          const settle = randRange(settings.approachCursor.settleMinPx, settings.approachCursor.settleMaxPx);
          const side = cursor.x < centerX ? 1 : -1;
          const targetCenter = cursor.x + side * settle;
          const minX = ground.segment.x;
          const maxX = ground.segment.x + Math.max(0, ground.segment.width - win.width);
          const targetX = Math.round(clamp(targetCenter - win.width / 2, minX, maxX));
          nextApproachAt = now + settings.approachCursor.cooldownMs;
          nextWanderAt = Math.max(nextWanderAt, now + settings.resumeCooldownMs);
          lastAction = {
            action: 'approach',
            reason: 'cursor-still',
            priority: 40,
            targetX,
            ground: 'taskbar',
            speed: settings.approachCursor.speedPxPerSec,
            durationMs: estimateDuration(targetX - currentXValue, settings.approachCursor.speedPxPerSec),
          };
          return lastAction;
        }
      }
    }

    // 连续同一前台窗口 >5 分钟且她在地面 → 偶尔爬上去坐；300 秒冷却。
    const topGround = input.windowTopGround && typeof input.windowTopGround === 'object' ? input.windowTopGround : null;
    if (settings.climb.enabled && topGround && topGround.kind === 'windowtop' && topGround.fallback !== true && foreground) {
      const stable = foreground.since > 0 && now - foreground.since >= settings.climb.dwellMs;
      const segment = topGround.segment && typeof topGround.segment === 'object' ? topGround.segment : null;
      const enoughRoom = segment && segment.width >= win.width;
      const belowForegroundTop = topGround.groundY < ground.groundY - 40;
      if (stable && enoughRoom && belowForegroundTop && now >= nextClimbAt) {
        const maxX = segment.x + Math.max(0, segment.width - win.width);
        const targetX = Math.round(clamp(currentXValue, segment.x, maxX));
        nextClimbAt = now + settings.climb.cooldownMs;
        nextWanderAt = Math.max(nextWanderAt, now + settings.resumeCooldownMs);
        topForegroundKey = foreground.key;
        lastAction = {
          action: 'climb',
          reason: 'stable-foreground',
          priority: 30,
          targetX,
          ground: 'windowtop',
          speed: 150,
          durationMs: estimateDuration(currentXValue - targetX, 150)
            + estimateDuration(ground.groundY - topGround.groundY, 150),
        };
        return lastAction;
      }
    }

    // 10–20 分钟挪一次；键鼠 30 秒无动作才活泼（用户刚回来就先安静）。
    if (settings.wander.enabled && now >= nextWanderAt) {
      const idleMs = Math.max(0, finite(input.userIdleMs, 0));
      if (idleMs < settings.userActiveMs) return idle('user-active', 5, ground, currentXValue);
      const margin = settings.wander.edgeMarginPx;
      const minX = ground.segment.x + margin;
      const maxX = ground.segment.x + Math.max(0, ground.segment.width - win.width - margin);
      if (maxX - minX > 8) {
        const distance = randRange(settings.wander.minDistancePx, settings.wander.maxDistancePx);
        const direction = random() < 0.5 ? -1 : 1;
        let targetX = Math.round(clamp(currentXValue + direction * distance, minX, maxX));
        if (Math.abs(targetX - currentXValue) < settings.wander.minDistancePx * 0.4) {
          targetX = Math.round(clamp(currentXValue - direction * distance, minX, maxX));
        }
        if (Math.abs(targetX - currentXValue) >= 8) {
          nextWanderAt = now + randRange(settings.wander.minIntervalMs, settings.wander.maxIntervalMs);
          lastAction = {
            action: 'walk',
            reason: 'wander',
            priority: 20,
            targetX,
            ground: 'taskbar',
            speed: settings.wander.speedPxPerSec,
            durationMs: estimateDuration(targetX - currentXValue, settings.wander.speedPxPerSec),
          };
          return lastAction;
        }
      }
      return idle('ground-too-narrow', 5, ground, currentXValue);
    }

    return idle('wait', 0, ground, currentXValue);
  }

  function configure(raw) {
    settings = normalizeSettings(raw);
    return snapshot();
  }

  function snapshot() {
    return {
      settings,
      nextWanderAt,
      nextApproachAt,
      nextClimbAt,
      cursorStillSince,
      topSince,
      topForegroundKey,
      lastAction,
      lastInterrupt,
    };
  }

  return {
    planNext,
    interrupt: noteInterrupt,
    configure,
    snapshot,
    getSettings() { return settings; },
  };
}

module.exports = {
  MAIN_PHASES,
  ACTIONS,
  DEFAULT_SETTINGS,
  normalizeSettings,
  normalizeMode,
  normalizeGround,
  normalizeWindow,
  normalizeForeground,
  normalizeCursor,
  interlockOf,
  createBehavior,
};
