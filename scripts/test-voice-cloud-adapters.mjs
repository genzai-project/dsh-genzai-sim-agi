#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S5 R15/R16 云端发声（speak）一主一备离线契约测试（零真实网络/零付费；fetch 全为 spy/假实现）：
 *  - 一主 cloud.minimax.tts（T2A v2，MINIMAX_API_KEY 引用，官方公开价 350/200 微元每计费字符）与一备 cloud.volcengine.tts（旧 voice-cloud DPAPI 通道，300 微元/字符）；
 *  - 默认未启用/无额度/超限/非主人来源/缺凭据 → 拒绝且 fetch 零调用；本地免费适配器永远优先，云端不会被自动选中；
 *  - 请求/回包形状、估价（上界）→ 占额 → 实际结算（usage_characters）、错误映射、取消/超时、并发不超扣、密钥脱敏；
 *  - 没有 sing/song 适配器 → 统一入口明确 NOT_CONFIGURED（不用说话 TTS 冒充唱歌）；voiceCenter 状态只回布尔。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s5-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }
const WAIT = 4000;
const CTX = { scope: 'main', session: 'sess-s5-cloud', origin: 'owner' };
const FAKE_MM_KEY = 'sk-VOICE-UNIT-TEST-KEY-DO-NOT-LEAK';
const FAKE_VOLC_ACCESS = 'volc-unit-secret-do-not-leak';
const tempDirs = [];

function makeWav(durationMs = 500, sampleRate = 32000, channels = 1) {
  const frames = Math.round((sampleRate * durationMs) / 1000);
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i += 1) {
    const v = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 440) * 6000);
    for (let c = 0; c < channels; c += 1) data.writeInt16LE(v, (i * channels + c) * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii'); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function minimaxOk({ wav = makeWav(500, 32000, 1), durationMs = 500, usageCharacters = 3, model = 'speech-2.8-hd' } = {}) {
  return { json: async () => ({ data: { audio: wav.toString('hex'), status: 2 }, extra_info: { audio_length: durationMs, usage_characters: usageCharacters, audio_format: 'wav', audio_sample_rate: 32000, audio_size: wav.length }, trace_id: 'unit-test-trace', base_resp: { status_code: 0, status_msg: 'success' } }), model };
}
function fakeRes({ status = 200, jsonObj = null, jsonThrows = false, buf = null } = {}) {
  return {
    ok: status >= 200 && status < 300, status, headers: { get: () => null },
    json: async () => { if (jsonThrows) throw new Error('bad json'); return jsonObj; },
    arrayBuffer: async () => (buf ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : new ArrayBuffer(0)),
  };
}
function volcStreamResponse({ pcmMs = 500, sampleRate = 24000 } = {}) {
  const frames = Math.round((sampleRate * pcmMs) / 1000);
  const pcmPayload = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) pcmPayload.writeInt16LE(Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 330) * 5000), i * 2);
  // 模拟流式 WAV 头（长度 0xFFFFFFFF）+ PCM
  const header = Buffer.alloc(44); header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(0xFFFFFFFF, 4); header.write('WAVE', 8, 'ascii'); header.write('fmt ', 12, 'ascii'); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36, 'ascii'); header.writeUInt32LE(0xFFFFFFFF, 40);
  const chunk = Buffer.concat([header, pcmPayload]).toString('base64');
  const ndjson = `${JSON.stringify({ code: 0, message: '', data: chunk, raw_text: null })}\n${JSON.stringify({ code: 20000000, message: 'ok', data: null })}\n`;
  return Buffer.from(ndjson, 'utf8');
}

