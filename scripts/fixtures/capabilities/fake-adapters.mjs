/**
 * @file scripts/fixtures/capabilities/fake-adapters.mjs
 * @role P76-S2 离线测试夹具：合法的假适配器 manifest 模板 + 可观测 spy 钩子工厂。
 * @note 只由测试通过 `createCapabilityService({adapters})` 注入，绝不放进 `src/capabilities/adapters/` 生产发现目录。
 *       所有价格/模型/端点都是虚构的 fixture 字符串，不代表任何真实供应商；钩子不发网络/文件请求。
 */
export function clone(value) { return JSON.parse(JSON.stringify(value)); }

export function deepMerge(base, patch) {
  if (Array.isArray(patch)) return clone(patch);
  if (!patch || typeof patch !== 'object') return patch;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = clone(v);
  }
  return out;
}

const OFFLINE = ['scripts/test-capability-adapter-core.mjs'];

export function makeManifest({
  id = 'local.fake.speak', displayName = '假说话（fixture）', kind = 'model', origin = 'local',
  capability = 'speak', models, cancel = 'local', async: isAsync = false, streaming = false, billable = false,
  pricing, unit, secrets = [], network = 'none', readsLocalFiles = false, guards, checks, config, overrides = {},
} = {}) {
  const m = {
    schemaVersion: 1, id, displayName, version: '1.0.0', kind, origin,
    provider: { name: 'fixture-fake', vendor: 'local', implementation: 'spy-hooks' },
    description: '离线测试夹具：假适配器，不发任何真实请求。',
    capabilities: [{
      id: capability,
      modes: capability === 'text' || capability === 'image' || capability === 'video' ? undefined : ['default'],
      models: models ?? [{ id: 'fake-model-1', label: 'Fake Model 1', input: ['text'], output: ['audio'] }],
      streaming, async: isAsync, cancel,
    }],
    config: config ?? { schema: { type: 'object', properties: {}, additionalProperties: false } },
    secrets,
    access: {
      callers: kind === 'model' ? ['main'] : ['work'], network, readsLocalFiles, uploadsUserMedia: false, externalSend: false,
      guards: guards ?? ['life', 'profile', 'selfWork', 'intent'],
    },
    health: { checks: checks ?? [{ id: 'fixture', kind: 'service', target: 'fake-service', hint: '假服务仅供测试' }], cacheTtlMs: 0 },
    cost: billable
      ? { billable: true, unit: unit ?? 'image', currency: 'CNY', pricing: pricing ?? [], estimate: 'upper_bound', unknownPrice: 'deny' }
      : { billable: false, unit: 'request', estimate: 'exact_or_upper_bound', unknownPrice: 'deny' },
    tests: { offline: OFFLINE, liveChecklist: [] },
    source: { license: 'MIT', licenseNote: '仅测试夹具', verifiedAt: '2026-12-19', evidence: [] },
  };
  if (m.capabilities[0].modes === undefined) delete m.capabilities[0].modes;
  return deepMerge(m, overrides);
}

export const MEDIA_REF = Object.freeze({ mediaId: 'med_fake000001', kind: 'audio', mime: 'audio/wav', bytes: 16, sha256: 'a'.repeat(64), path: '/tmp/genzai-fake-fixture.wav' });
export const IMAGE_REF = Object.freeze({ mediaId: 'med_fake000002', kind: 'image', mime: 'image/png', bytes: 16, sha256: 'b'.repeat(64), path: '/tmp/genzai-fake-fixture.png' });

/** 假图片付费适配器（虚构价格 0.2 元/张）。 */
export function paidImageManifest(overrides = {}) {
  return makeManifest({
    id: 'cloud.fake.image', displayName: '假云端生图（fixture）', origin: 'cloud', capability: 'image', models: [{ id: 'fake-image-1', label: 'Fake Image 1', input: ['text', 'image'], output: ['image'] }],
    cancel: 'provider', async: true, billable: true, unit: 'image', network: 'cloud',
    pricing: [{ model: 'fake-image-1', unit: 'image', unitPriceMicros: 200000, minChargeMicros: 200000, priceSource: 'fixture://fake-price (虚构价格，仅测试)', pricedAt: '2026-12-19' }],
    secrets: [{ ref: 'FAKE_IMAGE_API_KEY', purpose: 'fixture only', required: true }],
    checks: [{ id: 'cred', kind: 'credentials', target: 'FAKE_IMAGE_API_KEY', hint: '测试用假凭据引用未配置' }],
    access: { callers: ['main'], network: 'cloud', readsLocalFiles: false, uploadsUserMedia: false, externalSend: false, guards: ['life', 'profile', 'selfWork', 'intent'], requiresLease: false },
    overrides,
  });
}

