/**
 * @file src/capabilities/budget.js
 * @role 额度（钱闸）纯算法：整数微元、三档上限、先占后调/多退少补、超额暂停、崩溃未决保留、幂等、授权、主人设置校验。
 * @exports tzCalendarKeys, defaultBudget, normalizeBudgetDoc, validateBudgetDoc, defaultPreferences,
 *          normalizePreferences, validatePreferencesDoc, replayLedger, usageFor, budgetView, isPausedActive,
 *          planHold, planSettle, planRelease, planAdjust, grantProblem, selectGrant, GRANT_DEFAULT_TTL_MS
 * @note 全部整数微元（1 CNY = 1,000,000 micros）；不浮点累加；不读盘/不联网/不建计时器；时间只由入参 nowMs 决定。
 */
import {
  MODEL_CAPABILITIES, DEFAULT_LIMITS, MAX_MICROS, GRANT_DEFAULT_TTL_MS, GRANT_MAX_TTL_MS, LEDGER_KINDS,
} from './constants.js';
import { makeError } from './result.js';
import { grantProblem, selectGrant } from './router.js';

export { grantProblem, selectGrant, GRANT_DEFAULT_TTL_MS, GRANT_MAX_TTL_MS };

const DEFAULT_TZ_MINUTES = 480; // Asia/Shanghai（契约 §5.1：本地日历日/月，系统本地时区）

/** 按固定时区偏移（分钟，默认 +480）算本地日历日 YYYY-MM-DD 与月 YYYY-MM。 */
export function tzCalendarKeys(nowMs, tzOffsetMinutes = DEFAULT_TZ_MINUTES) {
  const ms = Number(nowMs);
  const off = Number.isFinite(Number(tzOffsetMinutes)) ? Number(tzOffsetMinutes) : DEFAULT_TZ_MINUTES;
  const d = new Date((Number.isFinite(ms) ? ms : 0) + off * 60_000);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  return { dayKey: `${y}-${mo}-${da}`, monthKey: `${y}-${mo}` };
}

export function defaultBudget(nowIso = '') {
  return {
    schemaVersion: 1,
    currency: 'CNY',
    limits: { ...DEFAULT_LIMITS },
    paidAdapters: {},
    oneTimeGrants: [],
    updatedAt: nowIso,
    updatedBy: 'owner',
    version: 1,
  };
}

export function defaultPreferences(nowIso = '') {
  return { schemaVersion: 1, defaults: {}, fallback: {}, textAssignments: {}, updatedAt: nowIso, updatedBy: 'owner' };
}

function isPlain(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
function validMicros(v) { return isInt(v) && v >= 0 && v <= MAX_MICROS; }
function isoValid(v) { return typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)); }

/** 合并默认值（读盘容错用；校验另做）。 */
export function normalizeBudgetDoc(raw) {
  const base = defaultBudget('');
  if (!isPlain(raw)) return base;
  const limits = isPlain(raw.limits) ? raw.limits : {};
  return {
    schemaVersion: raw.schemaVersion === undefined ? 1 : raw.schemaVersion,
    currency: raw.currency === undefined ? 'CNY' : raw.currency,
    limits: {
      perTaskMicros: limits.perTaskMicros === undefined ? 0 : limits.perTaskMicros,
      dailyMicros: limits.dailyMicros === undefined ? 0 : limits.dailyMicros,
      monthlyMicros: limits.monthlyMicros === undefined ? 0 : limits.monthlyMicros,
    },
    paidAdapters: isPlain(raw.paidAdapters) ? raw.paidAdapters : {},
    oneTimeGrants: Array.isArray(raw.oneTimeGrants) ? raw.oneTimeGrants : [],
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    updatedBy: 'owner',
    version: isInt(raw.version) && raw.version > 0 ? raw.version : 1,
  };
}

