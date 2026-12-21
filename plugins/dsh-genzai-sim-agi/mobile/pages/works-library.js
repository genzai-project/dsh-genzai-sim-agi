/**
 * @file mobile/pages/works-library.js
 * @role P65-R12 作品库两个详情页：`works-groups`（新建/改名/删分组 + 把作品放进分组）与
 *       `works-trash`（还原/全部还原/清空，二次确认）。
 * @exports createWorksGroupsPage, createWorksTrashPage
 * @deps ../ui.js（el/clear/confirmDialog/toast/format*），../components.js（emptyState）
 * @note ① 用户内容只用 textContent；不写内联 style；② 页面不发请求，动作全部由 app.js 注入
 *       （onAction → works.groups/assign/hide/restore；旧后端缺动作时显示「电脑端还没更新」）；
 *       ③ 回收站只改 works.json 元数据，绝不移动/删除电脑上的作品文件；清空要强确认。
 */
import { clear, confirmDialog, el, formatClock, formatDay, toast } from '../ui.js';
import { emptyState } from '../components.js';

const GROUP_NAME_MAX = 20;

function whenText(at) {
  if (!at) return '';
  const day = formatDay(at);
  const clock = formatClock(at);
  return day && clock ? `${day} ${clock}` : '';
}

function typeName(type) {
  if (type === 'video') return '视频';
  if (type === 'music') return '音乐';
  return '画';
}

function isUnknownAction(error) {
  return String(error?.code || '') === 'MOBILE_ACTION_UNKNOWN' || /还没更新/.test(String(error?.error || ''));
}

function friendly(error) {
  if (isUnknownAction(error)) return '电脑端还没更新，重启后可用';
  return String(error?.error || error?.hint || '没做成');
}

function headTitle(title, note) {
  const head = el('div', { className: 'card-head' });
  head.append(el('h3', { text: title }));
  if (note) head.append(el('span', { className: 'page-meta', text: note }));
  return head;
}

function button(text, className, onClick, attrs = {}) {
  const node = el('button', { className: `btn btn-small ${className}`, text, attrs: { type: 'button', ...attrs } });
  node.addEventListener('click', () => onClick());
  return node;
}

// ── 分组 ──────────────────────────────────────────────────────────────────

export function createWorksGroupsPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createWorksGroupsPage 需要 root');
  const getGroups = typeof options.getGroups === 'function' ? options.getGroups : () => [];
  const getWorks = typeof options.getWorks === 'function' ? options.getWorks : async () => [];
  const onAction = typeof options.onAction === 'function' ? options.onAction : async () => ({ ok: false });
  const onChanged = typeof options.onChanged === 'function' ? options.onChanged : () => {};
  let selectedWorkId = '';

  function groups() {
    try { return Array.isArray(getGroups()) ? getGroups() : []; } catch { return []; }
  }

  function statusCard() {
    const card = el('section', { className: 'card detail-card' });
    card.append(headTitle('电脑端还没更新', '分组要电脑端存'));
    card.append(el('p', {
      className: 'card-note',
      text: '这台电脑的宿主还是旧版本，分组动作还没有。重启 DSH 后再进来；作品和下载不受影响。',
    }));
    return card;
  }

  async function run(action, payload, okText) {
    try {
      const result = await onAction(action, payload);
      if (result?.ok === false) throw result;
      if (okText) toast(okText, 'ok');
      await onChanged();
      void render();
      return true;
    } catch (error) {
      toast(friendly(error), 'error');
      return false;
    }
  }

  function renderCreate(card) {
    const box = el('div', { className: 'wl-create' });
    const input = el('input', {
      className: 'gs-input',
      attrs: { id: 'wg-new-name', type: 'text', maxlength: String(GROUP_NAME_MAX), placeholder: '新分组名（最多 20 字）' },
    });
    box.append(input);
    box.append(button('新建分组', 'btn-primary', () => {
      const name = String(input.value || '').trim();
      if (!name) { toast('先起一个分组名', 'error'); return; }
      void run('works.groups', { op: 'create', name }, '分组已建').then((ok) => { if (ok) input.value = ''; });
    }, { id: 'wg-create' }));
    card.append(box);
  }

  function renderGroupRow(card, group) {
    const row = el('div', { className: 'wl-row', attrs: { 'data-group-id': group.id } });
    const name = el('span', { className: 'wl-name', text: group.name });
    row.append(name);
    const actions = el('div', { className: 'wl-actions' });
    actions.append(button('改名', 'btn-ghost', () => {
      const input = el('input', {
        className: 'gs-input',
        attrs: { type: 'text', maxlength: String(GROUP_NAME_MAX) },
      });
      input.value = group.name;
      clear(row);
      const line = el('div', { className: 'wl-rename' });
      line.append(input, button('保存', 'btn-primary', () => {
        const next = String(input.value || '').trim();
        if (!next) { toast('分组名不能为空', 'error'); return; }
        void run('works.groups', { op: 'rename', groupId: group.id, name: next }, '名字已改');
      }), button('取消', 'btn-ghost', () => { void render(); }));
      row.append(line);
    }));
    actions.append(button('删除', 'btn-danger', async () => {
      const ok = await confirmDialog({
        title: `删除分组「${group.name}」？`,
        body: '只删分组本身，作品还在（不会删电脑上的文件）；组里的作品会回到「未分组」。',
        confirmText: '删除分组', danger: true,
      });
      if (ok) void run('works.groups', { op: 'remove', groupId: group.id }, '分组已删');
    }));
    row.append(actions);
    card.append(row);
  }

  function renderAssign(card, works) {
    card.append(headTitle('把作品放进分组', '勾选后保存'));
    if (!works.length) {
      card.append(emptyState({ title: '还没有作品', note: 'ta 做过东西之后，这里就能分组了。' }));
      return;
    }
    const select = el('select', { className: 'gs-input', attrs: { id: 'wg-work-select' } });
    for (const item of works) {
      const option = el('option', { text: `${typeName(item.type)} · ${item.title || '无标题'}`, attrs: { value: item.id } });
      if (item.id === selectedWorkId) option.setAttribute('selected', '');
      select.append(option);
    }
    if (!selectedWorkId) selectedWorkId = String(works[0].id || '');
    select.addEventListener('change', () => { selectedWorkId = String(select.value || ''); void render(); });
    card.append(select);

    const current = works.find((item) => item.id === selectedWorkId) || works[0];
    const currentIds = new Set(Array.isArray(current?.groups) ? current.groups : []);
    const chips = el('div', { className: 'wl-checks' });
    const picked = new Set(currentIds);
    for (const group of groups()) {
      const on = picked.has(group.id);
      const chip = el('button', {
        className: `chip${on ? ' on' : ''}`,
        text: group.name,
        attrs: { type: 'button', 'aria-pressed': on ? 'true' : 'false', 'data-group-id': group.id },
      });
      chip.addEventListener('click', () => {
        if (picked.has(group.id)) picked.delete(group.id);
        else picked.add(group.id);
        chip.classList.toggle('on', picked.has(group.id));
        chip.setAttribute('aria-pressed', picked.has(group.id) ? 'true' : 'false');
      });
      chips.append(chip);
    }
    card.append(chips);
    card.append(button('保存到这些分组', 'btn-primary', () => {
      if (!current?.id) return;
      void run('works.assign', { workId: current.id, groups: [...picked] }, '分组已保存');
    }, { id: 'wg-assign-save' }));
  }

  async function render() {
    clear(root);
    const card = el('section', { className: 'card detail-card' });
    card.append(headTitle('作品分组', `${groups().length} 个`));
    card.append(el('p', {
      className: 'card-note',
      text: '分组只存在电脑上（data/mobile/works.json）；电脑上的作品文件不会移动。',
    }));
    if (!groups().length) {
      renderCreate(card);
      card.append(emptyState({ title: '还没有分组', note: '起一个名字（最多 20 字），再把作品放进去。' }));
      root.append(card);
      return;
    }
    renderCreate(card);
    for (const group of groups()) renderGroupRow(card, group);
    root.append(card);

    let works = [];
    try { works = Array.isArray(await getWorks()) ? await getWorks() : []; } catch { works = []; }
    const assignCard = el('section', { className: 'card detail-card' });
    renderAssign(assignCard, works);
    root.append(assignCard);
  }

  return {
    render,
    showUnavailable() {
      clear(root);
      root.append(statusCard());
    },
  };
}

