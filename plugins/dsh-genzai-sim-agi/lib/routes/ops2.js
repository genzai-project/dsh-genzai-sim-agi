/**
 * @file lib/routes/ops2.js
 * @role 平台状态 / 组件更新 / 每日 token 额度
 * @exports createOps2Handlers
 */
import os from 'node:os';
import path from 'node:path';
import { officialBalance } from '../../../../src/token-official.js';
import { buildTokenReport } from '../../../../src/token-report.js';
import { createOfficialCache } from '../official-cache.js';

function dshHomePath(env = process.env) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return env.DSH_HOME || path.join(home, '.dsh');
}

export function createOps2Handlers(deps) {
  const {
    json, readBody, platforms, updates, releaseUpdates, readUnified, saveUnified,
    tokenBudget, backupFile,
    officialBalance: fetchOfficial = officialBalance,
    pluginLog = () => {},
  } = deps;

  async function platformsStatus(req, res) {
    json(res, 200, { ok: true, platforms: await platforms.statusAll(), capabilities: ['identity', 'memory.read', 'memory.write', 'prompt.block', 'actions'] });
  }

  async function updatesHandler(req, res) {
    if (req.method === 'GET') { json(res, 200, updates.status()); return; }
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch { json(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
    const action = String(body.action ?? '');
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (action === 'check') { json(res, 200, await updates.check({ fetch: true })); return; }
    // P15-R4：手动 zip 安装（从 updates-inbox/ 里挑一个包，走与自动更新相同的校验链）。
    if (action === 'install-local') {
      const file = String(body.file ?? '').trim();
      const result = await updates.installLocalZip(file, {
        allowDowngrade: body.allowDowngrade === true,
        overwriteModified: body.overwriteModified === true,
      });
      json(res, 200, result);
      return;
    }
    if (action === 'apply') { json(res, 200, await updates.apply(ids, { overwriteModified: body.overwriteModified === true, firstInstall: body.firstInstall === true })); return; }
    if (action === 'set-token' || action === 'clear-token') {
      try {
        if (action === 'clear-token') {
          // M-3：显式 null 才会真正删除；先 delete 再合并会让旧值保留（deepMerge 不可删键）。
          saveUnified({ updates: { githubToken: null } });
          json(res, 200, { ok: true, configured: false });
          return;
        }
        const token = String(body.token ?? '').trim();
        saveUnified({ updates: { githubToken: token } });
        json(res, 200, { ok: true, configured: Boolean(token) });
      } catch (error) {
        json(res, 500, {
          ok: false, code: 'token.save-failed',
          error: `保存 token 失败：${String(error?.message ?? error).slice(0, 160)}`,
          hint: '检查 config.json 是否可写；也可以稍后重试',
        });
      }
      return;
    }
    if (action === 'rollback') {
      const target = String(body.id ?? ids[0] ?? '').trim();
      json(res, 200, await updates.rollback(target));
      return;
    }
    if (action === 'dismiss') { json(res, 200, updates.dismiss(ids)); return; }
    if (action === 'reset') { json(res, 200, updates.resetDismissed()); return; }
    json(res, 400, { ok: false, error: '未知 action' });
  }

  // P77-S2：发行版自更新引擎（独立接口；旧 /updates 组件 UI 兼容保留到 S11 切换）。
  async function releaseUpdateHandler(req, res) {
    if (!releaseUpdates || typeof releaseUpdates.status !== 'function') {
      json(res, 503, { ok: false, code: 'UPDATE_ENGINE_UNAVAILABLE', error: '发行版更新服务未装配', hint: '重启 DSH；旧更新界面仍走旧接口' });
      return;
    }
    if (req.method === 'GET') { json(res, 200, releaseUpdates.status()); return; }
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'UPDATE_METHOD', error: '只支持 GET / POST' }); return; }
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch { json(res, 400, { ok: false, code: 'UPDATE_BAD_JSON', error: '请求体不是合法 JSON', hint: '发送 {action:"check"} 之类的 JSON' }); return; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { ok: false, code: 'UPDATE_BAD_JSON', error: '请求体必须是 JSON 对象' }); return; }
    const action = String(body.action ?? '').trim();
    try {
      if (action === 'check') { json(res, 200, await releaseUpdates.check()); return; }
      if (action === 'download' || action === 'apply') {
        const result = await releaseUpdates.download();
        const refused = ['UPDATE_DEV_WORKSPACE', 'UPDATE_INSTALL_UNKNOWN', 'UPDATE_UNCONFIGURED'].includes(String(result?.code || ''));
        json(res, refused ? 409 : 200, result);
        return;
      }
      if (action === 'cancel') { json(res, 200, await releaseUpdates.cancel()); return; }
      if (action === 'rollback') {
        const result = await releaseUpdates.rollback({ txn: String(body.txn ?? body.id ?? '').trim() });
        const refused = ['UPDATE_DEV_WORKSPACE', 'UPDATE_INSTALL_UNKNOWN'].includes(String(result?.code || ''));
        json(res, refused ? 409 : 200, result);
        return;
      }
      json(res, 400, { ok: false, code: 'UPDATE_UNKNOWN_ACTION', error: '未知 action', hint: '支持 check / download / apply / cancel / rollback' });
    } catch (error) {
      pluginLog(`[release-update] 路由失败（code=${String(error?.code || 'UPDATE_INTERNAL').slice(0, 40)}）`);
      json(res, 500, { ok: false, state: 'error', code: 'UPDATE_INTERNAL', error: '发行版更新服务内部错误（已脱敏）', hint: '稍后重试；当前安装未被路由层改写' });
    }
  }

  // P36-R4：官方余额 5 分钟缓存 + 旧值先出、后台补；默认 GET 不再等外网。
  const officialCache = createOfficialCache({
    fetchBalance: () => fetchOfficial({ dshHome: dshHomePath() }),
    log: pluginLog,
  });

  async function budgetSnapshot({ force = false, takeAlertFlag = false } = {}) {
    return officialCache.decorate(await tokenBudget.status({ takeAlertFlag }), { force });
  }

  async function tokenBudgetHandler(req, res, url) {
    if (req.method === 'GET') {
      const takeAlertFlag = url?.searchParams?.get('alert') !== '0';
      const force = url?.searchParams?.get('refresh') === '1';
      json(res, 200, await budgetSnapshot({ force, takeAlertFlag }));
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只支持 GET / POST' }); return; }
    let body;
    try { body = JSON.parse((await readBody(req)) || '{}'); }
    catch { json(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return; }
    try {
      if (body?.reset === true) {
        backupFile(tokenBudget.budgetFile, 'token-budget-before-reset');
        tokenBudget.resetLimits();
      } else if (body?.add && typeof body.add === 'object') {
        backupFile(tokenBudget.budgetFile, 'token-budget-before-add');
        tokenBudget.addLimit(body.add.scope, body.add.unit, body.add.amount);
      } else if (body?.limits !== undefined) {
        backupFile(tokenBudget.budgetFile, 'token-budget-before-save');
        tokenBudget.saveLimits(body.limits);
      } else {
        throw new Error('缺少 limits，或 add / reset');
      }
      // 保存后不再打外网：用缓存/后台补，避免“点保存等 3 秒”。
      json(res, 200, await budgetSnapshot({ takeAlertFlag: false }));
    } catch (error) {
      json(res, 400, { ok: false, error: `保存额度失败：${String(error?.message ?? error)}` });
    }
  }

  /**
   * P12：近 N 天历史（只读）。days 夹在 1..90，默认 30。
   * P63-R8：同一份响应里附上周报（本周/本月），不新增接口；页面切页签只切数据，不再请求。
   * 周报的「本月 + 上期同口径」最多要 ~60 天，页面用 `?days=90` 拉一次即可。
   */
  async function tokenBudgetHistoryHandler(req, res, url) {
    if (req.method !== 'GET') { json(res, 405, { ok: false, error: '只支持 GET' }); return; }
    const raw = Number(url?.searchParams?.get('days'));
    const days = Number.isFinite(raw) && raw > 0 ? Math.min(90, Math.max(1, Math.floor(raw))) : 30;
    try {
      const result = tokenBudget.history({ days });
      const now = Date.now();
      const reports = {
        week: buildTokenReport({ days: result.days, range: 'week', now }),
        month: buildTokenReport({ days: result.days, range: 'month', now }),
      };
      json(res, 200, { ...result, reports });
    } catch (error) {
      json(res, 500, {
        ok: false,
        code: 'TOKEN_HISTORY_FAILED',
        error: `读取用量历史失败：${String(error?.message ?? error).slice(0, 160)}`,
        hint: '历史只是展示；今天的用量与额度闸仍以 /token-budget 为准',
      });
    }
  }

  return {
    platforms: platformsStatus,
    updates: updatesHandler,
    releaseUpdate: releaseUpdateHandler,
    tokenBudget: tokenBudgetHandler,
    tokenBudgetHistory: tokenBudgetHistoryHandler,
    budgetSnapshot,
  };
}
