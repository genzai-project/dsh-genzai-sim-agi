/**
 * 桌宠 · 手势与光标纯逻辑（P67-S2）
 *
 * 同一份代码给四处用：
 *   · 角色窗（character.js）判单击/双击/右键/长按/连点/滚轮；
 *   · 主进程（main.js）算 pet:cursor 的归一化坐标、节流与停发条件；
 *   · 渲染层按光标距离决定 gaze/proximity/startle；
 *   · Node 测试（scripts/test-pet-cursor.mjs、test-pet-gesture.mjs）直接 require。
 *
 * 这里不碰 DOM/Electron/网络；所有输入都显式传入，便于在 Node 里复现。
 * 阈值：右键双击 400ms/位移 <6px；长按 500ms；连点 ≥3 次/1s；滚轮 350ms 冷却。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PetGesture = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = 1;

  /**
   * 全屏光标参数（单位：DIP px / ms）。
   *   · sendIntervalMs 20–30Hz 上限；主进程 30ms 轮询按这个节流；
   *   · gaze 520px 内眼睛/头跟着转；turn 260px 内转身/凑近感；
   *   · startle（P67-S2 真机调参：普通甩鼠标不再频繁吓）：
   *     只在她 250px 内、170ms 窗口、朝她靠近 ≥24px，
   *     且快速（单帧位移 ≥100px 且速度 ≥5000px/s）或大幅（窗口内 ≥340px）才触发；
   *     触发后 7 秒冷却；
   *   · reduced-motion 时降到 5Hz，且不触发 startle。
   */
  const CURSOR = Object.freeze({
    sendIntervalMs: 40,
    minMovePx: 0.75,
    heartbeatMs: 500,
    reducedMotionIntervalMs: 200,
    gazePx: 520,
    turnPx: 260,
    startlePx: 250,
    startleWindowMs: 170,
    startleMinMovePx: 340,
    startleSpeedPxPerSec: 5000,
    // 主进程 30ms 轮询下，单帧位移够大才算“快速划过”（普通晃动不会到这个量级）。
    startleMinSampleMovePx: 100,
    // 必须“朝她靠近”≥24px；远离/横着划不吓。
    startleApproachPx: 24,
    // 触发后冷却 7 秒（原来 1.6s，真机反馈太频繁）。
    startleCooldownMs: 7000,
    // 测试/诊断用：上一次触发时间不超过这个窗口才允许再次判定。
    startleRearmMs: 170,
  });

  const clamp = (value, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  };

  const finite = (value) => Number.isFinite(Number(value));

  function normalizeCursorPoint(point, bounds) {
    const p = point && typeof point === 'object' ? point : {};
    const b = bounds && typeof bounds === 'object' ? bounds : {};
    const width = Number(b.width);
    const height = Number(b.height);
    const x = Number(p.x);
    const y = Number(p.y);
    if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || width <= 0 || height <= 0) {
      return { x: 0.5, y: 0.5, inside: false, valid: false };
    }
    const nx = (x - (Number(b.x) || 0)) / width;
    const ny = (y - (Number(b.y) || 0)) / height;
    return {
      x: nx,
      y: ny,
      inside: nx >= 0 && nx < 1 && ny >= 0 && ny < 1,
      valid: true,
    };
  }

  /**
   * 光标特征：给渲染层一次算完方向/距离/靠近程度/快速划过。
   * @param {{point?:{x:number,y:number}, content?:{width:number,height:number}, prev?:{x:number,y:number,at:number}, at?:number, reducedMotion?:boolean}} input
   */
  function cursorFeatures(input) {
    const src = input && typeof input === 'object' ? input : {};
    const point = src.point && typeof src.point === 'object' ? src.point : {};
    const content = src.content && typeof src.content === 'object' ? src.content : {};
    const width = Math.max(1, Number(content.width) || 300);
    const height = Math.max(1, Number(content.height) || 340);
    const px = finite(point.x) ? Number(point.x) : 0.5;
    const py = finite(point.y) ? Number(point.y) : 0.5;
    const at = finite(src.at) ? Number(src.at) : 0;
    const reducedMotion = src.reducedMotion === true;
    const dxPx = (px - 0.5) * width;
    const dyPx = (py - 0.5) * height;
    const distancePx = Math.hypot(dxPx, dyPx);
    const gaze = {
      x: clamp(dxPx / CURSOR.gazePx, -1, 1),
      y: clamp(dyPx / CURSOR.gazePx, -1, 1),
    };
    const proximity = distancePx <= CURSOR.turnPx ? 'near' : (distancePx <= CURSOR.gazePx ? 'mid' : 'far');

    let movedPx = 0;
    let dtMs = 0;
    let speedPxPerSec = 0;
    let prevDistancePx = distancePx;
    let approachPx = 0;
    const prev = src.prev && typeof src.prev === 'object' ? src.prev : null;
    if (prev && finite(prev.x) && finite(prev.y)) {
      const prevAt = finite(prev.at) ? Number(prev.at) : at;
      dtMs = Math.max(0, at - prevAt);
      const prevDxPx = (Number(prev.x) - 0.5) * width;
      const prevDyPx = (Number(prev.y) - 0.5) * height;
      prevDistancePx = Math.hypot(prevDxPx, prevDyPx);
      approachPx = prevDistancePx - distancePx;
      movedPx = Math.hypot((px - Number(prev.x)) * width, (py - Number(prev.y)) * height);
      if (dtMs > 0 && dtMs <= CURSOR.startleWindowMs) speedPxPerSec = (movedPx / dtMs) * 1000;
    }
    const fastFlick = Boolean(prev)
      && dtMs > 0
      && dtMs <= CURSOR.startleWindowMs
      && movedPx >= CURSOR.startleMinSampleMovePx
      && speedPxPerSec >= CURSOR.startleSpeedPxPerSec;
    const longSweep = Boolean(prev)
      && dtMs > 0
      && dtMs <= CURSOR.startleWindowMs
      && movedPx >= CURSOR.startleMinMovePx;
    // 只在她附近、且“朝她靠近”时才吓；远离/横着划不吓（普通甩鼠标不动声色）。
    const startle = !reducedMotion
      && distancePx <= CURSOR.startlePx
      && approachPx >= CURSOR.startleApproachPx
      && (fastFlick || longSweep);

    return {
      gaze,
      distancePx,
      prevDistancePx,
      approachPx,
      proximity,
      movedPx,
      dtMs,
      speedPxPerSec,
      startle,
      active: true,
      reducedMotion,
    };
  }

  /** startle 冷却是否结束（纯逻辑，character.js 在触发前调用）。 */
  function startleReady(input) {
    const src = input && typeof input === 'object' ? input : {};
    const at = Number(src.at);
    const lastAt = Number(src.lastAt);
    const cooldown = Math.max(0, Number.isFinite(Number(src.cooldownMs))
      ? Number(src.cooldownMs)
      : CURSOR.startleCooldownMs);
    if (!finite(at)) return false;
    if (!finite(lastAt) || lastAt <= 0) return true;
    return at - lastAt >= cooldown;
  }

  /** 该不该给 renderer 发 pet:cursor（隐藏/全屏/锁屏/菜单/拖拽/穿透时停发）。 */
  function cursorSendable(state) {
    const s = state && typeof state === 'object' ? state : {};
    if (s.hasWindow !== true) return false;
    if (s.visible === false) return false;
    if (s.forceThrough === true) return false;
    if (s.dragging === true) return false;
    if (s.menuOpen === true) return false;
    if (s.fullscreen === true) return false;
    if (s.locked === true) return false;
    if (s.userHidden === true) return false;
    if (s.hiddenByFullscreen === true) return false;
    return true;
  }

  /**
   * 发送节流：按 sendIntervalMs 限频；位置几乎没动就跳过，但 heartbeatMs 兜底。
   * reduced-motion 时降频到 5Hz。
   */
  function shouldSendCursor(input) {
    const src = input && typeof input === 'object' ? input : {};
    const now = Number(src.now);
    if (!finite(now)) return false;
    const minMs = Math.max(10, Number(src.minMs) || CURSOR.sendIntervalMs);
    const heartbeatMs = Math.max(minMs, Number(src.heartbeatMs) || CURSOR.heartbeatMs);
    const minMovePx = Math.max(0, Number(src.minMovePx) || 0);
    const interval = src.reducedMotion === true
      ? Math.max(minMs, CURSOR.reducedMotionIntervalMs)
      : minMs;
    const lastAt = Number(src.lastAt);
    if (!finite(lastAt) || lastAt <= 0) return true;
    const since = now - lastAt;
    if (since < interval) return false;
    const point = src.point && typeof src.point === 'object' ? src.point : null;
    const lastPoint = src.lastPoint && typeof src.lastPoint === 'object' ? src.lastPoint : null;
    if (!point || !lastPoint || !finite(point.x) || !finite(point.y) || !finite(lastPoint.x) || !finite(lastPoint.y)) {
      return true;
    }
    const content = src.content && typeof src.content === 'object' ? src.content : {};
    const width = Math.max(1, Number(content.width) || 300);
    const height = Math.max(1, Number(content.height) || 340);
    const movedPx = Math.hypot((Number(point.x) - Number(lastPoint.x)) * width, (Number(point.y) - Number(lastPoint.y)) * height);
    if (movedPx >= minMovePx) return true;
    return since >= heartbeatMs;
  }

  /**
   * 手势参数（与 menu-core 的双击阈值同一组数字；改这里要同步单测）。
   * 右键双击 400ms/位移 <6px 开菜单；左双击=反应；长按 500ms；连点 ≥3/1s；滚轮 350ms 冷却。
   */
  const GESTURE = Object.freeze({
    doubleMs: 400,
    maxMovePx: 6,
    longPressMs: 500,
    multiCount: 3,
    multiWindowMs: 1000,
    wheelCooldownMs: 350,
    clickCooldownMs: 120,
    longCooldownMs: 1000,
    startleCooldownMs: 1200,
    streakCount: 5,
    streakWindowMs: 3000,
  });

  /** 部位 → 单击反应（未知部位按身体）。 */
  const PART_REACTIONS = Object.freeze({
    head: 'pat',
    face: 'pat',
    body: 'poke',
    tail: 'tail',
    feet: 'tickle',
  });

  function reactionForRegion(region) {
    return PART_REACTIONS[String(region || 'body')] || PART_REACTIONS.body;
  }

  /**
   * P71-S6：按宿主下发的内心心情改写反应（只做白名单内的已知反应；未知/非法一律回原反应）。
   * hints 形如 { pat:'angry', poke:'angry' }（由 lib/pet-inner.js 单源派生，renderer 不再存一张表）。
   */
  const MOOD_REACTION_TARGETS = Object.freeze([
    'pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'startle', 'happy', 'angry', 'shy', 'right',
  ]);
  function applyReactionMood(reaction, hints) {
    const base = String(reaction || '');
    if (!hints || typeof hints !== 'object') return base;
    const target = String(hints[base] || '');
    return target && MOOD_REACTION_TARGETS.includes(target) ? target : base;
  }

  /**
   * 部位命中（纯逻辑，给 character.js 升级 clickRegion 用）。
   * parts 来自 manifest.hit.parts；只认白名单 id，支持 rect/ellipse，按数组顺序先到先得。
   * 返回命中的 part id，未知/未命中返回 ''（调用方再走旧 fallback）。
   */
  const PART_IDS = Object.freeze(['head', 'face', 'body', 'tail', 'feet']);

  function partAt(nx, ny, parts) {
    const x = Number(nx);
    const y = Number(ny);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
    if (!Array.isArray(parts)) return '';
    for (const item of parts) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || '');
      if (!PART_IDS.includes(id)) continue;
      if (item.shape === 'ellipse') {
        const cx = Number(item.cx);
        const cy = Number(item.cy);
        const rx = Number(item.rx);
        const ry = Number(item.ry);
        if (![cx, cy, rx, ry].every(Number.isFinite) || rx <= 0 || ry <= 0) continue;
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) return id;
      } else if (item.shape === 'rect' || item.shape === undefined) {
        const px = Number(item.x);
        const py = Number(item.y);
        const w = Number(item.w);
        const h = Number(item.h);
        if (![px, py, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
        if (x >= px && x <= px + w && y >= py && y <= py + h) return id;
      }
    }
    return '';
  }

  /**
   * P68-S2 R4：鲸鱼形态的手势映射（纯逻辑，character.js 在 whale 形态下用）。
   * 人形路径一行不改：同一个手势状态机，只换“手势 → 结果”这一层。
   *
   *   · 右键双击 → menu（与人形同一套 toggle，主进程判定开/关）；
   *   · 左键双击（状态机给 startle/double）→ human（变回人形）；
   *   · 左键单击 / 长按 / 连点 / 滚轮 / 右键单击（状态机的 reaction）→ say（冒一句现成台词）；
   *   · 菜单开着时只认 menu（点空白/5 秒/Esc 收起照旧），其它手势丢弃。
   *
   * @param {{event?:object, menuOpen?:boolean}} input
   * @returns {{action:'menu'|'human'|'say'|'ignore', reaction?:string, reason:string}}
   */
  function whaleGesturePlan(input) {
    const src = input && typeof input === 'object' ? input : {};
    const event = src.event && typeof src.event === 'object' ? src.event : null;
    if (!event) return { action: 'ignore', reason: 'no-event' };
    if (event.action === 'menu') return { action: 'menu', reason: String(event.source || 'right-double') };
    if (event.action === 'wrench') return { action: 'menu', reason: 'wrench' };
    if (src.menuOpen === true) return { action: 'ignore', reason: 'menu-open' };
    if (event.action === 'reaction') {
      // startle 只有“左键双击”会产生（坐标由 menu-core 的 gate 判定），它 = 变回人形。
      if (event.reaction === 'startle' && event.source === 'double') return { action: 'human', reason: 'left-double' };
      return { action: 'say', reaction: String(event.reaction || 'poke'), reason: String(event.source || 'left') };
    }
    return { action: 'ignore', reason: String(event.action || event.reason || '') };
  }

  /**
   * 手势状态机（纯逻辑）：
 *   down({button,at,region}) / move({dx,dy}) / up({button,at,movePx,region})
 *   tick({at}) / wheel({at,deltaY,region}) / cancel(reason)
 * 返回 {action:'none'|'drag'|'reaction'|'menu'|'wrench', reaction?, region?, source?, reason, at}
 * （R-FLASHALIVE：右键不再产生 revoke；电脑权限收回只在菜单「电脑权限」图标/托盘/页面入口。）
   *
   * `gate` 传 menu-core 的 createActivationGate（右键双击/左键旧双击/Ctrl+单击的判定都在那里），
   * 这样“哪种激活方式”只有一份实现；这里只管长按/连点/滚轮/部位/冷却。
   */
  function createGestureMachine(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const cfg = {
      doubleMs: Math.max(120, Number(opts.doubleMs) || GESTURE.doubleMs),
      maxMovePx: Math.max(1, Number(opts.maxMovePx) || GESTURE.maxMovePx),
      longPressMs: Math.max(200, Number(opts.longPressMs) || GESTURE.longPressMs),
      multiCount: Math.max(2, Math.round(Number(opts.multiCount) || GESTURE.multiCount)),
      multiWindowMs: Math.max(200, Number(opts.multiWindowMs) || GESTURE.multiWindowMs),
      wheelCooldownMs: Math.max(0, Number(opts.wheelCooldownMs) || GESTURE.wheelCooldownMs),
      clickCooldownMs: Math.max(0, Number(opts.clickCooldownMs) || GESTURE.clickCooldownMs),
      longCooldownMs: Math.max(0, Number(opts.longCooldownMs) || GESTURE.longCooldownMs),
      startleCooldownMs: Math.max(0, Number(opts.startleCooldownMs) || GESTURE.startleCooldownMs),
      streakCount: Math.max(2, Math.round(Number(opts.streakCount) || GESTURE.streakCount)),
      streakWindowMs: Math.max(500, Number(opts.streakWindowMs) || GESTURE.streakWindowMs),
    };
    const gate = opts.gate && typeof opts.gate === 'object' ? opts.gate : null;
    let press = null;
    let rightPending = false;
    let leftClicks = [];
    let lastClickAt = -Infinity;
    let lastStartleAt = -Infinity;
    let lastLongAt = -Infinity;
    let lastWheelAt = -Infinity;
    let lastGesture = null;
    const streaks = Object.create(null);
    const stats = { downs: 0, ups: 0, clicks: 0, menus: 0, reactions: 0, revokes: 0, longPresses: 0, multi: 0, wheels: 0 };

    function emit(event) {
      const out = event && typeof event === 'object' ? event : { action: 'none' };
      lastGesture = { ...out };
      return out;
    }

    function note(reaction, at) {
      const prev = streaks[reaction];
      if (!prev || at - prev.lastAt > cfg.streakWindowMs) {
        streaks[reaction] = { count: 1, lastAt: at };
        return '';
      }
      prev.count += 1;
      prev.lastAt = at;
      if (prev.count >= cfg.streakCount) {
        prev.count = 0;
        return reaction === 'pat' ? 'shy' : (reaction === 'poke' ? 'angry' : '');
      }
      return '';
    }

    function resetClick() {
      press = null;
      rightPending = false;
      leftClicks = [];
    }

    function down(input) {
      const src = input && typeof input === 'object' ? input : {};
      const button = Number(src.button) === 2 ? 2 : 0;
      const at = Number(src.at) || 0;
      if (press) return emit({ action: 'none', reason: 'busy', at });
      press = { button, at, region: String(src.region || 'body'), movedPx: 0, longFired: false };
      stats.downs += 1;
      return emit({ action: 'none', reason: 'down', at });
    }

    function move(input) {
      if (!press) return emit({ action: 'none', reason: 'idle' });
      const src = input && typeof input === 'object' ? input : {};
      const dx = Number(src.dx) || 0;
      const dy = Number(src.dy) || 0;
      press.movedPx += Math.hypot(dx, dy);
      if (press.movedPx >= cfg.maxMovePx) {
        return emit({ action: 'none', reason: 'drag', at: Number(src.at) || 0 });
      }
      return emit({ action: 'none', reason: 'move', at: Number(src.at) || 0 });
    }

    function reactionEvent(reaction, source, region, at, reason) {
      stats.reactions += 1;
      return emit({
        action: 'reaction', reaction, region: String(region || 'body'),
        source, gesture: source, reason: reason || source, at,
      });
    }

    function leftSingle(region, at) {
      const base = reactionForRegion(region);
      const escalated = note(base, at);
      const reaction = escalated || base;
      return reactionEvent(reaction, escalated ? 'streak' : 'left', region, at, escalated ? `streak:${base}` : 'single');
    }

    function up(input) {
      const src = input && typeof input === 'object' ? input : {};
      if (!press) return emit({ action: 'none', reason: 'idle', at: Number(src.at) || 0 });
      const button = Number(src.button) === 2 ? 2 : 0;
      if (press.button !== button) return emit({ action: 'none', reason: 'button-mismatch', at: Number(src.at) || 0 });
      const at = Number.isFinite(Number(src.at)) ? Number(src.at) : press.at;
      const movedPx = Math.max(press.movedPx, Number(src.movePx) || 0);
      const region = String(src.region || press.region || 'body');
      const longFired = press.longFired;
      const heldMs = Math.max(0, at - press.at);
      press = null;
      stats.ups += 1;

      if (button === 2) {
        if (movedPx >= cfg.maxMovePx) return emit({ action: 'none', reason: 'drag', at });
        // R-FLASHALIVE · C：右键双击始终交给 gate 判菜单开关，不再传电脑权限状态触发自动收回。
        const result = gate ? gate.click({ at, movePx: movedPx, button: 2 }) : { action: 'none', reason: 'no-gate' };
        if (result.action === 'menu') {
          rightPending = false;
          stats.menus += 1;
          return emit({ action: 'menu', source: 'right-double', reason: result.reason || 'right-double', region, at });
        }
        if (result.reason === 'right-pending') {
          rightPending = true;
          return emit({ action: 'none', reason: 'right-pending', at });
        }
        if (result.reason === 'activation-off') {
          // 激活方式为 hotkey 时，右键双击不弹菜单，给一个“哼/问号”反应，不吞掉手感。
          rightPending = false;
          return reactionEvent('right', 'right-double', region, at, 'activation-off');
        }
        if (result.action === 'wrench') {
          rightPending = false;
          return emit({ action: 'wrench', source: 'right-double', region, at });
        }
        return emit({ action: 'none', reason: result.reason || 'right', at });
      }

      // 左键
      if (movedPx >= cfg.maxMovePx) {
        leftClicks = [];
        return emit({ action: 'drag', reason: 'left-move', at });
      }
      if (longFired) {
        // 长按照已在 tick 里发过反应；松手不重复算单击。
        return emit({ action: 'none', reason: 'long-fired', at });
      }
      // menu-core 的 gate 只负责“旧双击=扳手 / Ctrl / 右键双菜单”；
      // 左双击在默认 right-double 下返回 reason:'double'，这里转成 startle 反应。
      const gateResult = gate ? gate.click({ at, movePx: movedPx, button: 0, ctrl: src.ctrl === true }) : { action: 'none', reason: 'single' };
      if (gateResult.action === 'wrench') {
        leftClicks = [];
        stats.menus += 1;
        return emit({ action: 'wrench', source: 'double', region, at });
      }
      if (gateResult.action === 'menu') {
        leftClicks = [];
        stats.menus += 1;
        return emit({ action: 'menu', source: 'ctrl', region, at });
      }

      leftClicks = leftClicks.filter((time) => at - time <= cfg.multiWindowMs);
      leftClicks.push(at);
      if (leftClicks.length >= cfg.multiCount) {
        leftClicks = [];
        stats.multi += 1;
        return reactionEvent('dizzy', 'multi', region, at, 'multi');
      }

      if (gateResult.reason === 'double') {
        if (at - lastStartleAt < cfg.startleCooldownMs) {
          return emit({ action: 'none', reason: 'cooldown', at });
        }
        lastStartleAt = at;
        return reactionEvent('startle', 'double', region, at, 'double');
      }

      if (gateResult.action === 'none' && gateResult.reason === 'cooldown') {
        return emit({ action: 'none', reason: 'cooldown', at });
      }
      if (at - lastClickAt < cfg.clickCooldownMs) {
        return emit({ action: 'none', reason: 'cooldown', at });
      }
      lastClickAt = at;
      stats.clicks += 1;
      return leftSingle(region, at);
    }

    function tick(input) {
      const src = input && typeof input === 'object' ? input : {};
      const at = Number.isFinite(Number(src.at)) ? Number(src.at) : 0;
      if (press && press.button === 0 && !press.longFired && at - press.at >= cfg.longPressMs) {
        press.longFired = true;
        if (at - lastLongAt >= cfg.longCooldownMs) {
          lastLongAt = at;
          stats.longPresses += 1;
          const reaction = press.region === 'tail' ? 'tail' : 'hold';
          return reactionEvent(reaction, 'long', press.region, at, 'long');
        }
      }
      if (!rightPending) return emit({ action: 'none', reason: 'tick', at });
      // R-FLASHALIVE · C：右键单击只做普通反应，不再传电脑权限状态 / 不再 revoke。
      const result = gate ? gate.tick({ at }) : { action: 'none' };
      if (result.action === 'right-reaction') {
        rightPending = false;
        return reactionEvent('right', 'right', press ? press.region : 'body', at, 'right-single');
      }
      return emit({ action: 'none', reason: 'right-pending', at });
    }

    function wheel(input) {
      const src = input && typeof input === 'object' ? input : {};
      const at = Number.isFinite(Number(src.at)) ? Number(src.at) : 0;
      if (Math.abs(Number(src.deltaY) || 0) < 1) return emit({ action: 'none', reason: 'wheel-zero', at });
      if (at - lastWheelAt < cfg.wheelCooldownMs) return emit({ action: 'none', reason: 'cooldown', at });
      lastWheelAt = at;
      stats.wheels += 1;
      const region = String(src.region || 'body');
      const reaction = region === 'tail' ? 'tail' : 'happy';
      return reactionEvent(reaction, 'wheel', region, at, 'wheel');
    }

    function cancel(reason) {
      resetClick();
      return emit({ action: 'none', reason: String(reason || 'cancel'), at: 0 });
    }

    function state() {
      return {
        total: stats,
        pressed: Boolean(press),
        button: press ? press.button : -1,
        longFired: press ? press.longFired === true : false,
        rightPending,
        lastGesture: lastGesture ? { ...lastGesture } : null,
        streaks: Object.fromEntries(Object.entries(streaks).map(([key, value]) => [key, value.count])),
      };
    }

    return {
      down,
      move,
      up,
      tick,
      wheel,
      cancel,
      state,
      reset() {
        resetClick();
        lastClickAt = -Infinity;
        lastStartleAt = -Infinity;
        lastLongAt = -Infinity;
        lastWheelAt = -Infinity;
        lastGesture = null;
        for (const key of Object.keys(streaks)) delete streaks[key];
        for (const key of Object.keys(stats)) stats[key] = 0;
      },
      config: { ...cfg },
    };
  }

  return {
    VERSION,
    CURSOR,
    CURSOR_THRESHOLDS: CURSOR,
    GESTURE,
    PART_REACTIONS,
    PART_IDS,
    MOOD_REACTION_TARGETS,
    applyReactionMood,
    clamp,
    normalizeCursorPoint,
    cursorFeatures,
    cursorSendable,
    shouldSendCursor,
    startleReady,
    reactionForRegion,
    partAt,
    whaleGesturePlan,
    createGestureMachine,
  };
});
