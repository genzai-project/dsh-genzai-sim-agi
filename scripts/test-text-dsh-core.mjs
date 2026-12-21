// @domain bridge
// P76-S3 文字真源核心：DSH 目录/只读健康、Qwen4 hooks、分配解析、可选 launcher（假进程/假端口）、旧配置迁移备份回滚。
// 全部离线：不发真实网络/不启动真实进程/不调用付费接口；临时根仅 $env:TEMP\genzai-text-core-*。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDshTextSource, createDshTextHooks, collectDshStream, buildStreamOptions,
  resolveAssignment, normalizeAssignments, validateAssignmentsAgainstCatalog, adapterIdForDshModel, providerKind,
  QWEN4_PROVIDER, QWEN4_MODEL, QWEN4_ADAPTER_ID,
} from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-dsh.js';
import { createDshTextRunner } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-runner.js';
import {
  planTextAssignments, applyTextMigration, rollbackTextMigration, migrationPaths,
} from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-migration.js';
import { createModelComplete } from '../plugins/dsh-genzai-sim-agi/lib/model-complete.js';
import { validateManifest } from '../src/capabilities/manifest.js';
import { createRegistry } from '../src/capabilities/registry.js';
import * as textProviders from '../src/capabilities/text-providers.js';
import { parseModelSpec, subsystemModel, resolveSubsystemModel } from '../src/subsystems/model-config.js';

let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-text-core-'));
if (!tempRoot.startsWith(os.tmpdir()) || !path.basename(tempRoot).startsWith('genzai-text-core-')) throw new Error('临时目录越界');

function makeCtx({ catalogMode = 'full', defaultSelection = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }, streamFactory = null } = {}) {
  const calls = { stream: [], listProviders: 0, listModels: 0, resolve: 0 };
  const providers = {
    'qwen4-kvmem': [{ id: QWEN4_MODEL, name: 'Qwen4-35B-A3B', inputModalities: ['text', 'image'] }],
    'deepseek-official': [{ id: 'deepseek-flash', name: 'DeepSeek Flash', inputModalities: ['text', 'image'] }],
    'minimax-cn': [{ id: 'MiniMax-M2.7', name: 'MiniMax M2.7', inputModalities: ['text'] }, { id: 'MiniMax-M4', name: 'MiniMax M4', inputModalities: ['text', 'image'] }],
    'ollama': [{ id: 'qwen2.5:7b-instruct', name: '旧 Ollama 模型', inputModalities: ['text'] }],
  };
  const resolved = {
    [`${QWEN4_PROVIDER}/${QWEN4_MODEL}`]: { provider: QWEN4_PROVIDER, id: QWEN4_MODEL, name: 'Qwen4-35B-A3B', context: { contextWindow: 65536 }, defaultMaxTokens: 4096, inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'low' } },
    'minimax-cn/MiniMax-M2.7': { provider: 'minimax-cn', id: 'MiniMax-M2.7', name: 'MiniMax M2.7', context: { contextWindow: 204800 }, inputModalities: ['text'] },
  };
  const llm = {
    async listProviders() { calls.listProviders += 1; return [{ id: QWEN4_PROVIDER, name: 'Qwen4 本地' }, { id: 'deepseek-official', name: 'DeepSeek' }, { id: 'minimax-cn', name: 'MiniMax' }, { id: 'ollama', name: '旧 Ollama' }, { id: 'broken-provider', name: '坏目录' }]; },
    async listConfigurableProviders() { return [{ provider: 'dormant-one', displayName: '未激活提供方', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'dormant-one'] }]; },
    async listModels(provider) { calls.listModels += 1; if (catalogMode === 'list-fail') throw new Error('raw-secret-should-not-leak'); if (provider === 'broken-provider') throw new Error('catalog exploded secret'); if (!providers[provider]) return []; return providers[provider]; },
    async resolveModelInfo(provider, model) { calls.resolve += 1; if (catalogMode === 'no-resolve') throw new Error('no'); return resolved[`${provider}/${model}`] || { provider, id: model, name: model }; },
    stream(opts) { calls.stream.push(opts); return streamFactory ? streamFactory(opts, calls.stream.length) : (async function* () { yield { type: 'text-delta', text: '本地正常' }; yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } }; yield { type: 'finish', reason: { kind: 'stop' } }; })(); },
  };
  const ctx = {
    get(name) {
      if (name === 'llm') return catalogMode === 'no-llm' ? null : llm;
      if (name === 'agentDefaultModel') return catalogMode === 'no-default' ? null : { currentSelection: () => defaultSelection };
      return null;
    },
  };
  return { ctx, llm, calls };
}

