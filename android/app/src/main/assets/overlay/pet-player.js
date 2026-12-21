/**
 * @file mobile/pet-player.js
 * @role P72-S7 手机端桌宠**播放器**（角色页「桌宠」子页签 + 后续 S8 悬浮层可复用的同一套纯 ESM + 缓存约定）：
 *       - 播动作图：姿势循环（video loop）/ 有向过渡边（video 不循环）/ 减少动态或 WebM 不可用 → 锚点图静态回退；
 *       - 兼容旧帧包：pro/flash 已烘 WebM（loop/oneShot）与预览图、水彩鲸双帧 + 参数摆动/眨眼；
 *       - 素材一律经 `pet-asset-loader`（IndexedDB `genzai-mobile-pet` + 条目 bytes/sha256 校验）；没缓存且离线 → 明确缺素材占位；
 *       - 视频 error / play() 非 Abort 拒绝 / 6.5s 未就绪 → 本会话禁用 WebM 并按候选顺序回退静态图（不假装播）。
 * @exports createPetPlayer, PET_VIDEO_LOAD_TIMEOUT_MS
 * @deps ./ui.js（el/setCssVar）、./pet-asset-loader.js、./pet-motion.js（候选顺序/条目索引）
 * @note 不直接发网络请求（下载由注入的 fetchEntry/loader 走既有加密通道）；不写内联 style（只用 setCssVar）；
 *       不写任何记忆/情绪；不拥有轮询/命令逻辑（控制器负责）。所有定时器/对象 URL 在 release() 清理。
 */
import { el, setCssVar } from './ui.js';
import { createPetAssetLoader } from './pet-asset-loader.js';
import { motionEntryMaps, motionPlaybackCandidates, formPreviewEntryId } from './pet-motion.js';

export const PET_VIDEO_LOAD_TIMEOUT_MS = 6500;
const WHALE_DEFAULT_ANIM = Object.freeze({
  tail: { rootX: 0.72, ampPx: 3, ms: 2600 },
  breath: { ms: 3200, scaleX: 0.004, scaleY: 0.018 },
  blink: { durationMs: 120, minGapMs: 4000, maxGapMs: 6000 },
});
const WHALE_LIMITS = Object.freeze({ tailMsMin: 600, tailMsMax: 12000, ampMax: 24, breathMsMin: 800, breathMsMax: 12000, scaleMax: 0.08, blinkGapMin: 500, blinkGapMax: 60000, blinkMsMax: 800 });

