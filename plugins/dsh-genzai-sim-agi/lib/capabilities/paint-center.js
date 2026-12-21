/**
 * @file lib/capabilities/paint-center.js
 * @role P76-S6 R20 画画页只读状态聚合：本地/DSH/已声明云端各来源的模型与就绪、价格单位、三档额度与今日用量、统一作品库最近成品。
 * @exports createPaintCenter
 * @note 只读：不启动服务、不发网络请求、不调用生成；数据来自能力内核 statusReport/registry 与 <DATA_HOME>/capabilities/media/index.json。
 *       未注册的来源（价格未知/无凭据）只在 declared 里如实显示 unconfigured + 原因，绝不冒充可用。
 */
import { listUnifiedWorks } from './paint-media.js';

const TZ_OFFSET_MINUTES = 480;
function dayKeyOf(ms) {
  const d = new Date(Number(ms) + TZ_OFFSET_MINUTES * 60_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function publicPrice(manifest) {
  const c = manifest?.cost || {};
  if (c.billable !== true) return { billable: false, unit: 'request', currency: 'CNY', estimate: c.estimate || 'exact_or_upper_bound' };
  const rows = Array.isArray(c.pricing) ? c.pricing : [];
  const rates = rows.map((r) => Number(r.unitPriceMicros)).filter((n) => Number.isFinite(n));
  const dates = [...new Set(rows.map((r) => String(r.pricedAt || '')).filter(Boolean))];
  return {
    billable: true, unit: String(c.unit || ''), currency: String(c.currency || 'CNY'), estimate: c.estimate,
    minUnitPriceMicros: rates.length ? Math.min(...rates) : null, maxUnitPriceMicros: rates.length ? Math.max(...rates) : null,
    pricedAt: dates.join(','), priceSource: rows.length ? String(rows[0].priceSource || '').slice(0, 300) : '',
  };
}

/**
 * @param {{capabilityService?:object, dataHome:string, now?:Function, declared?:Array<object>}} options
 */
export function createPaintCenter(options = {}) {
  const dataHome = String(options.dataHome || '');
  const now = options.now || Date.now;
  const declared = Array.isArray(options.declared) ? options.declared : [];
  const lanesDef = [{ id: 'image', label: '图片' }, { id: 'video', label: '视频' }];

  async function status({ worksLimit = 12 } = {}) {
    const at = now();
    const todayKey = dayKeyOf(at);
    const svc = options.capabilityService || null;
    let report = null;
    if (svc && typeof svc.statusReport === 'function') { try { report = await svc.statusReport(); } catch { report = null; } }
    const manifests = new Map();
    try { for (const e of (svc?.registry?.all?.() || [])) manifests.set(e.manifest.id, e.manifest); } catch { /* 无注册表 */ }
    const adapters = Array.isArray(report?.adapters) ? report.adapters : [];
    // 今日任务（按固定 +480 时区归日；只取安全字段）。
    const tasks = [];
    try { for (const t of (svc?.store?.listTaskFiles?.() || [])) { if (t && (t.capability === 'image' || t.capability === 'video')) tasks.push(t); } } catch { /* 忽略 */ }
    const lanes = lanesDef.map((lane) => {
      const mine = adapters.filter((a) => Array.isArray(a.capabilities) && a.capabilities.some((c) => c.id === lane.id));
      const today = { dayKey: todayKey, tasks: 0, succeeded: 0, failed: 0, running: 0, settledMicros: 0 };
      for (const t of tasks) {
        if (t.capability !== lane.id) continue;
        let day = '';
        try { day = dayKeyOf(Date.parse(t.createdAt)); } catch { day = ''; }
        if (day !== todayKey) continue;
        today.tasks += 1;
        if (t.state === 'succeeded') today.succeeded += 1;
        else if (t.state === 'failed' || t.state === 'cancelled' || t.state === 'unknown') today.failed += 1;
        else today.running += 1;
        if (t.billable === true && Number.isFinite(Number(t.settledMicros))) today.settledMicros += Number(t.settledMicros);
      }
      return {
        id: lane.id, label: lane.label,
        adapters: mine.map((a) => ({
          id: a.id, displayName: a.displayName, origin: a.origin, billable: a.billable === true,
          enabled: a.enabled === true, health: { state: a.health?.state || 'unconfigured', reasons: a.health?.reasons || [] },
          models: (a.capabilities.find((c) => c.id === lane.id)?.models || []).map((m) => m.id),
          cancel: a.capabilities.find((c) => c.id === lane.id)?.cancel || 'none',
          price: publicPrice(manifests.get(a.id)),
        })),
        declared: declared.filter((d) => d.capability === lane.id).map((d) => ({ ...d })),
        today,
      };
    });
    const bv = report?.budgetView || null;
    const budgetRaw = report?.budget || null;
    return {
      ok: true, checkedAt: new Date(at).toISOString(), dayKey: todayKey,
      lanes,
      budget: bv ? {
        limits: bv.limits, dayUsedMicros: bv.dayUsedMicros, dayHeldMicros: bv.dayHeldMicros, daySettledMicros: bv.daySettledMicros,
        dayRemainingMicros: bv.dayRemainingMicros, monthUsedMicros: bv.monthUsedMicros, monthRemainingMicros: bv.monthRemainingMicros,
        capsSet: bv.capsSet === true, paidEnabledCount: bv.paidEnabledCount || 0, paused: bv.paused === true,
        paidAdapters: (() => { const pa = budgetRaw?.paidAdapters && typeof budgetRaw.paidAdapters === 'object' ? budgetRaw.paidAdapters : {}; return Object.entries(pa).map(([id, v]) => ({ id, enabled: v?.enabled === true })); })(),
      } : null,
      works: (() => { try { return listUnifiedWorks({ dataHome, limit: worksLimit }); } catch { return { ok: false, total: 0, items: [] }; } })(),
      declaredCount: declared.length,
      note: '账本只约束 GENZAI 受控能力通道（home_capability 等经内核的调用）；不覆盖主人在 DSH 或其他软件里的直接消费。只读状态，不含密钥与提示词正文。',
    };
  }
  return { status };
}
