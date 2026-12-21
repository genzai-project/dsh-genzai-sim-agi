#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S2 R3/R4 纯逻辑契约测试：manifest 校验、注册表隔离、健康三态、价格匹配、参数校验、确定性路由与守卫。
 * 不含任何网络/真实供应商/真实 data 目录访问；路由用 fixture 假适配器。
 * 运行：node scripts/test-capability-adapter-core.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateManifest, createRegistry, evaluateHealth, priceHealth, matchPricing, checkPriceKnown, routeCapability, guardDecision,
  validateCapabilityParams, validateToolArgs, validateMediaInput, validateMediaPolicy, validateModelLimits, validateResult,
  makeError, errorEnvelope, successEnvelope, sanitizeText, looksLikeSecret, canonicalJson,
  MODEL_CAPABILITIES, CAPABILITY_MODES, tzCalendarKeys, replayLedger, defaultBudget, validateBudgetDoc,
} from '../src/capabilities/index.js';
import {
  makeManifest, paidImageManifest, paidVideoManifest, freeTextManifest, freeSpeakManifest, freeAsyncSpeakManifest, clone, deepMerge,
} from './fixtures/capabilities/fake-adapters.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0; let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; }
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}
const hasPath = (r, re) => r && r.ok === false && Array.isArray(r.errors) && r.errors.some((e) => re.test(e.path));

