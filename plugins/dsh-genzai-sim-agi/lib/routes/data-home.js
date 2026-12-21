/**
 * @file lib/routes/data-home.js
 * @role 数据位置卡接口：状态 / 打开文件夹 / 清理可重建 / 自检 / 收尾旧目录 / 搬迁（子进程）
 * @exports createDataHomeHandlers
 * @depends ../data-home-service.js
 * @note 所有写操作都要 `confirm:true`；搬迁只启动子进程，结果用 GET 轮询 job。
 */
export function createDataHomeHandlers(deps) {
  const { json, readBody, dataHomeService } = deps;
  for (const [name, value] of Object.entries({ json, readBody, dataHomeService })) {
    if (!value) throw new Error(`createDataHomeHandlers: 缺少依赖 ${name}`);
  }

  async function readJsonBody(req) {
    const raw = await readBody(req);
    if (raw && typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw || '{}')); } catch { return null; }
  }

  async function dataHome(req, res) {
    if (req.method === 'GET') {
      try { json(res, 200, dataHomeService.status()); }
      catch (error) {
        json(res, 500, { ok: false, code: 'DATA_HOME_STATUS', error: `读取数据位置失败：${String(error?.message ?? error)}`, hint: '检查 data/ 是否可读' });
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'DATA_HOME_METHOD', error: '只支持 GET / POST', hint: 'GET 看状态；POST 支持 open / verify / clean-cache / retire-legacy / relocate / job' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body) { json(res, 400, { ok: false, code: 'DATA_HOME_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' }); return; }
    const action = String(body.action ?? '').trim();
    try {
      if (action === 'open') {
        const result = dataHomeService.openFolder();
        json(res, result.ok ? 200 : 400, result);
        return;
      }
      if (action === 'verify') {
        const result = await dataHomeService.verify();
        json(res, result.ok ? 200 : 409, result);
        return;
      }
      if (action === 'job') {
        json(res, 200, { ok: true, job: dataHomeService.job() });
        return;
      }
      if (action === 'clean-cache') {
        if (body.confirm !== true) {
          json(res, 400, { ok: false, code: 'DATA_HOME_CONFIRM', error: '清理可重建项需要确认', hint: '先把 confirm 设为 true' });
          return;
        }
        const result = dataHomeService.cleanCache(body.ids);
        json(res, 200, result);
        return;
      }
      if (action === 'retire-legacy') {
        if (body.confirm !== true) {
          json(res, 400, { ok: false, code: 'DATA_HOME_CONFIRM', error: '收尾旧目录需要确认', hint: '先把 confirm 设为 true' });
          return;
        }
        const result = dataHomeService.retireLegacy();
        json(res, result.ok ? 200 : 409, result);
        return;
      }
      if (action === 'relocate') {
        if (body.confirm !== true) {
          json(res, 400, { ok: false, code: 'DATA_HOME_CONFIRM', error: '搬家需要确认', hint: '先把 confirm 设为 true' });
          return;
        }
        const result = dataHomeService.relocate(body.target);
        json(res, result.ok ? 200 : 400, result);
        return;
      }
      json(res, 400, { ok: false, code: 'DATA_HOME_ACTION', error: `未知 action：${action || '(空)'}`, hint: '可用：open / verify / clean-cache / retire-legacy / relocate / job' });
    } catch (error) {
      json(res, 500, {
        ok: false, code: error?.code || 'DATA_HOME_FAILED',
        error: String(error?.message ?? error),
        ...(error?.hint ? { hint: String(error.hint) } : {}),
      });
    }
  }

  return { dataHome };
}
