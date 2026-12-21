// P5R-R7：home_token 路由——官方失败仍回本地账本；不泄漏 key/账号。
// P62-R7：本地用量/额度/比例/闸门补全七项（主循环/QQ/B站/工作/画画/其他/总额），
//          加 alerts（80% 项，只读、不写 alert 文件）与 peak（峰谷，只读）；旧字段 qq/bili/other/total 保留。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2TokenRoutes } from '../src/bridge/routes/social-v2-token.js';

const SCOPES = ['main', 'qq', 'bili', 'work', 'paint', 'other', 'total'];

function make(overrides = {}) {
  const deps = {
    tokenLedger: {
      recent: () => [{
        time: 1760000000000, key: 'group:1', turn: 1, step: 1, retry: 0,
        model: 'deepseek-flash', tokens: 1200, cost: 0.0012,
        cacheHit: 100, cacheMiss: 1000, cacheWrite: 0, output: 100, tier: 'off', estimated: false,
      }],
      stats: () => ({ samples: 1, sessions: 1, file: 'token-usage.jsonl' }),
    },
    bridgeDailyUsage: () => ({
      day: '2026-11-19',
      main: { cost: 0.05, tokens: 500 },
      qq: { cost: 0.4, tokens: 5000 },
      bili: { cost: 0.1, tokens: 1000 },
      work: { cost: 0.1, tokens: 500 },
      paint: { cost: 0.05, tokens: 500 },
      other: { cost: 0.1, tokens: 500 },
      total: { cost: 0.8, tokens: 8000 },
      source: 'plugin',
      stale: false,
    }),
    bridgeBudgetLimits: () => ({
      main: { cny: 2, tokens: null },
      qq: { cny: 8, tokens: null },
      bili: { cny: null, tokens: 5_000_000 },
      work: { cny: 1, tokens: null },
      paint: { cny: null, tokens: 5_000_000 },
      other: { cny: null, tokens: null },
      total: { cny: 20, tokens: null },
    }),
    evaluateBudget: () => ({ blocked: false, hits: [] }),
    localDayStart: () => 1760000000000,
    officialBalance: async () => ({ ok: false, configured: false, code: 'TOKEN_KEY_MISSING', hint: '未配置' }),
    log: () => {},
    ...overrides,
  };
  return createSocialV2TokenRoutes(deps);
}

async function call(routes, search = 'limit=5') {
  let status = 0;
  let body = null;
  await routes.usage(
    { method: 'GET' },
    {},
    new URL(`http://x/api/socialV2/token-usage?${search}`),
    (data, code = 200) => { body = data; status = code; },
  );
  return { status, body };
}

{
  const routes = make();
  const { status, body } = await call(routes);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  // 旧字段兼容：qq/bili/other/total 原样还在，数值不变。
  assert.equal(body.local.usage.qq.tokens, 5000);
  assert.equal(body.local.usage.total.cost, 0.8);
  assert.equal(body.local.limits.qq.cny, 8);
  assert.equal(body.local.gate.blocked, false);
  assert.equal(body.recent.length, 1);
  assert.equal(body.recent[0].tokens, 1200);
  assert.equal(body.official.ok, false);
  assert.equal(body.official.code, 'TOKEN_KEY_MISSING');
  assert.equal(JSON.stringify(body).includes('sk-'), false, '路由结果不能带 key');
  assert.ok(body.note.includes('七项'), 'note 改口径为七项');

  // P62-R7：usage / limits / ratios / gate 补全七项。
  for (const scope of SCOPES) {
    assert.ok(body.local.usage[scope], `local.usage 缺少 ${scope}`);
    assert.ok(body.local.limits[scope], `local.limits 缺少 ${scope}`);
    assert.ok(Object.hasOwn(body.local.ratios, scope), `local.ratios 缺少 ${scope}`);
  }
  assert.equal(body.local.usage.main.tokens, 500);
  assert.equal(body.local.usage.work.cost, 0.1);
  assert.equal(body.local.usage.paint.cost, 0.05);
  assert.equal(body.local.limits.paint.tokens, 5_000_000);
  assert.ok(Math.abs(body.local.ratios.main.cny - 0.025) < 1e-9, 'main 比例 = 0.05 / 2');

  // alerts：没到 80% 是空数组；peak：默认 DeepSeek 规则可用（具体峰谷随当前时间）。
  assert.deepEqual(body.local.alerts, [], '没到 80% 时 alerts 为空');
  assert.equal(body.local.peak.provider, 'deepseek');
  assert.equal(body.local.peak.known, true);
  assert.equal(typeof body.local.peak.peak, 'boolean');
  assert.ok(['高峰', '空闲（半价）'].includes(body.local.peak.label), 'peak 带中文标签');
}