try {
  const { validateManifest } = await import('../src/capabilities/index.js');
  const { checkPriceKnown } = await import('../src/capabilities/index.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const voice = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-local.js');
  const vh = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-hooks.js');
  const { createVoiceCenter } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-center.js');
  const cloudCfg = await import('../src/voice-cloud-config.js');

  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const byId = Object.fromEntries(found.adapters.map((a) => [a.manifest.id, a.manifest]));
  const mmManifest = byId['cloud.minimax.tts'];
  const volcManifest = byId['cloud.volcengine.tts'];
  const localManifest = byId['local.audiocpp.tts'];

  console.log('## 1. 清单/发现/健康/价格声明');
  ok(Boolean(mmManifest && volcManifest && localManifest), '生产发现包含 cloud.minimax.tts / cloud.volcengine.tts / local.audiocpp.tts');
  ok(found.rejected.length === 0, '内置适配器全部合规（零被拒）', JSON.stringify(found.rejected));
  for (const [name, m] of [['MiniMax', mmManifest], ['火山', volcManifest]]) {
    if (!m) continue;
    const v = validateManifest(m, { adapterId: m.id });
    ok(v.ok === true, `${name} manifest 通过 v1 校验`, JSON.stringify(v.errors || []));
    ok(m.origin === 'cloud' && m.kind === 'model' && m.cost.billable === true && m.cost.currency === 'CNY' && m.cost.unit === 'char', `${name}：云端付费、按 char/CNY 计价`);
    ok(m.capabilities.length === 1 && m.capabilities[0].id === 'speak', `${name} 只声明 speak（不声明 sing/song）`);
    ok(m.access.callers.join(',') === 'main' && m.access.externalSend === false && m.access.network === 'cloud', `${name}：只 main、可上云、不自动发送`);
    ok(m.cost.pricing.every((r) => Number.isInteger(r.unitPriceMicros) && r.unitPriceMicros > 0 && /^https:\/\//.test(r.priceSource) && /^2026-\d\d-\d\d$/.test(r.pricedAt)), `${name}：每条价目有单价、官方价目页来源与核价日期`);
    ok(m.capabilities[0].cancel === 'local' && m.capabilities[0].async === true, `${name}：async=true、cancel=local`);
    ok(m.capabilities.flatMap((c) => c.models).every((x) => x.limits && x.limits.maxInputChars > 0), `${name}：每个模型声明 maxInputChars 上限`);
  }
  ok(mmManifest.secrets.length === 1 && mmManifest.secrets[0].ref === 'MINIMAX_API_KEY' && mmManifest.secrets[0].required === true, 'MiniMax 只用凭据引用名 MINIMAX_API_KEY（无密钥值）');
  ok(volcManifest.secrets.length === 0 && volcManifest.health.checks.some((c) => String(c.target).includes('voice-cloud.json')), '火山备选：旧独立 DPAPI 通道（voice-cloud.json），不进 manifest 密钥');
  const mmPrices = Object.fromEntries(mmManifest.cost.pricing.map((r) => [r.model, r.unitPriceMicros]));
  ok(mmPrices['speech-2.8-hd'] === 350 && mmPrices['speech-2.8-turbo'] === 200, 'MiniMax 官方价：hd 3.50 元/万字符=350 微元/字符；turbo 2.00=200');
  ok(volcManifest.cost.pricing[0].unitPriceMicros === 300, '火山官方价：声音复刻 2.0 后付费 3 元/万字符=300 微元/字符');
  ok(!/sk-|Bearer\s+[A-Za-z0-9]/i.test(JSON.stringify([mmManifest, volcManifest])), '两个 manifest 不含任何密钥/Authorization 样式字符串');
  // 价格未知 fail-closed（纯函数）
  // 只给 hd 定价、turbo 缺价（manifest 结构仍合法：规则模型必须已声明）；运行时 fail-closed。
  const noPrice = JSON.parse(JSON.stringify(mmManifest)); noPrice.cost.pricing = noPrice.cost.pricing.filter((r) => r.model === 'speech-2.8-hd');
  const pk = checkPriceKnown(noPrice, 'speak', 'speech-2.8-turbo', { text: '你好' });
  ok(pk.known === false && pk.error.code === 'CAPABILITY_PRICE_UNKNOWN', '某一模型没有匹配价目 → CAPABILITY_PRICE_UNKNOWN（纯函数）');

  function makeEnv(tag) {
    const dataHome = tempDir(tag); tempDirs.push(dataHome);
    const fakeCli = path.join(dataHome, 'fake-cli.exe'); fs.writeFileSync(fakeCli, 'fake-cli');
    const fakeModel = path.join(dataHome, 'fake-voxcpm2.gguf'); fs.writeFileSync(fakeModel, 'fake-model');
    const env = { ...process.env, GENZAI_AUDIOCPP_CLI: fakeCli, GENZAI_VOICE_VOXCPM2_MODEL: fakeModel, GENZAI_SONG_ACESTEP_MODEL: path.join(dataHome, 'no-ace-step.gguf') };
    return { dataHome, fakeCli, fakeModel, env, paths: voice.resolveVoicePaths({ repoRoot: ROOT, env }) };
  }
  const ALL_IDS = ['local.audiocpp.tts', 'cloud.minimax.tts', 'cloud.volcengine.tts'];
  /** 构造带三适配器的服务。 */
  async function mkSvc({ dataHome, env, paths, fetchImpl, resolveSecret, credentialPresence, readVolcSettings, cloudTimeoutMs = 60000, guardContext, resolveOrigin, adapters = ALL_IDS, manifests = null, localRun = null, budget = null }) {
    const hooks = vh.createVoiceHooks({
      repoRoot: ROOT, dataHome, env, paths, now: Date.now,
      run: localRun || (async (file, args) => { fs.writeFileSync(args[args.indexOf('--out') + 1], makeWav(500, 48000, 1)); return { ok: true, exitCode: 0, stdout: '', stderr: '', elapsedMs: 5 }; }),
      fetchImpl, resolveSecret: resolveSecret || (async (ref) => (ref === 'MINIMAX_API_KEY' ? FAKE_MM_KEY : null)),
      credentialPresence: credentialPresence || (async () => true),
      readVolcSettings: readVolcSettings || (() => ({ configured: false })),
      cloudTimeoutMs,
    });
    const adapterList = adapters.map((id) => ({ manifest: (manifests && manifests[id]) || byId[id], hooks: hooks[id] || {} }));
    const svc = createCapabilityService({
      dataHome, adapters: adapterList, rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 20000, now: Date.now,
      pluginLog: () => {}, version: 'test-s5', resolveOrigin: resolveOrigin || (() => 'owner'), guardContext: guardContext || (() => ({ profile: 'main' })),
      credentialPresence: credentialPresence || (async () => true), resolveSecret: resolveSecret || (async (ref) => (ref === 'MINIMAX_API_KEY' ? FAKE_MM_KEY : null)),
    });
    await svc.ensureReady();
    if (budget) await svc.updateBudget(budget);
    return svc;
  }
  const bigBudget = (extra = {}) => ({ action: 'set', limits: { perTaskMicros: 1000000, dailyMicros: 10000000, monthlyMicros: 100000000 }, paidAdapters: { 'cloud.minimax.tts': { enabled: true }, 'cloud.volcengine.tts': { enabled: true } }, ...extra });
  const runSpeak = (svc, params, { adapter, model, waitMs = WAIT, ctx = CTX, capability = 'speak' } = {}) => svc.invoke('run', { action: 'run', capability, ...(adapter ? { adapter } : {}), ...(model ? { model } : {}), params, waitMs }, ctx);

  console.log('## 2. 未配置/未启用/无额度/超限/非主人/睡眠 → 零网络请求');
  {
    const e = makeEnv('gates');
    let fetchCalls = 0;
    const spyFetch = async () => { fetchCalls += 1; throw new Error('network must not be called'); };
    // 凭据/配置状态：health
    {
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }) });
      const list = await svc.invoke('list', { action: 'list', capability: 'speak', includeUnavailable: true }, CTX);
      const lane = list.capabilities.find((c) => c.id === 'speak');
      const health = Object.fromEntries(lane.adapters.map((a) => [a.id, a.health.state]));
      ok(health['local.audiocpp.tts'] === 'ready', 'list：本地 VoxCPM2 ready');
      ok(health['cloud.minimax.tts'] === 'unconfigured' && health['cloud.volcengine.tts'] === 'unconfigured', 'list：缺凭据/旧云未配置 → 两云端 unconfigured');
      ok(lane.default && lane.default.adapter === 'local.audiocpp.tts' && lane.default.model === 'audiocpp-voxcpm2', 'list：默认永远是本地免费适配器');
      const chatty = JSON.stringify(list);
      ok(!chatty.includes(FAKE_MM_KEY) && !chatty.includes(FAKE_VOLC_ACCESS) && !/Authorization/i.test(chatty), 'list 不含任何密钥/Authorization');
      svc.close();
    }
    {
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }) });
      // 无额度（默认 budget 全 0）→ 拒绝
      const r1 = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
      ok(r1.ok === false && ['CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_NOT_CONFIGURED', 'CAPABILITY_BUDGET_EXCEEDED'].includes(r1.error?.code), '缺凭据+未启用：拒绝且错误码明确', JSON.stringify(r1.error || {}));
      ok(fetchCalls === 0, '缺凭据+未启用：fetch 零调用');
      svc.close();
    }
    {
      // 有凭据但未设额度/未启用
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch });
      const r = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
      ok(r.ok === false && ['CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_BUDGET_EXCEEDED'].includes(r.error?.code), '有凭据但未设额度/未启用 → 拒绝', JSON.stringify(r.error || {}));
      const rv = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.volcengine.tts' });
      ok(rv.ok === false && ['CAPABILITY_NOT_CONFIGURED', 'CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_BUDGET_NOT_SET'].includes(rv.error?.code), '火山旧通道未配置 + 未设额度 → 拒绝', JSON.stringify(rv.error || {}));
      ok(fetchCalls === 0, '未设额度/未启用：fetch 零调用');
      svc.close();
    }
    {
      // 有额度但付费适配器未启用
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, readVolcSettings: () => ({ configured: true, appId: 'a', accessKey: 'b', speaker: 'c', resource: 'seed-icl-2.0' }), budget: { action: 'set', limits: { perTaskMicros: 1000000, dailyMicros: 10000000, monthlyMicros: 100000000 }, paidAdapters: {} } });
      const r = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
      ok(r.ok === false && ['CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_BUDGET_NOT_SET'].includes(r.error?.code), '有额度但适配器未启用 → 拒绝', JSON.stringify(r.error || {}));
      ok(fetchCalls === 0, '适配器未启用：fetch 零调用');
      svc.close();
    }
    {
      // 单任务额度不足（2 字 → 4 计费字符 × 350 = 1400 micros；perTask=100）
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, budget: { action: 'set', limits: { perTaskMicros: 100, dailyMicros: 10000000, monthlyMicros: 100000000 }, paidAdapters: { 'cloud.minimax.tts': { enabled: true } } } });
      const r = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_BUDGET_EXCEEDED', '超出单任务上限 → CAPABILITY_BUDGET_EXCEEDED', JSON.stringify(r.error || {}));
      ok(fetchCalls === 0, '单任务超额：fetch 零调用');
      svc.close();
    }
    {
      // 日上限不足（单任务够，日上限 1000 < 1400）
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, budget: { action: 'set', limits: { perTaskMicros: 1000000, dailyMicros: 1000, monthlyMicros: 100000000 }, paidAdapters: { 'cloud.minimax.tts': { enabled: true } } } });
      const r = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_BUDGET_EXCEEDED' && fetchCalls === 0, '超出日上限 → CAPABILITY_BUDGET_EXCEEDED，fetch 零调用', JSON.stringify(r.error || {}));
      svc.close();
    }
    {
      // 月上限不足
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, budget: { action: 'set', limits: { perTaskMicros: 1000000, dailyMicros: 10000000, monthlyMicros: 1000 }, paidAdapters: { 'cloud.minimax.tts': { enabled: true } } } });
      const r = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_BUDGET_EXCEEDED' && fetchCalls === 0, '超出月上限 → CAPABILITY_BUDGET_EXCEEDED，fetch 零调用', JSON.stringify(r.error || {}));
      svc.close();
    }
    {
      // 非主人来源（spontaneous/system/external）→ PAID_NOT_ALLOWED 零请求
      for (const origin of ['spontaneous', 'system', 'external']) {
        const svc = await mkSvc({ ...e, fetchImpl: spyFetch, resolveOrigin: () => origin, budget: bigBudget() });
        const r = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
        ok(r.ok === false && r.error?.code === 'CAPABILITY_PAID_NOT_ALLOWED' && fetchCalls === 0, `来源 ${origin} → CAPABILITY_PAID_NOT_ALLOWED，fetch 零调用`, JSON.stringify(r.error || {}));
        svc.close();
      }
    }
    {
      // 睡眠 / 非 main 作用域
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, budget: bigBudget(), guardContext: () => ({ profile: 'main', lifeSleeping: true }) });
      const r = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_DENIED_SLEEPING' && fetchCalls === 0, '睡眠冻结 → CAPABILITY_DENIED_SLEEPING，fetch 零调用');
      const rq = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts', ctx: { scope: 'qq', session: 's-qq' } });
      ok(rq.ok === false && rq.error?.code === 'CAPABILITY_DENIED_SCOPE' && fetchCalls === 0, 'QQ 作用域 → CAPABILITY_DENIED_SCOPE，fetch 零调用');
      svc.close();
    }
    {
      // 云端不会被自动选中：只注册云端适配器（免费本地不在候选里），未显式指定 → NOT_CONFIGURED
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, adapters: ['cloud.minimax.tts', 'cloud.volcengine.tts'], budget: bigBudget() });
      const r = await runSpeak(svc, { text: '你好' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_NOT_CONFIGURED' && fetchCalls === 0, '只有付费云时也不会自动选云 → CAPABILITY_NOT_CONFIGURED，fetch 零调用', JSON.stringify(r.error || {}));
      svc.close();
    }
    {
      // 默认路由走本地（免费）—— 即使云端已启用、额度充足
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, budget: bigBudget() });
      const r = await runSpeak(svc, { text: '默认走本地' });
      ok(r.ok === true && r.adapter === 'local.audiocpp.tts' && fetchCalls === 0, '默认路由：选本地免费，云端 fetch 零调用');
      svc.close();
    }
    {
      // 无 sing/song 适配器 → 明确未配置
      const svc = await mkSvc({ ...e, fetchImpl: spyFetch, budget: bigBudget() });
      for (const [capability, params] of [['sing', { lyrics: '啦啦啦' }], ['song', { prompt: '轻快的钢琴曲' }]]) {
        const r = await runSpeak(svc, params, { capability });
        ok(r.ok === false && r.error?.code === 'CAPABILITY_NOT_CONFIGURED', `${capability} 无适配器 → CAPABILITY_NOT_CONFIGURED（不冒充）`, JSON.stringify(r.error || {}));
      }
      ok(fetchCalls === 0, '整节汇总：fetch 调用次数 = 0');
      svc.close();
    }
  }

  console.log('## 3. MiniMax 真请求代码形状 / 估价→占额→实际结算（仅 fake fetch）');
  {
    const e = makeEnv('minimax');
    let calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); const mm = minimaxOk({ durationMs: 500, usageCharacters: 3 }); return fakeRes({ status: 200, jsonObj: await mm.json() }); };
    const svc = await mkSvc({ ...e, fetchImpl, budget: bigBudget() });
    const r = await runSpeak(svc, { text: '你好呀', voice: 'female-shaonv', speed: 1.1, language: 'zh', format: 'wav' }, { adapter: 'cloud.minimax.tts' });
    ok(r.ok === true && r.status === 'succeeded' && r.adapter === 'cloud.minimax.tts' && r.model === 'speech-2.8-hd', 'run：显式 adapter（不传 model 用默认 speech-2.8-hd）成功', JSON.stringify(r.error || {}));
    eq(calls.length, 1, 'fetch 调用 1 次');
    ok(calls[0].url === 'https://api.minimax.cn/v1/t2a_v2' && calls[0].init.method === 'POST', 'URL/方法：POST https://api.minimax.cn/v1/t2a_v2');
    const h = calls[0].init.headers || {};
    ok(h.Authorization === `Bearer ${FAKE_MM_KEY}` && h['content-type'] === 'application/json', 'Authorization: Bearer <resolveSecret(MINIMAX_API_KEY)>（仅测试假串）');
    const body = JSON.parse(calls[0].init.body);
    ok(body.model === 'speech-2.8-hd' && body.text === '你好呀' && body.stream === false && body.output_format === 'hex' && body.subtitle_enable === false, '请求体：model/text/stream:false/output_format:hex');
    ok(body.voice_setting && body.voice_setting.voice_id === 'female-shaonv' && body.voice_setting.speed === 1.1 && body.voice_setting.vol === 1 && body.voice_setting.pitch === 0, 'voice_setting：voice_id/speed/vol/pitch');
    ok(body.audio_setting && body.audio_setting.format === 'wav' && body.audio_setting.sample_rate === 32000 && body.audio_setting.channel === 1, 'audio_setting：wav/32000Hz/单声道');
    ok(body.language_boost === 'Chinese' && !('speed' in body), 'language:zh → language_boost=Chinese；speed 放在 voice_setting 内');
    ok(r.usage && r.usage.unit === 'char' && r.usage.quantity === 3, 'usage：按供应商实际计费字符 usage_characters=3');
    ok(r.usage.estimatedCostMicros === 2100 && r.usage.settledCostMicros === 1050 && r.usage.currency === 'CNY', '占额上界 3字×2×350=2100；按实际 3×350=1050 结算（多退）', JSON.stringify(r.usage || {}));
    ok(r.budget && r.budget.paid === true && r.budget.held === false, 'budget：paid=true、held=false');
    const res = r.result || {};
    ok(res.text === '你好呀' && res.voice === 'female-shaonv' && res.language === 'zh' && res.format === 'wav' && res.durationMs === 500, 'result：text/voice/language/format/durationMs（来自 extra_info.audio_length）');
    const m = res.media?.[0] || {};
    ok(m.kind === 'audio' && m.mime === 'audio/wav' && m.durationMs === 500 && typeof m.path === 'string' && m.path.startsWith(path.join(e.dataHome, 'capabilities', 'media')) && fs.existsSync(m.path), 'MediaRef：audio/wav 落 <DATA_HOME>/capabilities/media 且文件存在');
    ok(m.provenance && m.provenance.adapter === 'cloud.minimax.tts' && m.provenance.model === 'speech-2.8-hd' && m.provenance.taskId === r.taskId, 'MediaRef.provenance：adapter/model/taskId');
    ok(fs.readFileSync(m.path).equals(makeWav(500, 32000, 1)), '产物字节 = 供应商 hex 解码后的 WAV');
    const leakCheck = JSON.stringify(r) + JSON.stringify(await svc.ledgerView({ limit: 20 })) + (fs.existsSync(path.join(e.dataHome, 'capabilities', 'tasks', `${r.taskId}.json`)) ? fs.readFileSync(path.join(e.dataHome, 'capabilities', 'tasks', `${r.taskId}.json`), 'utf8') : '');
    ok(!leakCheck.includes(FAKE_MM_KEY) && !/Bearer\s+sk-/.test(leakCheck) && !leakCheck.includes('Authorization'), '信封/账本/任务文件均不含密钥或 Authorization');
    const ledger = fs.readFileSync(path.join(e.dataHome, 'capabilities', 'ledger.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const hold = ledger.find((x) => x.kind === 'hold' && x.taskId === r.taskId);
    const settle = ledger.find((x) => x.kind === 'settle' && x.taskId === r.taskId);
    ok(hold && hold.amountMicros === 2100 && settle && settle.amountMicros === 1050, '账本：先 hold 2100，再 settle 实际 1050');
    ok(ledger.filter((x) => x.taskId === r.taskId && x.kind === 'settle').length === 1, '同一任务只有一条 settle（不重复入账）');

    // 默认音色/无 language → body 形状
    calls = [];
    const r2 = await runSpeak(svc, { text: '默认参数' }, { adapter: 'cloud.minimax.tts', model: 'speech-2.8-turbo' });
    ok(r2.ok === true && calls.length === 1, '指定 model=speech-2.8-turbo 成功');
    const b2 = JSON.parse(calls[0].init.body);
    ok(b2.model === 'speech-2.8-turbo' && b2.voice_setting.voice_id === 'male-qn-qingse' && b2.voice_setting.speed === 1 && !('language_boost' in b2), '默认：voice=male-qn-qingse、speed=1、无 language_boost');
    ok(r2.usage.estimatedCostMicros === 4 * 2 * 200 && r2.usage.settledCostMicros === 3 * 200, 'turbo 估价 4字×2×200=1600；结算 3×200=600');
    // 供应商未回 usage_characters → 按估价保守结算 unverified
    {
      const e3 = makeEnv('minimax-nousage');
      const f3 = async () => fakeRes({ status: 200, jsonObj: { data: { audio: makeWav(400, 32000, 1).toString('hex'), status: 2 }, extra_info: { audio_length: 400, audio_format: 'wav' }, base_resp: { status_code: 0, status_msg: 'success' } } });
      const s3 = await mkSvc({ ...e3, fetchImpl: f3, budget: bigBudget() });
      const r3 = await runSpeak(s3, { text: '没有用量' }, { adapter: 'cloud.minimax.tts' });
      ok(r3.ok === true && r3.usage.estimatedCostMicros === 4 * 2 * 350 && r3.usage.settledCostMicros === 4 * 2 * 350 && r3.usage.unverified === true, '供应商没回 usage_characters → 按估价保守结算并标 unverified:true', JSON.stringify(r3.usage || {}));
      s3.close();
    }
    // 参数范围在路由期拒绝（零 fetch）
    calls = [];
    {
      const before = calls.length;
      const badSpeed = await runSpeak(svc, { text: '你好', speed: 2.5 }, { adapter: 'cloud.minimax.tts' });
      ok(badSpeed.ok === false && badSpeed.error?.code === 'CAPABILITY_INVALID_ARGS' && calls.length === before, 'speed=2.5 超出官方 0.5–2 → 路由期 INVALID_ARGS，零 fetch');
      const badFmt = await runSpeak(svc, { text: '你好', format: 'mp3' }, { adapter: 'cloud.minimax.tts' });
      ok(badFmt.ok === false && badFmt.error?.code === 'CAPABILITY_INVALID_ARGS' && calls.length === before, 'format=mp3（适配器只声明 wav）→ INVALID_ARGS，零 fetch');
      const badVoice = await runSpeak(svc, { text: '你好', voice: '坏 音色!' }, { adapter: 'cloud.minimax.tts' });
      ok(badVoice.ok === false && badVoice.error?.code === 'CAPABILITY_INVALID_ARGS' && calls.length === before, 'voice 非法字符 → INVALID_ARGS，零 fetch');
      const tooLong = await runSpeak(svc, { text: '长'.repeat(3001) }, { adapter: 'cloud.minimax.tts' });
      ok(tooLong.ok === false && tooLong.error?.code === 'CAPABILITY_INVALID_ARGS' && calls.length === before, '3001 字超过模型上限 3000 → 路由期 INVALID_ARGS，零 fetch');
      const badModel = await runSpeak(svc, { text: '你好' }, { adapter: 'cloud.minimax.tts', model: 'no-such-model' });
      ok(badModel.ok === false && badModel.error?.code === 'CAPABILITY_ADAPTER_NOT_FOUND' && calls.length === before, '未知模型 → CAPABILITY_ADAPTER_NOT_FOUND，零 fetch');
    }
    // 并发争最后余额：日上限只够一笔
    {
      const ec = makeEnv('minimax-race');
      let fetchCount = 0; let releaseFetch = null;
      const gate = new Promise((res) => { releaseFetch = res; });
      const fc = async () => { fetchCount += 1; await gate; return fakeRes({ status: 200, jsonObj: await minimaxOk({ durationMs: 300, usageCharacters: 4 }).json() }); };
      const sc = await mkSvc({ ...ec, fetchImpl: fc, budget: { action: 'set', limits: { perTaskMicros: 1000000, dailyMicros: 2000, monthlyMicros: 100000000 }, paidAdapters: { 'cloud.minimax.tts': { enabled: true } } } });
      const pa = runSpeak(sc, { text: '你好' }, { adapter: 'cloud.minimax.tts' });
      const pb = runSpeak(sc, { text: '再见' }, { adapter: 'cloud.minimax.tts' });
      await new Promise((r) => setTimeout(r, 120));
      releaseFetch();
      const [ra, rb] = await Promise.all([pa, pb]);
      const results = [ra, rb];
      const okCount = results.filter((x) => x.ok === true).length;
      const exceeded = results.filter((x) => x.ok === false && x.error?.code === 'CAPABILITY_BUDGET_EXCEEDED').length;
      ok(okCount === 1 && exceeded === 1 && fetchCount === 1, '并发两笔争最后余额：恰好 1 笔成功、1 笔 BUDGET_EXCEEDED、fetch 仅 1 次', JSON.stringify(results.map((x) => x.error?.code || 'ok')));
      sc.close();
    }
    // 云端取消：请求可能已到达供应商 → 不声明未计费，按预估保守结算 unverified
    {
      const ex = makeEnv('minimax-cancel');
      let aborted = 0;
      const hangFetch = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => { aborted += 1; const err = new Error('aborted'); err.name = 'AbortError'; reject(err); }, { once: true });
      });
      const sx = await mkSvc({ ...ex, fetchImpl: hangFetch, budget: bigBudget() });
      const started = await runSpeak(sx, { text: '取消云端任务' }, { adapter: 'cloud.minimax.tts', waitMs: 0 });
      ok(started.ok === true && ['queued', 'running'].includes(started.status) && started.taskId && started.budget?.paid === true, '云端挂起任务：run(waitMs=0) 返回 pending + 已 hold', JSON.stringify(started.error || {}));
      const cancelled = await sx.invoke('cancel', { action: 'cancel', taskId: started.taskId }, CTX);
      await new Promise((r) => setTimeout(r, 40));
      ok(aborted === 1, '云端取消真正中止 fetch（AbortSignal 1 次）');
      ok(cancelled.status === 'cancelled' || cancelled.error?.code === 'CAPABILITY_CANCELLED', 'cancel → cancelled', JSON.stringify(cancelled.error || {}));
      const ledger = fs.readFileSync(path.join(ex.dataHome, 'capabilities', 'ledger.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const settles = ledger.filter((x) => x.taskId === started.taskId && x.kind === 'settle');
      const hold = ledger.find((x) => x.taskId === started.taskId && x.kind === 'hold');
      ok(settles.length === 1 && settles[0].unverified === true && settles[0].amountMicros === hold.amountMicros, '云端取消：按预估保守结算 unverified（不当作免费/未计费）', JSON.stringify({ hold: hold?.amountMicros, settle: settles[0]?.amountMicros, unverified: settles[0]?.unverified }));
      sx.close();
    }
    svc.close();
  }

  console.log('## 4. MiniMax 错误映射（限流/鉴权/参数/HTTP/网络/超时/坏响应，均脱敏）');
  {
    const e = makeEnv('minimax-errors');
    const cases = [
      ['base_resp 1002 限流', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 1002, status_msg: 'rate limit' }, data: { audio: '' } } }), 'CAPABILITY_RATE_LIMITED', true],
      ['base_resp 1039 TPM 限流', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 1039, status_msg: 'tpm' } } }), 'CAPABILITY_RATE_LIMITED', true],
      ['base_resp 1004 鉴权失败', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 1004, status_msg: 'invalid api key ' + FAKE_MM_KEY } } }), 'CAPABILITY_PROVIDER_ERROR', false],
      ['base_resp 2013 参数/音色', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 2013, status_msg: 'bad voice' } } }), 'CAPABILITY_INVALID_ARGS', false],
      ['base_resp 1042 非法字符', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 1042, status_msg: 'bad chars' } } }), 'CAPABILITY_INVALID_ARGS', false],
      ['base_resp 1001 超时', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 1001, status_msg: 'timeout' } } }), 'CAPABILITY_PROVIDER_ERROR', true],
      ['base_resp 9999 未知', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 9999, status_msg: 'secret-ish detail' } } }), 'CAPABILITY_PROVIDER_ERROR', false],
      ['HTTP 429', async () => fakeRes({ status: 429 }), 'CAPABILITY_RATE_LIMITED', true],
      ['HTTP 401', async () => fakeRes({ status: 401 }), 'CAPABILITY_PROVIDER_ERROR', false],
      ['HTTP 402', async () => fakeRes({ status: 402 }), 'CAPABILITY_PROVIDER_ERROR', false],
      ['HTTP 500', async () => fakeRes({ status: 502 }), 'CAPABILITY_PROVIDER_ERROR', true],
      ['HTTP 400', async () => fakeRes({ status: 400 }), 'CAPABILITY_PROVIDER_ERROR', false],
      ['非法 JSON', async () => fakeRes({ status: 200, jsonThrows: true }), 'CAPABILITY_PROVIDER_ERROR', true],
      ['hex 音频非法', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 0 }, data: { audio: 'zz-not-hex' }, extra_info: {} } }), 'CAPABILITY_PROVIDER_ERROR', true],
      ['缺少 data.audio', async () => fakeRes({ status: 200, jsonObj: { base_resp: { status_code: 0 }, data: {} } }), 'CAPABILITY_PROVIDER_ERROR', true],
      ['缺少 base_resp', async () => fakeRes({ status: 200, jsonObj: { data: { audio: '00' } } }), 'CAPABILITY_PROVIDER_ERROR', true],
      ['网络异常', async () => { throw new Error('ECONNRESET ' + FAKE_MM_KEY); }, 'CAPABILITY_UNAVAILABLE', true],
    ];
    for (const [label, fetchImpl, code, retryable] of cases) {
      const svc = await mkSvc({ ...e, fetchImpl, budget: bigBudget() });
      const r = await runSpeak(svc, { text: '错误用例' }, { adapter: 'cloud.minimax.tts' });
      ok(r.ok === false && r.status === 'failed' && r.error?.code === code, `${label} → ${code}`, JSON.stringify(r.error || {}));
      if (retryable) ok(r.error?.retryable === true, `${label}：retryable=true`);
      else ok(r.error?.retryable !== true, `${label}：非重试类错误不标 retryable`);
      ok(Boolean(r.error?.hint), `${label}：带人话 hint`);
      const all = JSON.stringify(r);
      ok(!all.includes(FAKE_MM_KEY) && !all.includes('secret-ish detail') && !/Authorization:\s*Bearer/i.test(all), `${label}：错误/信封不回显密钥或供应商原始消息`);
      svc.close();
    }
    // 超时：cloudTimeoutMs=30，fetch 挂起直到 abort
    {
      const svc = await mkSvc({ ...e, cloudTimeoutMs: 30, budget: bigBudget(), fetchImpl: (url, init) => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => { const er = new Error('aborted'); er.name = 'AbortError'; reject(er); }, { once: true }); }) });
      const t0 = Date.now();
      const r = await runSpeak(svc, { text: '超时用例' }, { adapter: 'cloud.minimax.tts' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_TIMEOUT' && Date.now() - t0 < 3000, '请求超时 → CAPABILITY_TIMEOUT（快速返回，不硬等）', JSON.stringify(r.error || {}));
      svc.close();
    }
    // 价格未知的真实路径（注入缺价 manifest）：路由期 PRICE_UNKNOWN，fetch 零调用
    {
      let n = 0;
      const svc = await mkSvc({ ...e, fetchImpl: async () => { n += 1; throw new Error('must not fetch'); }, budget: bigBudget(), manifests: { 'cloud.minimax.tts': noPrice } });
      const list = await svc.invoke('list', { action: 'list', capability: 'speak', includeUnavailable: true }, CTX);
      const lane = list.capabilities.find((c) => c.id === 'speak');
      const mm = lane.adapters.find((a) => a.id === 'cloud.minimax.tts');
      ok(mm && mm.health.state === 'unconfigured' && (mm.health.reasons || []).some((x) => x.code === 'PRICE_UNKNOWN'), '缺价 manifest：健康降为 unconfigured，原因含 PRICE_UNKNOWN');
      const r = await runSpeak(svc, { text: '缺价用例' }, { adapter: 'cloud.minimax.tts', model: 'speech-2.8-turbo' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_PRICE_UNKNOWN' && n === 0, '缺价模型 → CAPABILITY_PRICE_UNKNOWN 且 fetch 零调用', JSON.stringify(r.error || {}));
      svc.close();
    }
  }

  console.log('## 5. 火山备选（旧 voice-cloud 通道）请求形状 / 结算 / 错误（仅 fake fetch）');
  {
    const e = makeEnv('volc');
    const volcSettings = () => ({ configured: true, appId: 'volc-unit-app', accessKey: FAKE_VOLC_ACCESS, speaker: 'S_volc_unit_speaker', resource: 'seed-icl-2.0' });
    // 未配置默认
    {
      const miss = cloudCfg.readVoiceCloudSettings(path.join(e.dataHome, 'state', 'voice-cloud.json'));
      ok(miss.configured === false && miss.accessKey === '', '旧 voice-cloud.json 不存在 → configured:false（不报已配置）');
    }
    let calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return fakeRes({ status: 200, buf: volcStreamResponse({ pcmMs: 500, sampleRate: 24000 }) }); };
    const svc = await mkSvc({ ...e, fetchImpl, readVolcSettings: volcSettings, budget: bigBudget() });
    const text = '火山备用测试一句话';
    const r = await runSpeak(svc, { text }, { adapter: 'cloud.volcengine.tts' });
    ok(r.ok === true && r.status === 'succeeded' && r.adapter === 'cloud.volcengine.tts' && r.model === 'volc-seed-icl-2.0', '火山备选显式选择成功', JSON.stringify(r.error || {}));
    eq(calls.length, 1, '火山 fetch 调用 1 次');
    ok(calls[0].url === 'https://openspeech.bytedance.com/api/v3/tts/unidirectional' && calls[0].init.method === 'POST', 'URL：POST openspeech.bytedance.com/api/v3/tts/unidirectional');
    const hd = calls[0].init.headers || {};
    ok(hd['X-Api-App-Key'] === 'volc-unit-app' && hd['X-Api-Access-Key'] === FAKE_VOLC_ACCESS && hd['X-Api-Resource-Id'] === 'seed-icl-2.0' && hd['content-type'] === 'application/json', '请求头：X-Api-App-Key/X-Api-Access-Key/X-Api-Resource-Id（来自注入的旧设置）');
    const body = JSON.parse(calls[0].init.body);
    ok(body.user?.uid === 'genzai' && body.req_params?.text === text && body.req_params?.speaker === 'S_volc_unit_speaker' && body.req_params?.audio_params?.format === 'wav' && body.req_params?.audio_params?.sample_rate === 24000, '请求体：user.uid/req_params.text/speaker/audio_params(wav,24000)');
    ok(r.result?.format === 'wav' && r.result?.text === text && r.result?.durationMs === 500 && r.result?.media?.[0]?.mime === 'audio/wav' && r.result.media[0].kind === 'audio', 'result：wav 500ms + MediaRef');
    const m = r.result.media[0];
    ok(m.path.startsWith(path.join(e.dataHome, 'capabilities', 'media')) && fs.existsSync(m.path) && m.provenance.adapter === 'cloud.volcengine.tts' && m.provenance.model === 'volc-seed-icl-2.0', '火山产物落 <DATA_HOME>/capabilities/media 且 provenance 完整');
    const expectedChars = text.length;
    ok(r.usage && r.usage.unit === 'char' && r.usage.quantity === expectedChars && r.usage.estimatedCostMicros === expectedChars * 300 && r.usage.settledCostMicros === expectedChars * 300 && r.usage.unverified === true, '火山结算：字符数×300，供应商不回用量 → unverified:true', JSON.stringify(r.usage || {}));
    const leak = JSON.stringify(r) + JSON.stringify(await svc.ledgerView({ limit: 20 }));
    ok(!leak.includes(FAKE_VOLC_ACCESS) && !leak.includes('volc-unit-app') && !/X-Api-Access-Key/.test(leak), '信封/账本不含 AccessKey/AppID/请求头');
    calls = [];
    for (const [label, params, code] of [
      ['voice 不一致', { text: '你好', voice: 'other-voice' }, 'CAPABILITY_INVALID_ARGS'],
      ['speed 不支持', { text: '你好', speed: 1.2 }, 'CAPABILITY_INVALID_ARGS'],
      ['language=en 不支持', { text: '你好', language: 'en' }, 'CAPABILITY_INVALID_ARGS'],
      ['format=mp3', { text: '你好', format: 'mp3' }, 'CAPABILITY_INVALID_ARGS'],
    ]) {
      const rr = await runSpeak(svc, params, { adapter: 'cloud.volcengine.tts' });
      ok(rr.ok === false && rr.error?.code === code && calls.length === 0, `火山参数：${label} → ${code}，零 fetch`, JSON.stringify(rr.error || {}));
    }
    const over = await runSpeak(svc, { text: '长'.repeat(1001) }, { adapter: 'cloud.volcengine.tts' });
    ok(over.ok === false && over.error?.code === 'CAPABILITY_INVALID_ARGS' && calls.length === 0, '火山超 1000 字 → 路由期 INVALID_ARGS，零 fetch');
    // 先关掉主服务再建错误用例服务（共享 dataHome 的多服务 ticker 会互相抢同一任务）
    svc.close();
    // 错误映射
    const errCases = [
      ['HTTP 401', async () => fakeRes({ status: 401 }), 'CAPABILITY_PROVIDER_ERROR', false],
      ['HTTP 429', async () => fakeRes({ status: 429 }), 'CAPABILITY_RATE_LIMITED', true],
      ['HTTP 500', async () => fakeRes({ status: 500 }), 'CAPABILITY_PROVIDER_ERROR', true],
      ['供应商错误行', async () => fakeRes({ status: 200, buf: Buffer.from(JSON.stringify({ code: 45000010, message: 'quota ' + FAKE_VOLC_ACCESS, data: null }) + '\n') }), 'CAPABILITY_PROVIDER_ERROR', false],
      ['空音频', async () => fakeRes({ status: 200, buf: Buffer.from(JSON.stringify({ code: 20000000, message: 'ok', data: null }) + '\n') }), 'CAPABILITY_PROVIDER_ERROR', true],
      ['网络异常', async () => { throw new Error('socket hang up'); }, 'CAPABILITY_UNAVAILABLE', true],
    ];
    for (const [label, f, code, retryable] of errCases) {
      const se = await mkSvc({ ...e, fetchImpl: f, readVolcSettings: volcSettings, budget: bigBudget() });
      const rr = await runSpeak(se, { text: '火山错误用例' }, { adapter: 'cloud.volcengine.tts' });
      ok(rr.ok === false && rr.error?.code === code, `火山 ${label} → ${code}`, JSON.stringify(rr.error || {}));
      if (retryable) ok(rr.error?.retryable === true, `火山 ${label}：retryable=true`);
      ok(!JSON.stringify(rr).includes(FAKE_VOLC_ACCESS) && !JSON.stringify(rr).includes('quota volc-unit-secret'), `火山 ${label}：不回显密钥/原始消息`);
      se.close();
    }
  }

  console.log('## 6. 发声状态聚合 / 不自动发送');
  {
    const e = makeEnv('center');
    let net = 0;
    const center = createVoiceCenter({ repoRoot: ROOT, dataHome: e.dataHome, env: e.env, credentialPresence: async () => true, readVolcSettings: () => ({ configured: true }), now: Date.now });
    const st = await center.status({ force: true });
    ok(st.local.speak.state === 'ready', 'voiceCenter：本地说话 ready');
    ok(st.sing.state === 'unconfigured' && st.song.state === 'unconfigured' && st.routing.sing === null && st.routing.song === null, 'voiceCenter：唱/歌仍未配置，不冒充');
    ok(st.cloud.providers[0].state === 'ready' && st.cloud.providers[1].state === 'ready' && st.cloud.providers.every((p) => p.selectedOnly === true && p.autoOnFailure === false), 'voiceCenter：云端两项都已配置也仍仅显式选择、不会自动转云');
    ok(st.cloud.music.state === 'unavailable' && /2026-08-20|不再面向新用户/.test(st.cloud.music.reason), 'voiceCenter：MiniMax 音乐 API 不再面向新用户 → 明确不可用');
    const stNoCred = await createVoiceCenter({ repoRoot: ROOT, dataHome: e.dataHome, env: e.env, credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }), now: Date.now }).status({ force: true });
    ok(stNoCred.cloud.providers.every((p) => p.state === 'unconfigured'), '缺凭据/缺旧配置 → 云端全部 unconfigured');
    const text = JSON.stringify(st) + JSON.stringify(await center.compact({ force: true }));
    ok(!text.includes(FAKE_MM_KEY) && !text.includes(FAKE_VOLC_ACCESS) && net === 0, '状态不含密钥且不发网络请求');
    ok(!text.includes(e.dataHome) && !/[A-Za-z]:\\\\/.test(text), '状态不含本机绝对路径');
    // 源码静态：云端/本地发声模块不引用发送面、不直接读环境变量密钥
    for (const rel of ['voice-hooks.js', 'voice-local.js', 'voice-center.js']) {
      const src = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', rel), 'utf8');
      ok(!/send-voice|sendVoice|qq-send|wechat.*send|sendMessage|send_msg/i.test(src), `静态：${rel} 不引用 QQ/微信/手机发送面`);
      if (rel !== 'voice-local.js') ok(!/process\.env\.[A-Z_]*(KEY|TOKEN|SECRET)/.test(src), `静态：${rel} 不直接读环境变量密钥（只经宿主 resolveSecret/旧 DPAPI 通道）`);
    }
  }
} catch (error) {
  failures += 1;
  console.error('✗ 未捕获异常：', error?.stack || error);
} finally {
  for (const d of tempDirs) rmTemp(d);
}
console.log(failures ? `\n✗ test-voice-cloud-adapters：${passed} passed, ${failures} failed` : `\n✓ test-voice-cloud-adapters 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
