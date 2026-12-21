// @domain release
// R9/NF-12 门禁：每个「接收 deps 并整体 destructure」的工厂，其依赖都必须出现在
// bridge.js 的注入对象里。这类漏注入不会在启动时报错，只有运行到具体分支才
// ReferenceError（/reset 的 cancelSocialTimers、purpose 的 fs 都是这么炸的）。
import assert from 'node:assert/strict';
import { checkWiring, FACTORY_MODULES, injectedDeps } from './lib/service-wiring.mjs';

const results = checkWiring();
for (const row of results) {
  assert.ok(row.injectedCount > 0, `${row.factory} 在 bridge.js 里找不到注入对象`);
  assert.deepEqual(row.missing, [], `${row.factory}（${row.file}）缺少注入依赖：${row.missing.join(', ')}`);
}

// NF-12：覆盖必须完整（历史事故的 history/media 都在列），且数量对得上登记表。
const names = new Set(results.map((row) => row.factory));
for (const required of [
  'createHistoryService', 'createMediaService',
  'createInboundHandler', 'createTurnService', 'createWakeService', 'createPromptService',
  'createSocialV2StateService', 'createBridgeRouteMap', 'createConsoleRequestHandler',
]) {
  assert.equal(names.has(required), true, `FACTORY_MODULES 漏登记关键工厂：${required}`);
}
assert.equal(results.length, Object.keys(FACTORY_MODULES).length, '每条登记都必须产出结果');

// NF-12：注释里提到工厂名不能参与解析；多候选时取真实注入（key 最多）的那个。
{
  const fakeBridge = `
// 以前的写法：createHistoryService({ bogusDep })
const historyService = createHistoryService({
  log,
  api,
  getCfg,
});
`;
  const injected = injectedDeps(fakeBridge, 'createHistoryService');
  assert.deepEqual([...injected].sort(), ['api', 'getCfg', 'log'], '必须忽略注释里的假注入');
}

for (const row of results) {
  console.log(`✓ ${row.factory}: ${row.injectedCount} 个注入依赖 / ${row.moduleDeps} 个模块依赖全部覆盖`);
}

console.log('service wiring tests OK');
