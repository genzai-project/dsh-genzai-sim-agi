/**
 * @file mobile/mini-player.js
 * @role P65-R11 全局单例迷你播放条：一个 `<audio>` + 底部一条播放条。
 *       切页/切 tab/进详情都继续放；Media Session 元数据（标题/角色/封面）尽力设置，
 *       锁屏控制支持就显示、不支持不报错；同一时间只放一个。
 * @exports createMiniPlayer
 * @deps ./ui.js（$ / el），./works-view.js（时长/进度/角色名）
 * @note ① 整个页面只有一个 audio；新曲目先停旧的再换 src，不会两首一起响；
 *       ② 用户内容只用 textContent；不写内联 style；播放条显隐走 hidden；
 *       ③ 退出配对/清缓存由 app.js 调 stop()；Media Session 的任何异常都吞掉（旧 WebView 不支持）。
 */
import { $ } from './ui.js';
import { artistOf, formatDuration, progressPercent } from './works-view.js';

const RANGE_MAX = 1000;

export function createMiniPlayer(options = {}) {
  const root = options.root || $('#mini-player');
  const audio = options.audio || $('#mini-audio');
  const resolveMedia = typeof options.resolveMedia === 'function' ? options.resolveMedia : async () => '';
  const getCover = typeof options.getCover === 'function' ? options.getCover : () => '';

  const coverNode = root ? $('#mini-cover', root) : null;
  const titleNode = root ? $('#mini-title', root) : null;
  const artistNode = root ? $('#mini-artist', root) : null;
  const toggleBtn = root ? $('#mini-toggle', root) : null;
  const prevBtn = root ? $('#mini-prev', root) : null;
  const nextBtn = root ? $('#mini-next', root) : null;
  const closeBtn = root ? $('#mini-close', root) : null;
  const progressNode = root ? $('#mini-progress', root) : null;

  let queue = [];
  let current = null;
  let currentUrl = '';
  let coverUrl = '';
  let loading = false;
  let listeners = [];
  const revoked = new Set();

  function emit() {
    const snapshot = state();
    for (const fn of listeners) {
      try { fn(snapshot); } catch {}
    }
  }

  function setBar() {
    if (!root) return;
    const has = Boolean(current);
    root.hidden = !has;
    if (!has) return;
    if (titleNode) titleNode.textContent = loading ? '正在取回（加密）…' : (current.title || '作品');
    if (artistNode) {
      const artist = artistOf(current);
      const length = Number(current.durationMs) > 0 ? formatDuration(current.durationMs) : '';
      artistNode.textContent = loading ? `${artist} · 请稍等` : (length ? `${artist} · ${length}` : artist);
    }
    if (coverNode) {
      if (coverUrl) {
        coverNode.textContent = '';
        let img = coverNode.querySelector('img');
        if (!img) {
          img = document.createElement('img');
          img.className = 'mini-cover-img';
          img.alt = '';
          coverNode.append(img);
        }
        img.src = coverUrl;
      } else {
        coverNode.textContent = current.type === 'music' ? '♪' : current.type === 'video' ? '▶' : '▣';
      }
    }
    updateControls();
  }

  function updateControls() {
    const playing = Boolean(audio && !audio.paused && !audio.ended && currentUrl);
    if (toggleBtn) {
      toggleBtn.textContent = playing ? '暂停' : '播放';
      toggleBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
    }
    if (prevBtn) prevBtn.disabled = !hasNeighbor(-1);
    if (nextBtn) nextBtn.disabled = !hasNeighbor(1);
    if (progressNode) {
      const duration = Number(audio?.duration) || 0;
      const position = Number(audio?.currentTime) || 0;
      progressNode.value = String(Math.round(progressPercent(position, duration * 1000) * (RANGE_MAX / 100)));
      progressNode.disabled = !(duration > 0);
    }
  }

  function revokeUrls() {
    for (const url of revoked) {
      try { URL.revokeObjectURL(url); } catch {}
    }
    revoked.clear();
  }

  function rememberUrl(url) {
    if (url && url.startsWith('blob:')) revoked.add(url);
  }

  function mediaSessionSafe(fn) {
    try { fn(); } catch {}
  }

  function setSession() {
    if (typeof navigator === 'undefined' || !navigator.mediaSession) return;
    const session = navigator.mediaSession;
    mediaSessionSafe(() => {
      if (!current) { session.metadata = null; return; }
      const artwork = coverUrl
        ? [{ src: coverUrl, sizes: '512x512', type: 'image/png' }]
        : [];
      session.metadata = typeof MediaMetadata === 'function'
        ? new MediaMetadata({ title: current.title || '作品', artist: artistOf(current), album: '作品', artwork })
        : { title: current.title || '作品', artist: artistOf(current), album: '作品', artwork };
    });
    mediaSessionSafe(() => { session.playbackState = audio && !audio.paused && currentUrl ? 'playing' : 'paused'; });
    for (const [action, handler] of [
      ['play', () => { void play(); }],
      ['pause', () => { pause(); }],
      ['previoustrack', () => { void step(-1); }],
      ['nexttrack', () => { void step(1); }],
      ['seekto', (details) => { seekTo(details?.seekTime); }],
    ]) {
      mediaSessionSafe(() => session.setActionHandler(action, handler));
    }
  }

  function state() {
    const duration = Number(audio?.duration) || 0;
    const position = Number(audio?.currentTime) || 0;
    return {
      id: current?.id || '',
      type: current?.type || '',
      title: current?.title || '',
      character: current ? artistOf(current) : '',
      playing: Boolean(audio && !audio.paused && !audio.ended && currentUrl),
      loading,
      positionMs: Math.max(0, Math.round(position * 1000)),
      durationMs: duration > 0 ? Math.round(duration * 1000) : Math.max(0, Number(current?.durationMs) || 0),
      hasCurrent: Boolean(current),
    };
  }

  function indexOf(id) {
    const wanted = String(id || '');
    if (!wanted) return -1;
    return queue.findIndex((item) => String(item?.id || '') === wanted);
  }

  function hasNeighbor(step) {
    const index = indexOf(current?.id);
    if (index < 0) return false;
    const next = index + (step < 0 ? -1 : 1);
    return next >= 0 && next < queue.length;
  }

  async function play() {
    if (!audio || !current || !currentUrl) return false;
    try {
      await audio.play();
      updateControls();
      setSession();
      emit();
      return true;
    } catch {
      updateControls();
      emit();
      return false;
    }
  }

  function pause() {
    if (!audio) return;
    try { audio.pause(); } catch {}
    updateControls();
    setSession();
    emit();
  }

  function toggle() {
    if (!currentUrl) return;
    if (audio && !audio.paused) pause();
    else void play();
  }

  function seekTo(seconds) {
    const duration = Number(audio?.duration) || 0;
    const value = Number(seconds);
    if (!(duration > 0) || !Number.isFinite(value)) return;
    try { audio.currentTime = Math.min(duration, Math.max(0, value)); } catch {}
    updateControls();
    emit();
  }

  function seekRatio(ratio) {
    const duration = Number(audio?.duration) || 0;
    if (!(duration > 0)) return;
    seekTo(duration * Math.min(1, Math.max(0, Number(ratio) || 0)));
  }

  function stop() {
    if (audio) {
      try { audio.pause(); } catch {}
      try { audio.removeAttribute('src'); audio.load(); } catch {}
    }
    current = null;
    currentUrl = '';
    coverUrl = '';
    loading = false;
    revokeUrls();
    if (root) root.hidden = true;
    setSession();
    updateControls();
    emit();
  }

  /**
   * 放一首：`item` 来自 works.list（mediaId 是 opaque id）。
   * 没有 mediaId（只有文字的音乐笔记）返回 `{ok:false, code:'NO_MEDIA'}`，页面自己给提示。
   */
  async function playItem(item, { cover = '' } = {}) {
    if (!item || !item.mediaId) return { ok: false, code: 'NO_MEDIA' };
    if (audio && !audio.paused && current?.id === item.id && currentUrl) {
      // 同一首：只保证在放，不重新取。
      await play();
      return { ok: true, code: 'ALREADY' };
    }
    if (audio) { try { audio.pause(); } catch {} }
    current = item;
    currentUrl = '';
    coverUrl = String(cover || '');
    loading = true;
    setBar();
    emit();
    let url = '';
    try {
      url = await resolveMedia(item.mediaId);
    } catch (error) {
      loading = false;
      current = null;
      if (root) root.hidden = true;
      emit();
      return { ok: false, code: 'MEDIA_FAILED', error: String(error?.error || error?.hint || '没取回来') };
    }
    if (current?.id !== item.id) return { ok: false, code: 'CANCELLED' };
    if (!url) {
      loading = false;
      current = null;
      if (root) root.hidden = true;
      emit();
      return { ok: false, code: 'MEDIA_FAILED', error: '没取回来' };
    }
    currentUrl = url;
    rememberUrl(url);
    loading = false;
    if (audio) {
      try { audio.src = url; audio.load(); } catch {}
    }
    setBar();
    setSession();
    const started = await play();
    return { ok: true, code: started ? 'PLAYING' : 'PAUSED' };
  }

  /** 上一首/下一首：到边界就停（不循环）。 */
  async function step(direction) {
    const index = indexOf(current?.id);
    if (index < 0) return { ok: false, code: 'NO_CURRENT' };
    const next = index + (Number(direction) < 0 ? -1 : 1);
    if (next < 0 || next >= queue.length) return { ok: false, code: 'END' };
    const item = queue[next];
    if (!item?.mediaId) return { ok: false, code: 'NO_MEDIA', item };
    return playItem(item);
  }

  function setQueue(items) {
    queue = (Array.isArray(items) ? items : []).filter((item) => item && item.id);
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
    return () => { listeners = listeners.filter((entry) => entry !== fn); };
  }

  if (toggleBtn) toggleBtn.addEventListener('click', () => toggle());
  if (prevBtn) prevBtn.addEventListener('click', () => { void step(-1); });
  if (nextBtn) nextBtn.addEventListener('click', () => { void step(1); });
  if (closeBtn) closeBtn.addEventListener('click', () => stop());
  if (progressNode) {
    progressNode.addEventListener('input', () => {
      seekRatio(Number(progressNode.value) / RANGE_MAX);
    });
  }
  if (audio) {
    audio.addEventListener('play', () => { updateControls(); setSession(); emit(); });
    audio.addEventListener('pause', () => { updateControls(); setSession(); emit(); });
    audio.addEventListener('timeupdate', () => { updateControls(); emit(); });
    audio.addEventListener('durationchange', () => { updateControls(); emit(); });
    audio.addEventListener('ended', () => {
      // 连播：下一首有媒体就放；没有了就停在最后一条。
      const index = indexOf(current?.id);
      const next = index >= 0 ? queue.slice(index + 1).find((item) => item?.mediaId) : null;
      if (next) void playItem(next);
      else { pause(); updateControls(); emit(); }
    });
    audio.addEventListener('error', () => { updateControls(); emit(); });
  }
  if (root) root.hidden = true;

  return {
    playItem,
    play,
    pause,
    toggle,
    stop,
    step,
    seekRatio,
    seekTo,
    setQueue,
    onChange,
    state,
    current: () => current,
    isCurrent: (id) => Boolean(current) && String(current.id) === String(id || ''),
  };
}
