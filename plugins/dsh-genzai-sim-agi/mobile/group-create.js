/**
 * @file mobile/group-create.js
 * @role P65-R5 手机建群：选角色 + 起群名 → `group.create` 真写电脑端的群聊数据；
 *       成功后刷新群列表并进群页；旧后端 `MOBILE_ACTION_UNKNOWN`/`GROUP_ACTION` 给「电脑端还没更新」。
 * @exports GROUP_NAME_MAX, selectedMembersOf, groupCreateErrorText, createGroupCreatePage
 * @deps ./ui.js（el/clear/emptyState 用 components.js）
 * @note ① 角色来自 `status.characters`：只列 enabled 的可勾，禁用灰掉并说明「还没开机」；
 *       ② 0 个可用角色给空态；群名 1–30 字；人数上限由服务端再校验（前端只做勾选提示）；
 *       ③ 用户内容只用 textContent；失败按 code/hint 给中文原因，不显示路径/令牌。
 */
import { $, clear, el } from './ui.js';
import { emptyState } from './components.js';

/** 群名长度（与后端 sanitizeRoomName 的上限一致）。 */
export const GROUP_NAME_MAX = 30;

/** 勾选结果：只留 available 的角色 id，去重、保序。 */
export function selectedMembersOf(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id = String(item?.id || '').trim();
    if (!id || item?.available !== true || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

/** 建群失败 → 中文原因（旧后端给「重启后可用」，不重复请求）。 */
export function groupCreateErrorText(error) {
  const code = String(error?.code || 'MOBILE_INTERNAL');
  const message = String(error?.error || '');
  const hint = String(error?.hint || '');
  if (code === 'MOBILE_ACTION_UNKNOWN' || code === 'GROUP_ACTION') {
    return '电脑端还没更新，重启后可用';
  }
  if (code === 'MOBILE_GATEWAY_OFF') return '连不上电脑：确认电脑开着、手机网关已打开';
  if (code === 'GROUP_LIMIT') return `${message || '群数量到上限了'}${hint ? `（${hint}）` : ''}`;
  if (code === 'GROUP_ROOM_INVALID' || code === 'GROUP_SETTINGS') {
    return `${message || '群信息不符合要求'}${hint ? `（${hint}）` : ''}`;
  }
  return `${message || '建群没成功'}${hint ? `（${hint}）` : ''}`;
}

/**
 * 建群浮层（内容在 #create-group-body 里渲染）。
 * @param {{root:HTMLElement, getCharacters:Function, onCreate:Function}} options
 *   getCharacters() → [{id, name, displayName, signature, enabled, hasAvatar, avatarVersion}]
 *   onCreate({name, members}) → Promise<room>（失败 throw {code,error,hint}）
 */
export function createGroupCreatePage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createGroupCreatePage 需要 root');
  const body = $('#create-group-body', root) || root;
  const getCharacters = typeof options.getCharacters === 'function' ? options.getCharacters : () => [];
  const onCreate = typeof options.onCreate === 'function' ? options.onCreate : async () => null;

  let busy = false;
  let statusNode = null;
  let nameInput = null;

  function setStatus(text, kind = '') {
    if (!statusNode) return;
    statusNode.textContent = String(text || '');
    statusNode.className = `screen-note${kind ? ` is-${kind}` : ''}`;
    statusNode.hidden = !text;
  }

  function setBusy(value) {
    busy = value === true;
    const submit = $('#create-group-submit', body);
    if (submit) submit.disabled = busy;
  }

  function memberRow(character, enabled) {
    const row = el('label', {
      className: `create-group-member${character?.enabled === true ? '' : ' is-disabled'}`,
    });
    const input = el('input', {
      attrs: {
        type: 'checkbox', value: String(character.id || ''),
        'data-character-id': String(character.id || ''),
        ...(character?.enabled === true ? {} : { disabled: 'disabled' }),
      },
    });
    row.append(input);
    const text = el('span', { className: 'create-group-member-text' });
    text.append(el('span', {
      className: 'create-group-member-name',
      text: String(character?.displayName || character?.name || character?.id || '角色'),
    }));
    const signature = String(character?.signature || '').trim();
    text.append(el('span', {
      className: 'create-group-member-note',
      text: enabled ? (signature || '可以进群') : '还没开机（到电脑端打开主循环）',
    }));
    row.append(text);
    return row;
  }

  function render() {
    clear(body);
    const characters = Array.isArray(getCharacters()) ? getCharacters() : [];
    const available = characters.filter((item) => item?.enabled === true);
    nameInput = null;
    statusNode = null;

    const nameField = el('label', { className: 'field', attrs: { for: 'create-group-name' } });
    nameField.append(el('span', { text: `群名（1–${GROUP_NAME_MAX} 字）` }));
    nameInput = el('input', {
      attrs: {
        id: 'create-group-name', type: 'text', maxlength: String(GROUP_NAME_MAX),
        autocomplete: 'off', placeholder: '给这个群起个名字',
      },
    });
    nameField.append(nameInput);
    body.append(nameField);

    const head = el('p', { className: 'screen-note', text: '勾选要进群的角色（可以多选）：' });
    body.append(head);

    if (!available.length) {
      body.append(emptyState({
        title: '还没有可用的角色',
        note: '到电脑端把任意角色的主循环打开，再回来建群。',
      }));
    } else {
      const list = el('div', { className: 'create-group-members', attrs: { role: 'group', 'aria-label': '选角色' } });
      for (const character of characters) list.append(memberRow(character, character?.enabled === true));
      body.append(list);
    }

    statusNode = el('p', {
      className: 'screen-note',
      attrs: { id: 'create-group-status', role: 'status', 'aria-live': 'polite' },
    });
    statusNode.hidden = true;
    body.append(statusNode);

    const submit = el('button', {
      className: 'btn btn-primary',
      text: '创建群聊',
      attrs: { id: 'create-group-submit', type: 'button' },
    });
    submit.addEventListener('click', () => { void submitForm(); });
    const actions = el('div', { className: 'card-actions' });
    actions.append(submit);
    body.append(actions);
  }

  async function submitForm() {
    if (busy) return;
    const name = String(nameInput?.value || '').trim();
    const members = selectedMembersOf(
      [...body.querySelectorAll('.create-group-members input')].map((input) => ({
        id: input.value, available: input.checked === true && input.disabled !== true,
      })),
    );
    if (!name) { setStatus('先起个群名', 'warn'); return; }
    if (!members.length) { setStatus('至少勾一个角色', 'warn'); return; }
    setBusy(true);
    setStatus('正在建群…');
    try {
      const room = await onCreate({ name, members });
      if (!room?.id) throw { code: 'MOBILE_INTERNAL', error: '电脑没回群信息' };
      setStatus('建好了，正在进群…', 'ok');
    } catch (error) {
      setStatus(groupCreateErrorText(error), 'error');
      setBusy(false);
    }
  }

  render();
  return {
    render,
    reset() { setBusy(false); render(); },
  };
}
