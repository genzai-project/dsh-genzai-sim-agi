/**
 * @file plugins/dsh-genzai-sim-agi/lib/routes/fleet.js
 * @role P58-R10：角色名册 / 启用 API（GET 读，POST enable|disable|set-foreground|set-max）
 * @exports createFleetHandler
 * @depends ../plugin-utils.js（readJsonObject）, ../services/fleet.js（由 index 注入实例）
 *
 * 返回形状（GET 与 POST 成功后一致）：
 *   { ok:true, foregroundId, maxConcurrent, characters:[{id,name,enabled,heartbeatMs,lastTickAt,lastError,cost}] }
 * 失败一律 `{ok:false, code, error, hint}`；不返回令牌/路径。
 *
 * @ai 改这个文件前：① 角色名册的约束（上限/前台/已知角色）只在 fleet.js 里判，路由不重写一遍；
 *     ② 写失败要把 code/hint 透传出去，页面才能提示；③ 变更后异步 reconcile，接口不等会话创建。
 */
import { readJsonObject } from '../plugin-utils.js';

export function createFleetHandler({
  json,
  readBody,
  fleet = null,
  pluginLog = () => {},
  onChange = null,
  // P58-R13：切前台要停 QQ/B站、归档会话再写指针；注入没接时退回只写名册。
  setForeground = null,
} = {}) {
  if (typeof json !== 'function' || typeof readBody !== 'function') {
    throw new Error('createFleetHandler: 缺少 json/readBody');
  }

  return async function handleFleet(req, res) {
    if (!fleet || typeof fleet.snapshot !== 'function') {
      json(res, 503, {
        ok: false, code: 'FLEET_UNAVAILABLE', error: '角色名册服务未接好',
        hint: '重启 DSH 后重试；持续失败看插件日志',
      });
      return;
    }
    if (req.method === 'GET') {
      try {
        json(res, 200, { ok: true, ...fleet.snapshot() });
      } catch (error) {
        json(res, 500, {
          ok: false, code: 'FLEET_READ', error: `读取角色名册失败：${String(error?.message ?? error)}`,
          hint: '检查 data/state/fleet.json 是否可读',
        });
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'FLEET_METHOD', error: '只支持 GET / POST', hint: 'GET 读；POST 传 action' });
      return;
    }
    let body;
    try {
      body = await readJsonObject(readBody, req);
    } catch (error) {
      json(res, error?.['statusCode'] || 400, {
        ok: false, code: error?.code || 'INVALID_JSON', error: String(error?.message ?? error), hint: error?.hint || '',
      });
      return;
    }
    const action = String(body?.action ?? '').trim();
    const id = String(body?.id ?? '').trim();
    let result;
    try {
      if (action === 'enable') result = fleet.enable(id);
      else if (action === 'disable') result = fleet.disable(id);
      else if (action === 'set-foreground') {
        result = typeof setForeground === 'function' ? await setForeground(id) : fleet.setForeground(id);
      } else if (action === 'set-max') result = fleet.setMax(body?.max);
      else {
        json(res, 400, {
          ok: false, code: 'FLEET_ACTION', error: `未知 action：${action || '空'}`,
          hint: '支持 enable / disable / set-foreground / set-max',
        });
        return;
      }
    } catch (error) {
      json(res, 500, {
        ok: false, code: 'FLEET_WRITE', error: `角色名册操作失败：${String(error?.message ?? error)}`,
        hint: '检查 data/state 与 data/backups 是否可写',
      });
      return;
    }
    if (!result || result.ok !== true) {
      json(res, result?.status || 400, {
        ok: false,
        ...(result?.code ? { code: String(result.code) } : { code: 'FLEET_ACTION' }),
        error: String(result?.error ?? '角色名册操作失败'),
        ...(result?.hint ? { hint: String(result.hint) } : {}),
      });
      return;
    }
    const snapshot = result.snapshot ?? fleet.snapshot();
    try {
      if (typeof onChange === 'function') await onChange({ action, id, snapshot });
    } catch (error) {
      pluginLog(`[fleet] 变更后 reconcile 失败：${String(error?.message ?? error).slice(0, 160)}`);
    }
    json(res, 200, { ok: true, ...snapshot });
  };
}
