#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S5 D1 本地歌曲生成（ACE-Step 1.5 Turbo）离线契约测试（不联网/默认不跑真实模型）：
 *
 * 真实现状（2026-12-20）：主人批准下载的 ACE-Step 1.5 Turbo q8_0 权重已下载校验，但本机 audio.cpp 0.9.8-mr3 在加载阶段 0xC0000409
 * （Vulkan/CPU/多参数都复现，无音频产出）→ VERIFICATION.verified=false、健康=unconfigured、统一入口返回 CAPABILITY_NOT_CONFIGURED。
 * 因此本测试证明：
 *  - 清单合规：local.audiocpp.song 只声明 song（不冒充 sing）、本地免费、无密钥、只 main、不自动发送；真实冒烟未通过时不假注册为可用；
 *  - 统一入口：list 显示 unconfigured(ACESTEP_SMOKE_FAILED)、无默认、run song / sing 都是 CAPABILITY_NOT_CONFIGURED + 清楚 hint，零子进程；
 *  - 适配器代码本身（hook 级 fake runner，绕过健康闸仅验证调用形状/逻辑）：命令参数、产物 MediaRef、参数拒绝、错误映射、取消、并发；
 *  - voiceCenter/发声页状态：权重已装但运行时冒烟失败，“歌唱/歌曲暂不可用”，不暴露路径/密钥；旧 paint_music 兼容未改；
 *  - 可选用例（环境变量 GENZAI_TEST_REAL_SONG=1 才跑，默认门禁不跑）：真实调用 synthesizeAceStep，若成功断言 WAV；若失败断言结构化错误、不假成功。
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeWav(durationMs = 3000, sampleRate = 48000, channels = 2) {
  const frames = Math.round((sampleRate * durationMs) / 1000);
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i += 1) {
    const v = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 220) * 7000);
    for (let c = 0; c < channels; c += 1) data.writeInt16LE(c === 0 ? v : Math.round(v / 2), (i * channels + c) * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii'); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const WAIT = 3000;
const CTX = { scope: 'main', session: 'sess-s5-song', origin: 'owner' };
const ADAPTER = 'local.audiocpp.song';
const MODEL = 'audiocpp-ace-step';
const LYRICS = '[verse]\n小船轻轻摇\n晚风慢慢飘\n[chorus]\n星光在微笑\n月亮挂树梢';

try {
  const { validateManifest } = await import('../src/capabilities/index.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const voice = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-local.js');
  const songMod = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-song.js');
  const { createVoiceHooks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-hooks.js');
  const { createVoiceCenter } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-center.js');

  const dataHome = tempDir('song');
  const fakeCli = path.join(dataHome, 'fake-cli.exe'); fs.writeFileSync(fakeCli, 'fake-cli');
  const fakeModel = path.join(dataHome, 'fake-ace-step.gguf'); fs.writeFileSync(fakeModel, 'fake-model');
  const env = { ...process.env, GENZAI_AUDIOCPP_CLI: fakeCli, GENZAI_VOICE_VOXCPM2_MODEL: path.join(dataHome, 'no-vox.gguf'), GENZAI_SONG_ACESTEP_MODEL: fakeModel };
  const paths = voice.resolveVoicePaths({ repoRoot: ROOT, env });
  const hookOpts = { repoRoot: ROOT, dataHome, env, paths, now: Date.now, resolveSecret: async () => null, credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }) };

  console.log('## 1. 清单/发现/健康：真实冒烟未通过 → unconfigured，不假注册');
  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const manifest = found.adapters.find((a) => a.manifest.id === ADAPTER)?.manifest;
  ok(Boolean(manifest), '生产发现包含 local.audiocpp.song（清单声明，未注册为可用）');
  ok(found.rejected.length === 0, '内置适配器全部合规（零被拒）', JSON.stringify(found.rejected));
  if (manifest) {
    const v = validateManifest(manifest, { adapterId: manifest.id });
    ok(v.ok === true, 'manifest 通过 v1 校验', JSON.stringify(v.errors || []));
    const caps = manifest.capabilities.map((c) => c.id);
    ok(caps.length === 1 && caps[0] === 'song', '只声明 song 能力（不声明 sing，不用歌曲生成冒充歌声合成）');
    eq(manifest.kind, 'model', 'kind=model');
    eq(manifest.origin, 'local', 'origin=local');
    eq(manifest.cost.billable, false, '本地免费（billable=false）');
    ok(manifest.secrets.length === 0 && manifest.access.network === 'none' && manifest.access.externalSend === false && manifest.access.callers.join(',') === 'main', '无密钥/无网络/不自动发送/只 main');
    const capDef = manifest.capabilities[0];
    eq(capDef.cancel, 'local', '声明可本地取消 cancel=local');
    ok(capDef.async === true && capDef.streaming === false, 'async=true、streaming=false');
    const md = capDef.models[0];
    ok(md.id === MODEL && md.limits.maxDurationSec === 60 && md.params.durationSec.min === 5 && md.params.durationSec.max === 60 && md.params.durationSec.default === 15, '模型 audiocpp-ace-step：保守预设时长 5–60 秒默认 15（未真机验证）');
    ok(fs.existsSync(path.join(ROOT, manifest.tests.offline[0])), 'tests.offline 指向本测试文件');
    ok(/MIT/.test(manifest.source.license) && /2026-12-20/.test(manifest.source.licenseNote), '许可/来源写明 MIT 与主人批准日期');
    ok(/0xC0000409/.test(manifest.notes) && /verified=false|不注册为可用|VERIFICATION\.verified=false/.test(manifest.notes), 'notes 如实写明真实冒烟失败（0xC0000409）与未注册可用');
  }
  ok(songMod.SONG_VERIFICATION[MODEL].verified === false && songMod.SONG_VERIFICATION[MODEL].attempted === true, 'VERIFICATION：attempted=true、verified=false（真实冒烟失败，不置 true）');
  const stack = songMod.readSongStackStatus({ paths });
  ok(stack.song.state === 'unconfigured' && stack.deps.cli === true && stack.deps.aceStepModel === true && stack.song.verified === false, '依赖文件都在但验证未过 → song=unconfigured（不把文件存在当可用）');
  ok(/0xC0000409|冒烟失败/.test(String(stack.models[MODEL].reason || '')), '模型状态原因写明冒烟失败（0xC0000409）');
  const hooks1 = createVoiceHooks({ ...hookOpts, run: async () => { throw new Error('must not run'); } });
  const hs = await hooks1[ADAPTER].health();
  ok(hs.state === 'unconfigured' && hs.reasons.some((r) => r.code === 'ACESTEP_SMOKE_FAILED'), 'hook health：unconfigured + ACESTEP_SMOKE_FAILED');
  const missingPaths = voice.resolveVoicePaths({ repoRoot: ROOT, env: { ...process.env, GENZAI_AUDIOCPP_CLI: path.join(dataHome, 'nope.exe'), GENZAI_SONG_ACESTEP_MODEL: path.join(dataHome, 'nope.gguf') } });
  const missingStack = songMod.readSongStackStatus({ paths: missingPaths });
  ok(missingStack.song.state === 'unconfigured' && missingStack.deps.cli === false && missingStack.deps.aceStepModel === false && /ACESTEP_MODEL_MISSING/.test(JSON.stringify(missingStack)) === false, '缺 CLI/权重 → unconfigured');
  const hooksMissing = createVoiceHooks({ ...hookOpts, paths: missingPaths });
  ok(hooks1[ADAPTER] && (await hooksMissing[ADAPTER].health()).reasons.some((r) => r.code === 'ACESTEP_MODEL_MISSING'), '缺权重 → hook health reasons 含 ACESTEP_MODEL_MISSING');
  // 参数构造（纯函数；仅证明适配器代码形状，不代表真实可用）
  {
    const a = songMod.buildAceStepArgs({ paths, out: 'OUT.wav', lyrics: '啦', instrumental: false, durationSec: 12 });
    const has = (arr, k, val) => { const i = arr.indexOf(k); return i >= 0 && arr[i + 1] === val; };
    ok(has(a, '--task', 'gen') && has(a, '--family', 'ace_step') && has(a, '--model', fakeModel) && has(a, '--backend', 'vulkan') && has(a, '--out', 'OUT.wav'), '命令基础：--task gen --family ace_step --model --backend vulkan --out');
    ok(a.includes('--log') && a.includes('--metrics') && has(a, '--num-inference-steps', '8') && has(a, '--guidance-scale', '1.000') && has(a, '--duration-seconds', '12.000'), '命令参数：--log/--metrics/8 步/guidance 1.000/duration-seconds 12.000');
    ok(has(a, '--lyrics', '啦') && !a.includes('--text') && !a.includes('--track-name'), '带歌词：--lyrics；不传模型不读的 --text/--track-name');
    const b = songMod.buildAceStepArgs({ paths, out: 'OUT.wav', lyrics: '', instrumental: true, durationSec: 20 });
    ok(!b.includes('--lyrics') && !b.includes('--text') && !b.includes('--seed'), '纯音乐：不带 --lyrics/--text/--seed');
    const c = songMod.buildAceStepArgs({ paths, out: 'OUT.wav', lyrics: '啦', durationSec: 10, seed: 42 });
    ok(has(c, '--seed', '42'), 'seed 透传 --seed 42');
  }

  const wav3s = makeWav(3000, 48000, 2);
  function makeRun({ result = null, wav = wav3s, delayMs = 5, onCall = null } = {}) {
    const calls = [];
    const fn = async (file, args, opts = {}) => {
      calls.push({ file, args: [...args], opts: { timeoutMs: opts.timeoutMs, env: opts.env } });
      if (onCall) await onCall({ file, args, opts });
      await sleep(delayMs);
      if (result) return typeof result === 'function' ? result({ file, args, opts, calls }) : result;
      const out = args[args.indexOf('--out') + 1];
      if (wav !== null) fs.writeFileSync(out, wav);
      return { ok: true, exitCode: 0, stdout: 'metrics.audio_duration_ms=3000\nmetrics.sample_rate=48000\n', stderr: '', elapsedMs: 20 };
    };
    fn.calls = calls;
    return fn;
  }

  console.log('## 2. 统一入口：song/sing 均未配置，零子进程；无假成功');
  {
    const run = makeRun();
    const hooks = createVoiceHooks({ ...hookOpts, run });
    const svc = createCapabilityService({
      dataHome, adapters: [{ manifest, hooks: hooks[ADAPTER] }], rejected: [],
      autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 60000, now: Date.now, pluginLog: () => {}, version: 'test-s5-song',
      resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }),
    });
    await svc.ensureReady();
    const runCap = (capability, params, extra = {}, ctx = CTX) => svc.invoke('run', { action: 'run', capability, ...extra, params, waitMs: WAIT }, ctx);
    const list = await svc.invoke('list', { action: 'list', capability: 'song', includeUnavailable: true }, CTX);
    const lane = list.capabilities.find((c) => c.id === 'song');
    ok(lane && lane.adapters.length === 1 && lane.adapters[0].id === ADAPTER && lane.adapters[0].health.state === 'unconfigured', 'list song：适配器健康=unconfigured（不报 ready）');
    ok(lane.adapters[0].health.reasons.some((r) => r.code === 'ACESTEP_SMOKE_FAILED'), 'list song：原因含 ACESTEP_SMOKE_FAILED');
    ok(lane.default === null || lane.default === undefined, 'list song：没有可用默认（未注册可用）');
    const r1 = await runCap('song', { lyrics: LYRICS, durationSec: 12 });
    ok(r1.ok === false && r1.error?.code === 'CAPABILITY_NOT_CONFIGURED' && Boolean(r1.error?.hint), 'run song（未显式 adapter）→ CAPABILITY_NOT_CONFIGURED + hint', JSON.stringify(r1.error || {}));
    ok(/ACESTEP_SMOKE_FAILED|未配置/.test(r1.error?.hint || ''), 'hint 写明候选未配置原因（ACESTEP_SMOKE_FAILED）');
    const r2 = await runCap('song', { lyrics: LYRICS, durationSec: 12 }, { adapter: ADAPTER });
    ok(r2.ok === false && r2.error?.code === 'CAPABILITY_NOT_CONFIGURED', '显式 adapter=local.audiocpp.song → 仍按健康拒绝 CAPABILITY_NOT_CONFIGURED', JSON.stringify(r2.error || {}));
    const r3 = await runCap('sing', { lyrics: '啦啦啦' });
    ok(r3.ok === false && r3.error?.code === 'CAPABILITY_NOT_CONFIGURED' && /歌声合成|唱歌/.test(r3.error?.hint || ''), 'sing 无适配器 → CAPABILITY_NOT_CONFIGURED + 不冒充 hint', JSON.stringify(r3.error || {}));
    const r4 = await runCap('song', {});
    ok(r4.ok === false && r4.error?.code === 'CAPABILITY_INVALID_ARGS', 'song 空 params（无 lyrics/instrumental）→ 路由期 INVALID_ARGS');
    eq(run.calls.length, 0, '统一入口整节 fake runner 零调用（健康闸先拒绝）');
    const listAll = await svc.invoke('list', { action: 'list', includeUnavailable: true }, CTX);
    const singLane = listAll.capabilities.find((c) => c.id === 'sing');
    ok(singLane && singLane.adapters.length === 0, 'list sing：零适配器（ACE-Step 不算 sing）');
    // 睡眠 / 非 main：在发请求前拒绝（不依赖音频是否可用）
    svc.close();
    const sleepSvc = createCapabilityService({ dataHome: tempDir('song-sleep'), adapters: [{ manifest, hooks: hooks[ADAPTER] }], rejected: [], now: Date.now, pluginLog: () => {}, version: 'test-s5-song', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main', lifeSleeping: true }) });
    await sleepSvc.ensureReady();
    const rs = await sleepSvc.invoke('run', { action: 'run', capability: 'song', params: { lyrics: '睡觉时不要唱' }, waitMs: WAIT }, CTX);
    ok(rs.ok === false && rs.error?.code === 'CAPABILITY_DENIED_SLEEPING' && run.calls.length === 0, '睡眠冻结 → CAPABILITY_DENIED_SLEEPING，零子进程');
    sleepSvc.close();
    const rq = await svc.invoke('run', { action: 'run', capability: 'song', params: { lyrics: '越权' }, waitMs: WAIT }, { scope: 'qq', session: 'sess-qq' });
    ok(rq.ok === false && rq.error?.code === 'CAPABILITY_DENIED_SCOPE', 'QQ 作用域 → CAPABILITY_DENIED_SCOPE');
  }

  console.log('## 3. 适配器代码（hook 级 fake runner；绕过健康闸只验证逻辑，不代表真实可用）');
  async function execHook(hooks, taskId, params, model = MODEL) {
    return hooks[ADAPTER].execute({ taskId, model, capability: 'song', mode: 'default', params, manifest });
  }
  async function pollUntil(hooks, taskId) {
    let res = null;
    for (let i = 0; i < 300; i += 1) {
      res = await hooks[ADAPTER].poll({ task: { taskId, deadlineAt: Date.now() + 60000 } });
      if (res.status !== 'pending') return res;
      await sleep(10);
    }
    return res;
  }
  {
    const run = makeRun();
    const hooks = createVoiceHooks({ ...hookOpts, run });
    const taskId = 'cap_songtest0001';
    const ex = await execHook(hooks, taskId, { lyrics: LYRICS, durationSec: 12 });
    ok(ex.status === 'pending' && ex.pending === true && ex.taskId === taskId, 'hook execute → pending + taskId');
    const res = await pollUntil(hooks, taskId);
    ok(res.status === 'succeeded' && res.result && Array.isArray(res.result.media) && res.result.media.length === 1, 'hook poll → succeeded + 1 个 MediaRef');
    const m = res.result?.media?.[0] || {};
    ok(m.kind === 'audio' && m.mime === 'audio/wav' && m.bytes === wav3s.length && /^[0-9a-f]{64}$/.test(m.sha256) && m.durationMs === 3000, 'MediaRef：kind/mime/bytes/sha256/durationMs=3000');
    ok(typeof m.path === 'string' && m.path.startsWith(path.join(dataHome, 'capabilities', 'media')) && fs.existsSync(m.path) && fs.readFileSync(m.path).equals(wav3s), '产物落 <DATA_HOME>/capabilities/media 且字节一致（临时根，不写真实 data）');
    ok(m.provenance && m.provenance.adapter === ADAPTER && m.provenance.model === MODEL && m.provenance.taskId === taskId, 'MediaRef.provenance：adapter/model/taskId');
    ok(res.result.lyrics === LYRICS && res.result.instrumental === false && res.result.durationMs === 3000 && !('_meta' in res.result), '结果：{media, lyrics, instrumental:false, durationMs}（_meta 已剥离）');
    eq(run.calls.length, 1, 'fake runner 调用 1 次');
    const args = run.calls[0].args;
    const has = (k, val) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] === val; };
    ok(run.calls[0].file === fakeCli && has('--task', 'gen') && has('--family', 'ace_step') && has('--model', fakeModel) && has('--backend', 'vulkan'), '命令：--task gen --family ace_step --model --backend vulkan', JSON.stringify({ file: run.calls[0]?.file, fakeCli, args: run.calls[0]?.args?.slice(0, 12), n: run.calls.length }));
    ok(has('--lyrics', LYRICS) && has('--duration-seconds', '12.000') && has('--num-inference-steps', '8') && has('--guidance-scale', '1.000') && args.includes('--log') && args.includes('--metrics'), '命令：--lyrics/--duration-seconds/步骤/guidance/--log/--metrics', JSON.stringify(args.slice(-10)));
    ok(args.includes('--out') && /genzai-song-/.test(args[args.indexOf('--out') + 1]), '--out 指向 %TEMP%\\genzai-song-* 临时文件');
    ok(run.calls[0].opts.env.GGML_VK_VISIBLE_DEVICES === '1' && run.calls[0].opts.timeoutMs === 900000, '子进程 env：Vulkan 设备 1；默认 15 分钟超时');
    const index = JSON.parse(fs.readFileSync(path.join(dataHome, 'capabilities', 'media', 'index.json'), 'utf8'));
    ok(index.items[m.mediaId] && index.items[m.mediaId].kind === 'audio' && index.items[m.mediaId].path === m.path, '媒体索引登记 mediaId/kind/path');
    const st = await hooks[ADAPTER].settle({ task: { model: MODEL, estimateMicros: 0 }, outcome: 'success', providerUsage: res.providerUsage });
    ok(st.ok === true && st.settledMicros === 0 && st.unverified === false, '免费任务 settle：0 元、verified');
    // 默认时长 + 纯音乐
    const run2 = makeRun(); const h2 = createVoiceHooks({ ...hookOpts, run: run2 });
    await execHook(h2, 'cap_songtest0002', { instrumental: true });
    const ri = await pollUntil(h2, 'cap_songtest0002');
    ok(ri.status === 'succeeded' && ri.result.instrumental === true && !('lyrics' in ri.result) && ri.result.durationMs === 3000, '纯音乐：instrumental:true → 结果不含 lyrics');
    const a2 = run2.calls[0].args;
    ok(!a2.includes('--lyrics') && a2[a2.indexOf('--duration-seconds') + 1] === '15.000', '纯音乐：不带 --lyrics；默认 durationSec=15');
  }
  // hook 级参数拒绝（health 闸之外，适配器自己也要 fail-closed）
  {
    const cases = [
      ['prompt 不支持', { prompt: '欢快的钢琴曲' }, 'CAPABILITY_INVALID_ARGS'],
      ['lyrics + prompt', { lyrics: '啦啦啦', prompt: '爵士' }, 'CAPABILITY_INVALID_ARGS'],
      ['genre 不支持', { lyrics: '啦啦啦', genre: 'pop' }, 'CAPABILITY_INVALID_ARGS'],
      ['mood 不支持', { lyrics: '啦啦啦', mood: 'calm' }, 'CAPABILITY_INVALID_ARGS'],
      ['vocals 不支持', { lyrics: '啦啦啦', vocals: 'female' }, 'CAPABILITY_INVALID_ARGS'],
      ['instrumental:true 与 lyrics 冲突', { lyrics: '啦啦啦', instrumental: true }, 'CAPABILITY_INVALID_ARGS'],
      ['无歌词且非纯音乐', {}, 'CAPABILITY_INVALID_ARGS'],
      ['instrumental:false 无歌词', { instrumental: false }, 'CAPABILITY_INVALID_ARGS'],
      ['lyrics 超过 1200 字', { lyrics: '啦'.repeat(1201) }, 'CAPABILITY_INVALID_ARGS'],
      ['durationSec=4.9 低于下限', { lyrics: '啦', durationSec: 4.9 }, 'CAPABILITY_INVALID_ARGS'],
      ['durationSec=61 超上限', { lyrics: '啦', durationSec: 61 }, 'CAPABILITY_INVALID_ARGS'],
    ];
    for (const [label, params, code] of cases) {
      const run = makeRun(); const hooks = createVoiceHooks({ ...hookOpts, run });
      const ex = await execHook(hooks, 'cap_songbad0001', params);
      const res = ex && ex.status === 'pending' ? await pollUntil(hooks, 'cap_songbad0001') : ex;
      ok(res && res.status === 'failed' && res.error?.code === code && res.charged === false && Boolean(res.error?.hint), `hook 参数：${label} → ${code} + hint`, JSON.stringify(res?.error || {}));
      eq(run.calls.length, 0, `hook 参数：${label} 零子进程`);
    }
    const run = makeRun(); const hooks = createVoiceHooks({ ...hookOpts, run });
    const exM = await execHook(hooks, 'cap_songbad0002', { lyrics: '啦' }, 'no-such-model');
    ok(exM.status === 'failed' && exM.error?.code === 'CAPABILITY_ADAPTER_NOT_FOUND', 'hook：未知模型 → CAPABILITY_ADAPTER_NOT_FOUND');
    eq(run.calls.length, 0, '未知模型零子进程');
  }
  // hook 级失败映射
  {
    const cases = [
      ['非零退出（0xC0000409 类）', { result: { ok: false, exitCode: 3221225501, stdout: 'Authorization: Bearer sk-SONG-UNIT-TEST-1234567890\nat foo.js:1:2\n... planner.weights.buffer_name Vulkan0', stderr: 'api_key=sk-SONG-UNIT-TEST-1234567890', elapsedMs: 5 } }, 'CAPABILITY_PROVIDER_ERROR', /退出码 3221225501/],
      ['超时', { result: { ok: false, exitCode: null, timedOut: true, code: 'AUDIO_TIMEOUT', stdout: '', stderr: '', elapsedMs: 5 } }, 'CAPABILITY_TIMEOUT', /超时/],
      ['无法启动', { result: { ok: false, exitCode: null, spawnError: true, code: 'AUDIO_SPAWN', stdout: '', stderr: '', elapsedMs: 1 } }, 'CAPABILITY_UNAVAILABLE', /无法启动/],
      ['显存不足', { result: { ok: false, exitCode: 1, stdout: '', stderr: 'ggml_vulkan: ErrorOutOfDeviceMemory: failed to allocate 4096 MiB', elapsedMs: 5 } }, 'CAPABILITY_UNAVAILABLE', /显存|内存不足/],
      ['非 WAV 垃圾', { wav: Buffer.from('this is not a wav file, garbage bytes 1234567890') }, 'CAPABILITY_PROVIDER_ERROR', /WAV/],
      ['0 秒空 WAV', { wav: makeWav(0, 48000, 2) }, 'CAPABILITY_PROVIDER_ERROR', /0 秒/],
      ['没写文件', { wav: null }, 'CAPABILITY_PROVIDER_ERROR', /没有产出/],
    ];
    for (const [label, runOpts, code, re] of cases) {
      const hooks = createVoiceHooks({ ...hookOpts, run: makeRun(runOpts) });
      const ex = await execHook(hooks, 'cap_songfail001', { lyrics: `失败用例 ${label}`, durationSec: 10 });
      const res = ex.status === 'pending' ? await pollUntil(hooks, 'cap_songfail001') : ex;
      ok(res.status === 'failed' && res.error?.code === code && res.charged === false && re.test(String(res.error?.error || '')), `${label} → ${code} + 人话`, JSON.stringify(res.error || {}));
      const all = JSON.stringify(res);
      ok(!all.includes('sk-SONG-UNIT-TEST') && !all.includes('at foo.js') && !/ErrorOutOfDeviceMemory: failed to allocate 4096/.test(all), `${label}：错误不回显原始日志/密钥/堆栈`);
    }
  }
  // hook 级取消 / 并发
  {
    let aborted = 0;
    const hangingRun = (file, args, opts = {}) => new Promise((resolve) => {
      const onAbort = () => { aborted += 1; resolve({ ok: false, exitCode: null, aborted: true, code: 'AUDIO_CANCELLED', stdout: '', stderr: '', elapsedMs: 5 }); };
      if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener('abort', onAbort, { once: true });
    });
    const hooks = createVoiceHooks({ ...hookOpts, run: hangingRun });
    const ex = await execHook(hooks, 'cap_songcancel01', { lyrics: '请取消这首歌', durationSec: 20 });
    ok(ex.status === 'pending', '挂起任务：execute 返回 pending');
    const c = await hooks[ADAPTER].cancel({ task: { taskId: 'cap_songcancel01' } });
    await sleep(20);
    ok(c.ok === true && c.charged === false && aborted === 1, '取消：真正中止子进程（AbortSignal 1 次），免费 charged:false');
    const c2 = await hooks[ADAPTER].cancel({ task: { taskId: 'cap_songcancel01' } });
    ok(c2.ok === false && c2.error?.code === 'CAPABILITY_TASK_FINISHED', '已取消任务再取消 → CAPABILITY_TASK_FINISHED');
    const run = makeRun({ delayMs: 25 }); const hc = createVoiceHooks({ ...hookOpts, run });
    await Promise.all([execHook(hc, 'cap_songsame0001', { lyrics: '并发歌曲甲', durationSec: 8 }), execHook(hc, 'cap_songsame0002', { lyrics: '并发歌曲乙', durationSec: 9 })]);
    const [a, b] = await Promise.all([pollUntil(hc, 'cap_songsame0001'), pollUntil(hc, 'cap_songsame0002')]);
    ok(a.status === 'succeeded' && b.status === 'succeeded' && a.result.lyrics === '并发歌曲甲' && b.result.lyrics === '并发歌曲乙', '2 任务并发：都成功且不串歌词');
    ok(a.result.media[0].mediaId !== b.result.media[0].mediaId && a.result.media[0].path !== b.result.media[0].path && fs.existsSync(a.result.media[0].path) && fs.existsSync(b.result.media[0].path), '并发产物 mediaId/path 不同且都存在');
  }

  console.log('## 4. voiceCenter / sing 不冒充 / 旧 paint_music / 不自动发送');
  {
    const center = createVoiceCenter({ repoRoot: ROOT, dataHome, env, credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }), now: Date.now });
    const st = await center.status({ force: true });
    ok(st.song.state === 'unconfigured' && Array.isArray(st.song.adapters) && st.song.adapters.length === 0 && st.routing.song === null, 'voiceCenter：song unconfigured、adapters=[]、无路由（不注册可用）');
    ok(/权重已安装/.test(st.song.reason) && /冒烟失败|暂不可用/.test(st.song.reason), 'voiceCenter：song 原因=权重已安装但运行时冒烟失败、歌唱/歌曲暂不可用', st.song.reason);
    ok(/0xC0000409|运行时修复/.test(st.song.hint) && !/stack|at\s+\w+\.js|D:\\|C:\\/.test(st.song.reason + st.song.hint), 'voiceCenter：hint 给下一步，不含路径/堆栈');
    ok(st.local.song && st.local.song.state === 'unconfigured' && st.local.song.supports.lyrics === true && st.local.song.supports.sing === false && st.local.song.verified === false, 'voiceCenter.local.song：unconfigured、verified=false、supports.sing=false');
    ok(st.sing.state === 'unconfigured' && st.sing.adapters.length === 0 && st.routing.sing === null, 'voiceCenter：sing 仍 unconfigured、无适配器');
    ok(/歌声合成/.test(st.sing.reason) && /song/.test(st.sing.hint), 'sing 原因/提示写清：sing 仍缺，歌曲生成归 song');
    const compact = JSON.stringify(await center.compact({ force: true }));
    ok(!/Bearer|sk-|apiKey|accessKey/i.test(compact) && !compact.includes(dataHome), '状态/摘要不含密钥与本机绝对路径');
    ok(st.cloud.music.state === 'unavailable' && /2026-08-20|不再面向新用户/.test(st.cloud.music.reason), '云音乐 API 仍如实不可用');
    const stMissing = await createVoiceCenter({ repoRoot: ROOT, dataHome, env: { ...env, GENZAI_SONG_ACESTEP_MODEL: path.join(dataHome, 'nope.gguf') }, credentialPresence: async () => false, readVolcSettings: () => ({ configured: false }), now: Date.now }).status({ force: true });
    ok(stMissing.song.state === 'unconfigured' && /没有已注册/.test(stMissing.song.reason), '未装权重 → song 原因=没有已注册适配器');
  }
  {
    const paintServer = fs.readFileSync(path.join(ROOT, 'src', 'mcp-paint-server.js'), 'utf8');
    ok(/'paint_music'/.test(paintServer) && /kind: 'music'/.test(paintServer), '旧 paint_music 仍注册在画画 MCP（名称/参数/返回形状保留）');
    const paintSvc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'paint-service.js'), 'utf8');
    ok(paintSvc.includes("job.kind === 'music'") && paintSvc.includes('gatewayImpl.song('), '旧 paint_music 仍走原单队列 enqueue + gateway.song 兼容实现');
    for (const rel of ['plugins/dsh-genzai-sim-agi/lib/capabilities/voice-song.js', 'plugins/dsh-genzai-sim-agi/lib/capabilities/voice-hooks.js', 'plugins/dsh-genzai-sim-agi/lib/capabilities/voice-center.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      ok(!/send-voice|sendVoice|qq-send|wechat.*send|sendMessage|send_msg/i.test(src), `静态：${path.basename(rel)} 不引用 QQ/微信/手机自动发送面`);
      ok(!/process\.env\.[A-Z_]*(KEY|TOKEN|SECRET)/.test(src), `静态：${path.basename(rel)} 不直接读环境变量密钥`);
    }
  }

  // 可选真实 CLI：仅当 GENZAI_TEST_REAL_SONG=1 时运行；无论成功/失败都如实断言（不假成功）。
  if (process.env.GENZAI_TEST_REAL_SONG === '1') {
    console.log('## 5. 可选真实 CLI（GENZAI_TEST_REAL_SONG=1）');
    const realHome = tempDir('song-real');
    try {
      const realEnv = { ...process.env };
      delete realEnv.GENZAI_SONG_ACESTEP_MODEL; delete realEnv.GENZAI_AUDIOCPP_CLI;
      const realPaths = voice.resolveVoicePaths({ repoRoot: ROOT, env: realEnv });
      const { runProcess } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-local.js');
      const t0 = Date.now();
      let success = null; let failure = null;
      try {
        success = await songMod.synthesizeAceStep({ lyrics: '[verse]\n小船轻轻摇\n[chorus]\n星光在微笑', durationSec: 8, dataHome: realHome, workspaceRoot: ROOT, paths: realPaths, run: runProcess, taskId: 'cap_real600000001' });
      } catch (e) { failure = e; }
      const ms = Date.now() - t0;
      if (success) {
        ok(Array.isArray(success.media) && success.media[0]?.kind === 'audio' && success.media[0]?.bytes > 1000 && success.media[0]?.durationMs > 1000, `真实 CLI：成功产出可播放 audio/wav（${ms} ms）`);
        console.log(`REAL_SONG_SUCCESS durationMs=${success.media[0].durationMs} bytes=${success.media[0].bytes} elapsedMs=${ms}`);
      } else {
        ok(Boolean(failure) && failure.__capability === true && ['CAPABILITY_PROVIDER_ERROR', 'CAPABILITY_UNAVAILABLE', 'CAPABILITY_TIMEOUT', 'CAPABILITY_NOT_CONFIGURED'].includes(failure.code) && Boolean(failure.hint), `真实 CLI：失败按结构化错误返回（${failure?.code}），不假成功（${ms} ms）`);
        ok(!/Authorization|api_key|sk-/.test(String(failure?.message || '')), '真实 CLI：错误消息不含密钥/原始日志');
        console.log(`REAL_SONG_FAILURE code=${failure?.code} elapsedMs=${ms} message=${String(failure?.message || '').slice(0, 120)}`);
      }
    } finally { rmTemp(realHome); }
  }
} catch (error) {
  failures += 1;
  console.error('✗ 未捕获异常：', error?.stack || error);
}
console.log(failures ? `\n✗ test-voice-song-adapter：${passed} passed, ${failures} failed` : `\n✓ test-voice-song-adapter 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