/** 校验 budget.json 形状（owner 写路由/启动加载都过）。 */
export function validateBudgetDoc(raw) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!isPlain(raw)) { err('$', '必须是对象'); return { ok: false, errors }; }
  for (const k of Object.keys(raw)) if (!['schemaVersion', 'currency', 'limits', 'paidAdapters', 'oneTimeGrants', 'updatedAt', 'updatedBy', 'version'].includes(k)) err(`$.${k}`, '未知字段');
  if (raw.schemaVersion !== 1) err('$.schemaVersion', '必须为 1');
  if (raw.currency !== 'CNY') err('$.currency', "必须为 'CNY'");
  if (!isPlain(raw.limits)) err('$.limits', '必须是对象');
  else {
    for (const k of Object.keys(raw.limits)) if (!['perTaskMicros', 'dailyMicros', 'monthlyMicros'].includes(k)) err(`$.limits.${k}`, '未知字段');
    for (const k of ['perTaskMicros', 'dailyMicros', 'monthlyMicros']) if (!validMicros(raw.limits[k])) err(`$.limits.${k}`, `必须是 0–${MAX_MICROS} 的整数微元`);
  }
  if (!isPlain(raw.paidAdapters)) err('$.paidAdapters', '必须是对象');
  else for (const [id, v] of Object.entries(raw.paidAdapters)) {
    if (!/^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9_-]*){1,4}$/.test(id)) err(`$.paidAdapters.${id}`, '适配器 id 不合法');
    if (!isPlain(v) || typeof v.enabled !== 'boolean') err(`$.paidAdapters.${id}`, '必须是 {enabled:boolean, updatedAt?}');
  }
  if (!Array.isArray(raw.oneTimeGrants)) err('$.oneTimeGrants', '必须是数组');
  else if (raw.oneTimeGrants.length > 500) err('$.oneTimeGrants', '最多 500 条');
  else raw.oneTimeGrants.forEach((g, i) => {
    const p = `$.oneTimeGrants[${i}]`;
    if (!isPlain(g)) return err(p, '必须是对象');
    for (const k of Object.keys(g)) if (!['grantId', 'adapterId', 'capability', 'model', 'maxMicros', 'expiresAt', 'createdAt', 'createdBy', 'consumedByTaskId', 'revokedAt', 'note'].includes(k)) err(`${p}.${k}`, '未知字段');
    if (typeof g.grantId !== 'string' || !/^grant_[A-Za-z0-9_-]{6,48}$/.test(g.grantId)) err(`${p}.grantId`, '形状不合法');
    if (typeof g.adapterId !== 'string' || !g.adapterId) err(`${p}.adapterId`, '必填');
    if (!MODEL_CAPABILITIES.includes(g.capability)) err(`${p}.capability`, '必须是 8 个模型能力之一');
    if (g.model !== undefined && (typeof g.model !== 'string' || !g.model)) err(`${p}.model`, '可选，非空字符串');
    if (!isInt(g.maxMicros) || g.maxMicros <= 0 || g.maxMicros > MAX_MICROS) err(`${p}.maxMicros`, '必须是正整数微元（封顶）');
    if (!isoValid(g.expiresAt)) err(`${p}.expiresAt`, '必须是 ISO 时间');
    if (!isoValid(g.createdAt)) err(`${p}.createdAt`, '必须是 ISO 时间');
    if (g.createdBy !== 'owner') err(`${p}.createdBy`, "必须为 'owner'");
    if (g.consumedByTaskId !== null && typeof g.consumedByTaskId !== 'string') err(`${p}.consumedByTaskId`, '必须是 null 或 taskId');
    if (g.revokedAt !== null && !isoValid(g.revokedAt)) err(`${p}.revokedAt`, '必须是 null 或 ISO 时间');
    if (g.note !== undefined && (typeof g.note !== 'string' || g.note.length > 200)) err(`${p}.note`, '可选字符串 ≤200');
  });
  if (raw.updatedAt !== '' && !isoValid(raw.updatedAt)) err('$.updatedAt', '必须是 ISO 时间或空串');
  if (raw.updatedBy !== 'owner') err('$.updatedBy', "必须为 'owner'");
  if (!isInt(raw.version) || raw.version < 1) err('$.version', '必须是正整数');
  return { ok: errors.length === 0, errors };
}

/** 合并默认值。 */
export function normalizePreferences(raw) {
  const base = defaultPreferences('');
  if (!isPlain(raw)) return base;
  return {
    schemaVersion: 1,
    defaults: isPlain(raw.defaults) ? raw.defaults : {},
    fallback: isPlain(raw.fallback) ? raw.fallback : {},
    textAssignments: isPlain(raw.textAssignments) ? raw.textAssignments : {},
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    updatedBy: 'owner',
  };
}

