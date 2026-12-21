import { readJsonObject } from '../plugin-utils.js';
import { healthApplicabilityContext, healthEventApplicable } from '../../../../src/health-watch.js';

/**
 * @file lib/routes/misc.js
 * @role 设置页杂项端点：默认值 / 偏好扫描 / 插件体检 / 闸门事件 / 隐私解释
 * @exports createMiscHandlers
 */
export function createMiscHandlers(deps) {
  const {
    json, readBody, readDefaults, preferenceScan,
    scanPluginCompatibility, gateEvents, QQBOT_ROOT, fs, path, explainText,
    readQqConfig = null,
  } = deps;
  for (const [name, value] of Object.entries({
    json, readBody, readDefaults, preferenceScan,
    scanPluginCompatibility, gateEvents, QQBOT_ROOT, fs, path, explainText,
  })) {
    if (!value) throw new Error(`createMiscHandlers: 缺少依赖 ${name}`);
  }

  async function configDefaults(req, res) {
    // 只读：参数中心用它显示「默认：X」和「恢复默认」。返回的是模板/内置默认值。
    json(res, 200, { ok: true, ...readDefaults() });
  }

  async function preferencesScan(req, res, url) {
    if (req.method !== 'GET') { json(res, 405, { ok: false, error: '只支持 GET' }); return; }
    await preferenceScan(req, res, url);
  }

  async function compatScan(req, res) {
    try {
      let version = '';
      try { version = String(JSON.parse(fs.readFileSync(path.join(QQBOT_ROOT, 'package.json'), 'utf8')).version ?? ''); } catch {}
      const report = scanPluginCompatibility({ genzaiVersion: version });
      // 体检结果进闸门事件中心：只记 blocker/high，unknown/info 留在体检报告里，避免噪音。
      for (const issue of report.issues ?? []) {
        if (issue.severity !== 'blocker' && issue.severity !== 'high') continue;
        gateEvents.record({
          gate: 'plugin-compat',
          kind: 'compat',
          event: issue.code,
          action: 'blocked',
          subject: { bundle: issue.evidence?.bundle ?? '', profile: report.profile?.name ?? '' },
          reason: { code: issue.code, message: issue.title },
          impact: issue.impact,
          recommendation: issue.recommendation,
          confidence: issue.confidence,
          dedupeKey: `compat:${issue.code}:${issue.evidence?.bundle ?? ''}`,
          evidence: issue.evidence ?? {},
        });
      }
      json(res, 200, report);
    } catch (error) {
      json(res, 500, {
        ok: false,
        code: 'COMPAT_SCAN_FAILED',
        error: `插件体检失败：${String(error?.message ?? error)}`,
        hint: '先确认 DSH_HOME/profiles 可读；如果刚升级过 DSH，重启 DSH 后再试。',
      });
    }
  }

  /** 当前配置 → 看护事件适用性上下文；读不到配置时 known=false（全部保持适用，不藏真实告警）。 */
  function healthContext() {
    try {
      if (typeof readQqConfig === 'function') {
        const cfg = readQqConfig()?.config;
        if (cfg && typeof cfg === 'object') return healthApplicabilityContext(cfg);
      }
    } catch {}
    return healthApplicabilityContext(null);
  }

  async function gateEventsHandler(req, res, url) {
    if (req.method === 'GET') {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const level = String(url.searchParams.get('level') ?? '').trim();
      const includeAcked = url.searchParams.get('includeAcked') !== '0';
      const listed = gateEvents.list({ limit, level, includeAcked });
      // P77-S7：看护事件带「当前是否适用」，诊断页「需要你处理」据此不显示已停用子系统的历史告警。
      // 其它闸门事件原样返回；原始事件文件只追加不删，这里只在返回值里附带字段。
      const context = healthContext();
      const events = (Array.isArray(listed?.events) ? listed.events : []).map((row) => (
        row && row.gate === 'health' ? { ...row, applicable: healthEventApplicable(row, context) } : row
      ));
      json(res, 200, { ...listed, events, gateEvents: true });
      return;
    }
    if (req.method === 'POST') {
      const body = await readJsonObject(readBody, req);
      const acked = gateEvents.ack(Array.isArray(body.ids) ? body.ids : [], body.action === 'ack-all' || body.all === true);
      json(res, 200, { ok: true, ...acked, ...gateEvents.list({ limit: 50, includeAcked: false }) });
      return;
    }
    json(res, 405, { ok: false, code: 'GATE_EVENTS_METHOD', error: '只支持 GET / POST', hint: '刷新页面后重试' });
  }

  /**
   * P60-R3：看护事件的只读视图（**不新建事件存储**）。
   * 内部还是同一个 `data/gate-events.jsonl`，只把 `gate === 'health'` 的行挑出来；
   * POST 只转发 ack（按 ids 或 dedupeKey），不产生新事件。
   */
  async function healthEventsHandler(req, res, url) {
    if (req.method === 'GET') {
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 5));
      const includeAcked = url.searchParams.get('includeAcked') !== '0';
      // 多看一些再筛：闸门文件里 snowluma/limit 事件很多，只取 limit*10 行可能一条 health 都扫不到。
      // P77-S7：取足量看护事件 → 每条附 applicable（当前适用性）→ 适用的排前、按时间倒序取 limit。
      // 只对适用事件计 counts（含 unacked）：停用/未启用子系统的历史未确认事件不再顶红条或进失败统计；
      // 原始事件不删、ack 不改写；重新启用后仍未确认的真实断线会自动重新适用。
      const listed = gateEvents.list({ limit: 500, includeAcked });
      const context = healthContext();
      const all = (listed.events ?? [])
        .filter((row) => row && row.gate === 'health')
        .map((row) => ({ ...row, applicable: healthEventApplicable(row, context) }));
      const active = all.filter((row) => row.applicable === true);
      const inactive = all.filter((row) => row.applicable !== true);
      const events = [...active, ...inactive].slice(0, limit);
      const counts = { L0: 0, L1: 0, L2: 0, L3: 0, unacked: 0 };
      for (const row of active) {
        if (Object.prototype.hasOwnProperty.call(counts, row.level)) counts[row.level] += 1;
        if (!row.ack) counts.unacked += 1;
      }
      json(res, 200, {
        ok: true, events, counts, gateEvents: true,
        applicableCount: active.length, inactiveCount: inactive.length,
      });
      return;
    }
    if (req.method === 'POST') {
      const body = await readJsonObject(readBody, req);
      if (typeof body.dedupeKey === 'string' && body.dedupeKey) {
        const ids = typeof gateEvents.ackByDedupe === 'function' ? gateEvents.ackByDedupe(body.dedupeKey) : [];
        json(res, 200, { ok: true, acked: ids.length, ids });
        return;
      }
      const acked = gateEvents.ack(Array.isArray(body.ids) ? body.ids : [], body.action === 'ack-all' || body.all === true);
      json(res, 200, { ok: true, ...acked });
      return;
    }
    json(res, 405, { ok: false, code: 'HEALTH_EVENTS_METHOD', error: '只支持 GET / POST', hint: '刷新页面后重试' });
  }

  async function privacyExplain(req, res, url) {
    const body = req.method === 'POST' ? await readJsonObject(readBody, req) : { text: url.searchParams.get('text') ?? '' };
    json(res, 200, { ok: true, ...explainText(String(body.text ?? '')) });
  }

  return {
    configDefaults,
    preferencesScan,
    compatScan,
    gateEvents: gateEventsHandler,
    healthEvents: healthEventsHandler,
    privacyExplain,
  };
}
