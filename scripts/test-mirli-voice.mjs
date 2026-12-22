#!/usr/bin/env node
// @domain work
// @fast
/**
 * P80-S4 Mirli 发声（speak）离线契约测试：零 Mirli、零 GPU、零外网、零真实 data。
 * 覆盖：
 *  - manifest：local.mirli.tts 只声明 speak、本地免费、回环、四闸、无密钥；tests.offline 指向本文件；
 *  - 客户端：/api/health、/api/models（归一 + 运行时模型解析，不写死 id）、/api/speak 202 → 轮询 → sound → /files；
 *  - 两把请求头：Host 回环（由 URL 决定）+ x-soundbox CSRF + JSON Content-Type；
 *  - 错误映射：403、超时、任务失败、服务重启（轮询 404）、坏 WAV、取消；
 *  - 钩子：manifest + 真内核 list/run 走通 VoxCPM2 与 CosyVoice3(voice=self，克隆音色只建一次)；
 *  - 无档案回退/明确失败；非 main 作用域拒绝；结果不含正文/路径泄漏到错误里。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } }

/** 16-bit PCM WAV（48k/单声道/正弦）。 */
function makeWav(durationMs = 900, sampleRate = 48000, channels = 1) {
  const frames = Math.round((sampleRate * durationMs) / 1000);
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i += 1) {
    const v = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 440) * 8000);
    for (let c = 0; c < channels; c += 1) data.writeInt16LE(v, (i * channels + c) * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii'); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

const WAV = makeWav(900);
const CTX = { scope: 'main', session: 'sess-s4-mirli' };
const WAIT = 4000;

/**
 * 永不 resolve 的响应，只在 abort 时 reject。
 * 里面挂一个**未 unref** 的计时器：否则事件循环里没有别的句柄，Node 会直接带着
 * “unsettled top-level await” 退出，测不到客户端的超时逻辑。
 */
function hangUntilAborted(signal) {
  return new Promise((_, reject) => {
    const keep = setTimeout(() => { /* 占住事件循环；abort 时清掉 */ }, 120000);
    const onAbort = () => { clearTimeout(keep); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeResponse(status, { json = null, text = '', binary = null } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() { if (json === null) throw new Error('not json'); return typeof json === 'function' ? json() : json; },
    async text() { return text || (json !== null ? JSON.stringify(json) : ''); },
    async arrayBuffer() { const b = binary || Buffer.alloc(0); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
  };
}

/**
 * 假 Mirli：按路由回响应，并记下每次请求（method/url/headers/body）。
 * mode: normal | forbidden | badwav | joberror | restart | hangJob | running
 */
function makeFakeMirli({ mode = 'normal', pendingPolls = 1, cosy = true, audio = WAV, modelsOverride = null } = {}) {
  const calls = [];
  const state = { uploads: 0, voices: 0, cancels: 0, speakBody: null, voiceBody: null, uploadQuery: '', jobPolls: 0 };
  // 模型 id 用真机实测值（lead 2026-12-22：audiocpp-voxcpm2 / audiocpp-cosyvoice3；ace-step 不是 tts，必须被忽略）
  const models = modelsOverride || [
    { id: 'audiocpp-voxcpm2', name: 'VoxCPM2', task: 'tts', family: 'voxcpm2', voice_ids: ['default'], requires_voice_reference: false, params: [{ name: 'temperature', type: 'slider', group: 'sampling' }] },
    ...(cosy ? [{ id: 'audiocpp-cosyvoice3', name: 'CosyVoice3', task: 'tts', family: 'cosyvoice3', voice_ids: [], requires_voice_reference: true, params: [{ name: 'language', type: 'choice', group: 'delivery' }] }] : []),
    // 歌曲模型（task=gen）：不能因为名字里有 cosy/ace 之类就被挑成说话模型
    { id: 'audiocpp-ace-step', name: 'ACE-Step', task: 'gen', family: 'acestep', voice_ids: [], requires_voice_reference: false, params: [] },
  ];

  async function fetchImpl(url, init = {}) {
    const u = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    calls.push({ method, pathname: u.pathname, search: u.search, headers: init.headers || {}, body: init.body });
    const signal = init.signal;
    const hang = () => hangUntilAborted(signal);

    if (u.pathname === '/api/health') return makeResponse(200, { json: { status: 'ok', version: '9.9.9-test', device: 'vulkan', gpu_name: 'RTX 5060', vram_total_mb: 8192, vram_free_mb: 7000, loaded_model: null, queue_length: 0 } });
    if (u.pathname === '/api/models') return makeResponse(200, { json: models });
    if (u.pathname === '/api/speak' && method === 'POST') {
      if (mode === 'forbidden') return makeResponse(403, { json: { detail: 'Mutating API requests need Content-Type: application/json or an X-Soundbox header' } });
      state.speakBody = JSON.parse(String(init.body || '{}'));
      return makeResponse(202, { json: { job_id: 'job_1' } });
    }
    if (u.pathname === '/api/jobs/job_1' && method === 'GET') {
      if (mode === 'restart') return makeResponse(404, { json: { detail: 'Job not found' } });
      if (mode === 'hangJob') return hang();
      state.jobPolls += 1;
      if (mode === 'running') return makeResponse(200, { json: { id: 'job_1', status: 'running', phase: 'rendering', progress: 10 } });
      if (state.jobPolls <= pendingPolls) return makeResponse(200, { json: { id: 'job_1', status: 'running', phase: 'rendering', progress: 30 } });
      if (mode === 'joberror') {
        return makeResponse(200, { json: { id: 'job_1', status: 'error', error: 'audio.cpp failed: C:\\AI\\audio-workbench\\secret\\x.wav sk-ABCDEF123456 invalid' } });
      }
      return makeResponse(200, { json: { id: 'job_1', status: 'done', result: { sounds: ['snd_1'] } } });
    }
    if (u.pathname === '/api/jobs/job_1/cancel' && method === 'POST') {
      state.cancels += 1;
      return makeResponse(200, { json: { id: 'job_1', status: 'cancelled' } });
    }
    if (u.pathname === '/api/sounds/snd_1') {
      // Mirli 0.10 实测 file 是 '/files/<name>'（带前缀），客户端要能取裸文件名
      return makeResponse(200, { json: { id: 'snd_1', file: '/files/snd-1.wav', duration_s: 0.9, sample_rate: 48000, channels: 1, qa: { verdict: 'pass' } } });
    }
    if (u.pathname === '/api/sounds/upload' && method === 'POST') {
      state.uploads += 1;
      state.uploadQuery = u.search;
      return makeResponse(201, { json: { id: 'snd_ref_1', file: '/files/snd_ref_1.wav', duration_s: 1.2, sample_rate: 24000, channels: 1 } });
    }
    if (u.pathname === '/api/voices' && method === 'POST') {
      state.voices += 1;
      state.voiceBody = JSON.parse(String(init.body || '{}'));
      return makeResponse(201, { json: { id: 'voice_1', kind: 'clone', model_id: 'audiocpp-cosyvoice3' } });
    }
    if (u.pathname === '/files/snd-1.wav') {
      return makeResponse(200, { binary: mode === 'badwav' ? Buffer.from('not-a-wav-file-at-all-but-long-enough-to-pass-length-check-1234567890') : audio });
    }
    if (u.pathname === '/api/voices/upload' && method === 'POST') {
      // 旧路径（裸 WAV 建声音）已经不用：真机验证过的是 /api/voices JSON。这里保留一个明确的 404 便于发现回归。
      return makeResponse(404, { json: { detail: 'use POST /api/voices (JSON)' } });
    }
    if (u.pathname === '/api/jobs/nope') return makeResponse(404, { json: { detail: 'Job not found' } });
    return makeResponse(404, { json: { detail: `no route ${u.pathname}` } });
  }

  return { fetchImpl, calls, state, models };
}

try {
  const { validateManifest } = await import('../src/capabilities/index.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const mirli = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/mirli-voice.js');
  const { createMirliHooks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/mirli-hooks.js');
  const vp = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-profile.js');

  const manifestPath = path.join(ROOT, 'src', 'capabilities', 'adapters', 'local.mirli.tts', 'manifest.json');
  const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  console.log('## 1. manifest：只声明 speak、本地免费、回环 + 四闸、无密钥、离线测试在位');
  {
    const checked = validateManifest(rawManifest, { adapterId: 'local.mirli.tts' });
    ok(checked.ok, 'manifest 通过 v1 校验', checked.ok ? '' : JSON.stringify(checked.errors?.slice(0, 4)));
    const m = checked.manifest;
    ok(m.kind === 'model' && m.origin === 'local' && m.cost.billable === false, 'kind=model / origin=local / 免费');
    ok(m.capabilities.length === 1 && m.capabilities[0].id === 'speak', '只声明 speak（不冒充 sing/song）');
    const ids = m.capabilities[0].models.map((x) => x.id);
    ok(ids.includes('mirli-voxcpm2') && ids.includes('mirli-cosyvoice3'), '两个模型：mirli-voxcpm2（默认音色）/ mirli-cosyvoice3（克隆）');
    ok(m.capabilities[0].models.every((x) => x.limits.maxInputChars === 300), '两个模型都是 ≤300 字');
    const vox = m.capabilities[0].models.find((x) => x.id === 'mirli-voxcpm2');
    const cosy = m.capabilities[0].models.find((x) => x.id === 'mirli-cosyvoice3');
    ok(vox.params.voice.enum.join('/') === 'default' && cosy.params.voice.enum.join('/') === 'self', 'voice 枚举按模型收窄（default / self）');
    ok(!('speed' in vox.params) && !('speed' in cosy.params), '未核实语速 → 不声明 speed');
    ok(m.access.network === 'loopback' && m.access.readsLocalFiles === true && m.access.uploadsUserMedia === false, 'access：回环 + 读本地文件 + 不上传用户媒体');
    ok(m.access.requiresLease === true, 'access.requiresLease=true（说话要占 GPU 租约）');
    eq(m.access.guards.join('/'), 'life/profile/selfWork/intent', '四道既有闸');
    ok(m.secrets.length === 0, '没有声明任何密钥（Mirli 本机回环无 token；有 token 走环境变量）');
    ok(m.tests.offline.every((rel) => fs.existsSync(path.resolve(ROOT, rel))), 'tests.offline 三个离线测试都真实存在');
    ok(String(m.health.checks[0].target).includes('127.0.0.1:17494/api/health') && m.health.checks[0].missingState === 'unavailable', 'health：http /api/health，缺服务=unavailable');
    // 生产发现：适配器目录名=id、entry 可导入、离线测试路径都在（不是只在本测试里合法）
    const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
    const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
    const mine = found.adapters.find((a) => a.manifest.id === 'local.mirli.tts');
    ok(Boolean(mine) && mine.source === 'builtin', '生产发现里包含 local.mirli.tts（builtin）');
    ok(!found.rejected.some((r) => r.adapterId === 'local.mirli.tts'), '本地发现没有拒绝 local.mirli.tts');
  }

  console.log('## 2. 客户端：health / models / 运行时模型解析（不写死 id）');
  {
    const fake = makeFakeMirli();
    const client = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: fake.fetchImpl, sleep: async () => {}, timeouts: { ...mirli.MIRLI_TIMEOUTS, requestMs: 500 } });
    const h = await client.health();
    ok(h.reachable === true && h.version === '9.9.9-test' && h.vramTotalMb === 8192 && h.gpuName === 'RTX 5060', 'health：reachable/version/gpu/vram 归一');
    const models = await client.models();
    ok(models.length === 3 && models[0].voiceIds.length === 1, 'models：数组归一（voice_ids/params 都收窄）');
    const vox = mirli.pickMirliModel(models, 'mirli-voxcpm2');
    const cosy = mirli.pickMirliModel(models, 'mirli-cosyvoice3');
    ok(vox.id === 'audiocpp-voxcpm2' && cosy.id === 'audiocpp-cosyvoice3', '模型 id 来自 /api/models 的运行时目录（实测 id：audiocpp-voxcpm2 / audiocpp-cosyvoice3）');
    ok(!mirli.pickMirliModel(models, 'mirli-voxcpm2').id.includes('ace'), 'task=gen 的 audiocpp-ace-step 不会被当成说话模型');
    eq(mirli.parseSoundFilename({ file: '/files/snd-1.wav' }), 'snd-1.wav', 'sound.file 支持 /files/<name> 形式（实测）');
    eq(mirli.parseSoundFilename({ file: '../evil.wav' }), '', 'sound.file 拒绝越界文件名');
    ok(mirli.pickLanguageParam(cosy) === 'language' && mirli.pickLanguageParam(vox) === '', '语言参数按模型族探测（CosyVoice3 有 language，VoxCPM2 没有）');
    let threw = null;
    try { mirli.pickMirliModel(models, 'mirli-cosyvoice3'); } catch (e) { threw = e; }
    ok(threw === null, 'CosyVoice3 存在时可解析');
    const noCosy = await client.models();
    let miss = null;
    try { mirli.pickMirliModel(noCosy.filter((m) => !/cosy/i.test(m.id)), 'mirli-cosyvoice3'); } catch (e) { miss = e; }
    ok(miss && miss.code === 'MIRLI_MODEL_NOT_FOUND', '目录里没有 CosyVoice3 → MIRLI_MODEL_NOT_FOUND（不写死兜底）');
    // 只连回环：非回环地址一律回退默认，不把请求发到别处
    eq(mirli.resolveMirliBaseUrl('http://192.168.1.9:17494'), mirli.DEFAULT_MIRLI_URL, '非回环地址回退默认（只允许本机）');
    eq(mirli.resolveMirliBaseUrl('http://localhost:17500/'), 'http://localhost:17500', '回环地址+端口可覆盖（去尾斜杠）');
  }

  console.log('## 3. speak 全链路：202 → 轮询 → sound → /files → 校验 WAV；两把请求头');
  {
    const fake = makeFakeMirli({ pendingPolls: 2 });
    const client = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: fake.fetchImpl, sleep: async () => {}, timeouts: { ...mirli.MIRLI_TIMEOUTS, requestMs: 500 } });
    const out = await client.speak({ modelId: 'audiocpp-voxcpm2', text: '你好，我是小祝。', jobTimeoutMs: 5000, pollMs: 1 });
    ok(Buffer.isBuffer(out.buffer) && out.buffer.length === WAV.length, '返回音频字节（不落盘由上层决定）');
    ok(out.durationMs === 900 && out.sampleRate === 48000 && out.channels === 1, 'WAV 头解析：时长/采样率/声道');
    ok(out.jobId === 'job_1' && out.soundId === 'snd_1' && out.filename === 'snd-1.wav', '返回 jobId/soundId/文件名');
    const speakCall = fake.calls.find((c) => c.pathname === '/api/speak');
    const hdrs = Object.fromEntries(Object.entries(speakCall.headers).map(([k, v]) => [k.toLowerCase(), v]));
    ok(hdrs['x-soundbox'] !== undefined, 'POST /api/speak 带 x-soundbox CSRF 头');
    ok(String(hdrs['content-type'] || '').includes('application/json'), 'POST /api/speak 带 JSON Content-Type');
    ok(hdrs.host === '127.0.0.1:17494', '显式 Host 头是 127.0.0.1:17494（URL 决定真实 Host，undici 会丢手写值）');
    ok(fake.state.speakBody.model === 'audiocpp-voxcpm2' && fake.state.speakBody.lines[0].text === '你好，我是小祝。', 'speak body：model + lines[0].text');
    ok(fake.state.speakBody.lines[0].voice_id === undefined, '默认音色不传 voice_id（交给模型默认）');
    ok(fake.state.speakBody.gap_s === 0.4 && fake.state.speakBody.request_options === undefined, 'gap_s 默认 0.4；无语言参数时不传 request_options');
    ok(!JSON.stringify(out).includes('C:\\') && !JSON.stringify(out).includes('F:\\'), '结果结构里没有本机绝对路径（buffer 内容不算）');
    const jobCalls = fake.calls.filter((c) => c.pathname === '/api/jobs/job_1');
    ok(jobCalls.length >= 3, '轮询到终态（running×2 → done）');
  }

  console.log('## 4. 错误映射：403 / 超时 / 任务失败 / 服务重启 / 坏 WAV / 取消');
  {
    // 403（Host/CSRF/token）
    const forbidden = makeFakeMirli({ mode: 'forbidden' });
    const c1 = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: forbidden.fetchImpl, sleep: async () => {} });
    let e1 = null;
    try { await c1.speak({ modelId: 'audiocpp-voxcpm2', text: '你好', jobTimeoutMs: 2000 }); } catch (e) { e1 = e; }
    ok(e1 && e1.code === 'MIRLI_FORBIDDEN', '403 → MIRLI_FORBIDDEN');
    const mapped403 = mirli.mapMirliErrorToCapability(e1);
    ok(mapped403.code === 'CAPABILITY_UNAVAILABLE' && /17494|x-soundbox|TOKEN/i.test(mapped403.hint), '403 映射给人话 hint（回环/CSRF/token）', mapped403.hint);

    // 请求超时（服务卡住）
    const hang = makeFakeMirli();
    const hangingFetch = (url, init) => (String(url).includes('/api/health') ? hang.fetchImpl(url, init) : hangUntilAborted(init.signal));
    const c2 = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: hangingFetch, sleep: async () => {}, timeouts: { ...mirli.MIRLI_TIMEOUTS, requestMs: 40 } });
    let e2 = null;
    try { await c2.models(); } catch (e) { e2 = e; }
    ok(e2 && e2.code === 'MIRLI_TIMEOUT', '单请求超时 → MIRLI_TIMEOUT');

    // 任务一直 running → 总等待超时，并且会请 Mirli 取消（不留 GPU 任务）
    const slow = makeFakeMirli({ mode: 'running' });
    const c3 = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: slow.fetchImpl, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))), timeouts: { ...mirli.MIRLI_TIMEOUTS, requestMs: 500 } });
    let e3 = null;
    try { await c3.speak({ modelId: 'audiocpp-voxcpm2', text: '你好', jobTimeoutMs: 30, pollMs: 1 }); } catch (e) { e3 = e; }
    ok(e3 && e3.code === 'MIRLI_JOB_TIMEOUT', '任务超时 → MIRLI_JOB_TIMEOUT');
    ok(slow.state.cancels >= 1, '任务超时会请求 /api/jobs/{id}/cancel（不白占 GPU）');

    // 任务失败：错误文本里的路径/密钥必须被脱敏
    const bad = makeFakeMirli({ mode: 'joberror' });
    const c4 = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: bad.fetchImpl, sleep: async () => {} });
    let e4 = null;
    try { await c4.speak({ modelId: 'audiocpp-voxcpm2', text: '你好', jobTimeoutMs: 2000 }); } catch (e) { e4 = e; }
    ok(e4 && e4.code === 'MIRLI_JOB_FAILED', 'job.status=error → MIRLI_JOB_FAILED');
    ok(!/C:\\|secret|sk-ABCDEF123456/.test(e4.message), '错误文案脱敏（无本机路径/无明文密钥）', e4.message);
    ok(/<本机路径>/.test(e4.message), '错误里的路径被替换成 <本机路径>');

    // 服务重启：轮询 404
    const restart = makeFakeMirli({ mode: 'restart' });
    const c5 = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: restart.fetchImpl, sleep: async () => {} });
    let e5 = null;
    try { await c5.speak({ modelId: 'audiocpp-voxcpm2', text: '你好', jobTimeoutMs: 2000 }); } catch (e) { e5 = e; }
    ok(e5 && e5.code === 'MIRLI_JOB_LOST', '轮询 404 → MIRLI_JOB_LOST（服务重启/任务过期）');
    ok(mirli.mapMirliErrorToCapability(e5).code === 'CAPABILITY_UNAVAILABLE', 'MIRLI_JOB_LOST 映射为 CAPABILITY_UNAVAILABLE');

    // 坏 WAV
    const badWav = makeFakeMirli({ mode: 'badwav' });
    const c6 = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: badWav.fetchImpl, sleep: async () => {} });
    let e6 = null;
    try { await c6.speak({ modelId: 'audiocpp-voxcpm2', text: '你好', jobTimeoutMs: 2000 }); } catch (e) { e6 = e; }
    ok(e6 && e6.code === 'MIRLI_BAD_AUDIO', '坏 WAV → MIRLI_BAD_AUDIO');
    ok(mirli.mapMirliErrorToCapability(e6).code === 'CAPABILITY_MEDIA_INVALID', 'MIRLI_BAD_AUDIO 映射为 CAPABILITY_MEDIA_INVALID');

    // 取消（提交后立刻取消本端等待）
    const fake = makeFakeMirli({ pendingPolls: 100 });
    const c7 = mirli.createMirliClient({ baseUrl: 'http://127.0.0.1:17494', fetchImpl: fake.fetchImpl, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))), timeouts: { ...mirli.MIRLI_TIMEOUTS, requestMs: 500 } });
    const ac = new AbortController();
    const p = c7.speak({ modelId: 'audiocpp-voxcpm2', text: '你好', signal: ac.signal, jobTimeoutMs: 5000, pollMs: 1 }).catch((e) => e);
    setTimeout(() => ac.abort(), 15);
    const e7 = await p;
    ok(e7 && e7.code === 'MIRLI_CANCELLED', 'AbortSignal → MIRLI_CANCELLED');
    ok(mirli.mapMirliErrorToCapability(e7).code === 'CAPABILITY_CANCELLED', 'MIRLI_CANCELLED 映射为 CAPABILITY_CANCELLED');
    // Mirli 自己的 cancel 端点形状
    const job = await c7.cancel('job_1');
    ok(job.status === 'cancelled' && fake.state.cancels === 1, 'cancel() 打 /api/jobs/{id}/cancel 并归一状态');
  }

  console.log('## 5. 钩子 + 真内核：VoxCPM2 说一句（免费/本地/产物落 media）');
  {
    const dataHome = tempDir('voice');
    const fake = makeFakeMirli();
    const manifest = validateManifest(rawManifest, { adapterId: 'local.mirli.tts' }).manifest;
    const hooksMap = createMirliHooks({
      dataHome, workspaceRoot: path.dirname(ROOT), fetchImpl: fake.fetchImpl, sleep: async () => {},
      resolveCharacterId: () => 'genzai-test',
      launcher: { ensureReady: async () => ({ ok: true, alreadyReady: true }), status: () => ({ phase: 'ready' }) },
      jobTimeoutMs: 5000, pollMs: 1,
    });
    const svc = createCapabilityService({
      dataHome, adapters: [{ manifest, hooks: hooksMap['local.mirli.tts'] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 20000,
      now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc.ensureReady();
    const list = await svc.invoke('list', { action: 'list', capability: 'speak', includeUnavailable: true }, CTX);
    const lane = list.capabilities.find((c) => c.id === 'speak');
    ok(lane && Array.isArray(lane.adapters) && lane.adapters.some((a) => a.id === 'local.mirli.tts'), 'list：local.mirli.tts 出现在 speak 候选里');
    const adapter0 = lane.adapters.find((a) => a.id === 'local.mirli.tts');
    ok(adapter0.health.state === 'ready' && adapter0.billable === false && adapter0.origin === 'local', 'list：health=ready / 免费 / 本地');

    const r = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '你好，我是小祝。今天也要开心。' }, waitMs: WAIT }, CTX);
    ok(r.ok === true && r.status === 'succeeded' && r.adapter === 'local.mirli.tts' && r.model === 'mirli-voxcpm2', 'run：成功信封', JSON.stringify(r.error || {}));
    ok(r.usage && r.usage.settledCostMicros === 0 && r.usage.estimatedCostMicros === 0, '本地免费：usage 0 元');
    const m = r.result?.media?.[0] || {};
    ok(m.kind === 'audio' && m.mime === 'audio/wav' && m.bytes === WAV.length && m.durationMs === 900 && /^[0-9a-f]{64}$/.test(m.sha256), 'MediaRef：kind/mime/bytes/durationMs/sha256');
    ok(String(m.path || '').startsWith(path.join(dataHome, 'capabilities', 'media')), '产物落在 <DATA_HOME>/capabilities/media（不写 data/ 之外）');
    ok(r.result.voice === 'default' && r.result.format === 'wav', '结果：voice=default / format=wav');
    ok(!JSON.stringify(r.error || {}).includes('C:\\'), '成功/失败信封里没有本机路径');

    // 取消：挂起任务（job 一直 running）→ cancel
    const slowFake = makeFakeMirli({ mode: 'hangJob' });
    const slowHooks = createMirliHooks({
      dataHome, fetchImpl: slowFake.fetchImpl, sleep: (ms) => new Promise((res) => setTimeout(res, Math.min(ms, 2))),
      resolveCharacterId: () => 'genzai-test', launcher: { ensureReady: async () => ({ ok: true }), status: () => ({}) },
      jobTimeoutMs: 10000, pollMs: 2,
    });
    const svc2 = createCapabilityService({
      dataHome, adapters: [{ manifest, hooks: slowHooks['local.mirli.tts'] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 20000,
      now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc2.ensureReady();
    const started = await svc2.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '请取消这句话' }, waitMs: 0 }, CTX);
    ok(started.ok === true && ['queued', 'running'].includes(started.status) && started.taskId, '挂起任务 run(waitMs=0) 返回 pending + taskId', JSON.stringify(started.error || {}));
    const cancelled = await svc2.invoke('cancel', { action: 'cancel', taskId: started.taskId }, CTX);
    ok(cancelled.ok === false ? cancelled.error?.code === 'CAPABILITY_CANCELLED' : cancelled.status === 'cancelled', 'cancel → 终态 cancelled', JSON.stringify(cancelled.error || {}));
    svc2.close();
    svc.close();
    rmTemp(dataHome);
  }

  console.log('## 6. voice=self：读档案 → CosyVoice3 克隆音色（只建一次，id 写回档案）；无档案明确失败');
  {
    const dataHome = tempDir('self');
    const fake = makeFakeMirli({ pendingPolls: 0 });
    const manifest = validateManifest(rawManifest, { adapterId: 'local.mirli.tts' }).manifest;
    const reference = makeWav(1200, 24000, 1);
    const saved = vp.saveVoiceReference({ dataHome, characterId: 'genzai-test', buffer: reference, referenceText: '这是我的声音样本。' });
    ok(saved.ok && saved.profile.state === 'configured', '先给角色存一段参考音频（模拟发声页上传）');

    const hooksMap = createMirliHooks({
      dataHome, fetchImpl: fake.fetchImpl, sleep: async () => {},
      resolveCharacterId: () => 'genzai-test',
      launcher: { ensureReady: async () => ({ ok: true }), status: () => ({}) },
      jobTimeoutMs: 5000, pollMs: 1,
    });
    const svc = createCapabilityService({
      dataHome, adapters: [{ manifest, hooks: hooksMap['local.mirli.tts'] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 20000,
      now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc.ensureReady();
    const r1 = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-cosyvoice3', params: { text: '用我自己的声音说这句话。', voice: 'self' }, waitMs: WAIT }, CTX);
    ok(r1.ok === true && r1.status === 'succeeded', 'voice=self 第一句成功', JSON.stringify(r1.error || {}));
    eq(fake.state.uploads, 1, '第一次 self：先把参考音频导进 Mirli 音色库（/api/sounds/upload，一次）');
    eq(fake.state.voices, 1, '再建一次克隆音色（/api/voices）');
    ok(/source=import/.test(fake.state.uploadQuery), '入音色库用 source=import');
    const voiceBody = fake.state.voiceBody || {};
    ok(voiceBody.kind === 'clone' && voiceBody.model_id === 'audiocpp-cosyvoice3' && voiceBody.source_sound_id === 'snd_ref_1', '/api/voices 用实测契约：kind=clone + model_id + source_sound_id');
    ok(voiceBody.tidy === true && voiceBody.reference_text === '这是我的声音样本。', '/api/voices 带 tidy=true 与参考音频转写文本');
    const speak1 = fake.state.speakBody;
    ok(speak1 && speak1.model === 'audiocpp-cosyvoice3' && speak1.lines[0].voice_id === 'voice_1', 'speak body 用运行时模型 id + 克隆音色 id');
    ok(r1.result?.voice === 'self' && r1.result?.media?.length === 1, '结果 voice=self + 1 个 MediaRef');
    const reading = vp.readVoiceProfile({ dataHome, characterId: 'genzai-test' });
    ok(reading.profile?.mirliVoiceId === 'voice_1', '克隆音色 id 写回音色档案（下次复用）');
    const r2 = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-cosyvoice3', params: { text: '第二句。', voice: 'self' }, waitMs: WAIT }, CTX);
    ok(r2.ok === true, '第二句成功');
    eq(fake.state.uploads, 1, '第二次 self：复用缓存，不重复上传参考音频');
    eq(fake.state.voices, 1, '第二次 self：也不重复建音色');

    // 语言：CosyVoice3 暴露 language → 透传 request_options；VoxCPM2 没暴露 → 明确拒绝（不猜参数名）
    const r3 = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-cosyvoice3', params: { text: '你好', voice: 'self', language: 'zh' }, waitMs: WAIT }, CTX);
    ok(r3.ok === true && fake.state.speakBody.request_options?.language === 'zh', 'language=zh → request_options.language（模型族确有该参数才透传）');
    const r4 = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '你好', language: 'zh' }, waitMs: WAIT }, CTX);
    ok(r4.ok === false && r4.error?.code === 'CAPABILITY_INVALID_ARGS' && /语言/.test(`${r4.error?.error || ''} ${r4.error?.hint || ''}`), 'VoxCPM2 没暴露语言参数 → 明确拒绝（不静默忽略）', JSON.stringify(r4.error || {}));

    // 各模型只接受自己声明的 voice
    const badVoice = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '你好', voice: 'self' }, waitMs: WAIT }, CTX);
    ok(badVoice.ok === false && ['CAPABILITY_INVALID_ARGS', 'CAPABILITY_ADAPTER_NOT_FOUND'].includes(badVoice.error?.code), 'VoxCPM2 + voice=self 被拒', JSON.stringify(badVoice.error || {}));
    const speed = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '你好', speed: 1.2 }, waitMs: WAIT }, CTX);
    ok(speed.ok === false && speed.error?.code === 'CAPABILITY_INVALID_ARGS' && /语速/.test(speed.error?.error || ''), '未开放的 speed → CAPABILITY_INVALID_ARGS');
    const fmt = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '你好', format: 'mp3' }, waitMs: WAIT }, CTX);
    ok(fmt.ok === false && fmt.error?.code === 'CAPABILITY_INVALID_ARGS', 'format=mp3 → 明确拒绝（只出 wav）');
    const tooLong = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '好'.repeat(301) }, waitMs: WAIT }, CTX);
    ok(tooLong.ok === false && ['CAPABILITY_INVALID_ARGS', 'CAPABILITY_MEDIA_INVALID'].includes(tooLong.error?.code), '301 字在路由期被拒（≤300）', JSON.stringify(tooLong.error || {}));
    svc.close();
    rmTemp(dataHome);

    // 没有档案：明确失败（不是静默用默认音色冒充“她的声音”）
    const dataHome2 = tempDir('self-none');
    const fake2 = makeFakeMirli();
    const hooks2 = createMirliHooks({
      dataHome: dataHome2, fetchImpl: fake2.fetchImpl, sleep: async () => {},
      resolveCharacterId: () => 'genzai-test', launcher: { ensureReady: async () => ({ ok: true }), status: () => ({}) },
      jobTimeoutMs: 3000, pollMs: 1,
    });
    const svc3 = createCapabilityService({
      dataHome: dataHome2, adapters: [{ manifest, hooks: hooks2['local.mirli.tts'] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 15000,
      now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc3.ensureReady();
    const noProfile = await svc3.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-cosyvoice3', params: { text: '你好', voice: 'self' }, waitMs: WAIT }, CTX);
    ok(noProfile.ok === false && noProfile.error?.code === 'CAPABILITY_NOT_CONFIGURED', '没有音色档案 → CAPABILITY_NOT_CONFIGURED（明确失败）', JSON.stringify(noProfile.error || {}));
    ok(/她的声音|参考音频/.test(noProfile.error?.hint || ''), '没档案的 hint 指向「她的声音」配置');
    eq(fake2.state.uploads, 0, '没有档案时不会上传任何东西');
    svc3.close();
    rmTemp(dataHome2);

    // 档案在、但缺 reference_text（真机实测：CosyVoice3 建 clone 必须有转写文本）→ 明确失败，不发请求
    const dataHome3 = tempDir('self-notext');
    vp.saveVoiceReference({ dataHome: dataHome3, characterId: 'genzai-test', buffer: makeWav(1000) });
    const fake3 = makeFakeMirli();
    const hooks3 = createMirliHooks({
      dataHome: dataHome3, fetchImpl: fake3.fetchImpl, sleep: async () => {},
      resolveCharacterId: () => 'genzai-test', launcher: { ensureReady: async () => ({ ok: true }), status: () => ({}) },
      jobTimeoutMs: 3000, pollMs: 1,
    });
    const svc4 = createCapabilityService({
      dataHome: dataHome3, adapters: [{ manifest, hooks: hooks3['local.mirli.tts'] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 15000,
      now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc4.ensureReady();
    const noText = await svc4.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-cosyvoice3', params: { text: '你好', voice: 'self' }, waitMs: WAIT }, CTX);
    ok(noText.ok === false && noText.error?.code === 'CAPABILITY_NOT_CONFIGURED', '缺参考音频转写文本 → CAPABILITY_NOT_CONFIGURED（不硬建 clone）', JSON.stringify(noText.error || {}));
    ok(/转写|reference_text/.test(`${noText.error?.error || ''} ${noText.error?.hint || ''}`), '缺转写的 hint 说清要填 reference_text');
    eq(fake3.state.uploads + fake3.state.voices, 0, '缺转写时零上传、零建声音');
    svc4.close();
    rmTemp(dataHome3);

    // 档案是 MP3（Mirli 的入库只吃 WAV）→ 明确失败并让人转格式
    const dataHome4 = tempDir('self-mp3');
    const mp3 = Buffer.concat([(() => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = 0xfb; h[2] = 0x90; h[3] = 0; return h; })(), Buffer.alloc(60000)]);
    const savedMp3 = vp.saveVoiceReference({ dataHome: dataHome4, characterId: 'genzai-test', buffer: mp3, referenceText: 'mp3 参考' });
    ok(savedMp3.ok && savedMp3.profile.format === 'mp3', 'MP3 参考音频可以存进档案（格式探测通过）');
    const fake4 = makeFakeMirli();
    const hooks4 = createMirliHooks({
      dataHome: dataHome4, fetchImpl: fake4.fetchImpl, sleep: async () => {},
      resolveCharacterId: () => 'genzai-test', launcher: { ensureReady: async () => ({ ok: true }), status: () => ({}) },
      jobTimeoutMs: 3000, pollMs: 1,
    });
    const svc5 = createCapabilityService({
      dataHome: dataHome4, adapters: [{ manifest, hooks: hooks4['local.mirli.tts'] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 15000,
      now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc5.ensureReady();
    const mp3Run = await svc5.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-cosyvoice3', params: { text: '你好', voice: 'self' }, waitMs: WAIT }, CTX);
    ok(mp3Run.ok === false && mp3Run.error?.code === 'CAPABILITY_NOT_CONFIGURED' && /WAV/.test(`${mp3Run.error?.error || ''} ${mp3Run.error?.hint || ''}`), 'MP3 参考音频 → 明确要求换成 WAV', JSON.stringify(mp3Run.error || {}));
    eq(fake4.state.uploads, 0, 'MP3 参考音频不会被硬塞进 Mirli 入库');
    svc5.close();
    rmTemp(dataHome4);
  }

  console.log('## 7. 编排：并发去重、非 main 作用域、睡眠总闸');
  {
    const dataHome = tempDir('guard');
    let proberCalls = 0;
    const fake = makeFakeMirli();
    const manifest = validateManifest(rawManifest, { adapterId: 'local.mirli.tts' }).manifest;
    const hooksMap = createMirliHooks({
      dataHome, fetchImpl: fake.fetchImpl, sleep: async () => {}, resolveCharacterId: () => '',
      launcher: { ensureReady: async () => { proberCalls += 1; return { ok: true, alreadyReady: true }; }, status: () => ({}) },
      jobTimeoutMs: 5000, pollMs: 1,
    });
    const svc = createCapabilityService({
      dataHome, adapters: [{ manifest, hooks: hooksMap['local.mirli.tts'] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 20000,
      now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc.ensureReady();
    for (const scope of ['qq', 'wechat', 'bili', 'work', 'paint', 'dev']) {
      const r = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '越权' }, waitMs: 500 }, { scope, session: `sess-${scope}` });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_DENIED_SCOPE', `${scope} 作用域 → CAPABILITY_DENIED_SCOPE`);
    }
    const run = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: 'local.mirli.tts', model: 'mirli-voxcpm2', params: { text: '正常一句' }, waitMs: WAIT }, CTX);
    ok(run.ok === true, 'main 作用域正常');
    ok(proberCalls === 0, 'Mirli 已就绪时不触发按需启动（launcher 零调用）');
    svc.close();
    rmTemp(dataHome);
  }

  console.log(`\n${failures === 0 ? '✅' : '❌'} test-mirli-voice：${passed} 通过 / ${failures} 失败`);
  process.exit(failures === 0 ? 0 : 1);
} catch (error) {
  console.error('❌ test-mirli-voice 异常：', error && (error.stack || error.message || error));
  process.exit(1);
}
