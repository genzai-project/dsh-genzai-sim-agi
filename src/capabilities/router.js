/**
 * @file src/capabilities/router.js
 * @role 确定性能力路由（纯函数）：守卫 → 候选/显式/默认 → 本地优先 → 回退 → 付费来源/价格 → 媒体/上限。
 * @exports routeCapability, guardDecision, selectGrant, grantProblem, sortCandidates, modelFor
 * @note 输入 origin 由宿主可信上下文推导；这里绝不读取任何由模型传入的来源/预算字段。
 */
import { MODEL_CAPABILITIES, CAPABILITY_MODES, DEFAULT_MODES, ORIGINS } from './constants.js';
import { makeError, truncate } from './result.js';
import { validateCapabilityParams, validateMediaPolicy, validateModelLimits, isPlainObject } from './params.js';
import { checkPriceKnown } from './pricing.js';
import { healthReasonsText } from './health.js';

/** 统一出口守卫（同源）：睡眠 → profile/consumer → intent → selfWork。返回 error 或 null。 */
export function guardDecision({ lifeSleeping = false, profile = 'main', consumer = 'main', selfWorkActive = false, intentActive = false } = {}) {
  if (lifeSleeping === true) return makeError('CAPABILITY_DENIED_SLEEPING');
  if (String(profile) !== 'main' || String(consumer) !== 'main') return makeError('CAPABILITY_DENIED_SCOPE', { message: '统一能力入口只给主循环（main）' });
  if (intentActive === true) {
    return makeError('CAPABILITY_DENIED_SCOPE', { message: '自主意图回合不在能力白名单内（未放行前一律拒绝）', hint: '自选/意图回合不能使用 home_capability；等主人回合再试', details: { guard: 'intent' } });
  }
  if (selfWorkActive === true) {
    return makeError('CAPABILITY_DENIED_SCOPE', { message: '自选任务回合不在能力白名单内（未放行前一律拒绝）', hint: '自选/意图回合不能使用 home_capability；等主人回合再试', details: { guard: 'selfWork' } });
  }
  return null;
}

export function sortCandidates(entries) {
  const tier = (e) => {
    const m = e.manifest;
    if (m.origin === 'local' && m.cost.billable === false) return 0;
    if (m.origin === 'dsh' && m.cost.billable === false) return 1;
    if (m.origin === 'dsh' && m.cost.billable === true) return 2;
    if (m.origin === 'cloud') return 3;
    return 9;
  };
  return [...entries].sort((a, b) => (tier(a) - tier(b)) || String(a.manifest.id).localeCompare(String(b.manifest.id)));
}

/** 选模型：显式给了就精确找；否则第一个未弃用（再退回第一个）；models 为空时对非必需能力合成 default。 */
export function modelFor(entry, capabilityId, requestedModel) {
  const cap = (entry?.manifest?.capabilities || []).find((c) => c.id === capabilityId);
  if (!cap) return null;
  const models = Array.isArray(cap.models) ? cap.models : [];
  if (requestedModel) {
    const declared = models.find((m) => m.id === requestedModel);
    if (declared) return declared;
    // P76-FIX-S1：DSH 实时目录里新增的本地 Ollama 模型（manifest 未逐个列出）也允许显式调用；
    // 是否真实存在/可用仍由 DSH 目录与 Ollama 健康探测决定，不在这里编造模型。
    if (cap.dynamicModels === true && typeof requestedModel === 'string' && requestedModel.trim()) {
      return { id: requestedModel.trim(), label: requestedModel.trim(), input: ['text'], output: ['text'], limits: { maxInputChars: 24000, maxInputTokens: 8192, contextWindow: 8192, maxTokens: 2048 } };
    }
    return null;
  }
  if (!models.length) return { id: 'default', label: 'default', input: [], output: [] };
  return models.find((m) => m.deprecated !== true) || models[0];
}

