/**
 * @file src/subsystems/energy.js
 * @role 主循环作息/额度行：主动唤醒集合、睡/醒状态归一、能量行纯逻辑
 * @exports MAIN_ENERGY_MODES, PROACTIVE_WAKE_REASONS, ENERGY_LINE_MAX_CHARS,
 *          isProactiveWakeReason, normalizeEnergyMode, energyLineFor
 * @depends (仅标准库；不读盘、不联网、不发 prompt)
 * @note P62-R11：sleep 只停「主动」唤醒（tick/think/heartbeat/recall/self）；
 *       主人消息、命令、请求、信箱、memory-forget、manual、startup、resume、
 *       offline-resume 等仍照常叫醒。能量行只给主循环提示词用，数值来自
 *       tokenBudget 服务（与 home_token 同源：usage/limits/peak），这里只做格式化。
 * @ai 改这个文件前：① 主动集合是行为边界，加理由必须同时改 test-main-energy；
 *     ② 不要在这里读 data/、不要产生路径/令牌；③ 行宽上限 ≤120 字，别写成第二个状态页。
 */

/** 主循环作息状态（存在子系统 state 的 mainEnergyMode 字段）。 */
export const MAIN_ENERGY_MODES = Object.freeze(['awake', 'sleep']);

/**
 * 「主动」唤醒理由（展示/兼容口径；P74-R11 起 energy 不再做唤醒门控，life 生命总闸是唯一睡眠门控）：
 * 只剩仍可能出现的主动来源——自选任务 self、自主意图 intent、主循环节律 rhythm-self/rhythm-active。
 * 旧 tick/think/heartbeat/recall 已退役（不再是唤醒来源）。
 */
export const PROACTIVE_WAKE_REASONS = Object.freeze(['rhythm-self', 'rhythm-active', 'self', 'intent']);

/** 能量行上限（和约定一致；真超了按字段截，不把半句带进提示词）。 */
export const ENERGY_LINE_MAX_CHARS = 120;

export function isProactiveWakeReason(reason) {
  return PROACTIVE_WAKE_REASONS.includes(String(reason ?? '').trim());
}

export function normalizeEnergyMode(value) {
  return String(value ?? '').trim() === 'sleep' ? 'sleep' : 'awake';
}

/** 每项用量/额度归一成 `{cost, tokens}`；缺的按 0，形状不对返回 null。 */
function pairOf(input) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) return null;
  const cost = Number(input.cost ?? input.cny);
  const tokens = Number(input.tokens ?? input.totalTokens);
  return {
    cost: Number.isFinite(cost) && cost > 0 ? cost : 0,
    tokens: Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0,
  };
}

function limitOf(pair) {
  if (!pair) return { cny: 0, tokens: 0 };
  const cny = Number(pair.cny);
  const tokens = Number(pair.tokens);
  return {
    cny: Number.isFinite(cny) && cny > 0 ? cny : 0,
    tokens: Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0,
  };
}

function moneyText(value) {
  return `¥${(Math.max(0, Number(value) || 0)).toFixed(2)}`;
}

/** token 数：≥1 万按「万」保留 1 位小数（3.2万 / 10万），否则原数。 */
function tokensText(value) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  if (n < 10000) return String(n);
  const wan = n / 10000;
  const text = wan >= 100 ? String(Math.round(wan)) : wan.toFixed(1).replace(/\.0$/, '');
  return `${text}万`;
}

function leftTokens(limit, used) {
  return Math.max(0, Number(limit) - Number(used));
}

/**
 * 主循环额度：优先 token 上限（有就用 token 口径），否则人民币上限，都没有写「未设上限」。
 * 没有 usage 对象时（服务没起/测试没传）只写「额度未设置」，不编 0。
 */
function mainQuotaText(used, limit) {
  if (!used) return '今日主循环（额度未设置）';
  const l = limitOf(limit);
  if (l.tokens > 0) {
    return `今日主循环 ${tokensText(used.tokens)}/${tokensText(l.tokens)} token（剩 ${tokensText(leftTokens(l.tokens, used.tokens))}）`;
  }
  if (l.cny > 0) {
    return `今日主循环 ${moneyText(used.cost)}/${moneyText(l.cny)}（剩 ${moneyText(leftTokens(l.cny, used.cost))}）`;
  }
  return `今日主循环 ${tokensText(used.tokens)} token（未设上限）`;
}

/** 总额：与主循环同口径；只写日额度，不写「本月剩余」（当前没有月额度）。 */
function totalQuotaText(used, limit) {
  const l = limitOf(limit);
  if (l.tokens > 0) {
    const u = used ?? { tokens: 0, cost: 0 };
    return `总额 ${tokensText(u.tokens)}/${tokensText(l.tokens)} token（剩 ${tokensText(leftTokens(l.tokens, u.tokens))}）`;
  }
  if (l.cny > 0) {
    const u = used ?? { tokens: 0, cost: 0 };
    return `总额 ${moneyText(u.cost)}/${moneyText(l.cny)}（剩 ${moneyText(leftTokens(l.cny, u.cost))}）`;
  }
  return '总额未设上限';
}

/** 峰谷：只有 known=true（有 provider 规则/手动覆盖）才写，没规则不假装半价。 */
function peakText(peak) {
  if (!peak || typeof peak !== 'object' || peak.known !== true) return '';
  const label = String(peak.label ?? '').trim() || (peak.peak === true ? '高峰' : '空闲（半价）');
  return `当前${label}`;
}

/**
 * 生成一行能量行。例：
 * `【额度】今日主循环 3.2万/10万 token（剩 6.8万）；总额未设上限；当前空闲（半价）；状态：醒。`
 *
 * @param {object} [input]
 * @param {object|null} [input.usage]  normalizeUsage 形状（含 main/total）
 * @param {object|null} [input.limits] normalizeLimits 形状（含 main/total）
 * @param {object|null} [input.peak]   peakWindowFor 的返回
 * @param {'awake'|'sleep'|string} [input.mode] 子系统 state 的 mainEnergyMode
 * @returns {string} ≤ ENERGY_LINE_MAX_CHARS 的一行；字段之间用「；」分隔
 */
export function energyLineFor({ usage = null, limits = null, peak = null, mode = 'awake' } = {}) {
  const source = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : null;
  const limitSource = limits && typeof limits === 'object' && !Array.isArray(limits) ? limits : null;
  const parts = [`【额度】${mainQuotaText(source ? pairOf(source.main) : null, limitSource?.main)}`];
  parts.push(totalQuotaText(source ? pairOf(source.total) : null, limitSource?.total));
  const peakLine = peakText(peak);
  if (peakLine) parts.push(peakLine);
  parts.push(`状态：${normalizeEnergyMode(mode) === 'sleep' ? '睡' : '醒'}`);
  const line = `${parts.join('；')}。`;
  return line.length <= ENERGY_LINE_MAX_CHARS ? line : line.slice(0, ENERGY_LINE_MAX_CHARS);
}
