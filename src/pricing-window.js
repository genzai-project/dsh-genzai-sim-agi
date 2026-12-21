/**
 * @file src/pricing-window.js
 * @role 峰谷（错峰计价）纯逻辑：只算「现在算不算高峰」，不读盘、不联网、不写任何文件
 * @exports PEAK_TIME_ZONE, PEAK_DISCOUNT, PEAK_FULL_PRICE, PEAK_OVERRIDES, PEAK_PROVIDERS,
 *          DEEPSEEK_PEAK_WINDOWS, DEFAULT_PEAK_PROVIDER, parseHm, normalizePeakWindows,
 *          normalizeHolidays, normalizePeakOverride, peakWindowFor
 *
 * 口径来源（P62-R7 核对）：DeepSeek 官方价格页
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 *   · 高峰：**北京时间** 周一至周五 09:00–12:00、14:00–18:00；
 *   · 其余时间（夜间 / 周末 / 法定节假日）= 空闲，按半价计（`discount: 0.5`）。
 * 节假日只能在配置里维护（`holidays`，默认空）。列表里没有的日期按普通工作日算——
 * 也就是说「节假日未知时宁可按高峰」，不少算折扣（保守）。
 *
 * 时间口径：本模块用**主机本地时间**（`new Date(now)` 的 getDay/getHours）。
 * 本项目主机是 Asia/Shanghai（P62 实测），所以等价于北京时间；换主机/容器时区不同，
 * 需要调用方先把 `now` 换算好，或把主机时区固定成 Asia/Shanghai。不做时区换算。
 *
 * 其他 provider：配置 `peakWindows`（[{start:'09:00',end:'12:00'}, …] 或 '09:00-12:00' 字符串）
 * 就能复用同一套判定；**没有规则就 `peak:false`、`discount:null`、`known:false`**，
 * 界面据此不显示峰谷行（宁可不显示，也不假装半价）。
 *
 * 手动覆盖：`override: 'peak' | 'offpeak' | ''`（空 = 自动）。
 *
 * 返回：`{provider, peak, window, discount, reason, source, known, label}`
 *   · peak     boolean，现在是否高峰（计价全价）
 *   · window   `{start,end}`：命中的高峰窗口；空闲/无规则时 null
 *   · discount number，1 = 全价；0.5 = 空闲半价；null = 无规则（不假装折扣）
 *   · reason   'peak-window' | 'outside-window' | 'weekend' | 'holiday'
 *              | 'manual-peak' | 'manual-offpeak' | 'no-rules'
 *   · source   'default'（DeepSeek 内置）| 'config'（配置的窗口）| 'override'（手动）| 'none'
 *   · known    true = 有规则可用（界面据此决定显示不显示）
 *   · label    '高峰' | '空闲（半价）' | ''
 */

/** 口径时区（文档用；实现按主机本地时间，主机应固定为 Asia/Shanghai）。 */
export const PEAK_TIME_ZONE = 'Asia/Shanghai';
/** 空闲半价。 */
export const PEAK_DISCOUNT = 0.5;
/** 高峰全价。 */
export const PEAK_FULL_PRICE = 1;
export const PEAK_OVERRIDES = Object.freeze(['', 'peak', 'offpeak']);
export const DEFAULT_PEAK_PROVIDER = 'deepseek';
/** 默认 provider 名单（只有 DeepSeek 有内置峰谷规则）。 */
export const PEAK_PROVIDERS = Object.freeze(['deepseek']);
/** DeepSeek 官方高峰窗口（北京时间，端点左闭右开：09:00 算高峰、12:00 已算空闲）。 */
export const DEEPSEEK_PEAK_WINDOWS = Object.freeze([
  Object.freeze({ start: '09:00', end: '12:00' }),
  Object.freeze({ start: '14:00', end: '18:00' })
]);

const isPlainObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value);

/** `'09:00'` → 540 分钟；非法返回 null。允许 `'24:00'` 当结束点。 */
export function parseHm(text) {
  const match = String(text ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 24 || minutes < 0 || minutes > 59) return null;
  if (hours === 24 && minutes !== 0) return null;
  return hours * 60 + minutes;
}

