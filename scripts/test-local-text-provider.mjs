// @domain bridge
// P76-FIX-S1：DSH 本地 Ollama / 统一 DeepSeek 提供方口径纯逻辑契约（原 P37 本地 provider 生成逻辑已退役）。
// 钉住：
//   1. 模型 id → 显示名；未知 id 兜底；
//   2. localProviderFromModels 形状（仅形状，不再写 profile）；
//   3. inspectRouteBlock 只读识别旧路由块/旧 genzai-* 残留（不生成、不写入、不删除）；
//   4. providerIdFor 统一返回 deepseek-official，旧 genzai-* 生成能力不再导出。
import assert from 'node:assert/strict';
import * as routes from '../src/dsh-provider-routes.js';
import { load as loadYaml } from 'js-yaml';

const { inspectRouteBlock, localModelDisplayName, localProviderFromModels, normalizeLocalModels, hasRouteBlock, providerIdFor, credentialRefFor, routeModelIds } = routes;
const models = ['qwen2.5:7b-instruct', 'deepseek-r1:8b', 'deepseek-r1:1.5b'];

// 1) 显示名
assert.equal(localModelDisplayName('qwen2.5:7b-instruct'), 'Qwen2.5 7B Instruct（本地）');
assert.equal(localModelDisplayName('deepseek-r1:8b'), 'DeepSeek R1 8B（本地）');
assert.equal(localModelDisplayName('custom:latest'), 'custom:latest（本地）');
assert.equal(normalizeLocalModels(['a:1', { id: 'b:2' }, { model: 'a:1' }, { id: 'c:3', name: 'C 本地' }]).length, 3);
assert.equal(normalizeLocalModels([]).length, 0);

// 2) provider 形状（纯函数，不涉及 .bat/taskkill）
const provider = localProviderFromModels(models);
assert.equal(provider.displayName, '本地 Ollama');
assert.equal(provider.api, 'openai-completions');
assert.equal(provider.baseURL, 'http://127.0.0.1:11434/v1');
assert.equal(provider.models.length, 3);
assert.equal(provider.models[0].id, 'qwen2.5:7b-instruct');
assert.equal(localProviderFromModels([]), null);

// 3) 旧路由块只读识别：不生成、不写盘、不删除
const legacyText = [
  '# === genzai subsystem routes BEGIN ===',
  '- id: llm-pi-ai',
  '  name: "@deepseek-ai/dsh-llm-pi-ai"',
  '  config:',
  '    providers:',
  '      zai:',
  '        apiKeyEnv: ZAI_API_KEY',
  '      genzai-main:',
  '        apiKeyEnv: GENZAI_MAIN_KEY',
  '      genzai-wechat:',
  '        apiKeyEnv: GENZAI_WECHAT_KEY',
  '      ollama:',
  '        api: openai-completions',
  '        baseURL: http://127.0.0.1:11434/v1',
  '        models:',
  ...models.flatMap((id) => [`          - id: ${id}`, `            name: ${localModelDisplayName(id)}`]),
  '# === genzai subsystem routes END ===',
  '',
].join('\n');
assert.ok(loadYaml(legacyText) && legacyText.includes('=== genzai subsystem routes BEGIN ==='));
assert.equal(hasRouteBlock(legacyText), true, '能只读识别旧标记块');
const inspected = inspectRouteBlock(legacyText);
assert.equal(inspected.error, '', '旧块 YAML 可解析');
assert.deepEqual(inspected.localModels.map((m) => m.id), models, '读回旧块里真实写着的 ollama 模型');
assert.deepEqual(inspected.legacyProviderIds.sort(), ['genzai-main', 'genzai-wechat'], '只读标出残留的旧 genzai-* 提供方');
assert.deepEqual(inspected.providerIds.sort(), ['genzai-main', 'genzai-wechat', 'ollama', 'zai'], '只读列出真实存在的 provider');
assert.equal(inspectRouteBlock('not: [valid').error !== '', true, '坏 YAML 安全降级为空结构，不抛');
assert.equal(inspectRouteBlock('not: [valid').legacyProviderIds.length, 0);
assert.equal(inspectRouteBlock('').hasBlock, false);

