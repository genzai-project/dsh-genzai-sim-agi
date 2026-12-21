#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S4 R9/R12 本地听音适配器离线测试（零真实模型/零网络/零付费；全部临时根 + 注入 fake run）：
 *  - manifest v1 校验 + 仅真实可用能力注册（MOSS/HeartTranscriptor 未验证=unconfigured，不冒充已支持）
 *  - 受控媒体：白名单根、越界/UNC/设备/ADS/.. 拒绝、.silk 明确不支持、大小上限、mediaRef 索引往返
 *  - runProcess 真实子进程：成功/超时杀进程/取消/启动失败
 *  - audio-local：VAD 无语音不调 ASR、Fun-ASR 文本结果不伪造 segments、分离/抽音轨产物 MediaRef、错误码映射
 *  - 统一能力层：home_capability 风格 list/run/status/cancel、本地优先、睡眠/作用域冻结、媒体越界零进程、取消/超时
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function tempDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-${tag}-`));
  if (!path.basename(dir).startsWith('genzai-')) throw new Error('临时目录越界');
  return dir;
}
function rmTemp(dir) { try { if (dir && path.basename(dir).startsWith('genzai-')) fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

try {
  // 直接使用内核公开导出；不依赖测试专用 helper 是否存在。
  const capIndex = await import('../src/capabilities/index.js');
  const { validateManifest: vm } = capIndex;
  const { createCapabilityService: ccs } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters, collectHooks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const media = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-media.js');
  const local = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-local.js');
  const hooksMod = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-hooks.js');
  const cloud = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-cloud.js');
  const centerMod = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-center.js');
  console.log('## 1. manifest 与生产发现');
  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const ids = found.adapters.map((a) => a.manifest.id);
  const localIds = hooksMod.AUDIO_LOCAL_ADAPTER_IDS;
  for (const id of localIds) ok(ids.includes(id), `生产发现含 ${id}`, JSON.stringify(found.rejected.map((r) => r.adapterId)));
  ok(!found.adapters.some((a) => a.manifest.id.startsWith('cloud.') && a.manifest.capabilities.some((c) => c.id === 'understand_audio')), '云端听音（价格未核实/缺省停用）不注册进生产发现（P76-S5 的云端发声适配器不提供听音能力，不算）');
  const byId = Object.fromEntries(found.adapters.map((a) => [a.manifest.id, a.manifest]));
  ok(byId['local.audiocpp.asr'].capabilities[0].modes.join(',') === 'auto,transcribe' && byId['local.audiocpp.asr'].cost.billable === false, 'ASR 适配器声明 auto/transcribe、本地免费');
  ok(byId['local.audiocpp.sep'].capabilities[0].modes.join(',') === 'separate', '分离适配器声明 separate');
  ok(byId['local.audiocpp.track'].capabilities[0].modes.join(',') === 'track', '音轨适配器声明 track');
  ok(byId['local.moss.diarize'].capabilities[0].modes.join(',') === 'diarize' && byId['local.moss.diarize'].secrets.length === 0, 'MOSS 分人适配器声明 diarize、无密钥');
  ok(byId['local.hearttranscriptor.music'].capabilities[0].modes.join(',') === 'music', 'HeartTranscriptor 音乐适配器声明 music');
  for (const id of localIds) {
    const m = byId[id];
    ok(m.origin === 'local' && m.access.network === 'none' && m.access.uploadsUserMedia === false && m.access.externalSend === false, `${id} 不联网、不上传、不自动外发`);
  }
  for (const id of ['local.audiocpp.asr', 'local.audiocpp.sep', 'local.audiocpp.track']) {
    const check = vm(byId[id], { adapterId: id });
    ok(check.ok === true, `${id} manifest v1 校验通过`, JSON.stringify(check.errors || []));
  }
  for (const id of ['cloud.aliyun.dashscope', 'cloud.volcengine.audio']) {
    ok(cloud.cloudAudioManifest(id, null) === null, `${id} 未核价 → 不生成可注册 manifest`);
    const priced = cloud.cloudAudioManifest(id, { unitPriceMicros: 1, priceSource: 'test', pricedAt: '2026-12-19' });
    ok(priced && vm(priced, { adapterId: id }).ok === true, `${id} 仅在注入已核实 pricing 后才生成合法付费 manifest`);
  }

  console.log('## 2. 受控媒体路径/格式/大小/mediaRef');
  const root = tempDir('media');
  const dataHome = path.join(root, 'data'); const ws = path.join(root, 'ws');
  for (const d of ['data/video', 'data/music', 'data/paint', 'data/wechat/media/received', 'data/capabilities/media', 'ws/materials', 'ws/renders', 'ws/generate', 'outside']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const mk = (rel, bytes = 128) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(bytes, 1)); return p; };
  const mkv = (rel) => path.join(root, rel);
  const goodWav = mk('data/music/song.wav'); const goodVideo = mk('ws/materials/clip.mp4'); const goodWechat = mk('data/wechat/media/received/v.amr'); const goodGen = mk('ws/generate/a.mp3');
  const outside = mk('outside/secret.wav'); const silk = mk('data/wechat/media/received/v.silk'); const big = mk('data/music/big.wav', 4096); const weird = mk('data/music/a.xyz');
  const base = { dataHome, workspaceRoot: ws, maxBytes: 1024 * 1024 };
  for (const [p, label] of [[goodWav, 'data/music wav'], [goodVideo, 'workspace materials mp4'], [goodWechat, 'wechat amr'], [goodGen, 'generate mp3']]) {
    const r = media.resolveControlledMedia({ input: { kind: 'path', path: p }, ...base });
    ok(r.ok === true && r.absPath.length > 0, `允许受控路径：${label}`, r.error?.message || '');
  }
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: outside }, ...base }).error?.code === 'CAPABILITY_MEDIA_INVALID', '白名单根外绝对路径被拒 CAPABILITY_MEDIA_INVALID');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: '../outside/secret.wav' }, ...base }).error?.code === 'CAPABILITY_MEDIA_INVALID', '相对 .. 越界被拒');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: path.join(ws, 'materials', '..', '..', 'outside', 'secret.wav') }, ...base }).ok === false, '含 .. 段的绝对路径被拒');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: '\\\\server\\share\\a.wav' }, ...base }).ok === false, 'UNC 路径被拒');
  ok(media.resolveControlledMedia({ input: 'not-an-object' }).ok === false, '非对象媒体输入被拒');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: '\\\\?\\C:\\Windows\\win.wav' }, ...base }).ok === false, '设备路径被拒');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: `${goodWav}:stream` }, ...base }).ok === false, '备用数据流(ADS)被拒');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: 'C:relative.wav' }, ...base }).ok === false, '盘符相对路径被拒');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: mkv('outside/secret.wav') }, ...base }).error?.code === 'CAPABILITY_MEDIA_INVALID', 'root 内不存在的子目录不扩大白名单');
  const silkR = media.resolveControlledMedia({ input: { kind: 'path', path: silk }, ...base });
  ok(silkR.ok === false && /silk/i.test(silkR.error.message) && /没有可用解码器/.test(silkR.error.hint), '.silk 明确不支持并提示先转码（不假装支持）');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: weird }, ...base }).ok === false, '不支持的扩展名被拒');
  ok(media.resolveControlledMedia({ input: { kind: 'path', path: big }, ...base, maxBytes: 2048 }).error?.message.includes('过大'), '超过大小上限被拒 CAPABILITY_MEDIA_INVALID');
  ok(media.resolveControlledMedia({ input: { kind: 'url', url: 'https://example.com/a.wav' }, ...base }).ok === false, '本地听音不下载外网 URL');
  const urlR = media.resolveControlledMedia({ input: { kind: 'url', url: 'https://example.com/a.wav' }, ...base });
  ok(urlR.ok === false, 'URL 一律拒绝（本地适配器不出网）');
  const refR = await (async () => { const tmpWav = mk('data/video/x.wav'); const ref = media.storeArtifact({ dataHome, workspaceRoot: ws, srcPath: tmpWav, kind: 'audio', mime: 'audio/wav', ext: '.wav', durationMs: 1234, provenance: { adapter: 'test', model: 'm', taskId: 't1' }, now: () => Date.parse('2026-12-19T10:00:00Z') }); return { ref, resolved: media.resolveMediaRef({ id: ref.mediaId, dataHome, workspaceRoot: ws }) }; })();
  ok(refR.ref.mediaId.startsWith('med_') && refR.ref.bytes === 128 && /^[0-9a-f]{64}$/.test(refR.ref.sha256) && fs.existsSync(refR.ref.path) && refR.ref.path.startsWith(path.join(dataHome, 'capabilities', 'media')), '产物落盘为 MediaRef（mediaId/mime/bytes/sha256/path/provenance）');
  ok(refR.resolved.ok === true && refR.resolved.absPath === refR.ref.path, '受控 MediaRef 索引可反查回同一产物');
  ok(media.resolveMediaRef({ id: 'med_notregistered', dataHome, workspaceRoot: ws }).ok === false, '未登记 mediaId 被拒');
  const idxFile = media.mediaIndexFile(dataHome); const idx = JSON.parse(fs.readFileSync(idxFile, 'utf8')); idx.items[refR.ref.mediaId].path = outside; fs.writeFileSync(idxFile, JSON.stringify(idx));
  ok(media.resolveMediaRef({ id: refR.ref.mediaId, dataHome, workspaceRoot: ws }).ok === false, '被篡改索引指向根外 → 引用被拒（真实路径根校验）');
  ok(local.resolveAudioPaths({ repoRoot: ROOT, env: {} }).maxBytes > 0 && local.resolveAudioPaths({ repoRoot: ROOT, env: {} }).asrTimeoutMs <= 115000, '本地 CLI 默认超时留在内核 120s 截止之内');

  console.log('## 3. runProcess 真实子进程 超时/取消/成功/启动失败');
  const node = process.execPath;
  const rOk = await local.runProcess(node, ['-e', 'process.stdout.write("hello-out"); process.stderr.write("err")'], { timeoutMs: 5000 });
  ok(rOk.ok === true && rOk.stdout === 'hello-out' && rOk.exitCode === 0, 'runProcess 成功捕获 stdout/exitCode');
  const t0 = Date.now();
  const rTo = await local.runProcess(node, ['-e', 'setTimeout(()=>{}, 10000)'], { timeoutMs: 250 });
  ok(rTo.ok === false && rTo.timedOut === true && rTo.code === 'AUDIO_TIMEOUT' && Date.now() - t0 < 5000, 'runProcess 超时杀进程并返回 AUDIO_TIMEOUT');
  const ac = new AbortController();
  const pAbort = local.runProcess(node, ['-e', 'setTimeout(()=>{}, 10000)'], { timeoutMs: 8000, signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  const rAbort = await pAbort;
  ok(rAbort.ok === false && rAbort.aborted === true && rAbort.code === 'AUDIO_CANCELLED', 'runProcess 响应 AbortSignal → AUDIO_CANCELLED');
  const rMissing = await local.runProcess(path.join(root, 'no-such-binary.exe'), [], { timeoutMs: 1000 });
  ok(rMissing.ok === false && rMissing.spawnError === true, 'runProcess 不存在的可执行文件 → spawnError（不外抛原始异常）');

  console.log('## 4. audio-local（fake CLI runner，真临时文件）');
  const fakePaths = {
    ...local.resolveAudioPaths({ repoRoot: ROOT, env: {} }),
    cliPath: mk('bin/audiocpp_cli.exe', 64), asrModel: mk('models/asr.gguf', 64), vadModel: mk('models/vad.gguf', 64), sepModel: mk('models/sep.gguf', 64),
    ffmpeg: mk('bin/ffmpeg.exe', 64), ffprobe: mk('bin/ffprobe.exe', 64),
    mossDir: path.join(root, 'models', 'moss'), heartDir: path.join(root, 'models', 'heart'), venvPython: mk('venv/python.exe', 64), campplusModel: mk('models/cam.onnx', 64),
    asrTimeoutMs: 2000, sepTimeoutMs: 2000, extractTimeoutMs: 1000, sidecarTimeoutMs: 1000,
  };
  const writeOutArg = (args, flag, content) => { const i = args.indexOf(flag); if (i >= 0 && args[i + 1]) { fs.writeFileSync(args[i + 1], content); return true; } return false; };
  function makeFakeRun({ vadOut = '[{"start_sample":0,"end_sample":16000}]', asrText = '你好，世界。', asrFail = null, asrTimeout = false, vadEmpty = false, sepOut = true } = {}) {
    const calls = [];
    const run = async (file, args, opts = {}) => {
      calls.push({ file, args: [...args] });
      const task = args[args.indexOf('--task') + 1];
      if (file === fakePaths.ffmpeg) { fs.writeFileSync(args[args.length - 1], Buffer.alloc(256, 7)); return { ok: true, exitCode: 0, stdout: '', stderr: '', elapsedMs: 1 }; }
      if (file === fakePaths.ffprobe) return { ok: true, exitCode: 0, stdout: '1.5\n', stderr: '', elapsedMs: 1 };
      if (file === fakePaths.venvPython) return { ok: true, exitCode: 0, stdout: '{"ok":false,"code":"TEST_STUB"}\n', stderr: '', elapsedMs: 1 };
      if (args.includes('--task') && task === 'vad') {
        if (asrTimeout) return { ok: false, exitCode: null, code: 'AUDIO_TIMEOUT', timedOut: true, stdout: '', stderr: '' };
        return { ok: true, exitCode: 0, stdout: `speech_segments=${vadEmpty ? '[]' : vadOut}\n`, stderr: '', elapsedMs: 1 };
      }
      if (task === 'asr') {
        if (asrTimeout) return { ok: false, exitCode: null, code: 'AUDIO_TIMEOUT', timedOut: true, stdout: '', stderr: '' };
        if (asrFail) return { ok: false, exitCode: 3, stdout: '', stderr: 'boom api_key=SHOULD_NOT_LEAK', elapsedMs: 1 };
        writeOutArg(args, '--text-out', asrText);
        return { ok: true, exitCode: 0, stdout: 'family=fun_asr_nano\n', stderr: '', elapsedMs: 1 };
      }
      if (task === 'sep') {
        const i = args.indexOf('--out-dir'); const dir = args[i + 1];
        if (sepOut) { fs.writeFileSync(path.join(dir, 'vocals.wav'), Buffer.alloc(300, 2)); fs.writeFileSync(path.join(dir, 'instrumental.wav'), Buffer.alloc(300, 3)); }
        return { ok: true, exitCode: 0, stdout: 'family=mel_band_roformer\n', stderr: '', elapsedMs: 1 };
      }
      return { ok: false, exitCode: 2, stdout: '', stderr: '', elapsedMs: 1 };
    };
    return { run, calls };
  }
  {
    const f = makeFakeRun(); const dir = tempDir('asr'); const wav = path.join(dir, 'in.wav'); fs.writeFileSync(wav, Buffer.alloc(128));
    const r = await local.transcribeWav({ wavPath: wav, workDir: dir, language: 'zh', paths: fakePaths, run: f.run });
    ok(r.ok === true && r.text === '你好，世界。' && r.language === 'zh' && Array.isArray(r.segments) && r.segments.length === 0, 'Fun-ASR 返回文本/语言，不伪造时间码 segments');
    const asrCall = f.calls.find((c) => c.args.includes('--task') && c.args[c.args.indexOf('--task') + 1] === 'asr');
    ok(asrCall.args.includes('fun_asr_nano') && asrCall.args.includes('--language') && asrCall.args.includes('zh') && asrCall.args.includes(fakePaths.asrModel), 'ASR 命令：--task asr --family fun_asr_nano --model … --language zh');
    ok(f.calls.some((c) => c.args.includes('firered_vad')), '转写前先跑 FireRedVAD');
    rmTemp(dir);
  }
  {
    const f = makeFakeRun({ vadEmpty: true }); const dir = tempDir('vad'); const wav = path.join(dir, 'in.wav'); fs.writeFileSync(wav, Buffer.alloc(128));
    const r = await local.transcribeWav({ wavPath: wav, workDir: dir, paths: fakePaths, run: f.run });
    ok(r.ok === true && r.text === '' && r.source.vadResult === 'no_speech' && f.calls.length === 1 && !f.calls.some((c) => c.args.includes('--task') && c.args[c.args.indexOf('--task') + 1] === 'asr'), 'VAD 判定静音 → 跳过 ASR、返回空文本（不编造）');
    rmTemp(dir);
  }
  {
    const f = makeFakeRun({ asrTimeout: true }); const dir = tempDir('to'); const wav = path.join(dir, 'in.wav'); fs.writeFileSync(wav, Buffer.alloc(128));
    let err = null; try { await local.transcribeWav({ wavPath: wav, workDir: dir, paths: fakePaths, run: f.run, vadFirst: false }); } catch (e) { err = e; }
    ok(err && err.__capability === true && err.code === 'CAPABILITY_TIMEOUT', 'ASR 超时 → CAPABILITY_TIMEOUT（结构化错误）');
    rmTemp(dir);
  }
  {
    const f = makeFakeRun({ asrFail: true }); const dir = tempDir('fail'); const wav = path.join(dir, 'in.wav'); fs.writeFileSync(wav, Buffer.alloc(128));
    let err = null; try { await local.transcribeWav({ wavPath: wav, workDir: dir, paths: fakePaths, run: f.run, vadFirst: false }); } catch (e) { err = e; }
    ok(err && err.code === 'CAPABILITY_PROVIDER_ERROR' && !/SHOULD_NOT_LEAK|api_key/i.test(`${err.message} ${err.hint || ''}`) && !err.message.includes('stderr'), 'ASR 失败 → CAPABILITY_PROVIDER_ERROR 且不泄露 stderr/密钥样内容');
    rmTemp(dir);
  }
  {
    let err = null; try { const f = makeFakeRun(); const dir = tempDir('lang'); const wav = path.join(dir, 'in.wav'); fs.writeFileSync(wav, Buffer.alloc(128)); await local.transcribeWav({ wavPath: wav, workDir: dir, language: 'ko', paths: fakePaths, run: f.run }); } catch (e) { err = e; }
    ok(err && err.code === 'CAPABILITY_INVALID_ARGS' && /Fun-ASR-Nano/.test(err.message), '不支持的语言（ko）→ CAPABILITY_INVALID_ARGS 并说明支持范围');
  }
  {
    const pathsNoModel = { ...fakePaths, asrModel: path.join(root, 'models', 'missing.gguf') };
    let err = null; try { const f = makeFakeRun(); const dir = tempDir('nomodel'); await local.transcribeWav({ wavPath: dir, workDir: dir, paths: pathsNoModel, run: f.run }); } catch (e) { err = e; }
    ok(err && err.code === 'CAPABILITY_NOT_CONFIGURED', '缺模型 → CAPABILITY_NOT_CONFIGURED（不冒充可用）');
  }
  {
    const f = makeFakeRun(); const video = mk('ws/materials/clip2.mp4', 200);
    const r = await local.transcribeFile({ input: { kind: 'path', path: video }, dataHome, workspaceRoot: ws, paths: fakePaths, run: f.run, language: 'zh' });
    ok(r.ok === true && r.text === '你好，世界。' && r.segments.length === 0 && r.source.inputRef === 'path:clip2.mp4' && r.source.durationMs >= 1500, '视频输入 → 抽音轨(ffmpeg -vn -ar 16000 -ac 1)+转写；source 带 inputRef/durationMs/model');
    ok(r.source.extractedAudio && r.source.extractedAudio.kind === 'audio' && /^med_/.test(r.source.extractedAudio.mediaId) && fs.existsSync(r.source.extractedAudio.path), '视频输入结果带受控 extractedAudio MediaRef（落 data/capabilities/media 并登记）');
    ok(!JSON.stringify(r).includes('SHOULD_NOT_LEAK'), '结果不含原始 stderr');
  }
  {
    const f = makeFakeRun(); const audio = mk('data/music/sepsong.wav', 300);
    const r = await local.separateFile({ input: { kind: 'path', path: audio }, dataHome, workspaceRoot: ws, paths: fakePaths, run: f.run, taskId: 'cap_testsep1' });
    ok(r.ok === true && r.separations.length === 2 && r.separations[0].kind === 'vocals' && r.separations[1].kind === 'instrumental', 'separate → 返回 vocals/instrumental 两个 separations MediaRef');
    ok(r.separations.every((s) => s.media.mediaId && s.media.sha256 && fs.existsSync(s.media.path) && s.media.provenance.taskId === 'cap_testsep1'), '分离产物 MediaRef 含 sha256/path/provenance.taskId');
    const sepCall = f.calls.find((c) => c.args.includes('mel_band_roformer'));
    ok(sepCall && sepCall.args.includes('sep') && sepCall.args.includes(fakePaths.sepModel), '分离命令 --task sep --family mel_band_roformer --model …');
    const f2 = makeFakeRun({ sepOut: false }); let err = null; try { await local.separateFile({ input: { kind: 'path', path: audio }, dataHome, workspaceRoot: ws, paths: fakePaths, run: f2.run }); } catch (e) { err = e; }
    ok(err && err.code === 'CAPABILITY_PROVIDER_ERROR', '分离无产物 → CAPABILITY_PROVIDER_ERROR（不编造 MediaRef）');
  }
  {
    const f = makeFakeRun(); const video = mk('ws/materials/clip3.mp4', 200);
    const r = await local.trackFile({ input: { kind: 'path', path: video }, dataHome, workspaceRoot: ws, paths: fakePaths, run: f.run, taskId: 'cap_testtrack1' });
    ok(r.ok === true && r.source.extractedAudio && r.source.extractedAudio.kind === 'audio' && r.source.extractedAudio.mediaId.startsWith('med_'), 'track 模式 → 只抽音轨并返回受控 MediaRef');
  }
  {
    let errD = null; try { await local.diarizeFile({ input: { kind: 'path', path: goodWav }, dataHome, workspaceRoot: ws, paths: fakePaths, run: makeFakeRun().run }); } catch (e) { errD = e; }
    ok(errD && errD.code === 'CAPABILITY_NOT_CONFIGURED' && /MOSS/.test(errD.message), 'MOSS 分人未验证 → CAPABILITY_NOT_CONFIGURED（如实，不跑/不冒充）');
    let errM = null; try { await local.musicFile({ input: { kind: 'path', path: goodWav }, dataHome, workspaceRoot: ws, paths: fakePaths, run: makeFakeRun().run }); } catch (e) { errM = e; }
    ok(errM && errM.code === 'CAPABILITY_NOT_CONFIGURED' && /HeartTranscriptor/.test(errM.message), 'HeartTranscriptor 音乐转写未验证 → CAPABILITY_NOT_CONFIGURED（如实）');
  }

  console.log('## 5. 状态真源 / 云端状态（只读、不装/不联网）');
  {
    const st = await local.readAudioStackStatus({ repoRoot: ROOT, paths: fakePaths, run: makeFakeRun().run, fetchImpl: async () => { throw new Error('no net'); }, probeDeps: async () => ({ python: true, torch: true, transformers: true, onnxruntime: true, soundfile: true, ready: true }) });
    ok(st.models.asr.state === 'ready' && st.models.sep.state === 'ready' && st.summary.track === 'ready', '状态：已真机验证的 ASR/分离/音轨报 ready');
    ok(st.models.diarize.state === 'unconfigured' && st.models.music.state === 'unconfigured' && st.models.speaker.state === 'ready', '状态：未验证的 MOSS 不报 ready；缺权重目录的 HeartTranscriptor 不报 ready；CAM++ 仅推理探活通过且不作为分人能力开放');
    ok(st.mirli.reachable === false && st.mirli.role.includes('只读'), 'Mirli 不可达只记不可达，不影响本地 CLI 听写');
  }
  {
    const spyFetch = []; const st = await cloud.cloudAudioStatus({ credentialPresence: async () => false });
    ok(st.providers.length === 2 && st.providers[0].role === 'primary' && st.providers[1].role === 'backup', '云端一主一备（DashScope 主 / 火山引擎备）');
    ok(st.providers.every((p) => p.state === 'unconfigured' && p.pricingKnown === false && p.reasons.some((r) => r.code === 'PRICE_UNKNOWN') && p.reasons.some((r) => r.code === 'MISSING_CREDENTIAL') && p.registered === false), '云缺凭据+价格未知 → unconfigured/不注册，原因含 MISSING_CREDENTIAL+PRICE_UNKNOWN');
    const st2 = await cloud.cloudAudioStatus({ credentialPresence: async () => true });
    ok(st2.providers.every((p) => p.state === 'unconfigured' && p.pricingKnown === false && p.reasons.some((r) => r.code === 'PRICE_UNKNOWN') && p.reasons.some((r) => r.code === 'CLOUD_NOT_ENABLED')), '即使有凭据引用，价格未知/未启用仍 unconfigured');
    let thrown = null; try { await cloud.callCloudAudio({ providerId: 'cloud.aliyun.dashscope', wavBuffer: Buffer.from('RIFF'), credential: 'fake-secret-value', pricing: null, fetchImpl: async (...a) => { spyFetch.push(a); return { ok: true, status: 200, json: async () => ({}) }; } }); } catch (e) { thrown = e; }
    ok(thrown && thrown.code === 'CAPABILITY_PRICE_UNKNOWN' && spyFetch.length === 0, '云端未核价直接调用 → CAPABILITY_PRICE_UNKNOWN 且 fetch 零调用（spy）');
    let t2 = null; try { await cloud.callCloudAudio({ providerId: 'cloud.volcengine.audio', wavBuffer: Buffer.from('RIFF'), credential: 'APPID', extraCredentials: { accessKey: 'fake-access' }, pricing: null, fetchImpl: async (...a) => { spyFetch.push(a); return {}; } }); } catch (e) { t2 = e; }
    ok(t2 && t2.code === 'CAPABILITY_PRICE_UNKNOWN' && spyFetch.length === 0, '火山备：未核价 → 零请求');
    let t3 = null; try { await cloud.callCloudAudio({ providerId: 'cloud.aliyun.dashscope', wavBuffer: Buffer.alloc(10), credential: '', pricing: { unitPriceMicros: 1, priceSource: 'test', pricedAt: '2026-12-19' }, fetchImpl: async (...a) => { spyFetch.push(a); return {}; } }); } catch (e) { t3 = e; }
    ok(t3 && t3.code === 'CAPABILITY_NOT_CONFIGURED' && spyFetch.length === 0, '云即使有价但未启用/缺凭据 → CAPABILITY_NOT_CONFIGURED 零请求');
    const reqD = cloud.buildDashScopeAsrRequest({ wavBuffer: Buffer.from('abc'), language: 'zh' });
    ok(reqD.model === 'qwen3-asr-flash' && reqD.messages[0].content[0].input_audio.data.startsWith('data:audio/wav;base64,') && reqD.asr_options.language === 'zh', 'DashScope 请求体（沿用旧栈 qwen3-asr-flash OpenAI 兼容形状）');
    const parsedD = cloud.parseDashScopeAsrReply({ choices: [{ message: { content: '你好', annotations: [{ language: 'zh' }] } }], usage: { seconds: 1.2 } });
    ok(parsedD.ok && parsedD.text === '你好' && parsedD.language === 'zh' && parsedD.usage.seconds === 1.2, 'DashScope 回包解析');
    const reqV = cloud.buildVolcengineFlashRequest({ wavBuffer: Buffer.from('abc') });
    ok(reqV.audio.format === 'wav' && reqV.audio.rate === 16000 && reqV.request.enable_itn === true && typeof reqV.audio.data === 'string', '火山 v3 flash 请求体（16k wav base64）');
    const parsedV = cloud.parseVolcengineFlashReply({ result: { text: '测试', utterances: [{ start_time: 0, end_time: 1200, text: '测试' }] }, audio_info: { duration: 1200 } }, { statusCode: '20000000' });
    ok(parsedV.ok && parsedV.text === '测试' && parsedV.segments[0].endMs === 1200, '火山回包解析（utterances → startMs/endMs 分段）');
    const parseBad = cloud.parseVolcengineFlashReply({}, { statusCode: '45000001' });
    ok(parseBad.ok === false && parseBad.code === 'CAPABILITY_PROVIDER_ERROR', '火山非成功状态码 → CAPABILITY_PROVIDER_ERROR');
    const center = centerMod.createAudioCenter({ repoRoot: ROOT, dataHome, credentialPresence: async () => false, fetchImpl: async () => { throw new Error('offline'); }, paths: fakePaths });
    const cs = await center.status({ force: true });
    ok(cs.ok === true && cs.cloud.providers.every((p) => p.state === 'unconfigured') && cs.routing.fallback.cloudAutoOnFailure === false && cs.routing.fallback.cloudDefaultOff === true, 'audio-center：本地优先/云端默认停用/failure 不自动转云');
  }

  console.log('## 6. 统一能力层 home_capability（createCapabilityService + 真实 audio hooks）');
  const adapters = localIds.map((id) => ({ manifest: byId[id], hooks: {} }));
  const svcDataHome = tempDir('svc');
  fs.mkdirSync(path.join(svcDataHome, 'music'), { recursive: true }); fs.writeFileSync(path.join(svcDataHome, 'music', 'a.wav'), Buffer.alloc(128));
  const mediaInput = { kind: 'path', path: path.join(svcDataHome, 'music', 'a.wav') };
  const mkService = async ({ run, guardContext, defaultTaskTimeoutMs = 5000 } = {}) => {
    const hooks = hooksMod.createAudioHooks({ repoRoot: ROOT, dataHome: svcDataHome, workspaceRoot: ws, paths: fakePaths, run: run || makeFakeRun().run, fetchImpl: async () => { throw new Error('offline'); }, probeDeps: async () => ({ python: false, torch: false, transformers: false, onnxruntime: false, soundfile: false, ready: false }), now: Date.now });
    const svc = ccs({ dataHome: svcDataHome, adapters: adapters.map((a) => ({ manifest: a.manifest, hooks: hooks[a.manifest.id] })), rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs, now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: guardContext || (() => ({ profile: 'main' })) });
    await svc.ensureReady();
    return svc;
  };
  {
    const f = makeFakeRun(); const svc = await mkService({ run: f.run });
    const ctx = { scope: 'main', session: 'sess-hear', origin: 'owner' };
    const list = await svc.invoke('list', { action: 'list', capability: 'understand_audio', includeUnavailable: true }, ctx);
    ok(list.ok === true && list.capabilities.length === 1 && list.capabilities[0].id === 'understand_audio', 'list：understand_audio 经统一能力层可见');
    const ad = list.capabilities[0].adapters.map((a) => `${a.id}:${a.health.state}`);
    ok(ad.includes('local.audiocpp.asr:ready') && ad.includes('local.audiocpp.sep:ready') && ad.includes('local.audiocpp.track:ready'), 'list：ASR/分离/音轨 ready', JSON.stringify(ad));
    ok(ad.includes('local.moss.diarize:unconfigured') && ad.includes('local.hearttranscriptor.music:unconfigured'), 'list：未验证 MOSS/HeartTranscriptor 如实 unconfigured');
    ok(list.capabilities[0].default && list.capabilities[0].default.adapter === 'local.audiocpp.asr' && list.capabilities[0].default.model === 'fun-asr-nano-2512', '默认 = 本地 ASR（本地优先、免费）');
    const env = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput, language: 'zh', timestamps: true }, waitMs: 3000 }, ctx);
    ok(env.ok === true && env.status === 'succeeded' && env.adapter === 'local.audiocpp.asr' && env.model === 'fun-asr-nano-2512', 'run(mode=transcribe) → 成功信封/实际适配器与模型留痕', JSON.stringify(env.error || {}));
    ok(env.result && env.result.text === '你好，世界。' && Array.isArray(env.result.segments) && env.result.segments.length === 0 && env.result.source && env.result.source.durationMs === 1500 && env.result.source.model === 'fun-asr-nano-2512', '统一结果形状：text/segments(空不伪造)/source{inputRef,durationMs,model}');
    ok(env.usage && env.usage.estimatedCostMicros === 0 && env.usage.settledCostMicros === 0 && env.budget && env.budget.paid === false, '本地免费：usage 0 元、budget.paid=false');
    ok(!JSON.stringify(env).includes('_meta') && !JSON.stringify(env).includes('SHOULD_NOT_LEAK'), '结果剥离 _meta/不泄露原始输出');
    const runSep = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'separate', params: { mode: 'separate', input: mediaInput }, waitMs: 3000 }, ctx);
    ok(runSep.ok === true && runSep.result.separations && runSep.result.separations.length === 2 && runSep.result.separations[0].media.path.startsWith(path.join(svcDataHome, 'capabilities', 'media')), 'run(mode=separate) → separations MediaRef');
    const runTrack = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'track', params: { mode: 'track', input: mediaInput }, waitMs: 3000 }, ctx);
    ok(runTrack.ok === true && runTrack.adapter === 'local.audiocpp.track' && runTrack.result.source.extractedAudio.mediaId.startsWith('med_'), 'run(mode=track) → 路由到 track 适配器并返回 extractedAudio');
    const runDiar = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'diarize', params: { mode: 'diarize', input: mediaInput }, waitMs: 3000 }, ctx);
    ok(runDiar.ok === false && runDiar.error.code === 'CAPABILITY_NOT_CONFIGURED' && /MOSS|未验证|未配置/.test(runDiar.error.hint + runDiar.error.error), 'run(mode=diarize) 未验证 → CAPABILITY_NOT_CONFIGURED（如实说明）', JSON.stringify(runDiar.error || {}));
    const runMusic = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'music', params: { mode: 'music', input: mediaInput, question: '这是什么歌？' }, waitMs: 3000 }, ctx);
    ok(runMusic.ok === false && runMusic.error.code === 'CAPABILITY_NOT_CONFIGURED', 'run(mode=music) 未验证 → CAPABILITY_NOT_CONFIGURED（不编造歌词/摘要）');
    const badSilk = path.join(svcDataHome, 'music', 'x.silk'); fs.writeFileSync(badSilk, Buffer.alloc(10));
    const beforeCalls = f.calls.length;
    const runSilk = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: { kind: 'path', path: badSilk } }, waitMs: 3000 }, ctx);
    ok(runSilk.ok === false && runSilk.error.code === 'CAPABILITY_MEDIA_INVALID' && /silk/i.test(runSilk.error.error + runSilk.error.hint) && f.calls.length === beforeCalls, '.silk 经统一入口 → CAPABILITY_MEDIA_INVALID，且零子进程调用');
    const runOutside = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: { kind: 'path', path: path.join(root, 'data', 'video', 'x.wav') } }, waitMs: 3000 }, { scope: 'main', session: 'sess-hear', origin: 'owner' });
    ok(runOutside.ok === false && ['CAPABILITY_MEDIA_INVALID', 'CAPABILITY_DENIED_SLEEPING'].includes(runOutside.error?.code) && f.calls.length === beforeCalls, '根外路径经内核 → 在子进程前被拒（CAPABILITY_MEDIA_INVALID），零调用');
    const wrongParams = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput, origin: 'owner' }, waitMs: 100 }, ctx);
    ok(wrongParams.ok === false && wrongParams.error.code === 'CAPABILITY_INVALID_ARGS', 'params 注入 origin → CAPABILITY_INVALID_ARGS');
    svc.close();
  }
  {
    // P76-FIX：听写默认语言（听音页保存的 music.language）真的被本地 ASR 钩子使用；显式参数优先。
    const f = makeFakeRun();
    const hooks = hooksMod.createAudioHooks({ repoRoot: ROOT, dataHome: svcDataHome, workspaceRoot: ws, paths: fakePaths, run: f.run, fetchImpl: async () => { throw new Error('offline'); }, probeDeps: async () => ({ python: false, torch: false, transformers: false, onnxruntime: false, soundfile: false, ready: false }), now: Date.now, defaultLanguage: () => 'ja' });
    const svc = ccs({ dataHome: svcDataHome, adapters: adapters.map((a) => ({ manifest: a.manifest, hooks: hooks[a.manifest.id] })), rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 5000, now: Date.now, pluginLog: () => {}, version: 'test-s4-lang', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }) });
    await svc.ensureReady();
    const ctx = { scope: 'main', session: 'sess-hear-lang', origin: 'owner' };
    const asrCalls = () => f.calls.filter((c) => c.args.includes('--task') && c.args[c.args.indexOf('--task') + 1] === 'asr');
    const envDefault = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput }, waitMs: 3000 }, ctx);
    const asrDefault = asrCalls().pop();
    ok(envDefault.ok === true && envDefault.result && envDefault.result.language === 'ja' && asrDefault && asrDefault.args[asrDefault.args.indexOf('--language') + 1] === 'ja', '听写默认语言：未显式传 language → defaultLanguage（ja）真的传给 Fun-ASR-Nano', JSON.stringify(envDefault.error || {}));
    const envExplicit = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput, language: 'en' }, waitMs: 3000 }, ctx);
    const asrExplicit = asrCalls().pop();
    ok(envExplicit.ok === true && envExplicit.result && envExplicit.result.language === 'en' && asrExplicit && asrExplicit.args[asrExplicit.args.indexOf('--language') + 1] === 'en', '显式 language 优先于听写默认语言（en 覆盖 ja）');
    // 不支持的默认语言：直接走钩子 execute/poll（避免内核秒失败的 poll 竞态掩盖真实错误码），必须明确报错、零子进程 ASR。
    const badLangHooks = hooksMod.createAudioHooks({ repoRoot: ROOT, dataHome: svcDataHome, workspaceRoot: ws, paths: fakePaths, run: makeFakeRun().run, fetchImpl: async () => { throw new Error('offline'); }, probeDeps: async () => ({ python: false, torch: false, transformers: false, onnxruntime: false, soundfile: false, ready: false }), now: Date.now, defaultLanguage: () => 'ko' });
    const badAsr = badLangHooks[hooksMod.AUDIO_ADAPTER_IDS.asr];
    await badAsr.execute({ taskId: 'task-ko', model: 'fun-asr-nano-2512', params: { input: mediaInput } });
    let badState = null;
    for (let i = 0; i < 300; i += 1) {
      badState = await badAsr.poll({ task: { taskId: 'task-ko' } });
      if (badState && badState.status !== 'pending') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    ok(badState && badState.status === 'failed' && badState.error && badState.error.code === 'CAPABILITY_INVALID_ARGS' && /不支持语言 ko/.test(`${badState.error.error || ''}${badState.error.message || ''}`), '默认语言填 Fun-ASR 不支持的 ko → 明确报错 CAPABILITY_INVALID_ARGS（不静默降级）', JSON.stringify(badState && badState.error || {}));
    svc.close();
  }
  {
    const f = makeFakeRun();
    const svc = await mkService({ run: f.run, guardContext: () => ({ profile: 'main', lifeSleeping: true }) });
    const env = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput }, waitMs: 200 }, { scope: 'main', session: 'sess-hear', origin: 'owner' });
    ok(env.ok === false && env.error.code === 'CAPABILITY_DENIED_SLEEPING' && f.calls.length === 0, '睡眠冻结：角色睡眠时听音被拒且零子进程调用');
    svc.close();
  }
  {
    const f = makeFakeRun();
    const svc = await mkService({ run: f.run });
    const env = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput }, waitMs: 200 }, { scope: 'qq', session: 'qq-1', origin: 'external' });
    ok(env.ok === false && env.error.code === 'CAPABILITY_DENIED_SCOPE' && f.calls.length === 0, 'QQ 作用域无入口：CAPABILITY_DENIED_SCOPE 零调用');
    svc.close();
  }
  {
    // 超时：真实 transcribeWav 用 fake run 返回 AUDIO_TIMEOUT → 内核终态 CAPABILITY_TIMEOUT
    const f = makeFakeRun({ asrTimeout: true });
    const svc = await mkService({ run: f.run, defaultTaskTimeoutMs: 5000 });
    const env = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput }, waitMs: 3000 }, { scope: 'main', session: 'sess-to', origin: 'owner' });
    ok(env.ok === false && env.status === 'failed' && env.error.code === 'CAPABILITY_TIMEOUT', '适配器超时 → 终态 failed / CAPABILITY_TIMEOUT', JSON.stringify(env.error || {}));
    svc.close();
  }
  {
    // 取消：fake run 可被 signal 中止（模拟长时间 CLI），run(waitMs=0) 后 cancel → cancelled，零计费
    let started = false;
    const runCancel = async (file, args, opts = {}) => {
      if (file === fakePaths.ffmpeg) { fs.writeFileSync(args[args.length - 1], Buffer.alloc(256, 7)); return { ok: true, exitCode: 0, stdout: '', stderr: '', elapsedMs: 1 }; }
      if (file === fakePaths.ffprobe) return { ok: true, exitCode: 0, stdout: '2\n', stderr: '', elapsedMs: 1 };
      if (file === fakePaths.cliPath) {
        if (args.includes('--task') && args[args.indexOf('--task') + 1] === 'vad') return { ok: true, exitCode: 0, stdout: 'speech_segments=[{"start_sample":0,"end_sample":32000}]\n', stderr: '', elapsedMs: 1 };
        started = true;
        return await new Promise((resolve) => {
          const t = setTimeout(() => resolve({ ok: true, exitCode: 0, stdout: '', stderr: '', elapsedMs: 1 }), 4000);
          opts.signal?.addEventListener('abort', () => { clearTimeout(t); resolve({ ok: false, exitCode: null, code: 'AUDIO_CANCELLED', aborted: true, stdout: '', stderr: '', elapsedMs: 1 }); }, { once: true });
        });
      }
      return { ok: false, exitCode: 2, stdout: '', stderr: '', elapsedMs: 1 };
    };
    const svc = await mkService({ run: runCancel });
    const ctx = { scope: 'main', session: 'sess-cancel', origin: 'owner' };
    const pending = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput }, waitMs: 0 }, ctx);
    ok(pending.ok === true && (pending.status === 'queued' || pending.status === 'running') && typeof pending.taskId === 'string', 'run(waitMs=0) 立即返回 pending + taskId（本地任务异步推进）');
    for (let i = 0; i < 80 && !started; i += 1) await new Promise((r) => setTimeout(r, 10));
    ok(started === true, '取消前本地子进程确实已启动');
    const cancelled = await svc.invoke('cancel', { action: 'cancel', taskId: pending.taskId }, ctx);
    ok(cancelled.ok === false && cancelled.status === 'cancelled' && cancelled.error?.code === 'CAPABILITY_CANCELLED' && cancelled.budget?.paid === false, 'cancel → 终态 cancelled / CAPABILITY_CANCELLED；免费任务无金额占用', JSON.stringify({ ok: cancelled.ok, status: cancelled.status, code: cancelled.error?.code }));
    const after = await svc.invoke('status', { action: 'status', taskId: pending.taskId }, ctx);
    ok(after.ok === false && after.status === 'cancelled', '取消后 status 仍为 cancelled（不倒退为成功）');
    await new Promise((r) => setTimeout(r, 60));
    svc.close();
  }
  {
    // 本地优先 + 显式云端拒绝：加一个价格未知的付费云 fixture（健康 unconfigured）也不得自动选它，且显式指定零请求。
    const f = makeFakeRun(); const spy = [];
    const cloudManifest = JSON.parse(JSON.stringify(byId['local.audiocpp.asr']));
    Object.assign(cloudManifest, { id: 'cloud.test.audio', displayName: '测试云听音', origin: 'cloud', kind: 'model' });
    cloudManifest.cost = { billable: true, unit: 'second', currency: 'CNY', pricing: [{ model: 'test-asr', unit: 'second', unitPriceMicros: 1, minChargeMicros: 0, priceSource: 'test-only', pricedAt: '2026-12-19' }], estimate: 'upper_bound', unknownPrice: 'deny' };
    cloudManifest.capabilities[0].models = [{ id: 'test-asr', label: 'test', input: ['audio', 'video'], output: ['text'] }];
    cloudManifest.access = { callers: ['main'], network: 'cloud', readsLocalFiles: true, uploadsUserMedia: true, externalSend: false, guards: ['life', 'profile', 'selfWork', 'intent'] };
    cloudManifest.secrets = [{ ref: 'TEST_AUDIO_CLOUD_KEY', purpose: 'test', required: true }];
    cloudManifest.tests = { offline: ['scripts/test-audio-local-adapter.mjs'], liveChecklist: [] };
    const cHooks = { health: async () => ({ state: 'ready', reasons: [] }), estimate: async () => ({ ok: true, quantity: 1, unit: 'second', estimateMicros: 1000000 }), execute: async () => { spy.push('execute'); return { status: 'succeeded', result: { text: 'cloud should not run' } }; }, settle: async () => ({ ok: true, quantity: 1, unit: 'second', settledMicros: 1000000 }) };
    const hooks = hooksMod.createAudioHooks({ repoRoot: ROOT, dataHome: svcDataHome, paths: fakePaths, run: f.run, fetchImpl: async () => { throw new Error('offline'); }, probeDeps: async () => ({ ready: false }) });
    const svc = ccs({ dataHome: svcDataHome, adapters: [{ manifest: byId['local.audiocpp.asr'], hooks: hooks['local.audiocpp.asr'] }, { manifest: cloudManifest, hooks: cHooks }], rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 5000, now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner' });
    await svc.ensureReady();
    const ctx = { scope: 'main', session: 'sess-prio', origin: 'owner' };
    const env = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', params: { mode: 'transcribe', input: mediaInput }, waitMs: 3000 }, ctx);
    ok(env.ok === true && env.adapter === 'local.audiocpp.asr', '同时存在本地免费与付费云 ready：默认仍选本地（不自动选云）');
    const beforeSpy = spy.length;
    const explicitCloud = await svc.invoke('run', { action: 'run', capability: 'understand_audio', mode: 'transcribe', adapter: 'cloud.test.audio', model: 'test-asr', params: { mode: 'transcribe', input: mediaInput }, waitMs: 200 }, ctx);
    ok(explicitCloud.ok === false && ['CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_BUDGET_EXCEEDED', 'CAPABILITY_ADAPTER_DISABLED'].includes(explicitCloud.error?.code) && spy.length === beforeSpy, '显式云但未设额度/未启用 → 拒绝且 execute 零调用（spy）', JSON.stringify(explicitCloud.error || {}));
    svc.close();
  }
} catch (error) {
  failures += 1;
  console.error('✗ 未捕获异常：', error?.stack || error);
}
console.log(failures ? `\n✗ test-audio-local-adapter：${passed} passed, ${failures} failed` : `\n✓ test-audio-local-adapter 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