/** 校验 preferences 文档（defaults/fallback/textAssignments；未知顶层字段拒绝）。 */
export function validatePreferencesDoc(raw) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!isPlain(raw)) { err('$', '必须是对象'); return { ok: false, errors }; }
  for (const k of Object.keys(raw)) if (!['schemaVersion', 'defaults', 'fallback', 'textAssignments', 'updatedAt', 'updatedBy'].includes(k)) err(`$.${k}`, '未知字段');
  if (raw.schemaVersion !== 1) err('$.schemaVersion', '必须为 1');
  if (!isPlain(raw.defaults)) err('$.defaults', '必须是对象');
  else for (const [cap, v] of Object.entries(raw.defaults)) {
    if (!MODEL_CAPABILITIES.includes(cap)) err(`$.defaults.${cap}`, '不是 8 个模型能力之一');
    const okShape = (typeof v === 'string' && v) || (isPlain(v) && Object.keys(v).every((k) => ['adapter', 'model'].includes(k)) && typeof v.adapter === 'string' && v.adapter && (v.model === undefined || (typeof v.model === 'string' && v.model)));
    if (!okShape) err(`$.defaults.${cap}`, '必须是 adapter 字符串或 {adapter, model?}');
  }
  if (!isPlain(raw.fallback)) err('$.fallback', '必须是对象');
  else for (const [cap, v] of Object.entries(raw.fallback)) {
    if (!MODEL_CAPABILITIES.includes(cap)) err(`$.fallback.${cap}`, '不是 8 个模型能力之一');
    if (!['none', 'local-only', 'include-paid'].includes(v)) err(`$.fallback.${cap}`, '只能是 none/local-only/include-paid');
  }
  if (!isPlain(raw.textAssignments)) err('$.textAssignments', '必须是对象');
  else for (const [k, v] of Object.entries(raw.textAssignments)) {
    if (!['main', 'work', 'background', 'qq', 'wechat', 'bili', 'paint', 'pet', 'default'].includes(k)) { err(`$.textAssignments.${k}`, '未知分配键'); continue; }
    if (k !== 'background' && v === 'default') continue;
    if (!isPlain(v)) { err(`$.textAssignments.${k}`, k === 'background' ? '必须是对象' : '必须是 "default" 或对象'); continue; }
    const assignOk = (o) => o === 'default' || (isPlain(o) && typeof o.provider === 'string' && o.provider && typeof o.model === 'string' && o.model && (o.reasoningEffort === undefined || (typeof o.reasoningEffort === 'string' && o.reasoningEffort.length <= 24)));
    if (k === 'background') {
      for (const [task, a] of Object.entries(v)) {
        if (!['title', 'card', 'persona', 'cardExtract', 'petChat', 'consolidation'].includes(task)) err(`$.textAssignments.background.${task}`, '未知后台任务分配键');
        if (!assignOk(a)) err(`$.textAssignments.background.${task}`, '必须是 "default" 或 {provider, model, reasoningEffort?}');
      }
    } else if (!assignOk(v)) err(`$.textAssignments.${k}`, '必须是 "default" 或 {provider, model, reasoningEffort?}');
  }
  if (raw.updatedAt !== '' && !isoValid(raw.updatedAt)) err('$.updatedAt', '必须是 ISO 时间或空串');
  if (raw.updatedBy !== undefined && raw.updatedBy !== 'owner') err('$.updatedBy', "必须为 'owner'");
  return { ok: errors.length === 0, errors };
}

// ── 账本重放 ──────────────────────────────────────────────────────────────────

function eventBase(ev) {
  const out = { id: String(ev.id), seq: Number.isInteger(ev.seq) ? ev.seq : 0, at: String(ev.at ?? ''), kind: String(ev.kind) };
  for (const k of ['taskId', 'holdId', 'dayKey', 'monthKey', 'adapterId', 'capability', 'model', 'origin', 'grantId', 'ref', 'note']) {
    if (ev[k] !== undefined && ev[k] !== null) out[k] = ev[k];
  }
  if (typeof ev.amountMicros === 'number') out.amountMicros = ev.amountMicros;
  if (typeof ev.estimateMicros === 'number') out.estimateMicros = ev.estimateMicros;
  if (typeof ev.refundMicros === 'number') out.refundMicros = ev.refundMicros;
  if (typeof ev.extraMicros === 'number') out.extraMicros = ev.extraMicros;
  if (typeof ev.releasedMicros === 'number') out.releasedMicros = ev.releasedMicros;
  if (typeof ev.quantity === 'number' || ev.quantity === null) out.quantity = ev.quantity;
  if (typeof ev.unit === 'string') out.unit = ev.unit;
  if (typeof ev.unverified === 'boolean') out.unverified = ev.unverified;
  if (Array.isArray(ev.scopes)) out.scopes = [...ev.scopes];
  return out;
}

