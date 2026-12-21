/**
 * @file mobile/pages/memory-access.js
 * @role P74-S8 R28：手机「我的 → 工具」顶部的跨会话记忆审批卡（仅配对主人设备；加密信封 action memoryAccess.*）。
 * @exports createMemoryAccessView
 * @note 列表只显示申请元数据（query/reason/requester/状态/时间），不显示任何授权正文；批准必须点名条目
 *       （short:<轮次id> / long:<条目id> / key:<关键记忆id>，最多 5 条）或写限定文本；空了前端直接拦。
 */
import { clear, el, toast } from '../ui.js';
import { card, emptyState } from '../components.js';

const STATUS_TEXT = {
  'pending-owner': '等你处理', 'pending-main': '等主循环转交', granted: '已同意', denied: '已拒绝', expired: '已过期',
};

function parseItems(raw) {
  const items = [];
  for (const lineRaw of String(raw || '').split(/\r?\n/)) {
    const line = lineRaw.trim();
    if (!line) continue;
    const m = /^(short|long|key)\s*[:：]\s*([^#\s]+)(?:\s*#\s*([^\s]+))?$/.exec(line);
    if (!m) return { ok: false, error: `这一行看不懂：「${line.slice(0, 30)}」。要写 short:/long:/key: 加 id` };
    const item = { layer: m[1], id: m[2] };
    if (m[1] === 'short' && m[3]) item.messageId = m[3];
    items.push(item);
  }
  if (items.length > 5) return { ok: false, error: '一次最多点名 5 条记忆' };
  return { ok: true, items };
}

function timeText(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  try { return d.toLocaleString('zh-CN', { hour12: false }); } catch { return String(value); }
}

export function createMemoryAccessView(options = {}) {
  const onAction = typeof options.onAction === 'function' ? options.onAction : async () => ({ ok: true });
  const notify = typeof options.toast === 'function' ? options.toast : toast;
  let data = null;
  let err = null;
  let busy = '';
  let host = null;
  let approveId = '';
  let itemsText = '';
  let text = '';
  let reply = '';
  let formMsg = '';
  let historyOpen = false;

  const errText = (e) => `${e?.code ? `${e.code} · ` : ''}${e?.error || e?.message || '没做成'}${e?.hint ? `（${e.hint}）` : ''}`;

  async function call(name, payload) {
    try {
      const r = await onAction(name, { payload });
      if (r && r.ok === false) return { ok: false, code: r.code || '', error: r.error || '没做成', hint: r.hint || '' };
      return r || { ok: true };
    } catch (e) {
      return { ok: false, code: e?.code || '', error: e?.message || '没做成', hint: e?.hint || '' };
    }
  }

  async function load() {
    err = null;
    const r = await call('memoryAccess.list', { limit: 30 });
    if (r.ok === false) { err = r; render(); return; }
    data = r; render();
  }

  function closeForm() { approveId = ''; itemsText = ''; text = ''; reply = ''; formMsg = ''; }

  async function approve(request) {
    const parsed = parseItems(itemsText);
    if (!parsed.ok) { formMsg = parsed.error; render(); return; }
    const direct = String(text || '').trim();
    if (!parsed.items.length && !direct) { formMsg = '批准前必须点名至少一条记忆或写一段限定文本；不会自动给 ta 全部。'; render(); return; }
    busy = `approve-${request.id}`; formMsg = ''; render();
    const r = await call('memoryAccess.approve', {
      requestId: String(request.id || ''), items: parsed.items, text: direct, ownerAnswer: String(reply || '').trim(),
    });
    busy = '';
    if (r.ok === false) { formMsg = errText(r); notify?.(`✗ ${formMsg}`, 'error'); render(); return; }
    notify?.('✓ 已批准：只给点名的那部分，一次性可用', 'ok');
    closeForm();
    await load();
  }

  async function reject(request) {
    busy = `reject-${request.id}`; render();
    const r = await call('memoryAccess.reject', { requestId: String(request.id || ''), ownerAnswer: String(reply || '').trim() });
    busy = '';
    if (r.ok === false) { formMsg = errText(r); notify?.(`✗ ${formMsg}`, 'error'); render(); return; }
    notify?.('✓ 已拒绝，不产生授权', 'ok');
    if (approveId === String(request.id || '')) closeForm();
    await load();
  }

  function row(request, actionable) {
    const rowNode = el('div', { className: 'ma-row', attrs: { 'data-ma-request': String(request.id || ''), 'data-ma-status': String(request.status || '') } });
    rowNode.append(el('div', { className: 'ma-title', text: request.query || '（ta 没写想读什么）' }));
    rowNode.append(el('div', { className: 'ma-meta', text: `${STATUS_TEXT[request.status] || request.status || '—'} · ${request.requesterKey || '—'} · ${timeText(request.ownerAskedAt || request.createdAt)}` }));
    if (request.reason) rowNode.append(el('div', { className: 'ma-reason', text: `ta 的理由：${request.reason}` }));
    if (actionable) {
      const acts = el('div', { className: 'ma-actions' });
      const openBtn = el('button', { className: 'btn btn-small btn-primary', text: approveId === request.id ? '收起' : '批准…', attrs: { type: 'button', 'data-ma-approve-open': String(request.id || '') } });
      openBtn.addEventListener('click', () => {
        if (approveId === request.id) closeForm();
        else { approveId = String(request.id || ''); itemsText = ''; text = ''; reply = ''; formMsg = ''; }
        render();
      });
      const rejectBtn = el('button', { className: 'btn btn-small btn-ghost', text: busy === `reject-${request.id}` ? '拒绝中…' : '拒绝', attrs: { type: 'button', 'data-ma-reject': String(request.id || '') } });
      rejectBtn.addEventListener('click', () => { if (!busy) void reject(request); });
      acts.append(openBtn, rejectBtn);
      rowNode.append(acts);
    }
    if (actionable && approveId === request.id) {
      const form = el('div', { className: 'ma-form', attrs: { 'data-ma-form': String(request.id || '') } });
      form.append(el('div', { className: 'ma-hint', text: '只给点名的那几条：每行 short:/long:/key: 加 id，最多 5 条；不填不给正文。' }));
      const itemsInput = el('textarea', { className: 'ma-textarea', attrs: { rows: '2', placeholder: 'long:…\nshort:…\nkey:…', 'aria-label': '批准的记忆条目' } });
      itemsInput.value = itemsText;
      itemsInput.addEventListener('input', () => { itemsText = String(itemsInput.value || ''); });
      const textInput = el('textarea', { className: 'ma-textarea', attrs: { rows: '2', placeholder: '限定文本（可选）', 'aria-label': '批准的限定文本' } });
      textInput.value = text;
      textInput.addEventListener('input', () => { text = String(textInput.value || ''); });
      const replyInput = el('input', { className: 'ma-input', attrs: { type: 'text', maxlength: '200', placeholder: '给 ta 的回复（可选）', 'aria-label': '审批回复' } });
      replyInput.value = reply;
      replyInput.addEventListener('input', () => { reply = String(replyInput.value || ''); });
      form.append(el('div', { className: 'ma-hint', text: '或者只给一段限定文本（至少填一项；后端还会按 ta 的权限再过滤）。' }), itemsInput, textInput, replyInput);
      if (formMsg) form.append(el('div', { className: 'ma-err', text: formMsg, attrs: { role: 'alert' } }));
      const acts = el('div', { className: 'ma-actions' });
      const okBtn = el('button', { className: 'btn btn-small btn-primary', text: busy === `approve-${request.id}` ? '批准中…' : '确认批准', attrs: { type: 'button', 'data-ma-approve': '1' } });
      okBtn.addEventListener('click', () => { if (!busy) void approve(request); });
      const cancel = el('button', { className: 'btn btn-small btn-ghost', text: '取消', attrs: { type: 'button' } });
      cancel.addEventListener('click', () => { closeForm(); render(); });
      acts.append(okBtn, cancel);
      form.append(acts);
      rowNode.append(form);
    }
    return rowNode;
  }

  function render() {
    if (!host) return;
    clear(host);
    const pending = Array.isArray(data?.requests) ? data.requests.filter((r) => r && r.status === 'pending-owner') : [];
    const others = Array.isArray(data?.requests) ? data.requests.filter((r) => r && r.status !== 'pending-owner') : [];
    const box = card({ title: '跨会话记忆审批', note: '仅主人设备；只显示申请元数据、不显示正文。批准必须点名条目或写限定文本。' });
    if (err) {
      box.append(el('div', { className: 'ma-err', text: `记忆申请读不到：${errText(err)}`, attrs: { role: 'alert' } }));
      const retry = el('button', { className: 'btn btn-small btn-ghost', text: '重试', attrs: { type: 'button' } });
      retry.addEventListener('click', () => { void load(); });
      box.append(retry);
    } else if (!data) {
      box.append(el('p', { className: 'card-note', text: '记忆申请读取中…' }));
    } else {
      box.append(el('p', { className: 'ma-count', text: `待你处理 ${Number.isFinite(Number(data.stats?.pendingOwner)) ? Number(data.stats.pendingOwner) : pending.length} 条 · 授权可用 ${Number(data.stats?.activeGrants) || 0} · 已用掉 ${Number(data.stats?.consumedGrants) || 0}` }));
      if (data.corrupt === true) box.append(el('div', { className: 'ma-warn', text: '记忆申请文件读起来像坏了；按空列表显示，可到电脑端查看。' }));
      if (pending.length) { for (const r of pending) box.append(row(r, true)); }
      else box.append(emptyState({ title: '没有等你处理的记忆申请', note: 'ta 或别的会话申请跨会话读取、主循环转交给你后，会出现在这里。' }));
      if (others.length) {
        const toggle = el('button', { className: 'btn btn-small btn-ghost ma-history-toggle', text: `${historyOpen ? '▾' : '▸'} 其他申请记录 ${others.length}`, attrs: { type: 'button', 'aria-expanded': historyOpen ? 'true' : 'false' } });
        toggle.addEventListener('click', () => { historyOpen = !historyOpen; render(); });
        box.append(toggle);
        if (historyOpen) { for (const r of others.slice(0, 8)) box.append(row(r, false)); }
      }
      if (formMsg && !approveId) box.append(el('div', { className: 'ma-err', text: formMsg, attrs: { role: 'alert' } }));
    }
    host.append(box);
  }

  return {
    render(target) {
      if (target) host = target;
      if (!host) throw new TypeError('memoryAccessView.render 需要宿主节点');
      if (!data && !err) { render(); void load(); return; }
      render();
    },
    refresh: () => load(),
  };
}
