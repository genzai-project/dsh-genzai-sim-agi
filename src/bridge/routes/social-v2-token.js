/**
 * @file src/bridge/routes/social-v2-token.js
 * @role home_token：官方余额 + 本地账本（只读）
 * @exports createSocialV2TokenRoutes
 * @note 不返回密钥/账号信息；官方余额失败时仍返回本地用量。
 * @note P62-R7：本地用量/额度/比例/闸门补全七项（主循环/QQ/B站/工作/画画/其他/总额），
 *       加 `alerts`（80% 项，只读，**不写 alert 文件**）与 `peak`（峰谷，只读）；
 *       旧字段 qq/bili/other/total 原样保留，QQ 闸门/发送守卫读的是同一份数据，语义不变。
 */
import { collectAlerts, SCOPES } from '../../token-budget.js';
import { peakWindowFor } from '../../pricing-window.js';

export function createSocialV2TokenRoutes(deps) {
  const {
    tokenLedger, bridgeDailyUsage, bridgeBudgetLimits, evaluateBudget, localDayStart,
    officialBalance, getPricingConfig = () => null, log = () => {},
  } = deps;
  for (const [name, value] of Object.entries({
    tokenLedger, bridgeDailyUsage, bridgeBudgetLimits, evaluateBudget, localDayStart, officialBalance,
  })) {
    if (!value) throw new Error(`createSocialV2TokenRoutes: 缺少依赖 ${name}`);
  }

  function ratiosFor(usage, limits) {
    const out = {};
    for (const scope of SCOPES) {
      const used = usage?.[scope] ?? { cost: 0, tokens: 0 };
      const limit = limits?.[scope] ?? { cny: null, tokens: null };
      out[scope] = {
        cny: limit.cny ? used.cost / limit.cny : null,
        tokens: limit.tokens ? used.tokens / limit.tokens : null,
      };
    }
    return out;
  }

  /** 80% 项：只读收集，不 takeAlert/不落盘（提醒文件归插件写）。 */
  function alertsFor(usage, limits) {
    try {
      return collectAlerts(usage, limits).map((hit) => ({
        scope: hit.scope,
        scopeLabel: hit.scopeLabel,
        unit: hit.unit,
        unitLabel: hit.unitLabel,
        used: hit.used,
        limit: hit.limit,
        ratio: hit.ratio,
        threshold: hit.threshold,
      }));
    } catch (error) {
      log(`[home_token] 收集 80% 项失败：${String(error?.message ?? error).slice(0, 160)}`);
      return [];
    }
  }

  /** 峰谷：纯逻辑 + 当前配置，只读；没有 provider 规则时 known=false（调用方据此不显示）。 */
  function peakNow() {
    try {
      return peakWindowFor({ now: Date.now(), config: getPricingConfig() });
    } catch (error) {
      log(`[home_token] 计算峰谷失败：${String(error?.message ?? error).slice(0, 160)}`);
      return { provider: 'deepseek', peak: false, window: null, discount: null, reason: 'no-rules', source: 'none', known: false, label: '' };
    }
  }

  async function usage(req, res, url, sendJson) {
    if (req.method !== 'GET') {
      sendJson({ ok: false, code: 'TOKEN_METHOD', error: '只支持 GET' }, 405);
      return;
    }
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
    const startedAt = Date.now();
    const local = bridgeDailyUsage();
    const limits = bridgeBudgetLimits();
    const gate = evaluateBudget(local, limits, { scopes: SCOPES });
    let recent = [];
    let ledger = null;
    try {
      recent = tokenLedger.recent(limit).map((item) => ({
        time: item.time,
        key: item.key ?? null,
        turn: item.turn,
        step: item.step,
        retry: item.retry,
        model: item.model ?? null,
        tokens: item.tokens,
        cost: item.cost,
        cacheHit: item.cacheHit,
        cacheMiss: item.cacheMiss,
        cacheWrite: item.cacheWrite,
        output: item.output,
        tier: item.tier,
        estimated: item.estimated === true,
      }));
      ledger = tokenLedger.stats();
    } catch (error) {
      log(`[home_token] 读取本地账本失败：${String(error?.message ?? error).slice(0, 160)}`);
    }
    const official = await officialBalance();
    const zero = { cost: 0, tokens: 0 };
    const usageOut = {};
    for (const scope of SCOPES) usageOut[scope] = local?.[scope] ?? zero;
    sendJson({
      ok: true,
      checkedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
      local: {
        day: local.day ?? null,
        usage: usageOut,
        limits,
        ratios: ratiosFor(local, limits),
        gate: { blocked: gate.blocked, hits: gate.hits },
        alerts: alertsFor(local, limits),
        peak: peakNow(),
        source: local.source ?? 'unknown',
        stale: local.stale === true,
        cutoff: localDayStart(),
      },
      official,
      recent,
      ledger,
      note: '官方余额只读；本地账本按 主循环/QQ/B站/工作/画画/后台其他/总额 七项分账；80% 项只读列出（不写提醒文件）；峰谷按当前配置只读计算。不返回 key 或账号信息。',
    });
  }

  return { usage };
}
