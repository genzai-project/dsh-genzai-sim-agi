/**
 * @file src/wechat/limits.js
 * @role P73-S1：限频 / 冷却 / 每日动作上限的纯计算 + 小型内存限流器（可注入 now、可 reset）
 * @exports WECHAT_DAY_MS, localDayKey, msUntilNextLocalDay, pruneTimestamps, checkSlidingWindow,
 *          checkCooldown, checkSendRate, checkDailyLimit, createWechatLimits
 * @note 为什么纯函数 + 独立小工厂：策略判定要能在测试里注入 now/rng 复现；S4 发送链和 S5 运行时
 *       可以各持有一个内存限流器（进程重启后计数归零是已知且可接受的代价，不落盘、不共享 QQ 状态）。
 * @note 滑动窗口口径：统计 (now - windowMs, now] 内的记录；正好早于 now - windowMs 的记录已过期。
 *       未来时间戳（时钟回拨/脏数据）不计入，避免永久占满窗口。
 * @note 每日上限按「本机本地自然日」重置，retryAfterMs 指向本地次日 00:00。
 */
import { DEFAULT_WECHAT_CONFIG } from './config.js';

export const WECHAT_DAY_MS = 86400000;
const WINDOW_MS = 60000;

function toNow(now) {
  const n = typeof now === 'number' ? now : (now instanceof Date ? now.getTime() : Number.NaN);
  return Number.isFinite(n) ? n : Date.now();
}

