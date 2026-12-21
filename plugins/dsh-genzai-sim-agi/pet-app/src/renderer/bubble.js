/**
 * 桌宠输入/回复气泡（P66-S5）
 *
 * 输入：Enter 发送、Shift+Enter 换行、≤1200 字（按 Unicode 码点，emoji 算 1 个）、
 * IME composition 期间不发送。发送只经 preload → 主进程 → 宿主 /pet-api/chat。
 * 回复：只显示清洗后的文字；失败显示 code/hint；15 秒后主进程自动收。
 */
(() => {
  'use strict';

  const api = window.pet || null;
  if (!api) {
    console.error('桌宠气泡缺少 preload');
    return;
  }

  const root = document.getElementById('bubble');
  const head = document.getElementById('bubble-head');
  const title = document.getElementById('bubble-title');
  const closeBtn = document.getElementById('bubble-close');
  const input = document.getElementById('chat-input');
  const reply = document.getElementById('chat-reply');
  const notice = document.getElementById('chat-notice');
  const count = document.getElementById('chat-count');
  const history = document.getElementById('chat-history');
  const sendBtn = document.getElementById('chat-send');
  const continueBtn = document.getElementById('chat-continue');

  const MAX_CHARS = 1200;
  // 胶囊输入框：常态 38px，按内容长高，上限 120px（超出内部滚动）。
  const INPUT_MIN_H = 38;
  const INPUT_MAX_H = 120;
  // P68-B1：卡片尺寸跟内容走——内容变化 >4px 才上报（防 1px 来回抖）。
  const SIZE_MIN_CHANGE = 4;
  let composing = false;
  let sending = false;
  let view = 'input';
  let lastReport = { view: '', width: 0, height: 0 };
  let applied = { view: '', width: 0, height: 0 };
  let measureRaf = 0;

  /**
   * P68-R2c/P68-B1：漫画气泡的小尾巴朝向。主进程按气泡相对她的位置下发
   * `tailAnchor`：'bottom'（卡片在她头顶上方，尾巴朝下）/ 'left'（卡片在她右侧，
   * 尾巴在卡片左边、朝左）/ 'right'（卡片在她左侧，尾巴在卡片右边、朝右）；
   * `tailOffset` 是尾巴沿卡片边的偏移，按**她的头中心**算好并 clamp 过。
   * 旧字段 `side` 仍接住（'right'/'left'），没有新字段时退化为 bottom。
   */
  let bubbleSide = 'right';
  let tailAnchor = 'bottom';
  let tailOffset = 24;
  function applyTail(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const anchor = String(data.tailAnchor || '');
    tailAnchor = anchor === 'left' || anchor === 'right' ? anchor : 'bottom';
    const offset = Number(data.tailOffset ?? data.tailX);
    if (Number.isFinite(offset)) tailOffset = Math.max(0, Math.round(offset));
    root.dataset.tail = tailAnchor;
    root.style.setProperty('--bb-tail-offset', `${tailOffset}px`);
  }
  function applySide(value) {
    const raw = value && typeof value === 'object' ? value.side : value;
    bubbleSide = String(raw) === 'left' ? 'left' : 'right';
    root.dataset.side = bubbleSide;
  }
  try {
    applySide(new URLSearchParams(window.location.search).get('side'));
  } catch {
    applySide('');
  }
  applyTail({});

  function codepoints(text) {
    return Array.from(String(text == null ? '' : text)).length;
  }

  /**
   * 卡片真实尺寸（DOM 像素 = DIP：气泡窗没有额外缩放）。
   * 用 getBoundingClientRect 的**小数**尺寸再向上取整：offsetWidth 是四舍五入的整数，
   * 拿它当显式宽度会少 0.5px，long 一点的状态胶囊就会在边界上折行（175% 实测）。
   */
  function cardSize() {
    let width = root.offsetWidth;
    let height = root.offsetHeight;
    try {
      const rect = root.getBoundingClientRect();
      if (Number.isFinite(rect.width) && rect.width > 0) width = rect.width;
      if (Number.isFinite(rect.height) && rect.height > 0) height = rect.height;
    } catch {}
    return { width: Math.ceil(width), height: Math.ceil(height) };
  }

  /** 量内容自然尺寸：main 夹过高度时先把内联尺寸拿掉，否则量到的是夹过的值。 */
  function measureNatural() {
    const pinned = applied.view === view && applied.width > 0 ? applied : null;
    if (pinned) {
      root.style.removeProperty('width');
      root.style.removeProperty('height');
    }
    const size = cardSize();
    if (pinned) {
      root.style.width = `${pinned.width}px`;
      root.style.height = `${pinned.height}px`;
    }
    return size;
  }

  function reportSize(force) {
    if (!view) return;
    const size = measureNatural();
    if (!force && lastReport.view === view
      && Math.abs(size.width - lastReport.width) <= SIZE_MIN_CHANGE
      && Math.abs(size.height - lastReport.height) <= SIZE_MIN_CHANGE) return;
    lastReport = { view, width: size.width, height: size.height };
    api.bubbleSize({ view, width: size.width, height: size.height });
  }

  function scheduleMeasure() {
    if (measureRaf) return;
    measureRaf = requestAnimationFrame(() => {
      measureRaf = 0;
      reportSize(false);
    });
  }

  /** 切视图：清掉上一视图的内联尺寸/上报缓存，让内容按自然尺寸重新量。 */
  function beginView(next) {
    view = next;
    root.dataset.view = next;
    lastReport = { view: '', width: 0, height: 0 };
    applied = { view: '', width: 0, height: 0 };
    root.style.removeProperty('width');
    root.style.removeProperty('height');
  }

  /** 主进程 clamp 后的最终卡片尺寸（长回复到上限就靠这条改成内部滚动）。 */
  function applyFit(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    if (String(data.view || '') !== view) return;
    const width = Math.round(Number(data.width));
    const height = Math.round(Number(data.height));
    if (!(width > 0 && height > 0)) return;
    applied = { view, width, height };
    root.style.width = `${width}px`;
    root.style.height = `${height}px`;
    applyTail(data);
  }

  /** 胶囊高度跟内容走：scrollHeight + 上下边框，夹在 38–120；超过一行时换成 22px 圆角。
   *  到上限后加 .capped（底部留一行余量）并滚到末尾，最后一行不会只露一半。 */
  function autoGrow() {
    if (view !== 'input' || input.hidden) return;
    input.style.height = `${INPUT_MIN_H}px`;
    const border = Math.max(0, input.offsetHeight - input.clientHeight);
    const next = Math.max(INPUT_MIN_H, Math.min(INPUT_MAX_H, input.scrollHeight + border));
    input.classList.toggle('multiline', next > INPUT_MIN_H + 6);
    input.classList.toggle('capped', next >= INPUT_MAX_H);
    input.style.height = `${next}px`;
    if (input.scrollHeight > input.clientHeight) input.scrollTop = input.scrollHeight;
    scheduleMeasure();
  }

  /** 160ms 弹出动画：每次切视图重新触发（减少动态效果时 CSS 里直接不做）。 */
  function replayPop() {
    root.classList.remove('pop');
    void root.offsetWidth;
    root.classList.add('pop');
  }

  function setNotice(text, tone) {
    notice.textContent = String(text || '');
    notice.className = tone || '';
    scheduleMeasure();
  }

  function updateCount() {
    const length = codepoints(input.value);
    count.textContent = `${length} / ${MAX_CHARS}`;
    count.classList.toggle('over', length > MAX_CHARS);
    sendBtn.disabled = sending || length === 0 || length > MAX_CHARS;
    autoGrow();
  }

  // 发送键是圆形图标按钮：发送中只换状态/无障碍标签，不改 textContent（否则会冲掉箭头 SVG）。
  function setSending(next) {
    sending = Boolean(next);
    sendBtn.classList.toggle('sending', sending);
    sendBtn.setAttribute('aria-label', sending ? '发送中' : '发送');
    sendBtn.title = sending ? '发送中…' : '发送（Enter）';
    input.disabled = sending;
    updateCount();
  }

  function showInput(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    beginView('input');
    // P68-B2 去壳：只有输入窗保留「和她说一句」标题栏和 ×（要能中途取消）。
    if (head) head.hidden = false;
    title.textContent = '和她说一句';
    input.hidden = false;
    reply.hidden = true;
    continueBtn.hidden = true;
    sendBtn.hidden = false;
    count.hidden = false;
    if (data.side) applySide(data.side);
    applyTail(data);
    if (typeof data.maxChars === 'number') {
      count.textContent = `0 / ${data.maxChars}`;
    }
    input.value = '';
    input.style.height = `${INPUT_MIN_H}px`;
    input.classList.remove('multiline');
    input.classList.remove('capped');
    input.scrollTop = 0;
    updateCount();
    setNotice('');
    setSending(false);
    replayPop();
    const recent = Array.isArray(data.history) ? data.history.slice(-2) : [];
    // 主进程给的 history 文本可能自带「上次：」前缀；先剥掉再拼，保证只出现一次。
    const rawLast = recent.length ? String(recent[recent.length - 1].text || '').slice(0, 40) : '';
    const lastLine = rawLast.replace(/^\s*上次[：:]\s*/, '');
    history.textContent = lastLine ? `上次：${lastLine}` : '';
    scheduleMeasure();
    setTimeout(() => {
      try { input.focus({ preventScroll: true }); } catch { input.focus(); }
      autoGrow();
      scheduleMeasure();
    }, 30);
  }

  function showReply(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    beginView('reply');
    if (data.side) applySide(data.side);
    applyTail(data);
    // P68-B2 去壳：回复窗不显示标题/×/『继续说』（点她推进，见 pet:bubble-advance）。
    if (head) head.hidden = true;
    const ok = data.ok !== false;
    title.textContent = ok ? '她说' : '这次没发出去';
    input.hidden = true;
    reply.hidden = false;
    sendBtn.hidden = true;
    count.hidden = true;
    continueBtn.hidden = true;
    const text = ok
      ? String(data.text || data.reply || '（她没说话）')
      : `${data.error || '发送失败'}${data.code ? `（${data.code}）` : ''}${data.hint ? `；${data.hint}` : ''}`;
    reply.textContent = text;
    setNotice(ok ? (data.local ? '本地' : (Number(data.latencyMs) > 0 ? `${(Number(data.latencyMs) / 1000).toFixed(1)}s` : '')) : '', ok ? '' : 'bad');
    replayPop();
    scheduleMeasure();
  }

  function showNotice(text, tone) {
    if (view === 'input') setNotice(text, tone);
  }

  // P67-S4：主循环长任务状态气泡（只文字/相位；不抢输入，不挡菜单）。
  const STATUS_TITLES = {
    thinking: '她在想',
    tool: '她在干活',
    waiting: '她在等',
    helper: '她在帮你',
    done: '她做好了',
    failed: '她遇到点问题',
  };

  function showStatus(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    beginView('status');
    if (data.side) applySide(data.side);
    applyTail(data);
    if (head) head.hidden = true;
    title.textContent = STATUS_TITLES[String(data.phase || '')] || '她';
    input.hidden = true;
    reply.hidden = false;
    reply.textContent = String(data.text || '').slice(0, 60);
    continueBtn.hidden = true;
    sendBtn.hidden = true;
    count.hidden = true;
    history.textContent = '';
    setNotice('');
    replayPop();
    scheduleMeasure();
  }

  async function send() {
    if (sending) return;
    const text = String(input.value || '').trim();
    const length = codepoints(text);
    if (!length) { setNotice('说点什么吧', 'bad'); input.focus(); return; }
    if (length > MAX_CHARS) { setNotice(`最多 ${MAX_CHARS} 个字，现在 ${length} 个`, 'bad'); return; }
    setSending(true);
    setNotice('她正在想…');
    try {
      const result = await api.chatSend(text);
      if (result && result.ok) {
        showReply(result);
      } else {
        setSending(false);
        const code = result?.code ? `（${result.code}）` : '';
        setNotice(`${result?.error || '发送失败'}${code}${result?.hint ? `；${result.hint}` : ''}`, 'bad');
        input.focus();
      }
    } catch (error) {
      setSending(false);
      setNotice(`发送失败：${String(error?.message ?? error).slice(0, 120)}`, 'bad');
    }
  }

  input.addEventListener('input', updateCount);
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; updateCount(); });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    if (event.shiftKey) return; // Shift+Enter 换行
    if (composing || event.isComposing || event.keyCode === 229) return; // IME 选词不发送
    event.preventDefault();
    void send();
  });
  sendBtn.addEventListener('click', () => void send());
  closeBtn.addEventListener('click', () => api.chatClose());
  continueBtn.addEventListener('click', () => {
    api.chatOpen();
  });
  // P68-B2：悬停气泡时暂停自动收（读字用）；离开后主进程按剩余时间续上。
  root.addEventListener('mouseenter', () => api.bubbleHover?.(true));
  root.addEventListener('mouseleave', () => api.bubbleHover?.(false));
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      api.chatClose();
    }
  });

  api.onBubbleInput(showInput);
  api.onBubbleReply(showReply);
  api.onBubbleStatus?.(showStatus);
  // P68-B1：主进程 clamp 后的最终卡片尺寸 + 尾巴（长回复到上限后靠这条改成内部滚动）。
  api.onBubbleFit?.((payload) => applyFit(payload));
  // P68-B2：点她推进——只换正文（不切视图、不重放弹出动画），自动收由主进程按字数重置。
  api.onBubbleAdvance?.((payload) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    if (view !== 'reply') return;
    const text = String(data.text || '');
    if (!text) return;
    reply.textContent = text;
    applyTail(data);
    scheduleMeasure();
  });
  // P68-B2：跟随她移动时主进程只下发尾巴朝向/偏移（卡片尺寸没变时不重设窗口）。
  api.onBubbleTail?.((payload) => applyTail(payload));
  api.onChatSending((payload) => {
    if (view !== 'input') return;
    setSending(true);
    setNotice('她正在想…');
    if (payload && payload.text) input.value = String(payload.text);
    autoGrow();
  });
  api.onChatResult((payload) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    if (data.ok) {
      showReply(data);
      return;
    }
    if (view === 'input') {
      setSending(false);
      const code = data.code ? `（${data.code}）` : '';
      setNotice(`${data.error || '发送失败'}${code}${data.hint ? `；${data.hint}` : ''}`, 'bad');
    } else {
      showReply(data);
    }
  });

  // 空状态：等主进程发 pet:bubble-input 再显示内容。
  setSending(false);
  updateCount();
})();
