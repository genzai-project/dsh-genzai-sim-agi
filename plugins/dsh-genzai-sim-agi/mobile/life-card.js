/**
 * @file mobile/life-card.js
 * @role P74-S8 R28 → P77-S10：手机「ta 的房间」角色页「状态」子页签里的生命状态卡（仅配对主人设备，经加密信封 life.* 动作）：
 *       醒/睡、剩余睡眠倒计时（每秒）、闹铃数/下次、立刻唤醒/叫一下；闹铃列表 + 新增/改/取消简易表单。
 *       不再挂在私聊页顶部；随「状态」页签显隐启停计时器（setVisible），request 带当前角色 characterId。
 * @exports createLifeCard
 * @note 不阻塞聊天；离线/请求失败只显示可读提示并暂停重试，不弹错误风暴。所有动作走注入的 request（app.js 加密信封）。
 */
import { clear, el, toast } from './ui.js';

function pendingAlarmsOf(life) {
  const list = Array.isArray(life?.alarms) ? life.alarms : [];
  return list.filter((a) => a && a.status !== 'cancelled' && a.status !== 'fired' && a.enabled !== false);
}

function nextAlarmAtOf(life, now) {
  const given = Number(life?.nextAlarmAt);
  if (given > now) return given;
  let best = 0;
  for (const alarm of pendingAlarmsOf(life)) {
    let at = 0;
    if (alarm.kind === 'once') at = Number(alarm.at) || 0;
    else if (alarm.kind === 'daily') {
      const day = new Date(now);
      day.setHours(Number(alarm.hour) || 0, Number(alarm.minute) || 0, 0, 0);
      at = day.getTime();
      if (at <= now) at += 24 * 60 * 60 * 1000;
    }
    if (at > now && (!best || at < best)) best = at;
  }
  return best;
}

function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function clockText(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '—';
  try { return new Date(Number(ms)).toLocaleString('zh-CN', { hour12: false }); } catch { return '—'; }
}

function alarmTimeText(alarm) {
  if (!alarm) return '—';
  if (alarm.kind === 'once') return clockText(alarm.at);
  return `每天 ${String(Number(alarm.hour) || 0).padStart(2, '0')}:${String(Number(alarm.minute) || 0).padStart(2, '0')}`;
}

function pad2(n) { return String(n).padStart(2, '0'); }

/**
 * @param {{root:HTMLElement, request:Function, isReady?:()=>boolean, getCharacterId?:()=>string, toast?:Function, pollMs?:number}} options
 */