function clearOnFor(scopes) {
  // 只有"纯"日/月上限超额才随日历边界自动解除；perTask/grant 超额要等主人处理（调额或显式解除）。
  if (scopes.includes('perTask') || scopes.includes('grant')) return 'owner';
  if (scopes.includes('month')) return 'month';
  if (scopes.includes('day')) return 'day';
  return 'owner';
}

/** 纯重放：重复 id 忽略；未知 kind 忽略；不修改入参。 */
export function replayLedger(events) {
  const state = { eventCount: 0, lastSeq: 0, seenIds: new Set(), tasks: {}, paused: null, kinds: {} };
  const list = Array.isArray(events) ? events : [];
  for (const raw of list) {
    if (!isPlain(raw) || typeof raw.id !== 'string' || !raw.id) continue;
    if (state.seenIds.has(raw.id)) continue;
    const kind = String(raw.kind ?? '');
    if (!LEDGER_KINDS.includes(kind)) continue;
    state.seenIds.add(raw.id);
    state.eventCount += 1;
    if (Number.isInteger(raw.seq) && raw.seq > state.lastSeq) state.lastSeq = raw.seq;
    state.kinds[kind] = (state.kinds[kind] || 0) + 1;
    const taskId = typeof raw.taskId === 'string' ? raw.taskId : '';
    if (kind === 'hold') {
      if (!taskId || state.tasks[taskId]) continue;
      const estimate = Number.isInteger(raw.estimateMicros) ? raw.estimateMicros : (Number.isInteger(raw.amountMicros) ? raw.amountMicros : 0);
      state.tasks[taskId] = {
        taskId, holdId: String(raw.holdId || raw.ref || ''), estimateMicros: estimate, dayKey: raw.dayKey, monthKey: raw.monthKey,
        adapterId: raw.adapterId, capability: raw.capability, model: raw.model, origin: raw.origin, grantId: raw.grantId || null,
        status: 'open', settledMicros: 0, settleDayKey: null, settleMonthKey: null, unverified: false, quantity: null, unit: null,
        refundMicros: 0, extraMicros: 0, overrun: null, adjustments: [], releasedMicros: 0, note: '',
      };
    } else if (kind === 'settle') {
      const t = state.tasks[taskId];
      if (!t || t.status !== 'open') continue;
      t.status = 'settled';
      t.settledMicros = Number.isInteger(raw.amountMicros) ? raw.amountMicros : t.estimateMicros;
      t.settleDayKey = raw.dayKey; t.settleMonthKey = raw.monthKey;
      t.unverified = raw.unverified === true;
      t.refundMicros = Math.max(0, t.estimateMicros - t.settledMicros);
      t.extraMicros = Math.max(0, t.settledMicros - t.estimateMicros);
      t.quantity = typeof raw.quantity === 'number' ? raw.quantity : null;
      t.unit = typeof raw.unit === 'string' ? raw.unit : null;
      t.note = typeof raw.note === 'string' ? raw.note : '';
    } else if (kind === 'release') {
      const t = state.tasks[taskId];
      if (!t || t.status !== 'open') continue;
      t.status = 'released';
      t.releasedMicros = Number.isInteger(raw.amountMicros) ? raw.amountMicros : t.estimateMicros;
      t.note = typeof raw.note === 'string' ? raw.note : '';
    } else if (kind === 'overrun') {
      const t = state.tasks[taskId];
      const scopes = Array.isArray(raw.scopes) && raw.scopes.length ? raw.scopes.filter((s) => ['perTask', 'day', 'month', 'grant'].includes(s)) : ['perTask'];
      if (t) t.overrun = { scopes, at: raw.at, dayKey: raw.dayKey, monthKey: raw.monthKey };
      state.paused = { taskId, scopes, at: raw.at, dayKey: raw.dayKey, monthKey: raw.monthKey, clearOn: clearOnFor(scopes) };
    } else if (kind === 'resume') {
      state.paused = null;
    } else if (kind === 'adjust') {
      const t = state.tasks[taskId];
      if (!t || t.status !== 'settled' || !Number.isInteger(raw.amountMicros)) continue;
      t.adjustments.push({ dayKey: raw.dayKey || t.settleDayKey, monthKey: raw.monthKey || t.settleMonthKey, deltaMicros: raw.amountMicros, at: raw.at, note: raw.note || '' });
    }
    // consume/grant/budget：只做审计，不影响余额（consume 的占用由 hold.grantId 表达，防并发重复用）。
  }
  return state;
}

