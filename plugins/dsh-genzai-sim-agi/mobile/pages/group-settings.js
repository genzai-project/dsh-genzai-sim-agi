/**
 * @file mobile/pages/group-settings.js
 * @role P65-R10 群设置页（detail 键 `group-settings`）：群头像叠图 + 群名；群成员（邀请/移出）；
 *       群名称；群备注；群公告=当前话题（看/设/清）；群管理（每分钟/每小时/冷却/互聊）；
 *       群应用（文件/相册/精华消息占位）；查找聊天记录（≤50 条、高亮、脱敏）；
 *       信息设置（免打扰/提示音，本机）；我在本群昵称（alias）；解散群聊（输群名确认 → 备份后删）。
 * @exports createGroupSettingsPage, GROUP_ALIAS_MAX, GROUP_REMARK_MAX, GROUP_TOPIC_MAX
 * @deps ../../ui.js（只 textContent；不写内联 style），../../components.js
 * @note ① 本页允许出现「群成员」（P65-R10 唯一例外；门禁只放行这一页）；
 *       ② 用户内容只用 textContent；③ 所有写动作走注入的 onAction（app.js → 加密信封）；
 *       ④ 服务端拒绝时原样显示 code/error/hint，不假装成功；
 *       ⑤ 解散/清空必须二次确认；解散前服务端先备份群消息。
 */

import { $, clear, confirmDialog, el, formatBytes, formatClock, formatDay, toast } from '../ui.js';
import { avatar, card, emptyState, switchButton } from '../components.js';

export const GROUP_ALIAS_MAX = 20;
export const GROUP_REMARK_MAX = 30;
export const GROUP_TOPIC_MAX = 80;
export const GROUP_SEARCH_MAX = 50;
const GROUP_SEARCH_RESULT_MAX = 50;

/** 一行的「标题 + 输入框 + 按钮」。 */
function fieldRow({ id, label, value = '', maxlength = 0, placeholder = '', buttonText = '保存', onSave }) {
  const row = el('div', { className: 'gs-field' });
  row.append(el('label', { className: 'gs-label', text: label, attrs: { for: id } }));
  const line = el('div', { className: 'gs-input-line' });
  const input = el('input', {
    className: 'gs-input',
    attrs: { id, type: 'text', maxlength: String(maxlength || 120), placeholder, autocomplete: 'off' },
  });
  input.value = String(value || '');
  const button = el('button', { className: 'btn btn-small btn-primary', text: buttonText, attrs: { type: 'button', id: `${id}-save` } });
  button.addEventListener('click', () => onSave(String(input.value || '')));
  line.append(input, button);
  row.append(line);
  return row;
}

function numberRow({ id, label, value, min, max, hint, onSave }) {
  const row = el('div', { className: 'gs-field' });
  row.append(el('label', { className: 'gs-label', text: label, attrs: { for: id } }));
  const line = el('div', { className: 'gs-input-line' });
  const input = el('input', {
    className: 'gs-input', attrs: { id, type: 'number', min: String(min), max: String(max), inputmode: 'numeric' },
  });
  input.value = String(value);
  const button = el('button', { className: 'btn btn-small btn-ghost', text: '保存', attrs: { type: 'button', id: `${id}-save` } });
  button.addEventListener('click', () => {
    const next = Math.round(Number(input.value));
    if (!Number.isFinite(next)) { toast('要先填一个数字', 'error'); return; }
    onSave(Math.min(max, Math.max(min, next)));
  });
  line.append(input, button);
  row.append(line);
  if (hint) row.append(el('span', { className: 'gs-hint', text: hint }));
  return row;
}

/** 关键字高亮：用 DOM 节点拼（不拼字符串、不用 HTML 注入）。 */
function highlighted(text, keyword) {
  const body = String(text || '');
  const needle = String(keyword || '').toLowerCase();
  const box = el('span', { className: 'gs-hit-text' });
  if (!needle) { box.textContent = body; return box; }
  let index = 0;
  const lower = body.toLowerCase();
  while (index < body.length) {
    const at = lower.indexOf(needle, index);
    if (at < 0) { box.append(document.createTextNode(body.slice(index))); break; }
    if (at > index) box.append(document.createTextNode(body.slice(index, at)));
    box.append(el('mark', { text: body.slice(at, at + needle.length) }));
    index = at + needle.length;
  }
  return box;
}