console.log('## 1. manifest 校验：合法示例/坏适配器隔离/密钥样字符串');
{
  const builtin = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/capabilities/adapters/local.example.echo/manifest.json'), 'utf8'));
  const r = validateManifest(builtin, { adapterId: 'local.example.echo' });
  ok(r.ok === true, '内置示例 manifest 通过校验', JSON.stringify(r.errors || []).slice(0, 300));
  const valid = [freeSpeakManifest(), paidImageManifest(), paidVideoManifest(), freeTextManifest(), freeAsyncSpeakManifest()].map((m) => validateManifest(m, { adapterId: m.id }));
  ok(valid.every((x) => x.ok === true), '全部 fixture manifest 通过校验', JSON.stringify(valid.filter((x) => !x.ok).map((x) => x.errors)).slice(0, 400));

  const bad = (label, mutate, pathRe) => {
    const m = clone(freeSpeakManifest());
    mutate(m);
    const res = validateManifest(m, { adapterId: m.id });
    ok(res.ok === false && res.code === 'CAPABILITY_MANIFEST_INVALID' && hasPath(res, pathRe), `拒绝：${label}（带字段路径 ${pathRe}）`, JSON.stringify(res.errors || []).slice(0, 260));
  };
  bad('缺必填 displayName', (m) => { delete m.displayName; }, /\$\.displayName/);
  bad('顶层字段类型错（capabilities 不是数组）', (m) => { m.capabilities = 'speak'; }, /\$\.capabilities/);
  bad('未知顶层字段', (m) => { m.extra = 1; }, /\$\.extra/);
  bad('未知 origin', (m) => { m.origin = 'mars'; }, /\$\.origin/);
  bad('model 能力不在 8 个枚举内', (m) => { m.capabilities[0].id = 'generate_video'; }, /\$\.capabilities\[0\]\.id/);
  bad('非法适配器 id', (m) => { m.id = 'Bad_ID'; }, /\$\.id/);
  {
    const m = clone(freeSpeakManifest()); m.id = 'local.fake.other';
    const res = validateManifest(m, { adapterId: 'local.fake.speak' });
    ok(res.ok === false && hasPath(res, /\$\.id/), '拒绝：id 与目录名不一致（带字段路径 $.id）', JSON.stringify(res.errors || []));
  }
  bad('非 semver 版本', (m) => { m.version = 'v1'; }, /\$\.version/);
  bad('bad pricing：负单价', (m) => { const p = paidImageManifest(); Object.assign(m, p); m.cost.pricing[0].unitPriceMicros = -1; }, /\$\.cost\.pricing\[0\]\.unitPriceMicros/);
  bad('bad pricing：缺 pricedAt', (m) => { const p = paidImageManifest(); Object.assign(m, p); delete m.cost.pricing[0].pricedAt; }, /\$\.cost\.pricing\[0\]\.pricedAt/);
  bad('bad pricing：非整数微元', (m) => { const p = paidImageManifest(); Object.assign(m, p); m.cost.pricing[0].unitPriceMicros = 1.5; }, /\$\.cost\.pricing\[0\]\.unitPriceMicros/);
  bad('bad pricing：非 CNY', (m) => { const p = paidImageManifest(); Object.assign(m, p); m.cost.currency = 'USD'; }, /\$\.cost\.currency/);
  bad('bad pricing：模型不匹配', (m) => { const p = paidImageManifest(); Object.assign(m, p); m.cost.pricing[0].model = 'nope-model'; }, /\$\.cost\.pricing\[0\]\.model/);
  bad('bad pricing：when 条件值形态错', (m) => { const p = paidImageManifest(); Object.assign(m, p); m.cost.pricing[0].when = { n: ['x'] }; }, /\$\.cost\.pricing\[0\]\.when\.n/);
  bad('免费但 origin=cloud', (m) => { m.origin = 'cloud'; }, /\$\.cost\.billable/);
  bad('model callers 不是只 main', (m) => { m.access.callers = ['main', 'work']; }, /\$\.access\.callers/);
  bad('externalSend 必须 false', (m) => { m.access.externalSend = true; }, /\$\.access\.externalSend/);
  bad('guards 缺既有闸', (m) => { m.access.guards = ['life', 'profile']; }, /\$\.access\.guards/);
  bad('capabilities 模式不在枚举内', (m) => { m.capabilities[0].modes = ['loud']; }, /\$\.capabilities\[0\]\.modes\[0\]/);
  bad('config 出现 secret 类型', (m) => { m.config.schema.properties = { apiKey: { type: 'secret', title: 'x' } }; }, /\$\.config\.schema\.properties\.apiKey\.type/);
  bad('secrets.ref 不是引用名形态', (m) => { m.secrets = [{ ref: 'lowercase_ref', purpose: 'x', required: true }]; }, /\$\.secrets\[0\]\.ref/);
  bad('hooks.entry 试图越目录', (m) => { m.hooks = { entry: '../evil.js' }; }, /\$\.hooks\.entry/);
  bad('tests.offline 为空', (m) => { m.tests.offline = []; }, /\$\.tests\.offline/);
  bad('health check kind 非法', (m) => { m.health.checks[0].kind = 'shell'; }, /\$\.health\.checks\[0\]\.kind/);
  bad('缺 access', (m) => { delete m.access; }, /\$\.access/);
  // 密钥样字符串（不要求值本身被拒绝，只要错误里不回显值）
  const secretVal = 'Bearer ABCDEF1234567890abcdef';
  for (const [label, mutate, re] of [
    ['description 里的密钥样字符串', (m) => { m.description = `我的密钥是 ${secretVal}`; }, /\$\.description/],
    ['provider.name 里的 Bearer 头', (m) => { m.provider.name = 'Authorization: Bearer abcdef1234567890'; }, /\$\.provider\.name/],
    ['notes 里出现 authorization 键名', (m) => { m.notes = { authorization: 'x' }; }, /\$\.notes\.authorization|\$\.notes/],
  ]) {
    const m = clone(freeSpeakManifest()); mutate(m);
    const res = validateManifest(m, { adapterId: m.id });
    ok(res.ok === false && res.code === 'CAPABILITY_MANIFEST_INVALID' && hasPath(res, re), `拒绝：${label}`, JSON.stringify(res.errors || []).slice(0, 200));
    ok(!JSON.stringify(res).includes(secretVal), `错误不回显密钥样值：${label}`);
  }
  {
    const m = clone(freeSpeakManifest()); m.cost = { ...m.cost, unit: 'char' };
    ok(validateManifest(m).ok === false, '免费适配器 unit 只能是 request');
    const m2 = clone(freeSpeakManifest()); m2.secrets = [{ ref: 'FAKE_API_KEY', purpose: 'fixture', required: true, example: 'x' }];
    ok(validateManifest(m2).ok === false, 'secrets 未知字段被拒（不允许塞值）');
    const m3 = clone(paidImageManifest()); m3.cost.pricing = [];
    ok(validateManifest(m3).ok === false, 'billable:true pricing 为空被拒');
  }

  console.log('## 2. 注册表：非法隔离 / 查询 / list 形状');
  {
    const good = freeSpeakManifest();
    const badM = clone(freeSpeakManifest()); badM.id = 'local.fake.broken'; badM.capabilities[0].cancel = 'maybe';
    const reg = createRegistry({ adapters: [{ manifest: good, hooks: {} }, { manifest: badM, hooks: {} }], rejected: [{ adapterId: 'local.fake.dup', errors: [{ path: '$.id', message: 'duplicate' }] }] });
    ok(reg.all().length === 1 && reg.all()[0].manifest.id === 'local.fake.speak', '合法适配器注册，坏适配器被隔离');
    ok(reg.invalid().length === 2 && reg.invalid().every((x) => x.code === 'CAPABILITY_MANIFEST_INVALID'), '非法适配器记录 CAPABILITY_MANIFEST_INVALID');
    ok(reg.get('local.fake.broken') === null, '非法适配器不可查询/不可路由');
    const summary = reg.summary();
    ok(summary.adapters.length === 1 && summary.adapters[0].id === 'local.fake.speak' && summary.invalid.length === 2, 'registry.summary 形状：adapters + invalid');
    ok(summary.adapters[0].capabilities[0].id === 'speak' && summary.adapters[0].health.state === 'unconfigured', '未探测前不把配置当 ready（默认 unconfigured）');

    const sw = makeManifest({ id: 'software.fake.work', kind: 'software', origin: 'software', capability: 'software.demo', access: { callers: ['work'], network: 'none', readsLocalFiles: false, uploadsUserMedia: false, externalSend: false, guards: ['life', 'profile', 'selfWork', 'intent'] } });
    const swRes = validateManifest(sw, { adapterId: sw.id });
    ok(swRes.ok === true, 'software 适配器 manifest 可校验通过', JSON.stringify(swRes.errors || []));
    const reg2 = createRegistry({ adapters: [{ manifest: sw, hooks: {} }, { manifest: good, hooks: {} }] });
    ok(reg2.modelAdapters().length === 1 && reg2.candidates({ capability: 'speak' }).length === 1, 'software 适配器不进入模型候选（home_capability 看不到）');
  }
}

