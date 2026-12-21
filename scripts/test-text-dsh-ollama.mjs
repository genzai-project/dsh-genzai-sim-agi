// @domain work
// P76-FIX-S1：DSH 里配置的 Ollama 小模型恢复为本地免费可分配（后台任务 + 角色）；页面只显示 live/有真实模型的提供方，隐藏旧别名/重复入口。
// 全部离线：fake ctx.llm + fake 18200/11434 探测 + 临时 dataHome；不启动任何真实服务、不调用付费云。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCapabilityService } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js';
import {
  createDshTextSource, createDshTextHooks, validateAssignmentsAgainstCatalog, resolveAssignment, normalizeAssignments,
  adapterIdForDshModel, providerKind, QWEN4_PROVIDER, QWEN4_MODEL, QWEN4_ADAPTER_ID, OLLAMA_PROVIDER, OLLAMA_ADAPTER_ID,
} from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-dsh.js';
import { createDshTextRunner } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-runner.js';
import { createTextCenter } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-center.js';
import { createModelComplete } from '../plugins/dsh-genzai-sim-agi/lib/model-complete.js';
import { validateManifest } from '../src/capabilities/manifest.js';
import { routeCapability, modelFor } from '../src/capabilities/router.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-text-ollama-'));
if (!tempRoot.startsWith(os.tmpdir()) || !path.basename(tempRoot).startsWith('genzai-text-ollama-')) throw new Error('临时目录越界');

