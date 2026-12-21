/**
 * @file mobile/switch.js
 * @role P56-R9 开关页：五子系统开关 + QQ 桥接启停/重启 + 强确认弹层 + 结果/错误回显 + 刷新。
 * @exports createSwitchPage
 * @deps ./ui.js（无框架、无内联 style）
 * @note 写动作只走白名单（control.status / subsystems.apply / bridge.start|stop|restart）；
 *       关主循环 = STOP_MAIN，停桥接 = STOP_BRIDGE，重启桥接 = RESTART_BRIDGE（服务端逐字比较）。
 */

import { $, clear, el, formatClock, toast, confirmDialog } from './ui.js';

const SUBSYSTEMS = Object.freeze([
  { id: 'main', name: '主循环', note: 'ta 的思考线程；关掉后其它子系统不能单独开' },
  { id: 'qq', name: 'QQ', note: 'QQ 私聊/群里和 ta 说话' },
  { id: 'bili', name: 'B站', note: 'B 站动态/评论/观看记录' },
  { id: 'work', name: '工作', note: '派活、写代码、跑任务' },
  { id: 'paint', name: '画画', note: '画图工具与作品' },
]);

const MODE_TEXT = Object.freeze({ always: '常开', ondemand: '按需', off: '关闭' });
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

function flag(value) {
  return value === true;
}

function errorText(error) {
  const code = String(error?.code || 'MOBILE_INTERNAL');
  const message = String(error?.error || CODE_TEXT[code] || '没做成');
  const hint = String(error?.hint || '');
  return { code, message, text: `${message}${hint ? `（${hint}）` : ''} [${code}]` };
}

/**
 * @param {{root:HTMLElement, requestAction:Function, onRefreshMain?:Function}} options
 *   requestAction(payload) 返回解密后的动作响应 `{action:'control', ...}`，失败时 throw `{code,error,hint}`。
 */