console.log('## 3. 健康三态 + 价格未知');
{
  const ready = await evaluateHealth({ manifest: freeSpeakManifest(), hooks: {}, probes: { runCheck: async () => ({ ok: true }) } });
  ok(ready.state === 'ready' && ready.reasons.length === 0, '全部必需通过 → ready');
  const unconf = await evaluateHealth({ manifest: paidImageManifest(), hooks: {}, probes: { runCheck: async () => ({ ok: false }) } });
  ok(unconf.state === 'unconfigured' && unconf.reasons[0].code === 'MISSING_CREDENTIAL', '缺凭据 → unconfigured + MISSING_CREDENTIAL');
  const tcpManifest = freeSpeakManifest({ health: { checks: [{ id: 'port', kind: 'tcp', target: '127.0.0.1:1', hint: '测试端口不通' }] } });
  const unav = await evaluateHealth({ manifest: tcpManifest, hooks: {}, probes: { runCheck: async (c) => ({ ok: c.kind === 'tcp' ? false : true }) } });
  ok(unav.state === 'unavailable' && unav.reasons[0].code === 'PORT_UNREACHABLE', '端口 fail → unavailable + PORT_UNREACHABLE');
  const hookFail = await evaluateHealth({ manifest: freeSpeakManifest(), hooks: { health: async () => { throw new Error('Bearer LEAK1234567890'); } }, probes: {} });
  ok(hookFail.state === 'unavailable' && JSON.stringify(hookFail).indexOf('LEAK') < 0, '健康钩子抛错 → unavailable 且不回显原始异常');
  const unk = await evaluateHealth({ manifest: freeSpeakManifest(), hooks: { health: async () => ({ state: 'unconfigured', reasons: [{ code: 'NOPE', hint: '没装凭据' }] }) }, probes: {} });
  ok(unk.state === 'unconfigured' && unk.reasons[0].code === 'NOPE', '适配器 health 钩子覆盖三态');
  const unpriced = paidImageManifest(); unpriced.cost.pricing = [];
  ok(priceHealth(unpriced, { state: 'ready', reasons: [] }).state === 'unconfigured', '付费价格未知 → 健康降为 unconfigured');
  ok(priceHealth(unpriced, { state: 'ready', reasons: [] }).reasons.some((r) => r.code === 'PRICE_UNKNOWN'), '付费价格未知 → 原因 PRICE_UNKNOWN');
  const uncovered = paidImageManifest(); uncovered.capabilities[0].models.push({ id: 'uncovered-model', label: 'U', input: ['text'], output: ['image'] });
  ok(priceHealth(uncovered, { state: 'ready', reasons: [] }).state === 'unconfigured', '价格表未覆盖模型/条件不冒充 ready');
  ok(priceHealth(paidImageManifest(), { state: 'ready', reasons: [] }).state === 'ready', '已声明价格表的付费适配器健康不被降级');
}

console.log('## 4. 价格匹配 & 估价前置');
{
  const m = paidVideoManifest();
  const a = matchPricing(m.cost, 'fake-video-1', { resolution: '768P', durationSec: 10 });
  const b = matchPricing(m.cost, 'fake-video-1', { resolution: '2K', durationSec: 10 });
  ok(a && a.unitPriceMicros === 100000 && b && b.unitPriceMicros === 300000, 'when 条件匹配到不同价目');
  ok(matchPricing(m.cost, 'fake-video-1', { resolution: '768P', durationSec: 20 }) === null, '条件不符 → 无匹配（价格未知）');
  ok(matchPricing(m.cost, 'other-model', { resolution: '2K' }) === null, '未知 model → 无匹配');
  ok(checkPriceKnown(m, 'video', 'fake-video-1', { resolution: '2K' }).known === true, '已知价格 → known');
  const pk = checkPriceKnown(m, 'video', 'fake-video-1', { resolution: '4K' });
  ok(pk.known === false && pk.error.code === 'CAPABILITY_PRICE_UNKNOWN', '无匹配价目 → CAPABILITY_PRICE_UNKNOWN');
  const noPrice = clone(paidVideoManifest()); noPrice.cost.pricing = []; noPrice.cost.billable = true;
  ok(checkPriceKnown(noPrice, 'video', 'fake-video-1', {}).error?.code === 'CAPABILITY_PRICE_UNKNOWN', '空 pricing → PRICE_UNKNOWN');
  ok(checkPriceKnown(freeSpeakManifest(), 'speak', 'fake-tts-1', { text: 'hi' }).known === true, '免费适配器不需要价格表');
  const specific = { ...m.cost, pricing: [{ model: '*', unit: 'second', unitPriceMicros: 1, minChargeMicros: 0, priceSource: 'x', pricedAt: '2026-12-19' }, ...m.cost.pricing] };
  ok(matchPricing(specific, 'fake-video-1', { resolution: '2K' }).unitPriceMicros === 300000, 'model 精确规则优先于 *');
}