export function createLifeCard(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createLifeCard 需要 root');
  const request = typeof options.request === 'function' ? options.request : async () => ({ ok: true });
  const isReady = typeof options.isReady === 'function' ? options.isReady : () => true;
  const getCharacterId = typeof options.getCharacterId === 'function' ? options.getCharacterId : () => '';
  const notify = typeof options.toast === 'function' ? options.toast : toast;
  const pollMs = Math.max(2000, Number(options.pollMs) || 8000);

  let life = null;
  let err = null;
  let busy = '';
  let loaded = false;
  let alarmOpen = false;
  let editingId = '';
  let kind = 'once';
  let atLocal = '';
  let dailyTime = '08:00';
  let label = '';
  let formErr = '';
  let ticking = null;
  let polling = null;
  let countNode = null;
  let alarmNode = null;
  let destroyed = false;
  let visible = options.visible !== false;

  const sleeping = () => Boolean(life) && life.state === 'sleeping';
  const errorText = (e) => `${e?.code ? `${e.code} · ` : ''}${e?.error || e?.message || '没做成'}${e?.hint ? `（${e.hint}）` : ''}`;
  /** 生命状态属于当前运行身份：每个 life.* 动作都带当前角色 id（由角色页从当前目标取）。 */
  function withCharacter(payload) {
    const id = String(getCharacterId() || '').trim();
    return id && payload && typeof payload === 'object' ? { ...payload, characterId: id } : payload;
  }

  function startTimers() {
    stopTimers();
    if (destroyed || !visible) return;
    ticking = setInterval(() => { if (!destroyed) updateLive(); }, 1000);
    polling = setInterval(() => {
      if (destroyed || !visible) return;
      try { if (document.hidden) return; } catch {}
      void load(true);
    }, pollMs);
    ticking.unref?.();
    polling.unref?.();
  }
  function stopTimers() {
    if (ticking) clearInterval(ticking);
    if (polling) clearInterval(polling);
    ticking = null;
    polling = null;
  }

  function updateLive() {
    if (!countNode && !alarmNode) return;
    const now = Date.now();
    if (sleeping()) {
      const nextAt = nextAlarmAtOf(life, now);
      if (countNode) countNode.textContent = nextAt ? `正在睡 · 还有 ${formatRemaining(nextAt - now)}` : '正在睡 · 无闹铃，等你叫醒';
      if (alarmNode) alarmNode.textContent = nextAt ? `下次 ${clockText(nextAt)}${life?.nextAlarmLabel ? `（${life.nextAlarmLabel}）` : ''}` : '没有下一次闹铃';
    }
  }

  async function run(key, payload, okText) {
    if (busy) return null;
    busy = key;
    try {
      const r = await request(withCharacter(payload));
      busy = '';
      if (r && r.ok === false) {
        const e = { code: r.code || '', error: r.error || '没做成', hint: r.hint || '' };
        formErr = errorText(e);
        notify?.(`✗ ${formErr}`, 'error');
        return null;
      }
      if (okText) notify?.(okText, 'ok');
      await load(true);
      return r || { ok: true };
    } catch (e) {
      busy = '';
      formErr = errorText(e);
      notify?.(`✗ ${formErr}`, 'error');
      return null;
    } finally {
      busy = '';
    }
  }

  async function load(quiet = false) {
    if (destroyed || !visible) return;
    if (!isReady()) {
      err = null; loaded = true; life = null;
      render();
      return;
    }
    try {
      const payload = await request(withCharacter({ action: 'life.status' }));
      if (destroyed) return;
      const body = payload && payload.life && payload.state == null ? { ...payload, ...payload.life } : payload;
      if (body && body.ok !== false && (body.state || body.sleeping != null)) {
        life = body; err = null;
      } else {
        err = { code: body?.code || '', error: body?.error || '生命状态读不到', hint: body?.hint || '' };
      }
    } catch (e) {
      if (destroyed) return;
      if (!quiet) err = { code: e?.code || '', error: e?.message || '生命状态读不到', hint: e?.hint || '' };
      else if (!life) err = { code: e?.code || '', error: e?.message || '生命状态读不到', hint: e?.hint || '' };
    }
    loaded = true;
    // 闹铃表单正在输入时不因后台轮询重建 DOM（保住焦点和草稿）；操作后的刷新会显式 render。
    if (alarmOpen && typeof document !== 'undefined' && root.contains?.(document.activeElement)) return;
    render();
  }

  function resetForm() {
    editingId = ''; kind = 'once'; atLocal = ''; dailyTime = '08:00'; label = ''; formErr = '';
  }

  function startEdit(alarm) {
    editingId = String(alarm.id || '');
    kind = alarm.kind === 'daily' ? 'daily' : 'once';
    if (alarm.kind === 'once' && Number(alarm.at) > 0) {
      const d = new Date(Number(alarm.at));
      atLocal = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    } else atLocal = '';
    dailyTime = `${pad2(Number(alarm.hour) || 0)}:${pad2(Number(alarm.minute) || 0)}`;
    label = String(alarm.label || '');
    formErr = '';
    alarmOpen = true;
  }

  async function saveAlarm() {
    let schedule = null;
    if (kind === 'once') {
      const ms = new Date(atLocal).getTime();
      if (!Number.isFinite(ms) || ms <= Date.now()) { formErr = '一次性闹铃要选一个未来的时间'; render(); return; }
      schedule = { kind: 'once', at: ms, label: String(label || '').trim() };
    } else {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(dailyTime || '').trim());
      const hour = m ? Number(m[1]) : NaN;
      const minute = m ? Number(m[2]) : NaN;
      if (!m || hour > 23 || minute > 59) { formErr = '每日闹铃时间格式是 HH:MM'; render(); return; }
      schedule = { kind: 'daily', hour, minute, label: String(label || '').trim() };
    }
    formErr = '';
    const r = editingId
      ? await run('update', { action: 'life.alarmUpdate', alarmId: editingId, patch: schedule }, '✓ 闹铃已更新')
      : await run('add', { action: 'life.alarmAdd', alarm: schedule }, '✓ 闹铃已添加');
    if (r) resetForm();
    render();
  }

  async function cancelAlarm(alarm) {
    const r = await run('cancel', { action: 'life.alarmCancel', alarmId: String(alarm.id || '') }, '✓ 闹铃已取消');
    if (r && editingId === String(alarm.id || '')) resetForm();
    render();
  }

  async function wake() {
    const wasSleeping = sleeping();
    const r = await run('wake', { action: 'life.wakeNow' }, wasSleeping ? '✓ 已叫醒 ta（同一会话继续）' : '✓ 已叫一下 ta');
    if (r) formErr = '';
  }

  function button(text, onClick, { primary = false, danger = false, disabled = false, id = '' } = {}) {
    const node = el('button', {
      className: `life-btn${primary ? ' is-primary' : ''}${danger ? ' is-danger' : ''}`,
      text, attrs: { type: 'button', ...(id ? { id } : {}), ...(disabled ? { disabled: true } : {}) },
    });
    node.addEventListener('click', () => { if (!disabled) void onClick(); });
    return node;
  }

  function render() {
    if (destroyed) return;
    clear(root);
    countNode = null; alarmNode = null;
    root.className = `life-card${sleeping() ? ' is-sleeping' : (life ? ' is-awake' : '')}`;
    const head = el('div', { className: 'life-card-main' });
    if (!loaded) {
      head.append(el('span', { className: 'life-badge', text: '…' }), el('span', { className: 'life-text', text: '正在读取 ta 的状态…' }));
      root.append(head);
      return;
    }
    if (!isReady() || (!life && err)) {
      head.append(el('span', { className: 'life-badge', text: '离线' }),
        el('span', { className: 'life-text', text: life ? '暂时读不到 ta 的状态，不影响聊天' : '连上电脑后显示 ta 的状态；不影响聊天' }));
      if (isReady()) head.append(button('重试', () => load(false), { id: 'life-retry' }));
      root.append(head);
      return;
    }
    const alarmCount = pendingAlarmsOf(life).length;
    const nextAt = nextAlarmAtOf(life, Date.now());
    head.append(el('span', { className: 'life-badge', text: sleeping() ? '正在睡' : '醒着' }));
    countNode = el('span', { className: 'life-text', attrs: { id: 'life-count' } });
    countNode.textContent = sleeping()
      ? (nextAt ? `正在睡 · 还有 ${formatRemaining(nextAt - Date.now())}` : '正在睡 · 无闹铃，等你叫醒')
      : '醒着 · 可以找 ta 聊天';
    head.append(countNode);
    const actions = el('span', { className: 'life-actions' });
    actions.append(
      button(busy === 'wake' ? '叫 ta 中…' : (sleeping() ? '立刻唤醒' : '叫一下'), wake, { primary: sleeping(), disabled: Boolean(busy), id: 'life-wake' }),
      button(`闹铃 ${alarmCount} ${alarmOpen ? '▴' : '▾'}`, async () => { alarmOpen = !alarmOpen; render(); }, { id: 'life-alarms-toggle' }),
      button('↻', () => load(false), { disabled: Boolean(busy), id: 'life-refresh' }),
    );
    root.append(head, actions);
    alarmNode = el('div', { className: 'life-sub', attrs: { id: 'life-alarm-next' } });
    alarmNode.textContent = nextAt ? `下次 ${clockText(nextAt)}${life?.nextAlarmLabel ? `（${life.nextAlarmLabel}）` : ''}` : '没有下一次闹铃';
    root.append(alarmNode);
    if (err) root.append(el('div', { className: 'life-err', text: `状态没刷新：${errorText(err)}`, attrs: { role: 'status' } }));
    if (!alarmOpen) return;

    const box = el('div', { className: 'life-alarm-box' });
    const pending = pendingAlarmsOf(life);
    const list = el('div', { className: 'life-alarm-list' });
    if (!pending.length) list.append(el('div', { className: 'life-muted', text: '还没有闹铃。' }));
    for (const alarm of pending) {
      const row = el('div', { className: 'life-alarm-row', attrs: { 'data-alarm-id': String(alarm.id || '') } });
      row.append(el('span', { className: 'life-alarm-time', text: alarmTimeText(alarm) }));
      row.append(el('span', { className: 'life-alarm-label', text: `${alarm.kind === 'daily' ? '每日' : '一次'}${alarm.label ? ` · ${alarm.label}` : ''}` }));
      const acts = el('span', { className: 'life-actions' });
      acts.append(
        button('改', async () => { startEdit(alarm); render(); }, { disabled: Boolean(busy) }),
        button('取消', () => cancelAlarm(alarm), { disabled: Boolean(busy) }),
      );
      row.append(acts);
      list.append(row);
    }
    box.append(list);

    const form = el('div', { className: 'life-form', attrs: { 'data-life-alarm-form': '1' } });
    form.append(el('div', { className: 'life-form-title', text: editingId ? '改闹铃' : '新增闹铃' }));
    const line = el('div', { className: 'life-form-line' });
    const kindSel = el('select', { className: 'life-input', attrs: { 'aria-label': '闹铃类型' } });
    kindSel.append(el('option', { text: '一次性', attrs: { value: 'once' } }), el('option', { text: '每日', attrs: { value: 'daily' } }));
    kindSel.value = kind;
    kindSel.addEventListener('change', () => { kind = kindSel.value; render(); });
    line.append(kindSel);
    if (kind === 'once') {
      const input = el('input', { className: 'life-input', attrs: { type: 'datetime-local', 'aria-label': '一次性闹铃时间' } });
      input.value = atLocal;
      input.addEventListener('input', () => { atLocal = String(input.value || ''); });
      line.append(input);
    } else {
      const input = el('input', { className: 'life-input', attrs: { type: 'time', 'aria-label': '每日闹铃时间' } });
      input.value = dailyTime;
      input.addEventListener('input', () => { dailyTime = String(input.value || ''); });
      line.append(input);
    }
    form.append(line);
    const line2 = el('div', { className: 'life-form-line' });
    const labelInput = el('input', { className: 'life-input', attrs: { type: 'text', maxlength: '120', placeholder: '备注（可选）', 'aria-label': '闹铃备注' } });
    labelInput.value = label;
    labelInput.addEventListener('input', () => { label = String(labelInput.value || ''); });
    line2.append(labelInput);
    line2.append(button(editingId ? '保存修改' : '添加闹铃', saveAlarm, { primary: true, disabled: Boolean(busy), id: 'life-alarm-save' }));
    if (editingId) line2.append(button('取消编辑', async () => { resetForm(); render(); }));
    form.append(line2);
    if (formErr) form.append(el('div', { className: 'life-err', text: formErr, attrs: { role: 'alert' } }));
    box.append(form);
    root.append(box);
  }

  startTimers();
  void load(false);
  return {
    refresh: () => load(false),
    /** 状态页签显隐：隐藏时停掉每秒倒计时与后台轮询（离开/切走不留定时器）；再显示时重启并立刻拉一次真数据。 */
    setVisible: (on) => {
      const next = on !== false;
      if (destroyed || next === visible) return visible;
      visible = next;
      if (visible) { startTimers(); void load(false); } else stopTimers();
      return visible;
    },
    isVisible: () => visible && !destroyed,
    hasTimers: () => Boolean(ticking || polling),
    getCharacterId: () => String(currentCharacterId() || ''),
    destroy: () => { destroyed = true; stopTimers(); },
    openAlarms: () => { alarmOpen = true; render(); },
    getLife: () => life,
  };

  function currentCharacterId() { return String(getCharacterId() || '').trim(); }
}