/** 一次性授权静态校验（是否可用于这次调用）。返回 null=可用，否则返回问题码。 */
export function grantProblem(grant, { nowMs, adapterId, capability, model } = {}) {
  if (!isPlainObject(grant)) return 'missing';
  if (grant.revokedAt) return 'revoked';
  if (grant.consumedByTaskId) return 'consumed';
  const exp = Date.parse(String(grant.expiresAt ?? ''));
  if (!Number.isFinite(exp) || exp <= Number(nowMs)) return 'expired';
  if (grant.adapterId !== adapterId) return 'adapter_mismatch';
  if (grant.capability !== capability) return 'capability_mismatch';
  if (grant.model && grant.model !== model) return 'model_mismatch';
  if (!Number.isInteger(grant.maxMicros) || grant.maxMicros <= 0) return 'bad_cap';
  if (grant.createdBy !== 'owner') return 'not_owner';
  return null;
}

export function selectGrant(grants, { nowMs, adapterId, capability, model } = {}) {
  if (!Array.isArray(grants)) return null;
  return grants.find((g) => grantProblem(g, { nowMs, adapterId, capability, model }) === null) || null;
}

// P76-S5：某些能力（唱/歌）没有任何可用适配器时，给出可执行的解释（不拿说话 TTS 冒充）。
const ZERO_CANDIDATE_TEXT = Object.freeze({
  sing: { message: '没有可用的唱歌/歌声合成适配器（未配置）', hint: '本机没有已安装并验活的唱歌模型；说话 TTS 不能冒充唱歌。本地候选需主人确认许可/显存后再安装；云端暂无可用的已核实唱歌 API' },
  song: { message: '没有可用的歌曲/纯音乐生成适配器（未配置）', hint: '本机没有已验活的歌曲生成模型；旧 paint_music 仍走画画兼容路径。本地候选（ACE-Step 1.5 Turbo 等）需主人确认许可/显存后再安装；MiniMax 音乐 API 已不面向新用户开放' },
});

function healthFailure(code, capability, candidates) {
  const lines = candidates.map((e) => ({ adapter: e.manifest.id, state: e.health?.state || 'unconfigured', reasons: healthReasonsText(e.health) || '未检查' }));
  const special = !candidates.length ? ZERO_CANDIDATE_TEXT[capability] : null;
  return {
    ok: false,
    error: makeError(code, {
      details: { candidates: lines.slice(0, 8) },
      ...(special ? { message: special.message } : {}),
      hint: candidates.length ? `候选原因：${lines.slice(0, 3).map((l) => `${l.adapter}=${l.state}${l.reasons ? `（${l.reasons}）` : ''}`).join('；')}` : (special ? special.hint : '请主人配置可用适配器；用 action="list" 看缺什么'),
    }),
  };
}

/**
 * @param {{capability:string, mode?:string, adapter?:string, model?:string, params:object, consumer?:string, origin:string,
 *          preferences?:object, registry:object, budget?:object, now:number, grantId?:string}} input
 * @returns {{ok:true, capability:string, mode:string, adapterId:string, model:string, billable:boolean, pricing:object|null,
 *            grantId:string|null, origin:string, explicit:boolean, automatic:boolean, fallback:string,
 *            alternates:Array<{adapterId:string, model:string}>, entry:object, capabilityDef:object, modelDef:object}
 *          | {ok:false, error:object}}
 */
