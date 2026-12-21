/**
 * @file src/conversation/runtime.js
 * @role P74-S5 统一聊天运行时：把纯状态机接到持久存储、计时器、等待者与「唤回同一 DSH 会话」的 wake 回调。
 * @exports createChatRuntime, inferChannel
 *
 * 适配器（QQ wait / WeChat runtime+wait 工具 / 手机）只需要：
 *   - 新入站时 inbound()/observeInbound()；等待时 beginWait()（或各自长轮询里 readState/armLease）；
 *   - 模型回合结束/工具返回后 armLease()；定向事件用 directed()；结束用 close()；
 *   - 提供 wake({key, channel, state, events}) 回调（返回 {ok:true} 表示已交给模型；{ok:false|deferred:true} 保留队列稍后重试）。
 * 所有状态写盘在内存状态推进之后同步完成（原子写）；重启后 load 恢复 pendingFollowUp / 补发计数 / active lease。
 * 时钟与计时器可注入（测试用假时钟，不真等）。
 */
import {
  DEFAULT_SILENCE_MS, MAX_FOLLOW_UPS, createState, normalizeState, onInbound, beginWait, armLease, onDirected,
  scheduleFollowUp, cancelFollowUp, onClose, onSleep, evaluate, nextDeadlineAt, silenceDeadlineAt, remainingSilenceMs,
  describeState,
} from './engine.js';
import { loadChatStore, saveChatStore } from './store.js';

const MAX_TIMER_MS = 0x7fffffff;

/** 会话 key → 渠道（wechat:... 是微信；其余按 QQ 二代 key）。 */
export function inferChannel(key) {
  const k = String(key ?? '');
  if (k.startsWith('wechat:')) return 'wechat';
  if (k.startsWith('mobile:') || k.startsWith('console')) return 'mobile';
  return 'qq';
}

