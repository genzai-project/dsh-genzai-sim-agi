#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S4 R11/R12 云端听音一主一备离线测试（零真实网络/零付费；fetch 全为 spy/假实现）：
 *  - 未核价/缺凭据/未启用 → 不注册、unconfigured、零请求；
 *  - 统一能力层：无额度/未启用/超额/非主人来源/睡眠 → 拒绝且 execute/fetch 零调用；
 *  - 请求/回包形状（DashScope 主 / 火山引擎备）、超时/限频/额度/鉴权错误映射、10MB 上限、密钥不泄露；
 *  - 状态只回布尔、不泄露凭据值。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }

try {
  const { validateManifest } = await import('../src/capabilities/index.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const cloud = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-cloud.js');
  const { createAudioCenter } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-center.js');

  console.log('## 1. 云端默认未配置/不注册/价格未知');
  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  ok(!found.adapters.some((a) => a.manifest.id.startsWith('cloud.') && a.manifest.capabilities.some((c) => c.id === 'understand_audio')), '生产发现没有任何云听音适配器（缺省不调用；P76-S5 的云端发声适配器不提供听音能力）');
  ok(Object.values(cloud.CLOUD_AUDIO_PRICING_VERIFIED).every((x) => x === null), 'S4 未核实任何官方云端听音价格（不编造单价/日期/来源）');
  const st = await cloud.cloudAudioStatus({ credentialPresence: async () => false });
  ok(st.registeredCount === 0 && st.configuredCount === 0, '云状态：registeredCount=0、configuredCount=0');
  ok(st.providers[0].id === 'cloud.aliyun.dashscope' && st.providers[0].role === 'primary' && st.providers[0].secrets[0].ref === 'GENZAI_ASR_KEY', '主：阿里云百炼 DashScope（沿用 GENZAI_ASR_KEY 引用）');
  ok(st.providers[1].id === 'cloud.volcengine.audio' && st.providers[1].role === 'backup' && st.providers[1].secrets.map((s) => s.ref).join(',') === 'VOLC_ASR_APP_KEY,VOLC_ASR_ACCESS_KEY', '备：火山引擎语音识别（独立 APP_KEY/ACCESS_KEY 引用）');
  ok(st.providers.every((p) => p.state === 'unconfigured' && p.pricingKnown === false && p.reasons.some((r) => r.code === 'PRICE_UNKNOWN') && p.reasons.some((r) => r.code === 'MISSING_CREDENTIAL')), '缺凭据+价格未知：unconfigured，原因含 MISSING_CREDENTIAL/PRICE_UNKNOWN');
  const stNoPrice = await cloud.cloudAudioStatus({ credentialPresence: async () => true });
  ok(stNoPrice.providers.every((p) => p.state === 'unconfigured' && p.pricingKnown === false && p.reasons.some((r) => r.code === 'PRICE_UNKNOWN')), '即使有凭据引用，价格未知仍不可调用');
  const leak = JSON.stringify(st) + JSON.stringify(stNoPrice);
  ok(!/Bearer|sk-|secretValue|AUTH_TOKEN_VALUE/.test(leak), '云状态不含任何密钥值/Authorization');
  ok(!JSON.stringify(st.providers[0]).includes('<本机路径>') && !JSON.stringify(st.providers[0]).includes('C:\\\\'), '云状态不含本机路径');
  let thrownCred = null;
  try { await cloud.callCloudAudio({ providerId: 'cloud.aliyun.dashscope', wavBuffer: Buffer.from('RIFF'), credential: '', pricing: { unitPriceMicros: 1, priceSource: 'test', pricedAt: '2026-12-19' }, fetchImpl: async () => { throw new Error('fetch must not be called'); } }); } catch (e) { thrownCred = e; }
  ok(thrownCred && thrownCred.code === 'CAPABILITY_NOT_CONFIGURED', '有测试价但缺凭据 → CAPABILITY_NOT_CONFIGURED 零请求');

  console.log('## 2. 真实调用代码形状（仅注入 fetch spy + 测试价，绝不联网）');
  const testPricing = { unitPriceMicros: 1000, priceSource: 'unit-test-only', pricedAt: '2026-12-19' };
  {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ model: 'qwen3-asr-flash', choices: [{ message: { content: '云端测试文本', annotations: [{ language: 'zh' }] } }], usage: { seconds: 1.5 } }) }; };
    const r = await cloud.callCloudAudio({ providerId: 'cloud.aliyun.dashscope', wavBuffer: Buffer.from('RIFF0000WAVE'), language: 'zh', credential: 'sk-UNIT-TEST-DO-NOT-LEAK', pricing: testPricing, fetchImpl });
    ok(calls.length === 1 && calls[0].url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions' && calls[0].init.method === 'POST', 'DashScope 真实请求代码：POST /compatible-mode/v1/chat/completions 一次');
    const body = JSON.parse(calls[0].init.body);
    ok(body.model === 'qwen3-asr-flash' && body.stream === false && body.messages[0].content[0].input_audio.data.startsWith('data:audio/wav;base64,'), '请求体：qwen3-asr-flash、input_audio data URL、stream:false');
    ok(calls[0].init.headers.authorization === 'Bearer sk-UNIT-TEST-DO-NOT-LEAK', 'Authorization 只在请求头里用引用解析出的值（测试假串）');
    ok(r.ok === true && r.text === '云端测试文本' && r.language === 'zh' && r.provider === 'cloud.aliyun.dashscope' && r.billable === true && r.usage.seconds === 1.5, '回包解析：文本/语言/用量');
    ok(!JSON.stringify(r).includes('sk-UNIT-TEST') && !JSON.stringify(r).includes('DO-NOT-LEAK'), '返回值不回显密钥/Authorization');
  }
  {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'x-api-status-code' ? '20000000' : null) }, json: async () => ({ result: { text: '火山测试', utterances: [{ start_time: 0, end_time: 800, text: '火山' }, { start_time: 800, end_time: 1600, text: '测试' }] }, audio_info: { duration: 1600 } }) }; };
    const r = await cloud.callCloudAudio({ providerId: 'cloud.volcengine.audio', wavBuffer: Buffer.from('RIFF0000WAVE'), credential: 'APP-ID-TEST', extraCredentials: { accessKey: 'ACCESS-TEST' }, pricing: testPricing, fetchImpl });
    ok(calls.length === 1 && calls[0].url === 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash', '火山备真实请求代码：POST v3 flash 端点一次');
    const h = calls[0].init.headers;
    ok(h['X-Api-App-Key'] === 'APP-ID-TEST' && h['X-Api-Access-Key'] === 'ACCESS-TEST' && h['X-Api-Resource-Id'] === 'volc.bigasr.auc_turbo' && typeof h['X-Api-Request-Id'] === 'string' && h['X-Api-Sequence'] === '-1', '火山请求头：App-Key/Access-Key/Resource-Id/Request-Id/Sequence');
    const b = JSON.parse(calls[0].init.body);
    ok(b.audio.rate === 16000 && b.audio.bits === 16 && b.audio.channel === 1 && b.audio.format === 'wav' && b.request.show_utterances === true && b.request.enable_itn === true, '火山请求体：16k 单声道 wav base64 + utterances/punc/itn');
    ok(r.ok === true && r.text === '火山测试' && r.segments.length === 2 && r.segments[0].startMs === 0 && r.segments[1].endMs === 1600 && r.usage.seconds === 1.6, '火山回包：utterances → startMs/endMs 分段 + 用量秒');
    ok(!JSON.stringify(r).includes('APP-ID-TEST') && !JSON.stringify(r).includes('ACCESS-TEST'), '返回值不回显火山凭据');
  }
  {
    const pricing = testPricing; const wav = Buffer.from('RIFF');
    const mkFetch = (status, body, name) => async () => { if (name) throw Object.assign(new Error('secret x'), { name }); return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body }; };
    const cases = [
      [mkFetch(429, {}), 'CAPABILITY_RATE_LIMITED', '429 限频'],
      [mkFetch(402, {}), 'CAPABILITY_QUOTA_EXCEEDED', '402 余额/额度不足'],
      [mkFetch(200, { error: { code: 'insufficient_quota', message: 'leak sk-SECRET' } }), 'CAPABILITY_QUOTA_EXCEEDED', '业务 insufficient_quota'],
      [mkFetch(401, {}), 'CAPABILITY_PROVIDER_ERROR', '401 鉴权失败'],
      [mkFetch(500, { error: { message: 'Bearer abc123 raw body' } }), 'CAPABILITY_PROVIDER_ERROR', '500 上游错误'],
      [mkFetch(0, null, 'AbortError'), 'CAPABILITY_TIMEOUT', '超时 AbortError'],
      [mkFetch(0, null, 'TypeError'), 'CAPABILITY_UNAVAILABLE', '网络不可达 TypeError'],
    ];
    for (const [f, code, label] of cases) {
      let e = null; try { await cloud.callCloudAudio({ providerId: 'cloud.aliyun.dashscope', wavBuffer: wav, credential: 'sk-UNIT-TEST', pricing, fetchImpl: f }); } catch (err) { e = err; }
      ok(e && e.code === code && e.__capability === true && !/sk-SECRET|Bearer abc123|raw body/.test(`${e.message} ${e.hint || ''}`), `错误映射：${label} → ${code} 且脱敏`);
    }
    let eBig = null; const callsBig = [];
    try { await cloud.callCloudAudio({ providerId: 'cloud.aliyun.dashscope', wavBuffer: Buffer.alloc(cloud.CLOUD_AUDIO_MAX_BYTES + 1), credential: 'sk-UNIT-TEST', pricing, fetchImpl: async (...a) => { callsBig.push(a); return {}; } }); } catch (e) { eBig = e; }
    ok(eBig && eBig.code === 'CAPABILITY_MEDIA_INVALID' && callsBig.length === 0, '超过 10MB 上限 → CAPABILITY_MEDIA_INVALID 零请求');
    let eEmpty = null; try { await cloud.callCloudAudio({ providerId: 'cloud.aliyun.dashscope', wavBuffer: Buffer.alloc(0), credential: 'sk-UNIT-TEST', pricing, fetchImpl: async () => { callsBig.push(1); return {}; } }); } catch (e) { eEmpty = e; }
    ok(eEmpty && eEmpty.code === 'CAPABILITY_MEDIA_INVALID' && callsBig.length === 0, '空音频 → CAPABILITY_MEDIA_INVALID 零请求');
  }

  console.log('## 3. 统一能力层：未配置/停用/超限/非主人/睡眠 → 零请求');
  const manifest = cloud.cloudAudioManifest('cloud.aliyun.dashscope', testPricing);
  ok(manifest && validateManifest(manifest, { adapterId: manifest.id }).ok === true, '注入已核实测试价后的云 manifest 合法（仅测试用，生产不生成）');
  const dataHome = tempDir('cloudsvc');
  try {
    for (const d of ['video', 'music']) fs.mkdirSync(path.join(dataHome, d), { recursive: true });
    const wavPath = path.join(dataHome, 'music', 'clip.wav'); fs.writeFileSync(wavPath, Buffer.alloc(128, 1));
    let fetchCalls = 0; let executeCalls = 0;
    const spyFetch = async () => { fetchCalls += 1; return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: 'SHOULD NOT HAPPEN' } }] }) }; };
    const mkCloudHooks = (pricing = testPricing) => ({
      health: async () => ({ state: 'ready', reasons: [] }),
      estimate: async ({ params } = {}) => (pricing ? { ok: true, quantity: 180, unit: 'second', estimateMicros: 180000 } : { ok: false, code: 'CAPABILITY_PRICE_UNKNOWN', hint: '官方价格未核实' }),
      execute: async (ctx) => { executeCalls += 1; const r = await cloud.callCloudAudio({ providerId: manifest.id, wavBuffer: fs.readFileSync(wavPath), credential: 'sk-UNIT-TEST', pricing, fetchImpl: spyFetch }); return { status: 'succeeded', result: { text: r.text, segments: [], source: { model: 'qwen3-asr-flash' } }, providerUsage: r.usage }; },
      settle: async () => ({ ok: true, quantity: 180, unit: 'second', settledMicros: 180000 }),
    });
    const mk = async ({ hooks = mkCloudHooks(), guardContext, resolveOrigin, budget = null } = {}) => {
      const svc = createCapabilityService({ dataHome, adapters: [{ manifest, hooks }], rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 5000, now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: resolveOrigin || (() => 'owner'), guardContext: guardContext || (() => ({ profile: 'main' })) });
      await svc.ensureReady();
      if (budget) await svc.updateBudget(budget);
      return svc;
    };
    const ctx = { scope: 'main', session: 'sess-cloud', origin: 'owner' };
    const run = (svc, params = {}) => svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', adapter: manifest.id, model: manifest.capabilities[0].models[0].id, params: { mode: 'transcribe', input: { kind: 'path', path: wavPath }, ...params }, waitMs: 300 }, ctx);
    const before = () => ({ fetchCalls, executeCalls });
    {
      const svc = await mk(); const r = await run(svc);
      ok(r.ok === false && ['CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_BUDGET_EXCEEDED'].includes(r.error?.code) && fetchCalls === 0 && executeCalls === 0, '无额度/未启用 → 拒绝，fetch 与 execute 均零调用', JSON.stringify(r.error || {}));
      svc.close();
    }
    {
      const svc = await mk({ budget: { action: 'set', limits: { perTaskMicros: 5000000, dailyMicros: 10000000, monthlyMicros: 50000000 }, paidAdapters: { [manifest.id]: { enabled: false } } } });
      const r = await run(svc);
      ok(r.ok === false && ['CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_ADAPTER_DISABLED'].includes(r.error?.code) && fetchCalls === 0 && executeCalls === 0, '有额度但适配器未启用 → 拒绝零请求', JSON.stringify(r.error || {}));
      svc.close();
    }
    {
      const svc = await mk({ budget: { action: 'set', limits: { perTaskMicros: 100000, dailyMicros: 1000000, monthlyMicros: 5000000 }, paidAdapters: { [manifest.id]: { enabled: true } } } });
      const r = await run(svc);
      ok(r.ok === false && r.error?.code === 'CAPABILITY_BUDGET_EXCEEDED' && fetchCalls === 0 && executeCalls === 0, '超出单任务/日上限 → BUDGET_EXCEEDED 零请求', JSON.stringify(r.error || {}));
      svc.close();
    }
    {
      const svc = await mk({ resolveOrigin: () => 'spontaneous', budget: { action: 'set', limits: { perTaskMicros: 5000000, dailyMicros: 10000000, monthlyMicros: 50000000 }, paidAdapters: { [manifest.id]: { enabled: true } } } });
      const r = await run(svc);
      ok(r.ok === false && r.error?.code === 'CAPABILITY_PAID_NOT_ALLOWED' && fetchCalls === 0 && executeCalls === 0, '角色自发来源 → PAID_NOT_ALLOWED 零请求', JSON.stringify(r.error || {}));
      const r2 = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', adapter: manifest.id, model: manifest.capabilities[0].models[0].id, params: { mode: 'transcribe', input: { kind: 'path', path: wavPath } }, waitMs: 300 }, { scope: 'main', session: 'sess-cloud-2', origin: 'external' });
      ok(r2.ok === false && r2.error?.code === 'CAPABILITY_PAID_NOT_ALLOWED' && fetchCalls === 0 && executeCalls === 0, 'external 来源 → PAID_NOT_ALLOWED 零请求');
      svc.close();
    }
    {
      const svc = await mk({ guardContext: () => ({ profile: 'main', lifeSleeping: true }), budget: { action: 'set', limits: { perTaskMicros: 5000000, dailyMicros: 10000000, monthlyMicros: 50000000 }, paidAdapters: { [manifest.id]: { enabled: true } } } });
      const r = await run(svc);
      ok(r.ok === false && r.error?.code === 'CAPABILITY_DENIED_SLEEPING' && fetchCalls === 0 && executeCalls === 0, '睡眠冻结 → DENIED_SLEEPING 零请求');
      svc.close();
    }
    {
      const svc = await mk({ hooks: mkCloudHooks(null), budget: { action: 'set', limits: { perTaskMicros: 5000000, dailyMicros: 10000000, monthlyMicros: 50000000 }, paidAdapters: { [manifest.id]: { enabled: true } } } });
      const r = await run(svc);
      ok(r.ok === false && r.error?.code === 'CAPABILITY_PRICE_UNKNOWN' && fetchCalls === 0 && executeCalls === 0, '估价钩子报价格未知 → PRICE_UNKNOWN 零请求');
      svc.close();
    }
    // 生产兜底 = 两个云适配器都不注册（cloudAudioManifest(id,null) === null / 发现列表无 cloud.*），
    // 因此上面这些闸门路径就是全部可达路径：spy fetch 必须恒为 0；真实请求代码只在注入测试价+假 fetch 的第 2 节验证形状。
    ok(before().fetchCalls === 0, '整节汇总：真实云端 fetch 调用次数 = 0');
    const center = createAudioCenter({ repoRoot: ROOT, dataHome, env: { ...process.env, GENZAI_AUDIO_ASR_MODEL: path.join(dataHome, 'nope.gguf'), GENZAI_AUDIOCPP_CLI: path.join(dataHome, 'nope.exe') }, credentialPresence: async () => false, fetchImpl: async () => { throw new Error('offline'); } });
    const cs = await center.status({ force: true });
    const compact = JSON.stringify(cs);
    ok(cs.ok === true && cs.cloud.providers.every((p) => p.registered === false) && cs.cloud.uploadPolicy.includes('不自动上传聊天媒体'), '统一状态：云端不注册、不自动上传聊天媒体');
    ok(!/sk-|Bearer|UNIT-TEST/.test(compact) && !compact.includes(wavPath), '统一状态/摘要不含密钥或用户媒体路径');
    const cc = await center.compact({ force: true });
    ok(cc.cloud.every((p) => p.state === 'unconfigured') && Array.isArray(cc.notes) && cc.routing.fallback.cloudAutoOnFailure === false, 'compact 摘要：云一律 unconfigured、失败不自动转云');
  } finally { rmTemp(dataHome); }

  console.log('## 4. 云适配器未核价时的部署自检（静态）');
  const src = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'audio-cloud.js'), 'utf8');
  ok(/CLOUD_AUDIO_PRICING_VERIFIED\s*=\s*Object\.freeze\(\{\s*dashscope:\s*null,\s*volcengine:\s*null\s*\}\)/.test(src), '静态：价格声明恒为 null（不编造价格）');
  ok(!/unitPriceMicros:\s*\d+/.test(src.replace(/pricing\.unitPriceMicros/g, '')) , '静态：源码没有硬编码任何官方单价数字');
  ok(!/process\.env\.[A-Z_]*(KEY|TOKEN)/.test(src), '静态：不直接读环境变量密钥（只经宿主 resolveSecret 注入）');
} catch (error) {
  failures += 1;
  console.error('✗ 未捕获异常：', error?.stack || error);
}
console.log(failures ? `\n✗ test-audio-cloud：${passed} passed, ${failures} failed` : `\n✓ test-audio-cloud 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