export function isPausedActive(paused, keys) {
  if (!paused || typeof paused !== 'object') return false;
  if (paused.clearOn === 'day') return paused.dayKey === keys.dayKey;
  if (paused.clearOn === 'month') return paused.monthKey === keys.monthKey;
  return true;
}

export function taskCurrentSettled(task) {
  return (task.settledMicros || 0) + (task.adjustments || []).reduce((sum, a) => sum + a.deltaMicros, 0);
}

/** 当日/当月占用：已结算实际 + 未结算 hold 保留额 + adjust 调整；释放的不计。 */
export function usageFor(state, { dayKey, monthKey } = {}) {
  let daySettledMicros = 0, dayHeldMicros = 0, dayAdjustedMicros = 0, monthSettledMicros = 0, monthHeldMicros = 0, monthAdjustedMicros = 0;
  for (const t of Object.values(state?.tasks || {})) {
    if (t.status === 'settled') {
      if (t.settleDayKey === dayKey) daySettledMicros += t.settledMicros;
      if (t.settleMonthKey === monthKey) monthSettledMicros += t.settledMicros;
      for (const adj of t.adjustments || []) {
        if (adj.dayKey === dayKey) dayAdjustedMicros += adj.deltaMicros;
        if (adj.monthKey === monthKey) monthAdjustedMicros += adj.deltaMicros;
      }
    } else if (t.status === 'open') {
      if (t.dayKey === dayKey) dayHeldMicros += t.estimateMicros;
      if (t.monthKey === monthKey) monthHeldMicros += t.estimateMicros;
    }
  }
  return {
    dayUsedMicros: daySettledMicros + dayHeldMicros + dayAdjustedMicros,
    monthUsedMicros: monthSettledMicros + monthHeldMicros + monthAdjustedMicros,
    daySettledMicros, dayHeldMicros, dayAdjustedMicros, monthSettledMicros, monthHeldMicros, monthAdjustedMicros,
  };
}

function limitsOf(budget) {
  const l = budget?.limits || {};
  return { perTaskMicros: l.perTaskMicros ?? 0, dailyMicros: l.dailyMicros ?? 0, monthlyMicros: l.monthlyMicros ?? 0 };
}

/** 余额/剩余/暂停/已用视图。 */
export function budgetView(state, budget, { nowMs = Date.now(), tzOffsetMinutes = DEFAULT_TZ_MINUTES, dayKey, monthKey } = {}) {
  const keys = dayKey && monthKey ? { dayKey, monthKey } : tzCalendarKeys(nowMs, tzOffsetMinutes);
  const limits = limitsOf(budget);
  const u = usageFor(state, keys);
  const paused = isPausedActive(state?.paused, keys);
  const paidAdapters = isPlain(budget?.paidAdapters) ? budget.paidAdapters : {};
  return {
    ...keys, limits,
    dayUsedMicros: u.dayUsedMicros, monthUsedMicros: u.monthUsedMicros,
    daySettledMicros: u.daySettledMicros, dayHeldMicros: u.dayHeldMicros, monthSettledMicros: u.monthSettledMicros, monthHeldMicros: u.monthHeldMicros,
    dayRemainingMicros: Math.max(0, limits.dailyMicros - u.dayUsedMicros),
    monthRemainingMicros: Math.max(0, limits.monthlyMicros - u.monthUsedMicros),
    capsSet: limits.perTaskMicros > 0 && limits.dailyMicros > 0 && limits.monthlyMicros > 0,
    paidEnabledCount: Object.values(paidAdapters).filter((p) => p && p.enabled === true).length,
    paused: paused,
    pausedInfo: paused ? { ...state.paused } : null,
    openHolds: Object.values(state?.tasks || {}).filter((t) => t.status === 'open').length,
  };
}

function fail(code, opts) { return { ok: false, error: makeError(code, opts) }; }
function failFromError(error) { return { ok: false, error }; }
function baseEvent(state, seqOffset, fields) {
  return { seq: state.lastSeq + 1 + seqOffset, ...fields };
}

/**
 * 原子占额计划（纯）：调用方在临界区内用最新 state 计算，然后把返回的 events 原样追加并 fsync。
 */
