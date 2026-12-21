/**
 * GENZAI 桌宠 · 动作图视频层（P72-S2 R4/R5 + 动态时长 tempo）
 *
 * 只做「主进程 motion-runtime 发来的播放消息 → 透明 WebM / 锚点图」：
 *   · pose-enter / loop：锚点图垫底 + 姿势循环视频（loop）叠上面；cut 时立刻停掉旧边并换源；
 *   · edge-start：播非循环过渡视频（一次），到站由主进程随后发 pose-enter 收尾；
 *   · edge-end(completed:false)：立刻丢弃边播放状态（不残留半帧）；
 *   · release：停播并释放视频源（隐藏 / 换 pro / whale / 关开关时调用）；
 *   · yield / resume：给旧渲染器让位（气泡口型、显式表情/动作/自拍 override），结束后恢复当前图画面；
 *   · reduce motion：事件照走，但只显示锚点静态图（不播视频）。
 *   · P72-S2 后续（动态时长）：消息带 `tempo` 时 —— 边在 play() 之前设 `video.playbackRate`（播中不改、不 seek、不提前停），
 *     播到自然 `ended` 才回调 onEvent({type:'edge-ended', edgeId, visit}) 供调度到站确认；cycle 姿势按 tempo.loops 播满整圈
 *     （video.loop=false，逐圈 currentTime=0 重播，播满回调 onEvent({type:'cycles-done', poseId, loopId, visit})）；static 仍循环；
 *     reducedMotion 不播视频（只锚点）。没有 tempo 字段时行为与 P72-S2 首版完全一致（旧路径/旧测试不回归）。
 * 不读图文件、不联网、不认识调度；素材只用主进程给的 pet-motion:// URL。
 */
