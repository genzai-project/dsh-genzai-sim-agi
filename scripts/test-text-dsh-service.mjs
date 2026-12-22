// @domain bridge
// P76-S3 文字能力服务链路：DSH 目录 → 页面状态/主人分配/显式测试 → Qwen4 免费受控调用 → 付费闸零绕过 → 旧工具委托。
// 全部离线：mock ctx.llm/端口探测/临时 dataHome；付费只用虚构 fixture app 与假价格，不代表真实供应商；零真实网络/付费/重启。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCapabilityService } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js';
import {
  createDshTextSource, createDshTextHooks, QWEN4_PROVIDER, QWEN4_MODEL, QWEN4_ADAPTER_ID,
  OLLAMA_PROVIDER, OLLAMA_ADAPTER_ID,
} from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-dsh.js';
import { createDshTextRunner } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-runner.js';
import { createTextCenter } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-center.js';
import { createLocalTextService } from '../plugins/dsh-genzai-sim-agi/lib/local-text-service.js';
import { createLocalTextHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/local-text.js';
import { createModelComplete } from '../plugins/dsh-genzai-sim-agi/lib/model-complete.js';
import { makeManifest } from './fixtures/capabilities/fake-adapters.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-text-service-'));
if (!tempRoot.startsWith(os.tmpdir()) || !path.basename(tempRoot).startsWith('genzai-text-service-')) throw new Error('临时目录越界');

const streamCalls = [];
let streamMode = 'ok';
function fakeStream(opts) {
  streamCalls.push(opts);
  if (streamMode === 'rate-limit') return (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'raw Bearer should-not-leak' } } }; })();
  if (streamMode === 'empty') return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })();
  return (async function* () {
    yield { type: 'text-delta', text: opts.model.includes('paid') ? 'paid-ok' : 'local-ok' };
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}
const modelsByProvider = {
  [QWEN4_PROVIDER]: [{ id: QWEN4_MODEL, name: 'Qwen4-35B-A3B', inputModalities: ['text', 'image'] }],
  'deepseek-official': [{ id: 'deepseek-flash', name: 'DeepSeek Flash', inputModalities: ['text', 'image'] }],
  'minimax-cn': [{ id: 'MiniMax-M2.7', name: 'MiniMax M2.7', inputModalities: ['text'] }],
  'ollama': [{ id: 'qwen2.5:7b-instruct', name: '旧 Ollama 模型', inputModalities: ['text'] }],
  'fake-paid-provider': [{ id: 'fake-paid-text-1', name: '假付费文字（fixture）', inputModalities: ['text'] }],
};
function makeCtx() {
  const llm = {
    async listProviders() { return [{ id: QWEN4_PROVIDER, name: 'Qwen4 本地' }, { id: 'deepseek-official', name: 'DeepSeek' }, { id: 'minimax-cn', name: 'MiniMax' }, { id: 'ollama', name: '旧 Ollama' }, { id: 'fake-paid-provider', name: '假付费 fixture' }]; },
    async listConfigurableProviders() { return [{ provider: 'dormant-one', displayName: '未激活提供方', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'dormant-one'] }]; },
    async listModels(provider) { return modelsByProvider[provider] || []; },
    async resolveModelInfo(provider, model) {
      if (provider === QWEN4_PROVIDER) return { provider, id: model, name: 'Qwen4-35B-A3B', context: { contextWindow: 65536 }, defaultMaxTokens: 4096, inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'medium', name: '中' }, { id: 'high', name: '高' }, { id: 'xhigh', name: '极高' }], defaultEffort: 'low' } };
      return { provider, id: model, name: model, inputModalities: modelsByProvider[provider]?.[0]?.inputModalities || ['text'] };
    },
    stream: fakeStream,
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
let probeUp = false;
let ollamaUp = false;
const probe = async () => probeUp ? { ok: true, reachable: true, status: 200, models: [QWEN4_MODEL] } : { ok: false, reachable: false, reasonCode: 'QWEN4_NOT_CONNECTED' };
const ollamaProbe = async () => ollamaUp ? { ok: true, reachable: true, status: 200, models: Object.keys(modelsByProvider).includes('ollama') ? modelsByProvider.ollama.map((m) => m.id) : [] } : { ok: false, reachable: false, reasonCode: 'OLLAMA_NOT_CONNECTED' };
const textSource = createDshTextSource({ ctx, cacheTtlMs: 0, probeQwen4: probe, probeOllama: ollamaProbe });
const guards = { sleeping: false, selfWork: false, intent: false };
let originNow = 'external';
const resolveOrigin = () => originNow;
const guardContext = (context) => {
  if (context && context.internalTask === true) return { profile: 'main', lifeSleeping: guards.sleeping, selfWorkActive: false, intentActive: false };
  return { profile: 'main', lifeSleeping: guards.sleeping, selfWorkActive: guards.selfWork, intentActive: guards.intent };
};
const credentialPresence = async (ref) => ref === 'FAKE_PAID_TEXT_KEY';
const qwenHooks = createDshTextHooks({ ctx, textSource, provider: QWEN4_PROVIDER, model: QWEN4_MODEL, billable: false });
const ollamaHooks = createDshTextHooks({ ctx, textSource, provider: OLLAMA_PROVIDER, model: '', billable: false });
const capabilityService = createCapabilityService({
  dataHome: tempRoot, repoRoot: ROOT, pluginLog: () => {}, resolveOrigin, guardContext, credentialPresence,
  adapterHooks: { [QWEN4_ADAPTER_ID]: qwenHooks, [OLLAMA_ADAPTER_ID]: ollamaHooks }, validateTextAssignments: async (a) => {
    const { validateAssignmentsAgainstCatalog } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/text-dsh.js');
    return validateAssignmentsAgainstCatalog(a, await textSource.readCatalog({ force: true }));
  },
});
const runner = createDshTextRunner({ ctx, capabilityService, textSource, tokenBudget: { recordExternalUsage: () => {} } });
const textCenter = createTextCenter({
  textSource, capabilityService, readLegacy: () => ({ config: { baseUrl: 'http://127.0.0.1:11434', defaultModel: 'qwen2.5:7b-instruct', autoStartOllama: true }, usage: { total: { calls: 2, failures: 1 } } }),
});
let paidService = null;

