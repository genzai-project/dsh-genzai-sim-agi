/**
 * @file mobile/pages/works.js
 * @role P65-R11 作品页：画 / 视频 / 音乐三 tab + 角色/月份/分组筛选、网格（缩略图/时长/分组点）、
 *       查看器（图片/视频/音频 + 播放/暂停/进度/上一首/下一首 + 下载）、空态三选一。
 *       播放交给全局单例 mini-player.js（切页/切 tab 继续），本页只做视图与队列。
 * @exports createWorksPage
 * @deps ../ui.js, ../components.js, ../works-view.js（纯逻辑）, ../me-data.js（下载记录由 app.js 落）
 * @note ① 页面不发协议请求：数据/下载/动作全部由 app.js 注入（onLoad/onOpenMedia/onDownload/onAction）；
 *       ② 用户内容只用 textContent；不写内联 style；隐藏状态用 hidden；
 *       ③ blob URL 只在本页缓存并回收；播放条 audio 是全局唯一（miniPlayer 的），这里不新建 audio。
 */
import { $, clear, el, formatDay, formatClock, toast } from '../ui.js';
import {
  TYPE_NAMES, WORKS_TYPES,
  artistOf, characterOptions, countsByType, emptyStateOf, filterWorks,
  formatDuration, groupIdsOf, monthOptions, neighborIndex, sortWorks,
} from '../works-view.js';

const MAX_CACHED = 24;
const GROUP_DOTS_MAX = 4;

function typeGlyph(type) {
  if (type === 'video') return '▶';
  if (type === 'music') return '♪';
  return '▣';
}

function whenText(at) {
  if (!at) return '';
  const day = formatDay(at);
  const clock = formatClock(at);
  return day && clock ? `${day} ${clock}` : '';
}

function asItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  if (!id) return null;
  const type = WORKS_TYPES.includes(raw.type) ? raw.type : 'image';
  return {
    id,
    type,
    title: String(raw.title || '').slice(0, 80),
    at: String(raw.at || '').slice(0, 40),
    character: String(raw.character || '').slice(0, 80),
    thumbId: raw.thumbId ? String(raw.thumbId) : null,
    mediaId: raw.mediaId ? String(raw.mediaId) : null,
    durationMs: Math.max(0, Math.round(Number(raw.durationMs) || 0)),
    groups: groupIdsOf(raw),
    hidden: raw.hidden === true,
  };
}

/**
 * @param {{root:HTMLElement, onLoad:Function, onOpenMedia:Function, onViewerChange?:Function,
 *   getRoster?:Function, miniPlayer?:object, onDownload?:Function,
 *   onOpenGroups?:Function, onOpenTrash?:Function, onAction?:Function}} options
 *   onLoad() → Promise<{items:Array, counts:object, groups?:Array<{id,name}>}>
 *   onOpenMedia(id) → Promise<string>（blob URL）
 *   onDownload(item) → Promise<{ok:boolean, name?:string, via?:string, error?:string}>
 */