// alerts：80% 项只读列出（超过 80%、未到 100% 不拦）；不写 alert 文件由下面的静态断言保证。
{
  const routes = make({
    bridgeDailyUsage: () => ({
      day: '2026-11-19',
      main: { cost: 0, tokens: 0 },
      qq: { cost: 7, tokens: 7_000_000 },
      bili: { cost: 0, tokens: 0 },
      work: { cost: 0, tokens: 0 },
      paint: { cost: 0, tokens: 0 },
      other: { cost: 0, tokens: 0 },
      total: { cost: 7, tokens: 7_000_000 },
      source: 'plugin',
      stale: false,
    }),
  });
  const { body } = await call(routes);
  assert.equal(body.local.gate.blocked, false, '87.5% 只提醒不拦截');
  assert.equal(body.local.alerts.length, 1, `87.5% 应命中 1 项（实得 ${body.local.alerts.length}）`);
  assert.equal(body.local.alerts[0].scope, 'qq');
  assert.equal(body.local.alerts[0].unit, 'cny');
  assert.ok(body.local.alerts[0].ratio >= 0.8, 'alerts 项比例 ≥ 80%');
}

// peak：其他 provider 没规则 → known=false（页面据此不显示峰谷行）；手动覆盖照办。
{
  const relay = make({ getPricingConfig: () => ({ pricing: { peak: { provider: 'my-relay' } } }) });
  const { body } = await call(relay);
  assert.equal(body.local.peak.provider, 'my-relay');
  assert.equal(body.local.peak.known, false);
  assert.equal(body.local.peak.source, 'none');
  assert.equal(body.local.peak.discount, null);

  const forced = make({ getPricingConfig: () => ({ pricing: { peak: { override: 'offpeak' } } }) });
  const forcedBody = (await call(forced)).body;
  assert.equal(forcedBody.local.peak.peak, false);
  assert.equal(forcedBody.local.peak.discount, 0.5);
  assert.equal(forcedBody.local.peak.source, 'override');
  assert.equal(forcedBody.local.peak.label, '空闲（半价）');
}

// 旧调用方（不传 getPricingConfig）也要能跑：默认 DeepSeek 口径。
{
  const legacy = createSocialV2TokenRoutes({
    tokenLedger: { recent: () => [], stats: () => ({}) },
    bridgeDailyUsage: () => ({ day: '2026-11-19', qq: { cost: 0, tokens: 0 }, total: { cost: 0, tokens: 0 } }),
    bridgeBudgetLimits: () => ({ qq: { cny: 8, tokens: null }, total: { cny: null, tokens: null } }),
    evaluateBudget: () => ({ blocked: false, hits: [] }),
    localDayStart: () => 0,
    officialBalance: async () => ({ ok: true }),
  });
  const { body } = await call(legacy, '');
  assert.equal(body.local.peak.provider, 'deepseek', '不传配置时仍按 DeepSeek 默认口径');
  assert.equal(body.local.usage.bili.cost, 0, '缺的 scope 补 0');
}

{
  const routes = make({ officialBalance: async () => ({ ok: false, configured: true, code: 'TOKEN_BALANCE_FAILED' }) });
  const { body } = await call(routes, '');
  assert.equal(body.ok, true, '官方失败仍回本地账本');
  assert.equal(body.official.configured, true);
}

{
  const routes = make();
  let status = 0;
  await routes.usage({ method: 'POST' }, {}, new URL('http://x/api/socialV2/token-usage'), (_data, code) => { status = code; });
  assert.equal(status, 405);
}

assert.throws(() => createSocialV2TokenRoutes({}), /缺少依赖/);

// 路由源码：80% 项只读（不 takeAlert/写 alert 文件），峰谷走纯逻辑模块。
{
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, '..', 'src', 'bridge', 'routes', 'social-v2-token.js'), 'utf8');
  assert.ok(source.includes('collectAlerts(usage, limits)'), 'alerts 用 collectAlerts 只读收集');
  assert.equal(/\btakeAlert\s*\(|\bwriteAlert\s*\(/.test(source), false, 'home_token 不调用 takeAlert/writeAlert（不写提醒文件）');
  assert.ok(source.includes("import { collectAlerts, SCOPES } from '../../token-budget.js'"), '只从 token-budget 取只读收集器');
  assert.ok(source.includes("from '../../pricing-window.js'"), '峰谷走 src/pricing-window.js 纯逻辑');
  assert.ok(source.includes('getPricingConfig'), '峰谷读当前配置');
}

console.log('✅ test-token-usage-route 通过（七项 + alerts + peak + 旧字段兼容）');
