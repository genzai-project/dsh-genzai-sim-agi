/**
 * 桌宠功能键 renderer（P66-S5）
 *
 * menu.html 同时服务两个小窗：
 *   · ?view=wrench → 只显示一个扳手圆钮（双击她后出现）；
 *   · 默认 → 8 个纯图标圆钮沿 200° 弧 + 设置小面板/退出确认/鼠标权限说明。
 *
 * 菜单窗默认 focusable:false；所有动作/设置都经 preload 的窄 IPC 回主进程，
 * renderer 不拿 token、不直连宿主。
 */
(() => {
  'use strict';

  const api = window.pet || null;
  const core = window.PetMenuCore || null;
  if (!api || !core) {
    console.error('桌宠功能键缺少 preload 或 menu-core');
    return;
  }

  const WRENCH_MODE = new URLSearchParams(location.search).get('view') === 'wrench';
  /** P67-S2：菜单里的激活方式（与页面/菜单状态机同一组值）。 */
  const ACTIVATION_OPTIONS = [
    ['right-double', '右键连点两下（默认）'],
    ['double', '双击她（旧：左双击开扳手）'],
    ['hotkey', '只用 Ctrl+Alt+M'],
    ['both', '双击 + 右键双 + 快捷键'],
  ];
  /** P77-FIX2：形态选择的固定词（与电脑端「桌宠」页同一套 auto/pro/flash 与 ta 文案）。 */
  const FORM_MODE_OPTIONS = [
    ['auto', '自动（安静 pro · 复杂动作 flash）'],
    ['pro', '只用 pro'],
    ['flash', '只用 flash'],
  ];
  const FORM_FLASH_REASONS = {
    missing: '没装 flash 素材',
    'bad-skin': 'flash 皮肤文件有问题',
    'load-failed': 'flash 加载失败',
    'motion-unavailable': '动作图没起来',
    'motion-no-flash': '动作图没有 flash 能力',
    'pack-missing': '缺 flash 帧包',
    'flash-only-skin': '这套皮肤只有 flash 身体',
  };
  function formFlashReasonText(reason) {
    return FORM_FLASH_REASONS[String(reason || '')] || 'flash 不可用';
  }
  // P68-S3 R6：9 个图标同一套细线（1.5px 由 menu.css 给、round 线头/线角）。
  // 24×24 网格、视觉重量统一（外接 3–21）、能用圆的地方不用尖角。
  // 换装=衣架、相机=圆角机身+镜头、看屏=眼睛、说话=键盘、专注=月亮、
  // 隐藏=划掉的眼、退出=电源、设置=8 齿齿轮、电脑权限=鼠标指针。
  const ICON_PATHS = {
    gear: '<path d="M21.28 10.53 21.28 13.47 18.63 13.9 18.03 15.35 19.6 17.53 17.53 19.6 15.35 18.03 13.9 18.63 13.47 21.28 10.53 21.28 10.1 18.63 8.65 18.03 6.47 19.6 4.4 17.53 5.97 15.35 5.37 13.9 2.72 13.47 2.72 10.53 5.37 10.1 5.97 8.65 4.4 6.47 6.47 4.4 8.65 5.97 10.1 5.37 10.53 2.72 13.47 2.72 13.9 5.37 15.35 5.97 17.53 4.4 19.6 6.47 18.03 8.65 18.63 10.1 Z"/><circle cx="12" cy="12" r="3.2"/>',
    camera: '<rect x="3.2" y="7.4" width="17.6" height="12.2" rx="2.8"/><path d="M8.4 7.4 9.8 5.2h4.4l1.4 2.2"/><circle cx="12" cy="13.5" r="3.4"/>',
    eye: '<path d="M2.8 12c2.1-3.6 5.3-5.4 9.2-5.4S19.1 8.4 21.2 12c-2.1 3.6-5.3 5.4-9.2 5.4S4.9 15.6 2.8 12Z"/><circle cx="12" cy="12" r="2.9"/>',
    keyboard: '<rect x="2.8" y="6.4" width="18.4" height="11.2" rx="2.6"/><path d="M6.2 10h.01M9.4 10h.01M12.6 10h.01M15.8 10h.01M18.2 10h.01M6.8 13.4h.01M9.8 13.4h.01M12.8 13.4h.01M15.8 13.4h.01M17.4 13.4h.01M7.4 16.2h9.2"/>',
    hanger: '<path d="M12 4.4a2.1 2.1 0 0 1 2.1 2.1c0 1.1-.9 1.7-2.1 2.4"/><path d="M4.3 18c0-2.7 2.6-4.3 7.7-7.6 5.1 3.3 7.7 4.9 7.7 7.6H4.3Z"/>',
    moon: '<path d="M20.1 14.4A8.3 8.3 0 1 1 9.6 3.9a6.6 6.6 0 0 0 10.5 10.5Z"/>',
    'eye-off': '<path d="M3.2 3.2l17.6 17.6"/><path d="M10.2 6.2c.6-.1 1.2-.2 1.8-.2 3.9 0 7.1 1.8 9.2 5.4-.8 1.4-1.8 2.6-3 3.5M6.8 8.2C4.9 9.5 3.6 10.9 2.8 12c2.1 3.6 5.3 5.4 9.2 5.4 1.2 0 2.3-.2 3.3-.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
    power: '<path d="M12 3.6v8.2"/><path d="M7.4 6.7a7.3 7.3 0 1 0 9.2 0"/>',
    cursor: '<path d="M6.2 3.8 18.7 12l-5.5 1.4-2.8 5.5L6.2 3.8Z"/>',
    back: '<path d="M15 4.2 7 12l8 7.8"/>',
    close: '<path d="M6.2 6.2l11.6 11.6M17.8 6.2 6.2 17.8"/>',
    refresh: '<path d="M20 11.4a8 8 0 1 0-2.2 6.5"/><path d="M20 4.6v6.8h-6.8"/>',
    home: '<path d="M4 11.2 12 4.4l8 6.8v8.4H4v-8.4Z"/><path d="M9.6 19.6v-5.2h4.8v5.2"/>',
    chat: '<path d="M6.4 5.2h11.2a2 2 0 0 1 2 2v6.4a2 2 0 0 1-2 2H9.6L5.2 19v-3.4a2 2 0 0 1-1-1.8V7.2a2 2 0 0 1 2-2Z"/>',
  };

  function svg(name, size) {
    const path = ICON_PATHS[name] || ICON_PATHS.gear;
    const px = Number(size) || 22;
    return `<svg viewBox="0 0 24 24" width="${px}" height="${px}" aria-hidden="true">${path}</svg>`;
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    const src = attrs && typeof attrs === 'object' ? attrs : {};
    for (const [key, value] of Object.entries(src)) {
      if (value === undefined || value === null) continue;
      if (key === 'class') node.className = String(value);
      else if (key === 'text') node.textContent = String(value == null ? '' : value);
      else if (key === 'html') node.innerHTML = String(value);
      else if (key.startsWith('data-')) node.setAttribute(key, String(value));
      else if (key in node) node[key] = value;
      else node.setAttribute(key, String(value));
    }
    if (children) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child === null || child === undefined) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
      }
    }
    return node;
  }

  // ── 扳手窗 ──────────────────────────────────────────────────────────────
  if (WRENCH_MODE) {
    document.body.classList.add('wrench-mode');
    const wrench = document.getElementById('wrench');
    wrench.addEventListener('click', (event) => {
      event.preventDefault();
      api.wrenchOpen();
    });
    wrench.addEventListener('mousedown', (event) => event.preventDefault());
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') api.menuClose();
    });
    return;
  }

  // ── 菜单窗 ──────────────────────────────────────────────────────────────
  const ring = document.getElementById('ring');
  const panel = document.getElementById('panel');
  const toast = document.getElementById('toast');
  const tooltip = el('div', { id: 'tooltip' });
  document.body.append(tooltip);

  let payload = null;
  let settings = {};
  let focusActive = false;
  let view = 'ring';
  let open = false;
  let pendingPatch = null;
  let saveTimer = null;
  let saveSeq = 0;
  let lastActivityAt = 0;
  let tooltipTimer = null;
  let toastTimer = null;
  let statusNode = null;
  // P71-S8：电脑权限快照（主进程菜单载荷/菜单状态推送；只读）。
  let computer = null;
  let computerTicker = null;

  function computerState() {
    const src = computer && typeof computer === 'object' ? computer : {};
    const active = src.active === true;
    const expiresAt = Number(src.expiresAt) || 0;
    const remainingMs = active
      ? (expiresAt > 0 ? Math.max(0, expiresAt - Date.now()) : Math.max(0, Number(src.remainingMs) || 0))
      : 0;
    const pendingAsk = src.pendingAsk && typeof src.pendingAsk === 'object' ? src.pendingAsk : null;
    // P71-S9：电脑任务态（id/source/state/step/totalSteps/summary/code/reason；无任务=null）。
    const task = src.task && typeof src.task === 'object' ? src.task : null;
    return { active, remainingMs, pendingAsk, task, raw: src };
  }

  const TASK_STATE_TEXT = Object.freeze({
    idle: '无任务', queued: '排队中', running: '进行中', waiting_confirm: '等你确认',
    paused: '已暂停', done: '已完成', failed: '失败', interrupted: '已中断', expired: '已过期',
  });
  const TASK_ACTIVE_STATES = Object.freeze(['queued', 'running', 'waiting_confirm', 'paused']);

  /** 菜单环上的任务短提示（只状态/步数；详细在权限页）。 */
  function taskShortText(task) {
    if (!task) return '';
    const state = String(task.state || '');
    if (state === 'paused') return '任务已暂停';
    if (state === 'waiting_confirm') return '任务等你确认';
    if (state === 'queued') return '任务排队中';
    if (state === 'running') {
      const step = Number(task.step) || 0;
      const total = Number(task.totalSteps) || 0;
      return step ? `任务第 ${step} 步${total ? `/${total}` : ''}` : '任务进行中';
    }
    return '';
  }

  function formatRemaining(ms) {
    const total = Math.max(0, Math.ceil(Number(ms) / 1000));
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  function computerBadgeText() {
    const state = computerState();
    const taskText = taskShortText(state.task);
    if (!state.active) return taskText ? `电脑权限：未授权 · ${taskText}` : '电脑权限：未授权';
    return `已授权 · 剩余 ${formatRemaining(state.remainingMs)}${taskText ? ` · ${taskText}` : ''}`;
  }

  function refreshComputerPill() {
    const pill = ring.querySelector('[data-icon="cursor"]');
    const state = computerState();
    if (pill) {
      pill.classList.toggle('is-gray', !state.active);
      pill.classList.toggle('is-active', state.active);
      pill.setAttribute('aria-pressed', String(state.active));
      pill.setAttribute('aria-label', state.active ? `电脑权限（已授权 · 剩余 ${formatRemaining(state.remainingMs)}）` : '电脑权限（点我授权）');
    }
    const badge = document.getElementById('mn-lease-badge');
    if (badge) {
      badge.textContent = computerBadgeText();
      badge.classList.toggle('is-active', state.active);
    }
    const status = panel.querySelector('.mn-perm-status');
    if (status && view === 'permission') {
      const task = state.task;
      const taskText = task && task.state && task.state !== 'idle'
        ? ` · 任务：${TASK_STATE_TEXT[String(task.state)] || String(task.state)}${Number(task.step) > 0 ? ` 第 ${Number(task.step)} 步${Number(task.totalSteps) > 0 ? `/${Number(task.totalSteps)}` : ''}` : ''}`
        : '';
      status.textContent = (state.active
        ? `已授权 · 剩余 ${formatRemaining(state.remainingMs)}（连续 2 分钟无电脑动作自动收回）`
        : '未授权（点「授权」开始；默认 15 分钟）') + taskText;
    }
  }

  function setMenuOpen(next) {
    open = Boolean(next);
    document.body.classList.toggle('menu-open', open);
    if (!open) hideTooltip();
    if (open) {
      if (!computerTicker) {
        computerTicker = setInterval(() => { try { refreshComputerPill(); } catch {} }, 500);
        computerTicker.unref?.();
      }
    } else if (computerTicker) {
      clearInterval(computerTicker);
      computerTicker = null;
    }
  }

  // ── 弧位与图标 ──────────────────────────────────────────────────────────
  function renderRing() {
    ring.innerHTML = '';
    const anchor = payload && payload.anchor ? payload.anchor : { x: 180, y: 400 };
    const points = core.arcLayout({
      count: core.ICONS.length,
      radius: Number(payload?.radius) || core.ARC.radius,
      anchorX: Number(anchor.x) || 180,
      anchorY: Number(anchor.y) || 400,
      startDeg: Number(payload?.startDeg),
      endDeg: Number(payload?.endDeg),
      size: core.ARC.buttonSize,
    });
    core.ICONS.forEach((icon, index) => {
      const point = points[index] || { left: 0, top: 0 };
      // P68-S3 R6：离窗边至少 14px，圆钮投影（1+3px）不会被窗边裁成灰边。
      const BLEED = 14;
      const left = Math.max(BLEED, Math.min(360 - 48 - BLEED, point.left));
      const top = Math.max(BLEED, Math.min(480 - 48 - BLEED, point.top));
      const button = el('button', {
        class: `mn-btn${icon.id === 'focus' && focusActive ? ' is-active' : ''}`,
        type: 'button',
        'data-icon': icon.id,
        'aria-label': icon.label,
        'aria-pressed': icon.id === 'focus' ? String(focusActive) : undefined,
        style: `left:${left}px;top:${top}px`,
        html: svg(icon.icon),
      });
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        api.menuActivity();
        const result = await api.menuAction(icon.id);
        if (result && result.ok === false && result.error) showToast(result.error, 'error');
      });
      button.addEventListener('mouseenter', () => scheduleTooltip(button, `${icon.label}${icon.id === 'focus' && focusActive ? '（已开）' : ''}`));
      button.addEventListener('mouseleave', hideTooltip);
      ring.append(button);
    });

    // P71-S8：第 9 个入口「电脑权限」：点它 = 未授权则授权 / 已授权则打开权限页（续期、收回、先问确认）。
    const permission = core.MOUSE_PERMISSION;
    const pill = el('button', {
      class: 'mn-btn',
      type: 'button',
      'data-icon': permission.id,
      'aria-label': permission.label,
      style: 'left:158px;top:428px;width:44px;height:44px',
      html: svg(permission.icon),
    });
    pill.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      api.menuActivity();
      void api.menuAction(permission.id);
    });
    pill.addEventListener('mouseenter', () => {
      const st = computerState();
      scheduleTooltip(pill, st.active
        ? (st.pendingAsk && st.pendingAsk.actionKind ? `${permission.label}（${computerBadgeText()} · 点开处理待确认步骤）` : `${permission.label}（${computerBadgeText()} · 再点立即收回并中止任务）`)
        : `${permission.label}（点我授权）`);
    });
    pill.addEventListener('mouseleave', hideTooltip);
    ring.append(pill);
    // 菜单常驻显示租约倒计时（不靠悬停）。
    const badge = el('button', {
      class: 'mn-lease-badge',
      id: 'mn-lease-badge',
      type: 'button',
      text: computerBadgeText(),
      'aria-label': '电脑权限状态（点此打开权限页）',
    });
    badge.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      api.menuActivity();
      api.menuView('permission');
    });
    ring.append(badge);
    refreshComputerPill();
  }

  function scheduleTooltip(button, text) {
    if (payload && payload.tooltips === false) return;
    hideTooltip();
    tooltipTimer = setTimeout(() => {
      tooltipTimer = null;
      if (!open) return;
      tooltip.textContent = text;
      tooltip.classList.add('show');
      const rect = button.getBoundingClientRect();
      const width = Math.min(150, Math.max(60, tooltip.offsetWidth || 80));
      const left = Math.max(4, Math.min(window.innerWidth - width - 4, rect.left + rect.width / 2 - width / 2));
      const top = rect.top > 34 ? rect.top - 28 : rect.bottom + 6;
      tooltip.style.left = `${Math.round(left)}px`;
      tooltip.style.top = `${Math.round(top)}px`;
    }, core.TOOLTIP_DELAY_MS);
    tooltipTimer.unref?.();
  }

  function hideTooltip() {
    if (tooltipTimer) { clearTimeout(tooltipTimer); tooltipTimer = null; }
    tooltip.classList.remove('show');
  }

  // ── 设置面板 ────────────────────────────────────────────────────────────
  function currentSettings() {
    return settings && typeof settings === 'object' ? settings : {};
  }

  function nested(key, fallback) {
    const value = currentSettings()[key];
    return value && typeof value === 'object' ? value : { ...fallback };
  }

  function status(text, tone) {
    if (!statusNode) return;
    statusNode.textContent = String(text || '');
    statusNode.className = `mn-status${tone ? ` ${tone}` : ''}`;
  }

  function queueSave(patch, immediate) {
    if (!patch || typeof patch !== 'object') return;
    pendingPatch = { ...(pendingPatch || {}), ...patch };
    saveSeq += 1;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (immediate) { void flushSave(); return; }
    saveTimer = setTimeout(() => { saveTimer = null; void flushSave(); }, 380);
    saveTimer.unref?.();
  }

  async function flushSave() {
    const patch = pendingPatch;
    pendingPatch = null;
    if (!patch) return;
    const seq = saveSeq;
    status('保存中…');
    const result = await api.menuSaveSettings(patch);
    if (seq !== saveSeq) return;
    if (result && result.ok) {
      if (result.settings) settings = result.settings;
      status('已保存', 'ok');
    } else {
      status(`${result?.error || '保存失败'}${result?.hint ? `；${result.hint}` : ''}`, 'bad');
    }
  }

  function rangeRow(label, key, options) {
    const cfg = options || {};
    const min = Number(cfg.min);
    const max = Number(cfg.max);
    const step = Number(cfg.step) || 1;
    const from = typeof cfg.from === 'function' ? cfg.from : () => Number(currentSettings()[key]);
    const current = Math.max(min, Math.min(max, Number(from()) || min));
    const output = el('output', { text: cfg.format ? cfg.format(current) : String(current) });
    const input = el('input', {
      type: 'range', min: String(min), max: String(max), step: String(step), value: String(current),
      'aria-label': label,
    });
    input.addEventListener('input', () => {
      const value = Number(input.value);
      output.textContent = cfg.format ? cfg.format(value) : String(value);
      queueSave(cfg.patch(value));
    });
    input.addEventListener('change', () => { void flushSave(); });
    input.addEventListener('pointerdown', () => api.menuActivity());
    return el('div', { class: 'mn-row' }, [
      el('span', { text: label }),
      el('div', { class: 'mn-field' }, [input, output]),
    ]);
  }

  function checkRow(label, checked, onChange, hint) {
    const input = el('input', { type: 'checkbox', checked: Boolean(checked), 'aria-label': label });
    input.addEventListener('change', () => {
      api.menuActivity();
      onChange(input.checked);
    });
    const field = el('div', { class: 'mn-field' }, [input, el('span', { text: hint || '' })]);
    return el('div', { class: 'mn-row' }, [el('span', { text: label }), field]);
  }

  /** 下拉行：样式走 menu.css 的 .mn-select（白底奶蓝，不写内联深色）。 */
  function selectRow(label, value, options, onChange) {
    const select = el('select', { className: 'mn-select', 'aria-label': label });
    for (const [id, text] of options) {
      const option = el('option', { value: id, text });
      if (id === value) option.selected = true;
      select.append(option);
    }
    select.addEventListener('change', () => { api.menuActivity(); onChange(select.value); });
    return el('div', { class: 'mn-row' }, [el('span', { text: label }), el('div', { class: 'mn-field' }, [select])]);
  }

  function timeRow() {
    const quiet = nested('quiet', { enabled: true, from: '23:00', to: '08:00' });
    const from = el('input', { type: 'time', value: quiet.from || '23:00', 'aria-label': '安静开始' });
    const to = el('input', { type: 'time', value: quiet.to || '08:00', 'aria-label': '安静结束' });
    const save = () => {
      api.menuActivity();
      queueSave({ quiet: { enabled: quiet.enabled !== false, from: from.value || '23:00', to: to.value || '08:00' } }, true);
    };
    from.addEventListener('change', save);
    to.addEventListener('change', save);
    return el('div', { class: 'mn-row' }, [
      el('span', { text: '安静时间' }),
      el('div', { class: 'mn-field' }, [from, el('span', { text: '—' }), to]),
    ]);
  }

  function renderSettings() {
    panel.hidden = false;
    panel.innerHTML = '';
    const s = currentSettings();
    const quiet = nested('quiet', { enabled: true, from: '23:00', to: '08:00' });
    const talk = nested('talk', { proactive: true, perHour: 3, maxChars: 120, localFallback: true });
    const autonomy = nested('autonomy', {
      enabled: true, morningGreeting: true, desktopSensing: true, sitReminder: true,
      drinkReminder: true, eyeReminder: true, lateNightReminder: true, rememberMoments: true, innerMood: true,
      curious: true, life: true,
    });
    const companion = nested('companion', {
      drinkAfterMinutes: 90, eyeAfterMinutes: 60, careRepeatMinutes: 60, lateNightBeforeMinutes: 60,
      rememberIdleMinutes: 120, rememberMinGapMinutes: 180, rememberMaxPerDay: 2,
      moodMinGapMinutes: 10, moodRetryMinutes: 30,
    });
    const curiosity = nested('curiosity', {
      observeMinutes: 8, cooldownMinutes: 40, maxMinutes: 1, pretendSleepSeconds: 12,
    });
    const life = nested('life', {
      idleTriggerSeconds: 60, minGapMinutes: 20, awayMinGapMinutes: 45,
      perHour: 2, awayPerHour: 1, maxPerDay: 6, quietAfterMinutes: 10, returnTtlMinutes: 15,
    });
    const interaction = nested('interaction', {
      gaze: true, proximity: true, startle: true, approach: true,
      reactions: { pat: true, poke: true, tickle: true, tail: true, hold: true, dizzy: true },
    });
    const reactions = interaction.reactions && typeof interaction.reactions === 'object' ? interaction.reactions : {};
    const reactionKeys = ['pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy'];
    const allReactionsOn = reactionKeys.every((key) => reactions[key] !== false);
    const activation = String(s.menu?.activation || core.DEFAULT_ACTIVATION || 'right-double');
    const eyes = nested('eyes', { keepShots: false, mask: {} });
    const model = payload && payload.model ? payload.model : { name: 'Q 版大肥鱼', backend: 'frame' };

    statusNode = el('div', { class: 'mn-status', text: '' });
    const body = el('div', { class: 'mn-body' });
    // P71-S5 R19：pro / flash / 小鲸鱼 三个形态各自大小（30%–300%，5% 步进；超出屏幕由主进程按所在屏自动限高）。
    const formSizesNow = () => {
      const raw = currentSettings().formSizes && typeof currentSettings().formSizes === 'object' ? currentSettings().formSizes : {};
      return {
        pro: Number(raw.pro) > 0 ? Number(raw.pro) : (Number(currentSettings().scale) > 0 ? Number(currentSettings().scale) : 0.9),
        flash: Number(raw.flash) > 0 ? Number(raw.flash) : 1,
        whale: Number(raw.whale) > 0 ? Number(raw.whale) : 1,
      };
    };
    const formSizeRow = (formKey, label) => rangeRow(label, `formSize:${formKey}`, {
      min: 30, max: 300, step: 5,
      from: () => Math.round(formSizesNow()[formKey] * 100),
      format: (value) => `${value}%`,
      patch: (value) => ({ formSizes: { ...formSizesNow(), [formKey]: Number(value) / 100 } }),
    });
    const activeForm = payload && payload.form && typeof payload.form === 'object' ? payload.form : {};
    const formName = { pro: 'pro（少女版）', flash: 'flash（Q 版）', whale: '小鲸鱼' }[String(activeForm.form || '')] || String(activeForm.form || 'pro');
    const formModeNow = ['auto', 'pro', 'flash'].includes(String(activeForm.formMode || s.formMode))
      ? String(activeForm.formMode || s.formMode)
      : 'auto';
    const formModeLabel = { auto: '自动', pro: '只用 pro', flash: '只用 flash' }[formModeNow] || '自动';
    const formModeFallback = formModeNow === 'flash' && activeForm.form && activeForm.form !== 'flash'
      ? formModeFallbackText(formModeFallbackReason())
      : '';
    function formModeFallbackReason() {
      return String(activeForm.formModeFallbackReason || activeForm.flashReason || '');
    }
    function formModeFallbackText(reason) {
      return `想用 flash，但 flash 不可用（${formFlashReasonText(reason)}）· 已用 pro`;
    }
    // P71-S7：宿主下发的只读自主相位（好奇/生活；只有相位名）。
    const autonomyState = payload && payload.autonomyState && typeof payload.autonomyState === 'object' ? payload.autonomyState : null;
    const autonomyCuriousText = { idle: '待机', watching: '看着', curious: '好奇', sleeping: '装睡' }[String(autonomyState?.curious || 'idle')] || '待机';
    const autonomyLifeText = { idle: '在家', active: '自己找事', away: '离开' }[String(autonomyState?.life || 'idle')] || '在家';
    body.append(
      el('div', { class: 'mn-section-title', text: '外观' }),
      el('div', { class: 'mn-section-title', text: '形态' }),
      selectRow('形态选择', formModeNow, FORM_MODE_OPTIONS,
        (value) => queueSave({ formMode: value }, true)),
      el('div', { class: 'mn-hint', text: `当前形态：${formName} · ${formModeLabel}。自动＝安静/聊天 pro、复杂动作/任务 flash；只用 pro＝复杂动作也不切 flash；只用 flash＝始终 flash（flash 不可用会明确提示并回 pro）。` }),
      ...(formModeFallback ? [el('div', { class: 'mn-warn', text: formModeFallback })] : []),
      el('div', { class: 'mn-section-title', text: '形态大小' }),
      formSizeRow('pro', 'pro 大小'),
      formSizeRow('flash', 'flash 大小'),
      formSizeRow('whale', '小鲸鱼大小'),
      el('div', { class: 'mn-hint', text: `窗口和画面一起缩放${activeForm.capped === true ? '（已按所在屏限高）' : ''}；滚轮仍是互动，不是缩放。` }),
      el('div', { class: 'mn-sep' }),
      rangeRow('透明度', 'opacity', {
        min: 20, max: 100, step: 5,
        from: () => Math.round((Number(s.opacity) || 1) * 100),
        format: (value) => `${value}%`,
        patch: (value) => ({ opacity: Number(value) / 100 }),
      }),
      checkRow('鼠标穿透', s.clickThrough !== false, (checked) => queueSave({ clickThrough: checked }, true), '只按角色轮廓接收点击'),
      checkRow('总在最前', s.alwaysOnTop !== false, (checked) => queueSave({ alwaysOnTop: checked }, true), '关掉后会被普通窗口盖住'),
      el('div', { class: 'mn-sep' }),

      el('div', { class: 'mn-section-title', text: '互动与手势' }),
      selectRow('激活方式', activation, ACTIVATION_OPTIONS,
        (value) => queueSave({ menu: { ...nested('menu', {}), activation: value } }, true)),
      checkRow('光标跟随', interaction.gaze !== false,
        (checked) => queueSave({ interaction: { ...interaction, gaze: checked } }, true),
        '全屏鼠标在 520px 内眼睛/头跟着转'),
      checkRow('被吓一跳', interaction.startle !== false,
        (checked) => queueSave({ interaction: { ...interaction, startle: checked } }, true),
        '快速划过时被吓（reduced-motion 不触发）'),
      checkRow('部位反应', allReactionsOn, (checked) => {
        const next = { ...reactions };
        for (const key of reactionKeys) next[key] = checked;
        queueSave({ interaction: { ...interaction, reactions: next } }, true);
      }, '头/脸=摸头 · 身体=戳 · 尾巴=拽 · 脚=挠痒'),
      el('div', { class: 'mn-hint', text: '右键连点两下开菜单（电脑权限授权期间也照常开/关菜单；右键单击=普通反应，不会自动收回权限）；要收回电脑权限并中止任务，请再点一次本菜单的「电脑权限」图标。也可用 Ctrl+单击 / Ctrl+Alt+M / 托盘 / 页面开菜单。左键双击=反应；长按/连点/滚轮也有反应。' }),
      el('div', { class: 'mn-sep' }),

      el('div', { class: 'mn-section-title', text: '安静与主动' }),
      checkRow('安静时段', quiet.enabled !== false, (checked) => queueSave({ quiet: { ...quiet, enabled: checked } }, true), '到点不主动搭话'),
      timeRow(),
      checkRow('主动开口', talk.proactive === true, (checked) => queueSave({ talk: { ...talk, proactive: checked } }, true), '主动搭话/主动关心/记得事的开关'),
      // P71-S6：默认开、可单独关；仍受安静/专注/全屏/工作/忙/离开互锁（≥20 分钟、≤3 次/小时）。
      checkRow('主动关心', autonomy.drinkReminder !== false && autonomy.eyeReminder !== false && autonomy.lateNightReminder !== false,
        (checked) => queueSave({ autonomy: { ...autonomy, drinkReminder: checked, eyeReminder: checked, lateNightReminder: checked } }, true),
        '喝水/护眼/催睡（久坐在页面开关里）'),
      checkRow('记得你们的事', autonomy.rememberMoments !== false,
        (checked) => queueSave({ autonomy: { ...autonomy, rememberMoments: checked } }, true),
        '只提真实记得的事；没记忆不编'),
      checkRow('按心情表现', autonomy.innerMood !== false,
        (checked) => queueSave({ autonomy: { ...autonomy, innerMood: checked } }, true),
        '读现有情绪/情感；数值只由她自己更新'),
      // P71-S7：默认开、可单独关；只看应用/进程名（标题只在页面开关开时用），不读内容、不截图、不碰键鼠/剪贴板。
      checkRow('看窗口好奇', autonomy.curious !== false,
        (checked) => queueSave({ autonomy: { ...autonomy, curious: checked } }, true),
        '同一应用盯久了会歪头好奇；被你看过来就装睡；不读内容、不记标题'),
      checkRow('自己找事做', autonomy.life !== false,
        (checked) => queueSave({ autonomy: { ...autonomy, life: checked } }, true),
        '空闲/离开时自己飞一圈、端盆吃白饭、打盹（用 flash 动作链，结束回 pro）；离开不叫你'),
      el('div', {
        class: 'mn-hint',
        text: `节奏：喝水 ${Number(companion.drinkAfterMinutes) || 90} 分/护眼 ${Number(companion.eyeAfterMinutes) || 60} 分/催睡前 ${Number(companion.lateNightBeforeMinutes) || 60} 分；记得事 ${Number(companion.rememberIdleMinutes) || 120} 分未互动、间隔 ${Number(companion.rememberMinGapMinutes) || 180} 分、每天 ${Number(companion.rememberMaxPerDay) || 2} 次（可在 settings.json 的 companion 段改）`,
      }),
      el('div', {
        class: 'mn-hint',
        text: `好奇：同一应用稳定 ${Number(curiosity.observeMinutes) || 8} 分才凑近、冷却 ${Number(curiosity.cooldownMinutes) || 40} 分、装睡 ${Number(curiosity.pretendSleepSeconds) || 12} 秒；生活：停手 ${Number(life.idleTriggerSeconds) || 60} 秒后，间隔 ${Number(life.minGapMinutes) || 20} 分（离开 ${Number(life.awayMinGapMinutes) || 45} 分后更低频、不自言自语），与主动开口互相让位（可在 settings.json 的 curiosity/life 段改）`,
      }),
      el('div', { class: 'mn-hint', text: `她现在：${autonomyCuriousText} · ${autonomyLifeText}` }),

      el('div', { class: 'mn-sep' }),
      el('div', { class: 'mn-section-title', text: '看屏与打码' }),
      checkRow('默认打码', true, () => {}, 'S4 固定开：手机号/身份证/银行卡/邮箱/IP/密钥/地址（不能关）'),
      checkRow('保留打码图', eyes.keepShots === true, (checked) => queueSave({ eyes: { ...eyes, keepShots: checked } }, true), '最多 20 张，只有打码后的图'),

      el('div', { class: 'mn-sep' }),
      el('div', { class: 'mn-section-title', text: '形象与皮肤' }),
      el('div', { class: 'mn-row' }, [
        el('span', { text: '当前' }),
        el('div', { class: 'mn-field' }, [
          el('span', { class: 'mn-model', html: `<b>${String(model.name || 'Q 版大肥鱼').replace(/[<>&]/g, '')}</b> · ${String(model.label || model.backend || '逐帧')}` }),
          el('span', { class: `mn-chip${focusActive ? '' : ' on'}`, text: '运行中' }),
        ]),
      ]),
      el('div', { class: 'mn-hint', text: '换装/导入本地模型留 S7；现在只用内置 Q 版大肥鱼逐帧包。' }),
    );

    const foot = el('div', { class: 'mn-foot' });
    const back = el('button', { class: 'mn-btn2', type: 'button', text: '返回' });
    back.addEventListener('click', () => api.menuView('ring'));
    const reset = el('button', { class: 'mn-btn2', type: 'button', text: '恢复默认' });
    reset.addEventListener('click', () => {
      queueSave({
        scale: 0.9, formSizes: { pro: 0.9, flash: 1, whale: 1 }, formMode: 'auto',
        opacity: 1, clickThrough: true, alwaysOnTop: true,
      }, true);
      setTimeout(() => { if (view === 'settings') renderSettings(); }, 300);
    });
    const more = el('button', { class: 'mn-btn2 primary', type: 'button', text: '更多设置' });
    more.addEventListener('click', () => { void api.menuLocal('open-settings'); });
    foot.append(back, reset, more);

    const local = el('div', { class: 'mn-foot' });
    const home = el('button', { class: 'mn-btn2', type: 'button', text: '回地面右端' });
    home.addEventListener('click', () => { void api.menuLocal('reset-position'); });
    local.append(home);

    const head = el('div', { class: 'mn-head' }, [
      el('h2', { text: '桌宠设置' }),
      el('button', { class: 'mn-iconbtn', type: 'button', 'aria-label': '关闭', html: svg('close', 16) }),
    ]);
    head.lastChild.addEventListener('click', () => api.menuClose());
    panel.append(el('div', { class: 'mn-panel' }, [head, body, statusNode, local, foot]));
  }

  function renderQuit() {
    panel.hidden = false;
    panel.innerHTML = '';
    const dialog = el('div', { class: 'mn-dialog' }, [
      el('div', { class: 'mn-bigicon', html: svg('power', 24) }),
      el('h3', { text: '退出桌宠？' }),
      el('p', { text: '退出后她会从桌面消失；下次从控制台或托盘重新启动。' }),
      el('div', { class: 'mn-actions' }, [
        (() => {
          const cancel = el('button', { class: 'mn-btn2', type: 'button', text: '取消' });
          cancel.addEventListener('click', () => api.menuCancel());
          return cancel;
        })(),
        (() => {
          const quit = el('button', { class: 'mn-btn2 primary', type: 'button', text: '退出' });
          quit.addEventListener('click', () => api.menuConfirmQuit());
          return quit;
        })(),
      ]),
    ]);
    panel.append(el('div', { class: 'mn-panel' }, [dialog]));
  }

  // P71-S8：电脑权限页（替代旧说明页）：授权/续期/立即收回/先问确认/规则说明。
  function renderPermission() {
    panel.hidden = false;
    panel.innerHTML = '';
    const permission = core.MOUSE_PERMISSION;
    const state = computerState();
    const kindText = {
      delete: '删除/格式化/清空回收站', install: '安装/卸载软件', system_change: '改系统设置/关机重启',
      external_send: '对外发送/提交表单', login: '登录账号', privacy: '查看隐私文件/聊天记录',
      payment: '付款/银行', credentials: '密码/验证码', system_security: '系统安全/UAC/锁屏',
      paid_action: '付费模型/收费生成/开通套餐或订阅',
    };
    const status = el('div', { class: 'mn-perm-status', text: '' });
    const dialog = el('div', { class: 'mn-dialog' }, [
      el('div', { class: 'mn-bigicon', html: svg(permission.icon, 24) }),
      el('h3', { text: permission.label }),
      status,
      el('p', { class: 'mn-hint', text: '本页是桌宠侧的临时授权：默认 15 分钟；连续 2 分钟没有电脑动作自动收回。授权期间再点一次菜单里的「电脑权限」图标=立即收回并中止任务；右键单击/双击不会自动收回（右键双击照常开/关菜单、右键单击照常普通反应）；也可用 Ctrl+单击 / Ctrl+Alt+M / 托盘 / 页面开菜单。' }),
      el('p', { class: 'mn-hint', text: '三层授权互不替代：桌宠菜单租约 + DSH 应用授权卡片（按应用）+ 系统键鼠开关（默认关，需主人另开）。' }),
      el('p', { class: 'mn-hint', text: '硬禁止：付款/银行/密码/验证码、系统安全/UAC/锁屏/注册表。先问：删除、装卸软件、改系统设置、对外发送、登录账号、隐私文件——每次只放行一步。' }),
      el('p', { class: 'mn-hint', text: '付费动作也先问：用 CUA 切付费模型、点收费生成、开通套餐/订阅等，优先让她走 home_capability 受控通道（估价/额度/账本）。关键词筛查可被换说法/点坐标绕过；一次性「允许这一步」不等于金额封顶。' }),
    ]);
    // P71-S9：当前/最近一次电脑任务（状态/步数/≤120 字摘要/错误码）。
    const task = state.task;
    const taskState = String(task?.state || 'idle');
    const taskActive = TASK_ACTIVE_STATES.includes(taskState);
    if (task && taskState !== 'idle') {
      const step = Number(task.step) || 0;
      const total = Number(task.totalSteps) || 0;
      const progress = step > 0 ? ` · 第 ${step} 步${total > 0 ? ` / 共 ${total} 步` : ''}` : '';
      const summary = String(task.summary || '').slice(0, 60);
      dialog.append(el('p', {
        class: 'mn-hint',
        text: `电脑任务：${TASK_STATE_TEXT[taskState] || taskState}${progress}${summary ? ` · ${summary}` : ''}${task.code ? `（${task.code}）` : ''}`,
      }));
    }
    const actions = el('div', { class: 'mn-actions mn-perm-actions' });
    const addButton = (label, kind, handler) => {
      const button = el('button', { class: `mn-btn2${kind ? ` ${kind}` : ''}`, type: 'button', text: label });
      button.addEventListener('click', () => {
        api.menuActivity();
        Promise.resolve(handler()).then((result) => {
          if (result && result.ok === false && result.error) showToast(String(result.error).slice(0, 80), 'error');
        });
      });
      actions.append(button);
      return button;
    };
    if (state.active) {
      addButton('续期', 'primary', () => api.menuLocal('computer-renew'));
      addButton('立即收回', '', () => api.menuLocal('computer-revoke'));
    } else {
      addButton('授权', 'primary', () => api.menuLocal('computer-grant'));
    }
    // P71-S9：电脑任务暂停/继续/取消（取消 = 中止 + 收回授权）。
    if (taskActive && taskState !== 'paused') addButton('暂停任务', '', () => api.menuLocal('computer-pause'));
    if (taskState === 'paused') addButton('继续任务', 'primary', () => api.menuLocal('computer-resume'));
    if (taskActive) addButton('取消任务', '', () => api.menuLocal('computer-cancel'));
    if (state.pendingAsk && state.pendingAsk.actionKind) {
      const pendingKind = String(state.pendingAsk.actionKind);
      const label = kindText[pendingKind] || '这一步';
      if (pendingKind === 'paid_action') {
        dialog.append(el('p', { class: 'mn-hint', text: '这是付费相关的界面动作：优先让她改用 home_capability 受控通道；在这里点「允许这一步」只是一次性放行当前这一步，不等于金额封顶、不代表额度足够。' }));
      }
      dialog.append(el('p', { class: 'mn-hint', text: `她想做「${label}」——要允许这一步吗？（只放行一次）` }));
      addButton('允许这一步', 'primary', () => api.menuLocal('computer-approve'));
      addButton('拒绝这一步', '', () => api.menuLocal('computer-deny'));
    }
    const back = el('button', { class: 'mn-btn2', type: 'button', text: '返回' });
    back.addEventListener('click', () => api.menuView('ring'));
    actions.append(back);
    dialog.append(actions);
    panel.append(el('div', { class: 'mn-panel' }, [dialog]));
    refreshComputerPill();
  }

  // 旧菜单可能仍发 'help'：都指向电脑权限页。
  function renderHelp() { renderPermission(); }

  function applyView(next) {
    view = ['ring', 'settings', 'quit', 'permission', 'help'].includes(String(next)) ? String(next) : 'ring';
    hideTooltip();
    ring.hidden = view !== 'ring';
    panel.hidden = view === 'ring';
    if (view === 'settings') renderSettings();
    else if (view === 'quit') renderQuit();
    else if (view === 'permission' || view === 'help') renderPermission();
    else panel.innerHTML = '';
    if (view === 'ring') {
      // 焦点回环上第一个按钮，键盘用户不用再 Tab 一圈。
      const first = ring.querySelector('.mn-btn');
      if (first && document.hasFocus()) first.focus({ preventScroll: true });
    }
    api.menuActivity();
  }

  function showToast(text, tone) {
    if (!text) {
      toast.classList.remove('show', 'ok', 'error');
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
      return;
    }
    toast.textContent = String(text);
    toast.className = `show${tone ? ` ${tone}` : ''}`;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastTimer = null; toast.classList.remove('show', 'ok', 'error'); }, 2200);
    toastTimer.unref?.();
  }

  // ── 主进程事件 ──────────────────────────────────────────────────────────
  api.onMenuShow((next) => {
    if (!next || typeof next !== 'object') return;
    payload = next;
    menuShownAt = Date.now();
    lastRightAt = 0;
    settings = next.settings && typeof next.settings === 'object' ? next.settings : {};
    focusActive = next.focus === true;
    computer = next.computer && typeof next.computer === 'object' ? next.computer : null;
    setMenuOpen(true);
    applyView('ring');
    renderRing();
    if (next.keyboard) {
      setTimeout(() => {
        const first = ring.querySelector('.mn-btn');
        if (first) first.focus({ preventScroll: true });
      }, 40);
    }
  });
  api.onMenuState((next) => {
    if (!next || typeof next !== 'object') return;
    if (next.settings) settings = next.settings;
    if (typeof next.focus === 'boolean') focusActive = next.focus;
    const hadComputer = computer;
    if (next.computer && typeof next.computer === 'object') {
      computer = next.computer;
      refreshComputerPill();
      const beforeAsk = hadComputer && hadComputer.pendingAsk ? hadComputer.pendingAsk.actionKind : '';
      const afterAsk = computer.pendingAsk ? computer.pendingAsk.actionKind : '';
      const beforeTask = hadComputer && hadComputer.task ? `${hadComputer.task.id}|${hadComputer.task.state}|${hadComputer.task.step}|${hadComputer.task.summary || ''}` : '';
      const afterTask = computer.task ? `${computer.task.id}|${computer.task.state}|${computer.task.step}|${computer.task.summary || ''}` : '';
      if ((view === 'permission' || view === 'help') && (beforeAsk !== afterAsk || beforeTask !== afterTask)) renderPermission();
    }
    const focusButton = ring.querySelector('[data-icon="focus"]');
    if (focusButton) {
      focusButton.classList.toggle('is-active', focusActive);
      focusButton.setAttribute('aria-pressed', String(focusActive));
    }
    if (view === 'settings' && document.activeElement === document.body) renderSettings();
  });
  api.onMenuView((next) => {
    if (next && next.view) applyView(next.view);
  });
  api.onMenuToast((next) => {
    if (!next || typeof next !== 'object') return;
    showToast(next.text, next.tone);
  });
  api.onMenuHidden(() => {
    setMenuOpen(false);
    hideTooltip();
    showToast('');
  });

  // ── 交互：Esc/空白收、活动计时、键盘可达 ────────────────────────────────
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (view !== 'ring') api.menuView('ring');
      else api.menuClose();
      return;
    }
    api.menuActivity();
  });
  document.addEventListener('mousemove', () => {
    const now = Date.now();
    if (now - lastActivityAt < 300) return;
    lastActivityAt = now;
    api.menuActivity();
  });
  // P68-S2 R3：菜单窗自己的「右键 400ms 内两下、位移 <6px → 关闭」状态。
  // 阈值复用 menu-core 的 DOUBLE_MS / MAX_MOVE_PX，不另写一套。
  let rightPressAt = 0;
  let rightDownX = 0;
  let rightDownY = 0;
  let rightDragMoved = false;
  let lastRightAt = 0;
  let lastRightX = 0;
  let lastRightY = 0;
  /** 菜单这次打开的时间：右键双击关闭也要过 300ms 去抖（防开→关手抖）。 */
  let menuShownAt = 0;

  document.addEventListener('mousedown', (event) => {
    if (!open) return;
    // P68-S2 R3：右键双击关闭（下面 mouseup 判定）。右键按下不能当“点空白”立刻收，
    // 否则第一下就把菜单关了，第二下落到别的窗口上。
    if (event.button === 2) {
      rightPressAt = Date.now();
      rightDownX = event.clientX;
      rightDownY = event.clientY;
      rightDragMoved = false;
      return;
    }
    if (event.button !== 0) return;
    if (event.target.closest && event.target.closest('.mn-btn, #panel, #toast, #tooltip')) return;
    api.menuClose();
  });
  document.addEventListener('mousemove', (event) => {
    if (!rightPressAt) return;
    if (Math.hypot(event.clientX - rightDownX, event.clientY - rightDownY) >= core.MAX_MOVE_PX) rightDragMoved = true;
  });
  document.addEventListener('mouseup', (event) => {
    if (!open || event.button !== 2 || !rightPressAt) return;
    const at = Date.now();
    const movePx = Math.hypot(event.clientX - rightDownX, event.clientY - rightDownY);
    const plan = core.menuRightDoubleClose({
      view,
      at,
      openedAt: menuShownAt,
      lastAt: lastRightAt,
      x: event.clientX,
      y: event.clientY,
      lastX: lastRightX,
      lastY: lastRightY,
      movePx,
      dragMoved: rightDragMoved,
    });
    rightPressAt = 0;
    rightDragMoved = false;
    if (plan.close) {
      lastRightAt = 0;
      api.menuClose();
      return;
    }
    // 第一下（或间隔/位移不合格）：记下来，等 400ms 内第二下。
    lastRightAt = plan.reason === 'first' ? at : 0;
    lastRightX = event.clientX;
    lastRightY = event.clientY;
  });
  document.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });

  // 主进程可能先加载页面再发事件；先问一次当前状态（菜单未打开时只是缓存设置）。
  void api.menuState().then((state) => {
    if (!state) return;
    if (state.settings) settings = state.settings;
    if (typeof state.focus === 'boolean') focusActive = state.focus;
  }).catch(() => {});
})();
