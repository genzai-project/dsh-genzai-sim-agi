/**
 * @file src/mobile/pacing.js
 * @role P57-R13 手机端「回话节奏」纯模块：按设备缓冲连续消息，静默窗到了合并成一轮；
 *       超条数/字数立即 flush；每条重置窗口；幂等键按（设备, clientId）记住结果。
 * @exports PACING_DEFAULT_WINDOW_MS, PACING_MIN_WINDOW_MS, PACING_MAX_WINDOW_MS,
 *          PACING_MAX_MESSAGES, PACING_MAX_CHARS, PACING_ACK_TTL_MS, PACING_ACK_LIMIT,
 *          PACING_CONTINUE_HINT, normalizeReplyWindowMs, mergePacedText, createPacingBuffer
 * @depends ./policy.js（normalizeReplyWindowMs 与配置同一口径）
 * @note 纯状态 + 可注入时钟/定时器/回调，不读盘、不联网、不读 DOM。
 *       定时器到点只调用注入的 `onFlush(round)`；失败不抛（记在返回值里），
 *       避免一个设备的发送失败把整个进程带崩。
 *       幂等键只缓存**成功**结果（失败允许原 clientId 重试，不会吞掉主人的话）。
 *       QQ 不进这条链路；只在手机端 `mobile-chat` 用。
 * @ai 改这里前：① 每条新消息必须重置窗口（否则「3 秒静默」变成「3 秒一刀切」）；
 *     ② 合并正文必须写「共 N 条」；③ 收到第二条带图的消息先 flush 上一轮，
 *     保证每轮最多一张图（sendOwner 只吃一张）；④ 不要缓存失败结果。
 */
import { normalizeReplyWindowMs } from './policy.js';

export const PACING_DEFAULT_WINDOW_MS = 3000;
export const PACING_MIN_WINDOW_MS = 1000;
export const PACING_MAX_WINDOW_MS = 10000;
/** 一轮最多合并几条消息；超出立即 flush（宁可分多轮，不无限等）。 */
export const PACING_MAX_MESSAGES = 8;
/** 一轮合并后的正文字数上限（与单条 4000 码点一致）；超出立即 flush。 */
export const PACING_MAX_CHARS = 4000;
/** 幂等缓存：同一设备同一 clientId 10 分钟内重试回同一结果。 */
export const PACING_ACK_TTL_MS = 10 * 60 * 1000;
export const PACING_ACK_LIMIT = 1000;
/**
 * 「她可以选择继续听」：合并后的一轮会在投递提示里附这句话；
 * 不改注册表/五面布局，只是同一轮正文里多一句建议。
 */
export const PACING_CONTINUE_HINT = '主人可能还没说完：如果你觉得他还要说，先回一句「在听」，再 home_subsystem(wait)；确定说完了再正常回。';

export { normalizeReplyWindowMs };

function codepoints(text) {
  return Array.from(String(text ?? ''));
}

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