/**
 * @param {{root:HTMLElement, getRoom:Function, getCharacters:Function, getLocal:Function,
 *   getMediaCounts?:Function, onAction:Function, onLocal:Function, onChanged:Function,
 *   onOpenChat?:Function, onNotice?:Function, onRemoved?:Function}} options
 */
export function createGroupSettingsPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createGroupSettingsPage 需要 root');
  const getRoom = typeof options.getRoom === 'function' ? options.getRoom : () => null;
  const getCharacters = typeof options.getCharacters === 'function' ? options.getCharacters : () => [];
  const getLocal = typeof options.getLocal === 'function' ? options.getLocal : () => ({});
  const getMediaCounts = typeof options.getMediaCounts === 'function' ? options.getMediaCounts : () => ({ image: 0, file: 0 });
  const onAction = typeof options.onAction === 'function' ? options.onAction : async () => ({ ok: true });
  const onLocal = typeof options.onLocal === 'function' ? options.onLocal : () => {};
  const onChanged = typeof options.onChanged === 'function' ? options.onChanged : () => {};
  const onOpenChat = typeof options.onOpenChat === 'function' ? options.onOpenChat : () => {};
  const onNotice = typeof options.onNotice === 'function' ? options.onNotice : (text) => toast(text, 'ok');
  const onRemoved = typeof options.onRemoved === 'function' ? options.onRemoved : () => {};

  let busy = false;
  let searchResults = null;
  let searchKeyword = '';

  function roomId() { return String(getRoom()?.id || ''); }

  function errorText(error) {
    const code = String(error?.code || '').trim();
    const hint = String(error?.hint || '').trim();
    const message = String(error?.error || error?.message || '没做成').trim();
    return `${code ? `${code} · ` : ''}${message}${hint ? `（${hint}）` : ''}`;
  }

  async function run(action, payload = {}, { success = '' } = {}) {
    if (busy) return null;
    const id = roomId();
    if (!id) { toast('还没选群', 'error'); return null; }
    busy = true;
    try {
      const result = await onAction(action, { roomId: id, ...payload });
      const room = result?.room || null;
      if (room) onChanged(room);
      if (success) onNotice(success);
      render();
      return result;
    } catch (error) {
      toast(errorText(error), 'error');
      return null;
    } finally {
      busy = false;
    }
  }

  // ── 1. 头部：群头像（有图用图，没有就角色叠图）+ 群名 + 换/移除 ─────────
  /** 手机选图 → 512px 压缩成 data URL（≤1MB 由后端再校验一次）。 */
  async function avatarDataUrlOf(file) {
    if (!file || !String(file.type || '').startsWith('image/')) throw new Error('选一张图片');
    if (file.size > 8 * 1024 * 1024) throw new Error('图片太大（最多 8MB）');
    const bitmap = await createImageBitmap(file);
    const max = 512;
    const scale = Math.min(1, max / Math.max(bitmap.width || 1, bitmap.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((bitmap.width || 1) * scale));
    canvas.height = Math.max(1, Math.round((bitmap.height || 1) * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    let url = canvas.toDataURL('image/webp', 0.85);
    if (!String(url).startsWith('data:image/webp')) url = canvas.toDataURL('image/jpeg', 0.85);
    return String(url);
  }

  function renderHero(room, characters) {
    const hero = el('section', { className: 'card detail-card gs-hero' });
    const stack = el('div', { className: 'gs-avatar-stack', attrs: { 'aria-hidden': 'true' } });
    const memberIds = (Array.isArray(room.members) ? room.members : []).map((row) => String(row?.id || row));
    for (const id of memberIds.slice(0, 3)) {
      const row = characters.find((item) => String(item.id) === id) || { id, name: id };
      stack.append(avatar({ name: row.name, size: 'md', className: 'gs-avatar' }));
    }
    if (memberIds.length > 3) stack.append(el('span', { className: 'gs-avatar-more', text: `+${memberIds.length - 3}` }));
    const avatarBox = el('div', { className: `gs-hero-avatar${room.hasAvatar ? ' is-img' : ' is-stack'}` });
    if (room.hasAvatar) {
      avatarBox.append(el('img', {
        className: 'gs-hero-img',
        attrs: {
          src: `/m/group-avatar/${encodeURIComponent(room.id)}?v=${encodeURIComponent(room.avatarVersion || '')}`,
          alt: '群头像',
        },
      }));
    } else {
      avatarBox.append(stack);
    }
    const body = el('div', { className: 'gs-hero-body' });
    body.append(el('h3', { className: 'gs-hero-name', text: String(room.name || '群聊') }));
    body.append(el('p', { className: 'gs-hero-note', text: `群聊 · ${memberIds.length} 人${room.remark ? ` · 备注：${room.remark}` : ''}` }));
    // 群头像操作（P65-R18-fix7：选图 → 压缩 → group.avatar；移除要二次确认）。
    const actions = el('div', { className: 'gs-avatar-actions' });
    const fileInput = el('input', {
      className: 'sr-only', attrs: { id: 'gs-avatar-input', type: 'file', accept: 'image/png,image/jpeg,image/webp' },
    });
    const change = el('button', { className: 'btn btn-small btn-ghost', text: '换群头像', attrs: { type: 'button', id: 'gs-avatar-change' } });
    change.addEventListener('click', () => { try { fileInput.click(); } catch {} });
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      try {
        const image = await avatarDataUrlOf(file);
        await run('group.avatar', { image }, { success: '群头像已更新' });
      } catch (error) {
        toast(String(error?.message || '图片没读出来'), 'error');
      }
    });
    actions.append(change, fileInput);
    if (room.hasAvatar) {
      const remove = el('button', { className: 'btn btn-small btn-ghost', text: '移除头像', attrs: { type: 'button', id: 'gs-avatar-remove' } });
      remove.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: '移除群头像？',
          body: '移除后所有设备都会回到角色叠图；群成员和记录不受影响。',
          confirmText: '移除', danger: true,
        });
        if (ok) await run('group.avatar-remove', {}, { success: '群头像已移除' });
      });
      actions.append(remove);
    }
    body.append(actions);
    hero.append(avatarBox, body);
    root.append(hero);
  }

  // ── 2. 群成员（P65-R10 唯一允许「群成员」的页面）───────────────────────
  function renderMembers(room, characters) {
    const memberIds = (Array.isArray(room.members) ? room.members : []).map((row) => String(row?.id || row));
    const box = card({ title: '群成员', note: '邀请/移出角色；离线的角色仍在群里，只是显示「暂离」。' });
    const list = el('div', { className: 'gs-member-list' });
    for (const row of Array.isArray(room.members) ? room.members : []) {
      const id = String(row?.id || '');
      const line = el('div', { className: 'gs-member' });
      line.append(avatar({ name: row?.name || id, size: 'sm', className: 'gs-member-avatar' }));
      const text = el('span', { className: 'gs-member-body' });
      text.append(el('span', { className: 'gs-member-name', text: String(row?.name || id) }));
      text.append(el('span', {
        className: 'gs-member-note',
        text: `${row?.missing ? '名册里没有了' : row?.away ? '暂离（主循环关着）' : '在群里'}`,
      }));
      const remove = el('button', { className: 'btn btn-small btn-ghost', text: '移出', attrs: { type: 'button' } });
      remove.addEventListener('click', () => { void run('group.members', { remove: [id] }, { success: `已移出 ${row?.name || id}` }); });
      line.append(text, remove);
      list.append(line);
    }
    if (!list.children.length) list.append(emptyState({ title: '还没有群成员', note: '从下面的名册里邀请一个角色。' }));
    box.append(list);
    const candidates = characters.filter((item) => !memberIds.includes(String(item.id)));
    if (candidates.length) {
      box.append(el('p', { className: 'gs-sub', text: '邀请角色' }));
      const inviteList = el('div', { className: 'gs-invite-list' });
      for (const item of candidates.slice(0, 20)) {
        const button = el('button', {
          className: 'btn btn-small btn-ghost gs-invite',
          text: `+ ${item.name || item.id}`,
          attrs: { type: 'button', 'data-character': String(item.id) },
        });
        button.addEventListener('click', () => { void run('group.members', { add: [String(item.id)] }, { success: `已邀请 ${item.name || item.id}` }); });
        inviteList.append(button);
      }
      box.append(inviteList);
    }
    root.append(box);
  }

  // ── 3/4/10. 群名称 / 群备注 / 我在本群昵称 ─────────────────────────────
  function renderNames(room) {
    const box = card({ title: '群名称与备注' });
    box.append(fieldRow({
      id: 'gs-room-name', label: '群名称（最多 30 字）', value: room.name, maxlength: 30,
      onSave: (value) => { if (!value.trim()) { toast('群名不能为空', 'error'); return; } void run('group.rename', { name: value }, { success: '群名已更新' }); },
    }));
    box.append(fieldRow({
      id: 'gs-room-remark', label: '群备注（≤30 字，只给自己看）', value: room.remark || '', maxlength: GROUP_REMARK_MAX,
      placeholder: '比如：周末一起看番',
      onSave: (value) => { void run('group.remark', { value }, { success: value ? '备注已保存' : '备注已清除' }); },
    }));
    box.append(fieldRow({
      id: 'gs-room-alias', label: '我在本群昵称（≤20 字）', value: room.myAlias || '', maxlength: GROUP_ALIAS_MAX,
      placeholder: '群里怎么称呼你',
      onSave: (value) => { void run('group.alias', { value }, { success: value ? '昵称已保存' : '昵称已清除' }); },
    }));
    root.append(box);
  }

  // ── 5. 群公告 = 当前话题 ───────────────────────────────────────────────
  function renderTopic(room) {
    const topic = room.topic && typeof room.topic === 'object' ? room.topic : null;
    const box = card({ title: '群公告（就是当前话题）', note: '公告和聊天「当前话题」是同一份；设了会覆盖，清了下一条消息重新生成。' });
    box.append(el('p', {
      className: 'gs-topic-now',
      text: topic?.text ? `现在：${topic.text}${topic.by ? `（${topic.by}提起）` : ''}` : '现在还没有话题。',
    }));
    const line = el('div', { className: 'gs-input-line' });
    const input = el('input', {
      className: 'gs-input', attrs: { id: 'gs-topic-input', type: 'text', maxlength: String(GROUP_TOPIC_MAX), placeholder: '写一句群公告' },
    });
    input.value = topic?.text ? String(topic.text) : '';
    const setBtn = el('button', { className: 'btn btn-small btn-primary', text: '设为公告', attrs: { type: 'button', id: 'gs-topic-save' } });
    setBtn.addEventListener('click', () => {
      const value = String(input.value || '').trim();
      if (!value) { toast('公告不能为空；要清就点「清空公告」', 'error'); return; }
      void run('group.topic', { text: value }, { success: '群公告已更新' });
    });
    const clearBtn = el('button', { className: 'btn btn-small btn-ghost', text: '清空公告', attrs: { type: 'button', id: 'gs-topic-clear' } });
    clearBtn.addEventListener('click', () => { void run('group.topic', { text: '' }, { success: '群公告已清空' }); });
    line.append(input, setBtn);
    box.append(line);
    const actions = el('div', { className: 'card-actions' });
    actions.append(clearBtn);
    box.append(actions);
    root.append(box);
  }

  // ── 6. 群管理（沿用现有四个数值 + 互聊）───────────────────────────────
  function renderManage(room) {
    const settings = room.settings && typeof room.settings === 'object' ? room.settings : {};
    const box = card({ title: '群管理', note: '按分钟/小时限频、冷却、是否允许角色互相接话；改完立即生效。' });
    box.append(numberRow({
      id: 'gs-rate-minute', label: '每个角色每分钟最多几句', value: Number(settings.maxRepliesPerMinute) || 6, min: 1, max: 60,
      onSave: (value) => { void run('group.settings', { settings: { maxRepliesPerMinute: value } }, { success: '已保存每分钟上限' }); },
    }));
    box.append(numberRow({
      id: 'gs-rate-hour', label: '每个角色每小时最多几句', value: Number(settings.maxPerHour) || 60, min: 1, max: 600,
      onSave: (value) => { void run('group.settings', { settings: { maxPerHour: value } }, { success: '已保存每小时上限' }); },
    }));
    box.append(numberRow({
      id: 'gs-cooldown', label: '同一个角色两句话最少隔几秒', value: Math.round((Number(settings.cooldownMs) || 0) / 1000), min: 0, max: 600,
      onSave: (value) => { void run('group.settings', { settings: { cooldownMs: value * 1000 } }, { success: '已保存冷却' }); },
    }));
    box.append(switchButton({
      label: '允许角色互相接话', checked: settings.allowCharacterToCharacter !== false, name: 'allow-c2c',
      onChange: (next) => { void run('group.settings', { settings: { allowCharacterToCharacter: next } }, { success: next ? '已允许角色互聊' : '已关掉角色互聊' }); },
    }));
    root.append(box);
  }

  // ── 7. 群应用（文件 / 相册 / 精华消息）─────────────────────────────────
  // ── 6.5 逐群策略（P74-S8 R28；仅配对主人设备，走加密信封 group.policy-list/set）────────
  let policySeq = 0;
  function policyTokenList(raw) {
    return [...new Set(String(raw || '').split(/[\n,，;；]+/).map((s) => s.trim()).filter(Boolean))];
  }
  function policyMemberRow(room, member, policy, configured) {
    const row = el('div', { className: 'gs-policy-row', attrs: { 'data-policy-member': member.id } });
    const head = el('div', { className: 'gs-policy-head' });
    head.append(el('b', { text: member.name }), el('span', { className: `badge ${configured ? 'is-ok' : ''}`.trim(), text: configured ? '已配置' : '默认 called · 主动关' }));
    row.append(head);

    const draft = {
      mode: policy.mode === 'online' ? 'online' : 'called',
      aliases: Array.isArray(policy.aliases) ? policy.aliases.join('，') : '',
      codewords: Array.isArray(policy.codewords) ? policy.codewords.join('，') : '',
      proactiveEnabled: policy.proactive?.enabled === true,
      windows: Array.isArray(policy.proactive?.windows) ? policy.proactive.windows.map((w) => `${w.start}-${w.end}`).join('，') : '',
      dailyMax: Number.isFinite(Number(policy.proactive?.dailyMax)) ? Number(policy.proactive.dailyMax) : 3,
    };

    const modeSel = el('select', { className: 'gs-input', attrs: { 'aria-label': `${member.name} 的群模式` } });
    modeSel.append(el('option', { text: 'called · 叫我才看/回（默认）', attrs: { value: 'called' } }), el('option', { text: 'online · 长期在线（批量叫醒）', attrs: { value: 'online' } }));
    modeSel.value = draft.mode;
    modeSel.addEventListener('change', () => { draft.mode = modeSel.value === 'online' ? 'online' : 'called'; });
    row.append(el('label', { className: 'gs-label', text: '群聊模式' }), modeSel);

    const aliasesInput = el('input', { className: 'gs-input', attrs: { type: 'text', placeholder: '名字/别名（逗号分隔，2–32 字）', 'aria-label': `${member.name} 的名字/别名` } });
    aliasesInput.value = draft.aliases;
    aliasesInput.addEventListener('input', () => { draft.aliases = String(aliasesInput.value || ''); });
    row.append(el('label', { className: 'gs-label', text: '名字/别名（主人设）' }), aliasesInput);

    const codeInput = el('input', { className: 'gs-input', attrs: { type: 'text', placeholder: '主人暗号（逗号分隔，只有主人能设）', 'aria-label': `${member.name} 的主人暗号` } });
    codeInput.value = draft.codewords;
    codeInput.addEventListener('input', () => { draft.codewords = String(codeInput.value || ''); });
    row.append(el('label', { className: 'gs-label', text: '主人暗号（只有主人能设）' }), codeInput);

    const line = el('div', { className: 'gs-input-line' });
    const check = el('input', { attrs: { type: 'checkbox', 'aria-label': `${member.name} 主动开话题` } });
    check.checked = draft.proactiveEnabled;
    check.addEventListener('change', () => { draft.proactiveEnabled = check.checked === true; });
    line.append(el('label', { className: 'gs-policy-check', children: [check, el('span', { text: '定时主动开话题（默认关）' })] }));
    row.append(line);

    const windowsInput = el('input', { className: 'gs-input', attrs: { type: 'text', placeholder: '允许时段：09:00-12:00，19:00-22:00', 'aria-label': `${member.name} 主动时段` } });
    windowsInput.value = draft.windows;
    windowsInput.addEventListener('input', () => { draft.windows = String(windowsInput.value || ''); });
    row.append(el('label', { className: 'gs-label', text: '主动时段（HH:MM-HH:MM，逗号分隔）' }), windowsInput);

    const dailyInput = el('input', { className: 'gs-input', attrs: { type: 'number', min: '1', max: '50', inputmode: 'numeric', 'aria-label': `${member.name} 主动每日上限` } });
    dailyInput.value = String(draft.dailyMax);
    dailyInput.addEventListener('input', () => { draft.dailyMax = Number(dailyInput.value); });
    row.append(el('label', { className: 'gs-label', text: '主动开话题每日上限（1–50）' }), dailyInput);

    const save = el('button', { className: 'btn btn-small btn-primary', text: '保存策略', attrs: { type: 'button', 'data-policy-save': member.id } });
    save.addEventListener('click', async () => {
      if (busy) return;
      const aliases = policyTokenList(draft.aliases);
      const codewords = policyTokenList(draft.codewords);
      for (const [label, list] of [['名字/别名', aliases], ['主人暗号', codewords]]) {
        if (list.length > 16) { toast(`${label}最多 16 条`, 'error'); return; }
        const bad = list.find((t) => Array.from(t).length < 2 || Array.from(t).length > 32);
        if (bad) { toast(`${label}「${bad.slice(0, 12)}」要 2–32 个字`, 'error'); return; }
      }
      const windows = [];
      for (const raw of String(draft.windows || '').split(/[\n,，;；]+/)) {
        const piece = raw.trim();
        if (!piece) continue;
        const m = /^(\d{1,2}):(\d{2})\s*[-–~—至]\s*(\d{1,2}):(\d{2})$/.exec(piece);
        const s = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
        const e = m ? Number(m[3]) * 60 + Number(m[4]) : NaN;
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3]) > 24 || Number(m[4]) > 59 || e - s < 5) { toast(`时段「${piece.slice(0, 16)}」要写成 HH:MM-HH:MM 且至少 5 分钟`, 'error'); return; }
        windows.push({ start: `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`, end: `${String(Math.floor(e / 60)).padStart(2, '0')}:${String(e % 60).padStart(2, '0')}` });
      }
      if (windows.length > 8) { toast('主动时段最多 8 段', 'error'); return; }
      const dailyMax = Number(draft.dailyMax);
      if (!Number.isInteger(dailyMax) || dailyMax < 1 || dailyMax > 50) { toast('主动每日上限要是 1–50 的整数', 'error'); return; }
      busy = true;
      try {
        await onAction('group.policy-set', {
          roomId: room.id, characterId: member.id,
          policy: { mode: draft.mode, aliases, codewords, proactive: { enabled: draft.proactiveEnabled === true, windows, dailyMax } },
        });
        onNotice(`✓ 已保存 ${member.name} 的逐群策略`);
        busy = false;
        render();
      } catch (error) {
        busy = false;
        toast(errorText(error), 'error');
      }
    });
    const actions = el('div', { className: 'card-actions' });
    actions.append(save);
    row.append(actions);
    return row;
  }

  function renderPolicy(room) {
    const box = card({ title: '逐群策略（仅主人）', note: '手机端「ta 的房间」群：每个群成员一份策略，默认 called、主动关；和 QQ/微信外部群策略分开保存。' });
    const host = el('div', { className: 'gs-policy', attrs: { id: 'gs-policy' } });
    host.append(el('p', { className: 'card-note', text: '正在读取群成员策略…' }));
    box.append(host);
    root.append(box);
    const seq = ++policySeq;
    const names = new Map((Array.isArray(room.members) ? room.members : []).map((m) => [String(m?.id || m), String(m?.name || m?.id || '')]));
    Promise.resolve(onAction('group.policy-list', { roomId: room.id })).then((result) => {
      if (seq !== policySeq || !host.isConnected) return;
      clear(host);
      const list = Array.isArray(result?.members) ? result.members : [];
      if (!list.length) { host.append(emptyState({ title: '还没有群成员', note: '先邀请角色进群，再给 ta 配逐群策略。' })); return; }
      for (const item of list) {
        const id = String(item.characterId || '');
        host.append(policyMemberRow(room, { id, name: names.get(id) || id }, item.policy && typeof item.policy === 'object' ? item.policy : {}, item.configured === true));
      }
    }).catch((error) => {
      if (seq !== policySeq || !host.isConnected) return;
      clear(host);
      host.append(el('div', { className: 'gs-hint gs-err', text: errorText(error) }));
      const retry = el('button', { className: 'btn btn-small btn-ghost', text: '重试', attrs: { type: 'button' } });
      retry.addEventListener('click', () => { render(); });
      host.append(retry);
    });
  }

  function renderApps() {
    const counts = getMediaCounts() || {};
    const box = card({ title: '群应用' });
    const grid = el('div', { className: 'gs-apps' });
    for (const [key, label, icon] of [['files', '群文件', '文'], ['album', '群相册', '图'], ['digest', '精华消息', '精']]) {
      const button = el('button', { className: 'gs-app', attrs: { type: 'button', 'data-app': key } });
      button.append(el('span', { className: 'gs-app-icon', text: icon, attrs: { 'aria-hidden': 'true' } }));
      button.append(el('span', { className: 'gs-app-label', text: label }));
      const note = key === 'files'
        ? `${Number(counts.file) || 0} 个文件`
        : key === 'album' ? `${Number(counts.image) || 0} 张图片` : '还没有';
      button.append(el('span', { className: 'gs-app-note', text: note }));
      button.addEventListener('click', () => {
        if (key === 'digest') { toast('精华消息还没有；先放这里', 'warn'); return; }
        onOpenChat();
      });
      grid.append(button);
    }
    box.append(grid);
    box.append(el('p', { className: 'card-note', text: '群文件=群里发过的文件消息，群相册=群里发过的图片；点开回群聊里看。' }));
    root.append(box);
  }

  // ── 8. 查找聊天记录（关键字 ≤50、最多 50 条、高亮、脱敏）──────────────
  function renderSearch() {
    const box = card({ title: '查找聊天记录', note: `关键字最多 ${GROUP_SEARCH_MAX} 字；最多回 ${GROUP_SEARCH_RESULT_MAX} 条；只显示消息本身。` });
    const line = el('div', { className: 'gs-input-line' });
    const input = el('input', {
      className: 'gs-input', attrs: { id: 'gs-search-input', type: 'text', maxlength: String(GROUP_SEARCH_MAX), placeholder: '搜什么' },
    });
    input.value = searchKeyword;
    const button = el('button', { className: 'btn btn-small btn-primary', text: '查找', attrs: { type: 'button', id: 'gs-search-go' } });
    button.addEventListener('click', async () => {
      const keyword = String(input.value || '').trim();
      if (!keyword) { toast('先输入关键字', 'error'); return; }
      if (busy) return;
      busy = true;
      searchKeyword = keyword;
      try {
        const result = await onAction('group.search', { roomId: roomId(), keyword });
        searchResults = Array.isArray(result?.messages) ? result.messages : [];
        if (!searchResults.length) toast('没找到这条', 'warn');
        render();
      } catch (error) {
        toast(errorText(error), 'error');
      } finally {
        busy = false;
      }
    });
    line.append(input, button);
    box.append(line);
    if (searchResults) {
      box.append(el('p', { className: 'gs-sub', text: `找到 ${searchResults.length} 条` }));
      const list = el('div', { className: 'gs-search-list' });
      for (const item of searchResults) {
        const row = el('div', { className: 'gs-search-row' });
        const meta = el('span', {
          className: 'gs-search-meta',
          text: `${item.role === 'owner' ? '主人' : (item.name || '群友')} · ${formatDay(item.at)} ${formatClock(item.at)}`,
        });
        row.append(meta, highlighted(item.text, searchKeyword));
        list.append(row);
      }
      box.append(list);
    }
    root.append(box);
  }

  // ── 9. 信息设置（本机）─────────────────────────────────────────────────
  function renderLocal() {
    const local = getLocal() || {};
    const box = card({ title: '信息设置（只在这台手机）' });
    box.append(switchButton({
      label: '免打扰', checked: local.groupMute === true, name: 'group-mute',
      onChange: (next) => { onLocal({ groupMute: next }); toast(next ? '群消息不再提示' : '群消息提示已开', 'ok'); },
    }));
    box.append(switchButton({
      label: '提示音', checked: local.groupSound !== false, name: 'group-sound',
      onChange: (next) => { onLocal({ groupSound: next }); toast(next ? '提示音已开' : '提示音已关', 'ok'); },
    }));
    root.append(box);
  }

  // ── 11. 解散群聊（输群名确认 → 服务端先备份再删）─────────────────────
  function renderDanger(room) {
    const isDefault = String(room.id) === 'room-home';
    const box = el('section', { className: 'card detail-card gs-danger' });
    box.append(el('h3', { className: 'card-title', text: '解散群聊' }));
    if (isDefault) {
      box.append(el('p', { className: 'card-note', text: '「ta 的家」是默认群，不能解散；可以改名或清空记录。' }));
      root.append(box);
      return;
    }
    box.append(el('p', { className: 'card-note', text: '会先把群消息备份到电脑的 backups/，再删掉这个群；删了不能在这里恢复。' }));
    const input = el('input', {
      className: 'gs-input', attrs: { id: 'gs-remove-name', type: 'text', placeholder: `输入群名「${room.name}」确认`, maxlength: '30' },
    });
    const button = el('button', { className: 'btn btn-danger', text: '解散群聊', attrs: { type: 'button', id: 'gs-remove-go' } });
    button.addEventListener('click', async () => {
      if (String(input.value || '').trim() !== String(room.name || '').trim()) {
        toast('群名不一致，先照着群名输一遍', 'error');
        return;
      }
      if (busy) return;
      busy = true;
      try {
        const result = await onAction('group.remove', { roomId: room.id, confirm: true });
        if (result?.removed) {
          onNotice('群已解散（消息已备份）');
          onRemoved(result.roomId);
          return;
        }
      } catch (error) {
        toast(errorText(error), 'error');
      } finally {
        busy = false;
      }
    });
    box.append(input);
    const actions = el('div', { className: 'card-actions' });
    actions.append(button);
    box.append(actions);
    root.append(box);
  }

  function render() {
    clear(root);
    const room = getRoom();
    if (!room?.id) {
      root.append(emptyState({ title: '还没选群', note: '先从群聊右上角进来。' }));
      return null;
    }
    const characters = Array.isArray(getCharacters()) ? getCharacters() : [];
    renderHero(room, characters);
    renderMembers(room, characters);
    renderNames(room);
    renderTopic(room);
    renderManage(room);
    renderPolicy(room);
    renderApps();
    renderSearch();
    renderLocal();
    renderDanger(room);
    return room;
  }

  return { render };
}