export function planHold({ state, budget, nowMs = Date.now(), taskId, holdId, estimateMicros, adapterId, capability, model, origin, grantId = null, tzOffsetMinutes = DEFAULT_TZ_MINUTES }) {
  if (!state || !isPlain(state.tasks)) return fail('CAPABILITY_INTERNAL', { providerFallback: false });
  if (!taskId || !holdId) return fail('CAPABILITY_INTERNAL', { message: '缺少 taskId/holdId', providerFallback: false });
  if (!Number.isSafeInteger(estimateMicros) || estimateMicros < 0) return fail('CAPABILITY_PRICE_UNKNOWN', { message: '估价必须是非负整数微元（不接受浮点/NaN/负数）' });
  const limits = limitsOf(budget);
  for (const k of ['perTaskMicros', 'dailyMicros', 'monthlyMicros']) if (!validMicros(limits[k])) return fail('CAPABILITY_INVALID_ARGS', { message: `额度上限 ${k} 非法`, details: { field: `limits.${k}` } });
  const enabled = budget?.paidAdapters?.[adapterId]?.enabled === true;
  if (!enabled) return fail('CAPABILITY_ADAPTER_DISABLED', { message: `付费适配器 ${adapterId} 未被主人启用`, details: { adapter: adapterId } });
  if (limits.perTaskMicros <= 0 || limits.dailyMicros <= 0 || limits.monthlyMicros <= 0) {
    return fail('CAPABILITY_BUDGET_NOT_SET', { message: '三档额度上限必须都大于 0（默认 0 = 不允许任何付费花费）', details: { limits } });
  }
  const { dayKey, monthKey } = tzCalendarKeys(nowMs, tzOffsetMinutes);
  const view = budgetView(state, budget, { nowMs, tzOffsetMinutes, dayKey, monthKey });
  if (view.paused) {
    return fail('CAPABILITY_BUDGET_OVERRUN', { message: '上一笔实际结算超过预估并触到上限，付费已暂停直到主人处理', details: { scopes: state.paused?.scopes || [], since: state.paused?.at || '', clearsOn: state.paused?.clearOn || 'owner', taskId: state.paused?.taskId || '' } });
  }
  let grant = null;
  if (grantId) {
    grant = (Array.isArray(budget?.oneTimeGrants) ? budget.oneTimeGrants : []).find((g) => g.grantId === grantId) || null;
    const alreadyUsedInLedger = Object.values(state.tasks || {}).some((t) => t.grantId === grantId);
    const problem = alreadyUsedInLedger ? 'consumed' : grantProblem(grant, { nowMs, adapterId, capability, model });
    if (problem) return fail('CAPABILITY_GRANT_INVALID', { details: { reason: problem } });
    if (estimateMicros > grant.maxMicros) {
      return fail('CAPABILITY_BUDGET_EXCEEDED', { message: '预估费用超过一次性授权的封顶金额', hint: '请主人重新当场授权更高封顶，或换本地免费项', details: { scope: 'grant', limitMicros: grant.maxMicros, estimateMicros, remainingMicros: Math.max(0, grant.maxMicros - estimateMicros), shortfallMicros: estimateMicros - grant.maxMicros } });
    }
  }
  if (estimateMicros > limits.perTaskMicros) {
    return fail('CAPABILITY_BUDGET_EXCEEDED', { message: `预估 ${estimateMicros} 微元超过单任务上限 ${limits.perTaskMicros}`, details: { scope: 'perTask', limitMicros: limits.perTaskMicros, estimateMicros, remainingMicros: Math.max(0, limits.perTaskMicros - estimateMicros), shortfallMicros: estimateMicros - limits.perTaskMicros } });
  }
  if (view.dayUsedMicros + estimateMicros > limits.dailyMicros) {
    return fail('CAPABILITY_BUDGET_EXCEEDED', { message: '预估后超出当日额度', hint: '等次日重置或请主人调高每日上限', details: { scope: 'day', limitMicros: limits.dailyMicros, usedMicros: view.dayUsedMicros, estimateMicros, remainingMicros: view.dayRemainingMicros, shortfallMicros: view.dayUsedMicros + estimateMicros - limits.dailyMicros, dayKey } });
  }
  if (view.monthUsedMicros + estimateMicros > limits.monthlyMicros) {
    return fail('CAPABILITY_BUDGET_EXCEEDED', { message: '预估后超出当月额度', hint: '等次月重置或请主人调高每月上限', details: { scope: 'month', limitMicros: limits.monthlyMicros, usedMicros: view.monthUsedMicros, estimateMicros, remainingMicros: view.monthRemainingMicros, shortfallMicros: view.monthUsedMicros + estimateMicros - limits.monthlyMicros, monthKey } });
  }
  const at = new Date(nowMs).toISOString();
  const common = { taskId, holdId, adapterId, capability, model, origin, ...(grant ? { grantId } : {}) };
  const hold = baseEvent(state, 0, eventBase({
    id: `ev_hold_${holdId}`, seq: state.lastSeq + 1, at, kind: 'hold',
    ...common, amountMicros: estimateMicros, estimateMicros, dayKey, monthKey, ref: holdId,
  }));
  const events = [hold];
  if (grant) {
    events.push(baseEvent(state, events.length, eventBase({
      id: `ev_consume_${holdId}`, seq: 0, at, kind: 'consume',
      ...common, amountMicros: estimateMicros, estimateMicros, dayKey, monthKey, ref: grant.grantId,
    })));
  }
  return { ok: true, events, holdId, estimateMicros, grantId: grant ? grant.grantId : null, dayKey, monthKey };
}