function firstCodePoint(text) {
  const s = String(text ?? '').trim();
  if (!s) return 'ta';
  try {
    const chars = Array.from(s);
    return chars[0] || 'ta';
  } catch { return 'ta'; }
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function whaleAnimOf(legacyManifest) {
  const raw = legacyManifest?.forms?.whale?.anim;
  const src = raw && typeof raw === 'object' ? raw : {};
  const tail = src.tail && typeof src.tail === 'object' ? src.tail : {};
  const breath = src.breath && typeof src.breath === 'object' ? src.breath : {};
  const blink = src.blink && typeof src.blink === 'object' ? src.blink : {};
  return {
    tailMs: Math.round(clampNumber(tail.ms, WHALE_LIMITS.tailMsMin, WHALE_LIMITS.tailMsMax, WHALE_DEFAULT_ANIM.tail.ms)),
    tailAmpPx: clampNumber(tail.ampPx, 0, WHALE_LIMITS.ampMax, WHALE_DEFAULT_ANIM.tail.ampPx),
    tailRoot: clampNumber(tail.rootX, 0, 1, WHALE_DEFAULT_ANIM.tail.rootX),
    breathMs: Math.round(clampNumber(breath.ms, WHALE_LIMITS.breathMsMin, WHALE_LIMITS.breathMsMax, WHALE_DEFAULT_ANIM.breath.ms)),
    breathScaleX: clampNumber(breath.scaleX, 0, WHALE_LIMITS.scaleMax, WHALE_DEFAULT_ANIM.breath.scaleX),
    breathScaleY: clampNumber(breath.scaleY, 0, WHALE_LIMITS.scaleMax, WHALE_DEFAULT_ANIM.breath.scaleY),
    blinkMs: Math.round(clampNumber(blink.durationMs, 40, WHALE_LIMITS.blinkMsMax, WHALE_DEFAULT_ANIM.blink.durationMs)),
    blinkMinMs: Math.round(clampNumber(blink.minGapMs, WHALE_LIMITS.blinkGapMin, WHALE_LIMITS.blinkGapMax, WHALE_DEFAULT_ANIM.blink.minGapMs)),
    blinkMaxMs: Math.round(clampNumber(blink.maxGapMs, WHALE_LIMITS.blinkGapMin, WHALE_LIMITS.blinkGapMax, WHALE_DEFAULT_ANIM.blink.maxGapMs)),
  };
}

/**
 * @param {{host:HTMLElement, cache?:object, fetchEntry?:Function, loader?:object, now?:Function,
 *   setTimer?:Function, clearTimer?:Function, createObjectURL?:Function, revokeObjectURL?:Function,
 *   onChange?:Function, name?:string}} options
 */
export function createPetPlayer(options = {}) {
  const host = options.host;
  if (!host) throw new TypeError('createPetPlayer 需要 host');
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (id) => clearTimeout(id);
  const makeUrl = typeof options.createObjectURL === 'function'
    ? options.createObjectURL
    : (blob) => URL.createObjectURL(blob);
  const dropUrl = typeof options.revokeObjectURL === 'function'
    ? options.revokeObjectURL
    : (url) => URL.revokeObjectURL(url);
  const loader = options.loader || createPetAssetLoader({
    cache: options.cache, fetchEntry: options.fetchEntry, now,
  });

  let legacyManifest = null;
  let motionManifest = null;
  let generation = 0;
  let webmBlocked = false;
  let blinkTimer = 0;
  let blinkOffTimer = 0;
  let watchdog = 0;
  let activeUrls = [];
  let playerName = String(options.name || 'ta');
  let current = { kind: 'none', entryId: '', source: '', mode: 'placeholder', fromCache: false, note: '', request: null, index: -1, candidates: [] };

  function emitTempoEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    if (typeof options.onTempoEvent !== 'function') return;
    try { options.onTempoEvent(evt); } catch { /* 观察方失败不卡播放 */ }
  }

  const video = el('video', {
    className: 'pet-player-media pet-player-video',
    attrs: { muted: '', playsinline: '', preload: 'none', 'aria-hidden': 'true' },
  });
  try { video.muted = true; video.playsInline = true; } catch {}
  const image = el('img', { className: 'pet-player-media pet-player-img', attrs: { alt: '', 'aria-hidden': 'true' } });
  const whale = el('div', { className: 'pet-player-whale', attrs: { 'aria-hidden': 'true' } });
  const whaleSway = el('span', { className: 'pet-player-whale-sway' });
  const whaleBase = el('img', { className: 'pet-player-whale-img', attrs: { alt: '', 'aria-hidden': 'true' } });
  const whaleBlink = el('img', { className: 'pet-player-whale-img pet-player-whale-blink', attrs: { alt: '', 'aria-hidden': 'true' } });
  whaleSway.append(whaleBase, whaleBlink);
  whale.append(whaleSway);
  const placeholder = el('span', { className: 'pet-player-placeholder', text: firstCodePoint(playerName), attrs: { 'aria-hidden': 'true' } });
  host.append(video, image, whale, placeholder);
  for (const node of [video, image, whale, whaleBlink]) node.hidden = true;

  function noteChange() {
    if (typeof options.onChange === 'function') { try { options.onChange(view()); } catch {} }
  }

  function revoke(url) {
    if (!url) return;
    const i = activeUrls.indexOf(url);
    if (i >= 0) activeUrls.splice(i, 1);
    try { dropUrl(url); } catch {}
  }

  function stopBlink() {
    if (blinkTimer) { clearTimer(blinkTimer); blinkTimer = 0; }
    if (blinkOffTimer) { clearTimer(blinkOffTimer); blinkOffTimer = 0; }
    whaleBlink.hidden = true;
  }

  function makeBlobUrl(bytes, mime) {
    try {
      const raw = toBytes(bytes);
      if (!raw || typeof Blob !== 'function') return '';
      const url = String(makeUrl(new Blob([raw], { type: mime || 'application/octet-stream' })) || '');
      if (url) activeUrls.push(url);
      return url;
    } catch { return ''; }
  }

  /**
   * P72-S8-fix2：占位「她」泡的双保险显示/隐藏（真机透明悬浮层出现过媒体已显示、占位泡仍叠在人物上的现象）：
   * hidden 属性 + hidden 属性字符串。hideVisuals 也调用它，保证 media 与占位不会同时被标成可见。
   * （悬浮层 overlay.js 还额外用 CSS + 内联 display:none !important + 从 DOM 移除做第三重保护；本文件保持不写内联 style。）
   */
  function setPlaceholderShown(show) {
    placeholder.hidden = !show;
    try { if (show) placeholder.removeAttribute('hidden'); else placeholder.setAttribute('hidden', ''); } catch {}
  }

  function hideVisuals() {
    video.hidden = true;
    image.hidden = true;
    whale.hidden = true;
    setPlaceholderShown(false);
  }

  /** 停止一切播放并释放对象 URL（不改 manifest；不动 host）。 */
  function release({ keepRequest = false } = {}) {
    generation += 1;
    stopBlink();
    if (watchdog) { clearTimer(watchdog); watchdog = 0; }
    try {
      video.pause();
      video.removeAttribute('src');
      video.removeAttribute('loop');
      video.load();
    } catch {}
    try { image.removeAttribute('src'); } catch {}
    try { whaleBase.removeAttribute('src'); whaleBlink.removeAttribute('src'); } catch {}
    for (const url of activeUrls.splice(0)) { try { dropUrl(url); } catch {} }
    hideVisuals();
    setPlaceholderShown(true);
    placeholder.textContent = firstCodePoint(playerName);
    current = { kind: 'none', entryId: '', source: '', mode: 'placeholder', fromCache: false, note: '', ...(keepRequest && current.request ? { request: current.request, candidates: current.candidates || [] } : {}), index: -1, candidates: [] };
  }

  function setManifests({ legacy = null, motion = null } = {}) {
    legacyManifest = legacy && typeof legacy === 'object' ? legacy : null;
    motionManifest = motion && typeof motion === 'object' ? motion : null;
  }

  function setName(name) {
    playerName = String(name || 'ta');
    if (current.kind === 'none') placeholder.textContent = firstCodePoint(playerName);
  }

  function findLegacyEntry(id) {
    if (!id || !legacyManifest || !Array.isArray(legacyManifest.entries)) return null;
    return legacyManifest.entries.find((entry) => entry && entry.id === id) || null;
  }

  function resolveCandidate(candidate) {
    if (candidate.source === 'motion') {
      if (!motionManifest) return null;
      const entry = motionEntryMaps(motionManifest).byId.get(candidate.entryId) || null;
      return entry ? { entry, manifest: motionManifest } : null;
    }
    const entry = findLegacyEntry(candidate.entryId);
    return entry ? { entry, manifest: legacyManifest } : null;
  }

  function isWhaleEntry(entry, manifest) {
    if (!entry) return false;
    if (entry.form === 'whale') return true;
    if (manifest === legacyManifest) {
      const whaleDoc = legacyManifest?.forms?.whale;
      if (whaleDoc && (entry.id === whaleDoc.default || entry.id === whaleDoc.preview || entry.id === whaleDoc.blink)) return entry.kind === 'image';
    }
    return false;
  }

  function candidatesFor(request, reducedMotion) {
    if (!request) return [];
    if (request.kind === 'motion') {
      return motionPlaybackCandidates(request.state || {}, motionManifest, {
        reducedMotion, legacyManifest, legacyForm: String(request.legacyForm || request.state?.form || ''),
      });
    }
    if (request.kind === 'legacy') {
      const form = String(request.form || 'pro');
      const formDoc = legacyManifest?.forms?.[form] || legacyManifest?.forms?.pro || null;
      const out = [];
      const add = (entry, loop) => {
        if (!entry || !entry.id || out.some((item) => item.entryId === entry.id)) return;
        out.push({ source: 'legacy', entryId: entry.id, loop: loop === true, reduced: reducedMotion === true });
      };
      const entry = findLegacyEntry(request.assetId) || (formDoc ? findLegacyEntry(String(formDoc.default || '')) : null);
      const preview = formDoc ? findLegacyEntry(String(formDoc.preview || formDoc.default || '')) : null;
      if (reducedMotion) {
        add(preview || entry, false);
        return out;
      }
      if (entry) add(entry, entry.kind === 'video' && entry.loop === true && request.loop !== false);
      if (preview && (!entry || preview.id !== entry.id)) add(preview, false);
      return out;
    }
    return [];
  }

  function playVideo(entry, got, gen, candidate, index, candidates) {
    const url = makeBlobUrl(got.bytes, entry.mime);
    if (!url) throw Object.assign(new Error('素材放不出来'), { code: 'PET_ASSET_URL' });
    stopBlink();
    if (watchdog) { clearTimer(watchdog); watchdog = 0; }
    hideVisuals();
    setPlaceholderShown(false);
    // P72-S7-tempo：本地动作图（仅本地/离线；电脑在线镜像不带 request.tempo）按 S2 纯逻辑计划播。
    // 计划由 pet-tempo 控制器的 planEdge/planPose 产出（clipMs 来自缓存公开清单的图时长），
    // 这里只在 video.play() 之前设 rate/loop；不改 src/不改 rate during play。
    const reqTempo = current.request && current.request.tempo && typeof current.request.tempo === 'object'
      ? current.request.tempo : null;
    const edgeTempo = reqTempo && reqTempo.kind === 'edge' && entry.role === 'edge' ? reqTempo : null;
    const cycleTempo = reqTempo && reqTempo.kind === 'pose' && reqTempo.isCycle === true && entry.role === 'loop' ? reqTempo : null;
    const loop = edgeTempo || cycleTempo ? false : (candidate.loop === true && entry.role !== 'edge' && entry.kind === 'video');
    const rawRate = edgeTempo ? edgeTempo.playbackRate : cycleTempo ? cycleTempo.playbackRate : 1;
    const rate = clampNumber(rawRate, 0.5, 2, 1);
    let tempoState = null;
    if (edgeTempo) {
      tempoState = {
        kind: 'edge', edgeId: String(edgeTempo.edgeId || (current.request?.state && current.request.state.edgeId) || ''),
        visit: Number(edgeTempo.visit) || 0, clipMs: Number(edgeTempo.clipMs) || 0,
        wallMs: Number(edgeTempo.wallMs) || 0, playbackRate: rate, endedSent: false,
      };
    } else if (cycleTempo) {
      const wantedLoops = Math.round(Number(cycleTempo.loops) || 1);
      tempoState = {
        kind: 'pose-cycle',
        poseId: String(cycleTempo.poseId || (current.request?.state && current.request.state.poseId) || ''),
        loopId: String(cycleTempo.loopId || (current.request?.state && current.request.state.loopId) || ''),
        visit: Number(cycleTempo.visit) || 0, loops: Math.max(1, Math.min(8, wantedLoops)),
        loopsDone: 0, playbackRate: rate, cycleMs: Number(cycleTempo.cycleMs) || 0, cyclesSent: false,
      };
    }
    current = {
      kind: 'video', entryId: String(entry.id), source: candidate.source, mode: 'video',
      fromCache: got.fromCache === true, note: '', request: current.request, index, candidates, loop,
      tempo: tempoState,
    };
    video.hidden = false;
    try { video.muted = true; video.playsInline = true; video.loop = loop; } catch {}
    try { video.src = url; video.load(); } catch {}
    try {
      if ('defaultPlaybackRate' in video) video.defaultPlaybackRate = rate;
      video.playbackRate = rate;
    } catch {}
    let played = null;
    try { played = video.play(); } catch { handleVideoIssue(gen); return; }
    if (played && typeof played.catch === 'function') {
      played.catch((error) => {
        if (gen !== generation || current.kind !== 'video') return;
        if (String(error?.name || '') === 'AbortError') return;
        handleVideoIssue(gen);
      });
    }
    watchdog = setTimer(() => {
      watchdog = 0;
      if (gen !== generation || current.kind !== 'video') return;
      const ready = Number(video.readyState) || 0;
      if (video.error || ready === 0) handleVideoIssue(gen);
    }, PET_VIDEO_LOAD_TIMEOUT_MS);
  }

  /** P72-S7-tempo：边播到自然 ended 才确认到站；cycle 逐圈重播，播满 loops 圈停末帧并报 cycles-done。 */
  function onVideoEnded() {
    if (current.kind !== 'video') return;
    const t = current.tempo;
    if (!t || typeof t !== 'object') return;
    if (t.kind === 'edge') {
      if (t.endedSent) return;
      t.endedSent = true;
      let duration = 0;
      try { duration = Number(video.duration) || 0; } catch {}
      emitTempoEvent({
        type: 'edge-ended', edgeId: t.edgeId, visit: t.visit, clipMs: t.clipMs, wallMs: t.wallMs,
        playbackRate: t.playbackRate, currentTime: Number(video.currentTime) || 0, duration,
      });
      return;
    }
    if (t.kind === 'pose-cycle') {
      if (t.cyclesSent) return;
      t.loopsDone += 1;
      if (t.loopsDone < t.loops) {
        try { video.currentTime = 0; } catch {}
        let played = null;
        try { played = video.play(); } catch { handleVideoIssue(generation); return; }
        if (played && typeof played.catch === 'function') {
          played.catch((error) => {
            if (String(error?.name || '') === 'AbortError') return;
          });
        }
        noteChange();
        return;
      }
      t.cyclesSent = true;
      try { video.pause(); } catch {}
      let duration = 0;
      try { duration = Number(video.duration) || 0; } catch {}
      emitTempoEvent({
        type: 'cycles-done', poseId: t.poseId, loopId: t.loopId, visit: t.visit,
        loops: t.loops, loopsDone: t.loopsDone, playbackRate: t.playbackRate, duration,
      });
      noteChange();
    }
  }

  function playImage(entry, got, gen, candidate, index, candidates) {
    const url = makeBlobUrl(got.bytes, entry.mime);
    if (!url) throw Object.assign(new Error('素材放不出来'), { code: 'PET_ASSET_URL' });
    stopBlink();
    if (watchdog) { clearTimer(watchdog); watchdog = 0; }
    hideVisuals();
    setPlaceholderShown(false);
    current = {
      kind: 'image', entryId: String(entry.id), source: candidate.source, mode: 'image',
      fromCache: got.fromCache === true, note: '', request: current.request, index, candidates,
    };
    image.src = url;
    image.hidden = false;
  }

  function applyWhaleAnim(anim) {
    setCssVar(whale, '--m-pet-breath-ms', `${anim.breathMs}ms`);
    setCssVar(whale, '--m-pet-breath-sx', String(1 + anim.breathScaleX));
    setCssVar(whale, '--m-pet-breath-sy', String(1 + anim.breathScaleY));
    setCssVar(whale, '--m-pet-tail-ms', `${anim.tailMs}ms`);
    setCssVar(whale, '--m-pet-tail-amp', `${anim.tailAmpPx}px`);
    setCssVar(whale, '--m-pet-tail-root', `${Math.round(anim.tailRoot * 100)}%`);
  }

  function startBlink(anim, gen) {
    stopBlink();
    if (current.reduced === true) return;
    const span = Math.max(0, anim.blinkMaxMs - anim.blinkMinMs);
    const schedule = () => {
      const gap = anim.blinkMinMs + Math.round(Math.random() * span);
      blinkTimer = setTimer(() => {
        blinkTimer = 0;
        if (gen !== generation || current.kind !== 'whale' || current.reduced === true) return;
        whaleBlink.hidden = false;
        blinkOffTimer = setTimer(() => {
          blinkOffTimer = 0;
          whaleBlink.hidden = true;
          if (gen === generation && current.kind === 'whale' && current.reduced !== true) schedule();
        }, anim.blinkMs);
      }, gap);
    };
    schedule();
  }

  function playWhale(entry, got, gen, candidate, index, candidates, { reducedMotion = false } = {}) {
    const url = makeBlobUrl(got.bytes, entry.mime);
    if (!url) throw Object.assign(new Error('素材放不出来'), { code: 'PET_ASSET_URL' });
    stopBlink();
    if (watchdog) { clearTimer(watchdog); watchdog = 0; }
    hideVisuals();
    setPlaceholderShown(false);
    const anim = whaleAnimOf(legacyManifest);
    current = {
      kind: 'whale', entryId: String(entry.id), source: candidate.source, mode: 'whale',
      fromCache: got.fromCache === true, note: '', request: current.request, index, candidates, reduced: reducedMotion === true,
    };
    applyWhaleAnim(anim);
    whaleBase.src = url;
    whale.hidden = false;
    const whaleDoc = legacyManifest?.forms?.whale;
    const blinkEntry = !reducedMotion && whaleDoc?.blink && whaleDoc.blink !== entry.id ? findLegacyEntry(String(whaleDoc.blink)) : null;
    if (blinkEntry) {
      const blinkGen = gen;
      void loader.load(blinkEntry, legacyManifest, { allowNetwork: current.request?.allowNetwork === true }).then((gotBlink) => {
        if (blinkGen !== generation || current.kind !== 'whale' || current.reduced === true) return;
        if (!gotBlink || gotBlink.ok !== true) return;
        const blinkUrl = makeBlobUrl(gotBlink.bytes, blinkEntry.mime);
        if (!blinkUrl) return;
        whaleBlink.src = blinkUrl;
        whaleBlink.hidden = true;
        startBlink(anim, blinkGen);
      }).catch(() => {});
    }
  }

  async function runCandidates(gen, startIndex, request, allowNetwork, reducedMotion) {
    const candidates = candidatesFor(request, reducedMotion);
    let lastError = null;
    let skippedVideo = false;
    for (let index = startIndex; index < candidates.length; index += 1) {
      if (gen !== generation) return { ok: false, stale: true };
      const candidate = candidates[index];
      const resolved = resolveCandidate(candidate);
      if (!resolved) { lastError = { code: 'PET_ASSET_MISSING' }; continue; }
      const { entry, manifest } = resolved;
      const isVideo = entry.mime === 'video/webm';
      if (isVideo && (webmBlocked || reducedMotion)) { skippedVideo = true; continue; }
      if (!isVideo && entry.mime !== 'image/png') continue;
      const got = await loader.load(entry, manifest, { allowNetwork });
      if (gen !== generation) return { ok: false, stale: true };
      if (!got || got.ok !== true) { lastError = got || { code: 'PET_ASSET_MISSING' }; continue; }
      // 记住当前请求/候选（抛错时也能继续回退）。
      current = { ...current, request, candidates, reduced: reducedMotion === true };
      try {
        if (isVideo) {
          playVideo(entry, got, gen, candidate, index, candidates);
        } else if (isWhaleEntry(entry, manifest)) {
          playWhale(entry, got, gen, candidate, index, candidates, { reducedMotion });
        } else {
          playImage(entry, got, gen, candidate, index, candidates);
        }
      } catch (error) {
        lastError = { code: String(error?.code || 'PET_ASSET_PLAY'), error: String(error?.message || '素材放不出来') };
        continue;
      }
      return {
        ok: true, status: current.kind === 'video' ? 'video' : current.kind === 'whale' ? 'whale' : current.kind === 'image' ? 'image' : 'none',
        mode: current.kind, entryId: String(entry.id), source: candidate.source, fromCache: got.fromCache === true, note: '', reduced: reducedMotion === true,
        candidateIndex: index,
      };
    }
    // 全部候选都不行 → 明确缺素材/离线占位（不假装播）。
    if (gen !== generation) return { ok: false, stale: true };
    showPlaceholder(request?.name || playerName);
    let note = '';
    if (lastError && lastError.code === 'PET_ASSET_OFFLINE') note = '这个素材还没存到手机，连上电脑后再看。';
    else if (lastError && lastError.code === 'PET_ASSET_CORRUPT') note = '手机里的这份素材校验没通过，联网后会重新下载。';
    else if (skippedVideo && webmBlocked) note = '这段动效在这台手机上放不出来，先看静态的样子。';
    else if (candidates.length) note = '素材没取回来，稍后再试；先显示占位。';
    else note = request?.missingText || '手机上还没有这段素材（先在联网时把素材存到手机）。';
    current = { ...current, kind: 'none', entryId: '', mode: 'placeholder', note, request, candidates, reduced: reducedMotion === true };
    noteChange();
    return { ok: false, status: 'placeholder', mode: 'placeholder', entryId: '', note, code: lastError?.code || 'PET_ASSET_MISSING', candidates: candidates.length };
  }

  function showPlaceholder(text) {
    stopBlink();
    if (watchdog) { clearTimer(watchdog); watchdog = 0; }
    try { video.pause(); video.removeAttribute('src'); video.load(); } catch {}
    try { image.removeAttribute('src'); whaleBase.removeAttribute('src'); whaleBlink.removeAttribute('src'); } catch {}
    for (const url of activeUrls.splice(0)) { try { dropUrl(url); } catch {} }
    hideVisuals();
    setPlaceholderShown(true);
    placeholder.textContent = firstCodePoint(String(text || playerName));
  }

  function handleVideoIssue(gen) {
    if (gen !== generation) return;
    if (current.kind !== 'video') return;
    if (webmBlocked) return;
    webmBlocked = true;
    if (watchdog) { clearTimer(watchdog); watchdog = 0; }
    const request = current.request;
    const startIndex = (Number(current.index) || 0) + 1;
    const candidates = current.candidates || [];
    noteChange();
    void runCandidates(gen, startIndex, request, request?.allowNetwork === true, request?.reducedMotion === true || current.reduced === true || Boolean(request?.forceReduced)).then((result) => {
      if (gen !== generation || !result) return;
      current.note = result.ok === true ? '这段动效在这台手机上放不出来，先看静态的样子。' : String(result.note || current.note || '');
      noteChange();
    });
    void candidates;
  }

  video.addEventListener('error', () => { handleVideoIssue(generation); });
  video.addEventListener('ended', () => { onVideoEnded(); });

  /**
   * 按请求显示：
   *   {kind:'motion', state, legacyForm?} 动作图当前状态；{kind:'legacy', form, assetId, loop?} 旧帧包/鲸鱼；
   *   {kind:'placeholder', text} 直接占位。
   * @param {object} request
   * @param {{allowNetwork?:boolean, reducedMotion?:boolean, name?:string}} [opts]
   * @returns {Promise<{ok:boolean, status:string, mode?:string, entryId?:string, note?:string, code?:string, candidates?:number, stale?:boolean}>}
   */
  async function show(request, opts = {}) {
    const allowNetwork = opts.allowNetwork === true;
    const reducedMotion = opts.reducedMotion === true;
    const req = { ...(request || {}) };
    if (req.kind === 'placeholder') {
      generation += 1;
      const gen = generation;
      current = { kind: 'none', entryId: '', source: '', mode: 'placeholder', fromCache: false, note: String(req.text || ''), request: req, index: -1, candidates: [] };
      showPlaceholder(req.text || opts.name || playerName);
      return { ok: false, status: 'placeholder', mode: 'placeholder', entryId: '', note: current.note, code: 'PET_ASSET_MISSING' };
    }
    if (req.kind !== 'motion' && req.kind !== 'legacy') {
      generation += 1;
      showPlaceholder(opts.name || playerName);
      return { ok: false, status: 'placeholder', mode: 'placeholder', entryId: '', note: '没有可播放的内容', code: 'PET_PLAYER_BAD_REQUEST' };
    }
    generation += 1;
    const gen = generation;
    current = { kind: 'none', entryId: '', source: '', mode: 'loading', fromCache: false, note: '', request: req, index: -1, candidates: [], reduced: reducedMotion };
    // 先把旧画面停掉（避免上一段视频残留），占位先显示避免空白闪烁。
    video.pause();
    hideVisuals();
    setPlaceholderShown(true);
    placeholder.textContent = firstCodePoint(opts.name || playerName);
    return runCandidates(gen, 0, { ...req, allowNetwork, reducedMotion }, allowNetwork, reducedMotion);
  }

  /** 仅刷新当前请求（减少动效切换/清单更新时）；没请求时只释放。 */
  async function replay(opts = {}) {
    const req = current.request;
    if (!req) return { ok: false, status: 'placeholder', note: '' };
    const prev = req;
    return show(prev, { allowNetwork: opts.allowNetwork === true, reducedMotion: opts.reducedMotion === true, name: opts.name || playerName });
  }

  function view() {
    return {
      kind: current.kind, entryId: current.entryId, source: current.source, mode: current.mode,
      fromCache: current.fromCache === true, note: current.note || '', webmBlocked,
      status: current.kind === 'none' ? 'placeholder' : current.kind,
      placeholder: placeholder.hidden ? '' : String(placeholder.textContent || ''),
      playing: current.kind === 'video' ? video.paused !== true : false,
      tempo: current.kind === 'video' && current.tempo ? {
        kind: current.tempo.kind, playbackRate: current.tempo.playbackRate,
        loops: current.tempo.loops || 0, loopsDone: current.tempo.loopsDone || 0,
      } : null,
    };
  }

  function reset() {
    release();
    webmBlocked = false;
    current.note = '';
  }

  return {
    setManifests, setName, show, replay, release, reset, view,
    elements: { video, image, whale, whaleBase, whaleBlink, placeholder, host },
    isWebmBlocked: () => webmBlocked,
  };
}

export default { createPetPlayer, PET_VIDEO_LOAD_TIMEOUT_MS };
