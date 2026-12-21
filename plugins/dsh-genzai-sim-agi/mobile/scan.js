/**
 * @file mobile/scan.js
 * @role P65-R5 扫一扫：拍/选一张图 → BarcodeDetector 解二维码 → 只认配对链接（#pair=）→ 交给现有
 *       `beginPairing(payload)`；浏览器不支持时明确提示并保留「粘贴配对链接」兜底。
 * @exports SCAN_LINK_MAX, parsePairLink, scanStatusText, createScanPage
 * @deps ./ui.js（el/clear/confirmDialog）；解码器由调用方注入（`decodePairPayload`），便于 Node 单测
 * @note ① 解析是纯函数（不碰 DOM/网络）；`decodePair` 由 app.js 注入 `/m/shared/pairing.js`；
 *       ② 不内置第三方二维码库、不 eval、不联网；BarcodeDetector 不可用就给粘贴兜底（不白屏）；
 *       ③ 用户内容/扫码结果只用 textContent；错误给中文原因，不显示原始 payload。
 */
import { $, clear, el, confirmDialog } from './ui.js';

/** 扫到的文本上限（正常配对链接 < 1KB；超长直接拒，防止把整页塞进来）。 */
export const SCAN_LINK_MAX = 4096;
const PAYLOAD_MAX = 2048;

function fail(code, error, hint = '') {
  return { ok: false, code, error: String(error || '这不是配对码'), hint: String(hint || '') };
}

/**
 * 只认配对链接：`...#pair=<payload>` 或 `pair=<payload>`。
 * @param {string} input 扫码/粘贴的原始文本
 * @param {(payloadText:string)=>{ok:boolean,payload?:object,error?:string}} decodePair 解码器
 *   （app.js 传 shared/pairing.js 的 decodePairPayload）
 */
export function parsePairLink(input, decodePair) {
  const text = String(input ?? '').trim();
  if (!text) return fail('MOBILE_SCAN_EMPTY', '没扫到内容', '把电脑上的二维码放正再拍一张');
  if (text.length > SCAN_LINK_MAX) return fail('MOBILE_SCAN_TOO_LONG', '配对链接太长了', '二维码可能没拍全，重拍一张');
  let payloadText = '';
  const marker = text.indexOf('#pair=');
  if (marker >= 0) payloadText = text.slice(marker + 6);
  else if (text.startsWith('pair=')) payloadText = text.slice(5);
  else return fail('MOBILE_SCAN_NOT_PAIR', '这不是配对码', '扫电脑上「系统 → 手机端」的二维码，或粘贴电脑上的配对链接');
  payloadText = payloadText.trim();
  if (!payloadText) return fail('MOBILE_SCAN_EMPTY', '链接里没有配对内容', '让电脑重新生成一个配对码');
  if (payloadText.length > PAYLOAD_MAX) return fail('MOBILE_SCAN_TOO_LONG', '配对内容太长了', '让电脑重新生成一个配对码');
  // URL 可能对整个 payload 做了 percent-encoding；解不开就按原样试。
  if (payloadText.includes('%')) {
    try { payloadText = decodeURIComponent(payloadText); } catch {}
  }
  if (typeof decodePair !== 'function') {
    return fail('MOBILE_SCAN_UNSUPPORTED', '扫码解析没接好', '刷新页面再试；或用粘贴配对链接');
  }
  const decoded = decodePair(payloadText);
  if (!decoded || decoded.ok !== true || !decoded.payload) {
    return fail('MOBILE_SCAN_BAD_PAYLOAD', '配对链接不完整', '让电脑重新生成一个配对码再扫一次');
  }
  return { ok: true, payload: decoded.payload };
}

/** 扫码状态文案（测试可单测；不含 payload 原文）。 */
export function scanStatusText(kind) {
  if (kind === 'unsupported') return '这台手机的浏览器不支持扫码，用粘贴配对链接';
  if (kind === 'no-code') return '没找到二维码；把电脑上的码放正、拍清楚一点';
  if (kind === 'reading') return '正在读这张图…';
  if (kind === 'pairing') return '认出配对码了，正在配对…';
  if (kind === 'need-paste') return '先粘贴电脑上的配对链接，再点「用这个链接配对」';
  return '';
}

/**
 * 扫一扫浮层（内容在 #scan-body 里按需渲染，避免静态页出现半截表单）。
 * @param {{root:HTMLElement, getPaired:Function, decodePair:Function,
 *   onPair:Function}} options
 */