try {
  // ── 1. manifest 标准 ────────────────────────────────────────────────────────
  const manifestRaw = JSON.parse(fs.readFileSync(new URL('../src/capabilities/adapters/local.dsh.qwen4/manifest.json', import.meta.url), 'utf8'));
  const mcheck = validateManifest(manifestRaw, { adapterId: manifestRaw.id });
  ok(mcheck.ok === true, 'Qwen4 manifest 通过标准校验');
  eq(manifestRaw.id, QWEN4_ADAPTER_ID, 'adapter id 遵循契约');
  eq(manifestRaw.cost.billable, false, 'Qwen4 本地免费');
  eq(manifestRaw.capabilities[0].id, 'text', '只声明 text 能力');
  ok(manifestRaw.tests.offline.every((p) => fs.existsSync(new URL(`../${p}`, import.meta.url))), 'manifest 离线测试路径真实存在');
  const reg = createRegistry({ adapters: [{ manifest: manifestRaw, hooks: {} }] });
  eq(reg.all().length, 1, 'Qwen4 manifest 可注册');
  eq(adapterIdForDshModel(reg, QWEN4_PROVIDER, QWEN4_MODEL), QWEN4_ADAPTER_ID, 'Qwen4 目标映射到本地适配器');
  eq(adapterIdForDshModel(reg, 'deepseek-official', 'deepseek-flash'), null, '云端未接入时没有可调用适配器');
  ok(manifestRaw.capabilities[0].models[0].input.includes('image'), 'Qwen4 保留图片输入声明（桌宠看图）');

  // ── 1b. P76-FIX-S1：provider 归一纯函数（旧 genzai-* 只作只读别名，统一到 deepseek-official） ──
  const TP = textProviders;
  eq(TP.DEFAULT_TEXT_PROVIDER, 'deepseek-official', '统一 DeepSeek 提供方为 deepseek-official');
  eq([...TP.LEGACY_TEXT_PROVIDER_IDS].sort(), ['genzai-bili', 'genzai-main', 'genzai-paint', 'genzai-qq', 'genzai-wechat', 'genzai-work'], '旧别名表恰好是六个分系统路由名');
  eq(TP.canonicalTextProvider('genzai-main'), 'deepseek-official', 'genzai-main → deepseek-official');
  eq(TP.canonicalTextProvider('genzai-qq'), 'deepseek-official', 'genzai-qq → deepseek-official');
  eq(TP.canonicalTextProvider('genzai-bili'), 'deepseek-official', 'genzai-bili → deepseek-official');
  eq(TP.canonicalTextProvider('genzai-work'), 'deepseek-official', 'genzai-work → deepseek-official');
  eq(TP.canonicalTextProvider('genzai-paint'), 'deepseek-official', 'genzai-paint → deepseek-official');
  eq(TP.canonicalTextProvider('genzai-wechat'), 'deepseek-official', 'genzai-wechat → deepseek-official');
  eq(TP.canonicalTextProvider('genzai-other'), 'deepseek-official', '其它 genzai-* 内部名也不作为独立 provider');
  eq(TP.canonicalTextProvider('ollama'), 'ollama', 'ollama 原样保留');
  eq(TP.canonicalTextProvider(' deepseek-official '), 'deepseek-official', '规范化首尾空白');
  eq(TP.canonicalTextProvider(''), '', '空 provider 保持空');
  ok(TP.isLegacyTextProvider('genzai-main') && TP.isLegacyTextProvider('GENZAI-QQ'), '旧名识别大小写不敏感');
  ok(!TP.isLegacyTextProvider('ollama') && !TP.isLegacyTextProvider('deepseek-official'), '新提供方不是旧别名');
  ok(TP.isHiddenTextProvider('genzai-paint') && !TP.isHiddenTextProvider('minimax-cn'), '隐藏判定只针对 genzai-*');
  eq(TP.canonicalProviderModelRef('genzai-bili/deepseek-v4-pro'), 'deepseek-official/deepseek-v4-pro', 'provider/model 字符串读取时归一（保留模型名）');
  eq(TP.canonicalProviderModelRef('ollama/deepseek-r1:8b'), 'ollama/deepseek-r1:8b', '非旧别名引用原样返回');
  eq(TP.canonicalProviderModelRef('deepseek-flash'), 'deepseek-flash', '纯模型名不擅加 provider');
  eq(TP.canonicalProviderModelRef(''), '', '空字符串原样返回');
  eq(TP.canonicalModelSpec({ provider: 'genzai-work', model: 'deepseek-flash', reasoningEffort: 'high' }), { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }, '对象形态只换 provider，保留模型/强度');
  const sameSpec = { provider: 'ollama', model: 'deepseek-r1:8b' };
  eq(TP.canonicalModelSpec(sameSpec), sameSpec, '已是规范 provider 的对象不改动');
  const rewritten = TP.rewriteLegacyAssignments({ main: { provider: 'genzai-main', model: 'deepseek-flash' }, work: 'default', background: { title: { provider: 'genzai-qq', model: 'deepseek-v4-pro' }, petChat: { provider: 'ollama', model: 'deepseek-r1:8b' } } });
  ok(rewritten.changed === true, 'rewriteLegacyAssignments 报告有旧 provider 被改写');
  eq(rewritten.assignments.main.provider, 'deepseek-official', '角色槽位旧 provider 归一');
  eq(rewritten.assignments.work, 'default', '显式 default 保留');
  eq(rewritten.assignments.background.title.provider, 'deepseek-official', '后台槽位旧 provider 归一');
  eq(rewritten.assignments.background.petChat.provider, 'ollama', 'Ollama 后台分配不被改写');
  ok(TP.rewriteLegacyAssignments(rewritten.assignments).changed === false, '改写后再改写为 no-op（幂等）');
  eq(parseModelSpec('genzai-qq/deepseek-v4-pro'), { provider: 'deepseek-official', model: 'deepseek-v4-pro' }, '子系统模型串读取时归一 provider、保留 Pro');
  eq(parseModelSpec({ provider: 'genzai-main', model: 'deepseek-flash' }, 'deepseek-official').provider, 'deepseek-official', '对象形态同样归一');
  eq(parseModelSpec('deepseek-flash', 'genzai-main').provider, 'deepseek-official', '回退 provider 也归一（不写旧名）');
  const subSpec = subsystemModel({ dsh: { provider: 'deepseek-official' }, subsystems: { qq: { model: 'genzai-qq/deepseek-flash', effort: 'high' } } }, 'qq');
  eq(subSpec.provider, 'deepseek-official', 'subsystemModel 返回统一 provider');
  eq(subSpec.model, 'deepseek-flash', 'subsystemModel 保留模型选择');
  eq(subSpec.effort, 'high', 'subsystemModel 保留 effort（各子系统独立选强度）');
  const resolvedSub = resolveSubsystemModel({ dsh: { provider: 'deepseek-official', model: 'deepseek-flash' }, subsystems: { bili: { model: 'genzai-bili/deepseek-v4-pro', effort: 'max' } } }, 'bili');
  eq(resolvedSub.provider, 'deepseek-official', 'resolveSubsystemModel 归一旧路由');
  eq(resolvedSub.model, 'deepseek-v4-pro', 'resolveSubsystemModel 保留 Pro 选择');
  eq(resolvedSub.effort, 'max', 'resolveSubsystemModel 保留 max effort');
  eq(resolvedSub.source, 'config', '子系统显式模型来源 config');
  eq(resolveSubsystemModel({}, 'paint'), { provider: 'deepseek-official', model: 'deepseek-flash', effort: '', configured: false, source: 'default' }, '未配置时默认 deepseek-official/deepseek-flash（不再是旧别名）');
  eq(resolveSubsystemModel({ dsh: { provider: 'genzai-main', model: 'genzai-main/deepseek-v4-pro' } }, 'qq').provider, 'deepseek-official', 'dsh 默认 provider/model 旧写法也归一');
  eq(normalizeAssignments({ qq: { provider: 'genzai-qq', model: 'deepseek-flash' } }).qq.provider, 'deepseek-official', 'normalizeAssignments 输出统一 provider');

  // ── 2. DSH 目录真源 + 缺接口/异常如实 ──────────────────────────────────────
  const { ctx, calls } = makeCtx();
  const source = createDshTextSource({ ctx, cacheTtlMs: 60000, probeQwen4: async () => ({ ok: false, reachable: false, reasonCode: 'QWEN4_NOT_CONNECTED' }) });
  const cat = await source.readCatalog();
  eq(validateAssignmentsAgainstCatalog({ main: { provider: 'genzai-main', model: 'deepseek-flash' } }, cat).length, 0, '旧名分配校验按归一后的 deepseek-official 通过（只读兼容）');
  ok(cat.ok === true, '正常读取 DSH 目录');
  eq(cat.providers.find((p) => p.id === QWEN4_PROVIDER).kind, 'local', 'Qwen4 provider 分类本地');
  eq(cat.providers.find((p) => p.id === 'ollama').kind, 'local', 'DSH 目录里的 Ollama 分类为本地免费');
  eq(cat.providers.find((p) => p.id === 'minimax-cn').kind, 'cloud', 'MiniMax 分类云端');
  eq(providerKind('genzai-main'), 'legacy-alias', 'genzai-* 内部路由别名分类（不进页面列表）');
  eq(cat.providers.find((p) => p.id === 'dormant-one').live, false, '未激活的 configurable provider 如实展示为未激活');
  eq(cat.providers.find((p) => p.id === 'dormant-one').state, 'unconfigured', '未激活 provider 状态 unconfigured');
  eq(cat.providers.find((p) => p.id === 'broken-provider').state, 'error', '单个 provider listModels 失败只影响自身');
  ok(!JSON.stringify(cat).includes('catalog exploded secret'), '目录失败不回显原始异常文本');
  const q4 = cat.models.find((m) => m.provider === QWEN4_PROVIDER && m.id === QWEN4_MODEL);
  eq(q4.contextWindow, 65536, '使用 resolveModelInfo 精确上下文');
  eq(q4.reasoningEfforts.map((e) => e.id), ['low', 'high'], '思考强度来自 DSH resolveModelInfo');
  eq(q4.defaultEffort, 'low', '默认思考强度来自 DSH');
  eq(cat.models.some((m) => m.provider === 'ollama'), true, 'DSH live 的 Ollama 模型在目录中（kind=local，可分配）');
  ok(cat.models.every((m) => m.provider !== 'broken-provider'), '坏 provider 不编造模型');
  eq(cat.default, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }, '默认选择来自 agentDefaultModel.currentSelection');
  const before = calls.listProviders;
  await source.readCatalog();
  eq(calls.listProviders, before, '短 TTL 内使用缓存');
  await source.readCatalog({ force: true });
  eq(calls.listProviders, before + 1, 'force 重读真源');
  source.invalidate();
  await source.readCatalog();
  eq(calls.listProviders, before + 2, 'invalidate 后重读（模型目录变化事件路径）');

  const offCtx = makeCtx({ catalogMode: 'no-llm' });
  const offSource = createDshTextSource({ ctx: offCtx.ctx });
  const offCat = await offSource.readCatalog();
  eq(offCat.ok, false, 'llm 缺失时目录不可用');
  eq(offCat.code, 'DSH_TEXT_UNAVAILABLE', 'llm 缺失错误码');
  eq(offCat.models.length, 0, 'llm 缺失不退回旧 Ollama 模型目录');
  const noListModelsCtx = makeCtx();
  delete noListModelsCtx.llm.listModels;
  const noModelsCat = await createDshTextSource({ ctx: noListModelsCtx.ctx }).readCatalog();
  eq(noModelsCat.ok, true, '缺 listModels 时仍能读 providers');
  ok(noModelsCat.providers.filter((p) => p.live).every((p) => p.state === 'error'), '缺 listModels 的 live provider 标目录异常，不编模型');
  const noDefCat = await createDshTextSource({ ctx: makeCtx({ catalogMode: 'no-default' }).ctx }).readCatalog();
  eq(noDefCat.default, null, '无默认选择如实为 null');

  // ── 3. Qwen4 只读健康 + hooks ───────────────────────────────────────────────
  let probeResult = { ok: false, reachable: false, reasonCode: 'QWEN4_NOT_CONNECTED' };
  let probeCalls = 0;
  const hooksSource = createDshTextSource({ ctx, probeQwen4: async () => { probeCalls += 1; return probeResult; } });
  const hooks = createDshTextHooks({ ctx, textSource: hooksSource, provider: QWEN4_PROVIDER, model: QWEN4_MODEL, billable: false });
  const down = await hooks.health();
  eq(down.state, 'unavailable', 'Qwen4 未连接 → unavailable');
  eq(down.reasons[0].code, 'QWEN4_NOT_CONNECTED', '健康原因码保留');
  ok(/手动启动|切回/.test(down.reasons[0].hint) && /按需启动/.test(down.reasons[0].hint), '未连接 hint 给可走路径（含受控按需启动）');
  ok(probeCalls >= 1, '健康做只读探测');
  probeResult = { ok: true, reachable: true, models: [QWEN4_MODEL] };
  eq((await hooks.health()).state, 'ready', 'Qwen4 探测通过 + 目录存在 → ready');
  const noQwenSource = createDshTextSource({ ctx, probeQwen4: async () => ({ ok: true }) });
  noQwenSource.readCatalog = async () => ({ ok: true, providers: [], models: [], default: null });
  const noQwenHooks = createDshTextHooks({ ctx, textSource: noQwenSource, provider: QWEN4_PROVIDER, model: QWEN4_MODEL });
  const noQwenHealth = await noQwenHooks.health();
  eq(noQwenHealth.state, 'unconfigured', 'DSH 目录没有 Qwen4 → unconfigured');
  eq(noQwenHealth.reasons[0].code, 'MODEL_NOT_IN_DSH', '缺模型原因码');
  const noLlmHooks = createDshTextHooks({ ctx: makeCtx({ catalogMode: 'no-llm' }).ctx, textSource: createDshTextSource({ ctx: makeCtx({ catalogMode: 'no-llm' }).ctx }), provider: QWEN4_PROVIDER, model: QWEN4_MODEL });
  eq((await noLlmHooks.health()).state, 'unavailable', 'DSH 服务缺失 → unavailable');
  eq((await hooks.estimate({ params: { prompt: '你好', maxTokens: 16 } })).estimateMicros, 0, '免费估价 0 元');
  const exec = await hooks.execute({ params: { prompt: '你好', system: '系统提示', maxTokens: 32, temperature: 0.2, effort: 'low' } });
  eq(exec.status, 'succeeded', 'Qwen4 execute 成功');
  eq(exec.result.text, '本地正常', '收集 text-delta');
  eq(exec.result.finishReason, 'stop', 'finish stop 映射');
  eq(exec.result.usage, { inputTokens: 7, outputTokens: 3 }, '用量归一');
  const sent = calls.stream.at(-1);
  eq(sent.provider, QWEN4_PROVIDER, 'execute 走 ctx.llm.stream 的 Qwen4 provider');
  eq(sent.model, QWEN4_MODEL, 'execute 走 Qwen4 模型');
  eq(sent.system, '系统提示', 'system 透传');
  eq(sent.messages[0].content[0].text, '你好', '用户文字透传');
  eq(sent.maxTokens, 32, 'maxTokens 透传');
  eq(sent.reasoningEffort, 'low', '支持的 effort 透传');
  eq((await hooks.settle({ result: exec.result })).settledMicros, 0, '免费结算固定 0 元');
  eq((await hooks.settle({ result: exec.result })).unverified, false, '免费结算不标未核实');

  const badStreamCtx = makeCtx({ streamFactory: () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'raw Authorization: Bearer secret' } } }; })() });
  const badHooks = createDshTextHooks({ ctx: badStreamCtx.ctx, textSource: hooksSource, provider: QWEN4_PROVIDER, model: QWEN4_MODEL });
  await assert.rejects(() => badHooks.execute({ params: { prompt: 'x' } }), (e) => { ok(e.code === 'CAPABILITY_RATE_LIMITED', 'DSH RATE_LIMIT → CAPABILITY_RATE_LIMITED'); ok(!String(e.message).includes('secret'), '原始错误/密钥不透传'); return true; });
  const emptyHooks = createDshTextHooks({ ctx: makeCtx({ streamFactory: () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })() }).ctx, textSource: hooksSource, provider: QWEN4_PROVIDER, model: QWEN4_MODEL });
  await assert.rejects(() => emptyHooks.execute({ params: { prompt: 'x' } }), (e) => { ok(e.code === 'CAPABILITY_PROVIDER_ERROR', '空输出 → CAPABILITY_PROVIDER_ERROR'); return true; });
  const abortedHooks = createDshTextHooks({ ctx: makeCtx({ streamFactory: () => (async function* () { yield { type: 'finish', reason: { kind: 'aborted' } }; })() }).ctx, textSource: hooksSource, provider: QWEN4_PROVIDER, model: QWEN4_MODEL });
  await assert.rejects(() => abortedHooks.execute({ params: { prompt: 'x' } }), (e) => e.code === 'CAPABILITY_CANCELLED');
  const mapped = await collectDshStream((async function* () { yield { type: 'text-delta', text: 'a' }; yield { type: 'usage', usage: { prompt_tokens: 2, completion_tokens: 5 } }; yield { type: 'finish', reason: { kind: 'length' } }; })());
  eq(mapped.finishKind, 'length', 'finish length 保留');
  eq(mapped.usage, { inputTokens: 2, outputTokens: 5 }, '兼容 prompt_tokens/completion_tokens');
  const streamOpts = buildStreamOptions({ provider: 'p', model: 'm', params: { prompt: 'hi', json: true, system: 'sys', maxTokens: 3 }, reasoningEffort: 'high' });
  ok(streamOpts.system.includes('只输出一个合法 JSON 对象'), 'json:true 追加 JSON-only 约束');
  eq(streamOpts.reasoningEffort, 'high', '显式 reasoningEffort 优先');
  eq(streamOpts.messages[0].role, 'user', 'messages 角色保持 user');
  // 付费 hooks 未核价 → PRICE_UNKNOWN；虚构测试价可估/可结（仅测试 fixture，不代表真实价格）
  const paidHooks = createDshTextHooks({ ctx, textSource: hooksSource, provider: 'minimax-cn', model: 'MiniMax-M2.7', billable: true });
  eq((await paidHooks.estimate({ params: { prompt: 'x' } })).code, 'CAPABILITY_PRICE_UNKNOWN', '付费 hooks 未核价拒绝估价');
  ok((await paidHooks.settle({ task: { estimateMicros: 500 }, outcome: 'error' })).settledMicros === 500, '付费失败无用量按预估保守结算');
  const priced = createDshTextHooks({ ctx, textSource: hooksSource, provider: 'minimax-cn', model: 'MiniMax-M2.7', billable: true, pricePerTokenMicros: 1000 });
  const est = await priced.estimate({ params: { prompt: '1234', maxTokens: 10 } });
  ok(est.ok && est.unit === 'token' && est.estimateMicros === est.quantity * 1000, '测试用已定价 hooks 给上界估价');
  eq((await priced.settle({ providerUsage: { inputTokens: 4, outputTokens: 6 } })).settledMicros, 10000, '测试用已定价 hooks 按实际 token 结算');

  // ── 4. 分配解析/校验 ────────────────────────────────────────────────────────
  eq(normalizeAssignments({ main: 'default', junk: 'x', background: { title: { provider: 'p', model: 'm' }, nope: {} } }), { background: { title: { provider: 'p', model: 'm' } } }, 'normalizeAssignments 只保留合法槽位与对象');
  eq(resolveAssignment({}, { task: 'memoryTitle', catalog: cat }).source, 'local-free-default', '后台未分配 → 本地免费 Qwen4 默认');
  eq(resolveAssignment({}, { task: 'memoryTitle', catalog: cat }).provider, QWEN4_PROVIDER, '后台默认目标 Qwen4');
  eq(resolveAssignment({}, { role: 'qq', catalog: cat }), { ...cat.default, source: 'dsh-default' }, '其他角色未分配 → 跟随 DSH 默认（不改写）');
  eq(resolveAssignment({ textAssignments: { background: { petChat: { provider: 'minimax-cn', model: 'MiniMax-M2.7' } } } }, { task: 'petChat', catalog: cat }).model, 'MiniMax-M2.7', '显式后台分配优先（不因本地有 Qwen4 而覆盖）');
  const catNoQwen = { ...cat, models: cat.models.filter((m) => m.provider !== QWEN4_PROVIDER) };
  eq(resolveAssignment({}, { task: 'title', catalog: catNoQwen }).source, 'dsh-default', '无 Qwen4 时后台跟随 DSH 默认');
  eq(resolveAssignment({ textAssignments: { main: 'default' } }, { role: 'main', catalog: cat }).source, 'dsh-default', '显式 default 不写死旧值');
  eq(resolveAssignment({}, { role: 'main', catalog: cat }).source, 'dsh-default', '无分配时 main 也跟随 DSH 默认（迁移才写 Qwen4）');
  eq(validateAssignmentsAgainstCatalog({ main: { provider: 'qwen4-kvmem', model: QWEN4_MODEL } }, cat).length, 0, '合法分配校验通过');
  eq(validateAssignmentsAgainstCatalog({ main: { provider: 'ollama', model: 'qwen2.5:7b-instruct' } }, cat).length, 0, 'DSH 目录里 live 的 Ollama 模型可设为分配（本地免费）');
  ok(validateAssignmentsAgainstCatalog({ main: { provider: 'no-such', model: 'x' } }, cat).some((p) => p.includes('没有')), '不存在的模型被拒绝');
  ok(validateAssignmentsAgainstCatalog({ background: { title: { provider: QWEN4_PROVIDER, model: QWEN4_MODEL, reasoningEffort: 'max' } } }, cat).some((p) => p.includes('不支持 reasoningEffort')), '不支持的思考强度被拒绝');
  ok(validateAssignmentsAgainstCatalog({ main: 'default' }, { ok: false }).length === 1, 'DSH 目录不可用时不能校验分配（拒绝写入）');

  // ── 5. textRunner：后台走受控能力、付费错误不悄悄换家 ───────────────────────
  const runCalls = [];
  let runResponse = { ok: true, adapter: QWEN4_ADAPTER_ID, model: QWEN4_MODEL, taskId: 'cap_fixture0001', result: { text: '结果', usage: { inputTokens: 3, outputTokens: 2 } }, usage: { settledCostMicros: 0 } };
  const fakeService = {
    async getPreferencesView() { return { ok: true, preferences: { textAssignments: { background: { title: { provider: QWEN4_PROVIDER, model: QWEN4_MODEL, reasoningEffort: 'low' } } } } }; },
    async runTextInternal(arg) { runCalls.push(arg); return typeof runResponse === 'function' ? runResponse(arg) : runResponse; },
    async resolveTextTarget(arg) { return { ok: true, adapterId: QWEN4_ADAPTER_ID, provider: arg.provider, model: arg.model, billable: arg.provider !== QWEN4_PROVIDER, health: { state: 'ready', reasons: [] } }; },
  };
  const runnerSource = createDshTextSource({ ctx, cacheTtlMs: 60000 });
  await runnerSource.readCatalog();
  const runner = createDshTextRunner({ ctx, capabilityService: fakeService, textSource: runnerSource });
  const emitted = [];
  const mc = createModelComplete({ ctx, textRunner: runner, label: '角色卡总结', localText: { complete: async () => { throw new Error('legacy localText should not be called'); }, publicConfig: () => ({ enabled: true, defaultModel: 'old' }) } });
  const out = await mc.complete({ system: 'sys', user: '起个标题', maxTokens: 60, temperature: 0.7, task: 'memoryTitle' });
  eq(out, '结果', 'modelComplete 使用 textRunner 结果');
  eq(runCalls.length, 1, '后台小任务只经一次受控文字调用');
  eq(runCalls[0].origin, 'system', '后台来源为 system（不可自动付费）');
  eq(runCalls[0].provider, QWEN4_PROVIDER, '后台任务按分配走 Qwen4');
  eq(runCalls[0].params.effort, 'low', '传递支持的 reasoningEffort');
  eq(runCalls[0].params.maxTokens, 60, 'maxTokens 透传');
  ok(mc.available() === true, '有 DSH llm/目录时 available 为 true');
  ok(emitted.length === 0, '无旧本地回退调用');

  // DSH 默认是付费云 + 未显式分配 → runner 选它（不偷偷改成 Qwen4），但受控通道必须拒绝；这里用真实 service 的 PRICE_UNKNOWN 语义模拟。
  runResponse = { ok: false, error: { code: 'CAPABILITY_PRICE_UNKNOWN', error: '价格未核实', hint: '换本地' } };
  runCalls.length = 0;
  const fakeServiceDefault = { ...fakeService, async getPreferencesView() { return { ok: true, preferences: { textAssignments: {} } }; } };
  const runnerDefaultNoQwen = createDshTextSource({ ctx, cacheTtlMs: 60000 });
  const origRead = runnerDefaultNoQwen.readCatalog.bind(runnerDefaultNoQwen);
  runnerDefaultNoQwen.readCatalog = async (opts) => ({ ...(await origRead(opts)), models: (await origRead(opts)).models.filter((m) => m.provider !== QWEN4_PROVIDER) });
  const runnerDefault = createDshTextRunner({ ctx, capabilityService: fakeServiceDefault, textSource: runnerDefaultNoQwen });
  await assert.rejects(() => runnerDefault.complete({ task: 'title', system: 's', user: 'u', maxTokens: 10 }), (e) => e.code === 'CAPABILITY_PRICE_UNKNOWN' && Boolean(e.hint));
  eq(runCalls.at(-1).origin, 'system', '跟随 DSH 默认的付费云仍是 system 来源（由闸拒绝）');
  eq(runCalls.at(-1).provider, 'deepseek-official', '未分配后台在有 Qwen4 时才用本地免费；无 Qwen4 跟随 DSH 默认且不暗换家');
  // 显式分配不存在的模型 → 目录校验拒绝，零调用
  runCalls.length = 0;
  const missingRunner = createDshTextRunner({ ctx, capabilityService: { ...fakeService, async getPreferencesView() { return { ok: true, preferences: { textAssignments: { background: { title: { provider: 'ghost', model: 'ghost-model' } } } } }; } }, textSource: runnerSource });
  await assert.rejects(() => missingRunner.complete({ task: 'title', user: 'u' }), (e) => e.code === 'CAPABILITY_NOT_CONFIGURED');
  eq(runCalls.length, 0, '分配模型不在 DSH 目录 → 零模型调用');

  // direct target: 免费本地 ready ok / 付费禁止 / 无图片能力降级标记
  eq((await runner.resolveDirectTarget({ task: 'petChat', requireImage: true })).ok, true, '本地免费就绪目标允许看图直连流');
  const paidRunner = createDshTextRunner({ ctx, textSource: runnerSource, capabilityService: { ...fakeService, async runTextInternal() { throw new Error('no'); }, async getPreferencesView() { return { ok: true, preferences: { textAssignments: { background: { petChat: { provider: 'minimax-cn', model: 'MiniMax-M2.7' } } } } }; }, async resolveTextTarget(arg) { return { ok: true, adapterId: 'cloud.minimax.text', provider: arg.provider, model: arg.model, billable: true, health: { state: 'ready', reasons: [] } }; } } });
  eq((await paidRunner.resolveDirectTarget({ task: 'petChat' })).code, 'CAPABILITY_PAID_NOT_ALLOWED', '直连流不允许付费云绕过账本');
  const noImageRunner = createDshTextRunner({ ctx, textSource: runnerSource, capabilityService: { ...fakeService, async getPreferencesView() { return { ok: true, preferences: { textAssignments: { background: { petChat: { provider: 'minimax-cn', model: 'MiniMax-M2.7' } } } } }; } } });
  // fakeService.resolveTextTarget returns billable true for cloud, so use a local text-only catalog variant with fake local adapter
  const localTextOnlySource = createDshTextSource({ ctx, cacheTtlMs: 60000 });
  const origCat = await localTextOnlySource.readCatalog({ force: true });
  localTextOnlySource.readCatalog = async () => ({ ...origCat, models: origCat.models.map((m) => m.provider === 'minimax-cn' && m.id === 'MiniMax-M2.7' ? { ...m, provider: QWEN4_PROVIDER, id: 'local-text-only', inputModalities: ['text'] } : m), providers: origCat.providers });
  const localOnlyRunner = createDshTextRunner({ ctx, textSource: localTextOnlySource, capabilityService: { ...fakeService, async getPreferencesView() { return { ok: true, preferences: { textAssignments: { background: { petChat: { provider: QWEN4_PROVIDER, model: 'local-text-only' } } } } }; }, async resolveTextTarget(arg) { return { ok: true, adapterId: 'local.dsh.test', provider: arg.provider, model: arg.model, billable: false, health: { state: 'ready', reasons: [] } }; } } });
  eq((await localOnlyRunner.resolveDirectTarget({ task: 'petChat', requireImage: true })).code, 'PET_VISION_MODEL_NO_IMAGE', '不支持图片的本地模型提示降级 OCR');
  eq((await localOnlyRunner.resolveDirectTarget({ task: 'petChat', requireImage: false })).ok, true, '同一模型可处理 OCR 文字');

  // ── 7. 旧配置迁移：备份/幂等/回滚（仅临时根） ──────────────────────────────
  const legacyPath = path.join(tempRoot, 'config.json');
  const legacyRaw = JSON.stringify({ localText: { baseUrl: 'http://127.0.0.1:11434', defaultModel: 'qwen2.5:7b-instruct', fallbackToCloud: true, autoStartService: true, tasks: { memoryTitle: 'local', characterCard: 'local', cardExtract: 'local', personaSplit: 'local', petChat: '' } } }, null, 2);
  fs.writeFileSync(legacyPath, legacyRaw, 'utf8');
  const plan = planTextAssignments({ legacyConfig: JSON.parse(legacyRaw), currentPreferences: {}, catalog: cat });
  eq(plan.textAssignments.main, { provider: QWEN4_PROVIDER, model: QWEN4_MODEL }, '迁移 main → Qwen4');
  eq(plan.textAssignments.work, { provider: QWEN4_PROVIDER, model: QWEN4_MODEL }, '迁移 work → Qwen4');
  eq(plan.textAssignments.background.title, { provider: QWEN4_PROVIDER, model: QWEN4_MODEL }, '旧本地 title 任务 → Qwen4');
  eq(plan.textAssignments.background.card, { provider: QWEN4_PROVIDER, model: QWEN4_MODEL }, '旧本地 card 任务 → Qwen4');
  eq(plan.textAssignments.background.consolidation, { provider: QWEN4_PROVIDER, model: QWEN4_MODEL }, '旧本地整理层 → Qwen4');
  eq(plan.textAssignments.background.petChat, undefined, '旧 petChat 云端默认不强行改成本地（保持原语义）');
  eq(plan.textAssignments.qq, undefined, '其他角色默认不动');
  const dataHome = path.join(tempRoot, 'data');
  fs.mkdirSync(dataHome, { recursive: true });
  const m1 = applyTextMigration({ dataHome, legacyConfigPath: legacyPath, catalog: cat, now: () => Date.parse('2026-12-19T14:00:00Z') });
  ok(m1.ok && m1.applied === true, '迁移首次应用成功');
  ok(m1.added.includes('textAssignments.main') && m1.added.includes('textAssignments.work'), '迁移记录添加项');
  eq(fs.readFileSync(legacyPath, 'utf8'), legacyRaw, '迁移从不修改旧配置原文');
  const prefOnDisk = JSON.parse(fs.readFileSync(migrationPaths(dataHome).preferences, 'utf8'));
  eq(prefOnDisk.textAssignments.main.model, QWEN4_MODEL, '新 preferences 写入 Qwen4 分配');
  eq(prefOnDisk.updatedBy, 'owner', '迁移写入标记 owner');
  ok(fs.existsSync(m1.backup.legacyBackup), '旧配置备份存在');
  eq(fs.readFileSync(m1.backup.legacyBackup, 'utf8'), legacyRaw, '旧配置备份内容逐字一致');
  eq(m1.backup.preferencesBackup, '', '迁移前无 preferences 不制造假备份');
  ok(fs.existsSync(path.join(dataHome, 'capabilities', 'migrations', 'text-v1.json')), '迁移标记写入');
  const backupFilesBefore = fs.readdirSync(migrationPaths(dataHome).backups).length;
  const m2 = applyTextMigration({ dataHome, legacyConfigPath: legacyPath, catalog: cat, now: () => Date.parse('2026-12-19T14:05:00Z') });
  eq(m2.skipped, 'already-migrated', '再次应用幂等跳过');
  eq(fs.readdirSync(migrationPaths(dataHome).backups).length, backupFilesBefore, '幂等跳过不产生新备份/不改盘');
  const rolled = rollbackTextMigration({ dataHome, now: () => Date.parse('2026-12-19T14:10:00Z') });
  ok(rolled.ok && rolled.rolledBack === true, '回滚成功');
  eq(fs.existsSync(migrationPaths(dataHome).preferences), false, '原本不存在 preferences → 回滚后移除新文件');
  eq(fs.readFileSync(legacyPath, 'utf8'), legacyRaw, '回滚不动旧配置');
  eq(readMarker(path.join(dataHome, 'capabilities', 'migrations', 'text-v1.json')).status, 'rolledBack', '回滚后标记 rolledBack');
  // 已有自定义偏好 + 显式 default：保留不覆盖；回滚恢复原文件
  const customPrefs = { schemaVersion: 1, defaults: {}, fallback: { text: 'none' }, textAssignments: { main: { provider: 'custom', model: 'custom-model' }, work: 'default' }, updatedAt: '2026-12-18T00:00:00.000Z', updatedBy: 'owner' };
  fs.mkdirSync(path.dirname(migrationPaths(dataHome).preferences), { recursive: true });
  const customRaw = `${JSON.stringify(customPrefs, null, 2)}\n`;
  fs.writeFileSync(migrationPaths(dataHome).preferences, customRaw, 'utf8');
  fs.rmSync(path.join(dataHome, 'capabilities', 'migrations', 'text-v1.json'), { force: true });
  const plan2 = planTextAssignments({ legacyConfig: JSON.parse(legacyRaw), currentPreferences: customPrefs, catalog: cat });
  eq(plan2.textAssignments.main, customPrefs.textAssignments.main, '保留已有 main 自定义分配');
  eq(plan2.textAssignments.work, 'default', '保留主人显式 default 不回填');
  eq(plan2.added.includes('textAssignments.main'), false, '已有 main 不计入新增');
  const m3 = applyTextMigration({ dataHome, legacyConfigPath: legacyPath, catalog: cat, now: () => Date.parse('2026-12-19T15:00:00Z') });
  ok(m3.ok && m3.applied, '有旧偏好时迁移成功');
  eq(fs.readFileSync(m3.backup.preferencesBackup, 'utf8'), customRaw, '原有 preferences 完整备份');
  const merged = JSON.parse(fs.readFileSync(migrationPaths(dataHome).preferences, 'utf8'));
  eq(merged.textAssignments.main, customPrefs.textAssignments.main, '合并后自定义 main 保留');
  eq(merged.textAssignments.work, 'default', '合并后显式 default 保留');
  eq(merged.defaults, {}, '合并保留 defaults');
  eq(merged.fallback, { text: 'none' }, '合并保留 fallback');
  const roll2 = rollbackTextMigration({ dataHome });
  ok(roll2.ok && roll2.rolledBack && roll2.restoredPreferences === true, '第二次回滚恢复原 preferences');
  eq(fs.readFileSync(migrationPaths(dataHome).preferences, 'utf8'), customRaw, '回滚恢复原偏好逐字一致');
  eq(rollbackTextMigration({ dataHome }).skipped, 'nothing-to-rollback', '重复回滚幂等跳过');
  // DSH 目录没有 Qwen4 → 不写 Qwen4 分配，只提示
  const noQwenPlan = planTextAssignments({ legacyConfig: JSON.parse(legacyRaw), currentPreferences: {}, catalog: catNoQwen });
  eq(noQwenPlan.textAssignments.main, undefined, '目录无 Qwen4 时不伪造迁移目标');
  ok(noQwenPlan.warnings.some((w) => w.includes('Qwen4')), '目录无 Qwen4 给出警告');

  console.log(`✅ test-text-dsh-core 通过（${checks} 项断言）`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

function readMarker(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
