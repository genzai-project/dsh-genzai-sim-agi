/**
 * @file mobile/pages/detail.js
 * @role P65-R2/R6 详情页：角色 / 群设置 / 外观 / 作品回收站 / 作品分组 / 相册 / 收藏 / 文件 /
 *       设置 / 关于 / 工具。统一一个 `#page-detail` 容器 + 页面栈（app.js 负责显示/返回/滚动）。
 *       R6：相册 / 收藏 / 文件 / 设置 / 关于 / 工具从骨架换成真内容；其余页仍是 R10/R11/R13 的骨架。
 * @exports DETAIL_PAGES, createDetailPage
 * @deps ../ui.js（el/clear/textContent/toast/format*），../components.js（emptyState/segmented）
 * @note ① 用户内容只用 textContent；② 页面模块不发请求（数据与动作都由 app.js 注入回调）；
 *       ③ 相册 blob URL 在 cleanup 里回收；工具页把静态 `#page-switch` 移进来，退出时移回原位。
 */
import { $, clear, el, formatBytes, formatClock, formatDay, toast } from '../ui.js';
import { emptyState, segmented } from '../components.js';
import { albumGroups, filesOfWorks, normalizeDownloads, normalizeFavorites } from '../me-data.js';
import { createGroupSettingsPage } from './group-settings.js';
// P65-R15：连接方式（在家/出门 Tailscale + 一键检测；数据与动作由 app.js 注入）。
import { createConnectionPage } from './connection.js';
// P65-R16：密钥窗口入口（只说明，不读取/不传输/不显示任何密钥）。
import { createSecurityKeyPage } from './security-key.js';
// P65-R14：角色页（六维/内心/技巧/三类记忆 + 五个开关；数据与动作由 app.js 注入）。
import { createCharacterPage } from './character.js';
// P65-R12：作品分组 / 回收站（动作与数据由 app.js 注入；只改 works.json 元数据）。
import { createWorksGroupsPage, createWorksTrashPage } from './works-library.js';
// P74-S8 R28：工具抽屉顶部的主人跨会话记忆审批卡（动作与 toast 由 app.js 注入）。
import { createMemoryAccessView } from './memory-access.js';

const BASE = {
  character: {
    title: '角色',
    subtitle: '六维 · 内心 · 技巧 · 记忆',
    emptyTitle: '角色页还在搭',
    emptyNote: 'R13–R14 接入六维、内心、技巧、三类记忆和五个开关；现在先从这里进。',
  },
  'group-settings': {
    title: '群设置',
    subtitle: '群名 · 群友 · 群公告',
    emptyTitle: '群设置还在搭',
    emptyNote: 'R10 接入改群名、群备注、群公告（当前话题）、群管理、群应用和解散；现在群页还能正常用。',
  },
  connection: {
    title: '连接方式',
    subtitle: '在家 · 出门 · 一键检测',
    emptyTitle: '还没连上',
    emptyNote: '连上电脑后会显示在家（局域网）/ 出门（Tailscale/隧道）、电脑地址和五项检测结果。',
  },
  'security-key': {
    title: '密钥窗口（未接通）',
    subtitle: '只说明 · 不碰密钥',
    emptyTitle: '还没接通',
    emptyNote: '这一页只说明以后怎么把密钥安全地给你；本轮不读取、不传输、不显示任何密钥。',
  },
  appearance: {
    title: '外观',
    subtitle: '主题 · 背景 · 动效',
    emptyTitle: '外观页还在搭',
    emptyNote: 'R3 接入六套预设、背景图、主色、动效三档和主题包导入/导出。',
  },
  'works-trash': {
    title: '回收站',
    subtitle: '收起的东西还能还原',
    emptyTitle: '还没有收起的东西',
    emptyNote: 'R12 接入作品收起/还原；电脑上的原文件不会动。',
  },
  'works-groups': {
    title: '作品分组',
    subtitle: '按角色 · 类型 · 月份',
    emptyTitle: '还没有分组',
    emptyNote: 'R12 接入新建/改名/放作品；分组存电脑端。',
  },
  album: {
    title: '相册',
    subtitle: '聊天里的图片',
    emptyTitle: '还没有照片',
    emptyNote: '你和 ta 在聊天里发过的图片会出现在这里；只存这台手机的缓存。',
  },
  favorites: {
    title: '收藏',
    subtitle: '消息和作品',
    emptyTitle: '还没有收藏',
    emptyNote: '以后长按消息或作品就能收藏（R7/R11 接上）；现在空的也没关系。',
  },
  files: {
    title: '文件',
    subtitle: '作品媒体和下载记录',
    emptyTitle: '还没有文件',
    emptyNote: 'ta 的作品媒体会列在这里；下载记录 R11 才真下载。',
  },
  settings: {
    title: '设置',
    subtitle: '外观 · 字号 · 缓存 · 诊断',
    emptyTitle: '设置还在搭',
    emptyNote: '外观、字号、清缓存、复制诊断都在这一页；离线时仍能改本机设置。',
  },
  about: {
    title: '关于',
    subtitle: '版本 · 壳设置 · 隐私',
    emptyTitle: '关于页还在搭',
    emptyNote: '版本、构建、壳设置（锁/更新/电脑地址）、密钥窗口入口和隐私说明都在这一页。',
  },
  tools: {
    title: '工具',
    subtitle: '五子系统和 QQ 桥接',
    emptyTitle: '工具还没接好',
    emptyNote: '五子系统开关和 QQ 桥接在这里，危险动作仍要二次确认。',
  },
};