try {
  await capabilityService.ensureReady();
  // ── 1. 初始真源状态：真实 DSH 目录、Qwen4 未连接、云端未核价、旧 Ollama 只读 ──
  let state = await textCenter.getPageState();
  eq(state.ok, true, '页面状态 ok');
  eq(state.source, 'dsh', '页面来源标 DSH');
  eq(state.catalog.ok, true, 'DSH 目录可读');
  const pIds = state.catalog.providers.map((p) => p.id);
  for (const id of [QWEN4_PROVIDER, 'deepseek-official', 'minimax-cn', 'ollama']) ok(pIds.includes(id), `页面目录含 live 且有真实模型的 provider ${id}`);
  ok(!pIds.includes('dormant-one'), '未激活 provider 不再常驻页面列表');
  ok(state.catalog.hidden.dormantProviders >= 1, '未激活 provider 只记隐藏数量');
  const q4Initial = state.catalog.models.find((m) => m.key === `${QWEN4_PROVIDER}::${QWEN4_MODEL}`);
  eq(q4Initial.state, 'unavailable', '18200 不可达 → Qwen4 未连接（不冒充 ready）');
  ok(q4Initial.stateLabel.includes('未连接'), 'Qwen4 页面标注未连接');
  ok(q4Initial.hint.includes('手动启动') || q4Initial.hint.includes('切回'), 'Qwen4 未连接 hint 可操作');
  eq(q4Initial.callable, false, 'Qwen4 未连接不可调用');
  const cloud = state.catalog.models.find((m) => m.key === 'minimax-cn::MiniMax-M2.7');
  eq(cloud.state, 'unconfigured', '未核价云模型为未配置');
  eq(cloud.reason.code, 'PRICE_UNKNOWN', '云模型原因 PRICE_UNKNOWN');
  eq(cloud.callable, false, '云模型未核价不可调用');
  ok(cloud.stateLabel.includes('核价') || cloud.stateLabel.includes('价格'), '云模型页面标明价格未核实');
  const legacyModel = state.catalog.models.find((m) => m.provider === 'ollama');
  eq(legacyModel.kind, 'local', 'DSH 里的 Ollama 分类为本地免费');
  eq(legacyModel.state, 'unavailable', '本机 Ollama 没跑时如实显示不可用');
  eq(legacyModel.callable, false, 'Ollama 没跑时不可调用');
  eq(legacyModel.selectable, true, 'Ollama 仍可作为可分配项展示');
  eq(state.catalog.default.model, 'deepseek-flash', '默认模型来自 DSH');
  eq(state.roles.find((r) => r.id === 'main').value, 'default', '未迁移时 main 缺省跟随 DSH 默认（不写死）');
  eq(state.roles.find((r) => r.id === 'main').effective.source, 'dsh-default', 'main 有效目标来源 DSH 默认');
  eq(state.background.find((b) => b.id === 'title').effective.source, 'local-free-default', '后台未分配优先本地免费 Qwen4');
  eq(state.launcher.config.autoStart, true, '启动器默认按需自动启动');
  eq(state.launcher.config.keepAlive, false, '随 DSH 启动常驻默认关');
  eq(state.launcher.valid, true, '默认启动器配置合法');
  ok(!JSON.stringify(state.launcher).includes('.bat') && !JSON.stringify(state.launcher).includes('E:\\\\'), '页面启动器状态不含 .bat / 本机绝对路径');
  ok(!state.launcher.manual && !('executable' in state.launcher.config), '旧的手动 .bat/可执行文件配置不再出现在页面状态');
  eq(state.legacy.readonly, true, '旧配置只读标已迁移');
  ok(state.options.some((o) => o.key === `${QWEN4_PROVIDER}::${QWEN4_MODEL}`), '可选分配含 Qwen4');
  ok(state.options.some((o) => o.key === 'minimax-cn::MiniMax-M2.7'), '云端作为 DSH 可见备选出现在可选列表');
  ok(state.options.some((o) => o.key === 'ollama::qwen2.5:7b-instruct'), 'Ollama 小模型恢复为可选分配（本地免费）');
  eq(capabilityService.registry.all().length, 18, '内置发现 18 个合规适配器（P80 新增 local.tela.h3 / local.mirli.tts / local.comfyui.song；上代 15）');
  eq(capabilityService.registry.invalid().length, 0, '内置适配器零非法');

  // ── 2. 主人分配：校验 DSH 目录/备份/非法拒绝 ──────────────────────────────
  const q4Target = { provider: QWEN4_PROVIDER, model: QWEN4_MODEL };
  let saved = await textCenter.assign({ textAssignments: { main: q4Target, work: q4Target, background: { title: { ...q4Target, reasoningEffort: 'low' }, petChat: { provider: 'minimax-cn', model: 'MiniMax-M2.7' } }, qq: 'default' } });
  eq(saved.ok, true, '主人保存合法文字分配（对象 + default）');
  // 首次写入无旧 preferences 时不会制造假备份；后续写入 store.writePreferences 自动 prev 备份（见下方断言）。
  let prefsView = await capabilityService.getPreferencesView();
  eq(prefsView.preferences.textAssignments.main, q4Target, 'main 分配已持久化');
  eq(prefsView.preferences.textAssignments.work, q4Target, 'work 分配已持久化');
  eq(prefsView.preferences.textAssignments.qq, 'default', '显式 default 持久化');
  eq(prefsView.preferences.textAssignments.background.petChat.model, 'MiniMax-M2.7', '后台 petChat 可独立分配云端备选');
  state = await textCenter.getPageState();
  eq(state.roles.find((r) => r.id === 'main').value, `${QWEN4_PROVIDER}::${QWEN4_MODEL}`, '页面读回 main 分配');
  eq(state.roles.find((r) => r.id === 'main').effectiveState, 'unavailable', '已分配但 Qwen4 未连接时页面显示不可用原因');
  eq(state.roles.find((r) => r.id === 'work').stored.model, QWEN4_MODEL, '页面读回 work 分配');
  eq(state.roles.find((r) => r.id === 'qq').value, 'default', '页面读回其他角色 default');
  const beforeInvalid = JSON.stringify(prefsView.preferences.textAssignments);
  const badUnknown = await textCenter.assign({ textAssignments: { ...prefsView.preferences.textAssignments, main: { provider: 'ghost-provider', model: 'ghost-model' } } });
  eq(badUnknown.ok, false, '不存在的模型分配被拒绝');
  eq(badUnknown.status, 400, '非法分配 400');
  const badOllama = await textCenter.assign({ textAssignments: { main: { provider: 'ollama', model: 'not-installed:1b' } } });
  eq(badOllama.ok, false, 'DSH 目录里没有的 Ollama 模型不能分配');
  ok(String(badOllama.error).includes('没有'), '拒绝原因说明目录里没有该模型');
  const badEffort = await textCenter.assign({ textAssignments: { background: { title: { ...q4Target, reasoningEffort: 'max' } } } });
  eq(badEffort.ok, false, '不支持的 reasoningEffort 被拒绝');
  eq(JSON.stringify((await capabilityService.getPreferencesView()).preferences.textAssignments), beforeInvalid, '非法写入不改变偏好');
  const resetMain = await textCenter.assign({ textAssignments: { ...prefsView.preferences.textAssignments, main: 'default' } });
  eq(resetMain.ok, true, 'main 可切回 default');
  ok(fs.readdirSync(path.join(tempRoot, 'capabilities', 'backups')).some((f) => f.endsWith('.bak')), '偏好后续写入前有 prev 备份');
  state = await textCenter.getPageState();
  eq(state.roles.find((r) => r.id === 'main').value, 'default', '切回后页面 value=default');
  eq(state.roles.find((r) => r.id === 'main').effective.source, 'dsh-default', '切回后实际跟随 DSH 默认');
  const okOllama = await textCenter.assign({ textAssignments: { ...prefsView.preferences.textAssignments, main: 'default', background: { ...prefsView.preferences.textAssignments.background, title: { provider: 'ollama', model: 'qwen2.5:7b-instruct' } } } });
  eq(okOllama.ok, true, 'Ollama 本地小模型可分配给后台任务（校验通过并保存）');
  const afterOllama = await textCenter.getPageState();
  eq(afterOllama.background.find((b) => b.id === 'title').effective, { provider: 'ollama', model: 'qwen2.5:7b-instruct', source: 'assignment' }, '后台 title 实际目标为 ollama/qwen2.5:7b-instruct');
  await textCenter.assign({ textAssignments: { ...prefsView.preferences.textAssignments, main: q4Target } });

  // ── 3. /local-text 路由：GET 新状态；POST 仅主人；旧动作退役 ────────────────
  async function callHandler(method, headers, body) {
    let status = 0; let out = null;
    const req = { method, headers };
    const res = { writeHead(s) { status = s; }, setHeader() {}, end(text) { try { out = JSON.parse(String(text)); } catch { out = text; } } };
    const handler = createLocalTextHandler({
      json: (r, code, data) => { status = code; out = data; }, readBody: async () => body,
      textCenter, localText: null, pluginLog: () => {},
    });
    await handler(req, res);
    return { status, out };
  }
  let route = await callHandler('GET', {}, '');
  eq(route.status, 200, 'GET /local-text 200');
  eq(route.out.source, 'dsh', 'GET /local-text 返回 DSH 真源状态');
  eq(route.out.catalog.models.length >= 5, true, 'GET /local-text 列出真实模型');
  for (const header of ['x-agent-token', 'x-capability-token', 'x-local-text-token', 'x-mobile-token']) {
    const denied = await callHandler('POST', { [header]: 'tok' }, { action: 'refresh' });
    eq(denied.status, 403, `带 ${header} 的角色/渠道令牌不能写文字页`);
    eq(denied.out.code, 'CONSOLE_ONLY', '拒绝码 CONSOLE_ONLY');
  }
  for (const action of ['sync', 'settings', 'start-service']) {
    const retired = await callHandler('POST', {}, { action });
    eq(retired.status, 410, `旧 ${action} 动作退役 410`);
    eq(retired.out.code, 'LOCAL_TEXT_LEGACY_RETIRED', '旧动作明确错误码');
  }
  const assignRoute = await callHandler('POST', {}, { action: 'assignments', textAssignments: prefsView.preferences.textAssignments });
  eq(assignRoute.status, 200, '主人 POST assignments 200');
  eq(assignRoute.out.ok, true, '主人 POST assignments 成功');
  const unknownAction = await callHandler('POST', {}, { action: 'not-real' });
  eq(unknownAction.status, 400, '未知动作 400');
  eq(unknownAction.out.code, 'LOCAL_TEXT_ACTION', '未知动作错误码');

  // ── 4. 重新检测 + 主人显式测试（Qwen4 就绪） ───────────────────────────────
  probeUp = true; streamCalls.length = 0; streamMode = 'ok';
  state = await textCenter.probe();
  eq(state.catalog.qwen4.state, 'ready', 'Qwen4 探测通过后页面就绪');
  eq(state.catalog.models.find((m) => m.provider === QWEN4_PROVIDER).callable, true, 'Qwen4 就绪可测试');
  const testOk = await textCenter.test({ provider: QWEN4_PROVIDER, model: QWEN4_MODEL });
  eq(testOk.ok, true, '主人显式测试 Qwen4 成功（假流）');
  eq(testOk.text, 'local-ok', '测试返回模型正文');
  eq(testOk.model, QWEN4_MODEL, '测试返回模型 id');
  eq(testOk.costMicros, 0, '本地免费测试 0 元');
  eq(streamCalls.length, 1, '测试只发一次本地流');
  eq(streamCalls[0].provider, QWEN4_PROVIDER, '测试通过 ctx.llm.stream Qwen4 provider');
  eq(streamCalls[0].messages[0].content[0].text, '只回复：文字模型正常', '页面测试是短探提示');
  const testCloud = await textCenter.test({ provider: 'minimax-cn', model: 'MiniMax-M2.7' });
  eq(testCloud.ok, false, '未核价云模型页面测试拒绝');
  eq(testCloud.code, 'CAPABILITY_PRICE_UNKNOWN', '未核价云测试零调用错误码');
  eq(streamCalls.length, 1, '未核价云测试没有发流');
  const testOllamaDown = await textCenter.test({ provider: 'ollama', model: 'qwen2.5:7b-instruct' });
  eq(testOllamaDown.code, 'CAPABILITY_UNAVAILABLE', 'Ollama 服务没跑时测试如实失败（不是只读兼容）');
  ok(/11434|Ollama/.test(`${testOllamaDown.error || ''} ${testOllamaDown.hint || ''}`), 'Ollama 不可用原因给人话');
  eq(streamCalls.length, 1, 'Ollama 没跑时测试零模型调用，不转付费云');
  ollamaUp = true; await textCenter.probe();
  const testOllamaUp = await textCenter.test({ provider: 'ollama', model: 'qwen2.5:7b-instruct' });
  eq(testOllamaUp.ok, true, 'Ollama 服务可达 + DSH live → 主人测试 Ollama 小模型成功');
  eq(testOllamaUp.adapter, OLLAMA_ADAPTER_ID, 'Ollama 测试走 local.dsh.ollama 适配器');
  eq(streamCalls.length, 2, 'Ollama 就绪测试发一次本地流');
  eq(streamCalls.at(-1).provider, 'ollama', 'stream provider=ollama');
  eq(streamCalls.at(-1).model, 'qwen2.5:7b-instruct', 'stream model=qwen2.5:7b-instruct');
  eq(testOllamaUp.costMicros, 0, 'Ollama 本地测试 0 元');
  ollamaUp = false; await textCenter.probe(); streamCalls.length = 1;
  streamMode = 'rate-limit';
  const testLimited = await textCenter.test({ provider: QWEN4_PROVIDER, model: QWEN4_MODEL });
  eq(testLimited.ok, false, '模型限频测试失败');
  eq(testLimited.code, 'CAPABILITY_RATE_LIMITED', 'DSH 限频映射到统一错误');
  ok(!String(testLimited.error + (testLimited.hint || '')).includes('should-not-leak'), '测试失败不回显原始异常/密钥');
  streamCalls.length = 0; streamMode = 'ok';

  // ── 5. 后台任务：走 DSH/Qwen4；不可达报错；不调用旧 Ollama/不暗扣付费云 ─────
  const modelComplete = createModelComplete({
    ctx, textRunner: runner,
    localText: { complete: async () => { throw new Error('不应调用旧 localText/Ollama'); }, publicConfig: () => ({ enabled: true, defaultModel: 'qwen2.5:7b-instruct', fallbackToCloud: true }) },
  });
  const title = await modelComplete.complete({ system: '起标题', user: '把这段对话起个标题', maxTokens: 32, temperature: 0.3, task: 'memoryTitle' });
  eq(title, 'local-ok', '后台起标题经 textRunner 成功');
  eq(streamCalls.length, 1, '后台任务只调一次 DSH 流，零 Ollama');
  eq(streamCalls[0].provider, QWEN4_PROVIDER, '后台任务走分配的 Qwen4');
  const taskFiles = fs.readdirSync(path.join(tempRoot, 'capabilities', 'tasks')).filter((f) => f.endsWith('.json'));
  const bgTask = taskFiles.map((f) => JSON.parse(fs.readFileSync(path.join(tempRoot, 'capabilities', 'tasks', f), 'utf8'))).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  eq(bgTask.capability, 'text', '后台文字任务经统一能力内核记任务');
  eq(bgTask.origin, 'system', '后台任务来源记 system');
  eq(bgTask.billable, false, 'Qwen4 后台任务免费');
  eq(bgTask.adapterId, QWEN4_ADAPTER_ID, '后台任务 adapter 记录 Qwen4');
  const perTask = await runner.complete({ task: 'persona', system: '拆人格', user: '一张卡', maxTokens: 20 });
  eq(perTask.model, QWEN4_MODEL, '人格拆分走同一真源 Qwen4');
  eq(streamCalls.at(-1).maxTokens, 20, '后台 maxTokens 透传');
  // petChat 显式分配云端未核价 → PRICE_UNKNOWN 零请求，不偷偷换本地/不暗扣
  streamCalls.length = 0;
  await assert.rejects(() => runner.complete({ task: 'petChat', system: '桌宠', user: '嗨', maxTokens: 20 }), (e) => e.code === 'CAPABILITY_PRICE_UNKNOWN' && Boolean(e.hint));
  eq(streamCalls.length, 0, '后台 petChat 显式分配未核价云 → 零请求');
  // 直接请求 DSH 默认付费云（无适配器）→ 无论 system/owner 都 PRICE_UNKNOWN 零请求
  for (const origin of ['system', 'external']) {
    const env = await capabilityService.runTextInternal({ provider: 'deepseek-official', model: 'deepseek-flash', params: { prompt: 'hi', maxTokens: 4 }, origin });
    eq(env.ok, false, `未核价云 ${origin} 被拒`);
    eq(env.error.code, 'CAPABILITY_PRICE_UNKNOWN', '未核价云错误码');
  }
  eq(streamCalls.length, 0, '未核价云零流调用');
  // 改回 petChat 本地 Qwen4 → 成功
  await textCenter.assign({ textAssignments: { ...(await capabilityService.getPreferencesView()).preferences.textAssignments, background: { ...(await capabilityService.getPreferencesView()).preferences.textAssignments.background, petChat: q4Target } } });
  const petReply = await runner.complete({ task: 'petChat', system: '桌宠', user: '嗨', maxTokens: 20, temperature: 0.8 });
  eq(petReply.model, QWEN4_MODEL, '桌宠闲聊改为本地 Qwen4 后成功');
  eq(streamCalls.length, 1, '本地 petChat 只发一次流');
  // Qwen4 不可达 → 后台报 UNAVAILABLE，零流、不回退云
  probeUp = false; const beforeDown = streamCalls.length; await textCenter.probe(); streamCalls.length = beforeDown;
  await assert.rejects(() => runner.complete({ task: 'title', system: 's', user: 'u', maxTokens: 20 }), (e) => e.code === 'CAPABILITY_UNAVAILABLE' && Boolean(e.hint));
  eq(streamCalls.length, beforeDown, 'Qwen4 不可达后台零模型调用（不回退付费云）');
  probeUp = true; await textCenter.probe();

  // ── 6. 睡眠/自选守卫保持 ──────────────────────────────────────────────────
  streamCalls.length = 0;
  guards.sleeping = true;
  const sleepEnv = await runner.complete({ task: 'title', system: 's', user: 'u', maxTokens: 20 }).then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code }));
  eq(sleepEnv.code, 'CAPABILITY_DENIED_SLEEPING', '睡眠时后台文字任务也被冻结');
  eq(streamCalls.length, 0, '睡眠冻结零请求');
  guards.sleeping = false; guards.selfWork = true;
  const selfTool = await capabilityService.invoke('run', { action: 'run', capability: 'text', adapter: QWEN4_ADAPTER_ID, model: QWEN4_MODEL, params: { prompt: 'x' } }, { scope: 'main' });
  eq(selfTool.ok, false, '自选回合 home_capability 仍拒绝');
  eq(selfTool.error.code, 'CAPABILITY_DENIED_SCOPE', '自选区守卫码');
  eq(streamCalls.length, 0, '自选工具调用零请求');
  guards.selfWork = false;
  const originInject = await capabilityService.invoke('run', { action: 'run', capability: 'text', adapter: QWEN4_ADAPTER_ID, model: QWEN4_MODEL, params: { prompt: 'x' }, origin: 'owner' }, { scope: 'main' });
  eq(originInject.error.code, 'CAPABILITY_INVALID_ARGS', '工具参数塞 origin 被 strict 拒绝');
  eq(streamCalls.length, 0, 'origin 注入零请求');

  // ── 7. 付费文字 fixture：默认关/未设额/来源/启用额度/账本/超限零请求 ───────
  const paidHooksBase = createDshTextHooks({ ctx, textSource, provider: 'fake-paid-provider', model: 'fake-paid-text-1', billable: true, pricePerTokenMicros: 1000 });
  const paidManifest = makeManifest({
    id: 'cloud.fake.text', displayName: '假付费文字（fixture）', origin: 'cloud', capability: 'text', streaming: true, async: false, cancel: 'none', billable: true, unit: 'token', network: 'cloud',
    models: [{ id: 'fake-paid-text-1', label: 'Fake Paid Text', input: ['text'], output: ['text'], limits: { maxInputChars: 100000, maxTokens: 10000 } }],
    pricing: [{ model: 'fake-paid-text-1', unit: 'token', unitPriceMicros: 1000, minChargeMicros: 1000, priceSource: 'fixture://fake-paid-text (虚构测试价，不代表真实供应商)', pricedAt: '2026-12-19' }],
    secrets: [{ ref: 'FAKE_PAID_TEXT_KEY', purpose: 'fixture only', required: true }],
    checks: [{ id: 'cred', kind: 'credentials', target: 'FAKE_PAID_TEXT_KEY', hint: 'fixture' }],
    overrides: { provider: { name: 'fake-paid-provider', vendor: 'fixture', implementation: 'dsh:fake-paid-provider' } },
  });
  paidManifest.capabilities[0].cancel = 'none';
  const qwenManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/capabilities/adapters/local.dsh.qwen4/manifest.json'), 'utf8'));
  const paidDataHome = path.join(tempRoot, 'paid-data'); fs.mkdirSync(paidDataHome, { recursive: true });
  paidService = createCapabilityService({
    dataHome: paidDataHome, adapters: [
      { manifest: qwenManifest, hooks: qwenHooks, source: 'test' },
      { manifest: paidManifest, hooks: { ...paidHooksBase, health: async () => ({ state: 'ready', reasons: [] }) }, source: 'test' },
    ],
    resolveOrigin: () => originNow, guardContext, credentialPresence, pluginLog: () => {},
  });
  await paidService.ensureReady();
  eq(paidService.registry.invalid().length, 0, 'fixture 付费适配器 manifest 合规');
  streamCalls.length = 0;
  const paidArgs = { provider: 'fake-paid-provider', model: 'fake-paid-text-1', params: { prompt: '你好', maxTokens: 10 }, origin: 'owner' };
  const dis = await paidService.runTextInternal(paidArgs);
  eq(dis.ok, false, '付费适配器默认未启用被拒');
  eq(dis.error.code, 'CAPABILITY_ADAPTER_DISABLED', '未启用错误码');
  eq(streamCalls.length, 0, '未启用零请求');
  let budgetSet = await paidService.updateBudget({ action: 'set', paidAdapters: { 'cloud.fake.text': { enabled: true } } });
  eq(budgetSet.ok, true, '主人可启用付费 fixture 适配器');
  const noLimits = await paidService.runTextInternal(paidArgs);
  eq(noLimits.ok, false, '启用但三档额度默认 0 被拒');
  eq(noLimits.error.code, 'CAPABILITY_BUDGET_NOT_SET', '未设额度错误码');
  eq(streamCalls.length, 0, '未设额度零请求');
  budgetSet = await paidService.updateBudget({ action: 'set', limits: { perTaskMicros: 100000, dailyMicros: 100000, monthlyMicros: 100000 } });
  eq(budgetSet.ok, true, '主人设置三档额度');
  const sysPaid = await paidService.runTextInternal({ ...paidArgs, origin: 'system' });
  eq(sysPaid.error.code, 'CAPABILITY_PAID_NOT_ALLOWED', 'system 来源禁止付费云（即使额度足/已启用）');
  eq(streamCalls.length, 0, 'system 付费零请求');
  const extPaid = await paidService.runTextInternal({ ...paidArgs, origin: 'external' });
  eq(extPaid.error.code, 'CAPABILITY_PAID_NOT_ALLOWED', 'external 来源禁止付费云');
  eq(streamCalls.length, 0, 'external 付费零请求');
  const over = await paidService.runTextInternal({ ...paidArgs, params: { prompt: 'x'.repeat(5000), maxTokens: 1000 } });
  eq(over.ok, false, '超单任务估价被拒');
  eq(over.error.code, 'CAPABILITY_BUDGET_EXCEEDED', '超限错误码');
  eq(streamCalls.length, 0, '超限零请求');
  const paidOk = await paidService.runTextInternal({ ...paidArgs, origin: 'owner', session: 'paid-owner-test' });
  eq(paidOk.ok, true, '主人来源 + 已启用 + 额度足 → 付费文字可调用（仅假 fixture）');
  eq(paidOk.result.text, 'paid-ok', '付费 fixture 结果');
  eq(streamCalls.length, 1, '付费只调用一次');
  eq(paidOk.usage.settledCostMicros, 8000, '按实际 8 tokens × 1000 微元结算');
  ok(paidOk.budget.held === false, '结算后不占额');
  const ledgerText = fs.readFileSync(path.join(paidDataHome, 'capabilities', 'ledger.jsonl'), 'utf8');
  ok(ledgerText.includes('"kind":"hold"') && ledgerText.includes('"kind":"settle"'), '付费文字写入 hold/settle 账本');
  ok(!ledgerText.includes('你好') && !ledgerText.includes('paid-ok'), '账本不含 prompt/输出正文');
  const paidTask = JSON.parse(fs.readFileSync(path.join(paidDataHome, 'capabilities', 'tasks', `${paidOk.taskId}.json`), 'utf8'));
  ok(!JSON.stringify(paidTask).includes('你好'), '任务文件不含 prompt 正文');
  eq(paidTask.origin, 'owner', '任务记录 owner 来源');
  const paidAfter = await paidService.runTextInternal({ ...paidArgs, origin: 'owner', params: { prompt: 'y'.repeat(50000), maxTokens: 60000 } });
  eq(paidAfter.ok, false, '付费总额度用尽/单任务超限被拒');
  eq(streamCalls.length, 1, '超额不再发请求');

  // ── 8. 旧 home_local_text 兼容：委托 Qwen4、external 来源、失败可解释、只读旧配置/usage ─
  const legacyState = path.join(tempRoot, 'legacy-state'); fs.mkdirSync(legacyState, { recursive: true });
  const legacy = createLocalTextService({
    stateDir: legacyState,
    readUnified: () => ({ config: { localText: { baseUrl: 'http://127.0.0.1:11434', defaultModel: 'qwen2.5:7b-instruct', fallbackToCloud: true, autoStartService: true } } }),
    readQqConfig: () => ({ config: {} }), pluginLog: () => {},
  });
  legacy.setDelegate(async ({ source, system, text, maxTokens, temperature }) => {
    const env = await capabilityService.runTextInternal({ provider: QWEN4_PROVIDER, model: QWEN4_MODEL, params: { prompt: text, system, maxTokens, temperature }, origin: 'external', session: `legacy-home-local-text:${source}`, waitMs: 30000 });
    if (!env.ok) { const e = env.error || {}; const err = new Error(e.error || '文字模型调用失败'); err.code = e.code || 'LOCAL_TEXT_FAILED'; err.hint = e.hint || ''; throw err; }
    return { text: env.result?.text || '', model: env.model || QWEN4_MODEL, usage: env.result?.usage || null, taskId: env.taskId };
  });
  streamCalls.length = 0;
  const legacyOk = await legacy.complete({ source: 'qq', text: '旧工具你好', maxTokens: 32 });
  eq(legacyOk.text, 'local-ok', '旧文字入口仍返回文本');
  eq(legacyOk.model, QWEN4_MODEL, '旧文字入口实际走 DSH Qwen4');
  ok(typeof legacyOk.ms === 'number' && legacyOk.ms >= 0, '旧成功形状保留 ms');
  eq(streamCalls.length, 1, '旧入口只调一次 Qwen4，不调 Ollama');
  const legacyTask = fs.readdirSync(path.join(tempRoot, 'capabilities', 'tasks')).map((f) => JSON.parse(fs.readFileSync(path.join(tempRoot, 'capabilities', 'tasks', f), 'utf8'))).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  eq(legacyTask.origin, 'external', '旧 home_local_text 来源按 external（不能付费云）');
  eq(legacy.publicConfig().defaultModel, 'qwen2.5:7b-instruct', '旧 localText 配置只读保留（不再生效）');
  ok(legacy.usage().readonly === true, '旧 usage 只读兼容');
  eq(legacy.queue().pending, 0, '旧队列只读空');
  await assert.rejects(() => legacy.startService(), (e) => e.code === 'LOCAL_TEXT_LEGACY_RETIRED' && Boolean(e.hint));
  probeUp = false; await textCenter.probe(); streamCalls.length = 0;
  await assert.rejects(() => legacy.complete({ source: 'task', text: '在吗', maxTokens: 16 }), (e) => e.code === 'CAPABILITY_UNAVAILABLE' && Boolean(e.hint));
  eq(streamCalls.length, 0, '旧入口在 Qwen4 不可达时零请求、不拉起 Ollama');
  const legacyUsage = JSON.parse(fs.readFileSync(path.join(legacyState, 'local-text-usage.json'), 'utf8'));
  ok(legacyUsage.bySource.task && legacyUsage.bySource.task.failures >= 1, '旧成功/失败仍记旧 usage 兼容');
  probeUp = true; await textCenter.probe();

  console.log(`✅ test-text-dsh-service 通过（${checks} 项断言）`);
} finally {
  try { capabilityService.close(); } catch {}
  try { paidService?.close(); } catch {}
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
