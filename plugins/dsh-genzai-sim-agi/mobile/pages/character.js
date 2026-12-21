/**
 * @file mobile/pages/character.js
 * @role P65-R14 角色页：72px 头像 / 名字 / 签名 / 在线与主循环状态 / 上次说话 + 五个小开关 +
 *       七个折叠块（情绪、情感默认展开；六维/规划/心念/技巧/记忆默认折叠）；
 *       六维按 6 维二级折叠（组头「已填 x/y」）；记忆三类分段（短时/长时/关键）。
 *       P68-R5：情绪/情感改成跟电脑端一样的两行进度条（label…value band + meter），数值口径不变。
 * @exports createCharacterPage, CHARACTER_BLOCKS, SUBSYSTEM_SWITCHES
 * @deps ../ui.js（el/clear/toast/confirmDialog/format*）、../components.js（avatar/emptyState/collapsible/segmented）、
 *       ./profile.js（profileStatusText / profileLastText，资料页与角色页同一套状态文案）
 * @note ① 只读数据走 `profile.detail`（旧宿主缺动作 → 显示「电脑端还没更新，重启后可用」，不白屏）；
 *       ② 五个开关只走现有 `control.status` / `subsystems.apply`（二次确认 + 失败原因），页面不直接改配置；
 *       ③ 用户内容只用 textContent；不写内联 style / 不用 HTML 字符串注入；尺寸/颜色全走 CSS token；
 *       ④ 每块固定高滑框（CSS max-height + 内部滚动），全部展开靠内部滚动把总高压在 2 屏内。
 *       P72-S7：在 hero 下加同层级子页签「档案 / 桌宠」；「桌宠」子页签由 `./character-pet.js` 渲染
 *       （手机图运行时/在线离线状态/设置/缓存/首次说明），默认仍停在「档案」保持原行为。
 *       P77-S10：旁边新增第三个子页签「状态」——原私聊页顶部的整张生命状态卡（醒/睡、倒计时、闹铃管理、
 *       立刻唤醒/叫一下、离线/错误降级）搬到这里；lifeCard 只建一个实例，切走停表、切回按当前角色刷新。
 */
import { $, clear, el, setCssVar, toast, confirmDialog } from '../ui.js';
import { avatar, emptyState, collapsible, segmented } from '../components.js';
import { profileLastText, profileStatusText } from './profile.js';
import { createCharacterPetTab } from './character-pet.js';
import { createLifeCard } from '../life-card.js';

/** 七个折叠块（顺序即页面顺序）；情绪/情感默认展开，其余默认折叠。 */
export const CHARACTER_BLOCKS = Object.freeze([
  { key: 'emotions', title: '情绪', open: true },
  { key: 'feelings', title: '情感', open: true },
  { key: 'card', title: '六维', open: false },
  { key: 'plans', title: '规划', open: false },
  { key: 'thoughts', title: '心念', open: false },
  { key: 'skills', title: '技巧', open: false },
  { key: 'memory', title: '记忆', open: false },
]);

/** 五个开关（顺序与电脑端「开关」页一致；只开子集，不含新能力）。 */
export const SUBSYSTEM_SWITCHES = Object.freeze([
  { id: 'main', name: '主循环' },
  { id: 'qq', name: 'QQ' },
  { id: 'bili', name: 'B站' },
  { id: 'work', name: '工作' },
  { id: 'paint', name: '画画' },
]);

const CODE_TEXT = Object.freeze({
  MOBILE_GATEWAY_OFF: '电脑没连上',
  MOBILE_MAIN_OFF: 'ta 不在',
  MOBILE_MAIN_STARTING: 'ta 正在启动',
  MOBILE_CONFIRM_REQUIRED: '这个操作要再确认一次',
  MOBILE_STATE_CONFLICT: '现在状态不对',
  MOBILE_RATE_LIMITED: '试太快了',
  MOBILE_INTERNAL: '电脑那边没做成',
  CONFIG_STALE: '配置刚被别处改过',
});

const LEVEL_TEXT = Object.freeze({ 0: '禁用', 1: '纯计算', 2: '读工作区', 3: '联网/执行' });
const MEMORY_TABS = Object.freeze([
  { value: 'short', label: '短时' },
  { value: 'long', label: '长时' },
  { value: 'critical', label: '关键' },
]);

