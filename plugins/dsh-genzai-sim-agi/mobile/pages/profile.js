/**
 * @file mobile/profile.js
 * @role P59-R5 角色资料页（手机端只读，QQ 资料卡手感）：72px 大头像、对外昵称、签名、
 *       在不在线 / 主循环开没开、记忆三个数、最近 3 件作品、上次说话时间。
 * @exports createProfilePage, profileInitialOf, profileStatusText, profileMemoryText, profileLastText
 * @deps ./ui.js（无框架、无内联 style；用户内容只用 textContent）
 * @note 只读：不发任何写请求；头像由服务端 status/profile 给 hasAvatar/avatarVersion，没头像回退首字色块。
 *       返回手势与滚动位置由 app.js 管（pushState/popstate + 页面滚动位置在 app 里保存）。
 */
import { $, clear, el, formatBytes, formatClock, formatDay } from '../ui.js';

const TYPE_GLYPH = Object.freeze({ image: '▣', video: '▶', music: '♪' });
const TYPE_NAME = Object.freeze({ image: '画', video: '视频', music: '音乐' });

/** 首字（按码点取，中文/emoji 都只取一个）。 */
export function profileInitialOf(name) {
  const chars = Array.from(String(name || '?').trim());
  return chars.length ? chars[0] : '?';
}

/** 在线 / 主循环状态一句话（手机只读，不提供开关）。 */
export function profileStatusText({ connection, character } = {}) {
  const enabled = character?.enabled !== false;
  const online = connection === 'online' && enabled;
  if (!enabled) return { text: '还没开机', kind: 'off' };
  if (online) return { text: 'ta 在线 · 主循环开着', kind: 'on' };
  if (connection === 'offline') return { text: '电脑没开 · 主循环状态未知', kind: 'off' };
  return { text: '连接中 · 主循环状态待确认', kind: 'warn' };
}

/** 记忆三个数：与记忆页 inject-view 同源；取不到就给「取不到」，绝不编 0。 */
export function profileMemoryText(memory) {
  if (!memory || typeof memory !== 'object') return '记忆数暂时取不到（电脑没回）';
  const bytes = Number(memory.bytes);
  const body = Number(memory.bodyTokens);
  const injected = Number(memory.injectedTokens);
  if (!Number.isFinite(bytes) || !Number.isFinite(body) || !Number.isFinite(injected)) {
    return '记忆数暂时取不到（电脑没回）';
  }
  return `占用 ${formatBytes(bytes) || `${bytes} B`} · 正文 ≈${Math.round(body)} tok · 进上下文 ≈${Math.round(injected)} tok`;
}

/** 上次说话时间：今天 HH:MM / 昨天 HH:MM / M 月 D 日 HH:MM。 */
export function profileLastText(at) {
  if (!at) return '还没有说过话';
  const day = formatDay(at);
  const clock = formatClock(at);
  return day && clock ? `${day} ${clock}` : '还没有说过话';
}

/**
 * @param {{root:HTMLElement, getConnection:Function, onChange?:Function}} options
 */
