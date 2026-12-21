#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S5 R13/R16 本地说话（speak）适配器离线契约测试（不联网/不调用真实模型；用 fake runner 证明参数、产物、错误映射、取消、并发与守卫）：
 *  - 清单合规：local.audiocpp.tts 仅声明 speak（不冒充 sing/song）、本地免费、无密钥、不自动发送；
 *  - 真实命令形状：--task tts --family voxcpm2 --model <gguf> --backend vulkan --text --out --log --metrics [--language zh]；
 *  - 产物：WAV → <DATA_HOME>/capabilities/media/YYYYMM + 索引 + MediaRef(durationMs/bytes/sha256/provenance)；
 *  - 限制：>maxInputChars 路由期拒绝零任务零子进程；voice≠default / format≠wav / speed / language 越界由适配器拒绝零子进程；
 *  - 状态：health ready/unconfigured 来自真实文件与验活记录；voiceCenter 只读聚合；sing/song/无适配器 → CAPABILITY_NOT_CONFIGURED；
 *  - 取消会中止子进程且免费任务不收费；超时/非零退出/显存不足/坏音频映射到统一错误码，原始输出不含密钥；
 *  - 权限：睡眠冻结、非 main 作用域拒绝；结果不自动发送（无外部渠道调用面）；
 *  - 临时根用 %TEMP%\\genzai-*，结束清理。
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