/** 本机本地自然日 key：YYYY-MM-DD（用于每日上限的跨天重置）。 */
export function localDayKey(now = Date.now()) {
  const n = toNow(now);
  const d = new Date(n);
  const y = String(d.getFullYear()).padStart(4, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 距离下一个本地自然日 00:00 的毫秒数（已过零点/非法时间回 0 或按当前时刻计算）。 */
export function msUntilNextLocalDay(now = Date.now()) {
  const n = toNow(now);
  const d = new Date(n);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
  return Math.max(0, next - n);
}

/** 过滤出仍在滑动窗口内的有限时间戳（不修改入参）。 */
export function pruneTimestamps(timestamps, now = Date.now(), windowMs = WINDOW_MS) {
  const n = toNow(now);
  const span = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : WINDOW_MS;
  if (!Array.isArray(timestamps)) return [];
  return timestamps.filter((t) => typeof t === 'number' && Number.isFinite(t) && t > n - span && t <= n);
}

/**
 * 纯滑动窗口判定：窗口内已有 limit 条则拒绝，并给出最早一条过期还要等多久。
 * limit <= 0 时一律拒绝（满窗后再等一个窗口，避免 0 上限被误解成不限）。
 */
export function checkSlidingWindow(timestamps, { now = Date.now(), windowMs = WINDOW_MS, limit } = {}) {
  const n = toNow(now);
  const span = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : WINDOW_MS;
  const maxRaw = Number(limit);
  const max = Number.isFinite(maxRaw) ? Math.floor(maxRaw) : Number.NaN;
  const active = pruneTimestamps(timestamps, n, span);
  if (!Number.isFinite(max) || max <= 0) {
    return { allowed: false, used: active.length, remaining: 0, limit: 0, retryAfterMs: span, windowMs: span };
  }
  const used = active.length;
  const remaining = Math.max(0, max - used);
  if (used < max) {
    return { allowed: true, used, remaining, limit: max, retryAfterMs: 0, windowMs: span };
  }
  const oldest = Math.min(...active);
  const retryAfterMs = Math.max(0, Math.ceil(oldest + span - n));
  return { allowed: false, used, remaining: 0, limit: max, retryAfterMs, windowMs: span };
}

/**
 * 冷却判定：上一次动作在 cooldownMs 内则拒绝。
 * lastAt 为空/非法视为没有历史；cooldownMs <= 0 视为无冷却。
 */
export function checkCooldown(lastAt, { now = Date.now(), cooldownMs = 0 } = {}) {
  const n = toNow(now);
  const span = Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : 0;
  if (span === 0 || typeof lastAt !== 'number' || !Number.isFinite(lastAt)) {
    return { allowed: true, retryAfterMs: 0 };
  }
  const remain = lastAt + span - n;
  if (remain > 0) return { allowed: false, retryAfterMs: Math.ceil(remain) };
  return { allowed: true, retryAfterMs: 0 };
}

/**
 * 发送限频（每会话 + 全局，两个都是每分钟滑动窗口）。
 * 先查每会话，再查全局；拒绝时 scope 指明是哪一层，retryAfterMs 是该层的等待时间。
 * 这里只计算，不记录；记录由调用方在真正发出后写入（或使用 createWechatLimits）。
 */
export function checkSendRate({
  now = Date.now(),
  chatTimestamps = [],
  globalTimestamps = [],
  perChatPerMinute = DEFAULT_WECHAT_CONFIG.send.perChatPerMinute,
  globalPerMinute = DEFAULT_WECHAT_CONFIG.send.globalPerMinute,
  windowMs = WINDOW_MS,
} = {}) {
  const chat = checkSlidingWindow(chatTimestamps, { now, windowMs, limit: perChatPerMinute });
  const global = checkSlidingWindow(globalTimestamps, { now, windowMs, limit: globalPerMinute });
  if (!chat.allowed) {
    return {
      allowed: false, reason: 'chat_rate_limited', code: 'WECHAT_RATE_LIMITED', scope: 'per-chat',
      retryAfterMs: chat.retryAfterMs, chat, global,
    };
  }
  if (!global.allowed) {
    return {
      allowed: false, reason: 'global_rate_limited', code: 'WECHAT_RATE_LIMITED', scope: 'global',
      retryAfterMs: global.retryAfterMs, chat, global,
    };
  }
  return {
    allowed: true, reason: '', code: '', scope: '',
    retryAfterMs: 0, chat, global,
  };
}

/**
 * 每日动作上限的纯判定：used（调用方保证是当天计数）达到 maxPerDay 则拒绝。
 * 拒绝时 retryAfterMs = 距本地次日 00:00；maxPerDay <= 0 也一律拒绝（当天都不会放行）。
 */
export function checkDailyLimit({ action = '', used = 0, maxPerDay, now = Date.now() } = {}) {
  const n = toNow(now);
  const count = Number.isFinite(Number(used)) && Number(used) > 0 ? Math.floor(Number(used)) : 0;
  const max = Number(maxPerDay);
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  const remaining = Math.max(0, limit - count);
  if (count < limit) {
    return { allowed: true, reason: '', code: '', action, used: count, maxPerDay: limit, remaining, retryAfterMs: 0 };
  }
  return {
    allowed: false, reason: 'daily_limit', code: 'WECHAT_DAILY_LIMIT', action,
    used: count, maxPerDay: limit, remaining: 0, retryAfterMs: msUntilNextLocalDay(n),
  };
}

/**
 * 小型内存限流器：发送每会话/全局每分钟、群自由插话冷却+每分钟、每日动作计数。
 * 所有判定与记录都通过注入的 now() 取时间；reset() 清空全部状态；
 * 不写文件、不共享 QQ 限流状态。重启后计数归零是设计取舍（不把易失的限频落盘）。
 */
export function createWechatLimits({ now = () => Date.now() } = {}) {
  const clock = () => toNow(typeof now === 'function' ? now() : now);
  let chatSends = new Map();
  let globalSends = [];
  let freeChats = new Map();
  let daily = new Map();

  const getChatSends = (chatKey) => chatSends.get(String(chatKey ?? '')) ?? [];
  const getFree = (chatKey) => freeChats.get(String(chatKey ?? '')) ?? { lastFreeChatAt: null, freeChatTimes: [] };

  return {
    now: clock,

    /** 仅检查不记录；send 传 { perChatPerMinute, globalPerMinute, windowMs? }。 */
    checkSend(chatKey, send = {}) {
      const key = String(chatKey ?? '');
      const at = clock();
      return checkSendRate({
        now: at,
        chatTimestamps: getChatSends(key),
        globalTimestamps: globalSends,
        perChatPerMinute: send.perChatPerMinute ?? DEFAULT_WECHAT_CONFIG.send.perChatPerMinute,
        globalPerMinute: send.globalPerMinute ?? DEFAULT_WECHAT_CONFIG.send.globalPerMinute,
      });
    },

    /** 记录一条已发出的消息（分条后的每一条都调用一次）。 */
    recordSend(chatKey) {
      const key = String(chatKey ?? '');
      const at = clock();
      chatSends.set(key, [...pruneTimestamps(getChatSends(key), at), at]);
      globalSends = [...pruneTimestamps(globalSends, at), at];
    },

    /** 群自由插话闸：cooldownSec（每群上次插话）+ maxRepliesPerMinute（每群每分钟）。 */
    checkFreeChat(chatKey, freeChat = {}) {
      const key = String(chatKey ?? '');
      const at = clock();
      const state = getFree(key);
      const cooldownSec = Number(freeChat.cooldownSec ?? DEFAULT_WECHAT_CONFIG.group.freeChat.cooldownSec);
      const cooldownMs = Number.isFinite(cooldownSec) && cooldownSec > 0 ? Math.round(cooldownSec * 1000) : 0;
      const cool = checkCooldown(state.lastFreeChatAt, { now: at, cooldownMs });
      if (!cool.allowed) {
        return {
          allowed: false, reason: 'free_chat_cooldown', code: 'WECHAT_FREE_CHAT_COOLDOWN',
          retryAfterMs: cool.retryAfterMs,
        };
      }
      const limit = freeChat.maxRepliesPerMinute ?? DEFAULT_WECHAT_CONFIG.group.freeChat.maxRepliesPerMinute;
      const win = checkSlidingWindow(state.freeChatTimes, { now: at, windowMs: WINDOW_MS, limit });
      if (!win.allowed) {
        return {
          allowed: false, reason: 'free_chat_rate_limited', code: 'WECHAT_RATE_LIMITED',
          retryAfterMs: win.retryAfterMs, used: win.used,
        };
      }
      return {
        allowed: true, reason: '', code: '', retryAfterMs: 0, used: win.used,
        cooldownMs, maxRepliesPerMinute: win.limit,
      };
    },

    /** 记录一次自由插话（只有真正醒并准备回复时调用）。 */
    recordFreeChat(chatKey) {
      const key = String(chatKey ?? '');
      const at = clock();
      const state = getFree(key);
      const times = [...pruneTimestamps(state.freeChatTimes, at), at];
      freeChats.set(key, { lastFreeChatAt: at, freeChatTimes: times });
    },

    /** 每日上限检查；跨自然日自动按 0 计；maxPerDay <= 0 一律拒绝。 */
    checkDaily(action, maxPerDay = 0) {
      const name = String(action ?? '');
      const at = clock();
      const day = localDayKey(at);
      const rec = daily.get(name);
      const used = rec && rec.day === day ? rec.count : 0;
      const result = checkDailyLimit({ action: name, used, maxPerDay, now: at });
      return { ...result, day };
    },

    /** 记录一次每日动作（成功执行后调用）；返回当前计数。 */
    recordDaily(action) {
      const name = String(action ?? '');
      const at = clock();
      const day = localDayKey(at);
      const rec = daily.get(name);
      const count = (rec && rec.day === day ? rec.count : 0) + 1;
      daily.set(name, { day, count });
      return { action: name, day, used: count };
    },

    /** 清空全部内存计数（测试/关停子系统时用）。 */
    reset() {
      chatSends = new Map();
      globalSends = [];
      freeChats = new Map();
      daily = new Map();
    },

    /** 只读快照：给诊断/测试看当前计数，不暴露可变引用。 */
    snapshot() {
      const at = clock();
      const day = localDayKey(at);
      const dailyOut = {};
      for (const [name, rec] of daily) dailyOut[name] = rec.day === day ? rec.count : 0;
      return {
        now: at,
        chatSends: Object.fromEntries([...chatSends].map(([key, list]) => [key, pruneTimestamps(list, at).length])),
        globalSends: pruneTimestamps(globalSends, at).length,
        daily: dailyOut,
      };
    },
  };
}