export function createProfilePage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createProfilePage 需要 root');
  const getConnection = typeof options.getConnection === 'function' ? options.getConnection : () => 'boot';
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};

  const avatarNode = $('#profile-avatar', root);
  const nameNode = $('#profile-name', root);
  const signatureNode = $('#profile-signature', root);
  const statusNode = $('#profile-status', root);
  const memoryNode = $('#profile-memory', root);
  const worksNode = $('#profile-works', root);
  const lastNode = $('#profile-last', root);
  const noteNode = $('#profile-note', root);

  let target = null; // { characterId, name, displayName, signature, hasAvatar, avatarVersion, enabled }
  let data = null; // 服务端 profile 动作的 payload
  let offline = false;

  function avatarMarkup(item) {
    if (!avatarNode) return;
    clear(avatarNode);
    const hasAvatar = item?.hasAvatar === true;
    const id = String(item?.characterId || item?.id || '');
    const version = String(item?.avatarVersion || '');
    const cached = String(item?.avatarUrl || '').trim();
    if (hasAvatar && (cached || id)) {
      avatarNode.append(el('img', {
        className: 'profile-avatar-img',
        attrs: {
          // P59-R6：优先用本地缓存（离线可看）；没有缓存再走服务端。
          src: cached || `/m/avatar/${encodeURIComponent(id)}${version ? `?v=${encodeURIComponent(version)}` : ''}`,
          alt: '',
          loading: 'lazy',
        },
      }));
    } else {
      avatarNode.append(el('span', {
        className: 'profile-avatar-text',
        text: profileInitialOf(item?.displayName || item?.name),
        attrs: { 'aria-hidden': 'true' },
      }));
    }
  }

  function render() {
    const character = target || {};
    const profile = data?.profile && typeof data.profile === 'object' ? data.profile : null;
    const displayName = String(profile?.displayName || character.displayName || character.name || 'ta');
    const signature = String(profile?.signature ?? character.signature ?? '').trim();
    const enabled = character.enabled !== false && (data?.character?.enabled ?? character.enabled) !== false;
    avatarMarkup({
      ...character,
      name: displayName,
      hasAvatar: profile ? profile.hasAvatar === true : character.hasAvatar === true,
      avatarVersion: profile ? profile.avatarVersion : character.avatarVersion,
    });
    if (nameNode) nameNode.textContent = displayName;
    if (signatureNode) {
      signatureNode.textContent = signature || '还没有写签名';
      signatureNode.classList.toggle('is-empty', !signature);
    }
    const status = profileStatusText({ connection: getConnection(), character: { enabled } });
    if (statusNode) {
      statusNode.textContent = status.text;
      statusNode.className = `profile-status is-${status.kind}`;
    }
    if (memoryNode) memoryNode.textContent = profileMemoryText(data?.memory);
    if (worksNode) {
      clear(worksNode);
      const items = Array.isArray(data?.works) ? data.works : [];
      if (!items.length) {
        worksNode.append(el('p', { className: 'profile-empty', text: '还没有记在 ta 名下的作品' }));
      } else {
        for (const item of items) {
          const row = el('div', { className: 'profile-work' });
          row.append(el('span', { className: 'profile-work-glyph', text: TYPE_GLYPH[item.type] || '▣' }));
          const body = el('div', { className: 'profile-work-body' });
          body.append(el('span', { className: 'profile-work-title', text: item.title || '无标题' }));
          body.append(el('span', { className: 'profile-work-meta', text: `${TYPE_NAME[item.type] || '作品'} · ${profileLastText(item.at)}` }));
          row.append(body);
          worksNode.append(row);
        }
      }
    }
    if (lastNode) lastNode.textContent = profileLastText(data?.lastMessageAt);
    if (noteNode) {
      noteNode.textContent = offline
        ? '离线：显示这台手机上次看到的资料；连上电脑后会自动更新。手机端只读。'
        : '手机端只读：昵称、签名、头像都在电脑端「角色卡 → 对外资料」改。';
      noteNode.classList.toggle('is-warn', offline);
    }
    onChange({ target, data, offline });
  }

  /** 打开资料页：先用列表里的资料垫底（离线也有东西看），数据到了再覆盖。 */
  function open(item) {
    target = {
      characterId: String(item?.characterId || item?.id || '').trim(),
      name: String(item?.name || 'ta'),
      displayName: String(item?.displayName || ''),
      signature: String(item?.signature || ''),
      hasAvatar: item?.hasAvatar === true,
      avatarVersion: String(item?.avatarVersion || ''),
      enabled: item?.enabled !== false,
    };
    data = null;
    offline = false;
    render();
    if (root) root.scrollTop = 0;
  }

  function setData(payload) {
    data = payload && typeof payload === 'object' ? payload : null;
    if (data?.character && target) {
      target.enabled = data.character.enabled !== false;
      if (data.character.name) target.name = data.character.name;
    }
    offline = false;
    render();
  }

  function setOffline() {
    offline = true;
    render();
  }

  function setTargetEnabled(enabled) {
    if (!target) return;
    target.enabled = enabled !== false;
    render();
  }

  function close() {
    target = null;
    data = null;
    offline = false;
  }

  return {
    open,
    setData,
    setOffline,
    setTargetEnabled,
    close,
    render,
    isOpen: () => Boolean(target),
    target: () => target,
    displayName: () => String(data?.profile?.displayName || target?.displayName || target?.name || ''),
    data: () => data,
  };
}