/** 角色页的三个同层级子页签（顺序与文案固定：档案 / 桌宠 / 状态）。 */
export const CHARACTER_TABS = Object.freeze([
  { value: 'profile', label: '档案', panel: 'char-profile-panel', tabId: 'char-tab-profile' },
  { value: 'pet', label: '桌宠', panel: 'char-pet-panel', tabId: 'char-tab-pet' },
  { value: 'state', label: '状态', panel: 'char-state-panel', tabId: 'char-tab-state' },
]);

export function errorTextOf(error) {
  const code = String(error?.code || 'MOBILE_INTERNAL');
  const message = String(error?.error || CODE_TEXT[code] || '没做成');
  const hint = String(error?.hint || '');
  return { code, message, text: `${message}${hint ? `（${hint}）` : ''} [${code}]` };
}

function textOf(value) {
  return String(value ?? '').trim();
}

/** 资料页同款「上次说话」文案；没有记录就说还没有。 */
function lastSpokeText(value) {
  const text = textOf(value);
  if (!text) return '还没有说过话';
  return profileLastText(text);
}

/**
 * @param {{root:HTMLElement, getView?:Function, onAction?:Function,
 *   confirm?:Function, onOpenProfile?:Function}} options
 *   getView() → {character:{id,name,displayName,signature,hasAvatar,avatarUrl,enabled},
 *                  connection, lastSpokeAt}
 *   onAction(action, payload) → 解密后的动作响应；失败 throw {code,error,hint}
 */