/** 假视频付费适配器（按秒计价 + 分辨率条件；虚构价格）。 */
export function paidVideoManifest(overrides = {}) {
  return makeManifest({
    id: 'dsh.fake.video', displayName: '假视频（fixture）', origin: 'dsh', capability: 'video', cancel: 'none', async: true, billable: true, unit: 'second', network: 'cloud',
    models: [{ id: 'fake-video-1', label: 'Fake Video 1', input: ['text'], output: ['video'], limits: { maxSeconds: 15, maxReferenceImages: 2 } }],
    pricing: [
      { model: 'fake-video-1', when: { resolution: '768P', durationSec: '<=15' }, unit: 'second', unitPriceMicros: 100000, minChargeMicros: 400000, priceSource: 'fixture://fake-video-price (虚构)', pricedAt: '2026-12-19' },
      { model: 'fake-video-1', when: { resolution: '2K' }, unit: 'second', unitPriceMicros: 300000, minChargeMicros: 1000000, priceSource: 'fixture://fake-video-price-2k (虚构)', pricedAt: '2026-12-19' },
    ],
    secrets: [{ ref: 'FAKE_VIDEO_API_KEY', purpose: 'fixture only', required: true }],
    checks: [{ id: 'cred', kind: 'credentials', target: 'FAKE_VIDEO_API_KEY', hint: '测试用假凭据引用未配置' }],
    access: { callers: ['main'], network: 'cloud', readsLocalFiles: false, uploadsUserMedia: true, externalSend: false, guards: ['life', 'profile', 'selfWork', 'intent'] },
    overrides,
  });
}

/** 假文字免费本地适配器。 */
export function freeTextManifest(overrides = {}) {
  return makeManifest({
    id: 'local.fake.text', displayName: '假本地文字（fixture）', origin: 'local', capability: 'text', streaming: true, async: false, cancel: 'local',
    models: [{ id: 'fake-text-1', label: 'Fake Text 1', input: ['text'], output: ['text'], limits: { maxInputChars: 50000, maxTokens: 4096 } }],
    overrides,
  });
}

/** 假免费说话（同步）。 */
export function freeSpeakManifest(overrides = {}) {
  return makeManifest({
    id: 'local.fake.speak', displayName: '假本地说话（fixture）', origin: 'local', capability: 'speak', cancel: 'local', async: false,
    models: [{ id: 'fake-tts-1', label: 'Fake TTS 1', input: ['text'], output: ['audio'], limits: { maxInputChars: 5000 } }],
    overrides,
  });
}

/** 假免费异步说话（可取消/poll）。 */
export function freeAsyncSpeakManifest(overrides = {}) {
  return makeManifest({
    id: 'local.fake.async', displayName: '假本地异步说话（fixture）', origin: 'local', capability: 'speak', cancel: 'local', async: true,
    models: [{ id: 'fake-async-tts-1', label: 'Fake Async TTS 1', input: ['text'], output: ['audio'] }],
    overrides,
  });
}

/**
 * spy 钩子工厂：calls.{health,estimate,execute,poll,cancel,settle} 计数 + calls.secrets[] 记录请求的引用名（不记录值）。
 * 每个行为参数可以是值或函数（(arg)=>result）。
 */
export function makeSpyHooks(options = {}) {
  const calls = { health: 0, estimate: 0, execute: 0, poll: 0, cancel: 0, settle: 0, secrets: [], lastArgs: {} };
  const resolveValue = (v, arg) => (typeof v === 'function' ? v(arg) : v);
  async function health(ctx) {
    calls.health += 1;
    if (options.health === undefined) return undefined; // undefined → 按 manifest.health.checks 探测
    return resolveValue(options.health, { ctx, calls });
  }
  async function estimate(arg) {
    calls.estimate += 1; calls.lastArgs.estimate = arg;
    if (options.estimate === undefined) return { ok: true, quantity: 1, unit: 'request', estimateMicros: 0 };
    return resolveValue(options.estimate, { arg, calls });
  }
  async function execute(ctx) {
    calls.execute += 1; calls.lastArgs.execute = ctx;
    if (options.execute === undefined) {
      return { status: 'succeeded', result: { media: [MEDIA_REF], text: 'fake' } };
    }
    return resolveValue(options.execute, { ctx, calls });
  }
  async function poll(arg) {
    calls.poll += 1; calls.lastArgs.poll = arg;
    return typeof options.poll === 'function' ? options.poll({ arg, calls }) : { status: 'running', progress: { percent: 50, stage: 'rendering' } };
  }
  async function cancel(arg) {
    calls.cancel += 1; calls.lastArgs.cancel = arg;
    if (typeof options.cancel === 'function') return options.cancel({ arg, calls });
    return options.cancel ?? { ok: true, charged: false };
  }
  async function settle(arg) {
    calls.settle += 1; calls.lastArgs.settle = arg;
    if (options.settle === undefined) return undefined;
    return resolveValue(options.settle, { arg, calls });
  }
  return { hooks: { health, estimate, execute, poll, cancel, settle }, calls };
}