// ── 回收站 ────────────────────────────────────────────────────────────────

export function createWorksTrashPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createWorksTrashPage 需要 root');
  const getTrash = typeof options.getTrash === 'function' ? options.getTrash : async () => ({ ok: true, items: [] });
  const onAction = typeof options.onAction === 'function' ? options.onAction : async () => ({ ok: false });
  const onChanged = typeof options.onChanged === 'function' ? options.onChanged : () => {};

  async function run(action, payload) {
    try {
      const result = await onAction(action, payload);
      if (result?.ok === false) throw result;
      await onChanged();
      void render();
      return true;
    } catch (error) {
      toast(friendly(error), 'error');
      return false;
    }
  }

  async function render() {
    clear(root);
    const card = el('section', { className: 'card detail-card' });
    card.append(headTitle('回收站', '收起的东西还能还原'));
    card.append(el('p', {
      className: 'card-note',
      text: '这里只是「收起」名单；电脑上的原文件一个都不会动。清空只清名单。',
    }));
    let items = [];
    let failed = null;
    try {
      const result = await getTrash();
      if (result?.ok === false) failed = result;
      items = Array.isArray(result?.items) ? result.items : [];
    } catch (error) {
      failed = error;
    }
    if (failed) {
      card.append(emptyState({ title: '回收站读不出来', note: friendly(failed) }));
      root.append(card);
      return;
    }
    if (!items.length) {
      card.append(emptyState({ title: '还没有收起的东西', note: '在作品查看器里点「收进回收站」会出现在这里。' }));
      root.append(card);
      return;
    }
    card.append(headTitle(`回收到 ${items.length} 件`, '只显示标题/时间'));
    const list = el('div', { className: 'file-list' });
    for (const item of items) {
      const row = el('div', { className: 'file-row', attrs: { 'data-work-id': item.id } });
      row.append(el('span', { className: 'file-title', text: item.title || '（无标题）' }));
      row.append(el('span', {
        className: 'file-note',
        text: `${typeName(item.type)} · 收起于 ${whenText(item.hiddenAt || item.at)}`,
      }));
      row.append(button('还原', 'btn-ghost', () => { void run('works.restore', { workId: item.id }); }));
      list.append(row);
    }
    card.append(list);
    const actions = el('div', { className: 'card-actions' });
    actions.append(button('全部还原', 'btn-primary', () => { void run('works.restore-all', {}); }, { id: 'wt-restore-all' }));
    actions.append(button('清空回收站', 'btn-danger', async () => {
      const ok = await confirmDialog({
        title: '清空回收站？',
        body: '只清掉「收起」名单；电脑上的作品文件不会删除。清空后这些作品仍在作品库里。',
        confirmText: '清空回收站', danger: true, strong: true,
      });
      if (ok) void run('works.clear', { confirm: true });
    }, { id: 'wt-clear' }));
    card.append(actions);
    root.append(card);
  }

  return { render };
}
