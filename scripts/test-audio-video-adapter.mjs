#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S4 G4-FIX：本地观影适配器 local.video.pipeline 离线测试（临时数据根 + 本机 ffmpeg 合成小 mp4；零外网/零付费/零旧库写入）。
 * 覆盖：manifest/发现；统一能力层 list/run summarize/ask/transcript/frames；字幕分段时间码；ask 引用+真实关键帧 MediaRef；frames MediaRef 落盘；
 *       无字幕/无转写时不编造；ask 缺 question/越界/非视频→结构化错误；睡眠冻结；取消（fake runner 挂起）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0; let failures = 0;
function ok(cond, label, extra = '') { if (cond) passed += 1; else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); } }
function tempDir(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-s4-${tag}-`)); if (!path.basename(d).startsWith('genzai-')) throw new Error('tmp'); return d; }
function rmTemp(d) { try { if (d && path.basename(d).startsWith('genzai-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }

const tmp = tempDir('video');
try {
  const { validateManifest } = await import('../src/capabilities/index.js');
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { discoverBuiltinAdapters } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/loader.js');
  const { createVideoHooks, VIDEO_ADAPTER_ID } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/video-hooks.js');
  const local = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/audio-local.js');
  const videoLocal = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/video-local.js');

  console.log('## 1. manifest / 发现');
  const found = await discoverBuiltinAdapters({ repoRoot: ROOT });
  const ids = found.adapters.map((a) => a.manifest.id);
  ok(ids.includes('local.video.pipeline'), '生产发现含 local.video.pipeline', JSON.stringify(found.rejected));
  const manifest = found.adapters.find((a) => a.manifest.id === 'local.video.pipeline').manifest;
  ok(validateManifest(manifest, { adapterId: 'local.video.pipeline' }).ok === true, 'local.video.pipeline manifest v1 合法');
  const cap = manifest.capabilities[0];
  ok(cap.id === 'understand_video' && cap.modes.join(',') === 'summarize,ask,transcript,frames', '声明 understand_video 的 summarize/ask/transcript/frames 四模式');
  ok(manifest.origin === 'local' && manifest.cost.billable === false && manifest.access.network === 'none' && manifest.access.readsLocalFiles === true && manifest.access.uploadsUserMedia === false && manifest.access.externalSend === false, '本地免费/不联网/不自动外发/只读白名单本地文件');
  ok(manifest.tests.offline.includes('scripts/test-audio-video-adapter.mjs') && fs.existsSync(path.join(ROOT, 'scripts/test-audio-video-adapter.mjs')), 'tests.offline 指向本测试');
  ok(VIDEO_ADAPTER_ID === 'local.video.pipeline', 'hooks 适配器 id 一致');

  console.log('## 2. 临时数据根：合成 mp4 + 同名字幕');
  const dataHome = path.join(tmp, 'data'); const ws = path.join(tmp, 'ws');
  for (const d of [path.join(dataHome, 'video'), path.join(dataHome, 'music'), path.join(dataHome, 'capabilities/media'), path.join(ws, 'materials')]) fs.mkdirSync(d, { recursive: true });
  const paths = local.resolveAudioPaths({ repoRoot: ROOT, env: process.env });
  const ffmpeg = paths.ffmpeg;
  const mp4 = path.join(dataHome, 'video', 'demo.mp4');
  const syn = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-shortest', mp4], { encoding: 'utf8' });
  ok(syn.status === 0 && fs.existsSync(mp4) && fs.statSync(mp4).size > 1000, '本机 ffmpeg 合成 2s 小 mp4（160x90 mpeg4+aac）', String(syn.stderr || '').slice(0, 200));
  fs.writeFileSync(path.join(dataHome, 'video', 'demo.srt'), '1\n00:00:00,000 --> 00:00:01,000\n第一句：欢迎来到本地观影。\n\n2\n00:00:01,000 --> 00:00:01,900\n第二句：今天天气真好。\n', 'utf8');
  const input = { kind: 'path', path: mp4 };
  const hooks = createVideoHooks({ repoRoot: ROOT, dataHome, workspaceRoot: ws, env: process.env, paths, now: Date.now });
  const mkSvc = async ({ run, guardContext, defaultTaskTimeoutMs = 15000 } = {}) => {
    const h = run ? createVideoHooks({ repoRoot: ROOT, dataHome, workspaceRoot: ws, env: process.env, paths, run, now: Date.now }) : hooks;
    const svc = createCapabilityService({ dataHome, adapters: [{ manifest, hooks: h[VIDEO_ADAPTER_ID] }], rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs, now: Date.now, pluginLog: () => {}, version: 'test-s4', resolveOrigin: () => 'owner', guardContext: guardContext || (() => ({ profile: 'main' })) });
    await svc.ensureReady();
    return svc;
  };
  const ctx = { scope: 'main', session: 'sess-video', origin: 'owner' };

  console.log('## 3. 统一能力层：list / summarize / transcript / ask / frames');
  {
    const svc = await mkSvc();
    const list = await svc.invoke('list', { action: 'list', capability: 'understand_video' }, ctx);
    ok(list.ok === true && list.capabilities.length === 1 && list.capabilities[0].id === 'understand_video', 'list：understand_video 经统一能力层可见');
    const ad = list.capabilities[0].adapters[0];
    ok(ad.id === 'local.video.pipeline' && ad.health.state === 'ready' && ad.models.includes('local-video-pipeline'), 'list：local.video.pipeline health=ready、模型可见；默认本地免费', JSON.stringify(ad.health));
    ok(list.capabilities[0].default && list.capabilities[0].default.adapter === 'local.video.pipeline', '默认 = local.video.pipeline（本地优先、0 元）');
    const sum = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'summarize', params: { mode: 'summarize', input }, waitMs: 8000 }, ctx);
    ok(sum.ok === true && sum.status === 'succeeded' && sum.adapter === 'local.video.pipeline' && sum.model === 'local-video-pipeline', 'run(summarize) → 成功信封/适配器与模型留痕', JSON.stringify(sum.error || {}));
    ok(sum.result && typeof sum.result.text === 'string' && sum.result.text.includes('第一句') && sum.result.text.includes('第二句') && sum.result.summary === sum.result.text && sum.result.text.includes('时长 2.0 秒'), 'summarize：基于字幕材料生成可追溯抽取摘要（含时长/两段内容）');
    ok(Array.isArray(sum.result.segments) && sum.result.segments.length === 2 && sum.result.segments[0].startMs === 0 && sum.result.segments[0].endMs === 1000 && sum.result.segments[1].startMs === 1000 && sum.result.segments[1].endMs === 1900, 'summarize：返回字幕时间码分段 startMs/endMs（不伪造）');
    ok(sum.result.source && sum.result.source.inputRef === 'path:demo.mp4' && sum.result.source.durationMs >= 1900 && sum.result.source.transcriptSource === 'sidecar.srt', 'summarize：source 带 inputRef/durationMs/transcriptSource=sidecar.srt');
    ok(sum.usage && sum.usage.estimatedCostMicros === 0 && sum.usage.settledCostMicros === 0 && sum.budget && sum.budget.paid === false, '本地免费：usage 0 元、budget.paid=false');
    const tr = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'transcript', params: { mode: 'transcript', input }, waitMs: 8000 }, ctx);
    ok(tr.ok === true && tr.result.text.includes('第一句') && tr.result.text.includes('第二句') && tr.result.segments.length === 2 && tr.result.segments[1].text.includes('今天天气真好'), 'run(transcript) → 字幕文本 + 时间码 segments');
    const ask = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'ask', params: { mode: 'ask', input, question: '第二句说了什么？', maxFrames: 1 }, waitMs: 12000 }, ctx);
    ok(ask.ok === true && ask.status === 'succeeded', 'run(ask) → 成功', JSON.stringify(ask.error || {}));
    ok(ask.result && Array.isArray(ask.result.citations) && ask.result.citations.length >= 1 && ask.result.citations[0].timeMs === 1000 && ask.result.citations[0].text.includes('第二句'), 'ask：按问题关键词命中带时间码引用（timeMs=1000 的第二句）');
    ok(ask.result.text.includes('[00:01') && ask.result.text.includes('第二句') && Array.isArray(ask.result.segments) && ask.result.segments[0].startMs === 1000, 'ask：答案文本来自材料证据行（带时间码），不编造');
    const fr = ask.result.frames && ask.result.frames[0];
    ok(Array.isArray(ask.result.frames) && ask.result.frames.length === 1 && fr.timeMs === 1000 && fr.media && /^med_/.test(fr.media.mediaId) && fr.media.kind === 'image' && fr.media.mime === 'image/jpeg', 'ask：返回 1 张真实关键帧，按内核 MediaRef（image/jpeg、med_…）输出');
    ok(fr.media.path.startsWith(path.join(dataHome, 'capabilities', 'media')) && fs.existsSync(fr.media.path) && fs.statSync(fr.media.path).size > 100 && /^[0-9a-f]{64}$/.test(fr.media.sha256) && fr.media.provenance.adapter === 'local.video.pipeline', '关键帧 MediaRef 落 <DATA_HOME>/capabilities/media（含 bytes/sha256/path/provenance）');
    ok(!fs.existsSync(path.join(dataHome, 'video', 'shots')) && !fs.existsSync(path.join(dataHome, 'video', 'library.json')), '不改旧 data/video 片库/shots（只写 capabilities/media）');
    const frames = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'frames', params: { mode: 'frames', input, maxFrames: 2, startSec: 0, endSec: 2 }, waitMs: 15000 }, ctx);
    ok(frames.ok === true && Array.isArray(frames.result.frames) && frames.result.frames.length === 2 && frames.result.frames.every((f) => f.media && f.media.mediaId && fs.existsSync(f.media.path)), 'run(frames) → 等间隔 2 张真实关键帧 MediaRef 落盘');
    ok(frames.result.frames[0].timeMs === 0 && frames.result.frames[1].timeMs >= 1700 && frames.result.frames[1].timeMs <= 2000 && frames.result.frames[0].media.mediaId !== frames.result.frames[1].media.mediaId, 'frames：时间点按窗口等间隔（0ms 到接近 2000ms，避开 EOF 抖动）且各自独立 MediaRef');
    // 再以 MediaRef 消费（关键帧不是视频，应被 understand_video 拒绝为媒体不合法；证明 mediaRef 解析走同一受控索引）
    const asVideo = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'summarize', params: { mode: 'summarize', input: { kind: 'mediaRef', id: fr.media.mediaId } }, waitMs: 3000 }, ctx);
    ok(asVideo.ok === false && asVideo.error?.code === 'CAPABILITY_MEDIA_INVALID', 'mediaRef 指向图片 → understand_video 拒绝（只接受视频），MediaRef 索引受控解析');
    // 错误/越界/睡眠/参数
    const noQ = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'ask', params: { mode: 'ask', input }, waitMs: 300 }, ctx);
    ok(noQ.ok === false && noQ.error?.code === 'CAPABILITY_INVALID_ARGS' && /question/.test(JSON.stringify(noQ.error)), 'ask 缺 question → CAPABILITY_INVALID_ARGS');
    const wavPath = path.join(dataHome, 'video', 'a.wav'); fs.writeFileSync(wavPath, Buffer.alloc(64));
    const audioIn = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'transcript', params: { mode: 'transcript', input: { kind: 'path', path: wavPath } }, waitMs: 3000 }, ctx);
    ok(audioIn.ok === false && audioIn.error?.code === 'CAPABILITY_MEDIA_INVALID' && /只接受视频/.test(String(audioIn.error.error)), '音频输入 → CAPABILITY_MEDIA_INVALID（understand_video 只接受视频）', JSON.stringify(audioIn.error || audioIn));
    const otherDir = tempDir('video-out'); const outside = path.join(otherDir, 'x.mp4'); fs.writeFileSync(outside, Buffer.alloc(100));
    const outR = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'summarize', params: { mode: 'summarize', input: { kind: 'path', path: outside } }, waitMs: 3000 }, ctx);
    ok(outR.ok === false && outR.error?.code === 'CAPABILITY_MEDIA_INVALID' && /允许的媒体根/.test(`${outR.error.hint || ''} ${outR.error.error || ''}`), '白名单根外路径 → CAPABILITY_MEDIA_INVALID（零任务副作用）', JSON.stringify(outR.error || outR));
    rmTemp(otherDir);
    svc.close();
  }
  {
    // 无字幕视频：本地转写若有文本则返回无时间码文本（segments:[]），若无则如实空/说明；都不编造
    const noSubDir = path.join(dataHome, 'video', 'nosub'); fs.mkdirSync(noSubDir, { recursive: true });
    const mp4b = path.join(noSubDir, 'tone.mp4'); fs.copyFileSync(mp4, mp4b);
    const svc = await mkSvc();
    const tr = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'transcript', params: { mode: 'transcript', input: { kind: 'path', path: mp4b } }, waitMs: 20000 }, ctx);
    ok(tr.ok === true && typeof tr.result.text === 'string' && Array.isArray(tr.result.segments), '无字幕 mp4 transcript → 成功/文本字符串/segments 数组');
    ok(tr.result.segments.length === 0, '无字幕且本地转写无时间码 → segments:[]（不伪造时间码）');
    if (tr.result.text) ok(tr.result.source.transcriptSource.startsWith('local-asr:') && tr.result.source.timestampsAvailable === false, '有本地转写文本时标注 local-asr 与 timestampsAvailable:false');
    else ok(tr.result.source.transcriptSource === 'none' && /没有|不|未/.test(String(tr.result.source.note || '')), '无文本时 source.transcriptSource=none 并带说明（不编造）');
    const sum = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'summarize', params: { mode: 'summarize', input: { kind: 'path', path: mp4b } }, waitMs: 20000 }, ctx);
    ok(sum.ok === true && typeof sum.result.summary === 'string' && sum.result.summary.includes('时长') && (tr.result.text ? sum.result.summary.includes('本地转写') : sum.result.summary.includes('无法生成内容摘要')), '无字幕 summarize：有转写→本地转写抽取摘要；无转写→如实说明仅时长', JSON.stringify(sum.result?.summary || '').slice(0, 160));
    if (!tr.result.text) { const ask = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'ask', params: { mode: 'ask', input: { kind: 'path', path: mp4b }, question: '讲了什么', maxFrames: 0 }, waitMs: 20000 }, ctx); ok(ask.ok === true && /无法根据视频内容回答/.test(ask.result.text) && ask.result.citations.length === 0, '无材料 ask → 如实无法回答、citations 空（不编造）'); }
    svc.close();
  }
  {
    const svc = await mkSvc({ guardContext: () => ({ profile: 'main', lifeSleeping: true }) });
    const env = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'summarize', params: { mode: 'summarize', input }, waitMs: 200 }, ctx);
    ok(env.ok === false && env.error?.code === 'CAPABILITY_DENIED_SLEEPING', '睡眠冻结 → DENIED_SLEEPING（零调用）');
    svc.close();
  }
  {
    // 取消：fake runner 让 ffmpeg 抽帧挂起，run(waitMs=0) 后 cancel → cancelled/charged:false
    let started = false;
    const hangRun = async (file, args, opts = {}) => {
      if (file === paths.ffprobe) return { ok: true, exitCode: 0, stdout: '2\n', stderr: '', elapsedMs: 1 };
      if (file === paths.ffmpeg) {
        if (args.includes('-f') || args.includes('lavfi')) return { ok: true, exitCode: 0, stdout: '', stderr: '', elapsedMs: 1 };
        started = true;
        return await new Promise((resolve) => { const t = setTimeout(() => resolve({ ok: true, exitCode: 0, stdout: '', stderr: '', elapsedMs: 1 }), 4000); opts.signal?.addEventListener('abort', () => { clearTimeout(t); resolve({ ok: false, exitCode: null, code: 'AUDIO_CANCELLED', aborted: true, stdout: '', stderr: '', elapsedMs: 1 }); }, { once: true }); });
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '', elapsedMs: 1 };
    };
    const svc = await mkSvc({ run: hangRun });
    const pending = await svc.invoke('run', { action: 'run', capability: 'understand_video', mode: 'frames', params: { mode: 'frames', input, maxFrames: 1 }, waitMs: 0 }, ctx);
    ok(pending.ok === true && (pending.status === 'queued' || pending.status === 'running') && typeof pending.taskId === 'string', 'run(waitMs=0) 立即返回 pending + taskId');
    for (let i = 0; i < 100 && !started; i += 1) await new Promise((r) => setTimeout(r, 10));
    ok(started === true, '取消前关键帧子进程已启动（fake runner 挂起）');
    const cancelled = await svc.invoke('cancel', { action: 'cancel', taskId: pending.taskId }, ctx);
    ok(cancelled.ok === false && cancelled.status === 'cancelled' && cancelled.error?.code === 'CAPABILITY_CANCELLED' && cancelled.budget?.paid === false, 'cancel → terminated cancelled/CAPABILITY_CANCELLED，免费任务无金额占用', JSON.stringify({ ok: cancelled.ok, status: cancelled.status, code: cancelled.error?.code }));
    await new Promise((r) => setTimeout(r, 50));
    svc.close();
  }
  {
    // 健康如实：用不存在的路径 + 假 deps 探活 → unconfigured（不报 ready）
    const badPaths = { ...paths, cliPath: path.join(tmp, 'missing-cli.exe'), asrModel: path.join(tmp, 'missing.gguf') };
    const fakeRun = async () => ({ ok: false, exitCode: 1, stdout: '', stderr: '', elapsedMs: 1 });
    const st = await videoLocal.videoStackStatus({ repoRoot: ROOT, env: process.env, paths: badPaths, run: fakeRun });
    ok(st.state === 'unconfigured' && st.reasons.some((r) => r.code === 'VIDEO_ASR_NOT_READY'), '缺本地转写依赖 → health unconfigured（原因 VIDEO_ASR_NOT_READY）');
    const badPaths2 = { ...paths, ffmpeg: path.join(tmp, 'noffmpeg.exe'), ffprobe: path.join(tmp, 'noffprobe.exe') };
    const st2 = await videoLocal.videoStackStatus({ repoRoot: ROOT, env: process.env, paths: badPaths2, run: fakeRun });
    ok(st2.state === 'unconfigured' && st2.reasons.some((r) => r.code === 'VIDEO_FFMPEG_MISSING'), '缺 ffmpeg/ffprobe → health unconfigured（原因 VIDEO_FFMPEG_MISSING）');
  }
} catch (error) {
  failures += 1;
  console.error('✗ 未捕获异常：', error?.stack || error);
} finally {
  rmTemp(tmp);
}
console.log(failures ? `\n✗ test-audio-video-adapter：${passed} passed, ${failures} failed` : `\n✓ test-audio-video-adapter 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
