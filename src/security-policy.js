/**
 * @file src/security-policy.js
 * @role 安全策略的纯逻辑：开发者模式、临时放行、唯一硬闸（外网可达）怎么判
 * @exports SECURITY_MODE_VERSION, DEV_MODE_NOTE_MIN_CHARS, EXPOSURE_ACK_MAX_HOURS,
 *          defaultMode, normalizeMode, isDeveloperMode, ackRemainingMs, evaluateGate,
 *          nextDevMode, nextExposureAck
 * @depends (仅 node 内建类型；不读文件、不联网)
 * @note 这个文件只回答「该不该拦」，不负责落盘与审计；落盘在 lib/security-state.js，
 *       探测在 src/exposure-check.js。改判定规则必须同时更新 docs 与 test-security-policy。
 * @ai 改这里前：① 只有「外网可达」允许拦（用户 2026-11-21 定的口径），别把其它检查升级成硬闸；
 *     ② 任何新增字段都要能在 normalizeMode 里容错（旧文件/手改文件不能把页面搞崩）；
 *     ③ 不许把地址、路径、令牌原文写进 reason（report 会回给前端）。
 */

/** 安全模式文件的 schema 版本。加字段不 bump；改字段含义才 bump。 */
export const SECURITY_MODE_VERSION = 1;

/** 开发者模式必须写理由，太短等于没写。 */
export const DEV_MODE_NOTE_MIN_CHARS = 4;

/** 临时放行的上限（小时）：再长就成了「永久关掉防护」。 */
export const EXPOSURE_ACK_MAX_HOURS = 72;

/** 临时放行的默认时长：一次调试通常一下午。 */
export const EXPOSURE_ACK_DEFAULT_HOURS = 24;

const NOTE_MAX_CHARS = 200;

/** 一份完全默认的模式（开发者模式关、无临时放行）。 */
export function defaultMode() {
  return {
    version: SECURITY_MODE_VERSION,
    developerMode: { enabled: false, enabledAt: null, note: '' },
    exposureAck: { until: 0, hours: 0, note: '' },
  };
}

function cleanNote(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX_CHARS);
}