export function routeCapability(input = {}) {
  const { capability, mode: rawMode, adapter, model, params, consumer = 'main', origin, preferences = {}, registry, budget = {}, now = Date.now(), grantId: trustedGrantId } = input;
  if (!registry || typeof registry.candidates !== 'function') return { ok: false, error: makeError('CAPABILITY_INTERNAL', { providerFallback: false }) };
  if (!MODEL_CAPABILITIES.includes(capability)) return { ok: false, error: makeError('CAPABILITY_UNKNOWN_CAPABILITY') };
  if (!ORIGINS.includes(origin)) return { ok: false, error: makeError('CAPABILITY_INTERNAL', { providerFallback: false }) };
  if (String(consumer) !== 'main') return { ok: false, error: makeError('CAPABILITY_DENIED_SCOPE') };
  const pcheck = validateCapabilityParams(capability, params);
  if (!pcheck.ok) return { ok: false, error: pcheck.error };
  const clean = pcheck.params;
  const mode = rawMode === undefined ? DEFAULT_MODES[capability] : rawMode;
  const allowedModes = CAPABILITY_MODES[capability];
  if (!allowedModes.includes(mode)) {
    return { ok: false, error: makeError('CAPABILITY_MODE_UNSUPPORTED', { message: `${capability} 不支持 mode=${mode}`, hint: `可用模式：${allowedModes.join('/')}`, details: { capability, mode, supported: allowedModes } }) };
  }
  const explicit = adapter !== undefined || model !== undefined;
  const ordered = sortCandidates(registry.candidates({ capability, mode }).filter((e) => e.manifest.kind === 'model'));
  const ready = (e) => e.health?.state === 'ready';

  // 主人偏好默认（默认 = {adapter, model?} 或 adapter 字符串）。
  let pref = null;
  const rawPref = preferences?.defaults?.[capability];
  if (isPlainObject(rawPref) && typeof rawPref.adapter === 'string') pref = { adapter: rawPref.adapter, model: typeof rawPref.model === 'string' ? rawPref.model : undefined };
  else if (typeof rawPref === 'string' && rawPref) pref = { adapter: rawPref };
  let prefEntry = null;
  if (pref) {
    prefEntry = ordered.find((e) => e.manifest.id === pref.adapter) || null;
    if (prefEntry && pref.model && !modelFor(prefEntry, capability, pref.model)) prefEntry = null; // 偏好里的模型不存在 → 按"不在候选中"
  }

  let chosen = null;
  let explicitGiven = false;
  let explained = [];
  if (adapter !== undefined) {
    explicitGiven = true;
    const entry = ordered.find((e) => e.manifest.id === adapter) || null;
    if (!entry) {
      const anyEntry = registry.get?.(adapter) ?? null;
      if (anyEntry && anyEntry.manifest.kind === 'model' && !anyEntry.manifest.capabilities.some((c) => c.id === capability)) {
        return { ok: false, error: makeError('CAPABILITY_ADAPTER_NOT_FOUND', { message: `适配器 ${adapter} 不提供能力 ${capability}`, details: { adapter, capability } }) };
      }
      if (anyEntry && anyEntry.manifest.kind === 'model' && anyEntry.manifest.capabilities.some((c) => c.id === capability) && !ready(anyEntry) && anyEntry.health?.state === 'ready') {
        // unreachable (kept for clarity)
      }
      if (anyEntry && anyEntry.manifest.kind === 'model' && anyEntry.manifest.capabilities.some((c) => c.id === capability)) {
        const capDef = anyEntry.manifest.capabilities.find((c) => c.id === capability);
        if (capDef && !(capDef.modes || []).includes(mode)) {
          return { ok: false, error: makeError('CAPABILITY_MODE_UNSUPPORTED', { message: `适配器 ${adapter} 的 ${capability} 不支持 mode=${mode}`, hint: `它支持：${(capDef.modes || []).join('/') || '（无）'}`, details: { adapter, capability, mode, supported: capDef.modes || [] } }) };
        }
      }
      return { ok: false, error: makeError('CAPABILITY_ADAPTER_NOT_FOUND', { message: `没有名为 ${adapter} 的模型适配器支持 ${capability}/${mode}`, hint: '用 action="list" 看候选适配器', details: { adapter, capability, mode } }) };
    }
    if (model !== undefined && !modelFor(entry, capability, model)) {
      return { ok: false, error: makeError('CAPABILITY_ADAPTER_NOT_FOUND', { message: `适配器 ${adapter} 没有模型 ${model}（能力 ${capability}）`, hint: '用 action="list" 看该适配器声明的模型', details: { adapter, capability, model } }) };
    }
    chosen = entry;
  } else if (model !== undefined) {
    const matches = ordered.filter((e) => modelFor(e, capability, model));
    if (!matches.length) return { ok: false, error: makeError('CAPABILITY_ADAPTER_NOT_FOUND', { message: `没有适配器为 ${capability} 声明模型 ${model}`, details: { capability, model } }) };
    if (matches.length > 1) {
      return { ok: false, error: makeError('CAPABILITY_INVALID_ARGS', { message: `模型 ${model} 被多个适配器声明，请同时指定 adapter`, hint: `候选：${matches.map((e) => e.manifest.id).join(' / ')}`, details: { field: 'model', candidates: matches.map((e) => e.manifest.id) } }) };
    }
    chosen = matches[0];
    explicitGiven = true;
  } else if (prefEntry) {
    chosen = prefEntry;
  } else {
    // 自动选择：只在免费适配器里按本地优先序找第一个 ready 的；付费必须有显式/偏好/回退，绝不自动走云。
    const free = ordered.filter((e) => e.manifest.cost.billable !== true);
    if (!free.length) {
      const paid = ordered.filter((e) => e.manifest.cost.billable === true);
      if (paid.length) {
        return {
          ok: false,
          error: makeError('CAPABILITY_NOT_CONFIGURED', {
            message: `${capability} 没有本地免费适配器；付费适配器必须由主人显式选择/设默认并启用额度`,
            hint: paid.some(ready) ? '请主人显式指定付费 adapter（并设三档额度、启用）或换本地免费项' : '没有可用的本地适配器；请主人到能力页配置',
            details: { candidates: paid.map((e) => ({ adapter: e.manifest.id, state: e.health?.state || 'unconfigured', reasons: healthReasonsText(e.health) || '未检查' })) },
          }),
        };
      }
      return healthFailure('CAPABILITY_NOT_CONFIGURED', capability, []);
    }
    chosen = free.find(ready) || null;
    if (!chosen) {
      const state = free.some((e) => (e.health?.state || 'unconfigured') === 'unconfigured') ? 'CAPABILITY_NOT_CONFIGURED' : 'CAPABILITY_UNAVAILABLE';
      return healthFailure(state, capability, free);
    }
  }

  const fallback = ['local-only', 'include-paid'].includes(preferences?.fallback?.[capability]) ? preferences.fallback[capability] : 'none';

  // 选中项健康不 ready：显式指定不换家；偏好默认只在主人显式开回退时换；自动选择上面已处理。
  if (!ready(chosen)) {
    // 付费适配器健康为 unconfigured 若是价格未知所致：run 必须先回 CAPABILITY_PRICE_UNKNOWN（契约 §2.4），
    // 不能只回笼统的 NOT_CONFIGURED（两者都在发请求前拒绝）。
    if (chosen.manifest.cost.billable === true) {
      const mdForPrice = modelFor(chosen, capability, explicit ? model : (prefEntry === chosen ? pref?.model : undefined));
      const price = checkPriceKnown(chosen.manifest, capability, mdForPrice?.id || '', clean);
      if (!price.known) return { ok: false, error: price.error };
    }
    if (explicitGiven) {
      const state = chosen.health?.state === 'unconfigured' ? 'CAPABILITY_NOT_CONFIGURED' : 'CAPABILITY_UNAVAILABLE';
      const err = healthFailure(state, capability, [chosen]).error;
      err.details = { ...(err.details || {}), adapter: chosen.manifest.id };
      return { ok: false, error: err };
    }
    if (fallback === 'none') {
      const state = chosen.health?.state === 'unconfigured' ? 'CAPABILITY_NOT_CONFIGURED' : 'CAPABILITY_UNAVAILABLE';
      const err = healthFailure(state, capability, [chosen]).error;
      err.details = { ...(err.details || {}), adapter: chosen.manifest.id, fallback: 'none' };
      return { ok: false, error: err };
    }
    explained.push({ adapter: chosen.manifest.id, state: chosen.health?.state || 'unconfigured' });
    const alt = ordered.find((e) => e !== chosen && ready(e)
      && (fallback === 'include-paid' ? (e.manifest.cost.billable !== true || origin === 'owner') : e.manifest.cost.billable !== true));
    if (!alt) {
      const err = healthFailure('CAPABILITY_UNAVAILABLE', capability, [chosen, ...ordered.filter((e) => e !== chosen)]).error;
      err.details = { ...(err.details || {}), fallback, attempts: explained };
      return { ok: false, error: err };
    }
    chosen = alt;
  }

  const modelDef = modelFor(chosen, capability, explicit ? model : (prefEntry === chosen ? pref?.model : undefined));
  if (!modelDef) return { ok: false, error: makeError('CAPABILITY_ADAPTER_NOT_FOUND', { details: { adapter: chosen.manifest.id, capability } }) };
  const mp = validateMediaPolicy(capability, clean, chosen.manifest);
  if (!mp.ok) return { ok: false, error: mp.error };
  const ml = validateModelLimits(capability, modelDef, clean);
  if (!ml.ok) return { ok: false, error: ml.error };
  // manifest models[].params 的枚举/范围（模型自定义参数约束）
  if (isPlainObject(modelDef.params)) {
    for (const [name, spec] of Object.entries(modelDef.params)) {
      const v = clean[name];
      if (v === undefined || !isPlainObject(spec)) continue;
      const bad = (why) => ({ ok: false, error: makeError('CAPABILITY_INVALID_ARGS', { message: `params.${name} ${why}`, details: { field: `params.${name}` } }) });
      if (spec.enum && Array.isArray(spec.enum) && !spec.enum.includes(v)) return bad(`不在模型允许的枚举内（${spec.enum.join('/')}）`);
      if (spec.type === 'number' || spec.type === 'integer') {
        if (typeof v !== 'number' || !Number.isFinite(v)) return bad('必须是数字');
        if (spec.type === 'integer' && !Number.isInteger(v)) return bad('必须是整数');
        if (typeof spec.min === 'number' && v < spec.min) return bad(`不能小于 ${spec.min}`);
        if (typeof spec.max === 'number' && v > spec.max) return bad(`不能大于 ${spec.max}`);
      }
      if (spec.type === 'boolean' && typeof v !== 'boolean') return bad('必须是 boolean');
      if (spec.type === 'string' && typeof v !== 'string') return bad('必须是字符串');
    }
  }

  const billable = chosen.manifest.cost.billable === true;
  let pricing = null;
  let grantId = null;
  if (billable) {
    const grants = Array.isArray(budget?.oneTimeGrants) ? budget.oneTimeGrants : [];
    if (trustedGrantId !== undefined && trustedGrantId !== null) {
      const g = grants.find((x) => x.grantId === trustedGrantId);
      const problem = g ? grantProblem(g, { nowMs: now, adapterId: chosen.manifest.id, capability, model: modelDef.id }) : 'missing';
      if (problem) return { ok: false, error: makeError('CAPABILITY_GRANT_INVALID', { details: { reason: problem, grantId: String(trustedGrantId).slice(0, 64) } }) };
      grantId = g.grantId;
    } else if (origin !== 'owner') {
      // 非主人来源（自选/外部/系统后台）只有主人一次性授权才可付费。
      const g = selectGrant(grants, { nowMs: now, adapterId: chosen.manifest.id, capability, model: modelDef.id });
      if (!g) return { ok: false, error: makeError('CAPABILITY_PAID_NOT_ALLOWED', { details: { origin, adapter: chosen.manifest.id } }) };
      grantId = g.grantId;
    }
    const price = checkPriceKnown(chosen.manifest, capability, modelDef.id, clean);
    if (!price.known) {
      // 媒体策略/上限已查过；价格未知在 estimate/占额之前直接拒（零请求）。
      return { ok: false, error: price.error };
    }
    pricing = price.pricing;
  }

  // 运行期回退候选（仅主人偏好显式开启，且非显式指定时）。
  const alternates = [];
  if (!explicitGiven && fallback !== 'none') {
    for (const e of ordered) {
      if (e === chosen || !ready(e)) continue;
      const eb = e.manifest.cost.billable === true;
      if (eb && (fallback === 'local-only' || origin !== 'owner')) continue;
      const md = modelFor(e, capability, undefined);
      if (!md) continue;
      // 回退候选也要过媒体策略；不合适的跳过。
      if (!validateMediaPolicy(capability, clean, e.manifest).ok) continue;
      alternates.push({ adapterId: e.manifest.id, model: md.id });
    }
  }

  return {
    ok: true,
    capability, mode, adapterId: chosen.manifest.id, model: modelDef.id, billable, pricing, grantId, origin,
    explicit: explicitGiven, automatic: !explicitGiven && !prefEntry, fallback, alternates,
    entry: chosen, capabilityDef: chosen.manifest.capabilities.find((c) => c.id === capability), modelDef, params: clean,
  };
}
