/**
 * 桌宠功能键 · 纯逻辑（UMD）
 *
 * 同一份代码给三处用：
 *   · 角色窗（character.js）判断双击/拖拽/冷却；
 *   · 扳手/菜单窗（menu.js）算 8 个图标的弧位、收起条件；
 *   · 主进程（main.js）算扳手/菜单窗位置；
 *   · Node 测试（scripts/test-pet-menu.mjs）直接 require。
 *
 * 这里不放 DOM/Electron/网络；改阈值先看 _work/plans/P66-PLAN.md §5.5。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PetMenuCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = 2;
  /** 双击判定：400ms 内两次、累计位移 <6px；触发后 700ms 冷却，避免连点重复弹。 */
  const DOUBLE_MS = 400;
  const MAX_MOVE_PX = 6;
  const ACTIVATION_COOLDOWN_MS = 700;
  /**
   * P68-S2：右键双击 = 开/关菜单。菜单刚开 300ms 内的“再切一次”当手抖忽略
   * （开→关立刻来回闪）。比 ACTIVATION_COOLDOWN_MS 还短，正常想关时早就过了。
   */
  const MENU_TOGGLE_DEBOUNCE_MS = 300;
  /** P67-S2：鼠标开菜单的方式。默认右键连点两下；`double`/`both` 是 P66 旧“左双击”兼容。 */
  const ACTIVATIONS = Object.freeze(['right-double', 'double', 'hotkey', 'both']);
  const DEFAULT_ACTIVATION = 'right-double';
  /** 扳手/菜单的自动收起时间。 */
  const MENU_AUTO_CLOSE_MS = 5000;
  const WRENCH_AUTO_CLOSE_MS = 8000;
  /** 悬停多久出小字提示（可关）。 */
  const TOOLTIP_DELAY_MS = 800;
  const HOTKEY = 'Control+Alt+M';

  /** 8 个纯图标（顺序就是环上的顺序，从左上到右上）。 */
  const ICONS = Object.freeze([
    Object.freeze({ id: 'settings', label: '设置', icon: 'gear', action: 'settings' }),
    Object.freeze({ id: 'camera', label: '拍照', icon: 'camera', action: 'camera' }),
    Object.freeze({ id: 'screen', label: '看屏', icon: 'eye', action: 'screen' }),
    Object.freeze({ id: 'talk', label: '说话', icon: 'keyboard', action: 'talk' }),
    Object.freeze({ id: 'outfit', label: '换装', icon: 'hanger', action: 'outfit' }),
    Object.freeze({ id: 'focus', label: '专注', icon: 'moon', action: 'focus' }),
    Object.freeze({ id: 'hide', label: '隐藏', icon: 'eye-off', action: 'hide' }),
    Object.freeze({ id: 'quit', label: '退出', icon: 'power', action: 'quit' }),
  ]);
  /**
   * P71-S8：第 9 个入口「电脑权限」已启用（DSH 自带自动电脑操作 / CUA）。
   * id 保持 `cursor` 兼容旧菜单/页面；点它由主进程向宿主申请租约（默认 15 分钟；连续 2 分钟无电脑动作自动收回）。
 * 授权期间：再点一次菜单里的「电脑权限」图标 = 立即收回并中止当前电脑任务；右键不再自动收回（右键双击照常开/关菜单、右键单击照常普通反应）。
   */
  const MOUSE_PERMISSION = Object.freeze({
    id: 'cursor',
    label: '电脑权限',
    icon: 'cursor',
    action: 'permission',
    enabled: true,
    hint: '点我授权电脑操作（DSH 自带自动电脑操作）；默认 15 分钟，连续 2 分钟无电脑动作自动收回；已授权时再点一次=立即收回并中止任务（右键不会自动收回）。',
  });

  /** 8 个 44px 圆钮沿她上方 200° 弧对称排开。 */
  const ARC = Object.freeze({
    startDeg: 170,
    endDeg: 370,
    spanDeg: 200,
    radius: 120,
    buttonSize: 44,
  });

  const round = (value) => Math.round(Number(value) || 0);
  const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0));

  /**
   * 弧上 8 个按钮的左上角坐标（相对菜单窗）。
   * angle 用屏幕坐标：0°=右、90°=下、270°=上；170°→370° 经过顶部（270°）。
   */
  function arcLayout(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const count = Math.max(1, Math.round(Number(opts.count) || ICONS.length));
    const radius = Math.max(30, Number(opts.radius) || ARC.radius);
    const size = Math.max(24, Number(opts.size) || ARC.buttonSize);
    const anchorX = Number(opts.anchorX) || 0;
    const anchorY = Number(opts.anchorY) || 0;
    const startDeg = Number.isFinite(Number(opts.startDeg)) ? Number(opts.startDeg) : ARC.startDeg;
    const endDeg = Number.isFinite(Number(opts.endDeg)) ? Number(opts.endDeg) : ARC.endDeg;
    const points = [];
    for (let index = 0; index < count; index += 1) {
      const t = count === 1 ? 0.5 : index / (count - 1);
      const deg = startDeg + (endDeg - startDeg) * t;
      const rad = (deg * Math.PI) / 180;
      points.push({
        index,
        deg: Math.round(deg * 10) / 10,
        left: round(anchorX + Math.cos(rad) * radius - size / 2),
        top: round(anchorY + Math.sin(rad) * radius - size / 2),
      });
    }
    return points;
  }

  /**
   * 扳手窗位置：她头顶上方 24px（以内容区顶部 12px 为头顶），居中；上方放不下就贴工作区顶部。
   * @param {{character:{x:number,y:number,width:number,height:number},workArea:{x:number,y:number,width:number,height:number},size?:number,gap?:number,headOffset?:number}} input
   */
  function wrenchPlacement(input) {
    const src = input && typeof input === 'object' ? input : {};
    const character = src.character && typeof src.character === 'object' ? src.character : {};
    const work = src.workArea && typeof src.workArea === 'object' ? src.workArea : { x: 0, y: 0, width: 1440, height: 900 };
    const size = Math.max(24, Number(src.size) || 48);
    const gap = Math.max(0, Number.isFinite(Number(src.gap)) ? Number(src.gap) : 24);
    const headOffset = Math.max(0, Number.isFinite(Number(src.headOffset)) ? Number(src.headOffset) : 12);
    const headTop = Number(character.y || 0) + headOffset;
    const centerX = Number(character.x || 0) + Number(character.width || 0) / 2;
    const wantY = headTop - gap - size;
    let y = wantY;
    let flipped = false;
    if (y < work.y) {
      // 她在屏幕最上面：扳手贴工作区顶；实在没空间就落到头旁边。
      y = clamp(work.y, work.y, Math.max(work.y, work.y + work.height - size));
      if (y + size > headTop) {
        y = clamp(headTop - size / 2, work.y, Math.max(work.y, work.y + work.height - size));
        flipped = true;
      }
    }
    const x = clamp(Math.round(centerX - size / 2), work.x, Math.max(work.x, work.x + work.width - size));
    return { x, y: round(y), size, flipped, headTop };
  }

  /**
   * 菜单窗位置与锚点。正常在她上方展开（底部压住她顶部 80px）；
   * 她贴屏幕顶时改成在她下方展开，弧也翻到下面，保证不出屏。
   */
  function menuPlacement(input) {
    const src = input && typeof input === 'object' ? input : {};
    const character = src.character && typeof src.character === 'object' ? src.character : {};
    const work = src.workArea && typeof src.workArea === 'object' ? src.workArea : { x: 0, y: 0, width: 1440, height: 900 };
    const width = Math.max(200, Math.round(Number(src.width) || 360));
    const height = Math.max(200, Math.round(Number(src.height) || 480));
    const overlap = Math.max(0, Number.isFinite(Number(src.overlap)) ? Number(src.overlap) : 80);
    const charX = Number(character.x || 0);
    const charY = Number(character.y || 0);
    const charW = Number(character.width || 0);
    const charH = Number(character.height || 0);
    const roomAbove = charY - work.y;
    const arcAbove = roomAbove >= 240;
    const x = clamp(Math.round(charX + charW / 2 - width / 2), work.x, Math.max(work.x, work.x + work.width - width));
    let y;
    let anchorY;
    if (arcAbove) {
      y = clamp(Math.round(charY - (height - overlap)), work.y, Math.max(work.y, work.y + work.height - height));
      anchorY = round(charY - y);
    } else {
      // 翻到下方：菜单窗底边贴工作区底，锚点在她头下方一点。
      y = clamp(Math.round(charY + charH - overlap), work.y, Math.max(work.y, work.y + work.height - height));
      anchorY = round(charY - y);
      if (anchorY < 40) anchorY = 40;
    }
    const anchorX = clamp(round(charX + charW / 2 - x), 60, width - 60);
    return {
      x, y, width, height, anchorX, anchorY, arcAbove,
      startDeg: arcAbove ? ARC.startDeg : 10,
      endDeg: arcAbove ? ARC.endDeg : 210,
    };
  }

  /**
   * 鼠标激活方式状态机（P67-S2 起默认 right-double）。
   *
   * 输入（character.js 每次 mouseup 调一次 click()）：
   *   click({at, movePx, button=0, ctrl}) → {action:'none'|'wrench'|'menu', reason, at}
   *   tick({at, leaseActive})            → 右键单击 400ms 判定到期后：
   *                                        {action:'right-reaction'|'none'}（R-FLASHALIVE：右键不再产生 revoke）
   *
   * 规则：
   *   · right-double（默认）：右键 400ms 内两下/位移 <6px → 直接开菜单；左双击=反应（这里返回 none+reason:'double'）
   *   · double（旧）：左双击 → 扳手（再点扳手开菜单）；右键双击同样开菜单
   *   · both：左双击扳手 + 右键双击菜单
   *   · hotkey：鼠标不开菜单（左右双击都返回 none/activation-off，由手势层转成反应）
   *   · Ctrl+单击始终直接开菜单（保留 P66 行为）
   *   · 右键单击先挂起 400ms：没有第二下 → 始终按普通反应处理（授权期间也不撤销权限；leaseActive 入参仅兼容保留、不再影响判定）
   */
  function createActivationGate(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const activation = ACTIVATIONS.includes(String(opts.activation)) ? String(opts.activation) : DEFAULT_ACTIVATION;
    const doubleMs = Math.max(120, Number(opts.doubleMs) || DOUBLE_MS);
    const maxMovePx = Math.max(1, Number(opts.maxMovePx) || MAX_MOVE_PX);
    const cooldownMs = Math.max(0, Number.isFinite(Number(opts.cooldownMs)) ? Number(opts.cooldownMs) : ACTIVATION_COOLDOWN_MS);
    const mouseMenuEnabled = activation !== 'hotkey';
    let firstLeftAt = 0;
    let firstRightAt = 0;
    let pendingRightAt = 0;
    let lastActivatedAt = -Infinity;

    const inCooldown = (at) => at - lastActivatedAt < cooldownMs;
    const activate = (at, result) => {
      lastActivatedAt = at;
      return result;
    };
    const clearRight = () => { firstRightAt = 0; pendingRightAt = 0; };

    return {
      activation,
      click(input) {
        const src = input && typeof input === 'object' ? input : {};
        const at = Number.isFinite(Number(src.at)) ? Number(src.at) : 0;
        const movePx = Math.max(0, Number(src.movePx) || 0);
        const button = Number(src.button) === 2 ? 2 : 0;
        if (src.ctrl === true) {
          firstLeftAt = 0;
          clearRight();
          if (inCooldown(at)) return { action: 'none', reason: 'cooldown', at };
          return activate(at, { action: 'menu', reason: 'ctrl', at });
        }
        if (movePx >= maxMovePx) {
          if (button === 0) firstLeftAt = 0;
          else clearRight();
          return { action: 'none', reason: 'drag', at };
        }

        if (button === 2) {
          if (firstRightAt > 0 && at - firstRightAt <= doubleMs) {
            clearRight();
            // R-FLASHALIVE · C：右键双击始终只开/关菜单（授权期间也照常）；撤销只走菜单「电脑权限」图标/托盘/页面。
            if (!mouseMenuEnabled) return { action: 'none', reason: 'activation-off', at };
            if (inCooldown(at)) return { action: 'none', reason: 'cooldown', at };
            return activate(at, { action: 'menu', reason: 'right-double', at });
          }
          firstRightAt = at;
          pendingRightAt = at;
          return { action: 'none', reason: 'right-pending', at };
        }

        if (firstLeftAt > 0 && at - firstLeftAt <= doubleMs) {
          firstLeftAt = 0;
          if (activation === 'double' || activation === 'both') {
            if (inCooldown(at)) return { action: 'none', reason: 'cooldown', at };
            return activate(at, { action: 'wrench', reason: 'double', at });
          }
          return { action: 'none', reason: 'double', at };
        }
        firstLeftAt = at;
        return { action: 'none', reason: 'single', at };
      },
      /** 右键单击延迟判定：到 400ms 没有第二下才落地。 */
      tick(input) {
        const src = input && typeof input === 'object' ? input : {};
        const at = Number.isFinite(Number(src.at)) ? Number(src.at) : 0;
        if (!pendingRightAt) return { action: 'none', reason: 'idle', at };
        if (at - pendingRightAt < doubleMs) return { action: 'none', reason: 'right-pending', at };
        clearRight();
        // R-FLASHALIVE · C：右键单击始终是普通反应，不再因为电脑权限已授权而自动收回/中止任务。
        return { action: 'right-reaction', reason: 'right-single', at };
      },
      reset() { firstLeftAt = 0; clearRight(); },
      state() { return { activation, firstLeftAt, firstRightAt, pendingRightAt, lastActivatedAt, mouseMenuEnabled }; },
    };
  }

  /**
   * P68-S2 R3：右键双击的 **开关** 判定（纯逻辑，主进程用）。
   *
   * 三态：
   *   · 没开 → open（照旧展开图标环）；
   *   · 开着且在图标环 → close（同一手势再点一下收起来）；
   *   · 开着但在设置/退出/说明页 → back（先回图标环，不直接收，避免读面板时误关）。
   * 菜单刚开 300ms 内的第二次 toggle 返回 ignore（防手抖开→关）。
   *
   * @param {{menuOpen?:boolean, view?:string, openedAt?:number, now?:number, debounceMs?:number}} input
   * @returns {{action:'open'|'close'|'back'|'ignore', reason:string, at:number}}
   */
  function menuTogglePlan(input) {
    const src = input && typeof input === 'object' ? input : {};
    const now = Number.isFinite(Number(src.now)) ? Number(src.now) : 0;
    const open = src.menuOpen === true;
    const view = ['ring', 'settings', 'quit', 'help'].includes(String(src.view)) ? String(src.view) : 'ring';
    if (!open) return { action: 'open', reason: 'closed', at: now };
    const openedAt = Number(src.openedAt) || 0;
    const debounce = Math.max(0, Number.isFinite(Number(src.debounceMs)) ? Number(src.debounceMs) : MENU_TOGGLE_DEBOUNCE_MS);
    if (openedAt > 0 && now >= openedAt && now - openedAt < debounce) {
      return { action: 'ignore', reason: 'recent-open', at: now };
    }
    if (view !== 'ring') return { action: 'back', reason: 'view', at: now };
    return { action: 'close', reason: 'toggle', at: now };
  }

  /**
   * P68-S2 R3：菜单窗自己的「右键双击关闭」判定（纯逻辑，menu.js 用）。
   * 两次右键在 DOUBLE_MS 内、两次落点相距 < MAX_MOVE_PX、每一下按下到抬起也没拖动；
   * 只在图标环页生效——设置/退出/说明页不误关（Esc/关闭按钮照旧）。
   * 菜单刚开 300ms 内的右键双击也忽略（和 menuTogglePlan 同一道去抖，防开→关手抖）。
   *
   * @param {{view?:string, at?:number, lastAt?:number, openedAt?:number, x?:number, y?:number,
   *   lastX?:number, lastY?:number, movePx?:number, dragMoved?:boolean, debounceMs?:number}} input
   * @returns {{close:boolean, reason:string, at:number}}
   */
  function menuRightDoubleClose(input) {
    const src = input && typeof input === 'object' ? input : {};
    const at = Number(src.at) || 0;
    const lastAt = Number(src.lastAt) || 0;
    const view = ['ring', 'settings', 'quit', 'help'].includes(String(src.view)) ? String(src.view) : 'ring';
    if (src.dragMoved === true) return { close: false, reason: 'drag', at };
    if (Math.max(0, Number(src.movePx) || 0) >= MAX_MOVE_PX) return { close: false, reason: 'drag', at };
    if (view !== 'ring') return { close: false, reason: 'view', at };
    const openedAt = Number(src.openedAt) || 0;
    const debounce = Math.max(0, Number.isFinite(Number(src.debounceMs)) ? Number(src.debounceMs) : MENU_TOGGLE_DEBOUNCE_MS);
    if (openedAt > 0 && at >= openedAt && at - openedAt < debounce) {
      return { close: false, reason: 'recent-open', at };
    }
    if (!lastAt || lastAt <= 0) return { close: false, reason: 'first', at };
    const gap = at - lastAt;
    if (gap <= 0) return { close: false, reason: 'order', at };
    if (gap > DOUBLE_MS) return { close: false, reason: 'gap', at };
    const dx = (Number(src.x) || 0) - (Number(src.lastX) || 0);
    const dy = (Number(src.y) || 0) - (Number(src.lastY) || 0);
    if (Math.hypot(dx, dy) >= MAX_MOVE_PX) return { close: false, reason: 'moved', at };
    return { close: true, reason: 'right-double', at };
  }

  /** 菜单 5s 无操作自动收；设置/确认/说明页不自动收（有按钮要读）。 */
  function menuShouldAutoClose(input) {
    const src = input && typeof input === 'object' ? input : {};
    const view = String(src.view || 'ring');
    if (view !== 'ring') return false;
    const now = Number(src.now) || 0;
    const last = Math.max(Number(src.openedAt) || 0, Number(src.touchedAt) || 0);
    if (!last) return false;
    const timeout = Math.max(500, Number(src.timeoutMs) || MENU_AUTO_CLOSE_MS);
    return now - last >= timeout;
  }

  function wrenchShouldAutoClose(input) {
    const src = input && typeof input === 'object' ? input : {};
    const now = Number(src.now) || 0;
    const shownAt = Number(src.shownAt) || 0;
    if (!shownAt) return false;
    const timeout = Math.max(500, Number(src.timeoutMs) || WRENCH_AUTO_CLOSE_MS);
    return now - shownAt >= timeout;
  }

  function iconById(id) {
    const key = String(id || '');
    return ICONS.find((item) => item.id === key) || null;
  }

  function iconAction(id) {
    const found = iconById(id);
    if (found) return found.action;
    if (keyIsMousePermission(id)) return MOUSE_PERMISSION.action;
    return '';
  }

  function keyIsMousePermission(id) {
    return String(id || '') === MOUSE_PERMISSION.id;
  }

  /** 输入气泡：≤1200 字（按 Unicode 码点算，emoji 算 1 个），空白不发。 */
  function validateChatInput(text, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const max = Math.max(20, Math.round(Number(opts.max) || 1200));
    const raw = String(text == null ? '' : text);
    const trimmed = raw.replace(/\r\n/g, '\n').trim();
    const length = Array.from(trimmed).length;
    if (!length) {
      return { ok: false, code: 'PET_CHAT_EMPTY', error: '说点什么吧', hint: 'Enter 发送，Shift+Enter 换行', length: 0, text: '' };
    }
    if (length > max) {
      return {
        ok: false, code: 'PET_CHAT_TOO_LONG',
        error: `最多 ${max} 个字，现在 ${length} 个`,
        hint: '删掉一些再发；她一次读不了太长',
        length, max, text: trimmed.slice(0, max),
      };
    }
    return { ok: true, text: trimmed, length, max };
  }

  /** 宿主错误 → 气泡可读 code。 */
  function chatErrorCode(resultOrMessage) {
    if (resultOrMessage && typeof resultOrMessage === 'object' && resultOrMessage.code) {
      return String(resultOrMessage.code).slice(0, 40);
    }
    const message = resultOrMessage && typeof resultOrMessage === 'object'
      ? String(resultOrMessage.error || resultOrMessage.message || '')
      : String(resultOrMessage || '');
    if (/额度|token\s*额度|上限/.test(message)) return 'PET_CHAT_BUDGET';
    if (/最多.*次|歇一下|明天再来|太频繁/.test(message)) return 'PET_RATE_LIMIT';
    if (/关闭|停用/.test(message)) return 'PET_CHAT_DISABLED';
    if (/没就绪|未就绪|模型服务/.test(message)) return 'PET_LLM_NOT_READY';
    if (/没说话|返回空/.test(message)) return 'PET_CHAT_EMPTY_REPLY';
    if (/超时|timeout/i.test(message)) return 'PET_CHAT_TIMEOUT';
    if (/连不上|offline|fetch|宿主/i.test(message)) return 'PET_HOST_OFFLINE';
    return 'PET_CHAT_FAILED';
  }

  /** 气泡只显示文字：去控制符、压缩空行、限长。 */
  function cleanBubbleText(text, max) {
    const limit = Math.max(20, Math.round(Number(max) || 600));
    const out = String(text == null ? '' : text)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const chars = Array.from(out);
    if (chars.length <= limit) return out;
    return `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`;
  }

  /** 聊天气泡历史：内存里只留最近 20 条。 */
  function trimChatHistory(list, max) {
    const limit = Math.max(1, Math.round(Number(max) || 20));
    const rows = Array.isArray(list) ? list.filter((item) => item && typeof item === 'object') : [];
    return rows.slice(-limit);
  }

  /** 宿主返回的聊天结果 → 只给气泡安全字段（不含 system/记忆/用量）。 */
  function publicChatResult(result) {
    const src = result && typeof result === 'object' ? result : {};
    if (src.ok === true) {
      const reply = src.reply && typeof src.reply === 'object' ? src.reply : {};
      return {
        ok: true,
        text: cleanBubbleText(reply.text || '', 600),
        messageId: String(reply.id || ''),
        latencyMs: Math.max(0, Number(src.latencyMs) || 0),
        ...(src.local === true || reply.local === true ? { local: true } : {}),
        ...(src.degraded ? { degraded: String(src.degraded).slice(0, 16) } : {}),
      };
    }
    const error = String(src.error || '她这次没说话').slice(0, 200);
    return {
      ok: false,
      code: chatErrorCode(src),
      error,
      hint: String(src.hint || '').slice(0, 160),
    };
  }

  /** 桌宠包 id：只允许字母数字/_-，防目录穿越。 */
  function sanitizeModelId(id) {
    return String(id == null ? '' : id).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
  }

  /**
   * 桌宠包 manifest 校验（S5 只做架子：manifest 可导入/导出；
   * 素材仍随文件夹放，S7 做完整 zip 打包）。
   */
  function validatePackManifest(input) {
    const src = input && typeof input === 'object' ? input : {};
    const rawId = String(src.id == null ? '' : src.id).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(rawId)) {
      return { ok: false, code: 'PET_PACK_BAD_ID', error: '桌宠包 id 不合法', hint: '只能用字母、数字、_、-（≤32 字符，不能带目录）' };
    }
    const id = sanitizeModelId(rawId);
    if (!id || id !== rawId.toLowerCase()) {
      return { ok: false, code: 'PET_PACK_BAD_ID', error: '桌宠包 id 不合法', hint: '只能用字母、数字、_、-（≤32 字符，不能带目录）' };
    }
    const name = String(src.name || '').trim().slice(0, 60);
    if (!name) return { ok: false, code: 'PET_PACK_BAD_NAME', error: '桌宠包缺少名称', hint: 'manifest.name 写一个 60 字以内的名字' };
    const schema = Number(src.schema);
    if (schema !== 1) return { ok: false, code: 'PET_PACK_BAD_SCHEMA', error: '只支持 schema: 1', hint: 'P66 的桌宠包 manifest 版本是 1' };
    const backend = String(src.backend || 'sprite');
    if (!['mesh', 'live2d', 'sprite', 'placeholder'].includes(backend)) {
      return { ok: false, code: 'PET_PACK_BAD_BACKEND', error: `不支持的后端：${backend.slice(0, 20)}`, hint: 'mesh / live2d / sprite / placeholder' };
    }
    return {
      ok: true,
      manifest: {
        schema: 1,
        id,
        name,
        backend,
        version: String(src.version || '').slice(0, 20),
        license: src.license && typeof src.license === 'object' ? src.license : undefined,
      },
    };
  }

  /** 工作台保存：motions/lines 只收 JSON 对象，限 256KB，字段名不在这里管（S7 细化）。 */
  function validateWorkbenchDoc(kind, value, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const maxBytes = Math.max(1024, Number(opts.maxBytes) || 256 * 1024);
    if (!['motions', 'lines'].includes(String(kind))) {
      return { ok: false, code: 'PET_WORKBENCH_KIND', error: '未知工作台文件', hint: 'motions / lines' };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, code: 'PET_WORKBENCH_BAD_DOC', error: '内容必须是 JSON 对象', hint: '例如 {"click":"click"} 或 {"idle":["…"]}' };
    }
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (bytes > maxBytes) {
      return { ok: false, code: 'PET_WORKBENCH_TOO_BIG', error: `文件超过 ${Math.round(maxBytes / 1024)}KB`, hint: '拆小一点；S7 再做编辑器' };
    }
    return { ok: true, bytes };
  }

  const WORKBENCH_SECTIONS = Object.freeze([
    Object.freeze({ id: 'model', label: '形象', hint: '模型/皮肤状态；换装留 S7' }),
    Object.freeze({ id: 'motions', label: '动作映射', hint: '状态→动作；S5 只读/试播' }),
    Object.freeze({ id: 'lines', label: '台词', hint: '每状态台词；S5 只读' }),
    Object.freeze({ id: 'eyes', label: '眼睛', hint: 'S4 卡已接在本页' }),
    Object.freeze({ id: 'diagnostics', label: '诊断', hint: '后端/FPS/内存/最近事件' }),
    Object.freeze({ id: 'packs', label: '桌宠包', hint: '导入/导出 manifest，装到 data/pet/models/<id>/' }),
  ]);

  return {
    VERSION,
    DOUBLE_MS,
    MAX_MOVE_PX,
    ACTIVATION_COOLDOWN_MS,
    MENU_TOGGLE_DEBOUNCE_MS,
    ACTIVATIONS,
    DEFAULT_ACTIVATION,
    MENU_AUTO_CLOSE_MS,
    WRENCH_AUTO_CLOSE_MS,
    TOOLTIP_DELAY_MS,
    HOTKEY,
    ICONS,
    MOUSE_PERMISSION,
    ARC,
    WORKBENCH_SECTIONS,
    arcLayout,
    wrenchPlacement,
    menuPlacement,
    createActivationGate,
    menuTogglePlan,
    menuRightDoubleClose,
    menuShouldAutoClose,
    wrenchShouldAutoClose,
    iconById,
    iconAction,
    validateChatInput,
    chatErrorCode,
    cleanBubbleText,
    trimChatHistory,
    publicChatResult,
    sanitizeModelId,
    validatePackManifest,
    validateWorkbenchDoc,
  };
});