function nowOf(now) {
  const value = Number(typeof now === 'function' ? now() : now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function ackKey(deviceId, clientId, characterId = '') {
  return `${deviceId}\u0000${clientId}\u0000${characterId}`;
}

/** P58-R13：缓冲与幂等按「设备 + 角色」隔离，两个角色的静默窗互不合并。 */
function bufferKey(deviceId, characterId = '') {
  return `${deviceId}\u0000${characterId}`;
}

/**
 * 合并一轮的正文：单条原样；多条加「共 N 条」头，正文用空行分隔。
 * 纯函数，测试直接调。
 * @param {Array<{text?:string}>} entries
 * @returns {{text:string, count:number, chars:number}}
 */
export function mergePacedText(entries) {
  const list = (Array.isArray(entries) ? entries : [])
    .map((entry) => String(entry?.text ?? '').trim())
    .filter(Boolean);
  const count = list.length;
  if (!count) return { text: '', count: 0, chars: 0 };
  if (count === 1) return { text: list[0], count, chars: codepoints(list[0]).length };
  const text = `【主人连着说了 ${count} 条】\n${list.join('\n\n')}`;
  return { text, count, chars: codepoints(text).length };
}

/**
 * 创建按设备隔离的节奏缓冲。
 *
 * @param {{replyWindowMs?:number, maxMessages?:number, maxChars?:number, now?:Function,
 *   setTimeout?:Function, clearTimeout?:Function, onFlush?:Function,
 *   isTurnActive?:Function, ackTtlMs?:number, ackLimit?:number}} [options]
 *   `replyWindowMs: 0` 表示**立即发**（只给测试/兼容；配置归一永远不会给 0）。
 *   `onFlush(round)` 由调用方接到 consoleChat.sendOwner；可异步。
 * @returns {object} note/stateFor/flush/flushAll/snapshot/dispose
 */
export function createPacingBuffer(options = {}) {
  const rawWindow = Number(options.replyWindowMs);
  const windowMs = rawWindow === 0 ? 0 : normalizeReplyWindowMs(options.replyWindowMs, PACING_DEFAULT_WINDOW_MS);
  const limitMessages = clampInt(options.maxMessages, PACING_MAX_MESSAGES, 1, 64);
  const limitChars = clampInt(options.maxChars, PACING_MAX_CHARS, 64, 4000);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const schedule = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const unschedule = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const onFlush = typeof options.onFlush === 'function' ? options.onFlush : null;
  const isTurnActive = typeof options.isTurnActive === 'function' ? options.isTurnActive : null;
  const ackTtlMs = clampInt(options.ackTtlMs, PACING_ACK_TTL_MS, 1_000, 60 * 60 * 1000);
  const ackLimit = clampInt(options.ackLimit, PACING_ACK_LIMIT, 16, 10_000);

  /** `${deviceId}\0${characterId}` → {deviceId,characterId,entries:[...], timer, flushAt, startedAt} */
  const buffers = new Map();
  /** `${deviceId}\0${clientId}\0${characterId}` → {at, value}（只放成功结果） */
  const acks = new Map();
  let seq = 0;
  let disposed = false;

  function pruneAcks(at) {
    for (const [key, item] of acks) {
      if (at - Number(item?.at ?? 0) > ackTtlMs) acks.delete(key);
    }
    while (acks.size > ackLimit) acks.delete(acks.keys().next().value);
  }

  function rememberAck(deviceId, clientId, characterId, value, at) {
    const key = ackKey(deviceId, clientId, characterId);
    acks.delete(key);
    acks.set(key, { at, value });
    while (acks.size > ackLimit) acks.delete(acks.keys().next().value);
  }

  function clearTimer(state) {
    if (!state?.timer) return;
    try { unschedule(state.timer); } catch {}
    state.timer = null;
  }

  function stateOf(deviceId, characterId = '') {
    const state = buffers.get(bufferKey(String(deviceId), String(characterId ?? '')));
    if (!state || !state.entries.length) return null;
    return state;
  }

  function charsOf(state) {
    return state.entries.reduce((sum, entry) => sum + codepoints(entry.text).length, 0);
  }

  function buildRound(state, reason) {
    const entries = state.entries.map((entry) => ({ ...entry }));
    const merged = mergePacedText(entries);
    const imageEntry = entries.find((entry) => entry.image);
    // P65-R8：文件与图片同口径，每轮最多一个；路径只在移动端记录里（不广播）。
    const fileEntry = entries.find((entry) => entry.file);
    return {
      id: `pace-${nowOf(now).toString(36)}-${++seq}`,
      deviceId: state.deviceId,
      characterId: state.characterId || '',
      entries,
      clientIds: entries.map((entry) => entry.clientId),
      count: entries.length,
      chars: merged.chars,
      text: merged.text,
      image: imageEntry ? imageEntry.image : null,
      imageCount: entries.filter((entry) => entry.image).length,
      file: fileEntry ? fileEntry.file : null,
      fileCount: entries.filter((entry) => entry.file).length,
      reason: String(reason || 'window'),
      steer: isTurnActive ? isTurnActive() === true : false,
      at: nowOf(now),
      startedAt: state.startedAt,
    };
  }

  /**
   * 把当前设备的缓冲合并成一轮并交给 `onFlush`。
   * @returns {Promise<{ok:true, round:object|null, result?:object}|{ok:false, round:object, code:string,error:string,hint:string}>}
   */
  async function flush(deviceId, reason = 'manual', characterId = '') {
    const id = String(deviceId ?? '').trim();
    const chKey = String(characterId ?? '');
    const state = stateOf(id, chKey);
    if (!state) return { ok: true, round: null };
    clearTimer(state);
    buffers.delete(bufferKey(id, chKey));
    const round = buildRound(state, reason);
    let result = null;
    let failure = null;
    if (onFlush) {
      try {
        result = await onFlush(round);
      } catch (error) {
        failure = {
          ok: false,
          code: String(error?.code || 'MOBILE_INTERNAL'),
          error: String(error?.error || error?.message || '合并发送失败'),
          hint: String(error?.hint || '稍后重试'),
        };
      }
    } else {
      failure = fail('MOBILE_INTERNAL', '没有接上发送', '稍后重试');
    }
    if (failure || !result || result.ok !== true) {
      const bad = failure || {
        ok: false,
        code: String(result?.code || 'MOBILE_INTERNAL'),
        error: String(result?.error || '没发出去'),
        hint: String(result?.hint || '稍后重试'),
      };
      // 失败不缓存：允许原 clientId 重试（不能把主人的话吞掉）。
      for (const entry of round.entries) acks.delete(ackKey(id, entry.clientId, round.characterId));
      return { ok: false, round, code: bad.code, error: bad.error, hint: bad.hint };
    }
    const at = nowOf(now);
    for (const entry of round.entries) {
      rememberAck(id, entry.clientId, round.characterId, {
        ok: true,
        buffered: false,
        flushed: true,
        count: round.count,
        clientIds: round.clientIds,
        message: result.message ?? null,
        delivery: result.delivery ?? null,
      }, at);
    }
    return { ok: true, round, result };
  }

  /**
   * 记一条手机消息。每条新消息都重置窗口；超上限立即 flush。
   * @param {{deviceId?:string, clientId?:string, text?:string, image?:object|null, file?:object|null}} input
   */
  async function note(input = {}) {
    const deviceId = String(input.deviceId ?? '').trim();
    const characterId = String(input.characterId ?? '').trim();
    const clientId = String(input.clientId ?? '').trim();
    const text = String(input.text ?? '').trim();
    if (!deviceId) return fail('MOBILE_DEVICE_UNKNOWN', '缺少设备编号', '刷新页面再发');
    if (!clientId) return fail('MOBILE_ENVELOPE_MALFORMED', '缺少消息编号', '刷新页面再发');
    if (!text) return fail('MOBILE_ENVELOPE_MALFORMED', '正文为空', '至少说一句话再发');
    if (disposed) return fail('MOBILE_INTERNAL', '这个窗口刚重建，重发一次', '重试');
    const at = nowOf(now);
    pruneAcks(at);

    let state = stateOf(deviceId, characterId);
    if (state) {
      const existing = state.entries.find((entry) => entry.clientId === clientId);
      if (existing) {
        return {
          ok: true, duplicate: true, buffered: true,
          count: state.entries.length, chars: charsOf(state), flushAt: state.flushAt,
        };
      }
    }
    const cached = acks.get(ackKey(deviceId, clientId, characterId));
    if (cached && at - Number(cached.at) <= ackTtlMs) {
      return { ok: true, duplicate: true, buffered: false, ack: cached.value };
    }

    const image = input.image && typeof input.image === 'object' ? input.image : null;
    const file = input.file && typeof input.file === 'object' ? input.file : null;
    // 每轮最多一张图/一个文件（sendOwner 只接受一个）：同类已存在 → 先把上一轮发出去。
    const hasMedia = Boolean(image || file);
    if (state && hasMedia && state.entries.some((entry) => entry.image || entry.file)) {
      const flushed = await flush(deviceId, image ? 'image' : 'file', characterId);
      if (!flushed.ok) return flushed;
      state = stateOf(deviceId, characterId);
    }
    if (!state) {
      state = { deviceId, characterId, entries: [], timer: null, flushAt: 0, startedAt: at };
      buffers.set(bufferKey(deviceId, characterId), state);
    }
    state.entries.push({ seq: seq++, clientId, text, image, file, at });
    state.flushAt = at + windowMs;

    const count = state.entries.length;
    const chars = charsOf(state);
    if (windowMs === 0 || count > limitMessages || chars > limitChars) {
      const flushed = await flush(deviceId, windowMs === 0 ? 'immediate' : 'limit', characterId);
      if (!flushed.ok) {
        // 主循环关/发送失败：把这一条从失败轮里拿出来不保留（调用方会广播失败）；
        // 返回失败，让手机端把本地占位标成“重试”。
        return flushed;
      }
      return { ok: true, buffered: false, flushed: true, round: flushed.round, result: flushed.result };
    }

    clearTimer(state);
    const timer = schedule(() => { void flush(deviceId, 'window', characterId); }, windowMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    state.timer = timer;
    return { ok: true, buffered: true, count, chars, flushAt: state.flushAt };
  }

  /** 给 status 用的只读快照（不含正文/图片）。 */
  function stateFor(deviceId, characterId = '') {
    const state = stateOf(String(deviceId ?? '').trim(), characterId);
    if (!state) return { buffering: false, count: 0, chars: 0, flushAt: 0, replyWindowMs: windowMs };
    return {
      buffering: true,
      count: state.entries.length,
      chars: charsOf(state),
      flushAt: state.flushAt,
      startedAt: state.startedAt,
      replyWindowMs: windowMs,
    };
  }

  /** 当前缓冲中的 clientId（测试/排障；不含正文）。 */
  function clientIdsFor(deviceId, characterId = '') {
    const state = stateOf(deviceId, characterId);
    return state ? state.entries.map((entry) => entry.clientId) : [];
  }

  async function flushAll(reason = 'all') {
    const results = [];
    for (const state of [...buffers.values()]) {
      results.push(await flush(state.deviceId, reason, state.characterId));
    }
    return results;
  }

  function snapshot() {
    return {
      devices: [...buffers.keys()],
      bufferedMessages: [...buffers.values()].reduce((sum, state) => sum + state.entries.length, 0),
      acks: acks.size,
      replyWindowMs: windowMs,
      maxMessages: limitMessages,
      maxChars: limitChars,
    };
  }

  function dispose() {
    disposed = true;
    for (const state of buffers.values()) clearTimer(state);
    buffers.clear();
    acks.clear();
  }

  return {
    note,
    flush,
    flushAll,
    stateFor,
    clientIdsFor,
    snapshot,
    dispose,
    replyWindowMs: windowMs,
    maxMessages: limitMessages,
    maxChars: limitChars,
    /** 只给测试：查幂等缓存。 */
    ackFor: (deviceId, clientId, characterId = '') => acks.get(ackKey(String(deviceId), String(clientId), String(characterId)))?.value ?? null,
  };
}