function cleanIso(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const time = Date.parse(text);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * 把磁盘上/请求里的模式对象收敛成可信结构。
 * 旧文件、手改文件、字段缺失、类型不对都在这里兜底，绝不抛错。
 */
export function normalizeMode(raw) {
  const base = defaultMode();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const dev = raw.developerMode && typeof raw.developerMode === 'object' ? raw.developerMode : {};
  const ack = raw.exposureAck && typeof raw.exposureAck === 'object' ? raw.exposureAck : {};
  const until = Number(ack.until);
  const hours = Number(ack.hours);
  return {
    version: SECURITY_MODE_VERSION,
    developerMode: {
      enabled: dev.enabled === true,
      enabledAt: dev.enabled === true ? cleanIso(dev.enabledAt) : null,
      note: cleanNote(dev.note),
    },
    exposureAck: {
      until: Number.isFinite(until) && until > 0 ? Math.floor(until) : 0,
      hours: Number.isFinite(hours) && hours > 0 ? Math.min(EXPOSURE_ACK_MAX_HOURS, Math.floor(hours)) : 0,
      note: Number.isFinite(until) && until > 0 ? cleanNote(ack.note) : '',
    },
  };
}

/** 开发者模式是否开着（容错读取）。 */
export function isDeveloperMode(raw) {
  return normalizeMode(raw).developerMode.enabled === true;
}

/** 临时放行还剩多少毫秒（0 = 没有/已过期）。 */
export function ackRemainingMs(raw, now = Date.now()) {
  const until = normalizeMode(raw).exposureAck.until;
  if (!until) return 0;
  return Math.max(0, until - Number(now || 0));
}

/**
 * 唯一硬闸的判定。
 *
 * 口径（用户 2026-11-21 定）：只有「接口能被本机以外访问到」才拦；
 * 其它检查只报告。`unknown`（探测不到端口/超时）不拦——可用性优先，
 * 但页面必须标「未确认」，不能假装安全。
 *
 * @param {{exposure?:{status?:string,addresses?:Array<object>}, mode?:object, now?:number}} input
 * @returns {{blocked:boolean, code:string, reason:string, hint:string,
 *            exposureStatus:string, devMode:boolean, ackRemainingMs:number}}
 */
export function evaluateGate({ exposure, mode, now = Date.now() } = {}) {
  const normalized = normalizeMode(mode);
  const at = Number(now) || Date.now();
  const status = ['loopback', 'exposed', 'unknown'].includes(String(exposure?.status))
    ? String(exposure.status)
    : 'unknown';
  const devMode = normalized.developerMode.enabled === true;
  const remaining = ackRemainingMs(normalized, at);
  const base = { exposureStatus: status, devMode, ackRemainingMs: remaining };
  if (status !== 'exposed') {
    return { blocked: false, code: '', reason: '', hint: '', ...base };
  }
  const reachable = Array.isArray(exposure?.addresses)
    ? exposure.addresses.filter((item) => item && item.reachable === true).map((item) => String(item.address ?? '')).filter(Boolean)
    : [];
  const where = reachable.length ? reachable.slice(0, 3).join('、') : '本机网卡地址';
  if (devMode) {
    return {
      blocked: false,
      code: 'DEV_MODE_BYPASS',
      reason: `开发者模式已开：${where} 可以访问到界面，按约定不拦截`,
      hint: '开发完成后请关掉开发者模式，让这条硬闸重新生效。',
      ...base,
    };
  }
  if (remaining > 0) {
    return {
      blocked: false,
      code: 'EXPOSURE_ACKED',
      reason: `临时放行中（还剩 ${Math.ceil(remaining / 60000)} 分钟）`,
      hint: '到期后如果仍然外网可达，会重新拦截。',
      ...base,
    };
  }
  return {
    blocked: true,
    code: 'SECURITY_EXPOSED',
    reason: `这个界面不只在你这台电脑上：本机地址 ${where} 也能访问到它`,
    hint: '三条路选一条：① 把 DSH 的监听地址改回 127.0.0.1 并重启；② 只是临时调试，点「临时放行」；③ 正在开发，去「安全与隐私」开开发者模式。',
    ...base,
  };
}

function policyError(code, message, hint) {
  const error = new Error(message);
  error.code = code;
  error.hint = hint;
  return error;
}

/**
 * 校验「开/关开发者模式」的入参。
 * @returns {{enabled:boolean, note:string}}
 */
export function nextDevMode({ enabled, note } = {}) {
  const want = enabled === true;
  const text = cleanNote(note);
  if (want && text.length < DEV_MODE_NOTE_MIN_CHARS) {
    throw policyError(
      'DEV_MODE_NOTE_REQUIRED',
      `开启开发者模式必须写一句理由（至少 ${DEV_MODE_NOTE_MIN_CHARS} 个字）`,
      '理由会记进安全事件里，方便以后回看「当时为什么开」。',
    );
  }
  return { enabled: want, note: text };
}

/**
 * 校验「临时放行」的入参。
 * @returns {{hours:number, note:string}}
 */
export function nextExposureAck({ hours, note } = {}) {
  const value = Number(hours);
  const want = Number.isFinite(value) && value > 0 ? Math.floor(value) : EXPOSURE_ACK_DEFAULT_HOURS;
  if (want < 1 || want > EXPOSURE_ACK_MAX_HOURS) {
    throw policyError(
      'EXPOSURE_ACK_RANGE',
      `临时放行只能在 1–${EXPOSURE_ACK_MAX_HOURS} 小时之间`,
      '长时间放行请改用开发者模式（会一直显示醒目横幅）。',
    );
  }
  const text = cleanNote(note);
  if (text.length < DEV_MODE_NOTE_MIN_CHARS) {
    throw policyError(
      'EXPOSURE_ACK_NOTE_REQUIRED',
      `临时放行也要写一句理由（至少 ${DEV_MODE_NOTE_MIN_CHARS} 个字）`,
      '理由会记进安全事件里。',
    );
  }
  return { hours: want, note: text };
}
