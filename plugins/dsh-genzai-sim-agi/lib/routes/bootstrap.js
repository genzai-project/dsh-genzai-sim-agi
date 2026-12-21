/**
 * @file lib/routes/bootstrap.js
 * @role 开关页首屏：一次请求拿齐 overview + config + budget + processes（P36-R4）
 * @exports createBootstrapHandler
 * @depends 由 register 注入四个已有的构建函数（不反向 import）
 * @note 任一块失败只进 errors[]，其余照常返回；`?refresh=1` 先清状态缓存。
 * @ai 改这里前：① 不要在这里重复实现业务逻辑；② 单块失败不能把整页打空；
 *     ③ 不返回密钥/令牌。
 */
export function createBootstrapHandler(deps) {
  const { json, overview, configSnapshot, budgetSnapshot, processesStatus, statusCache = null } = deps;
  for (const [name, value] of Object.entries({ json, overview, configSnapshot, budgetSnapshot, processesStatus })) {
    if (!value) throw new Error(`createBootstrapHandler: 缺少依赖 ${name}`);
  }

  return async function handleBootstrap(req, res) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, error: '只支持 GET' });
      return;
    }
    const force = /(?:^|[?&])refresh=1(?:&|$)/.test(String(req.url || ''));
    const timings = /(?:^|[?&])timings=1(?:&|$)/.test(String(req.url || ''));
    if (force) statusCache?.invalidate?.('');
    const startedAt = Date.now();
    const tasks = [
      ['overview', () => overview({ force, timings })],
      ['config', () => configSnapshot()],
      ['budget', () => budgetSnapshot({ force, takeAlertFlag: false })],
      ['processes', () => processesStatus({ force })],
    ];
    const settled = await Promise.allSettled(tasks.map(([, fn]) => fn()));
    const payload = { ok: true, checkedAt: new Date().toISOString(), errors: [] };
    settled.forEach((result, index) => {
      const section = tasks[index][0];
      if (result.status === 'fulfilled') payload[section] = result.value;
      else {
        const message = String(result.reason?.message ?? result.reason ?? '未知错误').slice(0, 200);
        payload.errors.push({ section, error: message });
        payload[section] = null;
      }
    });
    if (timings) payload.bootstrapMs = Date.now() - startedAt;
    json(res, 200, payload);
  };
}