export function createCharacterPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createCharacterPage 需要 root');
  const getView = typeof options.getView === 'function' ? options.getView : () => ({});
  const onAction = typeof options.onAction === 'function'
    ? options.onAction : async () => { throw { code: 'MOBILE_INTERNAL', error: '动作没接好' }; };
  const confirm = typeof options.confirm === 'function' ? options.confirm : confirmDialog;

  const openMap = Object.create(null);
  for (const block of CHARACTER_BLOCKS) openMap[block.key] = block.open === true;
  let memoryTab = 'short';
  let view = null;
  let detail = null;
  let detailNote = '';
  let control = null;
  let controlNote = '';
  let busy = false;
  let runId = 0;
  let open = false;
  // P72-S7 → P77-S10：子页签（'profile' 档案 = 原来的角色信息；'pet' 桌宠 = 手机图运行时/设置；
  // 'state' 状态 = 生命状态卡，原私聊页顶部那张整卡搬到这里）。
  let charTab = 'profile';
  let petPanelEl = null;
  let petTab = null;
  let statePanelEl = null;
  let lifeRootEl = null;
  let lifeCard = null;

  function currentCharacter() {
    const character = view?.character || {};
    return {
      id: textOf(character.id || view?.characterId || ''),
      name: textOf(character.displayName || character.name || 'ta'),
      signature: textOf(character.signature),
      enabled: character.enabled !== false,
      hasAvatar: character.hasAvatar === true,
      avatarUrl: textOf(character.avatarUrl),
    };
  }

  // ── 取数 ──────────────────────────────────────────────────────────────

  async function load({ quiet = false } = {}) {
    const run = runId + 1;
    runId = run;
    open = true;
    const id = currentCharacter().id;
    detail = null;
    detailNote = '';
    control = null;
    controlNote = '';
    if (quiet !== true) render();
    if (!id) {
      detailNote = '还没选角色';
      controlNote = '还没选角色';
      render();
      return;
    }
    const [detailResult, controlResult] = await Promise.all([
      onAction('profile.detail', { characterId: id }).then(
        (payload) => ({ ok: true, payload }),
        (error) => ({ ok: false, error }),
      ),
      onAction('control.status', {}).then(
        (payload) => ({ ok: true, payload }),
        (error) => ({ ok: false, error }),
      ),
    ]);
    if (runId !== run || !open) return;
    if (detailResult.ok) {
      detail = detailResult.payload && typeof detailResult.payload === 'object' ? detailResult.payload : null;
      // 旧宿主：没有 profile.detail → MOBILE_ACTION_UNKNOWN；页面只提示、不报错。
      detailNote = detail ? '' : '电脑端还没更新，重启后可用';
    } else {
      const info = errorTextOf(detailResult.error);
      detailNote = info.code === 'MOBILE_ACTION_UNKNOWN'
        ? '电脑端还没更新，重启后可用'
        : `角色页没读出来：${info.text}`;
    }
    if (controlResult.ok && controlResult.payload?.subsystems && typeof controlResult.payload.subsystems === 'object') {
      control = controlResult.payload;
      controlNote = '';
    } else {
      control = null;
      controlNote = controlResult.ok ? '开关状态没读出来' : errorTextOf(controlResult.error).text;
    }
    render();
  }

  // ── 渲染 ──────────────────────────────────────────────────────────────

  function hero() {
    const character = currentCharacter();
    const card = el('section', { className: 'card char-hero' });
    const top = el('div', { className: 'char-hero-top' });
    const avatarBox = el('div', { className: 'char-avatar', attrs: { id: 'char-avatar' } });
    avatarBox.append(avatar({
      name: character.name,
      url: character.avatarUrl,
      size: 'lg',
      className: 'char-avatar-img',
    }));
    const body = el('div', { className: 'char-hero-body' });
    body.append(el('h2', { className: 'char-name', text: character.name, attrs: { id: 'char-name' } }));
    body.append(el('p', {
      className: `char-signature${character.signature ? '' : ' is-empty'}`,
      text: character.signature || '还没有写签名',
      attrs: { id: 'char-signature' },
    }));
    const status = profileStatusText({ connection: view?.connection, character: { enabled: character.enabled } });
    body.append(el('p', { className: `char-status is-${status.kind}`, text: status.text, attrs: { id: 'char-status' } }));
    body.append(el('p', {
      className: 'char-last',
      text: `上次说话：${lastSpokeText(view?.lastSpokeAt)}`,
      attrs: { id: 'char-last' },
    }));
    top.append(avatarBox, body);
    card.append(top);

    // 五个小开关：头像下一行（等宽一行，360 宽也放得下）。
    const switches = el('div', {
      className: 'char-switches',
      attrs: { id: 'char-switches', role: 'group', 'aria-label': '五个开关' },
    });
    for (const sub of SUBSYSTEM_SWITCHES) {
      const state = control?.subsystems?.[sub.id];
      const on = state?.enabled === true;
      const disabled = !control || busy;
      const button = el('button', {
        className: `char-switch${on ? ' is-on' : ''}`,
        attrs: {
          type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false',
          'data-subsystem': sub.id, 'aria-label': `${sub.name}：${on ? '开' : '关'}`,
        },
      });
      if (disabled) button.disabled = true;
      button.append(el('span', { className: 'char-switch-name', text: sub.name }));
      button.append(el('span', { className: 'char-switch-state', text: on ? '开' : '关' }));
      button.addEventListener('click', () => { void toggleSubsystem(sub, on); });
      switches.append(button);
    }
    card.append(switches);
    card.append(el('p', {
      className: `card-note char-switch-note${controlNote ? ' is-warn' : ''}`,
      text: controlNote || (control ? '开关只动五子系统；危险动作仍要再确认。' : '开关状态要等电脑回；现在只能看。'),
      attrs: { id: 'char-switch-note' },
    }));
    return card;
  }

  function block(key, title, summary, children, { open: openNow = openMap[key] === true, empty = '' } = {}) {
    const childrenOut = [];
    if (empty) childrenOut.push(emptyState({ title: empty, note: '等 ta 在电脑上动过之后，这里就会有了。' }));
    for (const child of children) if (child) childrenOut.push(child);
    const node = collapsible({ title, summary, open: openNow, children: childrenOut });
    node.setAttribute('data-char-block', key);
    node.classList.add('char-block');
    const head = node.querySelector('.cmp-collapse-head');
    if (head) {
      head.setAttribute('data-char-toggle', key);
      head.addEventListener('click', () => { openMap[key] = !openMap[key]; });
    }
    return node;
  }

  /**
   * 情绪/情感行：跟电脑端 `qbw-meter-head` 一样的两行结构。
   * 第 1 行 `label … value band`，第 2 行进度条。
   *   · 情绪 0–1000 单向：宽 = value/1000，颜色 --m-accent；
   *   · 情感 −10~+10 双向：0 在中间，负向从中心往左（--m-err 系）、正向往右（--m-ok 系）；
   *     0 时不填充，但留中心刻度线。
   * 数值口径不自己算：value/band 全部沿用后端，没 band 就留空。
   * @param {object[]} list 后端给的情绪/情感数组
   * @param {'emotion'|'feeling'} kind
   */
  function moodRows(list, kind) {
    const feeling = kind === 'feeling';
    const min = feeling ? -10 : 0;
    const max = feeling ? 10 : 1000;
    const rows = [];
    for (const item of Array.isArray(list) ? list : []) {
      const label = String(item.label ?? '');
      const bandText = String(item.band ?? '');
      const row = el('div', { className: `char-mood${feeling ? ' is-bipolar' : ''}` });
      const head = el('div', { className: 'char-mood-head' });
      head.append(el('span', { className: 'char-mood-label', text: label }));
      head.append(el('span', { className: 'char-mood-value', text: String(item.value ?? '') }));
      if (bandText) head.append(el('span', { className: 'char-mood-band', text: bandText }));
      row.append(head);

      const raw = Number(item.value);
      const hasValue = item.value !== '' && item.value !== null && item.value !== undefined && Number.isFinite(raw);
      // BE-6（P69-S2）：后端没给数值时不能按 min（情感 −10）画成满格负向红条——
      // 不填充、不染色，也不谎报 aria-valuenow；等后端下一次给了值再画。
      const value = hasValue ? Math.max(min, Math.min(max, raw)) : 0;
      const ratio = (value - min) / (max - min);
      // 单向从 0 起；双向 0 在 50%，负向往左、正向往右（0 时宽 0，只剩中心刻度线）。
      const pct = Math.max(0, Math.min(100, ratio * 100));
      const fillLeft = hasValue ? (feeling ? Math.min(50, pct) : 0) : 0;
      const fillWidth = hasValue ? (feeling ? Math.abs(pct - 50) : pct) : 0;
      const tone = hasValue && feeling ? (value > 0 ? ' is-ok' : value < 0 ? ' is-bad' : '') : '';
      const meter = el('div', {
        className: `char-mood-meter${feeling ? ' is-bipolar' : ''}${tone}`,
        attrs: {
          role: 'progressbar',
          'aria-label': label,
          'aria-valuemin': String(min),
          'aria-valuemax': String(max),
          ...(hasValue ? { 'aria-valuenow': String(raw) } : {}),
        },
      });
      const fill = el('i', { className: 'char-mood-fill' });
      setCssVar(fill, '--m-meter-left', `${Number(fillLeft.toFixed(2))}%`);
      setCssVar(fill, '--m-meter-width', `${Number(fillWidth.toFixed(2))}%`);
      meter.append(fill);
      if (feeling) meter.append(el('span', { className: 'char-mood-zero', attrs: { 'aria-hidden': 'true' } }));
      row.append(meter);
      rows.push(row);
    }
    return rows;
  }

  function emotionsBlock() {
    const base = Array.isArray(detail?.inner?.emotions?.base) ? detail.inner.emotions.base : [];
    const custom = Array.isArray(detail?.inner?.emotions?.custom) ? detail.inner.emotions.custom : [];
    const list = [...base, ...custom];
    return block('emotions', '情绪', base.length ? `基础 ${base.length}${custom.length ? ` + 自定义 ${custom.length}` : ''}` : '', moodRows(list, 'emotion'), {
      empty: list.length ? '' : 'ta 还没把情绪记下来',
    });
  }

  function feelingsBlock() {
    const base = Array.isArray(detail?.inner?.feelings?.base) ? detail.inner.feelings.base : [];
    const custom = Array.isArray(detail?.inner?.feelings?.custom) ? detail.inner.feelings.custom : [];
    const list = [...base, ...custom];
    return block('feelings', '情感', base.length ? `基础 ${base.length}${custom.length ? ` + 自定义 ${custom.length}` : ''}` : '', moodRows(list, 'feeling'), {
      empty: list.length ? '' : 'ta 还没把情感记下来',
    });
  }

  function cardBlock() {
    const groups = Array.isArray(detail?.card?.groups) ? detail.card.groups : [];
    const children = [];
    for (const group of groups) {
      const fields = [];
      for (const field of Array.isArray(group.fields) ? group.fields : []) {
        const row = el('div', { className: 'char-field' });
        row.append(el('span', { className: 'char-field-label', text: String(field.label ?? '') }));
        row.append(el('span', { className: 'char-field-value', text: String(field.value ?? '') }));
        if (field.injected === false) {
          row.append(el('span', { className: 'char-secret', text: '不注入' }));
        }
        fields.push(row);
      }
      const sub = collapsible({
        title: String(group.label ?? group.key ?? '维度'),
        summary: `已填 ${Number(group.filled) || 0}/${Number(group.total) || 0}`,
        open: false,
        children: fields.length
          ? fields
          : [emptyState({ title: 'ta 还没填这一维', note: '在电脑端「角色卡」里填的内容会出现在这里。' })],
      });
      sub.setAttribute('data-char-group', String(group.key ?? ''));
      sub.classList.add('char-dim');
      children.push(sub);
    }
    return block('card', '六维', groups.length ? '际 · 形 · 喜 · 识 · 业 · 神' : '', children, {
      empty: groups.length ? '' : 'ta 还没填角色卡',
    });
  }

  function plansBlock() {
    const items = Array.isArray(detail?.inner?.plans?.items) ? detail.inner.plans.items : [];
    const rows = items.map((item) => {
      const row = el('div', { className: 'char-plan' });
      const head = el('div', { className: 'char-plan-head' });
      head.append(el('span', { className: 'char-plan-layer', text: String(item.layerLabel ?? '') }));
      head.append(el('span', { className: 'char-plan-meta', text: `重要度 ${Number(item.importance) || 0}${item.locked ? ' · 已锁定' : ''}` }));
      row.append(head);
      row.append(el('span', { className: 'char-plan-text', text: String(item.text ?? '') }));
      return row;
    });
    const active = Number(detail?.inner?.plans?.active) || 0;
    return block('plans', '规划', active ? `进行中 ${active}` : '', rows, {
      empty: items.length ? '' : 'ta 还没写下规划',
    });
  }

  function thoughtsBlock() {
    const pinned = Array.isArray(detail?.inner?.thoughts?.pinned) ? detail.inner.thoughts.pinned : [];
    const rows = pinned.map((item) => {
      const row = el('div', { className: 'char-thought' });
      row.append(el('span', { className: 'char-thought-text', text: String(item.text ?? '') }));
      row.append(el('span', { className: 'char-thought-at', text: lastSpokeText(item.at) }));
      return row;
    });
    const counts = detail?.inner?.thoughts;
    const summary = counts ? `置顶 ${Number(counts.pinnedCount) || 0} · 流水 ${Number(counts.streamCount) || 0}` : '';
    return block('thoughts', '心念', summary, rows, {
      empty: pinned.length ? '' : 'ta 还没记下心念',
    });
  }

  function skillsBlock() {
    const skills = Array.isArray(detail?.skills) ? detail.skills : [];
    const rows = skills.map((item) => {
      const row = el('div', { className: 'char-skill' });
      const head = el('div', { className: 'char-skill-head' });
      head.append(el('span', { className: 'char-skill-name', text: String(item.name ?? '') }));
      head.append(el('span', {
        className: `char-skill-state${item.enabled ? ' is-on' : ''}`,
        text: item.enabled ? '启用' : '停用',
      }));
      row.append(head);
      const meta = [LEVEL_TEXT[Number(item.level) || 0], ...(Array.isArray(item.tags) ? item.tags : [])].filter(Boolean);
      if (meta.length) row.append(el('span', { className: 'char-skill-tags', text: meta.join(' · ') }));
      if (item.summary) row.append(el('span', { className: 'char-skill-summary', text: String(item.summary) }));
      return row;
    });
    return block('skills', '技巧', skills.length ? `${skills.length} 条` : '', rows, {
      empty: skills.length ? '' : 'ta 还没学会技巧',
    });
  }

  function memoryRows() {
    const counts = detail?.memory?.counts || {};
    const countsText = `短时 ${Number(counts.short) || 0} · 长时 ${Number(counts.long) || 0} · 关键 ${Number(counts.critical) || 0}`;
    const tabs = segmented({
      label: '记忆分类',
      value: memoryTab,
      items: MEMORY_TABS.map((tab) => ({
        value: tab.value,
        label: `${tab.label} ${Number(counts[tab.value]) || 0}`,
      })),
      onPick: (value) => { memoryTab = value; render(); },
    });
    tabs.setAttribute('id', 'char-memory-tabs');
    const rows = [];
    if (memoryTab === 'long') {
      for (const item of Array.isArray(detail?.memory?.long) ? detail.memory.long : []) {
        rows.push(memoryRow(String(item.at ?? ''), String(item.title ?? ''), String(item.summary ?? '')));
      }
    } else if (memoryTab === 'critical') {
      for (const item of Array.isArray(detail?.memory?.critical) ? detail.memory.critical : []) {
        rows.push(memoryRow('', String(item.category ?? ''), String(item.summary ?? ''), String(item.title ?? '')));
      }
    } else {
      for (const item of Array.isArray(detail?.memory?.short) ? detail.memory.short : []) {
        rows.push(memoryRow(String(item.at ?? ''), String(item.speaker ?? ''), String(item.summary ?? '')));
      }
    }
    return {
      countsText,
      node: el('div', {
        className: 'char-memory',
        attrs: { id: 'char-memory' },
        children: [tabs, ...(rows.length ? rows : [emptyState({
          title: memoryTab === 'long' ? 'ta 还没留下长时记忆' : memoryTab === 'critical' ? 'ta 还没留下关键记忆' : 'ta 还没记住最近聊过什么',
          note: '记忆由 ta 在主循环/QQ/B站里自己写；手机端只读。',
        })])],
      }),
    };
  }

  function memoryRow(at, who, summary, title = '') {
    const row = el('div', { className: 'char-memory-row' });
    const meta = [who, lastSpokeText(at)].filter(Boolean).join(' · ');
    if (meta) row.append(el('span', { className: 'char-memory-meta', text: meta }));
    if (title) row.append(el('span', { className: 'char-memory-title', text: title }));
    row.append(el('span', { className: 'char-memory-summary', text: summary }));
    return row;
  }

  function memoryBlock() {
    const memory = memoryRows();
    return block('memory', '记忆', memory.countsText, [memory.node], {
      empty: Array.isArray(detail?.memory?.short) || Array.isArray(detail?.memory?.long) ? '' : 'ta 还没记住什么',
    });
  }

  function render() {
    const active = open && Boolean(view);
    clear(root);
    const page = el('section', {
      className: 'character-page',
      attrs: { id: 'character-page', 'aria-label': '角色页' },
    });
    root.append(page);
    page.append(hero());
    // P72-S7 → P77-S10：同层级子页签（档案 / 桌宠 / 状态），三等分。
    const tabs = el('div', { className: 'seg char-tabs', attrs: { id: 'char-tabs', role: 'tablist', 'aria-label': '角色页内容' } });
    for (const tab of CHARACTER_TABS) {
      const on = charTab === tab.value;
      const button = el('button', {
        className: `seg-btn${on ? ' on' : ''}`, text: tab.label,
        attrs: {
          type: 'button', role: 'tab', 'data-char-tab': tab.value,
          'aria-selected': on ? 'true' : 'false', 'aria-controls': tab.panel,
          id: tab.tabId,
        },
      });
      button.addEventListener('click', () => { openTab(tab.value); });
      tabs.append(button);
    }
    page.append(tabs);
    if (detailNote) {
      page.append(el('p', {
        className: 'card-note char-detail-note is-warn',
        text: detailNote,
        attrs: { id: 'char-detail-note' },
      }));
    }
    if (charTab === 'pet') {
      ensurePetTab();
      if (lifeCard) lifeCard.setVisible(false);
      petPanelEl.setAttribute('role', 'tabpanel');
      petPanelEl.setAttribute('aria-labelledby', 'char-tab-pet');
      page.append(petPanelEl);
      petTab.setVisible(true);
      page.append(el('p', {
        className: 'page-foot',
        text: '桌宠页：电脑在线时跟着电脑走；电脑不在时用手机已缓存的素材自己动，标「手机本地」，不写记忆/情绪、不排队命令。',
      }));
    } else if (charTab === 'state') {
      if (petTab) petTab.setVisible(false);
      ensureLifeCard();
      statePanelEl.setAttribute('role', 'tabpanel');
      statePanelEl.setAttribute('aria-labelledby', 'char-tab-state');
      page.append(statePanelEl);
      // 隐藏期间计时器/轮询都停了；切回来重启计时器并立刻向网关要一次当前角色的真数据。
      lifeCard.setVisible(true);
      page.append(el('p', {
        className: 'page-foot',
        text: '状态页只显示当前角色的生命状态（睡/醒、闹铃、唤醒）；离线或读不到时只提示，不影响其它页签。',
      }));
    } else {
      if (petTab) petTab.setVisible(false);
      if (lifeCard) lifeCard.setVisible(false);
      const profilePanel = el('div', { className: 'char-profile-panel', attrs: { id: 'char-profile-panel', role: 'tabpanel', 'aria-labelledby': 'char-tab-profile' } });
      const blocks = el('div', { className: 'char-blocks' });
      blocks.append(emotionsBlock());
      blocks.append(feelingsBlock());
      blocks.append(cardBlock());
      blocks.append(plansBlock());
      blocks.append(thoughtsBlock());
      blocks.append(skillsBlock());
      blocks.append(memoryBlock());
      profilePanel.append(blocks);
      page.append(profilePanel);
      page.append(el('p', {
        className: 'page-foot',
        text: '角色页只读：数值只由角色更新；手机只改五个开关，开关照样要再确认。',
      }));
    }
    if (!active) page.setAttribute('aria-busy', 'true');
  }

  /** P72-S7：懒建桌宠子页签（控制器负责轮询/播放/本地引擎；切走/关闭时停）。 */
  function ensurePetTab() {
    if (!petPanelEl) {
      petPanelEl = el('div', { className: 'char-pet-panel', attrs: { id: 'char-pet-panel' } });
    }
    if (!petTab) {
      const petOptions = options.pet && typeof options.pet === 'object' ? options.pet : {};
      petTab = createCharacterPetTab({
        root: petPanelEl,
        getCharacterName: () => currentCharacter().name,
        ...petOptions,
      });
    }
    return petTab;
  }

  /** P77-S10：懒建且只建一次「状态」子页签（lifeCard 唯一实例；root 留在 statePanelEl 里随切页签摘挂）。 */
  function ensureLifeCard() {
    if (!statePanelEl) {
      statePanelEl = el('div', { className: 'char-state-panel', attrs: { id: 'char-state-panel' } });
      lifeRootEl = el('section', {
        className: 'life-card',
        attrs: { id: 'char-life-card', 'aria-label': 'ta 的状态（睡眠、闹铃、立刻唤醒）' },
      });
      statePanelEl.append(lifeRootEl);
    }
    if (!lifeCard) {
      const lifeOptions = options.life && typeof options.life === 'object' ? options.life : {};
      lifeCard = createLifeCard({
        root: lifeRootEl,
        ...lifeOptions,
        // 生命状态按当前运行身份/角色取：每次请求都从当前角色页目标取 id，切角色不串数据。
        getCharacterId: () => currentCharacter().id,
      });
      // 截图/调试用只读入口（与 __genzaiChat / __genzaiCharacter 同口径）。
      try { window.__genzaiLife = lifeCard; } catch {}
    }
    return lifeCard;
  }

  /** 停表并扔掉 lifeCard + 它的面板（离开角色页/切角色时调用；下次进来重建一个全新实例）。 */
  function teardownLifeCard() {
    try { lifeCard?.destroy(); } catch {}
    lifeCard = null;
    if (statePanelEl && statePanelEl.parentNode) statePanelEl.parentNode.removeChild(statePanelEl);
    statePanelEl = null;
    lifeRootEl = null;
    try { if (window.__genzaiLife) window.__genzaiLife = null; } catch {}
  }

  // ── 五个开关（复用 control.status / subsystems.apply）────────────────────

  async function toggleSubsystem(sub, currentlyOn) {
    if (busy) return;
    if (!control) { toast('开关状态还没读到电脑', 'error'); return; }
    const next = !currentlyOn;
    const strong = sub.id === 'main' && currentlyOn && !next;
    const confirmed = await confirm({
      title: strong ? '关闭主循环？' : `${next ? '打开' : '关闭'}「${sub.name}」？`,
      body: strong
        ? '主循环关掉后，ta 就不再思考；QQ/B站/工作/画画都不能单独开。手机和电脑控制台也会显示「ta 不在」。'
        : `${sub.name}${next ? '会启动' : '会停止'}。这次改动会立即写进电脑配置。`,
      confirmText: strong ? '关闭主循环' : (next ? '打开' : '关闭'),
      danger: strong || next === false,
      strong,
      note: strong ? '强确认：服务端会校验 STOP_MAIN。' : '',
    });
    if (!confirmed) return;
    busy = true;
    setSwitchNote(`正在${next ? '打开' : '关闭'}…`);
    try {
      const reply = await onAction('subsystems.apply', {
        switches: { [sub.id]: next },
        confirm: strong ? 'STOP_MAIN' : true,
      });
      const switches = reply && typeof reply === 'object' && reply.switches && typeof reply.switches === 'object'
        ? reply.switches : null;
      if (switches) {
        for (const item of SUBSYSTEM_SWITCHES) {
          if (Object.prototype.hasOwnProperty.call(switches, item.id)) {
            control.subsystems[item.id] = { enabled: switches[item.id] === true, mode: switches[item.id] === true ? 'always' : 'off' };
          }
        }
      } else {
        control.subsystems[sub.id] = { enabled: next, mode: next ? 'always' : 'off' };
      }
      const changed = Array.isArray(reply?.changed) ? reply.changed : [];
      busy = false;
      controlNote = '';
      render();
      toast(changed.length ? `已更新：${changed.join(' / ')}` : `${next ? '已打开' : '已关闭'}「${sub.name}」`, 'ok');
    } catch (error) {
      busy = false;
      const info = errorTextOf(error);
      controlNote = `操作失败：${info.text}`;
      render();
      toast(info.message, 'error');
    }
  }

  function setSwitchNote(text) {
    const node = $('#char-switch-note', root);
    if (node) node.textContent = String(text || '');
  }

  // ── 公开入口 ──────────────────────────────────────────────────────────

  /** 打开角色页：先用传入的资料垫底渲染，再拉 profile.detail + control.status。 */
  function openPage(target = {}) {
    // 同一页面实例再开另一个角色：上一份生命状态连同计时器一起作废，避免旧角色数据/后台轮询残留。
    teardownLifeCard();
    charTab = 'profile';
    view = {
      character: {
        id: textOf(target.characterId || target.id),
        name: textOf(target.displayName || target.name || 'ta'),
        displayName: textOf(target.displayName || target.name || 'ta'),
        signature: textOf(target.signature),
        hasAvatar: target.hasAvatar === true,
        avatarUrl: textOf(target.avatarUrl),
        enabled: target.enabled !== false,
      },
      connection: textOf(target.connection || 'boot'),
      lastSpokeAt: textOf(target.lastSpokeAt),
    };
    return load();
  }

  function close() {
    open = false;
    runId += 1;
    view = null;
    detail = null;
    control = null;
    try { petTab?.setVisible(false); petTab?.destroy(); } catch {}
    petTab = null;
    if (petPanelEl && petPanelEl.parentNode) petPanelEl.parentNode.removeChild(petPanelEl);
    petPanelEl = null;
    teardownLifeCard();
    charTab = 'profile';
    clear(root);
  }

  /** 切换子页签：'profile'（档案）| 'pet'（桌宠）| 'state'（状态）。截图/测试与页签按钮共用。 */
  function openTab(tab = 'profile') {
    const next = tab === 'pet' ? 'pet' : tab === 'state' ? 'state' : 'profile';
    if (next === charTab) { if (next === 'pet' && petTab) petTab.setVisible(true); return next; }
    charTab = next;
    render();
    return charTab;
  }

  return {
    open: openPage,
    reload: () => (open ? load({ quiet: true }) : Promise.resolve()),
    close,
    render,
    isOpen: () => open,
    view: () => (open ? view : null),
    data: () => detail,
    control: () => control,
    memoryTab: () => memoryTab,
    activeTab: () => charTab,
    openTab,
    pet: () => petTab,
    life: () => lifeCard,
    /** 截图/调试用：一次设定展开状态（只动 DOM，不发请求）。 */
    setOpenMap: (map = {}) => {
      for (const key of Object.keys(openMap)) openMap[key] = map[key] === true;
      render();
    },
    openBlock: (key) => { openMap[String(key)] = true; render(); },
    closeBlock: (key) => { openMap[String(key)] = false; render(); },
    setConnection: (connection) => { if (view) { view.connection = String(connection || 'boot'); render(); } },
  };
}