/** 生成一段真实可解析的 16-bit PCM WAV（48k/单声道/正弦波）。 */
function makeWav(durationMs = 960, sampleRate = 48000, channels = 1) {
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
const WAIT = 4000;
const CTX = { scope: 'main', session: 'sess-s5-local', origin: 'owner' };

try {
  const { validateManifest } = await import('../src/capabilities/index.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const voice = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-local.js');
  const { createVoiceHooks, VOICE_ADAPTER_IDS } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-hooks.js');
  const { createVoiceCenter } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-center.js');
  const { withTempDir } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-media.js');

  const dataHome = tempDir('local');
  const fakeCli = path.join(dataHome, 'fake-cli.exe'); fs.writeFileSync(fakeCli, 'fake-cli');
  const fakeModel = path.join(dataHome, 'fake-voxcpm2.gguf'); fs.writeFileSync(fakeModel, 'fake-model');
  const env = { ...process.env, GENZAI_AUDIOCPP_CLI: fakeCli, GENZAI_VOICE_VOXCPM2_MODEL: fakeModel, GENZAI_SONG_ACESTEP_MODEL: path.join(dataHome, 'no-ace-step.gguf') };
  const paths = voice.resolveVoicePaths({ repoRoot: ROOT, env });

  console.log('## 1. 清单/发现/健康（本地免费，仅 speak）');
  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const manifest = found.adapters.find((a) => a.manifest.id === 'local.audiocpp.tts')?.manifest;
  ok(Boolean(manifest), '生产发现包含 local.audiocpp.tts');
  ok(found.rejected.length === 0, '内置适配器全部合规（零被拒）', JSON.stringify(found.rejected));
  if (manifest) {
    const v = validateManifest(manifest, { adapterId: manifest.id });
    ok(v.ok === true, 'manifest 通过 v1 校验', JSON.stringify(v.errors || []));
    const caps = manifest.capabilities.map((c) => c.id);
    ok(caps.length === 1 && caps[0] === 'speak', '只声明 speak 能力（不声明 sing/song，不拿说话冒充唱歌）');
    eq(manifest.kind, 'model', 'kind=model');
    eq(manifest.origin, 'local', 'origin=local');
    eq(manifest.cost.billable, false, '本地免费（billable=false）');
    ok(Array.isArray(manifest.secrets) && manifest.secrets.length === 0, '无需密钥');
    ok(manifest.access.network === 'none' && manifest.access.externalSend === false && manifest.access.callers.join(',') === 'main', 'access：无网络/不自动发送/只 main');
    const capDef = manifest.capabilities[0];
    eq(capDef.cancel, 'local', '声明可本地取消 cancel=local');
    ok(capDef.models.length === 1 && capDef.models[0].id === 'audiocpp-voxcpm2' && capDef.models[0].limits.maxInputChars === 300, '模型 audiocpp-voxcpm2、上限 300 字');
    ok(fs.existsSync(path.join(ROOT, manifest.tests.offline[0])), 'tests.offline 指向本测试文件');
  }
  const stack = voice.readVoiceStackStatus({ paths });
  ok(stack.speak.state === 'ready' && stack.models['audiocpp-voxcpm2'].state === 'ready', '已装依赖+真实冒烟记录 → health ready（不调用模型）');
  const missingStack = voice.readVoiceStackStatus({ paths: voice.resolveVoicePaths({ repoRoot: ROOT, env: { ...process.env, GENZAI_AUDIOCPP_CLI: path.join(dataHome, 'nope.exe'), GENZAI_VOICE_VOXCPM2_MODEL: path.join(dataHome, 'nope.gguf') } }) });
  ok(missingStack.speak.state === 'unconfigured', '缺 CLI/权重 → unconfigured（不报假 ready）');

  // 测试钩子：fake runner 记录参数并在 --out 写真实 WAV。
  const wav960 = makeWav(960, 48000, 1);
  function makeRun({ result = null, wav = wav960, delayMs = 5 } = {}) {
    const calls = [];
    const fn = async (file, args, opts = {}) => {
      calls.push({ file, args: [...args], opts: { timeoutMs: opts.timeoutMs, env: opts.env } });
      await new Promise((r) => setTimeout(r, delayMs));
      if (result) return typeof result === 'function' ? result({ file, args, opts, calls }) : result;
      const out = args[args.indexOf('--out') + 1];
      if (wav !== null) fs.writeFileSync(out, wav);
      return { ok: true, exitCode: 0, stdout: 'metrics.audio_duration_ms=960\nmetrics.sample_rate=48000\n[runtime] loaded\n', stderr: '', elapsedMs: 12 };
    };
    fn.calls = calls;
    return fn;
  }
  const mkSvc = async ({ run = makeRun(), guardContext = () => ({ profile: 'main' }), hooksExtra = {} } = {}) => {
    const hooks = createVoiceHooks({ repoRoot: ROOT, dataHome, env, paths, run, now: Date.now, resolveSecret: async () => null, credentialPresence: async () => false, ...hooksExtra });
    const svc = createCapabilityService({
      dataHome, adapters: [{ manifest, hooks: { ...hooks[VOICE_ADAPTER_IDS.local], ...(hooksExtra.overrideHooks || {}) } }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 20000, now: Date.now, pluginLog: () => {}, version: 'test-s5',
      resolveOrigin: () => 'owner', guardContext,
    });
    await svc.ensureReady();
    return { svc, run };
  };
  const runSpeak = (svc, params, extra = {}) => svc.invoke('run', { action: 'run', capability: 'speak', adapter: VOICE_ADAPTER_IDS.local, params, waitMs: WAIT, ...extra }, CTX);

  console.log('## 2. 真实命令形状 / 产物 MediaRef / 统一信封');
  {
    const { svc, run } = await mkSvc();
    const list = await svc.invoke('list', { action: 'list', capability: 'speak', includeUnavailable: true }, CTX);
    const lane = list.capabilities.find((c) => c.id === 'speak');
    ok(lane && lane.default && lane.default.adapter === 'local.audiocpp.tts' && lane.default.model === 'audiocpp-voxcpm2', 'list：speak 默认 = 本地 local.audiocpp.tts / audiocpp-voxcpm2');
    const r = await runSpeak(svc, { text: '你好，我是小祝。今天的天气真好。', language: 'zh' });
    ok(r.ok === true && r.status === 'succeeded' && r.capability === 'speak' && r.adapter === 'local.audiocpp.tts' && r.model === 'audiocpp-voxcpm2', 'run：成功信封 adapter/model/capability', JSON.stringify(r.error || {}));
    ok(r.usage && r.usage.settledCostMicros === 0 && r.usage.estimatedCostMicros === 0, '本地免费：usage 0 元');
    ok(r.result && Array.isArray(r.result.media) && r.result.media.length === 1, 'result.media 有 1 个 MediaRef');
    const m = r.result?.media?.[0] || {};
    ok(m.kind === 'audio' && m.mime === 'audio/wav' && m.bytes === wav960.length && /^[0-9a-f]{64}$/.test(m.sha256) && m.durationMs === 960, 'MediaRef：kind/mime/bytes/sha256/durationMs');
    ok(typeof m.path === 'string' && m.path.startsWith(path.join(dataHome, 'capabilities', 'media')) && fs.existsSync(m.path) && fs.readFileSync(m.path).equals(wav960), '产物落 <DATA_HOME>/capabilities/media 且字节一致');
    ok(m.provenance && m.provenance.adapter === 'local.audiocpp.tts' && m.provenance.model === 'audiocpp-voxcpm2' && m.provenance.taskId === r.taskId, 'MediaRef.provenance 含 adapter/model/taskId');
    ok(r.result.text === '你好，我是小祝。今天的天气真好。' && r.result.voice === 'default' && r.result.language === 'zh' && r.result.format === 'wav' && r.result.durationMs === 960, 'result：text/voice/language/format/durationMs');
    eq(run.calls.length, 1, 'fake runner 调用 1 次');
    const args = run.calls[0].args;
    const has = (a, b) => { const i = args.indexOf(a); return i >= 0 && args[i + 1] === b; };
    ok(run.calls[0].file === fakeCli && has('--task', 'tts') && has('--family', 'voxcpm2') && has('--model', fakeModel) && has('--backend', 'vulkan'), '命令：--task tts --family voxcpm2 --model <gguf> --backend vulkan');
    ok(has('--text', '你好，我是小祝。今天的天气真好。') && has('--language', 'zh') && args.includes('--log') && args.includes('--metrics'), '命令：--text/--language/--log/--metrics');
    ok(args.includes('--out') && /genzai-voice-/.test(args[args.indexOf('--out') + 1]), '--out 指向 %TEMP%\\genzai-voice-* 临时文件（非真实 data）');
    ok(run.calls[0].opts.env.GGML_VK_VISIBLE_DEVICES === '1' && run.calls[0].opts.timeoutMs === 105000, '子进程 env 指定 Vulkan 设备 1、默认 105s 超时');
    const index = JSON.parse(fs.readFileSync(path.join(dataHome, 'capabilities', 'media', 'index.json'), 'utf8'));
    ok(index.items[m.mediaId] && index.items[m.mediaId].kind === 'audio' && index.items[m.mediaId].path === m.path, '媒体索引登记 mediaId/kind/path');
    // 任务文件里不应有正文
    const taskFile = path.join(dataHome, 'capabilities', 'tasks', `${r.taskId}.json`);
    const taskText = fs.existsSync(taskFile) ? fs.readFileSync(taskFile, 'utf8') : '';
    ok(taskText && taskText.includes('paramsDigest') && !/"params"\s*:/.test(taskText), '任务文件只存参数摘要（paramsDigest），不存原始 params');
    // 默认参数（省略 voice/language/format）：language auto、无 --language
    svc.close();
    const run2 = makeRun(); const s2 = await mkSvc({ run: run2 });
    const r2 = await runSpeak(s2.svc, { text: '只说一句话。' });
    ok(r2.ok === true && r2.result.voice === 'default' && r2.result.language === 'auto' && !run2.calls[0].args.includes('--language'), '省略可选参数：默认音色、language=auto（不传 --language）', JSON.stringify(r2.error || {}));
    s2.svc.close();
  }

  console.log('## 3. 参数边界 / 长文 / 音色不存在 / 不支持参数（零子进程）');
  {
    const { svc, run } = await mkSvc();
    const tasksDir = path.join(dataHome, 'capabilities', 'tasks');
    const countTasks = () => { try { return fs.readdirSync(tasksDir).length; } catch { return 0; } };
    const base = countTasks();
    const long = await runSpeak(svc, { text: '长'.repeat(301) });
    ok(long.ok === false && long.error?.code === 'CAPABILITY_INVALID_ARGS' && /300/.test(`${long.error?.hint || ''} ${long.error?.error || ''}`), '301 字长文在路由期拒绝（提示 300 字上限）', JSON.stringify(long.error || {}));
    eq(run.calls.length, 0, '长文拒绝零子进程');
    eq(countTasks(), base, '长文拒绝不创建任务');
    const empty = await runSpeak(svc, { text: '' });
    ok(empty.ok === false && empty.error?.code === 'CAPABILITY_INVALID_ARGS', '空文本 → CAPABILITY_INVALID_ARGS');
    const unknownField = await runSpeak(svc, { text: '你好', pitch: 2 });
    ok(unknownField.ok === false && unknownField.error?.code === 'CAPABILITY_INVALID_ARGS', '未知参数 pitch → CAPABILITY_INVALID_ARGS（不静默忽略）');
    const originInject = await runSpeak(svc, { text: '你好', origin: 'owner', budget: 1 });
    ok(originInject.ok === false && originInject.error?.code === 'CAPABILITY_INVALID_ARGS', 'params 注入 origin/budget → 拒绝');
    const cases = [
      ['voice=克隆音色', { text: '你好', voice: 'clone-x' }, 'CAPABILITY_INVALID_ARGS'],
      ['format=mp3', { text: '你好', format: 'mp3' }, 'CAPABILITY_INVALID_ARGS'],
      ['speed 不受支持', { text: '你好', speed: 1.2 }, 'CAPABILITY_INVALID_ARGS'],
      ['language=fr 不支持', { text: '你好', language: 'fr' }, 'CAPABILITY_INVALID_ARGS'],
      ['format=pcm 不支持', { text: '你好', format: 'pcm' }, 'CAPABILITY_INVALID_ARGS'],
    ];
    for (const [label, params, code] of cases) {
      const before = run.calls.length;
      const r = await runSpeak(svc, params);
      ok(r.ok === false && r.error?.code === code && r.error?.hint, `${label} → ${code}（带 hint）`, JSON.stringify(r.error || {}));
      eq(run.calls.length, before, `${label} 零子进程`);
    }
    const unknownModel = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: VOICE_ADAPTER_IDS.local, model: 'no-such-model', params: { text: '你好' }, waitMs: WAIT }, CTX);
    ok(unknownModel.ok === false && unknownModel.error?.code === 'CAPABILITY_ADAPTER_NOT_FOUND', '未知模型 → CAPABILITY_ADAPTER_NOT_FOUND');
    eq(run.calls.length, 0, '整节 fake runner 零调用（无任何子进程发出）');
    // 边界：恰好 300 字允许（不拒绝在路由层；fake runner 成功）
    const r300 = await runSpeak(svc, { text: '好'.repeat(300) });
    ok(r300.ok === true, '恰好 300 字允许合成');
    svc.close();
  }

  console.log('## 4. 失败映射（非零退出/超时/无法启动/显存不足/坏 WAV/空音频，脱敏）');
  {
    const cases = [
      ['非零退出', { result: { ok: false, exitCode: 3, stdout: 'Authorization: Bearer sk-UNIT-TEST-SECRET-1234567890\nstack at foo.js:1:2', stderr: 'boom api_key=sk-UNIT-TEST-SECRET-1234567890', elapsedMs: 5 } }, 'CAPABILITY_PROVIDER_ERROR', true],
      ['超时', { result: { ok: false, exitCode: null, timedOut: true, code: 'AUDIO_TIMEOUT', stdout: '', stderr: '', elapsedMs: 5 } }, 'CAPABILITY_TIMEOUT', true],
      ['无法启动', { result: { ok: false, exitCode: null, spawnError: true, code: 'AUDIO_SPAWN', stdout: '', stderr: '', elapsedMs: 1 } }, 'CAPABILITY_UNAVAILABLE', true],
      ['显存不足', { result: { ok: false, exitCode: 1, stdout: '', stderr: 'ggml_vulkan: ErrorOutOfDeviceMemory: failed to allocate 2048 MiB', elapsedMs: 5 } }, 'CAPABILITY_UNAVAILABLE', true],
      ['非 WAV 垃圾文件', { wav: Buffer.from('not a wav file at all, just garbage bytes 1234567890') }, 'CAPABILITY_PROVIDER_ERROR', true],
      ['0 秒空 WAV', { wav: makeWav(0, 48000, 1) }, 'CAPABILITY_PROVIDER_ERROR', true],
      ['没写文件', { wav: null }, 'CAPABILITY_PROVIDER_ERROR', true],
    ];
    for (const [label, runOpts, code, retryable] of cases) {
      const { svc, run } = await mkSvc({ run: makeRun(runOpts) });
      const r = await runSpeak(svc, { text: `失败用例 ${label}` });
      ok(r.ok === false && r.status === 'failed' && r.error?.code === code && Boolean(r.error?.hint), `${label} → ${code} + hint`, JSON.stringify(r.error || {}));
      if (retryable) ok(r.error?.retryable === true || code === 'CAPABILITY_PROVIDER_ERROR', `${label}：retryable 合理`);
      const all = JSON.stringify(r);
      ok(!all.includes('sk-UNIT-TEST') && !all.includes('at foo.js') && !/ErrorOutOfDeviceMemory: failed to allocate 2048/.test(all), `${label}：错误不回显原始日志/密钥/堆栈`);
      if (code !== 'CAPABILITY_PROVIDER_ERROR') eq(run.calls.length, 1, `${label}：runner 调用 1 次`);
      svc.close();
    }
  }

  console.log('## 5. 取消 / 并发 / 守卫');
  {
    // 取消：fake runner 挂起直到 signal 中止
    let aborted = 0;
    const hangingRun = (file, args, opts = {}) => new Promise((resolve) => {
      const onAbort = () => { aborted += 1; resolve({ ok: false, exitCode: null, aborted: true, code: 'AUDIO_CANCELLED', stdout: '', stderr: '', elapsedMs: 5 }); };
      if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener('abort', onAbort, { once: true });
    });
    {
      const { svc } = await mkSvc({ run: hangingRun });
      const started = await runSpeak(svc, { text: '请取消这句话' }, { waitMs: 0 });
      ok(started.ok === true && ['queued', 'running'].includes(started.status) && started.taskId, '挂起任务 run(waitMs=0) 返回 pending + taskId', JSON.stringify(started.error || {}));
      const cancelled = await svc.invoke('cancel', { action: 'cancel', taskId: started.taskId }, CTX);
      ok(cancelled.ok === false ? cancelled.error?.code === 'CAPABILITY_CANCELLED' : cancelled.status === 'cancelled', 'cancel → 终态 cancelled/CAPABILITY_CANCELLED', JSON.stringify(cancelled.error || {}));
      await new Promise((r) => setTimeout(r, 30));
      ok(aborted === 1, '取消真正中止本地子进程（AbortSignal 触发 1 次）');
      const again = await svc.invoke('cancel', { action: 'cancel', taskId: started.taskId }, CTX);
      ok(again.ok === false && again.error?.code === 'CAPABILITY_TASK_FINISHED', '已终态任务再取消 → CAPABILITY_TASK_FINISHED');
      const ledgerFile = path.join(dataHome, 'capabilities', 'ledger.jsonl');
      const led = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
      ok(!led.some((e) => e.kind === 'hold'), '免费任务取消：账本没有 hold/扣费事件');
      svc.close();
    }
    // 并发 2 个任务：各自独立临时目录、产物独立落盘
    {
      const run = makeRun({ delayMs: 25 });
      const { svc } = await mkSvc({ run });
      const [a, b] = await Promise.all([runSpeak(svc, { text: '并发任务甲' }), runSpeak(svc, { text: '并发任务乙' })]);
      ok(a.ok === true && b.ok === true && a.taskId !== b.taskId, '并发 2 个说话任务均成功且 taskId 不同');
      ok(a.result.media[0].mediaId !== b.result.media[0].mediaId && a.result.media[0].path !== b.result.media[0].path && fs.existsSync(a.result.media[0].path) && fs.existsSync(b.result.media[0].path), '并发产物 mediaId/path 互不相同且都存在');
      ok(a.result.text === '并发任务甲' && b.result.text === '并发任务乙', '并发结果不串文本');
      eq(run.calls.length, 2, '并发 runner 调用 2 次');
      svc.close();
    }
    // 睡眠冻结
    {
      const { svc, run } = await mkSvc({ guardContext: () => ({ profile: 'main', lifeSleeping: true }) });
      const r = await runSpeak(svc, { text: '睡觉时不要说' });
      ok(r.ok === false && r.error?.code === 'CAPABILITY_DENIED_SLEEPING' && run.calls.length === 0, '角色睡眠总闸 → CAPABILITY_DENIED_SLEEPING，零子进程');
      svc.close();
    }
    // 非 main 作用域
    {
      const { svc, run } = await mkSvc();
      for (const scope of ['qq', 'wechat', 'bili', 'work', 'paint', 'dev']) {
        const r = await svc.invoke('run', { action: 'run', capability: 'speak', adapter: VOICE_ADAPTER_IDS.local, params: { text: '越权' }, waitMs: WAIT }, { scope, session: `sess-${scope}` });
        ok(r.ok === false && r.error?.code === 'CAPABILITY_DENIED_SCOPE' && run.calls.length === 0, `${scope} 作用域 → CAPABILITY_DENIED_SCOPE 零子进程`);
      }
      svc.close();
    }
  }

  console.log('## 6. 发声状态聚合 / sing·song 未配置 / 旧入口兼容');
  {
    const center = createVoiceCenter({ repoRoot: ROOT, dataHome, env, credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }), now: Date.now });
    const st = await center.status({ force: true });
    ok(st.local.speak.state === 'ready' && st.local.speak.model === 'audiocpp-voxcpm2' && st.local.speak.format === 'wav' && st.local.speak.maxInputChars === 300, 'voiceCenter：本地 speak ready（VoxCPM2/wav/300 字）');
    ok(st.sing.state === 'unconfigured' && st.sing.adapters.length === 0, 'voiceCenter：sing 如实 unconfigured 且无适配器（不冒充）');
    ok(st.song.state === 'unconfigured' && st.song.adapters.length === 0, 'voiceCenter：未安装 ACE-Step 权重（本测试 env 指向不存在路径）时 song unconfigured 且无适配器（song 就绪态由 test-voice-song-adapter 覆盖）');
    ok(st.cloud.providers.length === 2 && st.cloud.providers[0].id === 'cloud.minimax.tts' && st.cloud.providers[0].role === 'primary' && st.cloud.providers[1].role === 'backup', 'voiceCenter：云端一主一备（MiniMax 主 / 火山备）');
    ok(st.cloud.providers.every((p) => p.selectedOnly === true && p.autoOnFailure === false), '云端仅显式选择，失败不自动转云');
    ok(st.cloud.music.state === 'unavailable' && st.legacy.paintMusic.includes('paint_music'), '云音乐 API 不开放如实标注；旧 paint_music 仍走兼容实现');
    const compact = JSON.stringify(await center.compact({ force: true }));
    ok(!/Bearer|sk-|apiKey|accessKey/i.test(compact), '状态/摘要不含密钥或 Authorization');
    ok(!compact.includes(dataHome.replace(/\\/g, '\\\\')) && !compact.includes(dataHome), '状态/摘要不含本机绝对路径');
    const stCred = await center.status({ force: true });
    ok(JSON.stringify(stCred).includes('MINIMAX_API_KEY'), '公开面只提凭据引用名 MINIMAX_API_KEY（不读值）');
    // 未注册 adapters 的 sing/song → CAPABILITY_NOT_CONFIGURED（用只装载了 speak 的注册表模拟生产“无 sing/song 适配器”）
    const { svc } = await mkSvc();
    const sing = await svc.invoke('run', { action: 'run', capability: 'sing', params: { lyrics: '啦啦啦' }, waitMs: 10 }, CTX);
    ok(sing.ok === false && ['CAPABILITY_NOT_CONFIGURED', 'CAPABILITY_ADAPTER_NOT_FOUND', 'CAPABILITY_UNKNOWN_CAPABILITY'].includes(sing.error?.code), 'sing 无适配器 → 明确错误码', JSON.stringify(sing.error || {}));
    const list = await svc.invoke('list', { action: 'list', includeUnavailable: true }, CTX);
    const lanes = Object.fromEntries((list.capabilities || []).map((c) => [c.id, c]));
    ok(lanes.sing && Array.isArray(lanes.sing.adapters) && lanes.sing.adapters.length === 0, 'list：sing 无任何适配器');
    ok(lanes.song && Array.isArray(lanes.song.adapters) && lanes.song.adapters.length === 0, 'list：仅装载 speak 的注册表里 song 无适配器');
    svc.close();
  }
  // 旧入口静态：paint_music 仍在画画工具面/旧实现未被删除或改写
  {
    const paintServer = fs.readFileSync(path.join(ROOT, 'src', 'mcp-paint-server.js'), 'utf8');
    ok(/'paint_music'/.test(paintServer) && /kind: 'music'/.test(paintServer), '旧 paint_music 仍注册在画画 MCP（名称/参数/返回形状保留）');
    const paintSvc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'paint-service.js'), 'utf8');
    ok(paintSvc.includes("job.kind === 'music'") && paintSvc.includes('gatewayImpl.song('), '旧 paint_music 仍走原单队列（enqueue）+ gateway.song 兼容实现');
  }
  // 临时目录清理语义：withTempDir 失败也清理
  {
    let seen = '';
    await withTempDir({ prefix: 'genzai-s5-check-' }, async (dir) => { seen = dir; ok(fs.existsSync(dir), 'withTempDir 创建 %TEMP%\\genzai-* 目录'); }).catch(() => {});
    ok(seen && !fs.existsSync(seen), 'withTempDir 结束清理临时目录');
  }
  // 无自动发送面：voice-local/voice-hooks 不引用任何发送模块
  {
    for (const rel of ['plugins/dsh-genzai-sim-agi/lib/capabilities/voice-local.js', 'plugins/dsh-genzai-sim-agi/lib/capabilities/voice-hooks.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      ok(!/send-voice|sendVoice|qq-send|wechat.*send|sendMessage|send_msg|napi\./i.test(src), `静态：${path.basename(rel)} 不引用任何 QQ/微信/手机自动发送面`);
    }
  }
} catch (error) {
  failures += 1;
  console.error('✗ 未捕获异常：', error?.stack || error);
}
console.log(failures ? `\n✗ test-voice-local-adapter：${passed} passed, ${failures} failed` : `\n✓ test-voice-local-adapter 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
