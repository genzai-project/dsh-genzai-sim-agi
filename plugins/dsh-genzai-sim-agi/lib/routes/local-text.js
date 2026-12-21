/**
 * @file lib/routes/local-text.js
 * @role P76-FIX-S1 「文字」页数据接口（沿用 /local-text 路径保持旧前端深链/请求兼容）：只读 DSH 真源、分配、显式测试、重新检测、Qwen4 受控启动器（启动/停止/重启）。
 * @exports createLocalTextHandler
 * @note 旧 Ollama 设置/sync/start-service 主路径已停用：对应动作返回 LOCAL_TEXT_LEGACY_RETIRED；
 *       旧 localText 配置/usage 只读兼容由页面响应 legacy 字段提供，不再写 localText.* 或同步 DSH 路由。
 *       写操作为主人控制面：沿用既有 DSH 会话鉴权 + isOwnerRequest 拒绝角色/渠道令牌头（含启动/停止/重启；角色不能开关启动器）。
 */
import { isOwnerRequest } from '../capabilities/routes.js';

export function createLocalTextHandler(deps) {
  const { json, readBody, textCenter = null, localText = null, pluginLog = () => {} } = deps;
  if (typeof json !== 'function' || typeof readBody !== 'function') throw new Error('createLocalTextHandler: 缺少依赖 json/readBody');

  function readBodyJson(body) {
    if (body && typeof body === 'object') return body;
    try { return JSON.parse(String(body || '{}')); } catch { return null; }
  }

  async function get(req, res) {
    if (!textCenter) {
      json(res, 503, {
        ok: false, code: 'CAPABILITY_UNAVAILABLE', error: '文字能力还没装配',
        hint: '重启 DSH 后再看；文字页不会退回旧 Ollama 目录',
      });
      return;
    }
    try {
      const state = await textCenter.getPageState();
      // 兼容旧调用方期望的 checkedAt（state 内已有 checkedAt；保留外层同值）。
      json(res, 200, { ...state, checkedAt: state.checkedAt || new Date().toISOString(), legacyService: { readonly: true } });
    } catch (error) {
      pluginLog('[local-text] 读取 DSH 文字状态失败：', String(error?.code || error?.name || 'error'));
      json(res, 500, { ok: false, code: 'LOCAL_TEXT_STATUS', error: '读不到文字状态（已脱敏）', hint: '稍后重试；若一直失败请主人看诊断日志' });
    }
  }

  return async function localTextHandler(req, res) {
    if (req.method === 'GET') { await get(req, res); return; }
    if (req.method !== 'POST') { json(res, 405, { ok: false, code: 'LOCAL_TEXT_METHOD', error: '只支持 GET/POST' }); return; }
    if (!isOwnerRequest(req)) {
      json(res, 403, { ok: false, code: 'CONSOLE_ONLY', error: '仅主人控制台可修改文字分配/测试文字模型' });
      return;
    }
    if (!textCenter) { json(res, 503, { ok: false, code: 'CAPABILITY_UNAVAILABLE', error: '文字能力还没装配', hint: '重启 DSH 后再看' }); return; }
    let raw;
    try { raw = await readBody(req); } catch { json(res, 400, { ok: false, code: 'LOCAL_TEXT_BODY', error: '请求体过大或读取失败' }); return; }
    const body = readBodyJson(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { ok: false, code: 'LOCAL_TEXT_BODY', error: '请求体不是合法 JSON 对象' }); return; }
    const action = String(body?.action ?? '').trim();
    try {
      if (action === 'refresh' || action === 'probe') {
        json(res, 200, await textCenter.probe());
        return;
      }
      if (action === 'test') {
        const result = await textCenter.test(body);
        json(res, result?.ok ? 200 : 200, result);
        return;
      }
      if (action === 'assignments') {
        const result = await textCenter.assign(body);
        json(res, Number.isInteger(result?.status) ? result.status : 200, result);
        return;
      }
      if (action === 'launcher') {
        const result = await textCenter.saveLauncher(body);
        json(res, Number.isInteger(result?.status) ? result.status : 200, result);
        return;
      }
      if (action === 'launcher-run') {
        json(res, 200, await textCenter.runLauncher(body));
        return;
      }
      if (action === 'launcher-stop') {
        const result = await textCenter.stopLauncher();
        json(res, 200, result);
        return;
      }
      if (action === 'launcher-restart') {
        json(res, 200, await textCenter.restartLauncher());
        return;
      }
      if (action === 'sync' || action === 'settings' || action === 'start-service') {
        json(res, 410, {
          ok: false, code: 'LOCAL_TEXT_LEGACY_RETIRED',
          error: '旧 Ollama 同步/设置/启动已停用；文字模型统一在 DSH 配置',
          hint: '请在文字页查看 DSH 模型、测试并调整文字分配；本地 Qwen4 由文字页的受控启动器按需启动/停止',
        });
        return;
      }
      json(res, 400, {
        ok: false, code: 'LOCAL_TEXT_ACTION', error: `未知操作：${action || '(空)'}`,
        hint: '支持 refresh / test / assignments / launcher / launcher-run / launcher-stop / launcher-restart',
      });
    } catch (error) {
      pluginLog('[local-text] 操作失败：', String(error?.code || error?.name || 'error'));
      json(res, 200, {
        ok: false, code: error?.code || 'LOCAL_TEXT_FAILED',
        error: String(error?.message ?? error).slice(0, 400),
        hint: String(error?.hint ?? '').slice(0, 400),
      });
    }
  };
}