export function createWorksPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createWorksPage 需要 root');
  const onLoad = typeof options.onLoad === 'function' ? options.onLoad : async () => ({ items: [], counts: {}, groups: [] });
  const onOpenMedia = typeof options.onOpenMedia === 'function' ? options.onOpenMedia : async () => '';
  const onViewerChange = typeof options.onViewerChange === 'function' ? options.onViewerChange : () => {};
  const getRoster = typeof options.getRoster === 'function' ? options.getRoster : () => [];
  const onDownload = typeof options.onDownload === 'function' ? options.onDownload : null;
  const onOpenGroups = typeof options.onOpenGroups === 'function' ? options.onOpenGroups : () => {};
  const onOpenTrash = typeof options.onOpenTrash === 'function' ? options.onOpenTrash : () => {};
  const miniPlayer = options.miniPlayer || null;

  const grid = $('#works-grid', root);
  const empty = $('#works-empty', root);
  const status = $('#works-status', root);
  const refreshBtn = $('#works-refresh', root);
  const groupsBtn = $('#works-groups-open', root);
  const trashBtn = $('#works-trash-open', root);
  const tabs = [...root.querySelectorAll('[data-works-tab]')];
  const characterRow = $('#works-character-chips', root);
  const monthRow = $('#works-month-chips', root);
  const groupRow = $('#works-group-chips', root);
  const viewer = $('#works-viewer');
  const viewerTitle = $('#works-viewer-title');
  const viewerBody = $('#works-viewer-body');
  const viewerNote = $('#works-viewer-note');
  const viewerClose = $('#works-viewer-close');
  const viewerBackdrop = $('#works-viewer-backdrop');
  const viewerControls = $('#works-viewer-controls');
  const viewerPrev = $('#works-viewer-prev');
  const viewerNext = $('#works-viewer-next');
  const viewerPlay = $('#works-viewer-play');
  const viewerProgress = $('#works-viewer-progress');
  const viewerTime = $('#works-viewer-time');
  const viewerDownload = $('#works-viewer-download');
  const viewerHide = $('#works-viewer-hide');
  const viewerDownloadNote = $('#works-viewer-download-note');
  const onHide = typeof options.onHide === 'function' ? options.onHide : null;

  const blobs = new Map();
  const order = [];
  const thumbsRequested = new Set();
  let items = [];
  let groups = [];
  let counts = { image: 0, video: 0, music: 0, total: 0 };
  let activeType = 'image';
  let characterFilter = '';
  let monthFilter = '';
  let groupFilter = '';
  let loading = false;
  let loaded = false;
  let viewerItem = null;
  let viewerMedia = null;
  let observer = null;
  let downloading = false;

  function roster() {
    try {
      const list = getRoster();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function setStatus(text, kind = '') {
    if (!status) return;
    status.textContent = String(text || '');
    status.className = `page-status${kind ? ` is-${kind}` : ''}`;
  }

  function revoke(url) {
    if (!url) return;
    try { URL.revokeObjectURL(url); } catch {}
  }

  function remember(id, url) {
    if (!id || !url) return url;
    if (!blobs.has(id)) order.push(id);
    blobs.set(id, url);
    while (order.length > MAX_CACHED) {
      const old = order.shift();
      const oldUrl = blobs.get(old);
      blobs.delete(old);
      revoke(oldUrl);
    }
    return url;
  }

  async function mediaUrl(id) {
    if (!id) return '';
    const cached = blobs.get(id);
    if (cached) return cached;
    const url = await onOpenMedia(id);
    if (!url) throw new Error('empty media');
    return remember(id, url);
  }

  function groupNameOf(id) {
    const wants = String(id || '');
    const found = groups.find((group) => String(group.id) === wants);
    return found ? String(found.name || '') : '';
  }

  function activeFilter() {
    return {
      type: activeType,
      character: characterFilter,
      month: monthFilter,
      group: groupFilter,
      groupName: groupNameOf(groupFilter),
      roster: roster(),
    };
  }

  function visibleItems() {
    return sortWorks(filterWorks(items, activeFilter()));
  }

  function updateTabs() {
    const typeCounts = countsByType(items, { ...activeFilter(), type: '' });
    counts = { ...counts, ...typeCounts };
    for (const button of tabs) {
      const type = String(button.getAttribute('data-works-tab') || '');
      const on = type === activeType;
      button.classList.toggle('on', on);
      button.setAttribute('aria-selected', on ? 'true' : 'false');
      const n = Number(typeCounts[type]) || 0;
      const name = TYPE_NAMES[type] || '全部';
      button.textContent = n > 0 ? `${name} ${n}` : name;
    }
  }

  function chipRow(container, options_, { allLabel, current, onPick, noneValue = '' } = {}) {
    if (!container) return;
    clear(container);
    if (!options_.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const all = el('button', {
      className: `chip${current === noneValue ? ' on' : ''}`,
      text: allLabel || '全部',
      attrs: { type: 'button', 'aria-pressed': current === noneValue ? 'true' : 'false' },
    });
    all.addEventListener('click', () => onPick(noneValue));
    container.append(all);
    for (const option of options_) {
      const on = current === option.value;
      const button = el('button', {
        className: `chip${on ? ' on' : ''}`,
        text: option.count > 0 ? `${option.label} ${option.count}` : option.label,
        attrs: { type: 'button', 'aria-pressed': on ? 'true' : 'false', 'data-value': option.value },
      });
      button.addEventListener('click', () => onPick(option.value));
      container.append(button);
    }
  }

  function groupOptions() {
    return groups.map((group) => {
      const id = String(group.id);
      const count = items.filter((item) => item.hidden !== true && item.groups.includes(id)).length;
      return { value: id, label: String(group.name || '分组'), count };
    });
  }

  function renderFilters() {
    chipRow(characterRow, characterOptions(items, roster()), {
      allLabel: '全部角色',
      current: characterFilter,
      onPick: (value) => { characterFilter = value; render(); },
    });
    const months = monthOptions(items).filter((month) => month.value);
    chipRow(monthRow, months, {
      allLabel: '全部月份',
      current: monthFilter,
      onPick: (value) => { monthFilter = value; render(); },
    });
    const groupList = groupOptions();
    if (groupRow) {
      if (groupList.length) {
        chipRow(groupRow, groupList, {
          allLabel: '全部分组',
          current: groupFilter,
          onPick: (value) => { groupFilter = value; render(); },
        });
      } else {
        clear(groupRow);
        groupRow.hidden = true;
      }
    }
  }

  function observeThumb(cardNode, item) {
    if (!item.thumbId) return;
    const show = async () => {
      const holder = $('.work-thumb', cardNode);
      if (!holder || holder.dataset.ready === '1') return;
      if (thumbsRequested.has(item.thumbId)) return;
      thumbsRequested.add(item.thumbId);
      try {
        const url = await mediaUrl(item.thumbId);
        if (!holder.isConnected) return;
        clear(holder);
        holder.append(el('span', { className: 'work-glyph', text: typeGlyph(item.type) }));
        holder.append(el('img', {
          className: 'work-img',
          attrs: { src: url, alt: item.title || '作品', loading: 'lazy' },
        }));
        if (item.durationMs > 0) {
          holder.append(el('span', { className: 'work-duration', text: formatDuration(item.durationMs) }));
        }
        holder.dataset.ready = '1';
      } catch {
        // 缩略图失败不挡列表；点开时还会再试一次。
        thumbsRequested.delete(item.thumbId);
      }
    };
    cardNode.__showThumb = show;
    if (observer) observer.observe(cardNode);
    else void show();
  }

  function groupDots(item) {
    const names = item.groups.slice(0, GROUP_DOTS_MAX).map((id) => groupNameOf(id)).filter(Boolean);
    if (!names.length) return null;
    const holder = el('span', { className: 'work-dots', attrs: { 'aria-hidden': 'true' } });
    for (const name of names) holder.append(el('span', { className: 'work-dot', attrs: { title: name } }));
    return holder;
  }

  function card(item) {
    const button = el('button', {
      className: 'work-card',
      attrs: { type: 'button', 'data-work-id': item.id, 'aria-label': `${TYPE_NAMES[item.type] || '作品'}：${item.title || '无标题'}` },
    });
    const holder = el('div', { className: 'work-thumb' });
    holder.append(el('span', { className: 'work-glyph', text: typeGlyph(item.type) }));
    if (item.durationMs) {
      holder.append(el('span', { className: 'work-duration', text: formatDuration(item.durationMs) }));
    }
    button.append(holder);
    const body = el('div', { className: 'work-body' });
    body.append(el('span', { className: 'work-title', text: item.title || '无标题' }));
    body.append(el('span', { className: 'work-meta', text: whenText(item.at) }));
    const dots = groupDots(item);
    if (dots) body.append(dots);
    button.append(body);
    button.addEventListener('click', () => open(item));
    observeThumb(button, item);
    return button;
  }

  function render() {
    updateTabs();
    renderFilters();
    const visible = visibleItems();
    if (grid) {
      clear(grid);
      for (const item of visible) grid.append(card(item));
    }
    if (empty) {
      const state = emptyStateOf({ allItems: items, visibleItems: visible, filter: activeFilter() });
      empty.hidden = visible.length > 0;
      const title = empty.querySelector('b');
      const note = empty.querySelector('span');
      if (title) title.textContent = state.title;
      if (note) note.textContent = state.note;
    }
    if (loaded) {
      const hasAny = items.some((item) => item.hidden !== true);
      if (!hasAny) setStatus('还没有作品');
      else if (visible.length === items.filter((item) => item.hidden !== true).length) setStatus(`共 ${visible.length} 件`);
      else setStatus(`筛选后 ${visible.length} 件`);
    }
  }

  function rebuildObserver() {
    if (observer) { try { observer.disconnect(); } catch {} observer = null; }
    if (typeof IntersectionObserver !== 'function') return;
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const task = entry.target?.__showThumb;
        if (typeof task === 'function') task();
        observer.unobserve(entry.target);
      }
    }, { rootMargin: '240px 0px' });
  }

  function setMiniQueue() {
    if (!miniPlayer) return;
    const music = items.filter((item) => item.hidden !== true && item.type === 'music' && item.mediaId);
    miniPlayer.setQueue(sortWorks(music));
  }

  async function load({ quiet = false } = {}) {
    if (loading) return;
    loading = true;
    if (!quiet) setStatus('正在读取 ta 的作品…');
    try {
      const payload = await onLoad();
      const list = Array.isArray(payload?.items) ? payload.items : [];
      items = list.map(asItem).filter(Boolean);
      counts = payload?.counts && typeof payload.counts === 'object' ? payload.counts : counts;
      groups = Array.isArray(payload?.groups)
        ? payload.groups
          .filter((group) => group && typeof group === 'object' && group.id)
          .map((group) => ({ id: String(group.id), name: String(group.name || '分组') }))
        : [];
      loaded = true;
      setMiniQueue();
      // 当前分类没内容、但别的分类有 → 自动切到第一个有内容的分类（只在没有任何筛选时）。
      if (!characterFilter && !monthFilter && !groupFilter) {
        const visible = sortWorks(filterWorks(items, { ...activeFilter(), type: activeType }));
        if (!visible.length) {
          const next = WORKS_TYPES.find((type) => items.some((item) => item.hidden !== true && item.type === type));
          if (next) activeType = next;
        }
      }
      rebuildObserver();
      render();
      return true;
    } catch (error) {
      loaded = false;
      setStatus(`作品没读出来：${error?.error || '稍后重试'}`, 'error');
      if (!quiet) toast('作品没读出来', 'error');
      return false;
    } finally {
      loading = false;
    }
  }

  // ── 查看器 ──────────────────────────────────────────────────────────────

  function hideControls() {
    if (viewerControls) viewerControls.hidden = true;
    if (viewerDownloadNote) viewerDownloadNote.textContent = '';
  }

  function showControls({ playable = false, nav = false, download = true } = {}) {
    if (!viewerControls) return;
    viewerControls.hidden = false;
    if (viewerPlay) viewerPlay.hidden = !playable;
    if (viewerProgress) {
      viewerProgress.hidden = !playable;
      viewerProgress.value = '0';
    }
    if (viewerTime) viewerTime.hidden = !playable;
    if (viewerPrev) viewerPrev.disabled = !nav;
    if (viewerNext) viewerNext.disabled = !nav;
    if (viewerDownload) {
      viewerDownload.hidden = !download || !onDownload;
      viewerDownload.disabled = false;
    }
    if (viewerHide) viewerHide.hidden = !onHide;
  }

  function viewerLabel(item) {
    if (!item) return '';
    const parts = [whenText(item.at)];
    if (item.character) parts.push(item.character);
    if (item.groups.length) {
      const names = item.groups.slice(0, 2).map((id) => groupNameOf(id)).filter(Boolean);
      if (names.length) parts.push(names.join(' / '));
    }
    return parts.filter(Boolean).join(' · ');
  }

  function setViewerPlayLabel(state) {
    if (!viewerPlay || !viewerItem) return;
    const playing = state ? state.playing : false;
    viewerPlay.textContent = playing ? '暂停' : '播放';
    viewerPlay.setAttribute('aria-label', playing ? '暂停' : '播放');
    if (viewerProgress && state && state.durationMs > 0) {
      viewerProgress.disabled = false;
      viewerProgress.value = String(Math.round((state.positionMs / Math.max(1, state.durationMs)) * 1000));
    } else if (viewerProgress) {
      viewerProgress.disabled = true;
    }
    if (viewerTime && state) {
      const position = state.positionMs > 0 ? formatDuration(state.positionMs) : '0:00';
      viewerTime.textContent = `${position} / ${formatDuration(state.durationMs)}`;
    }
  }

  function syncViewerFromMini() {
    if (!miniPlayer || !viewerItem) return;
    if (!miniPlayer.isCurrent(viewerItem.id)) return;
    setViewerPlayLabel(miniPlayer.state());
  }

  function pauseViewerMedia() {
    if (viewerMedia && viewerMedia.tagName === 'VIDEO') {
      try { viewerMedia.pause(); } catch {}
    }
    viewerMedia = null;
  }

  function closeViewer() {
    if (!viewerItem) return;
    viewerItem = null;
    pauseViewerMedia();
    if (viewerBody) clear(viewerBody);
    if (viewerTitle) viewerTitle.textContent = '作品';
    if (viewerNote) viewerNote.textContent = '';
    hideControls();
    if (viewer) viewer.hidden = true;
    onViewerChange(false);
  }

  async function renderViewerMedia(item) {
    if (!viewerBody) return;
    if (!item.mediaId) {
      viewerBody.append(el('div', { className: 'viewer-empty', children: [
        el('b', { text: '只有文字记录' }),
        el('span', { text: '这条没有可播放的文件；ta 以后再写歌，会带上能听的那一版。' }),
      ] }));
      hideControls();
      return;
    }
    viewerBody.append(el('div', { className: 'viewer-empty', children: [
      el('b', { text: '正在取回（加密）…' }),
      el('span', { text: '从电脑取回后在这台手机上解密。' }),
    ] }));
    hideControls();
    let url = '';
    try {
      url = await mediaUrl(item.mediaId);
    } catch (error) {
      if (viewerItem !== item) return;
      clear(viewerBody);
      viewerBody.append(el('div', { className: 'viewer-empty', children: [
        el('b', { text: '没取回来' }),
        el('span', { text: String(error?.error || error?.hint || '稍后再打开一次') }),
      ] }));
      toast('作品没取回来', 'error');
      return;
    }
    if (viewerItem !== item) return;
    clear(viewerBody);
    if (item.type === 'video') {
      const video = el('video', {
        className: 'viewer-media',
        attrs: { src: url, controls: true, playsinline: true, preload: 'metadata' },
      });
      video.addEventListener('play', () => {
        if (miniPlayer) miniPlayer.pause();
      });
      viewerMedia = video;
      viewerBody.append(video);
      showControls({ playable: false, nav: true, download: true });
    } else if (item.type === 'music') {
      const cover = el('div', { className: 'viewer-music-cover', text: '♪' });
      const title = el('b', { className: 'viewer-music-title', text: item.title || '音乐' });
      const note = el('span', { className: 'viewer-music-note', text: `${artistOf(item)} · ${whenText(item.at)}` });
      viewerBody.append(el('div', { className: 'viewer-music', children: [cover, title, note] }));
      showControls({ playable: true, nav: true, download: true });
      if (miniPlayer) {
        const result = await miniPlayer.playItem(item);
        if (result.ok === false && result.code === 'MEDIA_FAILED') {
          toast(`音乐没取回来${result.error ? `：${result.error}` : ''}`, 'error');
        }
        syncViewerFromMini();
      }
    } else {
      viewerBody.append(el('img', {
        className: 'viewer-media',
        attrs: { src: url, alt: item.title || '作品' },
      }));
      showControls({ playable: false, nav: true, download: true });
    }
  }

  async function open(item) {
    if (!item) return;
    if (viewerItem && viewerItem.id === item.id) { closeViewer(); return; }
    viewerItem = item;
    pauseViewerMedia();
    onViewerChange(true);
    if (viewer) viewer.hidden = false;
    if (viewerTitle) viewerTitle.textContent = item.title || '作品';
    if (viewerNote) viewerNote.textContent = viewerLabel(item);
    if (viewerDownloadNote) viewerDownloadNote.textContent = '';
    if (viewerBody) clear(viewerBody);
    if (miniPlayer && viewerItem.type !== 'music') {
      // 视频/图片不打断正在放的音乐；视频自己会在 play 时暂停播放条。
    }
    await renderViewerMedia(item);
  }

  function viewerSiblings() {
    if (!viewerItem) return [];
    return visibleItems().filter((item) => item.type === viewerItem.type && item.mediaId);
  }

  async function stepViewer(direction) {
    if (!viewerItem) return false;
    if (viewerItem.type === 'music' && miniPlayer && miniPlayer.isCurrent(viewerItem.id)) {
      const result = await miniPlayer.step(direction);
      if (result.ok === false) {
        if (result.code === 'END') toast('已经是最后一首了', 'warn');
        else if (result.code === 'NO_MEDIA') toast('这一条只有文字记录', 'warn');
        return false;
      }
      const next = miniPlayer.current();
      if (next) {
        viewerItem = next;
        if (viewerTitle) viewerTitle.textContent = next.title || '音乐';
        if (viewerNote) viewerNote.textContent = viewerLabel(next);
        if (viewerBody) clear(viewerBody);
        await renderViewerMedia(next);
      }
      return true;
    }
    const list = viewerSiblings();
    const index = list.findIndex((item) => item.id === viewerItem.id);
    if (index < 0) return false;
    const nextIndex = neighborIndex(index, list.length, direction);
    if (nextIndex < 0) {
      toast(direction < 0 ? '已经是第一个了' : '已经是最后一个了', 'warn');
      return false;
    }
    viewerItem = list[nextIndex];
    if (viewerTitle) viewerTitle.textContent = viewerItem.title || '作品';
    if (viewerNote) viewerNote.textContent = viewerLabel(viewerItem);
    if (viewerBody) clear(viewerBody);
    await renderViewerMedia(viewerItem);
    return true;
  }

  async function toggleViewerPlay() {
    if (!viewerItem) return;
    if (viewerMedia && viewerMedia.tagName === 'VIDEO') {
      if (viewerMedia.paused) { try { await viewerMedia.play(); } catch {} } else viewerMedia.pause();
      return;
    }
    if (viewerItem.type === 'music' && miniPlayer) {
      if (miniPlayer.isCurrent(viewerItem.id)) miniPlayer.toggle();
      else await miniPlayer.playItem(viewerItem);
      syncViewerFromMini();
    }
  }

  function seekViewer(ratio) {
    if (viewerMedia && viewerMedia.tagName === 'VIDEO') {
      const duration = Number(viewerMedia.duration) || 0;
      if (duration > 0) viewerMedia.currentTime = duration * Math.min(1, Math.max(0, ratio));
      return;
    }
    if (miniPlayer) miniPlayer.seekRatio(ratio);
  }

  async function downloadViewer() {
    if (!viewerItem || !onDownload || downloading) return;
    const item = viewerItem;
    if (!item.mediaId) { toast('这条没有可下载的文件', 'warn'); return; }
    downloading = true;
    if (viewerDownload) viewerDownload.disabled = true;
    if (viewerDownloadNote) viewerDownloadNote.textContent = '正在取回并保存…';
    try {
      const result = await onDownload(item);
      if (result?.ok) {
        const name = String(result.name || '文件');
        if (viewerDownloadNote) {
          viewerDownloadNote.textContent = result.via === 'shell'
            ? `已存到「下载/GENZAI」：${name}`
            : `已开始下载：${name}`;
        }
        toast(result.via === 'shell' ? `已存到下载/GENZAI：${name}` : `开始下载：${name}`, 'ok');
      } else {
        const message = String(result?.error || '没存下来');
        if (viewerDownloadNote) viewerDownloadNote.textContent = `没存下来：${message}`;
        toast(`没存下来：${message}`, 'error');
      }
    } catch (error) {
      const message = String(error?.error || error?.hint || '没存下来');
      if (viewerDownloadNote) viewerDownloadNote.textContent = `没存下来：${message}`;
      toast(`没存下来：${message}`, 'error');
    } finally {
      downloading = false;
      if (viewerDownload) viewerDownload.disabled = false;
    }
  }

  async function hideViewer() {
    if (!viewerItem || !onHide) return;
    const item = viewerItem;
    if (viewerHide) viewerHide.disabled = true;
    try {
      const result = await onHide(item);
      if (result?.ok === false) toast(String(result.error || '没收起来'), 'error');
      else {
        closeViewer();
        toast('已收进回收站（电脑上的文件没动）', 'ok');
      }
    } catch (error) {
      toast(String(error?.error || error?.hint || '没收起来'), 'error');
    } finally {
      if (viewerHide) viewerHide.disabled = false;
    }
  }

  function reset() {
    for (const url of blobs.values()) revoke(url);
    blobs.clear();
    order.length = 0;
    thumbsRequested.clear();
    items = [];
    groups = [];
    counts = { image: 0, video: 0, music: 0, total: 0 };
    loaded = false;
    characterFilter = '';
    monthFilter = '';
    groupFilter = '';
    activeType = 'image';
    closeViewer();
    if (grid) clear(grid);
    if (empty) empty.hidden = true;
    for (const row of [characterRow, monthRow, groupRow]) {
      if (row) { clear(row); row.hidden = true; }
    }
    setStatus('连接后读取 ta 的作品。');
    updateTabs();
  }

  for (const button of tabs) {
    button.addEventListener('click', () => {
      const type = String(button.getAttribute('data-works-tab') || '');
      if (!WORKS_TYPES.includes(type) || type === activeType) return;
      activeType = type;
      const music = visibleItems().filter((item) => item.type === 'music');
      if (miniPlayer) miniPlayer.setQueue(sortWorks(music.filter((item) => item.mediaId)));
      render();
    });
  }
  if (refreshBtn) refreshBtn.addEventListener('click', () => { void load(); });
  if (groupsBtn) groupsBtn.addEventListener('click', () => onOpenGroups());
  if (trashBtn) trashBtn.addEventListener('click', () => onOpenTrash());
  if (viewerClose) viewerClose.addEventListener('click', closeViewer);
  if (viewerBackdrop) viewerBackdrop.addEventListener('click', closeViewer);
  if (viewerPrev) viewerPrev.addEventListener('click', () => { void stepViewer(-1); });
  if (viewerNext) viewerNext.addEventListener('click', () => { void stepViewer(1); });
  if (viewerPlay) viewerPlay.addEventListener('click', () => { void toggleViewerPlay(); });
  if (viewerProgress) viewerProgress.addEventListener('input', () => seekViewer(Number(viewerProgress.value) / 1000));
  if (viewerDownload) viewerDownload.addEventListener('click', () => { void downloadViewer(); });
  if (viewerHide) viewerHide.addEventListener('click', () => { void hideViewer(); });
  if (miniPlayer) miniPlayer.onChange((state) => { if (viewerItem) setViewerPlayLabel(state); });

  rebuildObserver();
  updateTabs();
  render();

  return {
    load,
    render,
    reset,
    closeViewer,
    isViewerOpen: () => Boolean(viewerItem),
    activeType: () => activeType,
    itemCount: () => items.length,
    // 截图/调试用只读入口：不伪造 DOM，只走页面自己的筛选/打开路径。
    setFilter(patch = {}) {
      if (typeof patch.type === 'string' && WORKS_TYPES.includes(patch.type)) activeType = patch.type;
      if (typeof patch.character === 'string') characterFilter = patch.character;
      if (typeof patch.month === 'string') monthFilter = patch.month;
      if (typeof patch.group === 'string') groupFilter = patch.group;
      render();
    },
    getState() {
      return {
        filter: { type: activeType, character: characterFilter, month: monthFilter, group: groupFilter },
        items: items.slice(),
        visible: visibleItems(),
        groups: groups.slice(),
        counts: { ...counts },
        viewerOpen: Boolean(viewerItem),
      };
    },
    openById(id) {
      const item = items.find((row) => row.id === String(id || ''));
      if (item) void open(item);
      return Boolean(item);
    },
  };
}