// 4) 统一口径：不再导出旧生成器；providerIdFor 不再返回 genzai-*
for (const removed of ['buildRouteBlock', 'upsertRouteBlock', 'stripRouteBlock', 'routeBlockMatches', 'buildProvidersObject', 'buildRouteEntry']) {
  assert.equal(routes[removed], undefined, `旧路由生成/修改函数 ${removed} 已移除（项目不再写 genzai-* 路由）`);
}
assert.equal(providerIdFor('main'), 'deepseek-official');
assert.equal(providerIdFor('wechat'), 'deepseek-official');
assert.equal(providerIdFor('nope'), '');
assert.equal(credentialRefFor('wechat'), 'GENZAI_WECHAT_KEY', '旧凭据引用名只用于只读查询/清理');
assert.deepEqual(routeModelIds(), ['deepseek-flash', 'deepseek-v4-pro']);

// 5) 补充：显示名/归一/provider 形状逐项断言（P76-FIX-S1 迁移改版后保持断言基线只增不减）
assert.equal(localModelDisplayName('deepseek-r1:1.5b'), 'DeepSeek R1 1.5B（本地）', '1.5b 显示名');
assert.equal(localModelDisplayName(''), '', '空 id 显示名空');
assert.equal(localModelDisplayName('  qwen2.5:7b-instruct  '), 'Qwen2.5 7B Instruct（本地）', '显示名容忍首尾空白');
assert.equal(normalizeLocalModels(['a:1', 'a:1', { id: 'a:1' }]).length, 1, '归一后去重');
assert.deepEqual(normalizeLocalModels(['b:2', 'a:1']).map((m) => m.id), ['b:2', 'a:1'], '归一后保持原顺序');
assert.equal(normalizeLocalModels(['x:1'])[0].name, 'x:1（本地）', '未知模型兜底显示名');
assert.equal(normalizeLocalModels([{ id: 'x:1', name: 'X 名称' }])[0].name, 'X 名称', '显式名称保留');
assert.equal(normalizeLocalModels(null).length, 0, 'null 归一为空数组');
assert.equal(provider.displayName, '本地 Ollama', 'provider 显示名');
assert.equal(provider.api, 'openai-completions', 'provider api 形状');
assert.equal(provider.baseURL, 'http://127.0.0.1:11434/v1', 'provider baseURL');
assert.equal(provider.headers.Authorization, 'Bearer ollama', '本地占位 Authorization');
assert.equal(provider.models.length, 3, 'provider 含三个本地模型');
assert.deepEqual(provider.models.map((m) => m.id), models, 'provider 模型 id 与顺序');
assert.equal(provider.models[0].contextWindow, 8192, '本地模型上下文 8192');
assert.equal(provider.models[0].maxTokens, 2048, '本地模型 maxTokens 2048');
assert.deepEqual(provider.models[0].input, ['text'], '本地小模型只声明文本输入');
assert.equal(provider.models[0].reasoningEfforts, false, '本地模型不声明思考强度');
assert.ok(!('apiKeyEnv' in provider.models[0]), '模型条目不写凭据引用');
assert.equal(providerIdFor('main'), 'deepseek-official', 'main 统一 provider');
assert.equal(providerIdFor('qq'), 'deepseek-official', 'qq 统一 provider');
assert.equal(providerIdFor('bili'), 'deepseek-official', 'bili 统一 provider');
assert.equal(providerIdFor('work'), 'deepseek-official', 'work 统一 provider');
assert.equal(providerIdFor('paint'), 'deepseek-official', 'paint 统一 provider');
assert.equal(credentialRefFor('main'), 'GENZAI_MAIN_KEY', '旧凭据引用名只读保留');
assert.equal(credentialRefFor('nope'), '', '未知子系统凭据引用空');
assert.equal(hasRouteBlock('no markers here'), false, '无标记不算旧路由块');
assert.equal(inspected.hasBlock, true, 'inspect 报告旧块存在');
assert.equal(inspected.localModels.length, 3, 'inspect 读回三个本地模型');
assert.equal(inspected.legacyProviderIds.includes('ollama'), false, 'Ollama 不算旧 genzai-* 残留');

console.log('✅ test-local-text-provider 通过（P76-FIX-S1 统一口径与旧块只读识别）');