function settledTaskCopy(state, taskId, event) {
  const prev = state.tasks[taskId];
  const settledMicros = event.amountMicros;
  const next = {
    ...prev, status: 'settled', settledMicros, settleDayKey: event.dayKey, settleMonthKey: event.monthKey,
    unverified: event.unverified === true, refundMicros: Math.max(0, prev.estimateMicros - settledMicros),
    extraMicros: Math.max(0, settledMicros - prev.estimateMicros), adjustments: [...(prev.adjustments || [])],
  };
  return { ...state, tasks: { ...state.tasks, [taskId]: next } };
}

function overrunScopesAfter(stateAfter, budget, task, settledMicros, dayKey, monthKey) {
  const limits = limitsOf(budget);
  const scopes = [];
  if (settledMicros > limits.perTaskMicros) scopes.push('perTask');
  const u = usageFor(stateAfter, { dayKey, monthKey });
  if (limits.dailyMicros > 0 && u.dayUsedMicros > limits.dailyMicros) scopes.push('day');
  if (limits.monthlyMicros > 0 && u.monthUsedMicros > limits.monthlyMicros) scopes.push('month');
  if (task?.grantId) {
    const g = (budget?.oneTimeGrants || []).find((x) => x.grantId === task.grantId);
    if (g && Number.isInteger(g.maxMicros) && settledMicros > g.maxMicros) scopes.push('grant');
  }
  return scopes;
}

/** 结算计划。重复 settle 返回原结果不二次入账；已 release 的任务不能再 settle。 */
export function planSettle({ state, budget, nowMs = Date.now(), taskId, settledMicros, quantity = null, unit = null, unverified = false, note = '', tzOffsetMinutes = DEFAULT_TZ_MINUTES }) {
  const task = state?.tasks?.[taskId];
  if (!task) return fail('CAPABILITY_TASK_NOT_FOUND', { details: { taskId } });
  if (task.status === 'settled') {
    return { ok: true, duplicate: true, events: [], settledMicros: task.settledMicros, refundMicros: task.refundMicros, extraMicros: task.extraMicros, overrun: Boolean(task.overrun), scopes: task.overrun?.scopes || [] };
  }
  if (task.status === 'released') return fail('CAPABILITY_INTERNAL', { message: '任务已释放，不能再结算', providerFallback: false });
  if (!Number.isSafeInteger(settledMicros) || settledMicros < 0) return fail('CAPABILITY_PRICE_UNKNOWN', { message: '结算金额必须是非负整数微元', details: { field: 'settledMicros' } });
  const { dayKey, monthKey } = tzCalendarKeys(nowMs, tzOffsetMinutes);
  const at = new Date(nowMs).toISOString();
  const refundMicros = Math.max(0, task.estimateMicros - settledMicros);
  const extraMicros = Math.max(0, settledMicros - task.estimateMicros);
  const settle = eventBase({
    id: `ev_settle_${taskId}`, seq: state.lastSeq + 1, at, kind: 'settle', taskId, holdId: task.holdId,
    dayKey, monthKey, adapterId: task.adapterId, capability: task.capability, model: task.model, origin: task.origin,
    ...(task.grantId ? { grantId: task.grantId } : {}),
    amountMicros: settledMicros, estimateMicros: task.estimateMicros, refundMicros, extraMicros,
    quantity: typeof quantity === 'number' && Number.isFinite(quantity) && quantity >= 0 ? quantity : null,
    unit: typeof unit === 'string' ? unit : null, unverified: unverified === true, ref: task.holdId,
    note: typeof note === 'string' ? note.slice(0, 160) : '',
  });
  const events = [settle];
  const after = settledTaskCopy(state, taskId, settle);
  const scopes = overrunScopesAfter(after, budget, task, settledMicros, dayKey, monthKey);
  if (scopes.length) {
    events.push(eventBase({
      id: `ev_overrun_${taskId}`, seq: state.lastSeq + 2, at, kind: 'overrun', taskId, holdId: task.holdId,
      dayKey, monthKey, adapterId: task.adapterId, capability: task.capability, model: task.model, origin: task.origin,
      ...(task.grantId ? { grantId: task.grantId } : {}),
      amountMicros: settledMicros, estimateMicros: task.estimateMicros, scopes, note: `overrun:${scopes.join(',')}`, ref: task.holdId,
    }));
  }
  return { ok: true, duplicate: false, events, settledMicros, refundMicros, extraMicros, overrun: scopes.length > 0, scopes };
}

