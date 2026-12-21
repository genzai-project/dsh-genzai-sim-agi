/**
 * @file lib/routes/privacy.js
 * @role 「我的数据」接口：清单 / 导出 / 归档删除 / 恢复 / 日志内容开关
 * @exports createPrivacyHandlers
 * @depends ../privacy-data.js
 */
export function createPrivacyHandlers(deps) {
  const { json, readBody, privacyData } = deps;
  for (const [name, value] of Object.entries({ json, readBody, privacyData })) {
    if (!value) throw new Error(`createPrivacyHandlers: 缺少依赖 ${name}`);
  }

  async function data(req, res) {
    if (req.method === 'GET') {
      try { json(res, 200, privacyData.status()); }
      catch (error) {
        json(res, 500, { ok: false, code: 'DATA_STATUS', error: `读取数据清单失败：${String(error?.message ?? error)}`, hint: '检查数据目录（默认 <程序目录>/data）与桥接运行态是否可读' });
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'DATA_METHOD', error: '只支持 GET / POST', hint: 'GET 看清单；POST 支持 export / archive / restore / set-log-content' });
      return;
    }
    let body = {};
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw ?? {});
    } catch {
      json(res, 400, { ok: false, code: 'DATA_BODY', error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
      return;
    }
    const action = String(body.action ?? '').trim();
    try {
      if (action === 'export') {
        const result = privacyData.exportData(body.groups);
        json(res, result.ok === false ? (result.status || 400) : 200, result);
        return;
      }
      if (action === 'archive') {
        const result = privacyData.archiveData(body.groups, { confirm: body.confirm === true });
        json(res, result.ok === false ? (result.status || 400) : 200, result);
        return;
      }
      if (action === 'restore') {
        const result = privacyData.restoreData(body.id);
        json(res, result.ok === false ? (result.status || 400) : 200, result);
        return;
      }
      if (action === 'set-log-content') {
        json(res, 200, privacyData.setLogContent(body.mode));
        return;
      }
      json(res, 400, {
        ok: false, code: 'DATA_ACTION',
        error: `未知 action：${action || '(空)'}`,
        hint: '可用：export / archive / restore / set-log-content',
      });
    } catch (error) {
      json(res, 500, {
        ok: false, code: 'DATA_FAILED',
        error: `操作失败：${String(error?.message ?? error)}`,
        hint: '详情在插件日志；文件本身没有被删除（删除一律是归档）。',
      });
    }
  }

  return { data };
}
