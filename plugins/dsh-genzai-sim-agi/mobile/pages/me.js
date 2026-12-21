/**
 * @file mobile/pages/me.js
 * @role P65-R2/R6 「我的」页：QQ 那样头部（主人头像/昵称/签名/编辑）+ 入口列表（相册/收藏/文件/
 *       设置/关于/工具）+ 底部（复制诊断/退出配对）。R6 去掉旧的设备/连接/缓存堆叠与临时入口卡。
 * @exports createMePage, ownerNameOf
 * @deps ../ui.js, ../components.js（首字色块）
 * @note 只读本机状态；入口按钮是静态 `data-detail`，由 app.js 统一绑定；主题/字号在设置页里。
 */
import { $, el } from '../ui.js';
import { initialOf, colorIndexOf } from '../components.js';

/** 主人显示名：没填昵称就用「主人」。 */
export function ownerNameOf(owner) {
  const nickname = String(owner?.nickname || '').trim();
  return nickname || '主人';
}

function renderOwner(root, owner) {
  const node = $('#me-owner-avatar', root);
  const name = ownerNameOf(owner);
  if (node) {
    const url = String(owner?.avatar || '').trim();
    if (url) {
      node.className = 'avatar avatar-lg me-owner-avatar';
      node.textContent = '';
      node.append(el('img', { className: 'avatar-img', attrs: { src: url, alt: '' } }));
    } else {
      node.className = `avatar avatar-lg me-owner-avatar avatar-initial avatar-c${colorIndexOf(name)}`;
      node.textContent = initialOf(name);
    }
  }
  const nameNode = $('#me-owner-name', root);
  if (nameNode) nameNode.textContent = name;
  const signatureNode = $('#me-owner-signature', root);
  if (signatureNode) {
    const signature = String(owner?.signature || '').trim();
    signatureNode.textContent = signature || '还没有签名';
    signatureNode.classList.toggle('is-empty', !signature);
  }
}

/**
 * @param {{root:HTMLElement, getView:Function}} options
 *   getView() → { owner, settings, version }
 */
export function createMePage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createMePage 需要 root');
  const getView = typeof options.getView === 'function' ? options.getView : () => ({});

  function render() {
    const view = getView() || {};
    renderOwner(root, view.owner || {});
    const versionNode = $('#me-version', root);
    if (versionNode) versionNode.textContent = `GENZAI 手机端 v${view.version || ''} · genzai-mobile/v1`;
    const favorites = Array.isArray(view.settings?.favorites) ? view.settings.favorites.length : 0;
    const favoriteEntry = root.querySelector('[data-detail="favorites"] .me-entry-note');
    if (favoriteEntry) favoriteEntry.textContent = favorites ? `消息和作品（${favorites}）` : '消息和作品';
    const downloads = Array.isArray(view.settings?.downloads) ? view.settings.downloads.length : 0;
    const fileEntry = root.querySelector('[data-detail="files"] .me-entry-note');
    if (fileEntry) fileEntry.textContent = downloads ? `作品媒体与本机下载（${downloads}）` : '作品媒体与本机下载';
    // P65-R15：连接方式入口直接写清现在怎么连（出门/在家/没连上）。
    const connectionEntry = root.querySelector('[data-detail="connection"] .me-entry-note');
    if (connectionEntry) {
      const where = view.connectionMode === 'remote' || view.onTailnet === true
        ? '出门（Tailscale/隧道）'
        : view.connection === 'online' ? '在家（局域网）' : '还没连上';
      connectionEntry.textContent = `${where} · 一键检测`;
    }
  }

  render();
  return { render };
}