export function createChatRuntime(options = {}) {
  const {
    storeDir = '', now = () => Date.now(), silenceMs = () => DEFAULT_SILENCE_MS,
    isSleeping = () => false, wake = null, log = () => () => {},
  } = options;
  const logFn = typeof log === 'function' ? log : () => {};
  const setTimer = options.setTimer || ((fn, ms) => { const h = setTimeout(fn, ms); try { h.unref?.(); } catch {} return h; });
  const clearTimer = options.clearTimer || ((h) => { try { clearTimeout(h); } catch {} });
  const dirOf = () => (typeof storeDir === 'function' ? String(storeDir() || '') : String(storeDir || ''));

  let store = null;
  let loadedDir = null;
  let loaded = false;
  let sleeping = false;
  let sleepSynced = false;
  let timer = null;
  let timerAt = 0;
  let stopped = false;
  const waiters = new Map(); // key -> { resolve, promise, startedAt, waitDeadlineAt }
  const adapterWaits = new Set(); // 适配器自轮询等待中的 key（QQ wait 路由）：事件只入队，不重复 wake
  const wakeRetryAt = new Map();
  const dispatching = new Set();
  const stats = { wakes: 0, wakeFailures: 0, terminals: 0, followUpsFired: 0, inbound: 0, directed: 0, deliveries: 0 };

  function ensureLoaded() {
    const dir = dirOf();
    if (loaded && loadedDir === dir) return;
    loadedDir = dir;
    loaded = true;
    if (!dir) { store = { version: 1, updatedAt: 0, conversations: {} }; return; }
    const res = loadChatStore(dir, { now, log: logFn });
    store = res.data;
  }
  function persist() {
    const dir = dirOf();
    if (!dir || !store) return false;
    store.updatedAt = now();
    return saveChatStore(dir, store, { now, log: logFn });
  }
  function channelOf(key, explicit) {
    if (explicit) return String(explicit);
    const cur = store?.conversations?.[key];
    return cur?.channel || inferChannel(key);
  }
  function ensureState(key, { at, channel, characterId, silence } = {}) {
    ensureLoaded();
    const k = String(key ?? '').trim();
    if (!k) throw new Error('chat runtime: key 不能为空');
    let st = store.conversations[k];
    if (!st) {
      st = createState({ key: k, channel: channelOf(k, channel), characterId: characterId || '', now: at || now(), silenceMs: silence || Number(silenceMs()) || DEFAULT_SILENCE_MS });
      store.conversations[k] = st;
    } else {
      st = normalizeState(st, { key: k, channel: channel || st.channel, characterId: characterId || st.characterId, silenceMs: st.silenceMs });
      store.conversations[k] = st;
    }
    return st;
  }
  function put(key, state) {
    store.conversations[key] = state;
  }
  function get(key) {
    ensureLoaded();
    const st = store.conversations[String(key ?? '')];
    return st ? normalizeState(st, { key: String(key) }) : null;
  }

  function syncSleep() {
    ensureLoaded();
    let s = false;
    try { s = Boolean(isSleeping()); } catch { s = false; }
    const first = !sleepSynced;
    sleepSynced = true;
    if (first && !s) { sleeping = false; return; }
    if (s === sleeping) return;
    const wasSleeping = sleeping;
    sleeping = s;
    const t = now();
    if (s) {
      let dirty = false;
      for (const [key, st] of Object.entries(store.conversations)) {
        const r = onSleep(st, { at: t });
        if (r.changed) { put(key, r.state); dirty = true; }
      }
      if (dirty) persist();
    } else if (wasSleeping) {
      wakeRetryAt.clear();
      if (!stopped) queueMicrotask(() => { try { tick(); } catch {} });
    }
  }

  function armTimer() {
    if (stopped || !store) return;
    const t = now();
    let earliest = 0;
    for (const st of Object.values(store.conversations)) {
      if (!st || st.status === 'closed' || st.status === 'idle') continue;
      const d = nextDeadlineAt(st);
      if (d && (!earliest || d < earliest)) earliest = d;
    }
    for (const [key, at] of wakeRetryAt) {
      const st = store.conversations[key];
      if (!st || !st.queue?.length) { wakeRetryAt.delete(key); continue; }
      if (at && (!earliest || at < earliest)) earliest = at;
    }
    for (const w of waiters.values()) {
      if (w.waitDeadlineAt && (!earliest || w.waitDeadlineAt < earliest)) earliest = w.waitDeadlineAt;
    }
    if (!earliest) {
      if (timer) { clearTimer(timer); timer = null; timerAt = 0; }
      return;
    }
    // 已有一个更早（或同时）的定时器就不重排。
    if (timer && timerAt && timerAt <= earliest && timerAt > t) return;
    if (timer) { clearTimer(timer); timer = null; }
    const delay = Math.max(0, Math.min(MAX_TIMER_MS, earliest - t));
    timerAt = earliest;
    timer = setTimer(() => {
      timer = null; timerAt = 0;
      if (stopped) return;
      try { tick(); } catch (error) { logFn(`[chat-engine] tick 异常：${error?.message || error}`); armTimer(); }
    }, delay);
    try { timer?.unref?.(); } catch {}
  }

  function finishWaiter(key, result) {
    const w = waiters.get(key);
    if (!w) return false;
    waiters.delete(key);
    try { w.resolve(result); } catch {}
    armTimer();
    return true;
  }

  async function dispatch(key) {
    if (stopped) return;
    ensureLoaded();
    const st = store.conversations[key];
    if (!st) return;
    if (st.status !== 'closed' && st.status === 'idle') return;
    if (!Array.isArray(st.queue) || !st.queue.length) return;
    syncSleep();
    if (sleeping) return;
    const t = now();
    const w = waiters.get(key);
    if (w) {
      if (st.status === 'closed') return;
      const events = st.queue.splice(0);
      st.status = 'active';
      st.waitDeadlineAt = 0;
      const armed = armLease(st, { at: t, leaseMs: Math.max(0, silenceDeadlineAt(st) - t) });
      put(key, armed.state);
      persist();
      stats.deliveries += 1;
      finishWaiter(key, {
        ok: true, terminal: false, timedOut: false, events, followUpDue: events.some((e) => e.kind === 'follow_up_due'),
        state: describeState(armed.state), silenceDeadlineAt: silenceDeadlineAt(armed.state),
      });
      return;
    }
    if (adapterWaits.has(key)) return; // 适配器正挂着自己的长轮询：事件留给它随工具结果交给模型，不重复 wake。
    if ((wakeRetryAt.get(key) || 0) > t) return;
    const kinds = new Set(st.queue.map((e) => e.kind));
    // 默认策略：active lease 内任何排队事件都可唤回；定向事件/补发到期提醒是明确要她决定/处理的，也可唤回。
    // 单纯 inbound 且没有 active lease 时不从引擎侧抢适配器的唤醒权（QQ/微信各自触发规则优先，防重复）。
    const shouldWake = (st.activeLeaseUntil > t) || [...kinds].some((k) => k !== 'inbound');
    if (!shouldWake || typeof wake !== 'function' || dispatching.has(key)) return;
    dispatching.add(key);
    const events = st.queue.slice();
    try {
      const res = await wake({ key, channel: st.channel, state: describeState(st), events });
      const cur = store.conversations[key];
      if (!cur) return;
      if (cur.status === 'closed') return;
      if (res && (res.ok === true || res.delivered === true) && res.skipped !== 'sleep' && res.deferred !== true) {
        const ids = new Set(events.map((e) => e.id));
        cur.queue = cur.queue.filter((e) => !ids.has(e.id));
        wakeRetryAt.delete(key);
        stats.wakes += 1;
        persist();
      } else if (res && res.ok === false) {
        stats.wakeFailures += 1;
        wakeRetryAt.set(key, now() + Math.max(1000, Math.min(60000, Number(res.retryAfterMs) || 5000)));
      } else {
        // skipped: sleep / deferred → 留在队列，稍后重试；睡眠期间不真重试。
        wakeRetryAt.set(key, now() + Math.max(1000, Math.min(60000, Number(res?.retryAfterMs) || 5000)));
      }
    } catch (error) {
      stats.wakeFailures += 1;
      logFn(`[chat-engine] wake 异常 ${key}: ${error?.message || error}`);
      wakeRetryAt.set(key, now() + 5000);
    } finally {
      dispatching.delete(key);
      armTimer();
    }
  }

  function tick() {
    if (stopped) return { ok: false, stopped: true };
    ensureLoaded();
    syncSleep();
    const t = now();
    let dirty = false;
    for (const [key, st] of Object.entries(store.conversations)) {
      if (!st || st.status === 'closed' || st.status === 'idle') continue;
      const r = evaluate(st, t);
      if (r.state !== st) { put(key, r.state); dirty = true; }
      // 重启后没有等待者的 waiting 状态：等待截止已过就收回 active（不让已过期截止时间空转计时器）。
      if (r.state.status === 'waiting' && r.state.waitDeadlineAt && t >= r.state.waitDeadlineAt && !waiters.has(key)) {
        const cleared = { ...r.state, waitDeadlineAt: 0, status: 'active' };
        put(key, cleared); dirty = true; r.state = cleared;
      }
      for (const ev of r.events) {
        if (ev.type === 'silence_expired') {
          stats.terminals += 1;
          // P74-S5 R16 补丁：静默到期 → 通知适配器取消对应 DSH 会话里仍在等待/生成的当前回合（尽量零额外模型调用）。
          // 引擎状态已是 closed（上面 evaluate 已落盘），回调失败不影响静默结束；不重排、不重唤醒、不发告别。
          try {
            const hook = options.onSilenceExpired;
            if (typeof hook === 'function') {
              Promise.resolve(hook({ key, channel: st.channel, at: ev.at, state: describeState(r.state) })).catch((error) => logFn(`[chat-engine] onSilenceExpired 异常 ${key}: ${error?.message || error}`));
            }
          } catch (error) { logFn(`[chat-engine] onSilenceExpired 异常 ${key}: ${error?.message || error}`); }
          if (waiters.has(key)) finishWaiter(key, { ok: true, terminal: true, reason: 'silence-expired', code: 'SILENCE_EXPIRED', events: [], state: describeState(r.state), message: '连续 5 分钟没有新消息：本轮已静默结束，不要发消息，直接结束本回合。' });
        } else if (ev.type === 'follow_up_due') {
          stats.followUpsFired += 1;
        }
      }
    }
    for (const [key, w] of [...waiters]) {
      const st = store.conversations[key];
      if (!st || st.status === 'closed') continue;
      if (st.waitDeadlineAt && t >= st.waitDeadlineAt) {
        st.waitDeadlineAt = 0;
        const armed = armLease(st, { at: t, leaseMs: Math.max(0, silenceDeadlineAt(st) - t) });
        put(key, armed.state);
        dirty = true;
        finishWaiter(key, {
          ok: true, terminal: false, timedOut: true, reason: 'wait-timeout', events: [], state: describeState(armed.state),
          remainingSilenceMs: remainingSilenceMs(armed.state, t),
          message: '你选择的这段等待里没有新消息（还没有到 5 分钟静默结束）。你可以继续等，或决定补一句/结束本轮。',
        });
      }
    }
    if (dirty) persist();
    for (const key of Object.keys(store.conversations)) { void dispatch(key); }
    armTimer();
    return { ok: true, sleeping, at: t };
  }

  // ── 对外 API ───────────────────────────────────────────────────────────────
  function observeInbound(key, { at, eventId = '', summary = '', deliver = false, channel, characterId } = {}) {
    ensureLoaded();
    const t = Number(at) || now();
    const st = ensureState(key, { at: t, channel, characterId });
    const r = onInbound(st, { at: t, eventId, summary, deliver });
    put(String(key), r.state);
    if (r.changed) { stats.inbound += 1; persist(); }
    if (deliver && r.changed) scheduleSoon(String(key));
    armTimer();
    return r.state;
  }
  function inbound(key, opts = {}) {
    return observeInbound(key, { deliver: opts.deliver !== false, ...opts });
  }
  function directed(key, { at, eventId = '', source = 'main', kind = 'directed', summary = '', channel, characterId } = {}) {
    ensureLoaded();
    const t = Number(at) || now();
    const st = ensureState(key, { at: t, channel, characterId });
    const r = onDirected(st, { at: t, eventId, source, kind, summary });
    put(String(key), r.state);
    if (r.changed) { stats.directed += 1; persist(); scheduleSoon(String(key)); }
    armTimer();
    return { ok: true, duplicate: r.duplicate, reopened: r.reopened, event: r.event || null, state: describeState(r.state) };
  }
  function scheduleSoon(key) {
    if (stopped) return;
    try { queueMicrotask(() => { if (!stopped) void dispatch(key); }); } catch {}
  }

  function rawBeginWait(key, { at, timeoutMs, followUpAfterMs, channel, characterId } = {}) {
    ensureLoaded();
    const t = Number(at) || now();
    let st = ensureState(key, { at: t, channel, characterId });
    let follow = null;
    if (followUpAfterMs !== undefined && followUpAfterMs !== null) {
      const scheduled = scheduleFollowUp(st, { at: t, afterMs: followUpAfterMs });
      if (!scheduled.ok) return { ok: false, code: scheduled.code, error: scheduled.error, ...(scheduled.remainingSilenceMs !== undefined ? { remainingSilenceMs: scheduled.remainingSilenceMs } : {}), ...(scheduled.max ? { max: scheduled.max, followUpsSinceInbound: scheduled.followUpsSinceInbound } : {}) };
      st = scheduled.state;
      follow = { dueAt: scheduled.dueAt, remaining: scheduled.remaining };
    }
    const r = beginWait(st, { at: t, timeoutMs });
    put(String(key), r.state);
    persist();
    armTimer();
    return { ok: true, state: r.state, terminal: r.terminal, code: r.code, waitMs: r.waitMs, deadlineAt: r.deadlineAt, silenceDeadlineAt: r.silenceDeadlineAt, remainingSilenceMs: r.remainingSilenceMs, follow };
  }

  function beginWaitAsync(key, opts = {}) {
    const k = String(key ?? '');
    if (waiters.has(k)) {
      return Promise.resolve({ ok: false, code: 'ALREADY_WAITING', error: '该会话已有一个等待中的调用，请等它返回' });
    }
    const prep = rawBeginWait(k, opts);
    if (!prep.ok) return Promise.resolve(prep);
    if (prep.terminal) {
      // 立刻到期：closed 或剩余静默为 0 → 走一次 tick 让 evaluate 正式静默结束。
      if (prep.code === 'CONVERSATION_CLOSED') {
        return Promise.resolve({ ok: true, terminal: true, reason: 'closed', code: 'CONVERSATION_CLOSED', events: [], state: describeState(get(k)) });
      }
      tick();
      const after = get(k);
      return Promise.resolve({
        ok: true, terminal: true, reason: 'silence-expired', code: 'SILENCE_EXPIRED', events: [], state: describeState(after),
        message: '连续 5 分钟没有新消息：本轮已静默结束，不要发消息，直接结束本回合。',
      });
    }
    return new Promise((resolve) => {
      const waiter = { resolve, startedAt: now(), waitDeadlineAt: prep.deadlineAt };
      waiters.set(k, waiter);
      void dispatch(k);
      armTimer();
    });
  }

  function setFollowUp(key, afterMs, { at, requestId = '' } = {}) {
    ensureLoaded();
    const t = Number(at) || now();
    const st = ensureState(key, { at: t });
    const r = scheduleFollowUp(st, { at: t, afterMs, requestId });
    if (r.ok) { put(String(key), r.state); persist(); }
    armTimer();
    return r.ok ? { ok: true, dueAt: r.dueAt, remaining: r.remaining, idempotent: r.idempotent === true } : { ok: false, code: r.code, error: r.error, ...(r.remainingSilenceMs !== undefined ? { remainingSilenceMs: r.remainingSilenceMs } : {}), ...(r.max ? { max: r.max, followUpsSinceInbound: r.followUpsSinceInbound } : {}) };
  }
  function cancelFollowUp(key, { at } = {}) {
    const st = get(key);
    if (!st) return { ok: false, code: 'NO_CONVERSATION' };
    const r = cancelFollowUp(st, { at: at || now() });
    if (r.ok) { put(String(key), r.state); persist(); armTimer(); }
    return { ok: r.ok, code: r.code };
  }
  function lease(key, { at, leaseMs } = {}) {
    const t = Number(at) || now();
    const st = get(key);
    if (!st) return { ok: false, code: 'NO_CONVERSATION', leaseUntil: 0 };
    const r = armLease(st, { at: t, leaseMs });
    if (r.changed) { put(String(key), r.state); persist(); armTimer(); }
    return { ok: true, leaseUntil: r.leaseUntil };
  }
  function close(key, { at, reason = 'closed' } = {}) {
    const st = get(key);
    if (!st) return { ok: false, code: 'NO_CONVERSATION' };
    const r = onClose(st, { at: at || now(), reason });
    if (r.changed) { put(String(key), r.state); persist(); }
    if (waiters.has(String(key))) {
      stats.terminals += 1;
      finishWaiter(String(key), { ok: true, terminal: true, reason: 'closed', code: 'CONVERSATION_CLOSED', events: [], state: describeState(r.state) });
    }
    armTimer();
    return { ok: true, closed: true };
  }
  function snapshot() {
    ensureLoaded();
    return Object.values(store.conversations).map(describeState);
  }
  /** 适配器自轮询等待登记：期间引擎只入队不唤醒；释放后再按规则 dispatch。 */
  function holdWait(key) { adapterWaits.add(String(key ?? '')); }
  function releaseWait(key) {
    const k = String(key ?? '');
    adapterWaits.delete(k);
    if (store?.conversations?.[k]) scheduleSoon(k);
    armTimer();
  }
  /** 适配器自己轮询等待时查看待投递事件（不改状态）。 */
  function peekEvents(key) {
    const st = get(key);
    return st && Array.isArray(st.queue) ? st.queue.map((e) => ({ ...e })) : [];
  }
  /** 适配器把队列事件随工具结果交给模型后，标记已交付（默认全部；传 ids 只清指定）。 */
  function drainQueue(key, { ids = null } = {}) {
    ensureLoaded();
    const k = String(key ?? '');
    const st = store.conversations[k];
    if (!st || !Array.isArray(st.queue) || !st.queue.length) return { ok: true, drained: 0 };
    const before = st.queue.length;
    if (Array.isArray(ids)) {
      const drop = new Set(ids);
      st.queue = st.queue.filter((e) => !drop.has(e.id));
    } else {
      st.queue = [];
    }
    const n = before - st.queue.length;
    if (n > 0) { stats.deliveries += 1; persist(); armTimer(); }
    return { ok: true, drained: n };
  }
  /** 仅供测试与诊断：导出内部统计。 */
  function getStats() { return { ...stats, sleeping, waiting: waiters.size, timerPending: Boolean(timer) }; }
  function start() {
    stopped = false;
    ensureLoaded();
    tick();
    return api;
  }
  function stop() {
    stopped = true;
    if (timer) { clearTimer(timer); timer = null; timerAt = 0; }
    for (const key of [...waiters.keys()]) {
      finishWaiter(key, { ok: false, code: 'RUNTIME_STOPPED', error: '聊天运行时已停止' });
    }
  }

  const api = {
    get, status: (key) => { const st = get(key); return st ? describeState(st) : null; },
    observeInbound, inbound, directed,
    beginWait: beginWaitAsync,
    /** 适配器自己轮询时用：只推进引擎状态（waiting/补发/静默锚点），不注册 runtime 等待者。 */
    beginWaitState: rawBeginWait,
    setFollowUp, cancelFollowUp, armLease: lease, close,
    tick, sweep: tick, start, stop, snapshot, getStats, peekEvents, drainQueue, holdWait, releaseWait,
    remainingSilenceMs: (key, at) => { const st = get(key); return st ? remainingSilenceMs(st, at ?? now()) : 0; },
    silenceDeadlineAt: (key) => { const st = get(key); return st ? silenceDeadlineAt(st) : 0; },
    /** 仅测试用：强制重新从磁盘加载。 */
    _reload: () => { loaded = false; loadedDir = null; timerAt = 0; },
    limits: { DEFAULT_SILENCE_MS, MAX_FOLLOW_UPS },
  };
  return api;
}