export function createScanPage(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createScanPage 需要 root');
  const body = $('#scan-body', root) || root;
  const getPaired = typeof options.getPaired === 'function' ? options.getPaired : () => false;
  const decodePair = typeof options.decodePair === 'function' ? options.decodePair : null;
  const onPair = typeof options.onPair === 'function' ? options.onPair : () => {};

  let busy = false;
  let statusNode = null;

  function setStatus(text, kind = '') {
    if (!statusNode) return;
    statusNode.textContent = String(text || '');
    statusNode.className = `screen-note${kind ? ` is-${kind}` : ''}`;
    statusNode.hidden = !text;
  }

  function setBusy(value) {
    busy = value === true;
    const submit = $('#scan-link-go', body);
    if (submit) submit.disabled = busy;
  }

  async function handleText(raw) {
    if (busy) return;
    const parsed = parsePairLink(raw, decodePair);
    if (!parsed.ok) {
      setStatus(`${parsed.error}${parsed.hint ? `（${parsed.hint}）` : ''}`, 'error');
      return;
    }
    if (getPaired()) {
      const confirmed = await confirmDialog({
        title: '换到这台电脑？',
        body: '会重新配对到扫到的这台电脑；这台手机上已有的消息缓存不删。',
        confirmText: '重新配对',
      });
      if (!confirmed) return;
    }
    setStatus(scanStatusText('pairing'));
    onPair(parsed);
  }

  async function handleFile(file) {
    if (!file || busy) return;
    if (typeof BarcodeDetector !== 'function') {
      setStatus(scanStatusText('unsupported'), 'warn');
      return;
    }
    setBusy(true);
    setStatus(scanStatusText('reading'));
    let bitmap = null;
    try {
      let detector;
      try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = new BarcodeDetector(); }
      bitmap = await createImageBitmap(file);
      const codes = await detector.detect(bitmap);
      const raw = Array.isArray(codes) && codes.length ? String(codes[0]?.rawValue || '') : '';
      if (!raw) { setStatus(scanStatusText('no-code'), 'warn'); return; }
      await handleText(raw);
    } catch {
      setStatus('这张图读不出来；换一张，或用粘贴配对链接', 'error');
    } finally {
      try { bitmap?.close?.(); } catch {}
      setBusy(false);
    }
  }

  function render() {
    clear(body);
    body.append(el('p', { className: 'screen-note', text: '拍电脑上的配对二维码，或从相册选一张。' }));
    const fileRow = el('div', { className: 'scan-actions' });
    fileRow.append(el('label', {
      className: 'btn btn-primary image-pick',
      text: '拍照 / 选图',
      attrs: { for: 'scan-file-input' },
    }));
    const fileInput = el('input', {
      className: 'sr-only',
      attrs: { id: 'scan-file-input', type: 'file', accept: 'image/jpeg,image/png,image/webp', capture: 'environment' },
    });
    fileInput.addEventListener('change', (event) => {
      const file = event?.target?.files?.[0] || null;
      try { event.target.value = ''; } catch {}
      void handleFile(file);
    });
    fileRow.append(fileInput);
    body.append(fileRow);

    statusNode = el('p', { className: 'screen-note', attrs: { id: 'scan-status', role: 'status', 'aria-live': 'polite' } });
    statusNode.hidden = true;
    body.append(statusNode);

    const paste = el('div', { className: 'scan-paste' });
    paste.append(el('p', { className: 'screen-note', text: '浏览器不支持扫码时，用粘贴配对链接兜底：' }));
    const field = el('label', { className: 'field', attrs: { for: 'scan-link' } });
    field.append(el('span', { text: '配对链接' }));
    const input = el('input', {
      attrs: {
        id: 'scan-link', type: 'text', inputmode: 'url', autocomplete: 'off', spellcheck: 'false',
        placeholder: '粘贴电脑上的配对链接',
      },
    });
    field.append(input);
    paste.append(field);
    const go = el('button', {
      className: 'btn btn-primary',
      text: '用这个链接配对',
      attrs: { id: 'scan-link-go', type: 'button' },
    });
    go.addEventListener('click', () => {
      const value = String(input.value || '').trim();
      if (!value) { setStatus(scanStatusText('need-paste'), 'warn'); return; }
      void handleText(value);
    });
    paste.append(go);
    body.append(paste);
  }

  render();
  return {
    render,
    setStatus,
    reset() { setBusy(false); render(); },
  };
}
