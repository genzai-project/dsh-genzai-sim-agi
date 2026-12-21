/**
 * 桌宠角色窗 renderer（P66-S3.5）
 *
 * 职责：
 *   · 渲染后端选择：**逐帧（frame，默认）** → 当前 pro 皮肤（genzai-v4）的 framePack/pet-pack 就绪就用
 *     `frame-engine.js`（隐藏 video + canvas，无 pixi/Core/Live2D）；
 *     没帧包才回 mesh（本项目自己的网格）或显式 opt-in 的 Live2D；
 *   · 把主进程给的模型/帧包交给对应后端；拖拽只发 down/up + 光标样式；
 *   · `PetDriver` + `phase-map` 继续产出 Pose/MotionCue/9 相位/矢量表情，这里只做接线；
 *     逐帧后端不消费 Pose，只把相位/场景/点击映射成动作；
 *   · 命中用 256×256 alpha 掩膜（逐帧后端从 idle 首帧算；Live2D 回 manifest 命中盒）。
 *
 * 失败回退：帧包缺失 → mesh（deform:false）→ 再不行画 S1 占位小鱼，不白屏；
 * 默认路径不加载 vendor/pixi/Core。
 */
(() => {
  'use strict';

  const canvas = document.getElementById('fish');
  const live2dCanvas = document.getElementById('live2d');
  const emoteCanvas = document.getElementById('emote');
  const stage = document.getElementById('stage');
  const api = window.pet || null;
  if (!api) {
    console.error('桌宠 preload 未注入 window.pet');
    return;
  }

  const doc = document;
  // P69：不再只在加载时读一次——下面挂 matchMedia('change')，运行中系统切换也实时生效。
  const reducedMotionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  let reducedMotion = Boolean(reducedMotionQuery && reducedMotionQuery.matches);
  const FALLBACK_SRC = '../../assets/models/placeholder/fish.png';
  // P66-S5 / P67-S2：双击 400ms/位移 <6px；和主进程/菜单共用 menu-core 的阈值，拖拽阈值也改成 6px。
  const DRAG_THRESHOLD_PX = 6;
  let activationGate = null;
  let gestureCtl = null;
  let gestureActivation = '';
  let menuOpenState = false;
  let leaseActive = false;
  // P71-S6：宿主现有 inner-state 的只读心情（mood + 白名单反应提示；不是第二套情绪数值）。
  let innerMood = null;
  let holdActive = false;
  let rightPressed = false;
  let rightDragDistance = 0;
  let rightLastScreen = null;
  const emoteCtx = emoteCanvas && emoteCanvas.getContext ? emoteCanvas.getContext('2d') : null;
  // P71-S4 R14：共用表情特效层（泪/汗/怒气/星星/黑线/灵魂），叠在任意形态之上；模块缺失不影响出画。
  const fxRuntime = window.PetExpressionFx && typeof window.PetExpressionFx.createFxLayer === 'function'
    ? window.PetExpressionFx.createFxLayer()
    : null;
  const PHASES = window.PetPhase ? window.PetPhase.PHASES : [];
  const PHASE_SET = new Set(PHASES);

  let settings = { scale: 0.9, opacity: 1 };
  let forceThrough = false;
  // P68-S2：人形 / 小鲸鱼两个形态（同一窗口、同一 #fish 画布；主进程经 pet:form 下发）。
  let petForm = 'human';
  let whaleCtl = null;
  let whalePaused = false;
  let whaleBubbleTimer = null;
  // 鲸鱼单击“说一句”延迟 = menu-core 的同一双击窗口，双击时把这句话取消（不闪一句再变身）。
  let WHALE_SAY_DELAY_MS = 400;
  if (window.PetMenuCore && Number(window.PetMenuCore.DOUBLE_MS) > 0) WHALE_SAY_DELAY_MS = Number(window.PetMenuCore.DOUBLE_MS);

  // ── P67-S2：手势/激活方式（纯逻辑在 gesture.js + menu-core.js）────────────
  // character 只负责把真实鼠标事件喂给状态机，再执行它返回的动作。
  function syncGestureControls() {
    const core = window.PetMenuCore;
    const activation = (settings && settings.menu && settings.menu.activation)
      || (core && core.DEFAULT_ACTIVATION)
      || 'right-double';
    if (gestureCtl && gestureActivation === activation) return;
    gestureActivation = String(activation);
    activationGate = core && typeof core.createActivationGate === 'function'
      ? core.createActivationGate({ activation: gestureActivation })
      : null;
    gestureCtl = window.PetGesture && typeof window.PetGesture.createGestureMachine === 'function'
      ? window.PetGesture.createGestureMachine({ gate: activationGate })
      : null;
  }

  /** 反应 → 帧包动作（现有 7 个动作里选最接近的；S5 再补真动作）。 */
  const FRAME_REACTION_ACTION = {
    pat: 'click', poke: 'click', tickle: 'click', tail: 'click',
    hold: 'drag', dizzy: 'scared', startle: 'scared', happy: 'done',
    angry: 'click', shy: 'click', right: 'click',
  };
  /** P67-S5：反应 → 皮肤表情语义（Live2D 用模型自带 expression；帧包不用）。 */
  const REACTION_EXPRESSION = {
    pat: 'shy', poke: 'question', tickle: 'happy', tail: 'sweat', hold: 'shy',
    dizzy: 'dizzy', startle: 'sweat', happy: 'happy', angry: 'angry', shy: 'shy', right: 'question',
  };

  function endHold(reason) {
    if (!holdActive) return;
    holdActive = false;
    if (backend === 'frame') frameSetAction('idle', { force: true, reason: reason || 'hold-end' });
    else if (backend === 'hybrid') hybridPerform('idle', { force: true, reason: reason || 'hold-end' });
    if (driver) driver.input({ type: 'drag-end', at: nowMs() });
  }

  function interactionSettings() {
    return settings && settings.interaction && typeof settings.interaction === 'object' ? settings.interaction : {};
  }

  /** P71-S6：接收宿主只读心情（只有 mood/reactions；字段全白名单，坏数据当没有）。 */
  function applyInnerMood(raw) {
    if (!raw || typeof raw !== 'object') { innerMood = null; return; }
    const moodText = String(raw.mood || 'calm');
    const mood = ['calm', 'happy', 'angry', 'sad', 'fearful', 'affectionate', 'curious'].includes(moodText) ? moodText : 'calm';
    const reactions = {};
    const src = raw.reactions && typeof raw.reactions === 'object' ? raw.reactions : {};
    for (const key of ['pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'startle', 'happy', 'angry', 'shy', 'right']) {
      const target = String(src[key] || '');
      if (target) reactions[key] = target;
    }
    innerMood = { mood, reactions };
  }

  function playReaction(input) {
    const src = input && typeof input === 'object' ? input : {};
    const baseReaction = String(src.reaction || 'poke');
    const region = String(src.region || 'body');
    const at = Number.isFinite(Number(src.at)) ? Number(src.at) : nowMs();
    const interaction = interactionSettings();
    const reactions = interaction.reactions && typeof interaction.reactions === 'object' ? interaction.reactions : {};
    // 页面开关：关掉某个反应就只停这一种，不影响其它手势。
    const reactionAllowed = (name) => {
      if (name === 'startle' && interaction.startle === false) return false;
      if (reactions[name] === false) return false;
      return true;
    };
    if (!reactionAllowed(baseReaction)) return false;
    // P71-S6：内心心情（如愤怒高→更易气、恐惧高→易惊）只改白名单内的反应；关掉的目标回原反应。
    const hinted = window.PetGesture && typeof window.PetGesture.applyReactionMood === 'function'
      ? window.PetGesture.applyReactionMood(baseReaction, innerMood && innerMood.reactions)
      : baseReaction;
    const reaction = hinted && hinted !== baseReaction && reactionAllowed(hinted) ? hinted : baseReaction;

    const action = FRAME_REACTION_ACTION[reaction] || 'click';
    // P67-S5：Live2D 用皮肤动作/表情表；帧包按皮肤 actions 表取帧动作（P68-S7：新包分区反应）。
    if (backend === 'live2d') {
      live2dPerform(reaction, skinExpressionFor(REACTION_EXPRESSION[reaction] || ''), { force: true, holdMs: 2600 });
    } else if (backend === 'hybrid') {
      // P70-S5：混合按皮肤 hybrid.actions 路由（离散动作→帧包；实时层动作/表情→Live2D）。
      hybridPerform(reaction, {
        force: true,
        reason: `reaction:${reaction}`,
        holdMs: 2600,
        expression: REACTION_EXPRESSION[reaction] || '',
      });
    } else if (backend === 'frame') {
      playCharacterAction(reaction, action, { force: true, reason: `reaction:${reaction}` });
    } else {
      frameSetAction(action, { force: true, reason: `reaction:${reaction}` });
    }
    startReactionMotion(reaction);
    if (driver) {
      if (reaction === 'pat') driver.input({ type: 'click', region: 'head', at });
      else if (reaction === 'happy') driver.input({ type: 'double', at });
      else if (reaction === 'hold') driver.input({ type: 'drag-start', at });
      else if (reaction === 'startle' || reaction === 'dizzy') driver.input({ type: 'click', region: 'head', at });
      else driver.input({ type: 'click', region: 'body', at });
    }
    lastGestureEvent = { reaction, region, source: String(src.source || 'gesture'), at };
    // 主进程：转给宿主（/pet-api/action 的 asking）+ 从 pet-lines 挑一句反应台词。
    api.action(reaction, { region, at, source: String(src.source || 'gesture') });
    return true;
  }

  /**
   * P68-S2：鲸鱼单击“冒一句”。延迟一个双击窗口再发：
   * 紧接着的左键双击（=变回人形）会把它取消，不会先闪一句台词再变身。
   */
  function whaleSay(reaction, at, source) {
    if (whaleBubbleTimer) { clearTimeout(whaleBubbleTimer); whaleBubbleTimer = null; }
    const label = String(reaction || 'poke');
    const atMs = Number.isFinite(Number(at)) ? Number(at) : nowMs();
    whaleBubbleTimer = setTimeout(() => {
      whaleBubbleTimer = null;
      if (petForm !== 'whale') return;
      whaleCtl?.react?.(label, nowMs());
      // 走现有 reaction 链路：主进程用 pet-lines 挑一句常备台词，不调模型。
      api.action(label, { region: 'body', at: atMs, source: String(source || 'whale-left') });
    }, WHALE_SAY_DELAY_MS);
    whaleBubbleTimer.unref?.();
  }

  function cancelWhaleSay() {
    if (!whaleBubbleTimer) return;
    clearTimeout(whaleBubbleTimer);
    whaleBubbleTimer = null;
  }

  function handleGestureEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (petForm === 'whale') {
      const plan = window.PetGesture && typeof window.PetGesture.whaleGesturePlan === 'function'
        ? window.PetGesture.whaleGesturePlan({ event, menuOpen: menuOpenState })
        : null;
      const action = plan ? plan.action : '';
      if (action === 'human') {
        cancelWhaleSay();
        api.action('form-human', { region: event.region, at: event.at, source: 'whale-double' });
        return;
      }
      if (action === 'say') {
        whaleSay(plan.reaction, event.at, plan.reason);
        return;
      }
      if (action === 'menu') {
        cancelWhaleSay();
        api.action('menu', { region: event.region, at: event.at, source: plan.reason || event.source || 'right-double' });
        return;
      }
      if (action === 'ignore') return;
    }
    // 菜单开着时只认 toggle（P68-S2 起右键仍会进来一次，别顺手给反应/台词）。
    if (menuOpenState && event.action !== 'menu') return;
    if (event.action === 'menu') {
      api.action('menu', { region: event.region, at: event.at, source: event.source || 'right-double' });
      return;
    }
    if (event.action === 'wrench') {
      api.action('double', { region: event.region, at: event.at });
      return;
    }
    // R-FLASHALIVE · C：右键不再产生/处理 revoke 动作；授权期间右键只是普通手势（双击开菜单/单击反应）。
    if (event.action === 'reaction') {
      const played = playReaction(event);
      if (played && event.reaction === 'hold') holdActive = true;
      return;
    }
    if (event.reason === 'long-fired') endHold('long-fired');
  }

  syncGestureControls();
  let model = null;
  let character = null;
  let backend = '';
  // P70-S5 phase 2：主进程按跨皮肤链给出的实际优先后端（'' = 沿用设置里的 auto/frame/live2d/hybrid）。
  let effectiveBackendPref = '';
  let modelIdentityKey = '';
  // P70-S7：运行中失败回退（只记事件码/动作 id/层/原因，不记错误正文/路径/token）。
  // runtime-fallback.js 由 character.html 在 character.js 之前加载；缺了也不白屏，只是不做结构化回退。
  const runtimeFallback = window.PetRuntimeFallback || null;
  const runtimeTracker = runtimeFallback && typeof runtimeFallback.createFailureTracker === 'function'
    ? runtimeFallback.createFailureTracker()
    : null;
  const renderWatchdog = runtimeFallback && typeof runtimeFallback.createRenderWatchdog === 'function'
    ? runtimeFallback.createRenderWatchdog({ stallMs: 5000 })
    : null;
  const RUNTIME_FALLBACK_WAIT_MS = 400;
  const RUNTIME_OVERRIDE_MS = 10 * 60 * 1000;
  let runtimeLastFailure = null;
  let runtimeFallbackPending = null;
  let runtimeFallbackTimer = null;
  let runtimeFallbackOverride = null;
  // P72-S2 后续：动作图视频层可见时，旧 flash frame 画布被隐藏；记录旧帧动作被跳过/旧帧失败次数（只读诊断，不参与逻辑）。
  let legacyMotionFrameSkipped = 0;
  let legacyMotionFrameFailures = 0;
  let motionPlayer = null; // P72-S2 后续：提前声明（初始化前 motionLayerActive() 安全返回 false）
  let runtimeFallbackCount = 0;
  let stagePaused = false;
  let placeholder = null;
  let modelStarted = false;
  let readySent = false;
  let maskSent = false;
  let maskRetry = 0;
  // P71 验收后第二次修：resize 后重发命中掩膜必须和主进程的 4px DPI 容差一致。
  // 否则在 175% DPI 下每次贴地移动让内容区多 1px → resize → 再发掩膜 → 再贴地，
  // 会形成窗口护栏/脚底日志循环、画面闪烁。只在本窗口真的换了尺寸（>4px）时补发一次。
  const VIEWPORT_MASK_TOLERANCE = 4;
  let viewportMaskLast = null;
  let viewportMaskTimer = 0;
  // 同理：只在窗口真的换了尺寸（>4px）时同步引擎并让掩膜失效；1px 的 DPI 抖动只当噪声。
  let viewportAppliedSize = null;
  let interactive = false;
  let pressed = false;
  let dragging = false;
  let pressStartedAt = 0;
  let dragDistance = 0;
  let lastScreen = null;
  let lastClickAt = 0;
  let lastPointer = { x: 0.5, y: 0.5, active: false };
  let frozenPoseUntil = 0;
  // P67-S1：移动状态由主进程窗口位置驱动；renderer 只做“小步”观感（bob/倾/摆），
  // 没有 walk 素材时不新增第三方帧（S5 再换真 walk）。
  let walking = false;
  let walkStartedAt = 0;
  const WALK_BOB_PX = 2.2;
  const WALK_SWAY_PX = 1.6;
  const WALK_LEAN_DEG = 1.1;
  // P67-S2 R5：全屏光标 → 视线/靠近/被吓。光标离开时不立刻回 0，而是每帧缓动收回。
  let gazeTarget = { x: 0, y: 0 };
  let gazeCurrent = { x: 0, y: 0 };
  let proximity = 'far';
  let cursorPrev = null;
  let lastCursorAt = 0;
  let startleAt = -Infinity;
  let reactionMotion = null;
  let lastStageTransform = '';
  let lastGestureEvent = null;
  // P68-S7：逐帧待机的 5 方向视线（front/left/right/up/down）。
  // 复用现有 gaze 通道（主进程 pet:cursor → gazeTarget，这里每帧喂防抖门），不新造通道。
  let gazeVariantGate = null;
  let lastFrameVariant = 'front';
  const GAZE_VARIANT_DEBOUNCE_MS = 80;
  const GAZE_VARIANT_CROSSFADE_MS = 120;
  const ZERO_POSE = {
    mood: 'idle', gaze: { x: 0, y: 0 }, breath: 0, blink: 0, mouth: 0,
    tail: 0, lean: 0, squash: 0, lag: { x: 0, y: 0 }, opacity: 1,
  };

  const driver = window.PetDriver && typeof window.PetDriver.createPetDriver === 'function'
    ? window.PetDriver.createPetDriver({
      seed: (Date.now() >>> 0) || 1,
      reducedMotion,
      now: performance.now(),
    })
    : null;
  if (!driver) console.error('PetDriver 未加载：角色会退到引擎自带的保守 idle');
  // S3：9 相位 → 状态/表情/短句；没有它时角色仍按 S2 的待机/交互跑。
  const phaseCtl = driver && window.PetPhase && typeof window.PetPhase.createPhaseController === 'function'
    ? window.PetPhase.createPhaseController({ driver, seed: (Date.now() >>> 0) || 1, now: performance.now() })
    : null;
  if (driver && !phaseCtl) console.error('PhaseMap 未加载：9 相位不可用');
  // P69：系统运行中切换「减少动态效果」→ 驱动/当前后端/鲸鱼同步切换，不用重启窗口。
  if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
    reducedMotionQuery.addEventListener('change', (event) => {
      reducedMotion = event.matches === true;
      driver?.setReducedMotion?.(reducedMotion);
      character?.setReducedMotion?.(reducedMotion);
      whaleCtl?.setReducedMotion?.(reducedMotion);
      motionPlayer?.setReducedMotion?.(reducedMotion);
    });
  }

  // P72-S2：统一动作图视频层（只在主进程 motion-runtime 驱动 flash 时显示；其余时候没有任何消息，层保持隐藏）。
  // 不接管 Live2D/pro 渲染：pro 由主进程把图事件翻成 action:<id> 走现有 character.js 分发。
  motionPlayer = window.PetMotionPlayer && typeof window.PetMotionPlayer.create === 'function'
    ? window.PetMotionPlayer.create({
      reducedMotion,
      onError: (detail) => { try { api?.motionError?.(detail); } catch { /* 窄通道失败不影响播放 */ } },
      onEvent: (detail) => { try { api?.motionEvent?.(detail); } catch { /* 到站确认丢了会走运行时兜底 grace */ } },
    })
    : null;
  api?.onMotion?.((cmd) => { try { motionPlayer?.apply(cmd); } catch { /* 单条消息失败不能拖垮渲染循环 */ } });
  /**
   * P72-S2 后续：动作图视频层是否真正在显示（可见、未 yield、未禁用、有画面）。只有此时才跳过旧帧动作/旧失败退避；
   * 隐藏/释放/yield/错误回退后立即为 false，非 motion 路径行为与原来完全一致。
   */
  function motionLayerActive() {
    try {
      if (!motionPlayer) return false;
      const s = motionPlayer.snapshot();
      return Boolean(s && s.visible === true && s.yielded !== true && s.enabled !== false && s.mode !== 'idle');
    } catch { return false; }
  }
  function motionUiDiag() {
    let stageVisibility = '';
    let stageOpacity = '';
    let htmlClass = '';
    let bodyClass = '';
    let layerOn = false;
    try {
      const stageEl = document.getElementById('stage');
      if (stageEl && typeof window.getComputedStyle === 'function') {
        const style = window.getComputedStyle(stageEl);
        stageVisibility = style.visibility || '';
        stageOpacity = style.opacity || '';
      }
      htmlClass = document.documentElement && document.documentElement.classList ? String(document.documentElement.className || '') : '';
      bodyClass = document.body && document.body.classList ? String(document.body.className || '') : '';
      const layerEl = document.getElementById('pet-motion-layer');
      layerOn = Boolean(layerEl && layerEl.classList && layerEl.classList.contains('on'));
    } catch { /* ignore */ }
    let legacyAction = '';
    try { const metrics = frameMetrics(); legacyAction = metrics && metrics.action ? String(metrics.action) : ''; } catch { /* ignore */ }
    return {
      active: motionLayerActive(),
      legacyFrameSkipped: legacyMotionFrameSkipped,
      legacyFrameFailures: legacyMotionFrameFailures,
      legacyBackend: String(backend || ''),
      legacyAction,
      stageVisibility,
      stageOpacity,
      htmlClass,
      bodyClass,
      layerOn,
      runtimeFallbackCount,
      runtimeFallbackPending: Boolean(runtimeFallbackPending),
    };
  }
  // 只读诊断（隔离 smoke 用；名字/状态，不含任何用户内容）。
  window.PetMotion = {
    snapshot: () => (motionPlayer ? motionPlayer.snapshot() : null),
    // 只给隔离自检模拟系统「减少动态效果」；生产由上面的 prefers-reduced-motion 监听驱动。
    setReducedMotion: (value) => {
      try { motionPlayer?.setReducedMotion?.(value === true); } catch { /* ignore */ }
      return motionPlayer ? motionPlayer.snapshot() : null;
    },
    // 只读诊断（隔离 UI 验收用）：旧舞台是否可见/旧帧动作被跳过计数/旧回退计数，不含用户内容。
    diag: () => motionUiDiag(),
  };

  let statFrames = 0;
  let statStart = performance.now();
  let statMaxFrameMs = 0;
  let lastRenderAt = 0;

  function nowMs() {
    return performance.now();
  }

  function spriteRect() {
    const width = window.innerWidth || 300;
    const height = window.innerHeight || 340;
    const logicalW = model ? model.width : 240;
    const logicalH = model ? model.height : 335;
    const scale = Math.max(0.4, Math.min(1.8, Number(settings.scale) || 0.9));
    let drawW = logicalW * scale;
    let drawH = logicalH * scale;
    // 第二道保险：即使窗口被外力放大，角色也不超过 240×335 逻辑画布。
    // 同时保证不超出当前窗口内容区（正常 300×340 时不会触发）。
    const fit = Math.min(
      1,
      logicalW / drawW,
      logicalH / drawH,
      (width - 8) / drawW,
      (height - 4) / drawH,
    );
    drawW *= fit;
    drawH *= fit;
    return { left: (width - drawW) / 2, top: (height - drawH) / 2, width: drawW, height: drawH };
  }

  function pointerNormal(x, y) {
    // 逐帧后端的命中掩膜/取景按整个内容区归一化（和主进程 characterMetrics 对齐），
    // 不能再用 mesh 的 spriteRect，否则单击会落在角色旁边被吞掉。
    // P67-S5：Live2D 也按整个内容区画（fit 到窗口），主进程在 live2d 后端同样用满窗映射。
    // P68-S2：小鲸鱼画在整窗画布上（掩膜按整窗归一化），同样用满窗坐标。
    if (backend === 'frame' || backend === 'live2d' || backend === 'hybrid' || backend === 'whale' || petForm === 'whale') {
      return { nx: x / (window.innerWidth || 300), ny: y / (window.innerHeight || 340) };
    }
    const rect = spriteRect();
    return { nx: (x - rect.left) / rect.width, ny: (y - rect.top) / rect.height };
  }

  // ── P67-S5：皮肤语义动作 / 表情（frame 与 live2d 两套后端同一张表）─────────
  function skinDoc() {
    return model && model.skin && typeof model.skin === 'object' ? model.skin : null;
  }

  function skinActions() {
    const skin = skinDoc();
    return skin && skin.actions && typeof skin.actions === 'object' ? skin.actions : {};
  }

  function skinActionFor(semantic) {
    const table = skinActions();
    const entry = table[String(semantic || '')];
    return entry && typeof entry === 'object' ? entry : null;
  }

  function skinExpressionFor(semantic) {
    const skin = skinDoc();
    const table = skin && skin.expressions && typeof skin.expressions === 'object' ? skin.expressions : {};
    return String(table[String(semantic || '')] || '');
  }

  /** 换后端过渡毫秒（皮肤契约 transition.ms → 设置 skin.transitionMs → 200）。 */
  function skinTransitionMs() {
    const skin = skinDoc();
    const fromSkin = skin && skin.transition && Number(skin.transition.ms);
    const fromSettings = settings && settings.skin && Number(settings.skin.transitionMs);
    const ms = Number.isFinite(fromSkin) ? fromSkin : (Number.isFinite(fromSettings) ? fromSettings : 200);
    return Math.max(0, Math.min(1000, ms));
  }

  // ── P67-S5：Live2D 语义动作/表情（帧包动作已由 frame-engine 播，这里只动 Live2D）──
  let lastLive2dAction = '';
  let live2dExpressionTimer = null;

  function live2dPerform(action, expression, options) {
    if (backend !== 'live2d' || !character) return false;
    if (motionLayerActive()) return false; // 动作图视频层可见：旧 Live2D/hybrid 动作让位（yield 后可见性恢复，旧路径照常）
    const opts = options && typeof options === 'object' ? options : {};
    const semantic = String(action || '');
    let played = false;
    if (semantic && typeof character.playAction === 'function' && (opts.force === true || semantic !== lastLive2dAction)) {
      played = character.playAction(semantic) === true;
      if (played) lastLive2dAction = semantic;
    }
    if (expression && typeof character.setExpression === 'function') {
      character.setExpression(expression);
      if (live2dExpressionTimer) { clearTimeout(live2dExpressionTimer); live2dExpressionTimer = null; }
      const hold = Number(opts.holdMs) > 0 ? Number(opts.holdMs) : 0;
      if (hold > 0) {
        live2dExpressionTimer = setTimeout(() => {
          live2dExpressionTimer = null;
          if (backend === 'live2d' && character && typeof character.clearExpression === 'function') {
            try { character.clearExpression(); } catch {}
          }
        }, Math.min(10000, hold));
      }
    }
    return played;
  }

  /** P70-S5：混合层当前在前台的是谁（frame/live2d），不读设置、只读引擎实际状态。 */
  function hybridLayer() {
    if (backend !== 'hybrid' || !character || typeof character.getMetrics !== 'function') return '';
    try {
      const metrics = character.getMetrics();
      return metrics && metrics.activeLayer ? String(metrics.activeLayer) : '';
    } catch {
      return '';
    }
  }

  /** P70-S5：混合后端的语义动作入口（路由在 hybrid-engine，character 不重复判定）。 */
  function hybridPerform(semantic, options) {
    if (backend !== 'hybrid' || !character || typeof character.perform !== 'function') return false;
    if (motionLayerActive()) return false; // 动作图视频层可见：旧 hybrid 动作让位
    try {
      return character.perform(String(semantic || 'idle'), options && typeof options === 'object' ? options : {}) === true;
    } catch {
      return false;
    }
  }

  // ── P70-S7：运行中失败 → 本层安全待机 / 换后端；renderer 上报，主进程记录并给安全目标 ──
  function sendRuntimeEvent(payload) {
    try { api.runtimeFailure?.(payload); } catch {}
  }

  /** 记录一条失败（去重/限频/熔断由 runtimeTracker 做）；返回 record 结果（含 event/blocked）。 */
  function reportRuntimeFailure(detail, flags) {
    if (!runtimeTracker || !runtimeFallback) return null;
    // P72-S2 后续：动作图视频层可见时，旧 flash frame 画布被隐藏，它的动作/渲染失败不再记入旧熔断/回退（否则缺 clip 会触发旧 backoff / 回退 pro）。
    if (motionLayerActive() && String((detail && detail.layer) || backend || '') === 'frame') return null;
    const payload = { ...(detail && typeof detail === 'object' ? detail : {}), ...(flags && typeof flags === 'object' ? flags : {}) };
    if (!payload.layer) payload.layer = backend || 'renderer';
    if (!payload.backend) payload.backend = backend || '';
    const result = runtimeTracker.record(payload, runtimeNow());
    if (result && result.accepted) {
      runtimeLastFailure = { ...result.event };
      sendRuntimeEvent({ kind: 'failure', ...result.event });
    }
    return result;
  }

  function runtimeNow() {
    return Date.now();
  }

  /** 层内回退/换后端的结果事件（页面据此显示“退到了哪”）。 */
  function reportRuntimeFallback(from, to, reason, action) {
    if (!runtimeFallback || typeof runtimeFallback.normalizeFallback !== 'function') return null;
    const info = runtimeFallback.normalizeFallback({ from, to, reason, action }, runtimeNow());
    if (!info) return null;
    runtimeFallbackCount += 1;
    sendRuntimeEvent({ kind: 'fallback', ...info });
    return info;
  }

  /**
   * 后端级失败：renderer 先上报主进程，主进程按自己看到的后端/可用层发回 pet:runtime-fallback；
   * 400ms 没收到（或主进程不在）就本地按同一条链退，保证不卡死；重复请求会被 pending 拦住。
   */
  function requestRuntimeFallback(event) {
    if (motionLayerActive()) return false; // 动作图视频层可见：不做旧后端回退（motion 自己的错误走 pet:motion-error → motionFallbackToLegacy）
    if (petForm === 'whale' || !modelStarted || !model || switchingBackend) return false;
    if (runtimeFallbackPending) return false;
    const code = String(event && event.code || 'render-stalled');
    runtimeFallbackPending = { code, layer: String(event && event.layer || ''), at: runtimeNow() };
    if (runtimeFallbackTimer) clearTimeout(runtimeFallbackTimer);
    runtimeFallbackTimer = setTimeout(() => {
      runtimeFallbackTimer = null;
      const pending = runtimeFallbackPending;
      runtimeFallbackPending = null;
      if (!pending) return;
      void applyRuntimeFallback('', pending.code, pending.layer);
    }, RUNTIME_FALLBACK_WAIT_MS);
    runtimeFallbackTimer.unref?.();
    return true;
  }

  function maybeRequestBackendFallback(result, fallbackDetail) {
    if (!runtimeFallback) return false;
    const event = result && result.event ? result.event : (fallbackDetail || {});
    if (event.startup === true || event.recovering === true) return false;
    if (runtimeFallback.failureLevel(event) !== 'backend') return false;
    return requestRuntimeFallback(event);
  }

  /**
   * 真正换后端：先用主进程给的 target（可用且不是当前后端），否则按
   * live2d/frame 互为退路 → 内置 mesh → placeholder 逐级退，不白屏、不原地重建。
 * P72-S9：旧跨皮肤链（genzai-whale/aboutme/whale-maid）已归档；这里只执行当前 skin payload 里的后端，
 * 不可用时同皮肤内回退 → mesh → placeholder 占位（不白屏）。
   */
  async function applyRuntimeFallback(target, code, failedLayer) {
    if (!runtimeFallback) return false;
    // 动作图视频层可见：取消/忽略旧后端回退（不把 flash 的旧帧包回退成别的后端；motion 仍由运行时/主进程负责收敛）。
    if (motionLayerActive()) {
      runtimeFallbackPending = null;
      if (runtimeFallbackTimer) { clearTimeout(runtimeFallbackTimer); runtimeFallbackTimer = null; }
      return false;
    }
    if (petForm === 'whale' || !modelStarted || !model) return false;
    if (switchingBackend) return false;
    runtimeFallbackPending = null;
    if (runtimeFallbackTimer) { clearTimeout(runtimeFallbackTimer); runtimeFallbackTimer = null; }
    const now = runtimeNow();
    const rawAvailable = backendAvailability(model);
    const blocked = (name) => Boolean(runtimeTracker && runtimeTracker.isLayerBlocked(name, now));
    // hybrid-no-layer = 两层都已判死：直接走内置备用形象，别在坏包/坏模型上反复重建。
    const bothHybridDead = String(code || '') === 'hybrid-no-layer';
    const available = {
      frame: Boolean(!bothHybridDead && rawAvailable.frame && !blocked('frame')),
      live2d: Boolean(!bothHybridDead && rawAvailable.live2d && !blocked('live2d')),
      mesh: Boolean(window.PetEngine && typeof window.PetEngine.createCharacter === 'function' && !blocked('mesh')),
    };
    const from = backend || '';
    let next = String(target || '');
    const usable = next === 'mesh' ? available.mesh : ((next === 'frame' || next === 'live2d') ? available[next] : false);
    if (!usable || next === from) {
      next = runtimeFallback.pickRecoveryBackend({
        layer: String(failedLayer || (bothHybridDead ? 'hybrid' : 'renderer')),
        current: from,
        available,
      });
    }
    if (next === from && next !== 'placeholder') next = runtimeFallback.pickRecoveryBackend({ layer: 'renderer', current: from, available });
    runtimeFallbackOverride = { backend: next, reason: String(code || ''), until: now + RUNTIME_OVERRIDE_MS };
    if (next === 'placeholder') {
      try { character?.dispose(); } catch {}
      character = null;
      placeholder = null;
      backend = '';
      runtimeFallbackOverride.backend = 'placeholder';
      startPlaceholder();
      reportRuntimeFallback(from, 'placeholder', code, '');
      return true;
    }
    const switched = await switchBackendTo(next, `runtime:${code || failedLayer || 'fallback'}`);
    const after = backend || 'placeholder';
    runtimeFallbackOverride.backend = after;
    if (switched || after !== from) reportRuntimeFallback(from, after, code, '');
    return Boolean(switched);
  }

  /** 纯帧层结构化失败（frame-engine onFailure）：动作失败退待机；待机/渲染失败换后端。 */
  function handleFrameFailure(detail) {
    if (motionLayerActive()) return; // 动作图视频层可见：旧帧引擎内部失败不进旧回退/熔断
    const src = detail && typeof detail === 'object' ? detail : {};
    const event = {
      code: String(src.code || 'frame-action-error'),
      layer: 'frame',
      action: String(src.action || ''),
      clip: String(src.clip || src.action || ''),
      role: String(src.role || ''),
      reason: String(src.reason || 'unknown'),
      backend: 'frame',
    };
    const result = reportRuntimeFailure(event, {});
    if (result && result.accepted) {
      try { console.warn(`[pet-frame] 运行失败 ${event.code}${event.action ? ' / ' + event.action : ''}${event.role ? ' / ' + event.role : ''}`); } catch {}
    }
    const level = runtimeFallback ? runtimeFallback.failureLevel(result && result.event ? result.event : event) : 'action';
    if (level === 'backend') {
      maybeRequestBackendFallback(result, event);
      return;
    }
    if (level === 'action' && backend === 'frame') {
      const metrics = frameMetrics();
      const currentAction = metrics ? String(metrics.action || '') : '';
      if (currentAction && currentAction !== 'idle') {
        try { character?.setAction?.('idle', { force: true, reason: `runtime:${event.code}` }); } catch {}
        reportRuntimeFallback('frame', 'idle', event.code, event.action);
      }
    }
  }

  /** 纯 Live2D 后端运行中渲染失败：上报并换帧包/备用形象（不在这里重试同一坏模型）。 */
  function handleLive2dRuntimeError() {
    const result = reportRuntimeFailure({ code: 'live2d-render-failed', layer: 'live2d', reason: 'render', backend: 'live2d' }, {});
    if (result && result.accepted) {
      try { console.warn('[pet-live2d] 运行中渲染失败'); } catch {}
    }
    maybeRequestBackendFallback(result, { code: 'live2d-render-failed', layer: 'live2d', backend: 'live2d' });
  }

  /**
   * 混合层回调：非 fatal 只记诊断（hybrid 自己已做层内回退，onFallback 会报“退到了哪”）；
   * fatal（两层都不可用）才交给 app 级换安全后端。
   */
  function handleHybridError(error, layer, detail) {
    const info = detail && typeof detail === 'object' ? detail : null;
    if (!info) return;
    if (info.fatal === true) {
      const fatalEvent = { code: 'hybrid-no-layer', layer: 'hybrid', action: String(info.action || ''), reason: 'both-layers', backend: 'hybrid' };
      const fatalResult = reportRuntimeFailure(fatalEvent, {});
      if (fatalResult && fatalResult.accepted) {
        try { console.warn('[pet-hybrid] 两层运行中失败，换安全后端'); } catch {}
      }
      maybeRequestBackendFallback(fatalResult, fatalEvent);
      return;
    }
    const event = {
      code: String(info.code || (layer === 'live2d' ? 'live2d-render-failed' : 'frame-action-error')),
      layer: layer === 'live2d' ? 'live2d' : 'frame',
      action: String(info.action || ''),
      role: String(info.role || ''),
      reason: String(info.reason || 'unknown'),
      backend: 'hybrid',
    };
    const result = reportRuntimeFailure(event, {});
    if (result && result.accepted) {
      try { console.warn(`[pet-hybrid] 运行失败 ${event.code}${event.action ? ' / ' + event.action : ''}（layer=${event.layer}）`); } catch {}
    }
  }

  function backendFailureCode(name) {
    if (name === 'hybrid') return 'hybrid-no-layer';
    if (name === 'live2d') return 'live2d-create-failed';
    if (name === 'frame') return 'frame-create-failed';
    return 'mesh-create-failed';
  }

  function reportBackendStartFailure(name, flags) {
    const layer = name === 'hybrid' || name === 'frame' || name === 'live2d' || name === 'mesh' ? name : 'renderer';
    return reportRuntimeFailure({
      code: backendFailureCode(name),
      layer,
      reason: 'create',
      backend: name === 'placeholder' ? '' : name,
    }, flags && typeof flags === 'object' ? flags : { startup: true });
  }

  /** 语义动作 → 当前后端（frame 用 skin.actions.frame；live2d 用 motion group 映射）。 */
  function playCharacterAction(semantic, fallbackFrame, options) {
    const entry = skinActionFor(semantic);
    if (backend === 'live2d') return live2dPerform(semantic, '', options);
    if (backend === 'hybrid') return hybridPerform(semantic, options);
    if (backend === 'frame') {
      const frame = (entry && entry.frame) || fallbackFrame || 'idle';
      return frameSetAction(frame, options);
    }
    return null;
  }

  // ── 9 相位 / 表情 / 气泡（S3）───────────────────────────────────────────
  // P67-S5：相位 → 皮肤语义（Live2D 用；帧包仍走 manifest.phaseActions）。
  const PHASE_LIVE2D_ACTION = {
    idle: 'idle', waiting: 'idle', asking: 'idle', queued: 'idle',
    thinking: 'work', tool: 'work', helper: 'work',
    done: 'done', failed: 'scared', caught: 'caught', peek: 'peek',
  };
  const PHASE_LIVE2D_EXPRESSION = {
    thinking: 'think', tool: 'sweat', waiting: 'question', asking: 'question', queued: 'question',
    done: 'happy', failed: 'sweat', caught: 'shy', peek: 'sleep',
  };

  function applyPhase(phase, options) {
    if (!phaseCtl) return false;
    const flag = options && typeof options === 'object' ? options : {};
    const result = phaseCtl.apply(phase, nowMs(), {
      force: flag.force === true,
    });
    if (result.ok && backend === 'frame') {
      frameSetAction(frameMappedPhase(phase), { force: flag.force === true, reason: `phase:${phase}` });
    } else if (result.ok && backend === 'live2d') {
      live2dPerform(
        PHASE_LIVE2D_ACTION[phase] || 'idle',
        skinExpressionFor(PHASE_LIVE2D_EXPRESSION[phase] || ''),
        { force: false },
      );
    } else if (result.ok && backend === 'hybrid') {
      // 混合：语义动作交给 hybrid 路由；表情语义也交给它（是否走 Live2D 由 skin.hybrid.expressions 决定）。
      hybridPerform(PHASE_LIVE2D_ACTION[phase] || 'idle', {
        force: flag.force === true,
        reason: `phase:${phase}`,
        expression: PHASE_LIVE2D_EXPRESSION[phase] || '',
      });
    }
    return result.ok === true;
  }

  function playCaught() {
    if (backend === 'frame') frameSetAction('scared', { force: true, reason: 'caught' });
    if (backend === 'live2d') live2dPerform('caught', skinExpressionFor('shy'), { force: true, holdMs: 3200 });
    if (backend === 'hybrid') {
      hybridPerform('caught', { force: true, reason: 'caught', holdMs: 3200, expression: 'shy' });
    }
    if (!phaseCtl) return false;
    phaseCtl.playCaught(nowMs());
    return true;
  }

  /** 矢量表情层：脸红 / 流汗 / 星星 / 问号 / 思考省略号（不额外素材）。 */
  function drawEmote(pose, at) {
    if (!emoteCtx) return;
    // 逐帧动作已自带表情；矢量表情层按 mesh 的头/身比例定位，在 frame 上会错位，直接关掉。
    // P70-S5：混合后端在帧包层显示时同样关掉（回 Live2D 层再按原样画）。
    if (backend === 'frame' || (backend === 'hybrid' && hybridLayer() === 'frame')) {
      emoteCtx.clearRect(0, 0, emoteCanvas.width, emoteCanvas.height);
      return;
    }
    const width = window.innerWidth || 300;
    const height = window.innerHeight || 340;
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    if (emoteCanvas.width !== Math.round(width * dpr) || emoteCanvas.height !== Math.round(height * dpr)) {
      emoteCanvas.width = Math.round(width * dpr);
      emoteCanvas.height = Math.round(height * dpr);
    }
    emoteCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    emoteCtx.clearRect(0, 0, width, height);
    const expression = pose && typeof pose.expression === 'string' ? pose.expression : 'normal';
    if (expression === 'normal' || expression === 'open') return;
    if (expression === 'closed') return;
    const rect = spriteRect();
    const px = (nx) => rect.left + nx * rect.width;
    const py = (ny) => rect.top + ny * rect.height;
    const t = at / 1000;
    const pulse = reducedMotion ? 0.85 : 0.72 + 0.28 * Math.sin(t * 2.6);
    const ctx = emoteCtx;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (expression === 'blush') {
      for (const nx of [0.335, 0.665]) {
        ctx.beginPath();
        ctx.ellipse(px(nx), py(0.392), rect.width * 0.052, rect.height * 0.018, 0, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 122, 146, ${0.22 + 0.18 * pulse})`;
        ctx.fill();
      }
    } else if (expression === 'sweat') {
      const cx = px(0.735);
      const cy = py(0.185) + (reducedMotion ? 0 : Math.sin(t * 1.8) * rect.height * 0.004);
      const r = rect.width * 0.022;
      ctx.beginPath();
      ctx.moveTo(cx, cy - r * 2.1);
      ctx.quadraticCurveTo(cx + r * 1.15, cy - r * 0.2, cx, cy + r);
      ctx.quadraticCurveTo(cx - r * 1.15, cy - r * 0.2, cx, cy - r * 2.1);
      ctx.fillStyle = 'rgba(132, 193, 255, 0.88)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(70, 130, 200, 0.55)';
      ctx.lineWidth = Math.max(1, rect.width * 0.006);
      ctx.stroke();
    } else if (expression === 'star') {
      const stars = [
        [0.22, 0.135, 0.045], [0.78, 0.115, 0.038], [0.29, 0.035, 0.028], [0.71, 0.03, 0.024],
      ];
      for (let index = 0; index < stars.length; index += 1) {
        const [nx, ny, size] = stars[index];
        const alpha = reducedMotion ? 0.88 : 0.55 + 0.45 * Math.sin(t * 3 + index * 1.7);
        drawStar(ctx, px(nx), py(ny), rect.width * size, `rgba(255, 213, 92, ${0.55 + 0.35 * alpha})`);
      }
    } else if (expression === 'question') {
      const size = Math.round(rect.width * 0.15);
      ctx.font = `700 ${size}px ui-sans-serif, "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(150, 192, 255, 0.95)';
      ctx.strokeStyle = 'rgba(40, 70, 120, 0.45)';
      ctx.lineWidth = Math.max(1, rect.width * 0.008);
      const bob = reducedMotion ? 0 : Math.sin(t * 2.2) * rect.height * 0.005;
      ctx.strokeText('?', px(0.76), py(0.10) + bob);
      ctx.fillText('?', px(0.76), py(0.10) + bob);
    } else if (expression === 'dots') {
      const dots = [[0.205, 0.17, 0.012], [0.255, 0.135, 0.016], [0.315, 0.10, 0.021]];
      for (let index = 0; index < dots.length; index += 1) {
        const [nx, ny, r] = dots[index];
        const alpha = reducedMotion ? 0.85 : 0.35 + 0.65 * Math.max(0, Math.sin(t * 2.4 - index * 0.8));
        ctx.beginPath();
        ctx.arc(px(nx), py(ny), rect.width * r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(168, 195, 255, ${alpha})`;
        ctx.fill();
      }
    }
    ctx.restore();
  }

  function drawStar(ctx, x, y, radius, color) {
    const inner = radius * 0.42;
    ctx.beginPath();
    for (let index = 0; index < 8; index += 1) {
      const angle = -Math.PI / 2 + (index * Math.PI) / 4;
      const r = index % 2 === 0 ? radius : inner;
      const sx = x + Math.cos(angle) * r;
      const sy = y + Math.sin(angle) * r;
      if (index === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  /**
   * P71-S4 R14：把共用特效层画到 #emote 上（在既有矢量表情层之后；drawEmote 已经清过屏）。
   * 不自己清屏，避免把脸红/问号/省略号那层擦掉；到秒后 fxRuntime 自动过期。
   */
  function drawExpressionFx(at) {
    if (!emoteCtx || !fxRuntime) return false;
    const width = window.innerWidth || 300;
    const height = window.innerHeight || 340;
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    if (emoteCanvas.width !== Math.round(width * dpr) || emoteCanvas.height !== Math.round(height * dpr)) {
      emoteCanvas.width = Math.round(width * dpr);
      emoteCanvas.height = Math.round(height * dpr);
    }
    emoteCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 粗定位：pro（Live2D/混合）脸在窗口中部偏上；闪版（帧包 300×340 取景）头更靠上；鲸鱼另画。
    const faceY = backend === 'frame' ? 0.30
      : (backend === 'live2d' || backend === 'hybrid') ? 0.39
        : (petForm === 'whale' ? 0.34 : 0.36);
    try {
      return fxRuntime.draw(emoteCtx, { at, width, height, reducedMotion, faceY });
    } catch {
      return false;
    }
  }

  function hitTest(clientX, clientY) {
    const point = pointerNormal(clientX, clientY);
    // P68-S2：鲸鱼形态用鲸鱼自己的 256×256 掩膜（包围盒 ≠ 整窗，别套人形命中盒）。
    if (petForm === 'whale' && whaleCtl) return whaleCtl.hitTest(point.nx, point.ny);
    if (character) return character.hitTest(point.nx, point.ny);
    if (placeholder) {
      return point.nx >= 0.08 && point.nx <= 0.92 && point.ny >= 0.06 && point.ny <= 0.96;
    }
    return false;
  }

  function regionAt(nx, ny) {
    // P68-S2：鲸鱼只有一区 body（整只鲸鱼），不硬套 face/head/tail/feet。
    if (petForm === 'whale') return 'body';
    // P67-S2 R7：优先用帧包 manifest.hit.parts（head/face/body/tail/feet）。
    // 注意：调用方（mousedown/hitTest）已经先用 alpha 掩膜确认点在她身上，
    // 这里只决定“是哪个部位”；点空/未知部位再走旧 fallback（head/body）。
    const parts = model && model.framePack && model.framePack.manifest
      && model.framePack.manifest.hit && Array.isArray(model.framePack.manifest.hit.parts)
      ? model.framePack.manifest.hit.parts
      : null;
    if (parts && window.PetGesture && typeof window.PetGesture.partAt === 'function') {
      const part = window.PetGesture.partAt(nx, ny, parts);
      if (part) return part;
    }
    if ((backend === 'frame' || backend === 'hybrid') && character && typeof character.regionAt === 'function') {
      return character.regionAt(nx, ny) || 'body';
    }
    const boxes = model && model.manifest && Array.isArray(model.manifest.hitboxes) ? model.manifest.hitboxes : [];
    const box = window.PetHitbox && typeof window.PetHitbox.hitboxPick === 'function'
      ? window.PetHitbox.hitboxPick(boxes, nx, ny)
      : null;
    return box ? String(box.id || 'body') : 'body';
  }

  function updateInteractive(next) {
    const wanted = forceThrough ? false : Boolean(next);
    if (wanted === interactive) return;
    interactive = wanted;
    canvas.style.cursor = interactive ? (dragging ? 'grabbing' : 'grab') : 'default';
  }

  // ── P67-S1：移动/走路观感（程序化小步，不加素材）──────────────────────────
  // 主进程移动窗口时发 pet:scene 'walk'；这里让整层画布轻微上下 bob + 左右摆 + 倾，
  // 看起来像迈小步，而不是被窗口平移。prefers-reduced-motion 时完全不动。
  // P67-S2 R5：同一个 transform 再叠加“看鼠标/靠近/被吓到”的小幅位移；
  // 光标离开时用缓动视线收回，不是每帧清零（避免眼神突然回正）。
  function reactionTransform(now) {
    if (!reactionMotion) return '';
    const total = Math.max(1, reactionMotion.until - reactionMotion.start);
    if (now >= reactionMotion.until) { reactionMotion = null; return ''; }
    const p = Math.min(1, Math.max(0, (now - reactionMotion.start) / total));
    const decay = 1 - p;
    const wobble = Math.sin(p * Math.PI * 6) * decay;
    const fixed = (value) => Number(value).toFixed(2);
    switch (reactionMotion.kind) {
      case 'pat': return `translateY(${fixed(2.2 * decay)}px) scale(${fixed(1 - 0.012 * decay)}, ${fixed(1 - 0.02 * decay)})`;
      case 'poke': return `translateY(${fixed(-7 * decay)}px)`;
      case 'tickle': return `translateX(${fixed(wobble * 3)}px) rotate(${fixed(wobble * 1.6)}deg)`;
      case 'tail': return `translateX(${fixed(-2.5 * decay)}px) rotate(${fixed(-3 * decay)}deg)`;
      case 'hold': return `translateY(${fixed(-5 * decay)}px) scale(${fixed(1 + 0.02 * decay)})`;
      case 'dizzy': return `rotate(${fixed(wobble * 4.5)}deg)`;
      case 'startle': return `translateY(${fixed(-13 * decay)}px) scale(${fixed(1 + 0.025 * decay)})`;
      case 'happy': return `translateY(${fixed(-6 * Math.abs(Math.sin(p * Math.PI * 2)))}px)`;
      case 'angry': return `translateX(${fixed(wobble * 3.4)}px)`;
      case 'shy': return `translateX(${fixed(-3 * decay)}px) rotate(${fixed(-1.6 * decay)}deg)`;
      case 'right': return `rotate(${fixed(wobble * 2)}deg)`;
      default: return '';
    }
  }

  function startReactionMotion(kind) {
    // 必须用本渲染进程的 performance.now()，不能混用事件带来的时间戳：
    // 鼠标快划的 pet:cursor 事件 at 来自主进程 epoch 毫秒，而 requestAnimationFrame
    // 给的是相对 performance 时间；混用会让 reactionMotion 永远不过期（吓一跳后悬空）。
    // 反应的抬头/跳一下从“收到反应的这一刻”开始计时。
    const start = nowMs();
    reactionMotion = { kind: String(kind || 'poke'), start, until: start + (kind === 'startle' ? 700 : 650) };
  }

  function applyStageMotion(now) {
    if (!stage) return;
    // P68-S2：鲸鱼形态的呼吸/摆尾画在 canvas 里，整层不跟光标/走路做 transform（不然鲸鱼会晃）。
    if (petForm === 'whale') {
      if (lastStageTransform) {
        stage.style.transform = '';
        lastStageTransform = '';
      }
      return;
    }
    if (reducedMotion) {
      if (lastStageTransform) {
        stage.style.transform = '';
        lastStageTransform = '';
      }
      return;
    }
    let transform = '';
    if (walking) {
      const t = Math.max(0, (now - walkStartedAt) / 1000);
      const bob = -Math.abs(Math.sin(t * 9.1)) * WALK_BOB_PX;
      const sway = Math.sin(t * 4.55) * WALK_SWAY_PX;
      const lean = Math.sin(t * 9.1) * WALK_LEAN_DEG;
      transform = `translate(${sway.toFixed(2)}px, ${bob.toFixed(2)}px) rotate(${lean.toFixed(2)}deg)`;
    } else {
      const ease = 0.12;
      gazeCurrent.x += (gazeTarget.x - gazeCurrent.x) * ease;
      gazeCurrent.y += (gazeTarget.y - gazeCurrent.y) * ease;
      if (Math.abs(gazeCurrent.x) < 0.002) gazeCurrent.x = 0;
      if (Math.abs(gazeCurrent.y) < 0.002) gazeCurrent.y = 0;
      const near = proximity === 'near' ? 1 : 0;
      const tx = gazeCurrent.x * 2.6;
      const ty = gazeCurrent.y * 1.8 - near * 1.2;
      const rot = gazeCurrent.x * 0.9;
      const scale = 1 + near * 0.012;
      const round = (value) => Math.round(value * 100) / 100;
      transform = `translate(${round(tx)}px, ${round(ty)}px) rotate(${round(rot)}deg) scale(${round(scale)})`;
      const extra = reactionTransform(now);
      if (extra) transform = `${transform} ${extra}`;
    }
    if (transform === lastStageTransform) return;
    lastStageTransform = transform;
    stage.style.transformOrigin = '50% 100%';
    stage.style.transform = transform;
  }

  // 只读调试钩子：smoke/地面自检用，不暴露 Electron/Node。
  window.PetWalkState = () => ({
    walking,
    reducedMotion,
    startedAt: walkStartedAt,
    transform: stage ? stage.style.transform : '',
  });
  // R5：光标/视线调试钩子（smoke 的 gaze/startle 场景用）。
  window.PetGazeState = () => ({
    gaze: { x: gazeTarget.x, y: gazeTarget.y },
    current: { x: Math.round(gazeCurrent.x * 1000) / 1000, y: Math.round(gazeCurrent.y * 1000) / 1000 },
    proximity,
    lastCursorAt,
    startleAt: Number.isFinite(startleAt) ? startleAt : 0,
    reducedMotion,
    transform: stage ? stage.style.transform : '',
    // P68-S7：待机 5 方向诊断（方向名 + 变体 load 次数；切 10 次不 load 的断言看这里）。
    variant: lastFrameVariant,
    idleVariants: (backend === 'frame' || backend === 'hybrid') && character && typeof character.getIdleVariants === 'function'
      ? character.getIdleVariants()
      : null,
    variantLoads: (backend === 'frame' || backend === 'hybrid') && character && typeof character.getMetrics === 'function'
      ? Number(character.getMetrics().variantLoads) || 0
      : 0,
    hybridLayer: hybridLayer(),
    hybridDirectionMode: backend === 'hybrid' ? hybridDirectionMode() : '',
  });
  // R6：手势调试钩子（smoke 的 pat/poke/menu/right-double/long/multi/wheel 场景用）。
  window.PetGestureState = () => ({
    machine: gestureCtl ? gestureCtl.state() : null,
    last: lastGestureEvent,
    menuOpen: menuOpenState,
    leaseActive,
    activation: gestureActivation,
    pressed,
    dragging,
    holdActive,
    rightPressed,
  });
  // P68-S2：鲸鱼形态调试钩子（smoke --whale 场景断言形态/掩膜/包围盒/停帧）。
  window.PetWhaleState = () => {
    const whaleState = whaleCtl && typeof whaleCtl.state === 'function' ? whaleCtl.state() : null;
    return {
      form: petForm,
      backend,
      maskReady: Boolean(whaleCtl && maskSent),
      paused: whalePaused,
      reducedMotion,
      menuOpen: menuOpenState,
      bounds: whaleState ? whaleState.bounds : null,
      coverage: whaleState ? whaleState.coverage : 0,
      // P70-S6：隐藏形态素材（image=水彩鲸 C880 / vector=旧矢量鲸回退）+ 回退原因。
      style: whaleState ? whaleState.style : '',
      imageReady: whaleState ? whaleState.imageReady === true : false,
      blinkReady: whaleState ? whaleState.blinkReady === true : false,
      fallbackReason: whaleState ? whaleState.fallbackReason : '',
      imageSize: whaleState ? whaleState.imageSize : null,
    };
  };
  // 测试/证据用：在指定部位里找一个“掩膜确实命中且 regionAt 判为同一部位”的点。
  // 只读；smoke 用合成鼠标时用，正常桌面不调用。
  window.PetPickPoint = (region) => {
    const wanted = String(region || 'body');
    const parts = model && model.framePack && model.framePack.manifest
      && model.framePack.manifest.hit && Array.isArray(model.framePack.manifest.hit.parts)
      ? model.framePack.manifest.hit.parts
      : null;
    const part = Array.isArray(parts) ? parts.find((item) => item && item.id === wanted) : null;
    if (!part) return null;
    const width = window.innerWidth || 300;
    const height = window.innerHeight || 340;
    const x0 = Number(part.x) + Number(part.w) * 0.2;
    const y0 = Number(part.y) + Number(part.h) * 0.2;
    const x1 = Number(part.x) + Number(part.w) * 0.8;
    const y1 = Number(part.y) + Number(part.h) * 0.8;
    for (let ny = Math.max(0.02, y0); ny <= Math.min(0.98, y1); ny += 0.01) {
      for (let nx = Math.max(0.02, x0); nx <= Math.min(0.98, x1); nx += 0.01) {
        const px = nx * width;
        const py = ny * height;
        if (!hitTest(px, py)) continue;
        if (clickRegion(nx, ny) === wanted) return { x: Math.round(px), y: Math.round(py) };
      }
    }
    return null;
  };
  // 主进程锁屏/可见性暂停用：旧入口 window.PetFrames.setPaused 不存在（真机报过 TypeError）。
  window.PetStage = {
    setPaused(value) {
      const paused = value === true;
      stagePaused = paused;
      whalePaused = paused;
      whaleCtl?.setPaused?.(paused);
      character?.setPaused?.(paused);
      if (paused) {
        walking = false;
        applyStageMotion(nowMs());
      }
    },
    isWalking() { return walking; },
    walkState() { return window.PetWalkState(); },
  };
  // P67-S5：皮肤状态/诊断（截图证据用；也方便排障时看当前后端与动作）。
  window.PetSkin = {
    state() {
      const info = frameMetrics();
      const skin = skinDoc();
      const isHybrid = Boolean(info && info.backend === 'hybrid');
      const live2dLike = Boolean(info && (info.backend === 'live2d' || isHybrid));
      const hybridInfo = isHybrid && info.hybrid && typeof info.hybrid === 'object' ? info.hybrid : null;
      return {
        backend,
        // P70-S5：混合时真正在前台的是哪一层；帧/Live2D/占位就是 backend 本身。
        activeLayer: isHybrid ? String(info.activeLayer || '') : backend,
        motion: live2dLike ? String(info.motion || '') : (info ? String(info.action || '') : ''),
        frameAction: info ? String(info.action || '') : '',
        expression: live2dLike ? String(info.expression || '') : '',
        live2dModel: live2dLike && info && Number(info.modelWidth) > 0 ? `${info.modelWidth}x${info.modelHeight}` : '',
        blinkDisabled: info ? info.blinkDisabled === true : false,
        fallbackReason: isHybrid ? String(info.fallbackReason || '') : '',
        hybrid: isHybrid ? {
          activeLayer: String(info.activeLayer || ''),
          fading: info.fading === true,
          live2dUsable: Boolean(hybridInfo && hybridInfo.live2dUsable),
          frameUsable: Boolean(hybridInfo && hybridInfo.frameUsable),
          directions: hybridInfo ? String(hybridInfo.directions || '') : '',
          expressions: hybridInfo ? String(hybridInfo.expressions || '') : '',
          mouth: hybridInfo ? String(hybridInfo.mouth || '') : '',
          talking: info.talking === true,
          direction: String(info.direction || ''),
          fallbackReason: String(info.fallbackReason || ''),
          pendingFrame: info.pendingFrame || null,
        } : null,
        skin: skin ? { id: skin.id, backend: skinBackendPref(), transitionMs: skinTransitionMs(), fallback: String(skin.fallback || 'frame') } : null,
        // P70-S7：运行中失败/回退诊断（只事件码/层/动作；不含正文/路径/token）。
        runtime: {
          lastFailure: runtimeLastFailure ? { ...runtimeLastFailure } : null,
          fallbackCount: runtimeFallbackCount,
          override: runtimeFallbackOverride ? { ...runtimeFallbackOverride } : null,
          pending: runtimeFallbackPending ? { ...runtimeFallbackPending } : null,
          blockedFrameIdle: runtimeTracker ? runtimeTracker.isLayerBlocked('frame', runtimeNow()) : false,
          watchdog: renderWatchdog && typeof renderWatchdog.state === 'function' ? renderWatchdog.state(nowMs()) : null,
        },
        debug: character && typeof character.getDebug === 'function' ? character.getDebug() : null,
      };
    },
    /** 诊断/证据用：立即切后端（页面正常走 settings.skin.backend 热应用）。 */
    switchBackend(name) {
      return switchBackendTo(String(name || ''), 'debug');
    },
  };

  function sendPointer(event) {
    const point = pointerNormal(event.clientX, event.clientY);
    const inside = hitTest(event.clientX, event.clientY);
    lastPointer = { x: point.nx, y: point.ny, active: inside };
    if (driver) {
      driver.input({ type: 'pointer', x: point.nx, y: point.ny, active: inside, at: nowMs() });
    } else if (character) {
      character.setPointer(point.nx, point.ny, inside);
    }
    if (!forceThrough) updateInteractive(inside);
    return { point, inside };
  }

  // ── P67-S2 R5：全屏光标 → 视线/靠近/被吓 ─────────────────────────────────
  // 主进程把屏幕光标归一化后发来（20–30Hz）；这里只做“看/靠近/吓一跳”的观感，
  // 真正“凑近走过去”仍由 S1 behavior.js 按真实光标决定。reduced-motion 下降频、不吓。
  function triggerStartle(at) {
    if (backend === 'frame') frameSetAction('scared', { force: true, reason: 'cursor-startle' });
    if (backend === 'live2d') live2dPerform('startle', skinExpressionFor('sweat'), { force: true, holdMs: 2200 });
    if (backend === 'hybrid') {
      hybridPerform('startle', { force: true, reason: 'cursor-startle', holdMs: 2200, expression: 'sweat' });
    }
    startReactionMotion('startle');
    api.action('startle', { region: 'body', at, source: 'cursor' });
    lastGestureEvent = { reaction: 'startle', source: 'cursor', at };
  }

  function onCursor(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.active !== true) {
      gazeTarget = { x: 0, y: 0 };
      proximity = 'far';
      cursorPrev = null;
      return;
    }
    const at = Number(payload.at) || nowMs();
    // reduced-motion：即使主进程没降频，renderer 也最多 5Hz 更新视线。
    if (reducedMotion && at - lastCursorAt < 200) return;
    lastCursorAt = at;
    const point = { x: Number(payload.x), y: Number(payload.y) };
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    const content = { width: window.innerWidth || 300, height: window.innerHeight || 340 };
    const features = window.PetGesture && typeof window.PetGesture.cursorFeatures === 'function'
      ? window.PetGesture.cursorFeatures({ point, content, prev: cursorPrev, at, reducedMotion })
      : null;
    cursorPrev = { x: point.x, y: point.y, at };
    if (!features) return;
    const interaction = interactionSettings();
    if (interaction.gaze !== false) {
      gazeTarget = features.gaze;
      proximity = interaction.proximity === false ? 'far' : features.proximity;
      if (driver) {
        // mesh/live2d 的视线由 driver 的 pointer 驱动；逐帧后端只吃上面的 transform。
        driver.input({
          type: 'pointer',
          x: Math.max(0, Math.min(1, point.x)),
          y: Math.max(0, Math.min(1, point.y)),
          active: true,
          at,
        });
      }
    } else {
      gazeTarget = { x: 0, y: 0 };
      proximity = 'far';
    }
    // P67-S2 真机调参：普通甩鼠标不再频繁吓；朝她快速逼近才触发，触发后 7 秒冷却。
    const startleCooled = window.PetGesture && typeof window.PetGesture.startleReady === 'function'
      ? window.PetGesture.startleReady({ at, lastAt: startleAt })
      : at - startleAt > 7000;
    if (interaction.startle !== false && features.startle && startleCooled) {
      startleAt = at;
      triggerStartle(at);
    }
  }

  // ── 占位回退（S1 橙色小鱼，仅模型/WebGL 失败时）──────────────────────────
  function startPlaceholder() {
    try { character?.dispose(); } catch {}
    character = null;
    backend = 'placeholder';
    api.rendererBackend?.(backend);
    try { canvas.style.opacity = '1'; live2dCanvas.style.opacity = '1'; } catch {}
    let target = canvas;
    if (!target.getContext('2d')) {
      const alt = doc.createElement('canvas');
      alt.id = 'fish';
      alt.className = canvas.className || '';
      canvas.removeAttribute('id');
      canvas.style.display = 'none';
      if (canvas.parentElement) canvas.parentElement.appendChild(alt);
      target = alt;
    }
    const image = new Image();
    image.onload = () => {
      placeholder = { target, image };
      markReady();
    };
    image.onerror = () => console.error('占位小鱼加载失败');
    image.src = FALLBACK_SRC;
    const ctx = target.getContext('2d');
    if (ctx) ctx.imageSmoothingEnabled = true;
  }

  function drawPlaceholder(now) {
    if (!placeholder) return false;
    const { target, image } = placeholder;
    const width = window.innerWidth || 300;
    const height = window.innerHeight || 340;
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    if (target.width !== Math.round(width * dpr) || target.height !== Math.round(height * dpr)) {
      target.width = Math.round(width * dpr);
      target.height = Math.round(height * dpr);
    }
    const ctx = target.getContext('2d');
    if (!ctx) return false;
    const t = now / 1000;
    const side = Math.min(Math.min(width, height) * 0.72, 240) * Math.min(1, Number(settings.scale) || 0.9);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.globalAlpha = Math.max(0.2, Math.min(1, Number(settings.opacity) || 1));
    ctx.translate(width / 2, height * 0.56);
    ctx.rotate(Math.sin(t * 0.6) * 0.01);
    ctx.scale(1 + Math.sin(t * 1.4) * 0.012, 1 - Math.sin(t * 1.4) * 0.012);
    ctx.drawImage(image, -side / 2, -side / 2, side, side);
    ctx.restore();
    return true;
  }

  // ── 渲染后端：Live2D 主渲染，mesh 只做保底 ───────────────────────────────
  // mesh 的全身 sway/breath 在真机被否（整张图被扭）；保底时 deform:false，只留
  // blink / 视线 / 尾巴，画面静态得像一张立绘。
  function startMesh(info) {
    if (!info || !info.manifest || !info.rig || !window.PetEngine || typeof window.PetEngine.createCharacter !== 'function') {
      startPlaceholder();
      return;
    }
    if (character) { try { character.dispose(); } catch {} character = null; }
    try {
      character = window.PetEngine.createCharacter(canvas, {
        manifest: info.manifest,
        rig: info.rig,
        rigOverrides: info.rigOverrides,
        assetBase: info.assetBase,
        scale: settings.scale,
        opacity: settings.opacity,
        reducedMotion,
        deform: false,
        onError: (message, fatal) => {
          // P70-S7：只记事件码，不落错误正文；mesh 是最后一道保底，仍按旧逻辑 fatal 才换占位鱼。
          const result = reportRuntimeFailure({ code: 'mesh-render-failed', layer: 'mesh', reason: 'render', backend: 'mesh' }, {});
          if (result && result.accepted) {
            try { console.warn('[pet-engine] 渲染失败（mesh）'); } catch {}
          }
          if (fatal === true && !readySent) startPlaceholder();
        },
      });
    } catch (error) {
      console.error('[pet-engine] 初始化失败');
      character = null;
      startPlaceholder();
      return;
    }
    backend = 'mesh';
    api.rendererBackend?.(backend);
    canvas.style.opacity = '1';
    live2dCanvas.style.opacity = '1';
    live2dCanvas.style.display = 'none';
    canvas.style.display = 'block';
    character.setScale(settings.scale);
    character.setOpacity(settings.opacity);
    character.setReducedMotion(reducedMotion);
  }

  function startLive2D(info, settingsUrl) {
    return new Promise((resolve) => {
      const live = info.live2d && typeof info.live2d === 'object' ? info.live2d : null;
      if (!live || live.enabled !== true || !window.PetLive2D || typeof window.PetLive2D.createCharacter !== 'function') {
        resolve(false);
        return;
      }
      const url = settingsUrl || live.settingsUrl;
      const skin = info.skin && typeof info.skin === 'object' ? info.skin : null;
      // P67-S5：皮肤动作表（语义 → Cubism motion group）与表情表（语义 → expression 名）。
      const actions = skin && skin.actions && typeof skin.actions === 'object' ? skin.actions : {};
      const motions = {};
      for (const key of Object.keys(actions)) {
        const group = actions[key] && actions[key].live2d;
        if (group) motions[key] = String(group);
      }
      const expressions = skin && skin.expressions && typeof skin.expressions === 'object' ? skin.expressions : {};
      // 闭眼策略由主进程皮肤 payload 的 disableBlink 决定（有自己 Live2D 的皮肤用模型自带 EyeBlink；占位/无模型直接不可用）。
      window.PetLive2D.createCharacter(live2dCanvas, {
        coreUrl: live.coreUrl,
        settingsUrl: url,
        vendorBase: live.vendorBase,
        // P71-S5 R19：内容区随形态大小缩放 → Live2D 也按当前窗口内容区铺满取景（内层 scale 固定 1）。
        width: window.innerWidth || live.width || info.width,
        height: window.innerHeight || live.height || info.height,
        scale: settings.scale,
        opacity: settings.opacity,
        reducedMotion,
        motions,
        expressions,
        disableBlink: live.disableBlink !== false,
        modelScale: Number(live.modelScale) || 1,
        hitboxes: info.manifest && Array.isArray(info.manifest.hitboxes) ? info.manifest.hitboxes : [],
        // P70-S7：运行中渲染失败 → 结构化上报 → 主进程/本地链换帧包或备用形象（不打印错误正文/URL）。
        onError: () => handleLive2dRuntimeError(),
      }).then((created) => {
        character = created;
        backend = 'live2d';
        lastLive2dAction = '';
        api.rendererBackend?.(backend);
        canvas.style.opacity = '1';
        live2dCanvas.style.opacity = '1';
        canvas.style.display = 'none';
        live2dCanvas.style.display = 'block';
        created.setScale(settings.scale);
        created.setOpacity(settings.opacity);
        created.setReducedMotion(reducedMotion);
        console.log(`[pet-live2d] 就绪（模型 ${created.getMetrics?.().modelWidth}×${created.getMetrics?.().modelHeight}）`);
        resolve(true);
      }).catch(() => {
        console.error('[pet-live2d] 加载失败');
        resolve(false);
      });
    });
  }

  // ── P70-S5：混合后端（Live2D 实时层 + 帧包动作层）────────────────────────
  // 复用 frame-engine + live2d-engine，不造第三套渲染。两层的 canvas 同尺寸（整个内容区），
  // 协调器负责路由/淡入淡出/回退/掩膜回传；旧 frame/live2d/mesh 路径完全不动。
  function startHybrid(info) {
    return new Promise((resolve) => {
      const live = info && info.live2d && typeof info.live2d === 'object' ? info.live2d : null;
      const pack = info && info.framePack && info.framePack.ok === true && info.framePack.manifest ? info.framePack : null;
      const skin = info && info.skin && typeof info.skin === 'object' ? info.skin : null;
      const skinModelOk = Boolean(skin && skin.backends && skin.backends.live2d && skin.backends.live2d.ok === true);
      if (!window.PetHybrid || typeof window.PetHybrid.createCharacter !== 'function'
        || !pack || !window.PetFrames || !live || live.enabled !== true || !window.PetLive2D || !skinModelOk) {
        resolve(false);
        return;
      }
      if (character) { try { character.dispose(); } catch {} character = null; }
      const actions = skin && skin.actions && typeof skin.actions === 'object' ? skin.actions : {};
      const motions = {};
      for (const key of Object.keys(actions)) {
        const group = actions[key] && actions[key].live2d;
        if (group) motions[key] = String(group);
      }
      const expressions = skin && skin.expressions && typeof skin.expressions === 'object' ? skin.expressions : {};
      const width = window.innerWidth || 300;
      const height = window.innerHeight || 340;
      // 混合层按真正内容区画（和帧包同 300×340）；旧纯 Live2D 后端仍用原来的 live.width/height。
      maskSent = false;
      maskRetry = 0;
      window.PetHybrid.createCharacter({
        frameCanvas: canvas,
        live2dCanvas,
        frame: {
          manifest: pack.manifest,
          baseUrl: pack.baseUrl || 'pet-pack://pack/',
          width,
          height,
          scale: settings.scale,
          opacity: settings.opacity,
          reducedMotion,
        },
        live2d: {
          enabled: true,
          coreUrl: live.coreUrl,
          settingsUrl: live.settingsUrl,
          vendorBase: live.vendorBase,
          width,
          height,
          scale: settings.scale,
          opacity: settings.opacity,
          reducedMotion,
          motions,
          expressions,
        disableBlink: live.disableBlink !== false,
          modelScale: Number(live.modelScale) || 1,
          hitboxes: pack.manifest && Array.isArray(pack.manifest.hitboxes) ? pack.manifest.hitboxes : [],
        },
        hybrid: skin && skin.hybrid && typeof skin.hybrid === 'object' ? skin.hybrid : {},
        actions,
        transitionMs: skinTransitionMs(),
        reducedMotion,
        scale: settings.scale,
        opacity: settings.opacity,
        onMask: (mask) => {
          if (!mask) return;
          maskSent = true;
          try { api.sendHitMask?.(mask); } catch {}
          rememberMaskViewport();
        },
        onActionChange: (report) => {
          try { api.frameReport?.(report); } catch {}
        },
        // P70-S7：混合层内回退（帧↔Live2D）和两层都挂（fatal）分开报；不再把错误正文写进日志。
        onFallback: (info) => {
          if (!info || typeof info !== 'object') return;
          reportRuntimeFallback(String(info.from || ''), String(info.to || ''), String(info.reason || ''), String(info.action || ''));
        },
        onError: (error, layer, detail) => handleHybridError(error, layer, detail),
      }).then((created) => {
        character = created;
        backend = 'hybrid';
        lastLive2dAction = '';
        api.rendererBackend?.(backend);
        resetGazeVariant();
        created.setScale(settings.scale);
        created.setOpacity(settings.opacity);
        created.setReducedMotion(reducedMotion);
        const metrics = created.getMetrics ? created.getMetrics() : null;
        console.log(`[pet-hybrid] 就绪（active=${metrics && metrics.activeLayer ? metrics.activeLayer : ''}）`);
        resolve(true);
      }).catch(() => {
        console.error('[pet-hybrid] 初始化失败');
        character = null;
        resolve(false);
      });
    });
  }

  // ── 渲染后端选择（S3.5：逐帧优先；P67-S5：按皮肤 backend 选择；P70-S5：加 hybrid）──
  // 与宿主 lib/pet-config.js `pickSkinBackend()` 同一套规则（单测钉住；这里不能 import ESM）：
  //   auto   = 有合法帧包 → frame（默认，站姿/脚底 312）；没帧包才 Live2D；再 mesh
  //   frame  = 指定逐帧，缺帧包回退 Live2D/mesh；live2d = 指定 A8 模型，缺 Core/模型回退帧包
  //   hybrid = 帧包 + 皮肤 Live2D 都在才混合；缺一层退到能用的那层，再 mesh
  /** 用户/设置里的请求后端（不含主进程的 effectiveBackend 覆盖）。 */
  function requestedBackendPref(cfg) {
    const src = cfg && typeof cfg === 'object' ? cfg : settings;
    const skin = src && src.skin && typeof src.skin === 'object' ? src.skin : {};
    const pref = String(skin.backend || '');
    if (pref === 'live2d' || pref === 'frame' || pref === 'hybrid') return pref;
    const rendererPrefs = src && src.renderer && typeof src.renderer === 'object' ? src.renderer : {};
    if (rendererPrefs.backend === 'live2d') return 'live2d';
    return 'auto';
  }

  function skinBackendPref() {
    // P70-S5 phase 2：跨皮肤回退/新皮肤链的 effectiveBackend 优先（主进程按实际皮肤算好的）。
    if (['auto', 'frame', 'live2d', 'hybrid', 'mesh'].includes(effectiveBackendPref)) return effectiveBackendPref;
    return requestedBackendPref(settings);
  }

  function modelIdentityKeyFor(info) {
    const skin = info && info.skin && typeof info.skin === 'object' ? info.skin : null;
    const pack = info && info.framePack && typeof info.framePack === 'object' ? info.framePack : null;
    const live = info && info.live2d && typeof info.live2d === 'object' ? info.live2d : null;
    const actions = pack && Array.isArray(pack.actions) ? pack.actions.map((item) => String(item && item.id || '')).join(',') : '';
    return [
      skin ? String(skin.id || '') : '',
      pack ? String(pack.id || '') : '',
      pack && pack.ok === true ? '1' : '0',
      live ? String(live.settingsUrl || '') : '',
      live && live.enabled === true ? '1' : '0',
      actions.slice(0, 240),
    ].join('|');
  }

  function backendAvailability(info) {
    const pack = info && info.framePack;
    const frameReady = Boolean(pack && pack.ok === true && pack.manifest && window.PetFrames);
    const live2dReady = Boolean(info && info.live2d && info.live2d.enabled === true && window.PetLive2D);
    const skin = info && info.skin && typeof info.skin === 'object' ? info.skin : null;
    // 混合只能用“皮肤自己的”模型；没有自带 Live2D 模型就不启用 live2d/hybrid（不再有旧内置 whale-maid 回退）。
    const skinModelReady = Boolean(skin && skin.backends && skin.backends.live2d && skin.backends.live2d.ok === true);
    return {
      frame: frameReady,
      live2d: live2dReady,
      hybrid: Boolean(frameReady && live2dReady && skinModelReady && window.PetHybrid),
    };
  }

  function pickBackend(info) {
    const available = backendAvailability(info);
    const pref = skinBackendPref();
    if (pref === 'mesh') return 'mesh';
    if (pref === 'hybrid') {
      if (available.hybrid) return 'hybrid';
      if (available.frame) return 'frame';
      if (available.live2d) return 'live2d';
      return 'mesh';
    }
    if (pref === 'live2d') return available.live2d ? 'live2d' : (available.frame ? 'frame' : 'mesh');
    if (pref === 'frame') return available.frame ? 'frame' : (available.live2d ? 'live2d' : 'mesh');
    if (available.frame) return 'frame';
    if (available.live2d) return 'live2d';
    return 'mesh';
  }

  function frameMetrics() {
    return character && typeof character.getMetrics === 'function' ? character.getMetrics() : null;
  }

  function frameSetAction(name, options) {
    if (backend !== 'frame' || !character || typeof character.setAction !== 'function') return null;
    // P72-S2 后续：动作图视频层可见时，旧 flash frame 画布已被隐藏；此时跳过旧帧动作（drag/done/talk/idle…）与旧熔断/退避，
    // 不再产生 frame-clip-missing 警告或触发旧回退。窗口拖动/点击/长按仍走 window 监听 → 主进程 + 动作图自己的 interrupt。
    if (motionLayerActive()) {
      legacyMotionFrameSkipped += 1;
      return { ok: true, changed: false, skipped: 'motion-active', action: String(name || '') };
    }
    const actionId = String(name || '');
    const now = runtimeNow();
    // P70-S7：连续失败被熔断的动作不再反复喂给坏 clip —— 直接回安全待机（one-shot/循环都安全）。
    if (runtimeTracker && actionId && actionId !== 'idle' && runtimeTracker.isBlocked('frame', actionId, now)) {
      try { character.setAction('idle', { force: true, reason: 'runtime-blocked' }); } catch {}
      return { ok: false, code: 'FRAME_ACTION_BLOCKED', action: actionId, changed: false, blocked: true };
    }
    let result = null;
    try {
      result = character.setAction(actionId, options);
    } catch {
      result = { ok: false, code: 'FRAME_ACTION_THROW', action: actionId, changed: false };
    }
    if (result && result.ok === false) {
      legacyMotionFrameFailures += 1;
      const missing = result.code === 'FRAME_ACTION_UNKNOWN';
      const event = {
        code: missing ? 'frame-clip-missing' : 'frame-action-error',
        layer: 'frame',
        action: actionId,
        clip: actionId,
        role: actionId === 'idle' ? 'idle' : 'action',
        reason: missing ? 'missing' : 'unknown',
        backend: 'frame',
      };
      const recorded = reportRuntimeFailure(event, {});
      if (recorded && recorded.accepted) {
        try { console.warn(`[pet-frame] 请求动作失败 ${event.code}${actionId ? ' / ' + actionId : ''}`); } catch {}
      }
      if (actionId !== 'idle') {
        // 缺失/坏 clip → 立即回 idle（one-shot 不卡在首帧，循环动作不卡住动作状态机）。
        try { character.setAction('idle', { force: true, reason: `runtime:${event.code}` }); } catch {}
        reportRuntimeFallback('frame', 'idle', event.code, actionId);
      } else {
        maybeRequestBackendFallback(recorded, event);
      }
    } else if (result && result.ok !== false && result.changed && runtimeTracker) {
      runtimeTracker.noteSuccess('frame', actionId);
    }
    return result;
  }

  /** P68-S7：包里没有待机变体就返回 null（老包行为完全不变）。 */
  function frameIdleVariants() {
    if (backend !== 'frame' || !character || typeof character.getIdleVariants !== 'function') return null;
    const map = character.getIdleVariants();
    return map && Object.keys(map).length > 1 ? map : null;
  }

  function resetGazeVariant() {
    gazeVariantGate = null;
    lastFrameVariant = 'front';
  }

  /** P70-S5：混合层的方向策略（live2d/frame/off），由皮肤 hybrid.directions 决定。 */
  function hybridDirectionMode() {
    if (backend !== 'hybrid' || !character || typeof character.getDirectionMode !== 'function') return 'off';
    try {
      return String(character.getDirectionMode() || 'off');
    } catch {
      return 'off';
    }
  }

  /**
   * P68-S7：光标方位 → 待机变体。死区 + 80ms 稳定才切（防斜着划/手抖乱闪）；
   * reduced-motion / 没有变体 / 非 frame 后端一律不动。只动 idle 变体，不碰动作链。
   * P70-S5：混合层走同一套方位/防抖门，交给 hybrid.setDirection（Live2D 转头或帧包方向条）。
   */
  function maybeApplyGazeVariant(at) {
    if (reducedMotion) return;
    const frameMode = backend === 'frame' && Boolean(frameIdleVariants());
    const hybridMode = backend === 'hybrid' && ['live2d', 'frame'].includes(hybridDirectionMode());
    if (!frameMode && !hybridMode) return;
    if (!window.PetFrames || typeof window.PetFrames.gazeDirection !== 'function') return;
    if (!gazeVariantGate) {
      gazeVariantGate = typeof window.PetFrames.createGazeVariantGate === 'function'
        ? window.PetFrames.createGazeVariantGate({ debounceMs: GAZE_VARIANT_DEBOUNCE_MS })
        : null;
      if (!gazeVariantGate) return;
    }
    const direction = window.PetFrames.gazeDirection(gazeTarget.x, gazeTarget.y);
    const step = gazeVariantGate.feed(direction, at);
    if (!step.changed) return;
    if (hybridMode) {
      if (!character || typeof character.setDirection !== 'function') return;
      if (character.setDirection(step.variant)) {
        lastFrameVariant = step.variant;
        const metrics = frameMetrics();
        // 诊断用（只方向名/计数，不含用户内容）。
        api.frameGazeVariant?.({
          variant: step.variant,
          from: '',
          loads: metrics ? Number(metrics.variantLoads) || 0 : 0,
          blobs: metrics ? Number(metrics.variantBlobs) || 0 : 0,
          at: Math.round(at),
        });
      }
      return;
    }
    const applied = character.setIdleVariant(step.variant, {
      crossfadeMs: GAZE_VARIANT_CROSSFADE_MS,
      reason: 'gaze',
    });
    if (applied && applied.changed) {
      lastFrameVariant = applied.variant;
      // 诊断用（只方向名，不含用户内容）。
      api.frameGazeVariant?.({
        variant: applied.variant,
        from: applied.from,
        loads: applied.loads,
        blobs: applied.blobs,
        at: Math.round(at),
      });
    }
  }

  function frameMappedPhase(phase) {
    return window.PetFrames && model && model.framePack
      ? window.PetFrames.actionForPhase(phase, model.framePack.manifest)
      : 'idle';
  }

  function startFrame(info) {
    const pack = info && info.framePack;
    if (!pack || pack.ok !== true || !pack.manifest || !window.PetFrames) {
      startMesh(info);
      return;
    }
    if (character) { try { character.dispose(); } catch {} character = null; }
    try {
      character = window.PetFrames.createCharacter(canvas, {
        manifest: pack.manifest,
        baseUrl: pack.baseUrl || 'pet-pack://pack/',
        width: window.innerWidth || 300,
        height: window.innerHeight || 340,
        scale: settings.scale,
        opacity: settings.opacity,
        reducedMotion,
        onActionChange: (report) => {
          try { api.frameReport?.(report); } catch {}
        },
        // P70-S7：解码/play 失败、watchdog 超时都从这条结构化通道来（只带 code/layer/action/role/reason）。
        onFailure: (detail) => handleFrameFailure(detail),
      });
    } catch (error) {
      console.error('[pet-frame] 初始化失败');
      character = null;
      startMesh(info);
      return;
    }
    backend = 'frame';
    api.rendererBackend?.(backend);
    resetGazeVariant();
    canvas.style.opacity = '1';
    live2dCanvas.style.opacity = '1';
    live2dCanvas.style.display = 'none';
    canvas.style.display = 'block';
    character.setScale(settings.scale);
    character.setOpacity(settings.opacity);
    character.setReducedMotion(reducedMotion);
    console.log(`[pet-frame] 逐帧后端就绪（${pack.id || 'genzai-v4'}，窗口 ${window.innerWidth}×${window.innerHeight}）`);
  }

  /** 起指定后端；返回是否真的起来了（失败由调用方决定回退）。 */
  async function startBackend(name, info) {
    if (!info || !info.manifest) return false;
    if (name === 'hybrid') return startHybrid(info);
    if (name === 'frame') {
      startFrame(info);
      return backend === 'frame';
    }
    if (name === 'live2d') {
      const live = info.live2d && typeof info.live2d === 'object' ? info.live2d : null;
      let live2d = await Promise.race([
        startLive2D(info, live && live.settingsUrl),
        new Promise((resolve) => setTimeout(() => resolve(false), 20000)),
      ]);
      // P72-S9：旧内置 whale-maid 已归档；皮肤自带模型失败后不再尝试其它旧模型，由调用方按 frame → mesh/placeholder 回退。
      if (!live2d && live && live.fallbackSettingsUrl && live.fallbackSettingsUrl !== live.settingsUrl) {
        console.error('[pet-live2d] 本机皮肤模型不可用，尝试同皮肤备用模型');
        live2d = await startLive2D(info, live.fallbackSettingsUrl);
      }
      return live2d === true;
    }
    if (name === 'mesh') {
      startMesh(info);
      return backend === 'mesh';
    }
    startPlaceholder();
    return backend === 'placeholder';
  }

  /** 指定后端起不来时的下一站（P70-S5：hybrid 失败先退帧包，再 Live2D，再 mesh）。 */
  function fallbackBackend(wanted, available) {
    if (wanted === 'hybrid') {
      if (available.frame) return 'frame';
      if (available.live2d) return 'live2d';
      return 'mesh';
    }
    if (wanted === 'live2d') return available.frame ? 'frame' : 'mesh';
    return available.live2d ? 'live2d' : 'mesh';
  }

  async function startModel(info) {
    if (modelStarted) return;
    modelStarted = true;
    if (!info || !info.manifest) {
      startPlaceholder();
      return;
    }
    model = info;
    live2dCanvas.style.display = 'none';
    const wanted = pickBackend(info);
    const started = await startBackend(wanted, info);
    // P70-S8：异步后端起来时若已切到鲸鱼（隐藏态重启），晚到的人形不能盖掉鲸鱼。
    if (formTakenByWhale()) return;
    if (started) {
      if (backend && wanted !== backend) reportRuntimeFallback(wanted, backend, 'startup-fallback', '');
      return;
    }
    // P70-S7：启动失败的诊断进同一条事件链（startup=true，主进程不再二次下回退指令）。
    reportBackendStartFailure(wanted, { startup: true });
    // 指定的后端起不来：按“另一条可用路径 → mesh”回退，不白屏。
    const available = backendAvailability(info);
    const next = fallbackBackend(wanted, available);
    if (next === wanted) {
      startMesh(info);
      if (backend && wanted !== backend) reportRuntimeFallback(wanted, backend, 'startup-fallback', '');
      return;
    }
    if (await startBackend(next, info)) {
      if (wanted !== backend) reportRuntimeFallback(wanted, backend, 'startup-fallback', '');
      return;
    }
    reportBackendStartFailure(next, { startup: true });
    startMesh(info);
    if (backend && wanted !== backend) reportRuntimeFallback(wanted, backend, 'startup-fallback', '');
  }

  // ── P68-S2：人形 / 小鲸鱼形态切换（同一 #fish 画布、同一窗口）─────────────
  // 主进程拥有 form；renderer 只负责把画面/命中掩膜切过去，手势映射在 gesture.js。
  /**
   * P70-S8：人形后端（hybrid/live2d）启动是异步的；隐藏态重启时 pet:config 先到、pet:form=whale 紧随其后。
   * 若启动/切后端途中形态已变鲸鱼，晚到的人形结果不能盖掉鲸鱼——统一在这里释放并恢复鲸鱼。
   * 返回 true 表示调用方应停止继续套用人形后端结果。
   */
  function formTakenByWhale() {
    if (petForm !== 'whale') return false;
    if (backend !== 'whale' || !whaleCtl) startWhaleRenderer();
    return true;
  }

  function disposeWhaleRenderer() {
    if (whaleCtl) {
      try { whaleCtl.dispose(); } catch {}
    }
    whaleCtl = null;
  }

  function startWhaleRenderer() {
    const factory = window.PetWhale;
    if (!factory || typeof factory.createWhaleRenderer !== 'function') {
      console.error('PetWhale 未加载：鲸鱼形态不可用');
      return false;
    }
    if (character) { try { character.dispose(); } catch {} character = null; }
    placeholder = null;
    disposeWhaleRenderer();
    backend = 'whale';
    try { api.rendererBackend?.(backend); } catch {}
    try { live2dCanvas.style.display = 'none'; } catch {}
    try { canvas.style.display = 'block'; } catch {}
    whaleCtl = factory.createWhaleRenderer(canvas, {
      width: window.innerWidth || 300,
      height: window.innerHeight || 340,
      reducedMotion,
      // P71-S5 R19/R20：鲸鱼窗口 = 鲸鱼本体可见框 × 鲸鱼大小 → 画面铺满整窗（不再固定 96×80 贴底）。
      bleed: true,
      // P70-S6：水彩鲸图片晚到后重建的 alpha 掩膜重新回传主进程（先到的矢量掩膜先顶着）。
      onMask: (nextMask) => {
        if (!nextMask) return;
        maskSent = true;
        try { api.sendHitMask?.(nextMask); } catch {}
        rememberMaskViewport();
      },
    });
    if (!whaleCtl) {
      console.error('鲸鱼渲染器初始化失败：回占位小鱼');
      backend = '';
      startPlaceholder();
      return false;
    }
    whaleCtl.setPaused(whalePaused);
    maskSent = false;
    maskRetry = 0;
    const mask = whaleCtl.getHitMask();
    if (mask) {
      maskSent = true;
      try { api.sendHitMask?.(mask); } catch {}
      rememberMaskViewport();
    }
    console.log(`[pet-whale] 小鲸鱼形态就绪（${window.innerWidth}×${window.innerHeight}，掩膜 ${mask ? '已回传' : '待重建'}）`);
    return true;
  }

  /** 从鲸鱼切回人形：按皮肤后端重新起人形渲染（失败逐级退 mesh/占位，不白屏）。 */
  async function resumeHumanRenderer(reason) {
    disposeWhaleRenderer();
    maskSent = false;
    maskRetry = 0;
    if (!model) {
      startPlaceholder();
      return false;
    }
    // 鲸鱼形态可能先于 pet:config 到达（隐藏态重启）：这里起人形就算模型已接管，
    // 避免随后 applyConfig 再 startModel 一遍。
    modelStarted = true;
    const wanted = pickBackend(model);
    let started = await startBackend(wanted, model);
    // P70-S8：起人形途中又被收成鲸鱼 → 以鲸鱼为准，别让人形结果盖回去。
    if (formTakenByWhale()) return false;
    if (!started) {
      reportBackendStartFailure(wanted, { startup: true });
      const available = backendAvailability(model);
      const next = fallbackBackend(wanted, available);
      if (next !== wanted) started = await startBackend(next, model);
      if (!started) {
        if (next !== wanted) reportBackendStartFailure(next, { startup: true });
        startMesh(model);
      }
    }
    if (backend && wanted !== backend) reportRuntimeFallback(wanted, backend, 'startup-fallback', '');
    character?.setScale?.(settings.scale);
    character?.setOpacity?.(settings.opacity);
    character?.setReducedMotion?.(reducedMotion);
    if (character) sendHitMaskSoon();
    // P71-S5：从鲸鱼回人形也补一次最近场景（链/动作已由主进程在换形前处理，这里兜待机/表情）。
    replayLastScene();
    console.log(`[pet-form] 回到人形（${reason || 'main'}，backend=${backend}）`);
    return character !== null;
  }

  /** 主进程的 pet:form → 切形态。人形一切手势/后端保持原样。 */
  function setPetForm(value, reason) {
    const next = String(value && typeof value === 'object' ? value.form : value) === 'whale' ? 'whale' : 'human';
    if (next === petForm) return petForm;
    petForm = next;
    cancelWhaleSay();
    if (pressed) endDrag('form-change');
    holdActive = false;
    // P71-S5 R18：形态切换短淡入淡出（reduced-motion / 皮肤 transition.style=none 时直切），不闪、不悬空。
    const run = async () => {
      const styleNone = Boolean(skinDoc() && skinDoc().transition && skinDoc().transition.style === 'none');
      const fade = !styleNone && !reducedMotion;
      const half = Math.max(60, Math.round(skinTransitionMs() / 2));
      if (fade) await fadeStage(0, half);
      // 淡出期间又被切走（whale↔human 连点）→ 以最新为准，只恢复不透明度。
      if (petForm !== next) { if (fade) await fadeStage(1, half); return; }
      try {
        if (next === 'whale') startWhaleRenderer();
        else await resumeHumanRenderer(reason || 'form-human');
      } finally {
        await fadeStage(1, fade ? half : 0);
      }
    };
    void run();
    return petForm;
  }


  // ── P67-S5：运行时切后端（页面切 skin.backend → 5s 内热应用）──────────────
  let switchingBackend = false;
  let queuedBackend = '';
  let queuedBackendForce = false;

  function disposeCharacter() {
    if (character) {
      try { character.dispose(); } catch {}
    }
    character = null;
    placeholder = null;
    backend = '';
    renderWatchdog?.reset?.();
    try { live2dCanvas.style.display = 'none'; } catch {}
    try { canvas.style.display = 'block'; } catch {}
    // 混合层会改 canvas 透明度做淡入淡出；切走后恢复，别把帧/网格画布留成透明。
    try { canvas.style.opacity = '1'; } catch {}
    try { live2dCanvas.style.opacity = '1'; } catch {}
    try { api.rendererBackend?.(''); } catch {}
  }

  function fadeStage(toOpacity, ms) {
    return new Promise((resolve) => {
      if (!stage) { resolve(); return; }
      const duration = reducedMotion ? 0 : Math.max(0, Math.round(ms));
      if (duration <= 0) {
        stage.style.transition = '';
        stage.style.opacity = String(toOpacity);
        resolve();
        return;
      }
      stage.style.transition = `opacity ${duration}ms ease`;
      // 强制一次布局，保证浏览器真的做过渡（不等下一帧）。
      void stage.offsetWidth;
      stage.style.opacity = String(toOpacity);
      setTimeout(resolve, duration + 20);
    });
  }

  async function switchBackendTo(next, reason, options) {
    if (!modelStarted || !model || !next) return false;
    if (petForm === 'whale') return false;
    const force = Boolean(options && options.force === true);
    if (next === backend && !force) return false;
    if (switchingBackend) {
      queuedBackend = next;
      queuedBackendForce = force || queuedBackendForce;
      return false;
    }
    switchingBackend = true;
    // 用户/设置主动切后端时清掉运行中回退的临时覆盖；运行中回退自己的切换（runtime:）保留。
    if (!String(reason || '').startsWith('runtime:')) runtimeFallbackOverride = null;
    const ms = skinTransitionMs();
    const half = Math.max(80, Math.round(ms / 2));
    console.log(`[pet-skin] 切后端 ${backend || '(none)'} → ${next}（${reason || 'sync'}，${ms}ms）`);
    try {
      if (skinDoc() && skinDoc().transition && skinDoc().transition.style === 'none') {
        // 无过渡：直接换，不淡出淡入。
      } else {
        await fadeStage(0, half);
      }
      // P70-S8：淡出期间被收成鲸鱼 → 不再起人形（鲸鱼以形态为准）。
      if (formTakenByWhale()) return false;
      disposeCharacter();
      maskSent = false;
      maskRetry = 0;
      lastLive2dAction = '';
      let started = await startBackend(next, model);
      // P70-S8：切后端等待期间被收成鲸鱼 → 以鲸鱼为准（晚到的人形结果已由 helper 释放）。
      if (formTakenByWhale()) return false;
      if (!started) {
        // P70-S7：目标后端失败进同一条诊断链（recovering=true：本函数自己会继续逐级退，不再让主进程发指令）。
        reportBackendStartFailure(next, { recovering: true });
        // 目标后端失败 → 皮肤 fallback（默认帧包）→ mesh → 占位，逐级退，不白屏。
        const available = backendAvailability(model);
        const ordered = [String((skinDoc() && skinDoc().fallback) || 'frame'), 'frame', 'live2d', 'mesh']
          .filter((name, index, list) => list.indexOf(name) === index && name !== next);
        for (const name of ordered) {
          if (name === 'frame' && !available.frame) continue;
          if (name === 'live2d' && !available.live2d) continue;
          started = await startBackend(name, model);
          if (formTakenByWhale()) return false;
          if (started) break;
          reportBackendStartFailure(name, { recovering: true });
        }
      }
      if (!started) {
        startPlaceholder();
      } else if (backend !== next && !String(reason || '').startsWith('runtime:')) {
        reportRuntimeFallback(next, backend, 'switch-fallback', '');
      }
      character?.setScale?.(settings.scale);
      character?.setOpacity?.(settings.opacity);
      character?.setReducedMotion?.(reducedMotion);
      if (character) sendHitMaskSoon();
      await fadeStage(1, half);
      // P71-S5：pro↔flash 模型换完 → 重放最近场景（链的第一步 action:<id> 不丢）。
      replayLastScene();
    } finally {
      switchingBackend = false;
      const queued = queuedBackend;
      const queuedForce = queuedBackendForce;
      queuedBackend = '';
      queuedBackendForce = false;
      if (queued && (queued !== backend || queuedForce)) {
        void switchBackendTo(queued, `${reason || 'sync'}:queued`, { force: queuedForce });
      }
    }
    return true;
  }

  /** 设置/模型变更后对齐后端（auto 由 pickBackend 决定；已一致就什么都不做）。 */
  function syncSkinBackend(reason) {
    if (!modelStarted || !model) return;
    // 鲸鱼形态不参与人形后端热切；变回人形时 resumeHumanRenderer 按最新设置重选。
    if (petForm === 'whale') return;
    let wanted = pickBackend(model);
    // P70-S7：运行中回退后的临时覆盖（10 分钟，或用户改皮肤后端设置后清除），
    // 避免设置轮询/模型刷新又立刻把坏后端拉回来重试。
    const override = runtimeFallbackOverride;
    if (override && override.backend && runtimeNow() < override.until) {
      if (override.backend === 'placeholder') {
        if (backend !== 'placeholder') {
          disposeCharacter();
          startPlaceholder();
        }
        return;
      }
      if (override.backend === 'mesh') {
        wanted = 'mesh';
      } else {
        const avail = backendAvailability(model);
        if (override.backend === 'hybrid' ? avail.hybrid : Boolean(avail[override.backend])) wanted = override.backend;
      }
    }
    if (wanted && wanted !== backend) void switchBackendTo(wanted, reason || 'sync');
  }

  function markReady() {
    if (readySent) return;
    readySent = true;
    api.ready();
    sendHitMaskSoon();
  }

  function sendHitMaskSoon() {
    if (maskSent || !character) return;
    const mask = character.getHitMask();
    if (mask) {
      maskSent = true;
      api.sendHitMask?.(mask);
      rememberMaskViewport();
      return;
    }
    if (maskRetry < 10) {
      maskRetry += 1;
      setTimeout(sendHitMaskSoon, 300);
    }
  }

  function currentViewportSize() {
    return {
      width: Math.max(1, Math.round(window.innerWidth || 300)),
      height: Math.max(1, Math.round(window.innerHeight || 340)),
    };
  }

  function rememberMaskViewport() {
    const size = currentViewportSize();
    viewportMaskLast = { width: size.width, height: size.height };
  }

  function requestViewportMaskSoon() {
    if (viewportMaskTimer) return;
    viewportMaskTimer = setTimeout(() => {
      viewportMaskTimer = 0;
      const size = currentViewportSize();
      if (viewportMaskLast
        && Math.abs(size.width - viewportMaskLast.width) <= VIEWPORT_MASK_TOLERANCE
        && Math.abs(size.height - viewportMaskLast.height) <= VIEWPORT_MASK_TOLERANCE) return;
      maskSent = false;
      maskRetry = 0;
      if (petForm === 'whale') {
        try {
          const mask = whaleCtl && typeof whaleCtl.getHitMask === 'function' ? whaleCtl.getHitMask() : null;
          if (mask) {
            maskSent = true;
            api.sendHitMask?.(mask);
            rememberMaskViewport();
          }
        } catch {}
      } else {
        sendHitMaskSoon();
      }
    }, 80);
    viewportMaskTimer.unref?.();
  }

  // P71 验收后修：主进程改形态大小会 setContentSize；renderer 之前没有 resize 监听，Live2D 画布
  // 停在启动尺寸，所以窗口变大但人物不动。这里把新内容区同步给当前后端并重发命中掩膜。
  function syncEngineViewport() {
    const width = Math.max(1, Math.round(window.innerWidth || 300));
    const height = Math.max(1, Math.round(window.innerHeight || 340));
    const target = petForm === 'whale' ? whaleCtl : character;
    if (!target || typeof target.setSize !== 'function') return false;
    if (viewportAppliedSize
      && Math.abs(width - viewportAppliedSize.width) <= VIEWPORT_MASK_TOLERANCE
      && Math.abs(height - viewportAppliedSize.height) <= VIEWPORT_MASK_TOLERANCE) return false;
    let changed = false;
    try { changed = target.setSize(width, height) === true; } catch { changed = false; }
    viewportAppliedSize = { width, height };
    // 鲸鱼渲染器的 setSize 没有返回值（它本来就逐帧读窗口）；人形/Live2D 返回是否真的换了尺寸。
    if (petForm === 'whale') {
      requestViewportMaskSoon();
      return true;
    }
    if (!changed) return false;
    requestViewportMaskSoon();
    return true;
  }

  let viewportSyncQueued = false;
  window.addEventListener('resize', () => {
    if (viewportSyncQueued) return;
    viewportSyncQueued = true;
    const run = () => {
      viewportSyncQueued = false;
      syncEngineViewport();
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else setTimeout(run, 16);
  });

  // ── 鼠标 / 拖拽 / 点击（拖动由主进程跟手，这里只发 down/up）──────────────
  function clickRegion(nx, ny) {
    return regionAt(nx, ny);
  }

  function endDrag(reason) {
    if (dragging) {
      dragging = false;
      api.dragEnd();
      if (driver) driver.input({ type: 'drag-end', at: nowMs() });
      if (backend === 'frame') frameSetAction('idle', { force: true, reason: 'drag-end' });
      else if (backend === 'live2d') live2dPerform('idle', '', { force: false });
      else if (backend === 'hybrid') hybridPerform('idle', { force: true, reason: 'drag-end' });
    }
    pressed = false;
    lastScreen = null;
    dragDistance = 0;
    canvas.style.cursor = interactive ? 'grab' : 'default';
    return reason;
  }

  function clickInfo(event) {
    const point = pointerNormal(event.clientX, event.clientY);
    return { region: clickRegion(point.nx, point.ny), sx: Number(event.screenX) || 0, sy: Number(event.screenY) || 0 };
  }

  window.addEventListener('mousemove', (event) => {
    const { point, inside } = sendPointer(event);
    if (!pressed && !rightPressed) {
      if (inside && event.buttons === 0) updateInteractive(true);
      return;
    }
    const sx = Number(event.screenX) || 0;
    const sy = Number(event.screenY) || 0;
    if (rightPressed) {
      if (rightLastScreen) {
        const rdx = Math.max(-40, Math.min(40, sx - rightLastScreen.x));
        const rdy = Math.max(-40, Math.min(40, sy - rightLastScreen.y));
        rightDragDistance += Math.abs(rdx) + Math.abs(rdy);
        gestureCtl?.move({ dx: rdx, dy: rdy, at: nowMs() });
      }
      rightLastScreen = { x: sx, y: sy };
    }
    if (!pressed) return;
    if (!lastScreen) {
      lastScreen = { x: sx, y: sy };
      return;
    }
    const dx = Math.max(-40, Math.min(40, sx - lastScreen.x));
    const dy = Math.max(-40, Math.min(40, sy - lastScreen.y));
    dragDistance += Math.abs(dx) + Math.abs(dy);
    lastScreen = { x: sx, y: sy };
    gestureCtl?.move({ dx, dy, at: nowMs() });
    if (!dragging && dragDistance >= DRAG_THRESHOLD_PX) {
      dragging = true;
      canvas.style.cursor = 'grabbing';
      api.dragStart();
      if (driver) driver.input({ type: 'drag-start', at: nowMs() });
      if (backend === 'frame') frameSetAction('drag', { force: true, reason: 'drag-start' });
      else if (backend === 'live2d') live2dPerform('drag', '', { force: true });
      else if (backend === 'hybrid') hybridPerform('drag', { force: true, reason: 'drag-start' });
    }
    if (dragging && driver) {
      driver.input({ type: 'drag-move', dx, dy, at: nowMs() });
    }
    if (dragging && !character) {
      // 占位回退没有网格滞后，保持光标跟手即可。
      void point;
    }
  });

  window.addEventListener('mousedown', (event) => {
    if (forceThrough) return;
    // P72-S2 后续：菜单开着时左键也放进来 —— 按住角色超过阈值就拖走（拖起来主进程立即 closeMenu('drag-start') 收菜单）；
    // 轻点（没拖动）在 mouseup 里只关闭菜单、不触发点击反应。右键仍走原 toggle/急停逻辑（右键双击开关菜单保持）。
    if (event.button !== 0 && event.button !== 2) return;
    if (!hitTest(event.clientX, event.clientY)) return;
    sendPointer(event);
    const info = clickInfo(event);
    const at = nowMs();
    if (event.button === 0) {
      pressed = true;
      dragging = false;
      pressStartedAt = at;
      dragDistance = 0;
      lastScreen = { x: info.sx, y: info.sy };
    } else {
      // 右键不拖拽：按下只记录，松手交给状态机判“菜单/撤销/反应”。
      rightPressed = true;
      rightDragDistance = 0;
      rightLastScreen = { x: info.sx, y: info.sy };
    }
    gestureCtl?.down({ button: event.button, at, region: info.region, x: info.sx, y: info.sy });
    event.preventDefault();
  });

  window.addEventListener('mouseup', (event) => {
    if (event.button === 2 && rightPressed) {
      rightPressed = false;
      const at = nowMs();
      const info = clickInfo(event);
      const result = gestureCtl?.up({
        button: 2, at, movePx: rightDragDistance, region: info.region, leaseActive,
      }) || null;
      rightDragDistance = 0;
      rightLastScreen = null;
      handleGestureEvent(result);
      return;
    }
    if (!pressed || event.button !== 0) return;
    const at = nowMs();
    const info = clickInfo(event);
    const wasDragging = dragging;
    const movedPx = dragDistance;
    const menuWasOpen = menuOpenState;
    endDrag('mouseup');
    if (wasDragging) {
      holdActive = false;
      gestureCtl?.cancel('drag');
      return;
    }
    if (menuWasOpen) {
      // 菜单开着时轻点角色（未超过拖动阈值）：关闭菜单，不触发旧点击反应/多击/长按反应。
      holdActive = false;
      gestureCtl?.cancel('menu-dismiss');
      try { api.menuClose?.(); } catch { /* ignore */ }
      return;
    }
    const result = gestureCtl?.up({
      button: 0, at, movePx: movedPx, region: info.region, leaseActive, durationMs: at - pressStartedAt,
    }) || null;
    handleGestureEvent(result);
  });

  // 右键一律吞掉系统菜单；菜单入口是“右键连点两下”（或旧激活方式/快捷键）。
  window.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });

  // 滚轮：尾巴=摸尾巴，其它=换表情（happy）；350ms 冷却，触控板惯性不刷屏。
  window.addEventListener('wheel', (event) => {
    if (forceThrough || menuOpenState) return;
    if (Math.abs(Number(event.deltaY) || 0) < 1) return;
    if (!hitTest(event.clientX, event.clientY)) return;
    const point = pointerNormal(event.clientX, event.clientY);
    const region = clickRegion(point.nx, point.ny);
    const result = gestureCtl?.wheel({ at: nowMs(), deltaY: event.deltaY, region }) || null;
    event.preventDefault();
    handleGestureEvent(result);
  }, { passive: false });

  // 80ms tick：长按 500ms / 右键单击 400ms 延迟判定；顺带做 30 秒“抓住不放”兜底。
  setInterval(() => {
    const at = nowMs();
    const result = gestureCtl?.tick({ at, leaseActive }) || null;
    if (result && result.action !== 'none') handleGestureEvent(result);
    if (pressed && at - pressStartedAt > 30000) endDrag('timeout');
  }, 80);

  // 失焦/离开窗口：别让“抓住不放”卡住；主进程另有 60 秒超时。
  window.addEventListener('blur', () => {
    if (pressed) endDrag('blur');
    holdActive = false;
    if (rightPressed) {
      rightPressed = false;
      rightDragDistance = 0;
      rightLastScreen = null;
      gestureCtl?.cancel('blur');
    }
  });
  window.addEventListener('mouseleave', () => {
    if (pressed) { endDrag('leave'); return; }
    lastPointer.active = false;
    updateInteractive(false);
  });

  window.addEventListener('beforeunload', () => {
    try { character?.dispose(); } catch {}
  });

  // ── 渲染循环（driver 与渲染共用一条时钟；idle 30fps 省 CPU）───────────────
  function poseFinite(pose) {
    if (!pose) return true;
    const values = [pose.gaze?.x, pose.gaze?.y, pose.breath, pose.blink, pose.mouth,
      pose.tail, pose.lean, pose.squash, pose.lag?.x, pose.lag?.y, pose.opacity];
    return values.every((value) => Number.isFinite(value));
  }

  /** P70-S7：渲染循环里任何后端抛异常都不能让 rAF 循环死掉；只记事件码并交给安全回退。 */
  function handleRenderLoopError() {
    const layer = backend || 'renderer';
    const event = { code: 'render-loop-error', layer, reason: 'exception', backend: backend || '' };
    const result = reportRuntimeFailure(event, {});
    if (result && result.accepted) {
      try { console.warn(`[pet-runtime] 画面循环异常（${layer}）`); } catch {}
    }
    maybeRequestBackendFallback(result, event);
  }

  function frame(now) {
    const at = Number.isFinite(now) ? now : nowMs();
    const state = driver ? driver.getState() : 'idle';
    const minFrameMs = state === 'idle' || state === 'sleep' || state === 'wait' ? 33 : 15;
    if (at - lastRenderAt < minFrameMs) {
      requestAnimationFrame(frame);
      return;
    }
    const gap = lastRenderAt ? at - lastRenderAt : 16;
    lastRenderAt = at;
    statMaxFrameMs = Math.max(statMaxFrameMs, gap);

    let result = null;
    let drew = false;
    try {
      if (driver) {
        const frozen = frozenPoseUntil && at < frozenPoseUntil;
        if (phaseCtl && !frozen) {
          // 先推进相位脚本（冷却补发 / done/failed 回落 / 被抓包 shy→sleep→idle）。
          phaseCtl.tick(at);
        }
        if (frozen) {
          // 调试/证据用：零形变静态帧，用来核对 UV/网格/裁切，不受呼吸/眨眼影响。
          character?.setPose(ZERO_POSE);
        } else {
          result = driver.tick(at);
          for (const cue of result.cues) character?.playMotion(cue);
        }
      }

      if (petForm === 'whale' && whaleCtl) {
        // P68-S2：小鲸鱼自己管呼吸/摆尾/停帧；不跑 driver 的 Pose/表情层。
        if (!whalePaused) drew = whaleCtl.render(at);
        if (emoteCtx) emoteCtx.clearRect(0, 0, emoteCanvas.width, emoteCanvas.height);
      } else if (character) {
        if (result) {
          // 交互瞬态（摸头/戳）优先；否则用当前相位的表情。
          if (phaseCtl && !driver.getStats().hasTransient) {
            result.pose.expression = phaseCtl.getExpression();
          }
          character.setPose(result.pose);
        }
        drew = character.render(at);
        drawEmote(result ? result.pose : (frozenPoseUntil && at < frozenPoseUntil ? ZERO_POSE : driver?.getPose() || ZERO_POSE), at);
      } else if (placeholder) {
        drew = drawPlaceholder(at);
        if (emoteCtx) emoteCtx.clearRect(0, 0, emoteCanvas.width, emoteCanvas.height);
      }
      // P71-S4：夸张表情的共用特效层（叠在角色画面之上、任何形态都能用；到秒自动消失）。
      drawExpressionFx(at);
      if (drew) {
        statFrames += 1;
        if (!readySent) markReady();
      }
      // R5：每帧推进视线缓动/反应小位移；走路时由 applyStageMotion 切到 bob。
      applyStageMotion(at);
      // P68-S7：用已有 gazeTarget（主进程 pet:cursor）驱动待机 5 方向，含死区与防抖。
      maybeApplyGazeVariant(at);
    } catch (error) {
      // 不打印 error.message（可能带路径/URL）；只记事件码。
      handleRenderLoopError();
    }
    // P70-S7：连续 5 秒没出帧（解码卡住/画面报错后不重试）→ 只报一次 → 安全后端。
    // 隐藏/暂停/切后端时不误判（隐藏态 Chromium 会节流 rAF，不出帧是正常的）。
    const watching = Boolean(character) && petForm === 'human' && backend !== 'whale' && !switchingBackend
      && !stagePaused && !(typeof document !== 'undefined' && document.hidden === true);
    if (renderWatchdog) {
      if (renderWatchdog.update(at, drew, watching)) {
        const event = { code: 'render-stalled', layer: backend || 'renderer', reason: 'stalled', backend: backend || '' };
        const result = reportRuntimeFailure(event, {});
        if (result && result.accepted) {
          try { console.warn(`[pet-runtime] 画面连续 5 秒没出帧（${backend || 'renderer'}）`); } catch {}
        }
        maybeRequestBackendFallback(result, event);
      }
    }
    requestAnimationFrame(frame);
  }

  // ── 宿主配置 / 事件 ──────────────────────────────────────────────────────
  function applyConfig(payload) {
    if (!payload || typeof payload !== 'object') return;
    // P71-S6：宿主只读心情随配置一起下发/重连后补齐。
    if (Object.prototype.hasOwnProperty.call(payload, 'innerMood')) applyInnerMood(payload.innerMood);
    if (payload.settings && typeof payload.settings === 'object') {
      const prefBefore = requestedBackendPref(settings);
      const skinIdBefore = settings && settings.skin && typeof settings.skin === 'object' ? String(settings.skin.id || '') : '';
      settings = { ...settings, ...payload.settings };
      character?.setScale(settings.scale);
      character?.setOpacity(settings.opacity);
      doc.body.style.opacity = '1';
      const skinIdAfter = settings && settings.skin && typeof settings.skin === 'object' ? String(settings.skin.id || '') : '';
      // P70-S7：用户改了皮肤后端（设置）→ 清掉运行中回退的临时覆盖与熔断，按新设置重选；
      // 相同偏好下（缩放/透明度/模型刷新）不打断已回退的安全后端。
      // P70-S5 phase 2：用户改皮肤 id 也清（主动换皮肤不该被旧回退覆盖/熔断挡住）。
      if (requestedBackendPref(settings) !== prefBefore || skinIdAfter !== skinIdBefore) {
        runtimeFallbackOverride = null;
        runtimeFallbackPending = null;
        if (runtimeFallbackTimer) { clearTimeout(runtimeFallbackTimer); runtimeFallbackTimer = null; }
        runtimeTracker?.reset();
      }
      // 激活方式/反应开关可能被页面或菜单热改；重建状态机（无副作用，阈值没变就不动）。
      syncGestureControls();
    }
    if (payload.model && typeof payload.model === 'object') {
      // P67-S5：模型/皮肤可能在运行中更新（Core 晚到、页面切皮肤）；先换引用再对齐后端。
      const nextModel = payload.model;
      const nextKey = modelIdentityKeyFor(nextModel);
      const changed = Boolean(modelStarted && model && nextKey !== modelIdentityKey);
      const nextEffective = ['auto', 'frame', 'live2d', 'hybrid', 'mesh'].includes(String(nextModel.effectiveBackend || ''))
        ? String(nextModel.effectiveBackend)
        : '';
      model = nextModel;
      effectiveBackendPref = nextEffective;
      modelIdentityKey = nextKey;
      if (!modelStarted) {
        // P68-S2：鲸鱼形态先到（隐藏态重启）→ 不要把人形后端拉起来盖掉它。
        if (petForm === 'whale') {
          modelStarted = true;
          if (!whaleCtl) startWhaleRenderer();
        } else {
          startModel(payload.model);
        }
      } else if (changed) {
        // P70-S5 phase 2：皮肤/帧包/模型真的换了（跨皮肤回退或页面换皮肤）→ 即使后端同名也重建；
        // 主进程随后会发 pet:runtime-fallback{skinChanged}，这里先清 pending，避免旧皮肤的目标/超时把新皮肤拉去 mesh。
        runtimeFallbackPending = null;
        if (runtimeFallbackTimer) { clearTimeout(runtimeFallbackTimer); runtimeFallbackTimer = null; }
        void switchBackendTo(pickBackend(model), 'model-changed', { force: true });
      } else syncSkinBackend('config');
    }
  }

  api.onConfig(applyConfig);
  // P68-S2：主进程拥有形态（菜单隐藏/鲸鱼双击/重启 state.json），这里只切画面与掩膜。
  api.onForm?.((value) => { setPetForm(value, 'main'); });
  api.onForceThrough((value) => {
    forceThrough = Boolean(value);
    if (forceThrough) updateInteractive(false);
  });
  // P67-S2：菜单打开/关闭时不触发新手势（Esc/点空白/5s 收）。
  api.onMenuOpen?.((open) => {
    menuOpenState = Boolean(open);
    if (!menuOpenState) return;
    if (pressed) endDrag('menu-open');
    if (rightPressed) {
      rightPressed = false;
      rightDragDistance = 0;
      rightLastScreen = null;
    }
    gestureCtl?.cancel('menu-open');
  });
  // P67-S2：电脑权限授权中右键单击=撤销；S6 之前主进程一直发 false。
  api.onLeaseState?.((value) => { leaseActive = Boolean(value); });
  // P70-S7：主进程收到失败事件后给出的“安全后端”目标（窄通道）；等它回来再切，400ms 超时本地退。
  api.onRuntimeFallback?.((payload) => {
    if (!payload || typeof payload !== 'object') return;
    const pending = runtimeFallbackPending;
    if (!pending) return;
    if (String(payload.code || '') !== pending.code) return;
    runtimeFallbackPending = null;
    if (runtimeFallbackTimer) { clearTimeout(runtimeFallbackTimer); runtimeFallbackTimer = null; }
    // 跨皮肤回退由前一条 pet:config（新 model）触发重建；旧皮肤的后端目标不再套到新模型上。
    if (payload.skinChanged === true) return;
    void applyRuntimeFallback(String(payload.target || ''), pending.code, pending.layer);
  });
  api.onInputMode?.((value) => {
    interactive = Boolean(value);
    if (!dragging) canvas.style.cursor = interactive ? 'grab' : 'default';
  });
  // R5：全屏光标（主进程归一化后 20–30Hz；停发时 active:false，视线缓慢收回）。
  api.onCursor?.(onCursor);
  // P67-S4-hotfix：主循环 home_pet expression 在 Live2D 皮肤上走真表情（star/星星眼、blush/脸红…）；
  // 帧包没有这些表情，主进程会明确拒绝，不会到这里。
  // P71-S4：夸张 8 额外带 `fx`（共用特效层）——任何形态都叠；帧包路径主进程只发 fx（expression 为空）。
  api.onExpression?.((payload) => {
    if (!payload || typeof payload !== 'object') return;
    const semantic = String(payload.expression || '').slice(0, 24);
    const seconds = Math.max(1, Math.min(15, Number(payload.seconds) || 4));
    const fxName = String(payload.fx || '').slice(0, 24);
    if (fxName && fxRuntime) fxRuntime.set(fxName, seconds * 1000, nowMs());
    if (!semantic) return;
    if (backend !== 'live2d' && backend !== 'hybrid') return;
    if (backend === 'hybrid') {
      // P70-S5：混合的表情是否走 Live2D/帧包由 skin.hybrid.expressions 决定，引擎自己映射。
      if (character && typeof character.setExpression === 'function') {
        character.setExpression(semantic, { holdMs: seconds * 1000 });
      }
      return;
    }
    const expression = skinExpressionFor(semantic);
    live2dPerform('expression', expression, { force: true, holdMs: seconds * 1000 });
  });
  // P71-S6：内心心情只读（mood + 白名单反应提示）；无数据/非法一律当没有。
  api.onMood?.((payload) => { applyInnerMood(payload); });
  // P71-S5：记住最近场景名——形态/皮肤切换（pro↔flash）重建后端后重放，链的第一步动作不会丢。
  let lastSceneName = '';
  function handleSceneEvent(name) {
    const scene = String(name || 'idle');
    // P71-S4 R16：动作链/直接动作通道 —— `action:<id>` 直接按动作 id 分发（不经过语义场景映射）。
    if (scene.indexOf('action:') === 0) {
      const actionId = scene.slice(7).toLowerCase();
      if (fxRuntime) fxRuntime.clear();
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(actionId)) return;
      if (backend === 'frame') {
        frameSetAction(actionId, { force: true, reason: 'chain-action' });
      } else if (backend === 'hybrid') {
        const map = skinActions();
        if (map[actionId]) {
          hybridPerform(actionId, { force: true, reason: 'chain-action' });
        } else if (window.PetFrames && model && model.framePack && character && typeof character.playFrameClip === 'function') {
          // 混合皮肤没有语义映射时，直接按帧包动作 id 播（例如闪版链动作在混合层）。
          const clip = window.PetFrames.actionForScene(actionId, model.framePack.manifest);
          if (clip) character.playFrameClip(clip, { force: true, reason: 'chain-action' });
        }
      } else if (backend === 'live2d') {
        live2dPerform(actionId, '', { force: true });
      } else if (frameSetAction(actionId, { force: true, reason: 'chain-action' }) === null) {
        // 其它后端（mesh/placeholder）忽略。
      }
      return;
    }
    // P71-S4：普通动作/待机场景开始时收起上一张夸张表情特效，避免残留到下一动作。
    if (fxRuntime && ['idle', 'walk', 'walk-start', 'sleep', 'drag', 'scared', 'caught', 'done', 'work'].includes(scene)) {
      fxRuntime.clear();
    }
    // P68-S7：气泡口型（主进程 showBubbleReply/hideBubble 发 talk-start/talk-end）。
    if (scene === 'talk-start') {
      if (backend === 'frame' && !reducedMotion) frameSetAction('talk', { force: true, reason: 'bubble-talk' });
      else if (backend === 'hybrid' && !reducedMotion) character?.setTalking?.(true);
      return;
    }
    if (scene === 'talk-end') {
      if (backend === 'frame') frameSetAction('idle', { force: true, reason: 'bubble-talk-end' });
      else if (backend === 'hybrid') character?.setTalking?.(false);
      return;
    }
    // P67-S1：walk 是主进程移动循环的观感状态，不是帧包动作；到点由主进程发 walk-stop/idle。
    if (scene === 'walk' || scene === 'walk-start') {
      if (!walking) { walking = true; walkStartedAt = nowMs(); }
      if (backend === 'frame') frameSetAction('idle', { force: true, reason: 'walk' });
      else if (backend === 'hybrid') hybridPerform('walk', { reason: 'walk' });
      applyStageMotion(nowMs());
      return;
    }
    if (walking && (scene === 'walk-stop' || scene === 'idle' || scene === 'drag' || scene === 'sleep' || scene === 'scared')) {
      walking = false;
      applyStageMotion(nowMs());
    }
    if (backend === 'frame' && window.PetFrames && model && model.framePack) {
      const frameAction = window.PetFrames.actionForScene(scene, model.framePack.manifest);
      if (frameAction) frameSetAction(frameAction, { force: true, reason: `scene:${scene}` });
    }
    if (backend === 'live2d') {
      // 场景 → 皮肤语义动作（walk 观感仍由 stage bob 负责，不额外播动作）。
      const liveAction = { idle: 'idle', sleep: 'sleep', drag: 'drag', scared: 'scared', done: 'done', work: 'work', caught: 'caught' }[scene];
      if (liveAction) live2dPerform(liveAction, '', { force: scene === 'scared' || scene === 'caught' });
    }
    if (backend === 'hybrid' && character && !PHASE_SET.has(scene) && scene !== 'caught' && scene !== 'bubble' && scene !== 'static') {
      // 混合：场景名先当皮肤语义动作路由（sleep/drag/scared/work/click…）；
      // 没有语义映射时再看它是不是帧包动作 id（expr-smile / stretch / celebrate 等）。
      const skinMap = skinActions();
      if (skinMap[scene]) {
        hybridPerform(scene, {
          force: scene === 'scared' || scene === 'drag' || scene === 'click' || scene === 'pat' || scene === 'poke',
          reason: `scene:${scene}`,
        });
      } else if (window.PetFrames && model && model.framePack) {
        const direct = window.PetFrames.actionForScene(scene, model.framePack.manifest);
        if (direct && direct !== 'idle' && typeof character.playFrameClip === 'function') {
          character.playFrameClip(direct, { force: true, reason: `scene:${scene}` });
        }
      }
    }
    if (!driver) return;
    if (scene === 'static') {
      frozenPoseUntil = nowMs() + 3000;
      driver.input({ type: 'scene', name: 'idle', at: nowMs() });
      return;
    }
    if (scene === 'caught') {
      playCaught();
      return;
    }
    if (scene === 'bubble') {
      applyPhase('asking', { force: true });
      return;
    }
    if (PHASE_SET.has(scene)) {
      applyPhase(scene, { force: true });
      return;
    }
    driver.input({ type: 'scene', name: scene, at: nowMs() });
  }
  api.onScene?.((name) => {
    lastSceneName = String(name || '');
    handleSceneEvent(name);
  });
  /** 后端重建（pro↔flash/皮肤热切）后补一次最近场景：链动作/表情不因换形丢掉。 */
  function replayLastScene() {
    if (!lastSceneName) return;
    const scene = lastSceneName;
    if (scene === 'static' || scene === 'talk-start' || scene === 'talk-end') return;
    try { handleSceneEvent(scene); } catch { /* 重放失败不影响新后端待机 */ }
  }
  // S3：主进程轮询 /pet-api/state，把 supervisor 相位（S6）或页面调试相位推到这里。
  api.onPhase?.((payload) => {
    if (!payload || typeof payload !== 'object') return;
    const phase = String(payload.phase || '');
    if (!phase) return;
    // 相位接管画面后不再重放上一个动作场景（避免换形时把链动作盖回相位）。
    lastSceneName = '';
    if (phase === 'caught') {
      playCaught();
      return;
    }
    if (!phaseCtl) {
      // 驱动缺失时逐帧后端仍能按相位换动作（不因 PhaseMap 没加载而僵住）。
      if (backend === 'frame') frameSetAction(frameMappedPhase(phase), { force: payload.force === true, reason: `phase:${phase}` });
      else if (backend === 'live2d') {
        live2dPerform(
          PHASE_LIVE2D_ACTION[phase] || 'idle',
          skinExpressionFor(PHASE_LIVE2D_EXPRESSION[phase] || ''),
          { force: payload.force === true },
        );
      } else if (backend === 'hybrid') {
        hybridPerform(PHASE_LIVE2D_ACTION[phase] || 'idle', {
          force: payload.force === true,
          reason: `phase:${phase}`,
          expression: PHASE_LIVE2D_EXPRESSION[phase] || '',
        });
      }
      return;
    }
    applyPhase(phase, { force: payload.force === true });
  });
  doc.addEventListener('visibilitychange', () => {
    const hidden = document.hidden === true;
    stagePaused = hidden;
    if (backend === 'frame' || backend === 'hybrid') character?.setPaused?.(hidden);
    whaleCtl?.setPaused?.(hidden || whalePaused);
    if (!driver) return;
    if (hidden) endDrag('hidden');
    driver.input({ type: 'visibility', hidden, at: nowMs() });
  });

  void api.getConfig().then((config) => {
    if (!config) return;
    forceThrough = Boolean(config.forceThrough);
    applyConfig(config);
  }).catch(() => {});

  // 统计：10 秒一次，不含任何用户内容；soak/故障排查用。
  const sendStats = () => {
    const seconds = Math.max(0.001, (nowMs() - statStart) / 1000);
    const fps = Math.round((statFrames / seconds) * 10) / 10;
    const frameInfo = frameMetrics();
    const hybridInfo = frameInfo && frameInfo.backend === 'hybrid' ? frameInfo : null;
    const live2dInfo = frameInfo && (frameInfo.backend === 'live2d' || hybridInfo);
    api.reportStats?.({
      fps,
      avgFrameMs: Math.round((1000 / Math.max(0.001, fps)) * 10) / 10,
      maxFrameMs: Math.round(statMaxFrameMs * 10) / 10,
      frames: statFrames,
      state: driver ? driver.getState() : 'idle',
      phase: phaseCtl ? phaseCtl.getPhase() : '',
      expression: driver ? driver.getPose().expression : '',
      backend: character ? character.getBackend() : 'placeholder',
      form: petForm,
      poseOk: poseFinite(driver ? driver.getPose() : null),
      hitMask: maskSent,
      frameAction: frameInfo ? frameInfo.action : '',
      frameOneShot: frameInfo ? frameInfo.oneShot === true : false,
      frameEnded: frameInfo ? frameInfo.ended : 0,
      frameReducedMotion: frameInfo ? frameInfo.reducedMotion === true : false,
      // P68-S7：待机 5 方向诊断（方向名/load 次数/blob 数）。
      frameIdleVariant: frameInfo ? String(frameInfo.idleVariant || '') : '',
      frameVariantLoads: frameInfo ? Number(frameInfo.variantLoads) || 0 : 0,
      frameVariantBlobs: frameInfo ? Number(frameInfo.variantBlobs) || 0 : 0,
      // P67-S5：皮肤/后端诊断（只数值/名字，不含用户内容）。
      skinId: skinDoc() ? String(skinDoc().id || '') : '',
      skinBackendPref: skinBackendPref(),
      live2dMotion: live2dInfo ? String(frameInfo.motion || '') : '',
      live2dExpression: live2dInfo ? String(frameInfo.expression || '') : '',
      live2dModel: live2dInfo ? `${frameInfo.modelWidth}x${frameInfo.modelHeight}` : '',
      // P70-S5：混合层诊断（前台层/回退原因/淡入淡出/口型/方向；只名字/数值）。
      hybridActiveLayer: hybridInfo ? String(hybridInfo.activeLayer || '') : '',
      hybridFading: hybridInfo ? hybridInfo.fading === true : false,
      hybridFallbackReason: hybridInfo ? String(hybridInfo.fallbackReason || '') : '',
      hybridTalking: hybridInfo ? hybridInfo.talking === true : false,
      hybridDirection: hybridInfo ? String(hybridInfo.direction || '') : '',
      // P70-S7：运行中失败/回退诊断（只事件码/层/动作名；不含正文/路径/token）。
      runtimeFailureCode: runtimeLastFailure ? String(runtimeLastFailure.code || '') : '',
      runtimeFailureLayer: runtimeLastFailure ? String(runtimeLastFailure.layer || '') : '',
      runtimeFailureAction: runtimeLastFailure ? String(runtimeLastFailure.action || '') : '',
      runtimeFallbackCount,
      runtimeFallbackOverride: runtimeFallbackOverride ? String(runtimeFallbackOverride.backend || '') : '',
      walking,
      walkTransform: stage ? stage.style.transform : '',
    });
    statFrames = 0;
    statMaxFrameMs = 0;
    statStart = nowMs();
  };
  setInterval(sendStats, 10000);
  // P66-S7：启动 1.5 秒先报一次，短 smoke/新窗口不必等 10 秒才看到后端/内存/停帧状态。
  setTimeout(sendStats, 1500);


  requestAnimationFrame(frame);
})();