(function (global) {
  'use strict';

  var STYLE_ID = 'pet-motion-layer-style';
  var ACTIVE_CLASS = 'pet-motion-active';
  var CSS = [
    '#pet-motion-layer{position:fixed;inset:0;width:100vw;height:100vh;z-index:20;pointer-events:none;overflow:hidden;display:none;background:transparent}',
    '#pet-motion-layer.on{display:block}',
    // P72-S2 后续：motion 层真正可见时隐藏整个 legacy 旧舞台（#fish/#live2d/#emote 画布）；用 visibility/opacity 不破坏 DOM/布局，
    // 窗口手势监听在 window 上、命中仍按布局/掩膜算，所以拖动/点击/长按不受影响；旧层隐藏后不再出现「旧 Q 版 + 新视频」双层重影。
    'html.pet-motion-active #stage,body.pet-motion-active #stage{visibility:hidden !important;opacity:0 !important;pointer-events:none !important}',
    '#pet-motion-layer img,#pet-motion-layer video{position:absolute;left:0;top:0;width:100%;height:100%;object-fit:contain;object-position:center bottom;background:transparent;pointer-events:none}',
    '#pet-motion-layer video{display:none}',
    '#pet-motion-layer video.on{display:block}',
    '#pet-motion-layer img.off{visibility:hidden}',
  ].join('\n');

  function clampRate(value) {
    var n = Number(value);
    if (!isFinite(n) || n <= 0) return 1;
    return Math.min(4, Math.max(0.25, n));
  }

  function create(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var onError = typeof opts.onError === 'function' ? opts.onError : function () {};
    var onState = typeof opts.onState === 'function' ? opts.onState : function () {};
    var onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : function () {};

    var layer = null;
    var anchor = null;
    var video = null;
    var reducedMotion = false;
    var enabled = true;
    var yielded = false;
    var disposed = false;
    var errorGuard = {};
    var state = {
      visible: false,
      mode: 'idle', // idle | pose | edge
      poseId: '',
      loopId: '',
      edgeId: '',
      anchorSrc: '',
      loopSrc: '',
      loopKind: '',
      loopCycleMs: 0,
      playing: false,
      videoKind: '',
      videoId: '',
      tempo: null,
      tempoVisit: null,
      loopCycles: 0, // >0 = cycle 姿势按圈数播（tempo.isCycle）
      loopsDone: 0,
      lastPoseInfo: null,
    };

    /** 给 html/body 加/去 pet-motion-active：只有 motion 层真正显示时才加 class（隐藏/释放/让位/禁用时同步移除，旧 stage 立刻恢复）。 */
    function setActiveClass(on) {
      if (typeof document === 'undefined') return;
      var roots = [document.documentElement, document.body];
      for (var i = 0; i < roots.length; i += 1) {
        var el = roots[i];
        if (!el || !el.classList) continue;
        try {
          if (on === true) el.classList.add(ACTIVE_CLASS);
          else el.classList.remove(ACTIVE_CLASS);
        } catch (e) { /* ignore */ }
      }
    }

    /** 这一层当前有没有东西可显示：没有就绝不加 .on/active class（宁可露出旧 stage，也不能两层都不可见成空窗）。 */
    function hasShowableContent() {
      if (state.mode === 'idle') return false;
      if (state.anchorSrc) return true;
      if (state.loopSrc) return true;
      if (video) {
        try { if (video.getAttribute('src')) return true; } catch (e) { /* ignore */ }
      }
      return false;
    }

    function ensureDom() {
      if (layer || disposed) return Boolean(layer);
      if (typeof document === 'undefined' || !document.body) return false;
      if (!document.getElementById(STYLE_ID)) {
        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = CSS;
        (document.head || document.documentElement).appendChild(style);
      }
      layer = document.createElement('div');
      layer.id = 'pet-motion-layer';
      layer.setAttribute('aria-hidden', 'true');
      layer.dataset.testid = 'motion-layer';
      anchor = document.createElement('img');
      anchor.alt = '';
      anchor.draggable = false;
      anchor.dataset.testid = 'motion-anchor';
      video = document.createElement('video');
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.autoplay = false;
      video.preload = 'auto';
      video.setAttribute('playsinline', '');
      video.setAttribute('muted', '');
      video.setAttribute('aria-hidden', 'true');
      video.dataset.testid = 'motion-video';
      video.addEventListener('error', function () {
        reportVideoError('error');
      });
      video.addEventListener('ended', function () {
        onVideoEnded();
      });
      layer.appendChild(anchor);
      layer.appendChild(video);
      document.body.appendChild(layer);
      return true;
    }

    function emitEvent(detail) {
      if (!detail || typeof detail !== 'object') return;
      var payload = { at: Date.now() };
      for (var k in detail) if (Object.prototype.hasOwnProperty.call(detail, k)) payload[k] = detail[k];
      try { onEvent(payload); } catch (e) { /* 回调失败不影响播放 */ }
    }

    /** 视频自然播完（非 reduce motion、非被 release/cut 移除源）：边 → 上报到站确认；cycle 循环 → 计圈/重播/上报。 */
    function onVideoEnded() {
      if (disposed || !video) return;
      var base = {
        visit: state.tempoVisit,
        currentTime: Number(video.currentTime) || 0,
        duration: Number(video.duration) || 0,
        playbackRate: Number(video.playbackRate) || 1,
      };
      if (state.videoKind === 'edge' && state.mode === 'edge' && state.edgeId) {
        // 边整段播完：保持最后一帧等主进程 pose-enter 接手（调度器以本确认 + wallMs 才到站）。
        if (!state.playing) return; // 已上报过/已停：不重复发确认
        state.playing = false;
        try { video.pause(); } catch (e) { /* ignore */ }
        emitEvent({ type: 'edge-ended', edgeId: state.edgeId, clipMs: state.tempo && state.tempo.clipMs ? state.tempo.clipMs : 0, wallMs: state.tempo && state.tempo.wallMs ? state.tempo.wallMs : 0, currentTime: base.currentTime, duration: base.duration, playbackRate: base.playbackRate, visit: base.visit });
        emitState();
        return;
      }
      if (state.videoKind === 'loop' && state.loopCycles > 0 && state.mode === 'pose') {
        if (state.loopsDone >= state.loopCycles) return; // 已播满上报过：不重复发 cycles-done
        state.loopsDone += 1;
        if (state.loopsDone < state.loopCycles) {
          // 还有整圈要播：回到循环起点重播（不改 rate、不 seek 到中间）。
          try { video.currentTime = 0; } catch (e) { /* ignore */ }
          if (!yielded && enabled && !reducedMotion) {
            var attempt = video.play();
            state.playing = true;
            if (attempt && typeof attempt.then === 'function') {
              attempt.catch(function (error) {
                var name = String(error && error.name || '');
                if (name === 'AbortError') return;
                state.playing = false;
                reportVideoError('play-rejected');
              });
            }
          }
        } else {
          // 播满指定圈数：停在最后一帧，等主进程在 holdMs 后发下一条命令（pose-enter/loop/edge-start）。
          state.playing = false;
          try { video.pause(); } catch (e) { /* ignore */ }
          emitEvent({ type: 'cycles-done', poseId: state.poseId, loopId: state.loopId, visit: state.tempoVisit, loops: state.loopCycles, loopsDone: state.loopsDone, playbackRate: base.playbackRate, duration: base.duration });
        }
        emitState();
      }
    }

    function reportVideoError(via) {
      if (disposed) return;
      var kind = state.videoKind || video.dataset.kind || '';
      var id = state.videoId || video.dataset.id || '';
      if (kind !== 'edge' && kind !== 'loop') return;
      var key = kind + ':' + id + ':' + String(video.getAttribute('src') || '');
      if (errorGuard[key]) return;
      errorGuard[key] = true;
      state.playing = false;
      try {
        if (video.parentNode) video.classList.remove('on');
      } catch (e) { /* ignore */ }
      // 视频坏了：把锚点图重新露出来（视频播放期间锚点图一直隐藏，不能垫在透明视频下面造成重影）。
      // 锚点也没有 → 立刻撤掉 active class 露出旧 stage，避免空窗。
      if (state.anchorSrc && anchor) { try { anchor.classList.remove('off'); } catch (e) { /* ignore */ } }
      if (!state.anchorSrc) hideLayer();
      try { onError({ kind: kind, id: id, via: String(via || 'error') }); } catch (e) { /* ignore */ }
    }

    function emitState() {
      try { onState(snapshot()); } catch (e) { /* ignore */ }
    }

    function showLayer() {
      if (!enabled || disposed || yielded) return;
      if (!ensureDom()) return;
      if (!hasShowableContent()) { hideLayer(); return; }
      layer.classList.add('on');
      state.visible = true;
      setActiveClass(true);
    }

    function hideLayer() {
      if (layer) layer.classList.remove('on');
      state.visible = false;
      setActiveClass(false);
    }

    function stopVideo(release) {
      if (!video) return;
      try { video.pause(); } catch (e) { /* ignore */ }
      state.playing = false;
      if (release) {
        try { video.removeAttribute('src'); } catch (e) { /* ignore */ }
        try { video.load(); } catch (e) { /* ignore */ }
        video.classList.remove('on');
        state.videoKind = '';
        state.videoId = '';
        video.dataset.kind = '';
        video.dataset.id = '';
      }
    }

    function setAnchor(src) {
      if (!anchor) return;
      var next = String(src || '');
      state.anchorSrc = next;
      if (next) {
        if (anchor.getAttribute('src') !== next) anchor.setAttribute('src', next);
        anchor.classList.remove('off');
      } else {
        anchor.removeAttribute('src');
        anchor.classList.add('off');
      }
    }

    function loopAllowed() {
      return !reducedMotion && Boolean(state.loopSrc);
    }

    function playAttempt() {
      var attempt = video.play();
      state.playing = true;
      if (attempt && typeof attempt.then === 'function') {
        attempt.catch(function (error) {
          var name = String(error && error.name || '');
          if (name === 'AbortError') return;
          state.playing = false;
          reportVideoError('play-rejected');
        });
      }
    }

    function playLoop(info, restart) {
      // info: {poseId, loopId, anchorSrc, loop:{id, kind, src, durationMs}, tempo?:{isCycle, loops, holdMs, playbackRate, cycleMs, visit, ...}}
      var loop = info && info.loop && typeof info.loop === 'object' ? info.loop : {};
      var tempo = info && info.tempo && typeof info.tempo === 'object' ? info.tempo : null;
      var prevVisit = state.tempoVisit;
      var prevLoopId = state.loopId;
      var prevTempo = state.tempo;
      state.mode = 'pose';
      state.poseId = String(info && info.poseId || '');
      state.loopId = String(info && info.loopId || loop.id || '');
      state.loopSrc = String(loop.src || '');
      state.loopKind = String(loop.kind || '');
      state.loopCycleMs = Number(loop.durationMs) || 0;
      state.edgeId = '';
      var nextTempo = tempo || null;
      var nextVisit = nextTempo && nextTempo.visit !== undefined ? nextTempo.visit : null;
      // tempo 状态必须在 loopAllowed 早退之前落定：reducedMotion 下进入的 cycle 姿势也要记住计划，
      // 关闭 reducedMotion 时 setReducedMotion 才能按同一份计划（loops/rate/visit）恢复视频。
      state.tempo = nextTempo;
      state.tempoVisit = nextVisit;
      state.lastPoseInfo = info;
      setAnchor(info && info.anchorSrc);
      showLayer();
      if (!video) return;
      if (!loopAllowed()) {
        state.loopCycles = 0;
        state.loopsDone = 0;
        stopVideo(true);
        emitState();
        return;
      }
      var sameSrc = video.dataset.kind === 'loop' && video.dataset.id === state.loopId && video.getAttribute('src') === state.loopSrc;
      var sameTempoVisit = nextTempo
        ? (prevTempo !== null && prevVisit === nextVisit && prevLoopId === state.loopId)
        : (prevTempo === null && prevVisit === null);
      var continueSame = sameSrc && !restart && sameTempoVisit;
      state.videoKind = 'loop';
      state.videoId = state.loopId;
      video.dataset.kind = 'loop';
      video.dataset.id = state.loopId;
      video.classList.add('on');
      // 透明视频层已经画出完整人物；锚点只是兜底静帧。视频显示期间必须隐藏锚点，否则待机锚点
      // 会垫在走路/吃饭等透明视频下面叠成两个不同姿势（持续重影的真因）。
      if (anchor) anchor.classList.add('off');
      if (continueSame) {
        // 同一个循环（同一 visit）已在播：不重新 load / 不重头播 / 不重置已播圈数；被 yield 暂停的恢复播放。
        if (!yielded && video.paused) {
          try { video.playbackRate = clampRate(nextTempo && nextTempo.playbackRate ? nextTempo.playbackRate : 1); } catch (e) { /* ignore */ }
          playAttempt();
        }
        emitState();
        return;
      }
      if (nextTempo && nextTempo.isCycle === true && Number(nextTempo.loops) > 0) {
        // cycle 姿势：按动态时长播满 loops 整圈（loop=false，逐圈在 ended 里重播）。
        state.loopCycles = Math.max(1, Math.round(Number(nextTempo.loops) || 1));
        state.loopsDone = 0;
      } else {
        state.loopCycles = 0;
        state.loopsDone = 0;
      }
      errorGuard['loop:' + state.loopId + ':' + state.loopSrc] = false;
      video.loop = state.loopCycles === 0;
      if (!sameSrc) video.setAttribute('src', state.loopSrc);
      // 开播/换源前设 rate；播中不改（tempo 的 loopRate 只在进入循环时设定）。
      try { video.playbackRate = clampRate(nextTempo && nextTempo.playbackRate ? nextTempo.playbackRate : 1); } catch (e) { /* ignore */ }
      try { video.currentTime = 0; } catch (e) { /* ignore */ }
      if (yielded) { emitState(); return; }
      playAttempt();
      emitState();
    }

    function playEdge(cmd) {
      var tempo = cmd.tempo && typeof cmd.tempo === 'object' ? cmd.tempo : null;
      state.mode = 'edge';
      state.edgeId = String(cmd.edgeId || '');
      state.poseId = String(cmd.from || '');
      state.loopId = '';
      state.tempo = tempo;
      state.tempoVisit = tempo && tempo.visit !== undefined ? tempo.visit : null;
      state.loopCycles = 0;
      state.loopsDone = 0;
      if (cmd.toAnchorSrc) setAnchor(cmd.toAnchorSrc);
      showLayer();
      if (!video) return;
      if (reducedMotion) {
        // 减少动效：不播过渡视频，只留锚点静态图（优先目标锚点）。
        stopVideo(true);
        emitState();
        return;
      }
      var src = String(cmd.src || '');
      if (!src) { reportVideoError('empty-src'); return; }
      state.videoKind = 'edge';
      state.videoId = state.edgeId;
      video.dataset.kind = 'edge';
      video.dataset.id = state.edgeId;
      video.classList.add('on');
      if (anchor) anchor.classList.add('off');
      errorGuard['edge:' + state.edgeId + ':' + src] = false;
      video.loop = false;
      if (video.getAttribute('src') !== src) video.setAttribute('src', src);
      // 必须在 play() 之前设 playbackRate：整段以同一速率播完（不 seek、不中途改、不提前停）。
      try { video.playbackRate = clampRate(tempo && tempo.playbackRate ? tempo.playbackRate : 1); } catch (e) { /* ignore */ }
      try { video.currentTime = 0; } catch (e) { /* ignore */ }
      if (yielded) { emitState(); return; }
      playAttempt();
      emitState();
    }

    function release(reason) {
      state.mode = 'idle';
      state.poseId = '';
      state.loopId = '';
      state.edgeId = '';
      state.loopSrc = '';
      state.loopKind = '';
      state.loopCycleMs = 0;
      state.anchorSrc = '';
      state.tempo = null;
      state.tempoVisit = null;
      state.loopCycles = 0;
      state.loopsDone = 0;
      state.lastPoseInfo = null;
      yielded = false;
      stopVideo(true);
      if (anchor) { anchor.removeAttribute('src'); anchor.classList.add('off'); }
      hideLayer();
      emitState();
    }

    function yieldLayer() {
      if (yielded) return;
      yielded = true;
      stopVideo(false);
      hideLayer();
      emitState();
    }

    function resumeLayer() {
      if (!yielded) { return; }
      yielded = false;
      if (!enabled) return;
      showLayer();
      if (!video) return;
      if (state.mode === 'edge') {
        if (reducedMotion) { emitState(); return; }
        video.classList.add('on');
        if (anchor) anchor.classList.add('off');
        try { video.playbackRate = clampRate(state.tempo && state.tempo.playbackRate ? state.tempo.playbackRate : video.playbackRate); } catch (e) { /* ignore */ }
        playAttempt();
      } else if (state.mode === 'pose') {
        var info = state.lastPoseInfo || { poseId: state.poseId, loopId: state.loopId, anchorSrc: state.anchorSrc, tempo: state.tempo, loop: { id: state.loopId, kind: state.loopKind, src: state.loopSrc, durationMs: state.loopCycleMs } };
        playLoop(info, false);
      }
      emitState();
    }

    function apply(cmd) {
      if (disposed || !cmd || typeof cmd !== 'object') return snapshot();
      if (!ensureDom()) return snapshot();
      var type = String(cmd.type || '');
      if (type === 'pose-enter') {
        playEdgeStop();
        playLoop(cmd, cmd.cut === true || cmd.viaEdge || state.mode !== 'pose' || state.poseId !== String(cmd.poseId || ''));
      } else if (type === 'loop') {
        playLoop(cmd, true);
      } else if (type === 'edge-start') {
        playEdge(cmd);
      } else if (type === 'edge-end') {
        if (cmd.completed !== true) playEdgeStop();
        else if (state.mode === 'edge') { /* 等紧随的 pose-enter；先收掉边层，锚点图在下面 */ }
      } else if (type === 'release') {
        release(String(cmd.reason || ''));
      } else if (type === 'yield') {
        yieldLayer();
      } else if (type === 'resume') {
        resumeLayer();
      } else if (type === 'reduced-motion') {
        setReducedMotion(cmd.value === true);
      }
      emitState();
      return snapshot();
    }

    function playEdgeStop() {
      if (!video) return;
      if (state.videoKind === 'edge' || state.mode === 'edge') {
        // 丢弃边播放状态：不把半帧留在台面上，锚点/循环随之接管。
        stopVideo(true);
      }
      state.edgeId = '';
    }

    function setReducedMotion(value) {
      var next = value === true;
      if (next === reducedMotion) return;
      reducedMotion = next;
      if (disposed || !ensureDom()) return;
      if (reducedMotion) {
        stopVideo(true);
        // 只显示锚点静帧：视频已收掉时把锚点图重新露出来（视频播放期间锚点一直隐藏）。
        if (anchor && state.anchorSrc) anchor.classList.remove('off');
      } else if (state.mode === 'pose' && state.loopSrc && enabled) {
        // 恢复：按当前 tempo（若存在）重新播循环；已播圈数从 0 重新计（reduce-motion 期间不播视频）。
        if (state.lastPoseInfo) {
          state.loopCycles = 0;
          state.loopsDone = 0;
          playLoop(state.lastPoseInfo, true);
        } else {
          playLoop({ poseId: state.poseId, loopId: state.loopId, anchorSrc: state.anchorSrc, loop: { id: state.loopId, kind: state.loopKind, src: state.loopSrc, durationMs: state.loopCycleMs } }, true);
        }
      }
      emitState();
    }

    function setEnabled(value) {
      enabled = value !== false;
      if (!enabled) {
        hideLayer();
        stopVideo(true);
      } else if (state.mode !== 'idle') {
        showLayer();
      }
      emitState();
    }

    function snapshot() {
      return {
        visible: state.visible === true,
        mode: state.mode,
        poseId: state.poseId,
        loopId: state.loopId,
        edgeId: state.edgeId,
        anchorSrc: state.anchorSrc,
        loopSrc: state.loopSrc,
        loopKind: state.loopKind,
        playing: state.playing === true,
        videoKind: state.videoKind,
        videoId: state.videoId,
        reducedMotion: reducedMotion === true,
        yielded: yielded === true,
        enabled: enabled === true,
        videoSrc: video ? String(video.getAttribute('src') || '') : '',
        videoReadyState: video ? Number(video.readyState) || 0 : 0,
        videoWidth: video ? Number(video.videoWidth) || 0 : 0,
        videoHeight: video ? Number(video.videoHeight) || 0 : 0,
        videoPaused: video ? video.paused === true : true,
        videoCurrentTime: video ? Number(video.currentTime) || 0 : 0,
        videoDuration: video ? Number(video.duration) || 0 : 0,
        videoEnded: video ? video.ended === true : false,
        videoLoop: video ? video.loop === true : false,
        playbackRate: video ? Number(video.playbackRate) || 1 : 1,
        tempo: state.tempo ? { visit: state.tempoVisit, playbackRate: state.tempo.playbackRate, wallMs: state.tempo.wallMs || 0, clipMs: state.tempo.clipMs || 0, isCycle: state.tempo.isCycle === true, loops: state.tempo.loops || 0, holdMs: state.tempo.holdMs || 0 } : null,
        tempoVisit: state.tempoVisit,
        loopCycles: state.loopCycles || 0,
        loopsDone: state.loopsDone || 0,
      };
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      stopVideo(true);
      try { if (layer && layer.parentNode) layer.parentNode.removeChild(layer); } catch (e) { /* ignore */ }
      setActiveClass(false);
      layer = null;
      anchor = null;
      video = null;
    }

    if (opts.reducedMotion === true) reducedMotion = true;
    return {
      apply: apply,
      setReducedMotion: setReducedMotion,
      setEnabled: setEnabled,
      release: release,
      snapshot: snapshot,
      dispose: dispose,
    };
  }

  global.PetMotionPlayer = { create: create };
})(typeof window !== 'undefined' ? window : globalThis);