function hmText(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * 归一化高峰窗口：接受 `{start,end}`、`'09:00-12:00'`、单个对象或数组。
 * 非法条目丢弃；按开始时间排序；端点左闭右开（start ≤ t < end）。
 */
export function normalizePeakWindows(input) {
  const list = Array.isArray(input) ? input : (input == null ? [] : [input]);
  const out = [];
  for (const item of list) {
    let start;
    let end;
    if (typeof item === 'string') {
      const match = item.trim().match(/^(\d{1,2}:\d{2})\s*[-–~]\s*(\d{1,2}:\d{2})$/);
      if (!match) continue;
      start = parseHm(match[1]);
      end = parseHm(match[2]);
    } else if (isPlainObject(item)) {
      start = parseHm(item.start);
      end = parseHm(item.end);
    } else {
      continue;
    }
    if (start == null || end == null || start >= end) continue;
    const window = Object.freeze({ start: hmText(start), end: hmText(end), startMin: start, endMin: end });
    if (!out.some((w) => w.startMin === window.startMin && w.endMin === window.endMin)) out.push(window);
  }
  return out.sort((a, b) => a.startMin - b.startMin);
}

/** 归一化节假日列表：只认 `YYYY-MM-DD`；非法丢弃；去重排序。 */
export function normalizeHolidays(input) {
  const list = Array.isArray(input) ? input : (input == null ? [] : [input]);
  const out = new Set();
  for (const item of list) {
    const text = String(item ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) continue;
    if (Number.isNaN(Date.parse(`${text}T00:00:00`))) continue;
    out.add(text);
  }
  return [...out].sort();
}

/** 手动覆盖：`peak` / `offpeak` / 空（自动）；其他值忽略 = 自动。 */
export function normalizePeakOverride(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return PEAK_OVERRIDES.includes(text) ? text : '';
}

function normalizeProvider(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text || DEFAULT_PEAK_PROVIDER;
}

/** 本地日期 key（YYYY-MM-DD），与 token-budget 的 localDayKey 同口径。 */
function localDayKeyOf(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 取配置里的 `pricing.peak` 段；也接受直接传这一段（或整份 bridge 配置）。 */
function peakSectionOf(config) {
  if (!isPlainObject(config)) return {};
  if (isPlainObject(config.pricing) && isPlainObject(config.pricing.peak)) return config.pricing.peak;
  if (isPlainObject(config.peak)) return config.peak;
  // 直接传了 `pricing.peak` 这一段（没有外层包装）时，按段里的键认出来。
  if (['provider', 'override', 'peakWindows', 'holidays'].some((key) => Object.hasOwn(config, key))) return config;
  return {};
}

function resultOf(provider, fields) {
  return {
    provider,
    peak: fields.peak === true,
    window: fields.window ?? null,
    discount: fields.discount ?? null,
    reason: fields.reason,
    source: fields.source,
    known: fields.known === true,
    label: fields.label ?? ''
  };
}

/**
 * 峰谷判定（纯函数）。
 * @param {{provider?:string, now?:number|Date, config?:object}} [opts]
 *   provider 显式优先；否则取 `config.pricing.peak.provider`；再否则 `deepseek`。
 *   config 可以是整份 bridge 配置、`pricing.peak` 段、或 `{peak:{…}}`。
 * @returns {{provider:string, peak:boolean, window:null|{start:string,end:string}, discount:number|null,
 *            reason:string, source:string, known:boolean, label:string}}
 */
export function peakWindowFor({ provider, now = Date.now(), config = null } = {}) {
  const at = now instanceof Date ? now.getTime() : Number(now);
  const date = new Date(Number.isFinite(at) ? at : NaN);
  if (Number.isNaN(date.getTime())) {
    return resultOf(DEFAULT_PEAK_PROVIDER, { reason: 'no-rules', source: 'none', discount: null, known: false });
  }

  const section = peakSectionOf(config);
  const providerId = normalizeProvider(provider ?? section.provider);
  const override = normalizePeakOverride(section.override);

  // 手动覆盖优先于任何规则：即使 provider 没有规则，主人明确指定也照办。
  if (override === 'peak') {
    return resultOf(providerId, {
      peak: true, discount: PEAK_FULL_PRICE, reason: 'manual-peak', source: 'override', known: true, label: '高峰'
    });
  }
  if (override === 'offpeak') {
    return resultOf(providerId, {
      peak: false, discount: PEAK_DISCOUNT, reason: 'manual-offpeak', source: 'override', known: true, label: '空闲（半价）'
    });
  }

  const configured = normalizePeakWindows(section.peakWindows);
  const holidays = normalizeHolidays(section.holidays);
  let windows;
  let source;
  if (configured.length) {
    windows = configured;
    source = 'config';
  } else if (PEAK_PROVIDERS.includes(providerId)) {
    windows = DEEPSEEK_PEAK_WINDOWS.map((item) => {
      const startMin = parseHm(item.start);
      const endMin = parseHm(item.end);
      return Object.freeze({ start: item.start, end: item.end, startMin, endMin });
    });
    source = 'default';
  } else {
    return resultOf(providerId, { reason: 'no-rules', source: 'none', discount: null, known: false });
  }

  const dayKey = localDayKeyOf(date);
  const weekend = date.getDay() === 0 || date.getDay() === 6;
  const holiday = holidays.includes(dayKey);
  const minutes = date.getHours() * 60 + date.getMinutes();
  const hit = weekend || holiday ? null : windows.find((w) => minutes >= w.startMin && minutes < w.endMin) ?? null;

  if (hit) {
    return resultOf(providerId, {
      peak: true,
      window: { start: hit.start, end: hit.end },
      discount: PEAK_FULL_PRICE,
      reason: 'peak-window',
      source,
      known: true,
      label: '高峰'
    });
  }
  return resultOf(providerId, {
    peak: false,
    discount: PEAK_DISCOUNT,
    reason: holiday ? 'holiday' : weekend ? 'weekend' : 'outside-window',
    source,
    known: true,
    label: '空闲（半价）'
  });
}
