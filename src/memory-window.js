/**
 * @file src/memory-window.js
 * @role P58-R7 最近记忆的分层窗口：久别给「宽」窗、连着聊给「窄」窗
 * @exports RECENT_WINDOW_DEFAULTS, RECENT_WINDOW_MAX_ROUNDS, RECENT_WINDOW_FACES,
 *          normalizeRecentWindowConfig, recentWindowFor, recentWindowMaxChars
 * @depends 无（纯逻辑，不读文件、不写文件、不 import 记忆存储）
 * @note 判定只看两件事：距上一次提示词的毫秒差、是否跨本地日历天。不看会话、不看消息条数。
 *       窗口参数由调用方写进提示词（tick/resume 的 recentLimitChars/maxChars），
 *       这里只算「该给多宽」和「宽窗配多少总长」。
 * @ai 改这里前：① 配置坏了必须回默认、不抛错（页面/提示词都不能因为这崩）；
 *     ② 轮数受渲染器硬顶保护（renderRecentMemorySections 最多 RECENT_WINDOW_MAX_ROUNDS 轮）；
 *     ③ 不要在这里读 config 文件 —— 由调用方把 config 对象递进来。
 */

/** 渲染器（renderRecentMemorySections）单块最多几轮；窗口配置再大也按它收口。 */
export const RECENT_WINDOW_MAX_ROUNDS = 24;

/**
 * 默认窗口。宽：15 分钟以上没说话（含隔夜）就看久一点；窄：连着聊只看刚发生的事。
 * 宽窗默认 16 轮：实测一行约 100 字（时间＋场景＋标题≤60＋id），
 * 12 轮只有约 1.2k 字，撑不满 1500 字预算；16 轮才让 chars 真正成为瓶颈。
 */
export const RECENT_WINDOW_DEFAULTS = Object.freeze({
  gapMinutes: 120,
  wideLimitChars: 1500,
  wideMaxRounds: 16,
  narrowLimitChars: 300,
  narrowMaxRounds: 6,
});

/** 提示词总长：宽窗只在隔夜/久别时出现，给更多额度；窄窗守原来的硬顶。 */
export const RECENT_WINDOW_FACES = Object.freeze({
  tick: Object.freeze({ wideMaxChars: 2400, narrowMaxChars: 1200 }),
  resume: Object.freeze({ wideMaxChars: 3200, narrowMaxChars: 2500 }),
});

/** 主循环 tick/resume 的总长上限（按窗口给）。 */
export function recentWindowMaxChars(face = 'tick', mode = 'narrow') {
  const row = RECENT_WINDOW_FACES[face] || RECENT_WINDOW_FACES.tick;
  return mode === 'wide' ? row.wideMaxChars : row.narrowMaxChars;
}

function intIn(value, fallback, min, max) {
  const n = Number(value);
  // 非数/非正数视为「配错了」，回默认；正数越界才夹到边界。
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 从整份配置里挑出 `characterHome.memory.recent`。
 * 也接受直接把 recent 块传进来（测试/调用方方便）。
 */
function recentBlockOf(config) {
  if (!isPlainObject(config)) return {};
  const home = config.characterHome;
  const memory = isPlainObject(home) ? home.memory : null;
  const recent = isPlainObject(memory) ? memory.recent : null;
  if (isPlainObject(recent)) return recent;
  if (config.gapMinutes !== undefined || config.wideLimitChars !== undefined || config.narrowLimitChars !== undefined) return config;
  if (isPlainObject(config.wide) || isPlainObject(config.narrow)) return config;
  return {};
}

/**
 * 读配置并夹到安全范围；坏值（字符串/负数/NaN/超大）一律回默认。
 * @returns {{gapMinutes:number, wideLimitChars:number, wideMaxRounds:number,
 *            narrowLimitChars:number, narrowMaxRounds:number}}
 */
export function normalizeRecentWindowConfig(config) {
  const raw = recentBlockOf(config);
  const wide = isPlainObject(raw.wide) ? raw.wide : {};
  const narrow = isPlainObject(raw.narrow) ? raw.narrow : {};
  const d = RECENT_WINDOW_DEFAULTS;
  return {
    // 5 分钟～1 天：再小就是「一直宽」，再大就永远宽。
    gapMinutes: intIn(raw.gapMinutes, d.gapMinutes, 5, 24 * 60),
    wideLimitChars: intIn(raw.wideLimitChars ?? wide.limitChars, d.wideLimitChars, 200, 6000),
    wideMaxRounds: intIn(raw.wideMaxRounds ?? wide.maxRounds, d.wideMaxRounds, 1, RECENT_WINDOW_MAX_ROUNDS),
    narrowLimitChars: intIn(raw.narrowLimitChars ?? narrow.limitChars, d.narrowLimitChars, 80, 2000),
    narrowMaxRounds: intIn(raw.narrowMaxRounds ?? narrow.maxRounds, d.narrowMaxRounds, 1, RECENT_WINDOW_MAX_ROUNDS),
  };
}

function localDayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * 这次该给宽窗还是窄窗。
 * 宽：距上次提示词 ≥ gapMinutes（默认 120 分钟）、或跨了本地日历天、
 *     或没有上次提示词（firstPrompt/0/NaN）。
 * 窄：其余（含「上次时间在未来」这种时钟漂移，按窄处理，别放宽）。
 * @param {{lastPromptAt?:number|string, now?:number, config?:object}} input
 * @returns {{mode:'wide'|'narrow', limitChars:number, maxRounds:number,
 *            gapMinutes:number, gapMs:number, reason:string}}
 */
export function recentWindowFor({ lastPromptAt = 0, now = Date.now(), config = {} } = {}) {
  const cfg = normalizeRecentWindowConfig(config);
  const nowMs = Number(now);
  const at = Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  const last = Number(lastPromptAt);
  const hasLast = Number.isFinite(last) && last > 0;
  const gapMs = hasLast ? at - last : 0;
  const crossedDay = hasLast && localDayKey(last) !== localDayKey(at);
  const longGap = hasLast && gapMs >= cfg.gapMinutes * 60_000;
  let reason = 'recent';
  if (!hasLast) reason = 'no-last-prompt';
  else if (crossedDay) reason = 'crossed-day';
  else if (longGap) reason = 'gap';
  const wide = !hasLast || crossedDay || longGap;
  return wide
    ? { mode: 'wide', limitChars: cfg.wideLimitChars, maxRounds: cfg.wideMaxRounds, gapMinutes: cfg.gapMinutes, gapMs, reason }
    : { mode: 'narrow', limitChars: cfg.narrowLimitChars, maxRounds: cfg.narrowMaxRounds, gapMinutes: cfg.gapMinutes, gapMs, reason };
}
