/**
 * @file src/capabilities/health.js
 * @role 健康三态映射（纯逻辑）：ready / unconfigured / unavailable + reasons[{code,hint}]。
 * @exports evaluateHealth, priceHealth, healthReasonsText, isHealthState
 * @note 实际探测（credentials/http/tcp/file/binary/dsh-service）由宿主注入 `probes.runCheck(check, ctx)`；
 *       适配器可选 `hooks.health(ctx)` 返回 `{state,reasons}` 覆盖；钩子抛错只回 unavailable，不带原始异常。
 */
import { HEALTH_STATES } from './constants.js';
import { hasPricingForModel } from './pricing.js';

const DEFAULT_FAIL = Object.freeze({
  credentials: { state: 'unconfigured', code: 'MISSING_CREDENTIAL' },
  binary: { state: 'unconfigured', code: 'BINARY_NOT_INSTALLED' },
  file: { state: 'unconfigured', code: 'FILE_MISSING' },
  service: { state: 'unavailable', code: 'SERVICE_UNAVAILABLE' },
  'dsh-service': { state: 'unavailable', code: 'DSH_SERVICE_UNAVAILABLE' },
  tcp: { state: 'unavailable', code: 'PORT_UNREACHABLE' },
  http: { state: 'unavailable', code: 'HTTP_UNREACHABLE' },
});

function cleanReason(r) {
  const code = typeof r?.code === 'string' && /^[A-Z][A-Z0-9_]{2,47}$/.test(r.code) ? r.code : 'HEALTH_FAILED';
  const hint = String(r?.hint ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
  return { code, hint: hint || '请主人检查该项依赖' };
}

export function isHealthState(state) { return HEALTH_STATES.includes(state); }

/**
 * @param {{manifest:object, hooks?:object, ctx?:object, probes?:{runCheck:Function}}} input
 * @returns {Promise<{state:string, reasons:Array<{code:string,hint:string}>, checkedAt?:string, source:'hook'|'checks'|'error'}>}
 */
export async function evaluateHealth({ manifest, hooks = {}, ctx = {}, probes = {} } = {}) {
  // 适配器自己的健康钩子（只读、不得发收费请求）优先。
  if (typeof hooks.health === 'function') {
    try {
      const out = await hooks.health({ ...ctx, manifest });
      if (out && typeof out === 'object' && HEALTH_STATES.includes(out.state)) {
        const reasons = Array.isArray(out.reasons) ? out.reasons.map(cleanReason).slice(0, 20) : [];
        return { state: out.state, reasons, source: 'hook' };
      }
      // 钩子没给结论 → 继续按 manifest.health.checks 探测。
    } catch {
      return { state: 'unavailable', reasons: [{ code: 'HEALTH_HOOK_ERROR', hint: '适配器健康检查出错；请主人看诊断或重试' }], source: 'error' };
    }
  }
  const checks = Array.isArray(manifest?.health?.checks) ? manifest.health.checks : [];
  const failed = [];
  for (const check of checks) {
    let result = { ok: true };
    try {
      if (typeof probes.runCheck === 'function') result = await probes.runCheck(check, ctx);
      else if (check.kind === 'credentials') result = { ok: true }; // 无探测器时不臆造失败
      else result = { ok: false };
    } catch {
      result = { ok: false };
    }
    if (result && result.ok === true) continue;
    if (check.required === false) continue;
    const def = DEFAULT_FAIL[check.kind] || DEFAULT_FAIL.service;
    const state = result?.state === 'unavailable' || result?.state === 'unconfigured' ? result.state : (check.missingState ?? def.state);
    failed.push({
      state,
      code: typeof result?.code === 'string' && /^[A-Z][A-Z0-9_]{2,47}$/.test(result.code) ? result.code : def.code,
      hint: String(check.hint || manifest?.health?.fixHint || '请主人检查该项依赖').slice(0, 200),
    });
  }
  if (!failed.length) return { state: 'ready', reasons: [], source: 'checks' };
  // 有"未配置"类缺项时优先让主人先配置；否则是依赖不可达。
  const state = failed.some((f) => f.state === 'unconfigured') ? 'unconfigured' : 'unavailable';
  const seen = new Set();
  const reasons = [];
  for (const f of failed) {
    const key = `${f.code}|${f.hint}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reasons.push({ code: f.code, hint: f.hint });
  }
  return { state, reasons, source: 'checks' };
}

/** 付费适配器价格未知时把健康降为 unconfigured + PRICE_UNKNOWN（契约 §2.4）。 */
export function priceHealth(manifest, health) {
  if (!manifest || manifest.cost?.billable !== true) return health;
  const models = [...new Set((manifest.capabilities || []).flatMap((c) => (c.models || []).map((m) => m.id)))];
  const rulesOk = Array.isArray(manifest.cost.pricing) && manifest.cost.pricing.length > 0;
  const anyUnpriced = models.length > 0 && models.some((id) => !hasPricingForModel(manifest.cost, id));
  if (manifest.cost.currency !== 'CNY' || !rulesOk || anyUnpriced) {
    const reasons = [...(health?.reasons || []), { code: 'PRICE_UNKNOWN', hint: '付费适配器价格未声明完整；主人核价前不会发起任何调用' }];
    return { ...health, state: 'unconfigured', reasons };
  }
  return health;
}

/** 一行原因（给错误 details / list 用；不含路径/密钥）。 */
export function healthReasonsText(health) {
  const reasons = Array.isArray(health?.reasons) ? health.reasons : [];
  if (!reasons.length) return '';
  return reasons.slice(0, 4).map((r) => `${r.code}: ${r.hint}`).join('；').slice(0, 300);
}