const OLLAMA_MODELS = ['qwen2.5:7b-instruct', 'deepseek-r1:8b', 'deepseek-r1:1.5b'];
const modelsByProvider = {
  [QWEN4_PROVIDER]: [{ id: QWEN4_MODEL, name: 'Qwen4-35B-A3B（本地）', inputModalities: ['text', 'image'] }],
  'deepseek-official': [{ id: 'deepseek-flash', name: 'DeepSeek Flash', inputModalities: ['text', 'image'] }, { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', inputModalities: ['text'] }],
  'deepseek-account': [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', inputModalities: ['text'] }, { id: 'deepseek-flash', name: 'DeepSeek Flash', inputModalities: ['text', 'image'] }],
  'ollama': OLLAMA_MODELS.map((id) => ({ id, name: id, inputModalities: ['text'] })),
  'minimax-cn': [{ id: 'MiniMax-M2.7', name: 'MiniMax M2.7', inputModalities: ['text'] }],
  'genzai-main': [{ id: 'deepseek-flash', name: 'DeepSeek Flash', inputModalities: ['text'] }],
  'genzai-wechat': [{ id: 'deepseek-flash', name: 'DeepSeek Flash', inputModalities: ['text'] }],
};
const streamCalls = [];
function makeCtx() {
  const llm = {
    async listProviders() {
      return [
        { id: 'genzai-main', name: 'GENZAI 主循环' }, { id: 'genzai-wechat', name: 'GENZAI 微信' },
        { id: 'deepseek-account', name: 'DeepSeek 账户（重复）' }, { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'ollama', name: '本地 Ollama' }, { id: QWEN4_PROVIDER, name: 'Qwen4 本地' }, { id: 'minimax-cn', name: 'MiniMax' },
      ];
    },
    async listConfigurableProviders() { return [{ provider: 'dormant-one', displayName: '未激活提供方', settingsNs: 'llm-pi-ai' }, { provider: 'genzai-bili', displayName: 'GENZAI B站（未激活）', settingsNs: 'llm-pi-ai' }]; },
    async listModels(provider) { return modelsByProvider[provider] || []; },
    async resolveModelInfo(provider, model) { return { provider, id: model, name: model, inputModalities: modelsByProvider[provider]?.find((m) => m.id === model)?.inputModalities || ['text'], ...(provider === 'ollama' ? {} : { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } }) }; },
    stream(opts) {
      streamCalls.push(opts);
      return (async function* () {
        yield { type: 'text-delta', text: `ok:${opts.provider}/${opts.model}` };
        yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  return {
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }) };
      return null;
    },
  };
}
const ctx = makeCtx();
let qwenUp = false;
let ollamaProbe = { ok: false, reachable: false, reasonCode: 'OLLAMA_NOT_CONNECTED' };
const textSource = createDshTextSource({
  ctx, cacheTtlMs: 0,
  probeQwen4: async () => qwenUp ? { ok: true, reachable: true, status: 200, models: [QWEN4_MODEL] } : { ok: false, reachable: false, reasonCode: 'QWEN4_NOT_CONNECTED' },
  probeOllama: async () => ollamaProbe,
});
const guards = { sleeping: false, selfWork: false };
const qwenHooks = createDshTextHooks({ ctx, textSource, provider: QWEN4_PROVIDER, model: QWEN4_MODEL, billable: false });
const ollamaHooks = createDshTextHooks({ ctx, textSource, provider: OLLAMA_PROVIDER, model: '', billable: false });
let capabilityService = null;
let paidService = null;
let runner = null;

try {
  // ── 1. manifest / 分类 / 适配器解析 ─────────────────────────────────────────
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/capabilities/adapters/local.dsh.ollama/manifest.json'), 'utf8'));
  const mc = validateManifest(manifest, { adapterId: manifest.id });
  ok(mc.ok === true, 'Ollama manifest 通过 v1 校验');
  eq(manifest.id, OLLAMA_ADAPTER_ID, 'adapter id');
  eq(manifest.origin, 'local', '本地来源');
  eq(manifest.cost.billable, false, '本地免费');
  eq(manifest.capabilities[0].dynamicModels, true, '允许 DSH 目录里新增的 Ollama 模型（dynamicModels）');
  eq(manifest.capabilities[0].models.map((m) => m.id), OLLAMA_MODELS, 'manifest 声明当前三个 Ollama 模型');
  ok(manifest.capabilities[0].models.every((m) => m.input.includes('image') === false), 'Ollama 小模型如实只声明文本输入，不冒充 vision');
  eq(providerKind('ollama'), 'local', 'providerKind(ollama)=local（不再是 legacy-local）');
  eq(providerKind(QWEN4_PROVIDER), 'local', 'Qwen4 仍为 local');
  eq(providerKind('genzai-main'), 'legacy-alias', 'genzai-* 内部别名分类为 legacy-alias');
  eq(providerKind('deepseek-official'), 'cloud', 'deepseek-official 为云端提供方（DSH 默认使用）');
  ok(validateAssignmentsAgainstCatalog({ main: { provider: 'genzai-main', model: 'deepseek-flash' }, background: { title: { provider: 'genzai-qq', model: 'deepseek-v4-pro' } } }, await textSource.readCatalog()).length === 0, '旧 genzai-* 提供方名在校验时按只读兼容归一为 deepseek-official（通过）');
  eq(normalizeAssignments({ main: { provider: 'genzai-main', model: 'deepseek-flash' }, qq: { provider: 'ollama', model: 'deepseek-r1:8b' } }).main, { provider: 'deepseek-official', model: 'deepseek-flash' }, 'normalizeAssignments 自动把旧 provider 改写为 deepseek-official');
  eq(normalizeAssignments({ qq: { provider: 'ollama', model: 'deepseek-r1:8b' } }).qq.provider, 'ollama', 'ollama 分配原样保留');

  // ── 2. hooks：DSH live + 11434 可达才 ready ────────────────────────────────
  eq((await ollamaHooks.health()).state, 'unavailable', 'Ollama 服务没跑 → unavailable');
  eq((await ollamaHooks.health()).reasons[0].code, 'OLLAMA_NOT_CONNECTED', '未连接原因码');
  ok(/11434/.test((await ollamaHooks.health()).reasons[0].hint) && /不会自动改用付费云/.test((await ollamaHooks.health()).reasons[0].hint), '未连接 hint 说明地址且不会改用付费云');
  ollamaProbe = { ok: true, reachable: true, status: 200, models: OLLAMA_MODELS };
  eq((await ollamaHooks.health()).state, 'ready', 'DSH 目录有该模型 + 11434 可达 → ready');
  ollamaProbe = { ok: true, reachable: true, status: 200, models: ['qwen2.5:7b-instruct'] };
  const noR1 = createDshTextHooks({ ctx, textSource, provider: OLLAMA_PROVIDER, model: 'deepseek-r1:8b', billable: false });
  eq((await noR1.health()).state, 'unavailable', 'Ollama 可达但没列出该模型 → unavailable');
  eq((await noR1.health()).reasons[0].code, 'OLLAMA_MODEL_MISSING', '缺模型原因码');
  ollamaProbe = { ok: true, reachable: true, status: 200, models: OLLAMA_MODELS };
  const noLlm = createDshTextSource({ ctx: { get: () => null }, probeOllama: async () => ollamaProbe });
  const noLlmHooks = createDshTextHooks({ ctx, textSource: noLlm, provider: OLLAMA_PROVIDER, model: 'deepseek-r1:1.5b' });
  eq((await noLlmHooks.health()).state, 'unavailable', 'DSH 目录不可用 → unavailable');
  const ghostHooks = createDshTextHooks({ ctx, textSource, provider: OLLAMA_PROVIDER, model: 'ghost:1b' });
  eq((await ghostHooks.health()).state, 'unconfigured', 'DSH 目录没有的模型 → unconfigured（不编造）');
  await assert.rejects(() => ghostHooks.execute({ model: 'ghost:1b', params: { prompt: 'hi' } }), (e) => e.code === 'CAPABILITY_NOT_CONFIGURED');
  streamCalls.length = 0;
  const exec = await ollamaHooks.execute({ model: 'deepseek-r1:8b', params: { prompt: '你好', maxTokens: 16 } });
  eq(exec.status, 'succeeded', 'Ollama hooks 经 DSH stream 执行成功（假流）');
  eq(exec.result.text, 'ok:ollama/deepseek-r1:8b', '文本返回');
  eq(streamCalls.at(-1).provider, 'ollama', 'stream provider=ollama');
  eq(streamCalls.at(-1).model, 'deepseek-r1:8b', 'stream model 来自调用上下文（适配器级多模型）');
  eq((await ollamaHooks.estimate({ params: { prompt: 'x' } })).estimateMicros, 0, 'Ollama 估价 0 元');
  eq((await ollamaHooks.settle({ result: exec.result })).settledMicros, 0, 'Ollama 结算 0 元');
  eq((await ollamaHooks.health()).state, 'ready', '适配器级健康（服务可达）');

  // ── 3. 适配器解析：声明模型与今后 DSH 新增模型 ─────────────────────────────
  const reg = { candidates: ({ capability }) => capability === 'text' ? [
    { manifest }, { manifest: JSON.parse(fs.readFileSync(path.join(ROOT, 'src/capabilities/adapters/local.dsh.qwen4/manifest.json'), 'utf8')) },
  ] : [] };
  eq(adapterIdForDshModel(reg, 'ollama', 'qwen2.5:7b-instruct'), OLLAMA_ADAPTER_ID, 'Ollama 声明模型 → local.dsh.ollama');
  eq(adapterIdForDshModel(reg, 'ollama', 'llama3.2:3b'), OLLAMA_ADAPTER_ID, 'DSH 目录里以后新增的 Ollama 模型（dynamicModels）也映射到 local.dsh.ollama');
  eq(adapterIdForDshModel(reg, 'genzai-main', 'deepseek-flash'), null, '旧别名不会映射到任何本地适配器');
  eq(adapterIdForDshModel(reg, 'deepseek-official', 'deepseek-flash'), null, '未核价云端没有受控文字适配器');
  eq(modelFor(reg.candidates({ capability: 'text' })[0], 'text', 'llama3.2:3b')?.id, 'llama3.2:3b', 'router.modelFor 对 dynamicModels 适配器合成显式模型定义');
  eq(modelFor(reg.candidates({ capability: 'text' })[0], 'text', 'ghost:1b')?.id, 'ghost:1b', 'dynamicModels 允许显式请求（是否真实存在由 DSH 目录/Ollama 探测决定）');

  // ── 4. 真实能力服务（内置发现）+ fake ctx ───────────────────────────────────
  capabilityService = createCapabilityService({
    dataHome: tempRoot, repoRoot: ROOT, pluginLog: () => {}, guardContext: () => ({ profile: 'main', lifeSleeping: guards.sleeping, selfWorkActive: guards.selfWork, intentActive: false }),
    adapterHooks: { [QWEN4_ADAPTER_ID]: qwenHooks, [OLLAMA_ADAPTER_ID]: ollamaHooks },
    validateTextAssignments: async (a) => validateAssignmentsAgainstCatalog(a, await textSource.readCatalog({ force: true })),
  });
  await capabilityService.ensureReady();
  eq(capabilityService.registry.get(OLLAMA_ADAPTER_ID)?.manifest.kind, 'model', '内置发现注册 local.dsh.ollama');
  eq(capabilityService.registry.invalid().length, 0, '内置适配器零非法');
  runner = createDshTextRunner({ ctx, capabilityService, textSource, tokenBudget: null });
  const center = createTextCenter({ textSource, capabilityService });

  let state = await center.getPageState();
  const pids = state.catalog.providers.map((p) => p.id);
  ok(pids.includes('deepseek-official') && pids.includes('ollama') && pids.includes(QWEN4_PROVIDER) && pids.includes('minimax-cn'), '页面列出真实 live 且有模型的提供方');
  ok(!pids.includes('dormant-one') && !pids.includes('genzai-bili'), '未激活提供方不再常驻列表');
  ok(!pids.some((id) => id.startsWith('genzai-')), 'genzai-* 内部别名不出现在提供方列表');
  ok(!JSON.stringify(state.catalog).includes('genzai-'), '整个页面目录 JSON 不含 genzai-* 别名');
  ok(!pids.includes('deepseek-account'), '与 deepseek-official 同模型的重复提供方 deepseek-account 被合并隐藏');
  eq(pids.filter((id) => id === 'deepseek-official').length, 1, 'deepseek-official 只保留一个入口');
  ok(state.catalog.hidden.dormantProviders >= 1 && state.catalog.hidden.legacyAliases >= 1 && state.catalog.hidden.duplicateProviders >= 1, '隐藏计数只给数量，不露出旧别名 id');
  eq(state.catalog.default, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }, 'DSH 默认选择保留');
  const oModels = state.catalog.models.filter((m) => m.provider === 'ollama');
  eq(oModels.map((m) => m.id), OLLAMA_MODELS, 'Ollama 三个小模型都按 DSH 实时目录列出');
  ok(oModels.every((m) => m.kind === 'local' && m.billable === false && m.selectable === true && m.adapterId === OLLAMA_ADAPTER_ID), 'Ollama 是本地免费可分配项');
  ok(oModels.every((m) => m.state === 'ready' && m.callable === true && m.stateLabel === '就绪'), 'Ollama 服务可达时三个模型 ready/可调用');
  ok(state.options.some((o) => o.key === 'ollama::deepseek-r1:8b') && state.options.some((o) => o.key === 'ollama::qwen2.5:7b-instruct'), '分配下拉含 Ollama 模型');
  ok(!state.options.some((o) => String(o.provider).startsWith('genzai-')), '分配下拉不含 genzai-* 别名');
  ok(state.options.some((o) => o.key === 'deepseek-official::deepseek-flash') && state.options.some((o) => o.key === 'deepseek-official::deepseek-v4-pro'), 'deepseek-official 的 Flash/Pro 仍可选');
  const officialModels = state.catalog.models.filter((m) => m.provider === 'deepseek-official');
  ok(officialModels.every((m) => m.billable === true && m.callable === false && m.reason.code === 'PRICE_UNKNOWN'), '云端 deepseek-official 未核价：只展示为 DSH 备选，不进入受控调用');

  // Ollama 服务没跑 → 如实不可用、不可调用，但仍可作为分配项展示
  ollamaProbe = { ok: false, reachable: false, reasonCode: 'OLLAMA_NOT_CONNECTED' };
  state = await center.probe();
  const down = state.catalog.models.find((m) => m.key === 'ollama::deepseek-r1:8b');
  eq(down.state, 'unavailable', 'Ollama 没跑 → unavailable');
  eq(down.callable, false, 'Ollama 没跑不可调用');
  eq(down.stateLabel, '未连接', 'Ollama 没跑页面标未连接');
  ok(/不会自动改用付费云/.test(down.hint), '不可用时说明不会自动改用付费云');
  eq((await center.test({ provider: 'ollama', model: 'deepseek-r1:8b' })).code, 'CAPABILITY_UNAVAILABLE', 'Ollama 没跑时主人测试如实失败，不转付费云');
  ollamaProbe = { ok: true, reachable: true, status: 200, models: OLLAMA_MODELS };
  state = await center.probe();
  ok(state.catalog.models.filter((m) => m.provider === 'ollama').every((m) => m.state === 'ready'), 'Ollama 服务恢复后可重新检测为就绪');

  // ── 5. 分配校验与解析：ollama 可分配给后台/角色；effort 如实拒绝 ─────────────
  const allAssign = { main: { provider: 'ollama', model: 'qwen2.5:7b-instruct' }, qq: { provider: 'ollama', model: 'deepseek-r1:8b' }, background: { title: { provider: 'ollama', model: 'deepseek-r1:1.5b' }, petChat: { provider: 'ollama', model: 'qwen2.5:7b-instruct' } } };
  eq(validateAssignmentsAgainstCatalog(allAssign, await textSource.readCatalog({ force: true })), [], 'Ollama 可分配给角色与后台任务，校验通过');
  ok(validateAssignmentsAgainstCatalog({ background: { title: { provider: 'ollama', model: 'deepseek-r1:8b', reasoningEffort: 'high' } } }, await textSource.readCatalog()).some((p) => p.includes('不支持思考强度')), 'Ollama 不支持 reasoningEffort：显式指定被拒绝');
  ok(validateAssignmentsAgainstCatalog({ main: { provider: 'ollama', model: 'not-installed:1b' } }, await textSource.readCatalog()).some((p) => p.includes('没有')), 'DSH 目录里不存在的 Ollama 模型被拒绝');
  const saved = await center.assign({ textAssignments: allAssign });
  eq(saved.ok, true, '主人把主循环/QQ/后台任务分配给 Ollama 本地小模型：保存成功');
  const savedLegacy = await center.assign({ textAssignments: { main: { provider: 'genzai-main', model: 'deepseek-flash' }, background: { title: { provider: 'genzai-qq', model: 'deepseek-v4-pro' } } } });
  eq(savedLegacy.ok, true, '提交旧 genzai-* 分配被自动改写后保存成功');
  const persisted = (await capabilityService.getPreferencesView()).preferences.textAssignments;
  eq(persisted.main, { provider: 'deepseek-official', model: 'deepseek-flash' }, '保存到盘上的是 deepseek-official（不是旧名）');
  eq(persisted.background.title, { provider: 'deepseek-official', model: 'deepseek-v4-pro' }, '后台旧名也被改写为 deepseek-official');
  ok(!JSON.stringify(persisted).includes('genzai-'), '偏好文件里没有旧别名');
  state = await center.getPageState();
  eq(state.roles.find((r) => r.id === 'main').effective, { provider: 'deepseek-official', model: 'deepseek-flash', source: 'assignment' }, '页面有效目标为 deepseek-official/deepseek-flash');
  eq(resolveAssignment({ textAssignments: allAssign }, { task: 'title', catalog: await textSource.readCatalog() }), { provider: 'ollama', model: 'deepseek-r1:1.5b', source: 'assignment' }, '后台任务显式分配 Ollama 生效');
  eq(resolveAssignment({ textAssignments: allAssign }, { role: 'qq', catalog: await textSource.readCatalog() }).provider, 'ollama', 'QQ 角色槽位可分配 Ollama');

  // 重新保存 allAssign 给下面的运行测试
  await center.assign({ textAssignments: allAssign });

  // ── 6. 后台任务 / 角色槽位经 Ollama 受控调用（免费）；睡眠守卫仍生效 ─────────
  streamCalls.length = 0;
  const titleOut = await runner.complete({ task: 'memoryTitle', system: '起标题', user: '给这段起个标题', maxTokens: 24 });
  eq(titleOut.text, 'ok:ollama/deepseek-r1:1.5b', '后台起标题经 Ollama 小模型返回');
  eq(streamCalls.at(-1).provider, 'ollama', '后台任务走 ollama provider');
  eq(streamCalls.at(-1).model, 'deepseek-r1:1.5b', '后台 title 用分配的 Ollama 模型');
  eq(titleOut.costMicros, 0, 'Ollama 后台任务免费 0 元');
  eq(titleOut.adapter, OLLAMA_ADAPTER_ID, '后台任务 adapter=local.dsh.ollama');
  const taskFiles = fs.readdirSync(path.join(tempRoot, 'capabilities', 'tasks')).filter((f) => f.endsWith('.json'));
  const newest = taskFiles.map((f) => JSON.parse(fs.readFileSync(path.join(tempRoot, 'capabilities', 'tasks', f), 'utf8'))).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  eq(newest.billable, false, 'Ollama 任务账本记免费');
  eq(newest.origin, 'system', '后台任务来源 system');
  const mcDirect = createModelComplete({ ctx, textRunner: runner });
  const titled = await mcDirect.complete({ task: 'memoryTitle', system: 's', user: 'u', maxTokens: 16 });
  ok(titled.startsWith('ok:ollama/'), 'modelComplete → textRunner → Ollama 小模型');
  const pet = await runner.complete({ task: 'petChat', system: '桌宠', user: '在吗', maxTokens: 16 });
  eq(pet.model, 'qwen2.5:7b-instruct', 'petChat 分配的 qwen2.5 Ollama 模型成功');
  const direct = await runner.resolveDirectTarget({ task: 'petChat', requireImage: true });
  eq(direct.code, 'PET_VISION_MODEL_NO_IMAGE', 'Ollama 小模型不接收图片：看图直连如实拒绝（OCR 降级由调用方决定）');
  eq((await runner.resolveDirectTarget({ task: 'petChat', requireImage: false })).ok, true, '同一 Ollama 模型可处理纯文本');
  streamCalls.length = 0; guards.sleeping = true;
  await assert.rejects(() => runner.complete({ task: 'memoryTitle', system: 's', user: 'u', maxTokens: 16 }), (e) => e.code === 'CAPABILITY_DENIED_SLEEPING');
  eq(streamCalls.length, 0, '睡眠时 Ollama 后台任务也被冻结');
  guards.sleeping = false;

  // 角色槽位（QQ）显式分配 Ollama：runTextInternal 用 system 来源也走本地免费
  streamCalls.length = 0;
  const qqEnv = await capabilityService.runTextInternal({ provider: 'ollama', model: 'deepseek-r1:8b', params: { prompt: 'qq', maxTokens: 16 }, origin: 'system', session: 'text-bg:qq' });
  eq(qqEnv.ok, true, '角色槽位分配的 Ollama 模型经受控通道可调用');
  eq(streamCalls.at(-1).model, 'deepseek-r1:8b', 'QQ 分配 deepseek-r1:8b 生效');
  eq(qqEnv.usage?.settledCostMicros ?? 0, 0, 'QQ 角色 Ollama 调用免费');
  // 旧 genzai-* provider 直接传进受控通道 → 自动归一到 deepseek-official → 未核价零请求（不悄悄走旧路由）
  streamCalls.length = 0;
  const legacyEnv = await capabilityService.runTextInternal({ provider: 'genzai-qq', model: 'deepseek-flash', params: { prompt: 'x', maxTokens: 8 }, origin: 'system' });
  eq(legacyEnv.ok, false, '旧 genzai-* 提供方名不再用于新调用');
  eq(legacyEnv.error.code, 'CAPABILITY_PRICE_UNKNOWN', '旧名归一到 deepseek-official 后按未核价云端拒绝');
  eq(streamCalls.length, 0, '旧别名零模型调用');
  // Ollama 不可达 → 后台如实失败，不自动改用付费云/其它 provider
  ollamaProbe = { ok: false, reachable: false, reasonCode: 'OLLAMA_NOT_CONNECTED' };
  await center.probe(); streamCalls.length = 0;
  await assert.rejects(() => runner.complete({ task: 'memoryTitle', system: 's', user: 'u', maxTokens: 16 }), (e) => e.code === 'CAPABILITY_UNAVAILABLE' && /11434|Ollama/.test(e.hint || e.message));
  eq(streamCalls.length, 0, 'Ollama 没跑时后台零模型调用，不转付费云');
  ollamaProbe = { ok: true, reachable: true, status: 200, models: OLLAMA_MODELS };
  await center.probe();

  // ── 7. home_capability run 显式 adapter=local.dsh.ollama model=… 可发现/可运行 ─
  streamCalls.length = 0;
  const toolRun = await capabilityService.invoke('run', { action: 'run', capability: 'text', adapter: OLLAMA_ADAPTER_ID, model: 'deepseek-r1:8b', params: { prompt: 'hi', maxTokens: 16 } }, { scope: 'main' });
  eq(toolRun.ok, true, 'home_capability run capability=text adapter=local.dsh.ollama model=deepseek-r1:8b 可运行');
  eq(streamCalls.at(-1).provider, 'ollama', '工具入口走 ollama（本地）');
  eq(toolRun.usage?.settledCostMicros ?? 0, 0, '工具入口 Ollama 调用免费');
  const toolRunFuture = await capabilityService.invoke('run', { action: 'run', capability: 'text', adapter: OLLAMA_ADAPTER_ID, model: 'llama3.2:3b', params: { prompt: 'hi', maxTokens: 16 } }, { scope: 'main' });
  eq(toolRunFuture.ok, false, 'DSH 目录里没有的 Ollama 模型被拒绝，即使属于动态模型');
  guards.selfWork = true;
  const denied = await capabilityService.invoke('run', { action: 'run', capability: 'text', adapter: OLLAMA_ADAPTER_ID, model: 'deepseek-r1:8b', params: { prompt: 'hi' } }, { scope: 'main' });
  eq(denied.error.code, 'CAPABILITY_DENIED_SCOPE', '自选回合仍被守卫拒绝');
  guards.selfWork = false;
  const listEnv = await capabilityService.invoke('list', { action: 'list', capability: 'text' }, { scope: 'main' });
  ok(listEnv.ok === true && JSON.stringify(listEnv).includes(OLLAMA_ADAPTER_ID), 'home_capability list（默认只列 ready）能发现 local.dsh.ollama');
  const listAll = await capabilityService.invoke('list', { action: 'list', capability: 'text', includeUnavailable: true }, { scope: 'main' });
  ok(listAll.ok === true && JSON.stringify(listAll).includes('local.dsh.qwen4'), 'list includeUnavailable 仍能发现 local.dsh.qwen4');
  const ollamaListed = listEnv.capabilities?.find((c) => c.id === 'text')?.adapters?.find((a) => a.id === OLLAMA_ADAPTER_ID);
  ok(Boolean(ollamaListed) && ollamaListed.billable === false && ollamaListed.origin === 'local', 'list 中 Ollama 标本地免费（origin 不限）');

  console.log(`✅ test-text-dsh-ollama 通过（${checks} 项断言）`);
} finally {
  try { capabilityService?.close(); } catch {}
  try { paidService?.close(); } catch {}
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