console.log('## 5. 参数校验（strict）');
{
  const t = (cap, params, re) => { const r = validateCapabilityParams(cap, params); return r.ok === false && r.error.code === (re || 'CAPABILITY_INVALID_ARGS'); };
  ok(validateCapabilityParams('speak', { text: '你好' }).ok === true, 'speak {text} 合法');
  ok(t('speak', { text: 'hi', origin: 'owner' }), '能力 params 多传 origin → INVALID_ARGS');
  ok(t('speak', { text: 'hi', budget: 1 }), '能力 params 多传 budget → INVALID_ARGS');
  ok(t('speak', {}), 'speak 缺 text → INVALID_ARGS');
  ok(t('speak', { text: 'hi', speed: 9 }), 'speed 越界 → INVALID_ARGS');
  ok(t('speak', { text: 123 }), 'text 类型错 → INVALID_ARGS');
  ok(t('unknown_cap', {}, 'CAPABILITY_UNKNOWN_CAPABILITY'), '未知能力 → CAPABILITY_UNKNOWN_CAPABILITY');
  ok(t('image', { prompt: 'cat', n: 0 }), 'image n=0 → INVALID_ARGS');
  ok(t('image', { prompt: 'cat', n: 1.5 }), 'image n 非整数 → INVALID_ARGS');
  ok(validateCapabilityParams('video', { prompt: 'cat', mode: 't2v' }).ok === true, 'video 默认参数合法');
  ok(t('video', { prompt: 'cat', mode: 'warp' }), 'video 未知模式 → INVALID_ARGS');
  ok(t('understand_video', { input: { kind: 'mediaRef', id: 'med_abc12345' } }), 'understand_video 缺 mode → INVALID_ARGS');
  ok(validateCapabilityParams('understand_video', { mode: 'summarize', input: { kind: 'mediaRef', id: 'med_abc12345' } }).ok === true, 'understand_video summarize 合法');
  ok(t('understand_video', { mode: 'ask', input: { kind: 'mediaRef', id: 'med_abc12345' } }), 'ask 缺 question → INVALID_ARGS');
  ok(validateCapabilityParams('text', { prompt: 'hi', effort: 'xhigh' }).ok === true, 'text effort 枚举合法');
  ok(t('text', { prompt: 'hi', effort: 'turbo' }), 'text effort 非法 → INVALID_ARGS');
  ok(t('text', {}), 'text 空 params → INVALID_ARGS');
  ok(t('sing', {}), 'sing 缺歌词 → INVALID_ARGS');
  ok(t('song', {}), 'song 无 prompt/lyrics/instrumental → INVALID_ARGS');
  ok(t('image', { prompt: 'x', referenceImages: [{ kind: 'path', path: '../secret.png' }] }), 'path 含 .. → MEDIA_INVALID', 'CAPABILITY_MEDIA_INVALID');
  ok(t('image', { prompt: 'x', referenceImages: [{ kind: 'path', path: '\\\\server\\share\\x.png' }] }), 'UNC 路径 → MEDIA_INVALID', 'CAPABILITY_MEDIA_INVALID');
  ok(t('image', { prompt: 'x', referenceImages: [{ kind: 'url', url: 'http://127.0.0.1/x.png' }] }), '回环 URL → MEDIA_INVALID', 'CAPABILITY_MEDIA_INVALID');
  ok(t('image', { prompt: 'x', referenceImages: [{ kind: 'url', url: 'https://10.0.0.5/x.png' }] }), '私网 URL → MEDIA_INVALID', 'CAPABILITY_MEDIA_INVALID');
  ok(validateMediaInput({ kind: 'path', path: 'D:\\data\\capabilities\\media\\a.png' }).ok === true, '合法路径形态通过结构校验');
  const pathPolicy = validateMediaPolicy('image', { prompt: 'x', referenceImages: [{ kind: 'path', path: 'D:\\data\\x.png' }] }, paidImageManifest());
  ok(pathPolicy.ok === false && pathPolicy.error.code === 'CAPABILITY_MEDIA_INVALID', '适配器未声明 readsLocalFiles 时拒绝 path 输入');
  const m = freeTextManifest();
  ok(validateModelLimits('text', m.capabilities[0].models[0], { prompt: 'a'.repeat(60000) }).ok === false, '超过模型 maxInputChars 被拒');
  ok(validateModelLimits('text', m.capabilities[0].models[0], { prompt: 'ok', maxTokens: 99999 }).ok === false, '超过模型 maxTokens 被拒');

  console.log('## 6. home_capability 顶层参数 strict');
  const ta = (raw) => validateToolArgs(raw);
  ok(ta({ action: 'list' }).ok === true, 'list 合法');
  ok(ta({ action: 'list', includeUnavailable: true, capability: 'image' }).ok === true, 'list 过滤+includeUnavailable 合法');
  ok(ta({ action: 'run', capability: 'speak', params: { text: 'hi' } }).ok === true, 'run 合法');
  const originArg = ta({ action: 'run', capability: 'speak', params: { text: 'hi' }, origin: 'owner' });
  ok(originArg.ok === false && originArg.error.code === 'CAPABILITY_INVALID_ARGS', '顶层多传 origin → INVALID_ARGS');
  for (const field of ['owner', 'token', 'key', 'budget', 'limitMicros', 'amount', 'approve', 'grantId', 'updatedBy']) {
    ok(ta({ action: 'run', capability: 'speak', params: { text: 'hi' }, [field]: 1 }).ok === false, `顶层多传 ${field} 被拒`);
  }
  ok(ta({ action: 'run', capability: 'speak', params: { text: 'hi' }, waitMs: 30001 }).ok === false, 'waitMs 超上限被拒');
  ok(ta({ action: 'run', capability: 'speak', params: { text: 'hi' }, waitMs: 1.5 }).ok === false, 'waitMs 非整数被拒');
  ok(ta({ action: 'run', capability: 'speak', params: { text: 'hi' }, idempotencyKey: 'short' }).ok === false, 'idempotencyKey 太短被拒');
  ok(ta({ action: 'run', capability: 'speak', params: { text: 'hi' }, idempotencyKey: 'order-12345' }).ok === true, 'idempotencyKey 合法');
  ok(ta({ action: 'status', taskId: 'cap_12345678' }).ok === true, 'status 合法 taskId');
  ok(ta({ action: 'status', taskId: 'cap_bad' }).ok === false, 'status 非法 taskId → INVALID_ARGS');
  ok(ta({ action: 'cancel' }).ok === false, 'cancel 缺 taskId → INVALID_ARGS');
  ok(ta({ action: 'cancel', taskId: 'cap_12345678', waitMs: 10 }).ok === false, 'cancel 不接受 waitMs');
  ok(ta({ action: 'run', capability: 'speak', params: {} }).ok === true, '顶层不校验能力内部 params（留给路由按能力校验）');
  const unk = ta({ action: 'run', capability: 'teleport', params: {} });
  ok(unk.ok === false && unk.error.code === 'CAPABILITY_UNKNOWN_CAPABILITY', '未知 capability → CAPABILITY_UNKNOWN_CAPABILITY');
  ok(ta({ action: 'list', capability: 'speak', params: {} }).ok === false, 'list 不接受 params');
  ok(ta({ action: 'run', capability: 'image', params: { prompt: 'x'.repeat(17000) } }).error?.code === 'CAPABILITY_INVALID_ARGS', '非文字 params 超 16KB 被拒');
  ok(canonicalJson({ b: 1, a: { d: 2, c: 3 } }) === canonicalJson({ a: { c: 3, d: 2 }, b: 1 }), 'canonicalJson 稳定排序');
}