/** 释放计划（可证未计费/未发请求）。重复 release 幂等；已结算的不能释放。 */
export function planRelease({ state, budget, nowMs = Date.now(), taskId, reason = '', tzOffsetMinutes = DEFAULT_TZ_MINUTES }) {
  const task = state?.tasks?.[taskId];
  if (!task) return fail('CAPABILITY_TASK_NOT_FOUND', { details: { taskId } });
  if (task.status === 'released') return { ok: true, duplicate: true, events: [], refundMicros: task.releasedMicros || task.estimateMicros };
  if (task.status === 'settled') return fail('CAPABILITY_INVALID_ARGS', { message: '任务已结算，不能释放', details: { taskId } });
  const { dayKey, monthKey } = tzCalendarKeys(nowMs, tzOffsetMinutes);
  const at = new Date(nowMs).toISOString();
  const release = eventBase({
    id: `ev_release_${taskId}`, seq: state.lastSeq + 1, at, kind: 'release', taskId, holdId: task.holdId,
    dayKey, monthKey, adapterId: task.adapterId, capability: task.capability, model: task.model, origin: task.origin,
    ...(task.grantId ? { grantId: task.grantId } : {}),
    amountMicros: task.estimateMicros, estimateMicros: task.estimateMicros, refundMicros: task.estimateMicros, releasedMicros: task.estimateMicros,
    quantity: 0, unit: task.unit || null, ref: task.holdId, note: typeof reason === 'string' ? reason.slice(0, 160) : '',
  });
  return { ok: true, duplicate: false, events: [release], refundMicros: task.estimateMicros };
}

/** 主人对账后的调整（仅对已结算任务；append-only 的 adjust 事件，amountMicros=差额，可为负）。 */
export function planAdjust({ state, budget, nowMs = Date.now(), taskId, settledMicros, note = '', tzOffsetMinutes = DEFAULT_TZ_MINUTES }) {
  const task = state?.tasks?.[taskId];
  if (!task) return fail('CAPABILITY_TASK_NOT_FOUND', { details: { taskId } });
  if (task.status !== 'settled') return fail('CAPABILITY_INVALID_ARGS', { message: '只能调整已结算任务；未决 hold 请先结算或释放', details: { taskId, status: task.status } });
  if (!Number.isSafeInteger(settledMicros) || settledMicros < 0) return fail('CAPABILITY_INVALID_ARGS', { message: 'settledMicros 必须是非负整数微元', details: { field: 'settledMicros' } });
  const current = taskCurrentSettled(task);
  const delta = settledMicros - current;
  if (delta === 0) return { ok: true, duplicate: true, events: [], settledMicros: current, deltaMicros: 0 };
  const { dayKey, monthKey } = tzCalendarKeys(nowMs, tzOffsetMinutes);
  const at = new Date(nowMs).toISOString();
  const adjust = eventBase({
    id: `ev_adjust_${taskId}_${(task.adjustments?.length || 0) + 1}`, seq: state.lastSeq + 1, at, kind: 'adjust', taskId, holdId: task.holdId,
    dayKey: task.settleDayKey || dayKey, monthKey: task.settleMonthKey || monthKey,
    adapterId: task.adapterId, capability: task.capability, model: task.model, origin: task.origin,
    ...(task.grantId ? { grantId: task.grantId } : {}),
    amountMicros: delta, estimateMicros: task.estimateMicros, quantity: null,
    note: typeof note === 'string' && note ? note.slice(0, 160) : 'owner adjust', ref: task.holdId,
  });
  return { ok: true, duplicate: false, events: [adjust], settledMicros, deltaMicros: delta };
}
