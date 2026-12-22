#!/usr/bin/env node
// @domain work
// @fast
/**
 * P80-S3 Tela H3 适配器离线契约测试（零真实 Tela/GPU/网络）：
 *  - manifest v1 合规：kind=model / origin=local / video t2v+i2v+flf2v / 免费 request / requiresLease / 四道闸 / 6 个文件检查；
 *  - 路径与环境：TELA_MODELS、COMFYUI_MODELS=off、TELA_CACHE、TELA_SPILL_DIR、临时 TELA_OUTPUT_DIR；直接 spawn exe（不拼 PowerShell）；
 *  - 参数：默认 640x384 / 39 帧 / --audio generate / --vram-budget 8gb / --spark on / --preview off；32 对齐、1–8 秒换 17n+5 帧；
 *  - 成功：ffprobe 校验 → 产物复制进 <DATA_HOME>/capabilities/media + 统一 MediaRef（source=local.tela.h3）；临时目录清理；
 *  - 取消：abort → 结束自有进程树（只按本次 pid）、清临时目录；超时同理；
 *  - 坏输出/坏 mp4/空文件/退出码/OOM/找不到权重 → 统一 TELA_* 错误码；stderr 脱敏（不含用户目录/密钥）；
 *  - doctor --json：带 TELA_MODELS+COMFYUI_MODELS=off、混进度行也能解析、失败不抛；健康三态；
 *  - hooks：health/estimate/execute/poll/cancel/settle；经真实内核跑 t2v/i2v/flf2v（规范名 durationSec/resolution/generateAudio）；
 *  - 全离线：替换 fetch 计数器，断言 0 次网络调用。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function eq(a, b, label) { ok(a === b, label, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-tela-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }
const tempDirs = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CTX = { scope: 'main', session: 'sess-p80-tela', origin: 'owner' };
const ADAPTER = 'local.tela.h3';

function fixture(tag) {
  const root = tempDir(tag); tempDirs.push(root);
  const exe = path.join(root, 'bin', 'tela.exe');
  const models = path.join(root, 'models');
  const cache = path.join(root, 'cache');
  const spill = path.join(cache, 'spill');
  const dataHome = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'ws');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, 'fake-tela-exe');
  for (const rel of ['diffusion_models\\minimax_h3_fl2va_pruned_int8_convrot.safetensors', 'text_encoders\\qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'vae\\minimax_h3_video_vae_int8_convrot.safetensors', 'vae\\minimax_h3_audio_vae_fp32.safetensors', 'loras\\minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors']) {
    const file = path.join(models, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'w');
  }
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(spill, { recursive: true });
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  return {
    root, exe, models, cache, spill, dataHome, workspaceRoot,
    paths: { exe, modelsDir: models, cacheDir: cache, spillDir: spill, ffprobe: path.join(root, 'ffprobe.exe') },
  };
}

function fakeSpawn(behavior = 'success') {
  const state = { calls: 0, exe: '', args: null, env: null, cwd: null, children: [], killed: [] };
  const spawnImpl = (exe, args, options = {}) => {
    state.calls += 1;
    state.exe = exe;
    state.args = args;
    state.env = options.env;
    state.cwd = options.cwd;
    const child = new EventEmitter();
    child.pid = 41000 + state.calls;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    state.children.push(child);
    const outIndex = Array.isArray(args) ? args.indexOf('-o') : -1;
    const outPath = outIndex >= 0 ? args[outIndex + 1] : '';
    if (behavior === 'hang') return child;
    setTimeout(() => {
      if (behavior === 'success' || behavior === 'badProbe') {
        fs.writeFileSync(outPath, Buffer.alloc(4096, 1));
        child.stdout.emit('data', Buffer.from('ready 12s\nsampling 50%\ndecoding\n'));
        child.stderr.emit('data', Buffer.from('progress 50%\n'));
        child.emit('exit', 0, null);
      } else if (behavior === 'noFile') {
        child.emit('exit', 0, null);
      } else if (behavior === 'emptyFile') {
        fs.writeFileSync(outPath, Buffer.alloc(10, 1));
        child.emit('exit', 0, null);
      } else if (behavior === 'oom') {
        child.stderr.emit('data', Buffer.from('CUDA out of memory: tried to allocate 512MB at C:\\Users\\alice\\tela\n'));
        child.emit('exit', 1, null);
      } else if (behavior === 'fail') {
        child.stderr.emit('data', Buffer.from('internal error token=sekret12345 at C:\\Users\\alice\\x\n'));
        child.emit('exit', 2, null);
      }
    }, 5);
    return child;
  };
  return { spawnImpl, state };
}

const probeOk = async () => ({ ok: true, width: 640, height: 384, durationMs: 1625, hasAudio: true, audioCodec: 'aac', videoCodec: 'h264', fps: 24 });
const probeBad = async () => ({ ok: false, code: 'TELA_BAD_MEDIA', error: '没有视频轨' });

function mediaRef(kind = 'video') {
  return {
    mediaId: `med_${Math.random().toString(16).slice(2, 12)}`, kind, mime: 'video/mp4', bytes: 4096,
    width: 640, height: 384, durationMs: 1625, path: 'C:\\fake\\tela.mp4',
    provenance: { adapter: ADAPTER, model: 'tela-h3-fl2va', taskId: 'cap_test' },
  };
}

try {
  const { validateManifest } = await import('../src/capabilities/index.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { readMediaIndex } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-media.js');
  const tela = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/tela-local.js');
  const hooksMod = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/tela-hooks.js');

  const manifestFile = path.join(ROOT, 'src', 'capabilities', 'adapters', ADAPTER, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));

  console.log('## 1. manifest / 生产发现');
  const validation = validateManifest(manifest, { adapterId: ADAPTER });
  ok(validation.ok === true, 'local.tela.h3 manifest 通过 v1 校验', JSON.stringify(validation.errors || []));
  eq(manifest.kind, 'model', 'kind=model');
  eq(manifest.origin, 'local', 'origin=local');
  eq(manifest.cost.billable, false, '免费（billable=false）');
  eq(manifest.cost.unit, 'request', 'cost.unit=request');
  eq(manifest.cost.estimate, 'exact_or_upper_bound', 'cost.estimate=exact_or_upper_bound');
  const cap = manifest.capabilities.find((item) => item.id === 'video');
  ok(Boolean(cap), '声明 video 能力');
  eq(cap.modes.join(','), 't2v,i2v,flf2v', 'modes=t2v/i2v/flf2v');
  eq(cap.models[0].id, 'tela-h3-fl2va', '模型 tela-h3-fl2va');
  eq(cap.async, true, 'async=true'); eq(cap.cancel, 'local', 'cancel=local');
  eq(manifest.access.network, 'none', 'network=none');
  eq(manifest.access.readsLocalFiles, true, 'readsLocalFiles=true');
  eq(manifest.access.requiresLease, true, 'requiresLease=true');
  eq(manifest.access.externalSend, false, 'externalSend=false');
  eq(manifest.access.callers.join(','), 'main', 'callers=main');
  eq(JSON.stringify(manifest.access.guards), JSON.stringify(['life', 'profile', 'selfWork', 'intent']), '四道闸齐全');
  eq(manifest.health.checks.length, 6, 'health 6 个文件检查（exe + 5 权重）');
  const discovered = await discoverBuiltinAdapters({ repoRoot: ROOT });
  ok(discovered.adapters.some((item) => item.manifest.id === ADAPTER), '生产发现包含 local.tela.h3');
  ok(!discovered.rejected.some((item) => item.adapterId === ADAPTER), 'local.tela.h3 未被拒', JSON.stringify(discovered.rejected).slice(0, 300));

  console.log('## 2. 路径 / 环境 / 参数构造（纯函数）');
  {
    const f = fixture('paths');
    const resolved = tela.resolveTelaPaths({ env: { TELA_MODELS: f.models, TELA_CACHE: f.cache }, exe: f.exe });
    eq(resolved.exe, path.resolve(f.exe), 'exe 解析');
    eq(resolved.modelsDir, path.resolve(f.models), 'TELA_MODELS 环境变量生效');
    eq(resolved.spillDir, path.resolve(f.spill), 'spill 默认从 cache 派生');
    const env = tela.buildTelaEnv({ baseEnv: { PATH: 'x' }, paths: resolved, outputDir: f.root });
    eq(env.TELA_MODELS, path.resolve(f.models), 'env TELA_MODELS');
    eq(env.COMFYUI_MODELS, 'off', 'env COMFYUI_MODELS=off');
    eq(env.TELA_CACHE, path.resolve(f.cache), 'env TELA_CACHE');
    eq(env.TELA_SPILL_DIR, path.resolve(f.spill), 'env TELA_SPILL_DIR');
    eq(env.TELA_OUTPUT_DIR, f.root, 'env TELA_OUTPUT_DIR');
    eq(tela.checkTelaFiles(resolved).ok, true, 'exe+5 权重齐全');
    const missing = fixture('missing');
    fs.rmSync(path.join(missing.models, 'vae\\minimax_h3_audio_vae_fp32.safetensors'));
    eq(tela.checkTelaFiles(tela.resolveTelaPaths({ exe: missing.exe, modelsDir: missing.models })).ok, false, '缺权重 → check 失败');
    eq(tela.normalizeTelaSize('640x384').size, '640x384', 'size 640x384');
    eq(tela.framesForSeconds(8), 192, '8 秒 = 192 帧（17n+5）');
    eq(tela.framesForSeconds(1), 22, '1 秒 ≈ 22 帧');
    eq(tela.normalizeTelaSeconds(undefined).frames, 39, '省略 seconds = 39 帧');
    const args = tela.buildRenderArgs({ prompt: 'whale', outputPath: 'C:\\tmp\\o.mp4', seed: 7 });
    const joined = args.join(' ');
    for (const needle of ['render', '--checkpoint minimax_h3_fl2va_pruned_int8_convrot.safetensors', '--quant dit=int8', '--quant vae-video-dec=int8', '--lora minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors:1.0', '--sampler euler', '--cfg 1.0', '--shift 6/3', '--size 640x384', '--frames 39', '--audio generate', '--vram-budget 8gb', '--spark on', '--preview off', '--seed 7', '--prompt whale', '-o C:\\tmp\\o.mp4']) {
      ok(joined.includes(needle), `参数含 ${needle}`);
    }
    ok(!/powershell|pwsh|cmd\.exe|\/c /i.test(args[0]), '首参是 render，不拼 PowerShell');
    ok(tela.buildRenderArgs({ prompt: 'x', outputPath: 'o.mp4', firstFrame: 'a.png', lastFrame: 'b.png', windowFrames: 64, negative: 'blur' }).join(' ').includes('--first-frame a.png'), 'i2v/flf2v 首帧参数');
  }

  console.log('## 3. 成功路径：spawn 直调 exe + 环境 + ffprobe + MediaRef + 临时目录清理');
  {
    const f = fixture('ok');
    const { spawnImpl, state } = fakeSpawn('success');
    const fetchCalls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (...args) => { fetchCalls.push(args); throw new Error('不允许网络'); };
    try {
      const result = await tela.runTelaRender({
        prompt: '一只水彩鲸鱼在蓝色海洋里缓慢游动', negative: '模糊', size: '640x384', seconds: 2, seed: 11,
        dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, taskId: 'cap_tela_test_0001',
        paths: f.paths, spawnImpl, probeVideo: probeOk, killTree: async () => true,
      });
      eq(state.calls, 1, '只 spawn 一次');
      eq(path.resolve(state.exe), path.resolve(f.exe), '直接 spawn tela.exe（不是 shell）');
      ok(Array.isArray(state.args) && state.args[0] === 'render', '参数数组以 render 开头');
      eq(state.env.COMFYUI_MODELS, 'off', '子进程 env 带 COMFYUI_MODELS=off');
      eq(state.env.TELA_MODELS, path.resolve(f.models), '子进程 env 带 TELA_MODELS');
      const outPath = state.args[state.args.indexOf('-o') + 1];
      eq(path.resolve(state.env.TELA_OUTPUT_DIR), path.dirname(outPath), 'TELA_OUTPUT_DIR 指向本次临时目录');
      ok(path.basename(path.dirname(outPath)).startsWith('genzai-tela-'), '临时目录是 genzai-*');
      eq(result.ok, true, 'runTelaRender 成功');
      eq(result.width, 640, '宽度来自 ffprobe'); eq(result.height, 384, '高度来自 ffprobe');
      eq(result.audio, true, 'ffprobe 判定有音轨');
      eq(result.frames, 56, '2 秒 → 56 帧（17n+5）');
      ok(result.mediaRef && result.mediaRef.mediaId.startsWith('med_'), '返回统一 MediaRef');
      const index = readMediaIndex(f.dataHome);
      const stored = index.items[result.mediaRef.mediaId];
      ok(Boolean(stored), 'MediaRef 登记进 index.json');
      if (stored) {
        eq(stored.source, ADAPTER, '索引 source=local.tela.h3');
        eq(stored.originTaskId, 'cap_tela_test_0001', '索引 originTaskId=任务号');
        eq(stored.provenance.adapter, ADAPTER, 'provenance.adapter');
        eq(stored.provenance.model, 'tela-h3-fl2va', 'provenance.model');
        ok(fs.existsSync(stored.path), '产物文件真实存在');
      }
      ok(!fs.existsSync(path.dirname(outPath)), '临时目录已清理');
      eq(fetchCalls.length, 0, '零网络调用（fetch 未被调用）');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  console.log('## 4. 取消 = 结束自有进程树（只按本次 pid）');
  {
    const f = fixture('cancel');
    const { spawnImpl, state } = fakeSpawn('hang');
    const killed = [];
    const controller = new AbortController();
    const promise = tela.runTelaRender({
      prompt: '取消测试', dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, taskId: 'cap_tela_cancel_01',
      paths: f.paths, spawnImpl, probeVideo: probeOk, killTree: async (pid) => { killed.push(pid); return true; },
      signal: controller.signal, timeoutMs: 60000,
    });
    await sleep(25);
    controller.abort();
    let error = null;
    try { await promise; } catch (e) { error = e; }
    eq(error?.code, 'TELA_CANCELLED', 'abort → TELA_CANCELLED');
    eq(killed.length, 1, 'killTree 被调用一次');
    eq(killed[0], state.children[0].pid, '只杀本次 spawn 的 pid（不按名字杀）');
    const outPath = state.args[state.args.indexOf('-o') + 1];
    ok(!fs.existsSync(path.dirname(outPath)), '取消后临时目录已清理');
  }

  console.log('## 5. 超时 = 结束进程树 + TELA_TIMEOUT');
  {
    const f = fixture('timeout');
    const { spawnImpl, state } = fakeSpawn('hang');
    const killed = [];
    let error = null;
    try {
      await tela.runTelaRender({
        prompt: '超时测试', dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, taskId: 'cap_tela_timeout_01',
        paths: f.paths, spawnImpl, probeVideo: probeOk, killTree: async (pid) => { killed.push(pid); return true; },
        timeoutMs: 1000,
      });
    } catch (e) { error = e; }
    eq(error?.code, 'TELA_TIMEOUT', '超时 → TELA_TIMEOUT');
    eq(killed.length, 1, '超时结束自有进程树');
    eq(killed[0], state.children[0].pid, 'pid 是本次 spawn 的');
  }

  console.log('## 6. 坏输出 / 退出码 / OOM / 未配置 / 参数越界 + 脱敏');
  {
    const cases = [
      ['noFile', 'TELA_BAD_OUTPUT', '成功但没有 mp4'],
      ['emptyFile', 'TELA_BAD_OUTPUT', 'mp4 过小'],
      ['oom', 'TELA_OOM', '显存不足'],
      ['fail', 'TELA_UNAVAILABLE', '未知退出码'],
    ];
    for (const [behavior, code, label] of cases) {
      const f = fixture(`fail-${behavior}`);
      const { spawnImpl } = fakeSpawn(behavior);
      let error = null;
      try {
        await tela.runTelaRender({
          prompt: '失败用例', dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, taskId: 'cap_tela_fail_01',
          paths: f.paths, spawnImpl, probeVideo: probeOk, killTree: async () => true,
        });
      } catch (e) { error = e; }
      eq(error?.code, code, `${label} → ${code}`);
      const details = JSON.stringify(error?.details || {});
      ok(!details.includes('alice'), `${label}：stderr 已脱敏（无用户目录）`, details.slice(0, 120));
      ok(!details.includes('sekret12345'), `${label}：stderr 已脱敏（无 token）`, details.slice(0, 120));
    }
    {
      const f = fixture('badprobe');
      const { spawnImpl } = fakeSpawn('badProbe');
      let error = null;
      try {
        await tela.runTelaRender({ prompt: '坏 mp4', dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, taskId: 'cap_tela_bad_01', paths: f.paths, spawnImpl, probeVideo: probeBad, killTree: async () => true });
      } catch (e) { error = e; }
      eq(error?.code, 'TELA_BAD_OUTPUT', 'ffprobe 不过 → TELA_BAD_OUTPUT');
    }
    {
      const f = fixture('notconfig');
      const broken = { ...f.paths, exe: path.join(f.root, 'missing-tela.exe') };
      let error = null;
      try { await tela.runTelaRender({ prompt: '未配置', dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, paths: broken, spawnImpl: fakeSpawn('success').spawnImpl }); } catch (e) { error = e; }
      eq(error?.code, 'TELA_NOT_CONFIGURED', '缺 exe → TELA_NOT_CONFIGURED');
    }
    {
      const f = fixture('args');
      const expectInvalid = async (options, label) => {
        let error = null;
        try { await tela.runTelaRender({ prompt: 'x', dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, paths: f.paths, spawnImpl: fakeSpawn('success').spawnImpl, probeVideo: probeOk, killTree: async () => true, ...options }); } catch (e) { error = e; }
        eq(error?.code, 'TELA_INVALID_ARGS', label);
      };
      await expectInvalid({ size: '650x384' }, '尺寸非 32 对齐 → TELA_INVALID_ARGS');
      await expectInvalid({ seconds: 9 }, '秒数 9 → TELA_INVALID_ARGS');
      await expectInvalid({ audio: 'loud' }, 'audio 非法 → TELA_INVALID_ARGS');
      await expectInvalid({ prompt: '   ' }, '空提示词 → TELA_INVALID_ARGS');
    }
  }

  console.log('## 7. doctor --json / 健康三态（只读、失败不抛）');
  {
    const f = fixture('doctor');
    eq(tela.parseTelaDoctorJson('loading...\n{"ok":true,"gpu":{"name":"RTX"}}\n')?.ok, true, '混进度行也能解析 doctor JSON');
    const { spawnImpl, state } = fakeSpawn('doctor');
    // doctor 走单独分支：用假 spawn 返回 JSON。
    const doctorSpawn = (exe, args, options) => {
      const child = new EventEmitter();
      child.pid = 50001; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
      state.doctorArgs = args; state.doctorEnv = options?.env;
      setTimeout(() => { child.stdout.emit('data', Buffer.from('checking...\n{"ok":true,"gpu":{"name":"RTX 5060","vram_total_mb":8123,"vram_free_mb":7043}}\n')); child.emit('exit', 0, null); }, 5);
      return child;
    };
    const doctor = await tela.runTelaDoctor({ paths: f.paths, env: { PATH: 'x' }, spawnImpl: doctorSpawn });
    eq(doctor.ok, true, 'doctor ok=true');
    eq(state.doctorArgs.join(' '), 'doctor --json', 'doctor 参数');
    eq(state.doctorEnv.COMFYUI_MODELS, 'off', 'doctor env 带 COMFYUI_MODELS=off');
    eq(state.doctorEnv.TELA_MODELS, path.resolve(f.models), 'doctor env 带 TELA_MODELS');
    const ready = await tela.probeTelaHealth({ paths: f.paths, doctorImpl: async () => ({ ok: true, doctor: { ok: true, gpu: { name: 'RTX 5060', vram_free_mb: 7043 } } }) });
    eq(ready.state, 'ready', '文件齐+doctor ok → ready');
    const unavailable = await tela.probeTelaHealth({ paths: f.paths, doctorImpl: async () => ({ ok: false, code: 'TELA_UNAVAILABLE', error: 'vram busy' }) });
    eq(unavailable.state, 'unavailable', 'doctor 失败 → unavailable');
    const missing = fixture('health-missing');
    fs.rmSync(path.join(missing.models, 'loras\\minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors'));
    const unconfigured = await tela.probeTelaHealth({ paths: { ...missing.paths }, doctorImpl: async () => { throw new Error('should not run'); } });
    eq(unconfigured.state, 'unconfigured', '缺权重 → unconfigured（不跑 doctor）');
    const throwing = await tela.probeTelaHealth({ paths: f.paths, doctorImpl: async () => { throw new Error('boom'); } });
    eq(throwing.state, 'unavailable', 'doctor 抛错 → unavailable（不向外抛）');
    void spawnImpl;
  }

  console.log('## 8. hooks：health/estimate/execute/poll/cancel/settle');
  {
    const manifestForHooks = manifest;
    const f = fixture('hooks');
    const calls = [];
    const fakeEngine = {
      async health() { return { state: 'ready', reasons: [], gpu: { name: 'RTX', vramFreeMb: 7043 } }; },
      async generate(opts) {
        calls.push(opts);
        return { mediaRef: mediaRef(), path: 'C:\\fake\\tela.mp4', model: 'tela-h3-fl2va', seed: 7, width: 640, height: 384, durationMs: 1625, audio: true, frames: 39, requestedSeconds: 0, ms: 5 };
      },
    };
    const hooks = hooksMod.createTelaHooks({ dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, engine: fakeEngine, paths: f.paths, pollThrottleMs: 1 });
    const hook = hooks[ADAPTER];
    ok(Boolean(hook), 'hooks 以适配器 id 为键');
    for (const name of ['health', 'estimate', 'execute', 'poll', 'cancel', 'settle']) ok(typeof hook[name] === 'function', `hooks.${name} 存在`);
    const health = await hook.health();
    eq(health.state, 'ready', 'health ready');
    const estimate = await hook.estimate({ capability: 'video', params: {} });
    eq(estimate.ok, true, 'estimate ok'); eq(estimate.estimateMicros, 0, 'estimate 0 元');
    eq((await hook.settle({})).settledMicros, 0, 'settle 0 元');

    const pending = await hook.execute({ taskId: 'cap_tela_hook_01', capability: 'video', mode: 't2v', model: 'tela-h3-fl2va', params: { prompt: '鲸鱼', seconds: 2, size: '640x384', audio: 'generate' } });
    eq(pending.status, 'pending', 'execute 返回 pending');
    let final = null;
    for (let i = 0; i < 100; i += 1) { final = await hook.poll({ task: { taskId: 'cap_tela_hook_01' } }); if (final.status !== 'pending') break; await sleep(2); }
    eq(final.status, 'succeeded', 'poll 到成功');
    eq(final.result.media[0].kind, 'video', '结果 media[0].kind=video');
    eq(final.result.audio, true, '结果 audio=true');
    eq(calls.length, 1, 'engine.generate 调用一次');
    eq(calls[0].seconds, 2, 'native seconds 透传');
    eq(calls[0].audio, 'generate', 'native audio 透传');

    const denied = await hook.execute({ taskId: 'cap_tela_hook_bad', capability: 'video', mode: 's2v', model: 'tela-h3-fl2va', params: { prompt: 'x' } });
    eq(denied.status, 'failed', 's2v 模式失败'); eq(denied.error.code, 'CAPABILITY_MODE_UNSUPPORTED', 's2v → CAPABILITY_MODE_UNSUPPORTED');
    const noFrame = await hook.execute({ taskId: 'cap_tela_hook_i2v', capability: 'video', mode: 'i2v', model: 'tela-h3-fl2va', params: { prompt: 'x' } });
    eq(noFrame.error.code, 'CAPABILITY_INVALID_ARGS', 'i2v 缺首帧 → INVALID_ARGS');
    const unknown = await hook.execute({ taskId: 'cap_tela_hook_unknown', capability: 'video', mode: 't2v', model: 'tela-h3-fl2va', params: { prompt: 'x', aspectRatio: '16:9' } });
    eq(unknown.error.code, 'CAPABILITY_INVALID_ARGS', '未知参数 fail-closed');
    void manifestForHooks;
  }

  console.log('## 9. hooks 取消：abort 让运行中的自有任务结束');
  {
    const f = fixture('hooks-cancel');
    let aborted = false;
    const hangEngine = {
      async health() { return { state: 'ready', reasons: [] }; },
      generate(opts) {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('已取消'), { code: 'TELA_CANCELLED', __capability: true })); }, { once: true });
        });
      },
    };
    const hooks = hooksMod.createTelaHooks({ dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, engine: hangEngine, paths: f.paths });
    const hook = hooks[ADAPTER];
    await hook.execute({ taskId: 'cap_tela_cancel_02', capability: 'video', mode: 't2v', model: 'tela-h3-fl2va', params: { prompt: '取消' } });
    const cancelled = await hook.cancel({ task: { taskId: 'cap_tela_cancel_02' } });
    eq(cancelled.ok, true, 'cancel ok'); eq(cancelled.charged, false, '免费取消 charged=false');
    await sleep(10);
    eq(aborted, true, 'cancel 真的 abort 了运行器');
    eq(hooksMod.mapTelaErrorToCapability({ code: 'TELA_CANCELLED', message: 'x' }).code, 'CAPABILITY_CANCELLED', 'TELA_CANCELLED → CAPABILITY_CANCELLED');
    eq(hooksMod.mapTelaErrorToCapability({ code: 'TELA_OOM', message: 'x' }).code, 'CAPABILITY_PROVIDER_ERROR', 'TELA_OOM → PROVIDER_ERROR');
  }

  console.log('## 10. 经真实内核跑 video（t2v / i2v / flf2v，规范名映射）');
  {
    const f = fixture('service');
    const png = path.join(f.dataHome, 'paint', 'first.png');
    fs.mkdirSync(path.dirname(png), { recursive: true });
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const png2 = path.join(f.dataHome, 'paint', 'last.png');
    fs.writeFileSync(png2, fs.readFileSync(png));
    const calls = [];
    const fakeEngine = {
      async health() { return { state: 'ready', reasons: [] }; },
      async generate(opts) { calls.push(opts); return { mediaRef: mediaRef(), path: 'C:\\fake\\tela.mp4', model: 'tela-h3-fl2va', seed: 3, width: 640, height: 384, durationMs: 1625, audio: true, frames: 56, requestedSeconds: 2, ms: 5 }; },
    };
    const hooks = hooksMod.createTelaHooks({ dataHome: f.dataHome, workspaceRoot: f.workspaceRoot, engine: fakeEngine, paths: f.paths, pollThrottleMs: 1 });
    const svc = createCapabilityService({
      dataHome: f.dataHome, adapters: [{ manifest, hooks: {} }], rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5,
      defaultTaskTimeoutMs: 30000, now: Date.now, pluginLog: () => {}, version: 'test-p80-tela',
      adapterHooks: hooks, resolveOrigin: () => 'owner', credentialPresence: async () => false, resolveSecret: async () => null,
    });
    await svc.ensureReady();
    const run = (params, mode = 't2v') => svc.invoke('run', { action: 'run', capability: 'video', adapter: ADAPTER, mode, params, waitMs: 5000 }, CTX);
    const t2v = await run({ prompt: '鲸鱼在蓝色海洋', durationSec: 2, resolution: '640x384', generateAudio: true });
    ok(t2v.ok === true, '内核 t2v 成功', JSON.stringify(t2v.error || {}).slice(0, 200));
    eq(t2v.result?.media?.[0]?.kind, 'video', '内核结果 media kind=video');
    eq(t2v.result?.audio, true, '内核结果 audio=true');
    eq(t2v.adapter, ADAPTER, 'adapter=local.tela.h3'); eq(t2v.model, 'tela-h3-fl2va', 'model=tela-h3-fl2va');
    eq(calls[0].seconds, 2, 'durationSec → seconds');
    eq(calls[0].size, '640x384', 'resolution → size');
    eq(calls[0].audio, 'generate', 'generateAudio=true → audio=generate');
    const i2v = await run({ prompt: '图生视频', firstFrame: { kind: 'path', path: png } }, 'i2v');
    ok(i2v.ok === true, '内核 i2v 成功', JSON.stringify(i2v.error || {}).slice(0, 200));
    eq(path.resolve(calls[1].firstFrame.path), path.resolve(png), 'i2v 首帧解析为受控路径');
    const flf2v = await run({ prompt: '首尾帧', firstFrame: { kind: 'path', path: png }, lastFrame: { kind: 'path', path: png2 } }, 'flf2v');
    ok(flf2v.ok === true, '内核 flf2v 成功', JSON.stringify(flf2v.error || {}).slice(0, 200));
    ok(Boolean(calls[2].firstFrame && calls[2].lastFrame), 'flf2v 两帧都传给运行器');
    const listed = await svc.invoke('list', { action: 'list', capability: 'video', includeUnavailable: true }, CTX);
    const lane = listed.capabilities.find((item) => item.id === 'video');
    ok(Boolean(lane?.adapters?.some((item) => item.id === ADAPTER)), 'list(video) 出现 local.tela.h3');
    svc.dispose?.();
  }
} finally {
  for (const dir of tempDirs) rmTemp(dir);
}

console.log(`\n${failures === 0 ? '✅' : '❌'} test-tela-adapter：${passed} 项通过，${failures} 项失败`);
if (failures > 0) process.exitCode = 1;