export function createSwitchPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createSwitchPage 需要 root');
  const requestAction = typeof options.requestAction === 'function'
    ? options.requestAction : async () => { throw { code: 'MOBILE_INTERNAL', error: '动作没接好' }; };

  const statusNode = $('#switch-status', root);
  const updatedNode = $('#switch-updated', root);
  const listNode = $('#subsystem-list', root);
  const bridgeNode = $('#bridge-card', root);
  const refreshBtn = $('#switch-refresh', root);
  let snapshot = null;
  let loading = false;
  let busy = false;

  function setStatus(text, kind = '') {
    if (!statusNode) return;
    statusNode.textContent = String(text || '');
    statusNode.className = `page-status${kind ? ` is-${kind}` : ''}`;
  }

  function setUpdated(text) {
    if (updatedNode) updatedNode.textContent = String(text || '');
  }

  function markUpdated() {
    setUpdated(`最后更新 ${formatClock(Date.now())}`);
  }

  function subsystemRow(item) {
    const state = snapshot?.subsystems?.[item.id] || { enabled: false, mode: 'off' };
    const on = state.enabled === true;
    const row = el('div', { className: `switch-row${on ? ' is-on' : ''}` });
    const main = el('div', { className: 'switch-main' });
    main.append(el('div', { className: 'switch-name', text: item.name }));
    main.append(el('div', { className: 'switch-note', text: item.note }));
    main.append(el('div', { className: 'switch-state', text: on ? `运行中 · ${MODE_TEXT[state.mode] || '常开'}` : '已关闭' }));
    const button = el('button', {
      className: `switch ${on ? 'on' : ''}`,
      text: on ? '已开' : '已关',
      attrs: { type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': `${item.name}：${on ? '开' : '关'}` },
    });
    button.addEventListener('click', () => toggleSubsystem(item, on));
    row.append(main, button);
    return row;
  }

  function renderSubsystems() {
    if (!listNode) return;
    clear(listNode);
    for (const item of SUBSYSTEMS) listNode.append(subsystemRow(item));
  }

  function bridgeButton(label, className, onClick) {
    const button = el('button', { className: `btn ${className || ''}`.trim(), text: label, attrs: { type: 'button' } });
    button.addEventListener('click', onClick);
    return button;
  }

  function renderBridge() {
    if (!bridgeNode) return;
    clear(bridgeNode);
    const bridge = snapshot?.bridge || { running: false };
    const running = flag(bridge.running);
    const head = el('div', { className: 'card-head' });
    head.append(el('h3', { text: 'QQ 桥接' }));
    head.append(el('span', { className: `dot ${running ? 'is-on' : 'is-off'}`, text: running ? '运行中' : '已停止' }));
    bridgeNode.append(head);
    const detail = running
      ? `端口 ${Number(bridge.port) || '—'}${bridge.dshReady === false ? ' · DSH 未就绪' : ''}`
      : '停掉后 QQ 收发会断，需要时再打开。';
    bridgeNode.append(el('p', { className: 'card-note', text: detail }));
    const actions = el('div', { className: 'card-actions' });
    if (!running) actions.append(bridgeButton('启动', 'btn-primary', () => bridgeAction('bridge.start')));
    if (running) {
      actions.append(bridgeButton('重启', 'btn-ghost', () => bridgeAction('bridge.restart')));
      actions.append(bridgeButton('停止', 'btn-danger', () => bridgeAction('bridge.stop')));
    }
    bridgeNode.append(actions);
    const scheduler = snapshot?.scheduler?.running === true;
    bridgeNode.append(el('p', { className: 'card-note', text: `调度器：${scheduler ? '运行中' : '未运行'}` }));
  }

  function render() {
    renderSubsystems();
    renderBridge();
    const services = snapshot?.services || {};
    const main = services.main || {};
    const parts = [];
    if (main.running) parts.push('ta 正在跑');
    else if (main.starting) parts.push('ta 正在启动');
    else parts.push('ta 不在');
    if (main.waiting) parts.push('等你说话');
    parts.push(`端口 ${Number(snapshot?.bridge?.port) || '—'}`);
    setStatus(parts.join(' · '));
  }

  async function load({ quiet = false } = {}) {
    if (loading) return;
    loading = true;
    root.setAttribute('aria-busy', 'true');
    if (!quiet) { setStatus('正在读取开关状态…'); setUpdated('读取中…'); }
    try {
      const reply = await requestAction({ action: 'control.status' });
      snapshot = reply && typeof reply === 'object' ? reply : {};
      render();
      markUpdated();
    } catch (error) {
      const detail = errorText(error);
      setStatus(`读取失败：${detail.text}`, 'error');
      setUpdated('读取失败');
      if (!quiet) toast('开关状态没读出来', 'error');
    } finally {
      loading = false;
      root.removeAttribute('aria-busy');
    }
  }

  function setBusyAll(value) {
    busy = value;
    if (refreshBtn) refreshBtn.disabled = value;
    for (const button of root.querySelectorAll('button')) {
      if (button === refreshBtn) continue;
      button.disabled = value;
    }
  }

  async function run(payload, label) {
    if (busy) return;
    setBusyAll(true);
    root.setAttribute('aria-busy', 'true');
    setStatus(`正在${label}…`);
    setUpdated('正在执行…');
    try {
      const reply = await requestAction(payload);
      const changed = Array.isArray(reply?.changed) && reply.changed.length
        ? reply.changed.join(' / ') : '';
      const bridge = reply?.bridge || null;
      const changedText = changed ? `已更新：${changed}` : (bridge ? `桥接已${bridge.action || '处理'}` : '操作完成');
      await load({ quiet: true });
      setStatus(changedText, 'ok');
      markUpdated();
      toast(changedText, 'ok');
    } catch (error) {
      const detail = errorText(error);
      await load({ quiet: true });
      setStatus(`操作失败：${detail.text}`, 'error');
      toast(detail.message, 'error');
    } finally {
      setBusyAll(false);
      root.removeAttribute('aria-busy');
    }
  }

  async function toggleSubsystem(item, currentlyOn) {
    if (busy || !snapshot) return;
    const next = !currentlyOn;
    const strong = item.id === 'main' && currentlyOn && next === false;
    const confirmed = await confirmDialog({
      title: strong ? '关闭主循环？' : `${next ? '打开' : '关闭'}「${item.name}」？`,
      body: strong
        ? '主循环关掉后，ta 就不再思考；QQ/B站/工作/画画都不能单独开。手机和电脑控制台也会显示「ta 不在」。'
        : `${item.name}${next ? '会启动' : '会停止'}。这次改动会立即写进电脑配置。`,
      confirmText: strong ? '关闭主循环' : (next ? '打开' : '关闭'),
      danger: strong || next === false,
      strong,
      note: strong ? '强确认：服务端会校验 STOP_MAIN。' : '',
    });
    if (!confirmed) return;
    await run({
      action: 'subsystems.apply',
      switches: { [item.id]: next },
      confirm: strong ? 'STOP_MAIN' : true,
    }, next ? '打开' : '关闭');
  }

  async function bridgeAction(action) {
    if (busy) return;
    const strongMap = { 'bridge.stop': 'STOP_BRIDGE', 'bridge.restart': 'RESTART_BRIDGE' };
    const labelMap = { 'bridge.start': '启动 QQ 桥接', 'bridge.stop': '停止 QQ 桥接', 'bridge.restart': '重启 QQ 桥接' };
    const confirm = strongMap[action];
    let strong = '';
    if (confirm) {
      const running = snapshot?.bridge?.running === true;
      if (!running) { toast('QQ 桥接没在跑', 'error'); return; }
      const ok = await confirmDialog({
        title: `${labelMap[action]}？`,
        body: action === 'bridge.stop'
          ? '停掉后 QQ 收发会立刻断，直到重新启动。'
          : '重启会让 QQ 短暂掉线，正在处理的消息可能中断。',
        confirmText: action === 'bridge.stop' ? '停止桥接' : '重启桥接',
        danger: true,
        strong: true,
        note: `强确认：服务端会校验 ${confirm}。`,
      });
      if (!ok) return;
      strong = confirm;
    }
    const payload = { action };
    if (strong) payload.confirm = strong;
    await run(payload, labelMap[action] || '操作');
  }

  if (refreshBtn) refreshBtn.addEventListener('click', () => load());

  return {
    load,
    reset() {
      snapshot = null;
      if (listNode) clear(listNode);
      if (bridgeNode) clear(bridgeNode);
      setStatus('连接后读取开关状态。');
      setUpdated('还没刷新');
    },
    snapshot: () => snapshot,
  };
}