/** 详情页清单（顺序就是「我的」入口的顺序）。 */
export const DETAIL_PAGES = Object.freeze(Object.entries(BASE).map(([key, value]) => ({ key, ...value })));

function skeleton(page) {
  const card = el('section', { className: 'card detail-card' });
  const head = el('div', { className: 'card-head' });
  head.append(el('h3', { text: '这里会有什么' }));
  card.append(head);
  const empty = el('div', { className: 'empty' });
  empty.append(el('b', { text: page.emptyTitle }));
  empty.append(el('span', { text: page.emptyNote }));
  card.append(empty);
  return card;
}

function headTitle(title, note) {
  const head = el('div', { className: 'card-head' });
  head.append(el('h3', { text: title }));
  if (note) head.append(el('span', { className: 'page-meta', text: note }));
  return head;
}

function typeName(type) {
  if (type === 'video') return '视频';
  if (type === 'music') return '音乐';
  return '画';
}

function whenText(at) {
  if (!at) return '';
  return `${formatDay(at)} ${formatClock(at)}`.trim();
}

/**
 * @param {{root:HTMLElement, getView:Function, getAlbumItems?:Function,
 *   onOpenFavorite?:Function, onRemoveFavorite?:Function, onOpenPhoto?:Function,
 *   onOpenWorks?:Function, onSetting?:Function, onOpenAppearance?:Function,
 *   onClearCache?:Function, onCopyDiagnostics?:Function, onOpenTools?:Function}} options
 */