console.log('## 7. 路由：本地优先 / 显式指定 / 回退 / 来源 / 守卫');
{
  const mk = (manifest, state = 'ready', reasons = []) => ({ manifest, hooks: {}, health: { state, reasons } });
  const localSpeak = freeSpeakManifest();
  const localAsync = freeAsyncSpeakManifest();
  const dshFreeText = freeTextManifest();
  const cloudImage = paidImageManifest();
  const dshVideo = paidVideoManifest();
  const reg = createRegistry({ adapters: [mk(localSpeak), mk(localAsync), mk(dshFreeText), mk(cloudImage, 'unconfigured'), mk(dshVideo, 'unconfigured')] });
  const budget = defaultBudget();
  const route = (extra) => routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'owner', registry: reg, budget, now: Date.now(), ...extra });
  const r1 = route({});
  ok(r1.ok === true && r1.adapterId === 'local.fake.async' && r1.model === 'fake-async-tts-1', '本地优先：同档按 id 字典序取第一个 ready（local.fake.async < local.fake.speak）', r1.ok ? r1.adapterId : r1.error.code);
  ok(r1.explicit === false && r1.automatic === true, '未显式指定 → automatic');
  const r2 = route({ adapter: 'local.fake.speak', model: 'fake-tts-1' });
  ok(r2.ok === true && r2.adapterId === 'local.fake.speak' && r2.model === 'fake-tts-1', '显式 adapter+model 命中');
  const r3 = route({ adapter: 'local.fake.speak', model: 'fake-async-tts-1' });
  ok(r3.ok === false && r3.error.code === 'CAPABILITY_ADAPTER_NOT_FOUND', '显式 model 不属于该适配器 → ADAPTER_NOT_FOUND（不换家）');
  const r4 = route({ model: 'fake-tts-1' });
  ok(r4.ok === true && r4.adapterId === 'local.fake.speak', '显式 model 唯一声明 → 选中该适配器');
  const r5 = route({ adapter: 'local.nope' });
  ok(r5.ok === false && r5.error.code === 'CAPABILITY_ADAPTER_NOT_FOUND', '显式未知 adapter → ADAPTER_NOT_FOUND');
  const r6 = route({ adapter: 'local.fake.text' });
  ok(r6.ok === false && r6.error.code === 'CAPABILITY_ADAPTER_NOT_FOUND', '显式 adapter 不支持该能力 → ADAPTER_NOT_FOUND');
  const r7 = route({ capability: 'image', adapter: 'cloud.fake.image', params: { prompt: 'cat' } });
  ok(r7.ok === false && r7.error.code === 'CAPABILITY_NOT_CONFIGURED', '显式选中 unconfigured 适配器 → NOT_CONFIGURED（原因带候选）', r7.error?.code);
  ok(Array.isArray(r7.error.details?.candidates) && r7.error.details.candidates[0].adapter === 'cloud.fake.image', 'NOT_CONFIGURED 附候选原因');
  // 显式 model 歧义
  const dupModel = clone(localSpeak); dupModel.id = 'local.fake.dup';
  const regDup = createRegistry({ adapters: [mk(localSpeak), mk(dupModel)] });
  const rAmb = routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'owner', registry: regDup, budget, now: Date.now(), model: 'fake-tts-1' });
  ok(rAmb.ok === false && rAmb.error.code === 'CAPABILITY_INVALID_ARGS' && /歧义|多个/.test(rAmb.error.error + rAmb.error.hint), '显式 model 被多个适配器声明 → INVALID_ARGS 歧义');
  // mode 不支持
  const rMode = routeCapability({ capability: 'understand_audio', mode: 'separate', params: { mode: 'separate', input: { kind: 'mediaRef', id: 'med_abc12345' } }, origin: 'owner', registry: reg, budget, now: Date.now(), adapter: 'local.fake.speak' });
  ok(rMode.ok === false && rMode.error.code === 'CAPABILITY_ADAPTER_NOT_FOUND', '显式 adapter 无该能力 → ADAPTER_NOT_FOUND');
  // 只有付费候选时不会自动走云
  const regPaidOnly = createRegistry({ adapters: [mk(cloudImage, 'ready')] });
  const rPaidOnly = routeCapability({ capability: 'image', params: { prompt: 'cat' }, origin: 'owner', registry: regPaidOnly, budget: defaultBudget(), now: Date.now() });
  ok(rPaidOnly.ok === false && rPaidOnly.error.code === 'CAPABILITY_NOT_CONFIGURED', '无本地免费项时不会自动选付费适配器（需显式/偏好/回退）');
  // 偏好默认
  const prefPaid = { defaults: { image: { adapter: 'cloud.fake.image', model: 'fake-image-1' } }, fallback: {} };
  const regReadyPaid = createRegistry({ adapters: [mk(cloudImage, 'ready'), mk(freeSpeakManifest(), 'ready')] });
  const rPref = routeCapability({ capability: 'image', params: { prompt: 'cat' }, origin: 'owner', registry: regReadyPaid, budget: defaultBudget(), now: Date.now(), preferences: prefPaid });
  ok(rPref.ok === true && rPref.adapterId === 'cloud.fake.image' && rPref.billable === true, '偏好默认选中付费适配器（owner；预算闸在 hold）', JSON.stringify(rPref).slice(0, 160));
  const rSpont = routeCapability({ capability: 'image', params: { prompt: 'cat' }, origin: 'spontaneous', registry: regReadyPaid, budget: defaultBudget(), now: Date.now(), preferences: prefPaid });
  ok(rSpont.ok === false && rSpont.error.code === 'CAPABILITY_PAID_NOT_ALLOWED', '非主人来源选中付费 → PAID_NOT_ALLOWED（即使有本地也不自动换）', rSpont.error?.code);
  const rExt = routeCapability({ capability: 'image', params: { prompt: 'cat' }, origin: 'external', registry: regReadyPaid, budget: defaultBudget(), now: Date.now(), preferences: prefPaid });
  ok(rExt.ok === false && rExt.error.code === 'CAPABILITY_PAID_NOT_ALLOWED', 'external 选中付费 → PAID_NOT_ALLOWED');
  const rSys = routeCapability({ capability: 'image', params: { prompt: 'cat' }, origin: 'system', registry: regReadyPaid, budget: defaultBudget(), now: Date.now(), preferences: prefPaid });
  ok(rSys.ok === false && rSys.error.code === 'CAPABILITY_PAID_NOT_ALLOWED', 'system 选中付费且无授权 → PAID_NOT_ALLOWED');
  // 回退：偏好默认指向 unconfigured 本地 → fallback none 报错；local-only 换另一个免费本地；include-paid 可换付费但需 owner
  const prefBroken = { defaults: { speak: { adapter: 'local.fake.speak' } }, fallback: {} };
  const regFallback = createRegistry({ adapters: [mk(localSpeak, 'unconfigured', [{ code: 'BINARY_NOT_INSTALLED', hint: '没装' }]), mk(localAsync, 'ready')] });
  const fNone = routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'owner', registry: regFallback, budget, now: Date.now(), preferences: prefBroken });
  ok(fNone.ok === false && fNone.error.code === 'CAPABILITY_NOT_CONFIGURED', '偏好默认不可用 + fallback none → NOT_CONFIGURED（不换家）');
  const fLocal = routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'owner', registry: regFallback, budget, now: Date.now(), preferences: { ...prefBroken, fallback: { speak: 'local-only' } } });
  ok(fLocal.ok === true && fLocal.adapterId === 'local.fake.async', 'fallback local-only → 换到另一免费本地候选');
  const regFallbackPaid = createRegistry({ adapters: [mk(freeSpeakManifest({ id: 'local.fake.speak', displayName: 'x' }), 'unavailable', [{ code: 'PORT_UNREACHABLE', hint: '端口不通' }]), mk(clone(cloudImage), 'ready')] });
  const prefSpeakToPaid = { defaults: { speak: { adapter: 'local.fake.speak', model: 'fake-tts-1' } }, fallback: {} };
  const fPaidSpont = routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'spontaneous', registry: regFallbackPaid, budget, now: Date.now(), preferences: { ...prefSpeakToPaid, fallback: { speak: 'include-paid' } } });
  ok(fPaidSpont.ok === false, 'include-paid 回退对非主人来源也不选付费（无授权）');
  const prefImageBroken = { defaults: { image: { adapter: 'cloud.fake.image' } }, fallback: {} };
  const regImageFallback = createRegistry({ adapters: [mk(cloudImage, 'unavailable', [{ code: 'HTTP_UNREACHABLE', hint: '不可达' }]), mk(clone(paidImageManifest({ id: 'cloud.fake.image2', displayName: '假云端生图2（fixture）' })), 'ready')] });
  const fPaidOwner = routeCapability({ capability: 'image', params: { prompt: 'cat' }, origin: 'owner', registry: regImageFallback, budget: defaultBudget(), now: Date.now(), preferences: { ...prefImageBroken, fallback: { image: 'include-paid' } } });
  ok(fPaidOwner.ok === true && fPaidOwner.adapterId === 'cloud.fake.image2', 'include-paid + owner → 换到下一个付费候选（仍走后续额度闸）', JSON.stringify(fPaidOwner).slice(0, 140));
  // 价格未知
  const regUnknownPrice = createRegistry({ adapters: [mk(clone(paidImageManifest()), 'ready')] });
  const noPriceM = clone(paidImageManifest()); noPriceM.cost.pricing = [{ ...noPriceM.cost.pricing[0], when: { n: '>=2' } }];
  const regCond = createRegistry({ adapters: [mk(noPriceM, 'ready')] });
  const rPrice = routeCapability({ capability: 'image', params: { prompt: 'cat', n: 1 }, origin: 'owner', registry: regCond, budget: defaultBudget(), now: Date.now(), adapter: 'cloud.fake.image' });
  ok(rPrice.ok === false && rPrice.error.code === 'CAPABILITY_PRICE_UNKNOWN', '付费条件不符 → PRICE_UNKNOWN（路由层不发请求）');
  // 未知参数
  const rUnk = route({ params: { text: 'hi', origin: 'owner' } });
  ok(rUnk.ok === false && rUnk.error.code === 'CAPABILITY_INVALID_ARGS', 'params 多传 origin → INVALID_ARGS');
  const rCap = routeCapability({ capability: 'teleport', params: {}, origin: 'owner', registry: reg, budget, now: Date.now() });
  ok(rCap.ok === false && rCap.error.code === 'CAPABILITY_UNKNOWN_CAPABILITY', '未知 capability → UNKNOWN_CAPABILITY');
  const rNoCap = routeCapability({ capability: 'sing', params: { lyrics: '啦' }, origin: 'owner', registry: reg, budget, now: Date.now() });
  ok(rNoCap.ok === false && rNoCap.error.code === 'CAPABILITY_NOT_CONFIGURED', '无可用适配器的能力 → NOT_CONFIGURED');
  const rConsumer = routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'owner', registry: reg, budget, now: Date.now(), consumer: 'qq' });
  ok(rConsumer.ok === false && rConsumer.error.code === 'CAPABILITY_DENIED_SCOPE', 'consumer 非 main → 路由拒绝');
  const rOriginBad = routeCapability({ capability: 'speak', params: { text: 'hi' }, origin: 'hacker', registry: reg, budget, now: Date.now() });
  ok(rOriginBad.ok === false && rOriginBad.error.code === 'CAPABILITY_INTERNAL', '非法 origin（宿主外来源）fail-closed');

  console.log('## 8. 出口守卫（同源纯判断）');
  ok(guardDecision({}) === null, 'main/awake/非自选 → 放行');
  ok(guardDecision({ lifeSleeping: true }).code === 'CAPABILITY_DENIED_SLEEPING', '睡眠 → CAPABILITY_DENIED_SLEEPING');
  for (const profile of ['qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) ok(guardDecision({ profile }).code === 'CAPABILITY_DENIED_SCOPE', `${profile} → CAPABILITY_DENIED_SCOPE`);
  ok(guardDecision({ selfWorkActive: true }).code === 'CAPABILITY_DENIED_SCOPE', '自选回合未放行 → CAPABILITY_DENIED_SCOPE');
  ok(guardDecision({ intentActive: true }).code === 'CAPABILITY_DENIED_SCOPE', '意图回合未放行 → CAPABILITY_DENIED_SCOPE');
  ok(guardDecision({ lifeSleeping: true, profile: 'qq' }).code === 'CAPABILITY_DENIED_SLEEPING', '守卫顺序：睡眠优先');
}

console.log('## 9. 信封/错误/结果校验/脱敏');
{
  const e = makeError('CAPABILITY_PRICE_UNKNOWN');
  ok(e.code === 'CAPABILITY_PRICE_UNKNOWN' && typeof e.error === 'string' && e.error.length <= 240 && typeof e.hint === 'string' && e.retryable === false, 'makeError 统一形状 code/error/hint/retryable');
  const env = errorEnvelope(makeError('CAPABILITY_UNAVAILABLE'), { capability: 'image', taskId: 'cap_12345678' });
  ok(env.ok === false && env.error && env.status === 'failed' && env.capability === 'image' && env.taskId === 'cap_12345678', 'errorEnvelope 形状');
  const succ = successEnvelope({ capability: 'image', taskId: 'cap_12345678', status: 'succeeded', adapter: 'a.b.c', model: 'm', result: { media: [] }, usage: {}, budget: {}, trace: {} });
  ok(succ.ok === true && succ.error === null && succ.status === 'succeeded', 'successEnvelope 形状');
  const unknownCode = makeError('SOME_RANDOM_CODE');
  ok(unknownCode.code === 'CAPABILITY_PROVIDER_ERROR', '适配器未知错误码 → CAPABILITY_PROVIDER_ERROR');
  const internal = makeError('SOME_RANDOM_CODE', { providerFallback: false });
  ok(internal.code === 'CAPABILITY_INTERNAL', '内核未知错误码 → CAPABILITY_INTERNAL');
  const leaks = sanitizeText('Authorization: Bearer abcdef1234567890 Bearer ABCDEF1234567890abcdef at foo.js:1:2');
  ok(!/abcdef1234567890|ABCDEF1234567890/.test(leaks), 'sanitizeText 去掉密钥样片段/Authorization');
  ok(looksLikeSecret('Bearer ABCDEF1234567890abcdef') === true && looksLikeSecret('本地免费模型') === false, 'looksLikeSecret 识别');
  ok(validateResult('text', { text: 'hi', extra: 'secret' }).result.extra === undefined && validateResult('text', { text: 'hi' }).ok === true, 'validateResult 剥离未知字段');
  ok(validateResult('text', { nope: 1 }).ok === false, 'validateResult 缺核心字段 → 失败');
  ok(validateResult('image', { media: [{ kind: 'image', path: '/x.png' }], revisedPrompt: 'x' }).ok === true, 'image 结果 media 形状合法');
  ok(validateResult('image', { media: [] }).ok === false, 'image 结果空 media → 失败');
  const budgets = validateBudgetDoc({ ...defaultBudget(''), limits: { perTaskMicros: -1, dailyMicros: 0, monthlyMicros: 0 } });
  ok(budgets.ok === false && budgets.errors.some((x) => x.path === '$.limits.perTaskMicros'), 'validateBudgetDoc 拒绝负额度');
  ok(tzCalendarKeys(Date.parse('2026-12-19T15:59:00Z')).dayKey === '2026-12-19' && tzCalendarKeys(Date.parse('2026-12-19T16:01:00Z')).dayKey === '2026-12-20', 'Asia/Shanghai 本地日边界（UTC 16:00 换日）');
  ok(tzCalendarKeys(Date.parse('2026-12-31T17:00:00Z')).monthKey === '2027-01', '本地月边界');
  const st = replayLedger([]);
  ok(st.tasks && typeof st.tasks === 'object' && st.lastSeq === 0, '空账本重放快照');
}

console.log(failures ? `\n❌ test-capability-adapter-core：${passed} passed, ${failures} failed` : `\n✅ test-capability-adapter-core 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
