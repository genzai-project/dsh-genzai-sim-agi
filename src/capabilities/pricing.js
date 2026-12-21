/**
 * @file src/capabilities/pricing.js
 * @role 价格匹配（纯函数）：从 manifest.cost.pricing 找最具体的一条；找不到 = 价格未知（fail-closed）。
 * @exports matchPricing, checkPriceKnown, pricingUnknownReason, hasPricingForModel
 */
import { makeError } from './result.js';

function whenMatches(when, params) {
  if (!when) return true;
  if (!params || typeof params !== 'object') return false;
  for (const [key, cond] of Object.entries(when)) {
    const actual = params[key];
    if (typeof cond === 'string') {
      const m = /^(<=|>=)\s*(-?\d+(?:\.\d+)?)$/.exec(cond);
      if (m) {
        if (typeof actual !== 'number' || !Number.isFinite(actual)) return false;
        const n = Number(m[2]);
        if (m[1] === '<=' ? !(actual <= n) : !(actual >= n)) return false;
        continue;
      }
      if (actual !== cond) return false;
    } else if (actual !== cond) return false;
  }
  return true;
}

/**
 * 找最具体的一条 pricing：model 精确 > '*'；when 条件多 > 少；同分按清单顺序。
 * @returns {object|null}
 */
export function matchPricing(cost, modelId, params) {
  const rules = Array.isArray(cost?.pricing) ? cost.pricing : [];
  let best = null;
  let bestScore = -1;
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    if (rule.model !== '*' && rule.model !== modelId) continue;
    if (!whenMatches(rule.when, params)) continue;
    const score = (rule.model === modelId ? 100 : 0) + Object.keys(rule.when || {}).length * 10;
    if (score > bestScore) { best = rule; bestScore = score; }
  }
  return best;
}

/** 某模型（不看具体参数）是否有任何适用规则；用于健康展示 PRICE_UNKNOWN。 */
export function hasPricingForModel(cost, modelId) {
  const rules = Array.isArray(cost?.pricing) ? cost.pricing : [];
  return rules.some((r) => r && (r.model === modelId || r.model === '*'));
}

/**
 * 付费调用前检查价格是否已知。免费 → known:true, pricing:null。
 * @returns {{known:true, pricing:object|null}|{known:false, error:object}}
 */
export function checkPriceKnown(manifest, capabilityId, modelId, params) {
  const cost = manifest?.cost;
  if (!cost || cost.billable !== true) return { known: true, pricing: null };
  const unknown = (why) => ({
    known: false,
    error: makeError('CAPABILITY_PRICE_UNKNOWN', {
      message: `付费适配器 ${manifest.id} 的 ${capabilityId}/${modelId} 价格未知：${why}`,
      hint: '请主人核实官方价格并更新适配器价格表（priceSource/pricedAt），或换本地免费项',
      details: { adapter: manifest.id, model: modelId, reason: why },
    }),
  });
  if (cost.currency !== 'CNY') return unknown('币种不是 CNY');
  if (!Array.isArray(cost.pricing) || cost.pricing.length === 0) return unknown('未声明价格表');
  const rule = matchPricing(cost, modelId, params);
  if (!rule) return unknown('没有匹配当前模型/参数条件的价目');
  if (!Number.isInteger(rule.unitPriceMicros) || rule.unitPriceMicros < 0) return unknown('单价缺失/非法');
  if (!rule.priceSource || !rule.pricedAt) return unknown('缺 priceSource/pricedAt');
  return { known: true, pricing: rule };
}