export function createDetailPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createDetailPage 需要 root');
  const body = $('#detail-body', root) || root;
  const getView = typeof options.getView === 'function' ? options.getView : () => ({});
  const getAlbumItems = typeof options.getAlbumItems === 'function' ? options.getAlbumItems : async () => [];
  const onOpenFavorite = typeof options.onOpenFavorite === 'function' ? options.onOpenFavorite : () => {};
  const onRemoveFavorite = typeof options.onRemoveFavorite === 'function' ? options.onRemoveFavorite : () => {};
  const onOpenPhoto = typeof options.onOpenPhoto === 'function' ? options.onOpenPhoto : () => {};
  const onOpenWorks = typeof options.onOpenWorks === 'function' ? options.onOpenWorks : () => {};
  const onSetting = typeof options.onSetting === 'function' ? options.onSetting : () => {};
  const onOpenAppearance = typeof options.onOpenAppearance === 'function' ? options.onOpenAppearance : () => {};
  const onClearCache = typeof options.onClearCache === 'function' ? options.onClearCache : () => {};
  const onCopyDiagnostics = typeof options.onCopyDiagnostics === 'function' ? options.onCopyDiagnostics : () => {};
  const onOpenTools = typeof options.onOpenTools === 'function' ? options.onOpenTools : () => {};
  // P65-R16：密钥窗口入口（设置/关于里的按钮都走这一个回调）。
  const onOpenSecurityKey = typeof options.onOpenSecurityKey === 'function' ? options.onOpenSecurityKey : () => {};

  const albumUrls = [];
  let runId = 0;
  // P65-R10：群设置页（懒建：只有进这一页才实例化，回调由 app.js 注入）。
  let groupSettingsPage = null;
  function groupSettingsView() {
    if (!groupSettingsPage) {
      const config = options.groupSettings || {};
      groupSettingsPage = createGroupSettingsPage({ root: body, ...config });
    }
    return groupSettingsPage;
  }
  // P65-R12：作品分组 / 回收站（懒建；旧宿主缺动作时分组页显示「电脑端还没更新」）。
  let worksGroupsPage = null;
  let worksTrashPage = null;
  // P65-R15：连接方式（懒建；onCheck 重发既有 status，不新增动作）。
  let connectionPage = null;
  function connectionView() {
    if (!connectionPage) connectionPage = createConnectionPage({ root: body, ...(options.connection || {}) });
    return connectionPage;
  }
  // P65-R16：密钥窗口入口（纯说明页，懒建、不发请求）。
  let securityKeyPage = null;
  function securityKeyView() {
    if (!securityKeyPage) securityKeyPage = createSecurityKeyPage({ root: body });
    return securityKeyPage;
  }
  // P65-R14：角色页（懒建；目标角色由 app.js 在打开时给，旧宿主缺 profile.detail 时页面自己降级）。
  let characterPage = null;
  function characterConfig() {
    return options.character || {};
  }
  function characterView() {
    if (!characterPage) {
      characterPage = createCharacterPage({ root: body, ...characterConfig() });
      if (typeof characterConfig().onReady === 'function') characterConfig().onReady(characterPage);
    }
    return characterPage;
  }
  function worksLibraryConfig() {
    return options.worksLibrary || {};
  }
  function worksGroupsView() {
    if (!worksGroupsPage) worksGroupsPage = createWorksGroupsPage({ root: body, ...worksLibraryConfig() });
    return worksGroupsPage;
  }
  function worksTrashView() {
    if (!worksTrashPage) worksTrashPage = createWorksTrashPage({ root: body, ...worksLibraryConfig() });
    return worksTrashPage;
  }
  let memoryAccessView = null;
  function memoryAccess() {
    if (!memoryAccessView) memoryAccessView = createMemoryAccessView({ toast, ...(options.memoryAccess || {}) });
    return memoryAccessView;
  }

  function cleanup() {
    runId += 1;
    for (const url of albumUrls.splice(0)) { try { URL.revokeObjectURL(url); } catch {} }
    const tools = $('#page-switch');
    const host = $('#tools-host');
    if (tools && host && tools.parentNode !== host) host.append(tools);
    characterPage?.close();
    clear(body);
  }

  function renderAlbum() {
    const title = headTitle('聊天里的图片');
    const card = el('section', { className: 'card detail-card' });
    card.append(title);
    const status = el('p', { className: 'card-note', text: '正在读本机缓存…' });
    card.append(status);
    body.append(card);
    const run = runId + 1;
    runId = run;
    Promise.resolve().then(() => getAlbumItems()).then((items) => {
      if (runId !== run) return;
      status.textContent = '';
      const groups = albumGroups(items);
      if (!groups.length) {
        card.append(emptyState({ title: '还没有照片', note: '你和 ta 在聊天里发过的图片会出现在这里。' }));
        return;
      }
      for (const group of groups) {
        const block = el('div', { className: 'album-group' });
        block.append(el('h4', { className: 'album-title', text: `${group.name}（${group.count}）` }));
        const grid = el('div', { className: 'album-grid' });
        for (const item of group.items) {
          const cell = el('button', {
            className: 'album-cell',
            attrs: { type: 'button', 'aria-label': `看 ${group.name} 的图片（${whenText(item.at)}）` },
          });
          if (item.url) cell.append(el('img', { className: 'album-img', attrs: { src: item.url, alt: '', loading: 'lazy' } }));
          else cell.append(el('span', { className: 'album-missing', text: '缩略图不在了' }));
          cell.addEventListener('click', () => {
            if (!item.url) { toast('这张图的缩略图不在本机了', 'warn'); return; }
            onOpenPhoto({ url: item.url, title: `${group.name} · ${whenText(item.at)}` });
          });
          grid.append(cell);
        }
        block.append(grid);
        card.append(block);
      }
    }).catch(() => {
      if (runId !== run) return;
      status.textContent = '本机缓存读不出来；先看在线聊天里的图。';
    });
  }

  function renderFavorites() {
    const view = getView() || {};
    const favorites = normalizeFavorites(view.favorites);
    const card = el('section', { className: 'card detail-card' });
    card.append(headTitle('收藏（本机）', `${favorites.length}`));
    if (!favorites.length) {
      card.append(emptyState({ title: '还没有收藏', note: '以后长按消息或作品就能收藏；现在空的也没关系。' }));
      body.append(card);
      return;
    }
    const list = el('div', { className: 'fav-list' });
    for (const item of favorites) {
      const row = el('div', { className: 'fav-row' });
      const main = el('button', { className: 'fav-main', attrs: { type: 'button' } });
      main.append(el('span', {
        className: 'fav-title',
        text: item.kind === 'work' ? (item.title || '作品') : (item.text || '（没有正文）'),
      }));
      main.append(el('span', {
        className: 'fav-note',
        text: `${item.kind === 'work' ? '作品' : '消息'} · ${whenText(item.at)}`,
      }));
      main.addEventListener('click', () => onOpenFavorite(item));
      const remove = el('button', {
        className: 'btn btn-small btn-ghost fav-remove',
        text: '取消收藏',
        attrs: { type: 'button', 'data-favorite-key': `${item.kind}:${item.id}` },
      });
      remove.addEventListener('click', () => onRemoveFavorite(item));
      row.append(main, remove);
      list.append(row);
    }
    card.append(list);
    body.append(card);
  }

  function renderFiles() {
    const view = getView() || {};
    const card = el('section', { className: 'card detail-card' });
    card.append(headTitle('作品媒体'));
    const status = el('p', { className: 'card-note', text: '正在读作品…' });
    card.append(status);
    body.append(card);
    const run = runId + 1;
    runId = run;
    const load = typeof options.getFilesItems === 'function' ? options.getFilesItems : async () => [];
    Promise.resolve().then(() => load()).then((items) => {
      if (runId !== run) return;
      status.textContent = '';
      const files = filesOfWorks(items);
      if (!files.length) {
        card.append(emptyState({ title: '还没有作品媒体', note: 'ta 画画、剪视频或写歌之后，会出现在这里。' }));
        return;
      }
      const list = el('div', { className: 'file-list' });
      for (const item of files) {
        const row = el('button', { className: 'file-row', attrs: { type: 'button' } });
        row.append(el('span', { className: 'file-title', text: item.title }));
        row.append(el('span', {
          className: 'file-note',
          text: `${typeName(item.type)}${item.bytes ? ` · ${formatBytes(item.bytes)}` : ''} · ${whenText(item.at)}`,
        }));
        row.appendChild(el('span', { className: 'file-go', text: '去作品页看 ›' }));
        row.addEventListener('click', () => onOpenWorks());
        list.append(row);
      }
      card.append(list);
    }).catch(() => { if (runId === run) status.textContent = '作品没读出来；离线时先看本机缓存。'; });

    const downloads = normalizeDownloads(view.downloads);
    const downCard = el('section', { className: 'card detail-card' });
    downCard.append(headTitle('本机下载', `${downloads.length}`));
    if (!downloads.length) {
      downCard.append(emptyState({ title: '还没下载过', note: '作品查看器里点「存到手机」，下载过的文件会记在这里。' }));
    } else {
      const list = el('div', { className: 'file-list' });
      for (const item of downloads) {
        const row = el('div', { className: 'file-row' });
        row.append(el('span', { className: 'file-title', text: item.name }));
        row.append(el('span', {
          className: 'file-note',
          text: `${item.bytes ? formatBytes(item.bytes) : '已下载'} · ${whenText(item.at)}`,
        }));
        list.append(row);
      }
      downCard.append(list);
      const actions = el('div', { className: 'card-actions' });
      const clear = el('button', {
        className: 'btn btn-small btn-ghost',
        text: '清空下载记录',
        attrs: { id: 'files-clear-downloads', type: 'button' },
      });
      clear.addEventListener('click', () => { if (typeof options.onClearDownloads === 'function') options.onClearDownloads(); });
      actions.append(clear);
      downCard.append(actions);
    }
    downCard.append(el('p', {
      className: 'card-note',
      text: '记录只存这台手机（最多 200 条）；App 里存到「下载/GENZAI」，浏览器走普通下载。',
    }));
    body.append(downCard);
  }

  function settingRow(label, control) {
    const row = el('div', { className: 'settings-row' });
    row.append(el('span', { className: 'settings-label', text: label }));
    row.append(control);
    return row;
  }

  function renderSettings() {
    const view = getView() || {};
    const settings = view.settings || {};
    const card = el('section', { className: 'card detail-card' });
    card.append(headTitle('外观'));
    card.append(settingRow('主题', segmented({
      label: '主题',
      value: settings.theme || 'system',
      items: [{ value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }],
      onPick: (value) => onSetting('theme', value),
    })));
    card.append(settingRow('字号', segmented({
      label: '字号',
      value: settings.font || 'normal',
      items: [{ value: 'small', label: '小' }, { value: 'normal', label: '标准' }, { value: 'large', label: '大' }],
      onPick: (value) => onSetting('font', value),
    })));
    const appearance = el('button', {
      className: 'btn btn-small btn-ghost',
      text: '主题与背景',
      attrs: { id: 'settings-appearance', type: 'button' },
    });
    appearance.addEventListener('click', () => onOpenAppearance());
    const actions = el('div', { className: 'card-actions' });
    actions.append(appearance);
    card.append(actions);
    card.append(el('p', { className: 'card-note', text: '外观只影响这台手机；设置保存在本机，不改电脑端端口或服务。' }));
    body.append(card);

    const cacheCard = el('section', { className: 'card detail-card' });
    cacheCard.append(headTitle('缓存与诊断'));
    cacheCard.append(el('p', {
      className: 'card-note',
      text: '消息缓存只在这台手机上；离线时能看上次的。清缓存不会删设备钥匙，也不会动主人资料。',
    }));
    const cacheActions = el('div', { className: 'card-actions' });
    const clearBtn = el('button', {
      className: 'btn btn-ghost', text: '清空消息缓存', attrs: { id: 'settings-clear', type: 'button' },
    });
    clearBtn.addEventListener('click', () => onClearCache());
    const copyBtn = el('button', {
      className: 'btn btn-ghost', text: '复制诊断信息', attrs: { id: 'settings-copy', type: 'button' },
    });
    copyBtn.addEventListener('click', () => onCopyDiagnostics());
    cacheActions.append(clearBtn, copyBtn);
    cacheCard.append(cacheActions);
    cacheCard.append(el('p', {
      className: 'card-note',
      text: '离线时是只读：能看缓存、改本机设置，发消息/清群等要等电脑连上。',
    }));
    body.append(cacheCard);

    const keyCard = el('section', { className: 'card detail-card' });
    keyCard.append(headTitle('密钥窗口（未接通）'));
    keyCard.append(el('p', {
      className: 'card-note',
      text: '以后要把工作子系统的密钥发到主人手机，但不让角色看见；这一轮只做入口，不读取、不传输、不显示任何密钥。',
    }));
    const keyBtn = el('button', {
      className: 'btn btn-small btn-ghost', text: '打开看看', attrs: { id: 'settings-security-key', type: 'button' },
    });
    keyBtn.addEventListener('click', () => onOpenSecurityKey());
    const keyActions = el('div', { className: 'card-actions' });
    keyActions.append(keyBtn);
    keyCard.append(keyActions);
    body.append(keyCard);
  }

  function renderAbout() {
    const view = getView() || {};
    const settings = view.settings || {};
    const card = el('section', { className: 'card detail-card' });
    card.append(headTitle('版本'));
    const kv = el('div', { className: 'kv-list' });
    for (const [label, value] of [
      ['手机端', `v${view.version || ''}`],
      ['协议', 'genzai-mobile/v1'],
      ['构建', 'PWA（网页每次请求从电脑读，不用装壳）'],
      ['缓存', view.cacheAvailable === false ? '加密缓存待新版网关' : `v${view.cacheStatus?.cacheVersion || 2}（本地加密）`],
    ]) {
      const row = el('div', { className: 'kv' });
      row.append(el('span', { className: 'kv-label', text: label }));
      row.append(el('span', { className: 'kv-value', text: String(value) }));
      kv.append(row);
    }
    card.append(kv);
    body.append(card);

    const deviceCard = el('section', { className: 'card detail-card' });
    deviceCard.append(headTitle('我的设备'));
    const device = view.device;
    if (device?.deviceId) {
      const rows = [
        ['名称', device.name || '手机'],
        ['设备编号', String(device.deviceId || '').slice(0, 10) + '…'],
        ['电脑指纹', String(device.fingerprint || '—')],
        ['配对于', device.pairedAt ? `${formatDay(device.pairedAt)} ${formatClock(device.pairedAt)}` : '这台手机'],
      ];
      for (const [label, value] of rows) {
        const row = el('div', { className: 'kv' });
        row.append(el('span', { className: 'kv-label', text: label }));
        row.append(el('span', { className: 'kv-value', text: String(value) }));
        deviceCard.append(row);
      }
    } else {
      deviceCard.append(el('p', { className: 'card-note', text: '这台手机还没配对。' }));
    }
    const devices = Array.isArray(view.devices) ? view.devices : [];
    deviceCard.append(el('p', { className: 'card-note', text: `我的设备（${devices.length}）：连上电脑后显示；待确认的设备不列。` }));
    for (const member of devices) {
      deviceCard.append(el('p', {
        className: 'card-note',
        text: `${member.name || '手机'}${member.id === device?.deviceId ? '（本机）' : ''} · ${member.online ? '在线' : '没在线'}`,
      }));
    }
    deviceCard.append(el('p', {
      className: 'card-note',
      text: `连接方式：${view.connectionMode === 'remote' ? '出门（Tailscale/隧道）' : view.connectionMode === 'home' ? '在家（局域网）' : '未开'} · ${view.connection === 'online' ? '已连接' : view.connection === 'offline' ? '离线' : '连接中'}`,
    }));
    body.append(deviceCard);

    const shellCard = el('section', { className: 'card detail-card' });
    shellCard.append(headTitle('壳设置'));
    shellCard.append(el('p', {
      className: 'card-note',
      text: '系统锁、检查更新、电脑地址在安卓壳里设置；点下面的按钮直接打开。',
    }));
    const shellBtn = el('button', {
      className: 'btn btn-small btn-ghost',
      text: '打开壳设置',
      attrs: { type: 'button', id: 'about-shell-settings' },
    });
    shellBtn.addEventListener('click', () => {
      const bridge = window.GenzaiShell;
      if (bridge && typeof bridge.openSettings === 'function') {
        try { bridge.openSettings(); return; } catch {}
      }
      toast('在 GENZAI App 里才能打开壳设置；浏览器里没有这一项', 'warn');
    });
    shellCard.append(el('div', { className: 'card-actions', children: [shellBtn] }));
    body.append(shellCard);

    const keyCard = el('section', { className: 'card detail-card' });
    keyCard.append(headTitle('密钥窗口（还没接通）'));
    keyCard.append(el('p', {
      className: 'card-note',
      text: '以后密钥只在电脑上一次性展示、看完即焚；手机这一轮不读取、不传输、不显示任何密钥。',
    }));
    const keyBtn = el('button', {
      className: 'btn btn-small btn-ghost', text: '打开看看', attrs: { id: 'about-key', type: 'button' },
    });
    keyBtn.addEventListener('click', () => onOpenSecurityKey());
    const keyActions = el('div', { className: 'card-actions' });
    keyActions.append(keyBtn);
    keyCard.append(keyActions);
    body.append(keyCard);

    const privacyCard = el('section', { className: 'card detail-card' });
    privacyCard.append(headTitle('隐私'));
    privacyCard.append(el('p', {
      className: 'card-note',
      text: '消息端到端加密；主人资料/收藏/排序/下载记录只在这台手机上。退出配对会清掉设备钥匙和本机缓存。',
    }));
    privacyCard.append(el('p', {
      className: 'card-note',
      text: '密钥交换 X25519 + ML-KEM-768；会话密钥 HKDF-SHA256；消息加密 XChaCha20-Poly1305。',
    }));
    privacyCard.append(el('p', {
      className: 'card-note',
      text: '电脑上只保留配对设备与审计（动作/结果/时间，不含正文与路径）。',
    }));
    body.append(privacyCard);
    if (settings) { /* 保留形参：后面 R16 要在这里加密钥入口的开关状态 */ }
  }

  function renderTools() {
    const card = el('section', { className: 'card detail-card' });
    card.append(headTitle('五子系统和 QQ 桥接'));
    card.append(el('p', {
      className: 'card-note',
      text: '只开放五子系统和 QQ 桥接；危险动作要再确认。服务、模型、安全设置仍然只能在电脑上改。',
    }));
    const tools = $('#page-switch');
    if (tools) card.append(tools);
    else card.append(el('p', { className: 'card-note', text: '工具开关还没准备好；刷新页面再试。' }));
    body.append(card);
    // P74-S8 R28：主人审批入口（仅配对设备可见；列表只有元数据，不显示正文）。
    const maHost = el('div', { className: 'ma-host', attrs: { id: 'memory-access-host' } });
    body.append(maHost);
    try { memoryAccess().render(maHost); } catch {}
    body.append(el('p', { className: 'page-foot', text: '白名单：主循环 / QQ / B站 / 工作 / 画画。' }));
    setTimeout(() => { try { onOpenTools(); } catch {} }, 0);
  }

  function render(key) {
    const page = DETAIL_PAGES.find((item) => item.key === String(key || ''));
    clear(body);
    if (!page) {
      const empty = el('div', { className: 'empty' });
      empty.append(el('b', { text: '没有这一页' }));
      empty.append(el('span', { text: '返回上一页再试。' }));
      body.append(empty);
      return null;
    }
    if (page.key === 'album') renderAlbum();
    else if (page.key === 'favorites') renderFavorites();
    else if (page.key === 'files') renderFiles();
    else if (page.key === 'settings') renderSettings();
    else if (page.key === 'about') renderAbout();
    else if (page.key === 'connection') connectionView().render();
    else if (page.key === 'security-key') securityKeyView().render();
    else if (page.key === 'tools') renderTools();
    else if (page.key === 'group-settings') groupSettingsView().render();
    else if (page.key === 'character') {
      const target = typeof characterConfig().getTarget === 'function' ? characterConfig().getTarget() : {};
      void characterView().open(target || {});
    }
    else if (page.key === 'works-groups') {
      if (typeof worksLibraryConfig().isUnavailable === 'function' && worksLibraryConfig().isUnavailable()) {
        worksGroupsView().showUnavailable();
      } else {
        worksGroupsView().render();
      }
    } else if (page.key === 'works-trash') worksTrashView().render();
    else body.append(skeleton(page));
    return page;
  }

  return { render, cleanup };
}
