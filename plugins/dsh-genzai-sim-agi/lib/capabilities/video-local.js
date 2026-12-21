/**
 * @file lib/capabilities/video-local.js
 * @role P76-S4 G4-FIX：本地观影 `understand_video` 的受控实现（local.video.pipeline）——包住现有本地视频/字幕/关键帧/本地转写能力：
 *       summarize（时长+字幕/本地转写生成可追溯摘要，不调 LLM、不编造）、ask（问题→带时间码证据/引用 + 真实关键帧 MediaRef）、
 *       transcript（同名 sidecar 字幕分段优先，否则本地 Fun-ASR 转写文本；无时间码不伪造 segments）、frames（ffmpeg 抽帧→受控 image MediaRef）。
 * @exports videoStackStatus, summarizeVideo, askVideo, transcriptVideo, framesVideo, extractVideoFrame
 * @note 只读受控视频（白名单根/mediaRef）；不访问 B站/外网、不调付费云、不改旧 data/video 片库/笔记；新产物只落 <DATA_HOME>/capabilities/media（MediaRef）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveControlledMedia, storeArtifact, withTempDir, domainError } from './audio-media.js';
import { resolveAudioPaths, probeDurationMs, runProcess, readAudioStackStatus } from './audio-local.js';
import { loadSubtitleFile } from '../../tools/lib/video/subtitles.mjs';
import { extractKeywords } from '../../tools/lib/video/qa.mjs';

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.flv', '.ts', '.wmv', '.3gp', '.m4v', '.mpeg', '.mpg', '.webm']);

/** 只读视频栈状态：ffmpeg/ffprobe 必须；本地转写（Fun-ASR）用于无字幕视频（字幕 sidecar 可独立工作，但 health 要求转写可用才算完整 ready）。 */
export async function videoStackStatus({ repoRoot = '', env = process.env, paths = resolveAudioPaths({ repoRoot, env }), run = runProcess, fetchImpl } = {}) {
  const st = await readAudioStackStatus({ repoRoot, env, paths, run, fetchImpl });
  const ffmpeg = st.summary.track === 'ready';
  const asr = st.models.asr.state === 'ready';
  if (ffmpeg && asr) return { state: 'ready', reasons: [], ffmpeg, asr, paths };
  const reasons = [];
  if (!ffmpeg) reasons.push({ code: 'VIDEO_FFMPEG_MISSING', hint: '缺少 ffmpeg/ffprobe，无法读时长/抽关键帧/抽音轨' });
  if (!asr) reasons.push({ code: 'VIDEO_ASR_NOT_READY', hint: '本地转写（Fun-ASR-Nano/audiocpp_cli）未就绪：无字幕视频不能转写；有同名 .srt/.vtt 的视频仍可试' });
  return { state: 'unconfigured', reasons, ffmpeg, asr, paths };
}

function requireVideoInput({ input, dataHome, workspaceRoot, paths }) {
  const media = resolveControlledMedia({ input, dataHome, workspaceRoot, maxBytes: paths?.maxBytes });
  if (!media.ok) throw media.error;
  if (!VIDEO_EXTS.has(media.ext)) throw domainError('CAPABILITY_MEDIA_INVALID', `understand_video 只接受视频输入（收到 ${media.ext}）`, '把音频改用 understand_audio；视频支持 mp4/mov/mkv/avi/flv/ts/wmv/3gp/m4v/mpeg/webm');
  return media;
}

/** 读同名 sidecar 字幕（只读，不写文件、不移动）。返回 {ok, segments:[{startMs,endMs,text}], text, source} 或 null。 */
export function readSidecarSubtitles(absPath) {
  const dir = path.dirname(absPath); const base = path.basename(absPath, path.extname(absPath));
  for (const ext of ['.srt', '.vtt', '.ass']) {
    const f = path.join(dir, `${base}${ext}`);
    let exists = false;
    try { exists = fs.statSync(f).isFile(); } catch {}
    if (!exists) continue;
    const loaded = loadSubtitleFile(f);
    if (!loaded?.ok || !Array.isArray(loaded.lines) || !loaded.lines.length) continue;
    const segments = loaded.lines.map((ln) => {
      const from = Number(ln?.from ?? ln?.start ?? ln?.t ?? 0);
      const to = Number(ln?.to ?? ln?.end ?? from);
      const text = String(ln?.text ?? '').trim();
      return { startMs: Math.max(0, Math.round(from * 1000)), endMs: Math.max(0, Math.round(to * 1000)), text };
    }).filter((s) => s.text);
    if (!segments.length) continue;
    return { ok: true, segments, text: segments.map((s) => s.text).join('\n'), source: `sidecar${ext}` };
  }
  return null;
}

/** 收集材料：时长 + 字幕分段/本地 ASR 文本。返回 {durationMs, segments, text, transcriptSource, noTimestamps, extractedAudio?}。 */
export async function collectVideoMaterial({ absPath, mediaRef = '', dataHome, workspaceRoot, paths, run = runProcess, signal = null, language = '', log = () => {} } = {}) {
  const durationMs = await probeDurationMs(absPath, { paths, run });
  const subs = readSidecarSubtitles(absPath);
  if (subs) return { durationMs, segments: subs.segments, text: subs.text, transcriptSource: subs.source, noTimestamps: false };
  // 无字幕：本地 Fun-ASR 转写（不出网、无付费；模型/转写不可用则如实空材料，不编造）
  let asrOk = false; let r = null;
  try {
    const local = await import('./audio-local.js');
    if (fs.existsSync(paths.cliPath) && fs.existsSync(paths.asrModel) && fs.existsSync(paths.ffmpeg)) {
      asrOk = true;
      r = await local.transcribeFile({ input: { kind: 'path', path: absPath }, dataHome, workspaceRoot, language, paths, run, signal, log });
    }
  } catch (error) {
    if (error?.code === 'CAPABILITY_TIMEOUT' || error?.code === 'CAPABILITY_CANCELLED') throw error;
    asrOk = false; r = null;
  }
  if (asrOk && r?.ok && String(r.text || '').trim()) {
    return { durationMs: durationMs || Number(r.source?.durationMs) || 0, segments: [], text: String(r.text).trim(), transcriptSource: `local-asr:${r.source?.model || 'fun-asr-nano-2512'}`, noTimestamps: true, extractedAudio: r.source?.extractedAudio || null };
  }
  return { durationMs, segments: [], text: '', transcriptSource: 'none', noTimestamps: false, reason: asrOk ? '本地转写没有识别到文本' : '没有同名字幕，且本地转写未就绪', mediaRef };
}

function baseSource(media, m, extra = {}) {
  return {
    inputRef: media.sourceRef || media.mediaId || '',
    inputKind: media.kind === 'audio' ? 'audio' : 'video',
    durationMs: m.durationMs || 0,
    transcriptSource: m.transcriptSource,
    ...(m.noTimestamps ? { timestampsAvailable: false } : {}),
    ...(m.extractedAudio ? { extractedAudio: m.extractedAudio } : {}),
    ...(m.reason ? { note: m.reason } : {}),
    ...extra,
  };
}

function fmtTime(ms) { const s = Math.max(0, Math.round(ms / 1000)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }

/** summarize：给定受控视频→已有字幕/本地转写材料生成可追溯摘要（抽取式，不调用任何生成模型，不编造）。 */
export async function summarizeVideo({ input, dataHome, workspaceRoot, paths = resolveAudioPaths({}), run = runProcess, signal = null, language = '' } = {}) {
  const media = requireVideoInput({ input, dataHome, workspaceRoot, paths });
  const m = await collectVideoMaterial({ absPath: media.absPath, mediaRef: media.sourceRef, dataHome, workspaceRoot, paths, run, signal, language });
  const dur = m.durationMs ? `时长 ${(m.durationMs / 1000).toFixed(1)} 秒。` : '时长未知。';
  let summary;
  if (m.segments.length) {
    const shown = m.segments.slice(0, 8).map((s) => `[${fmtTime(s.startMs)}] ${s.text}`).join('\n');
    summary = `${dur}材料来源：同名字幕（${m.segments.length} 段，带时间码）。开头/要点：\n${shown}${m.segments.length > 8 ? `\n…还有 ${m.segments.length - 8} 段（见 transcript）` : ''}`;
  } else if (m.text) {
    summary = `${dur}材料来源：本地转写（无时间码，仅原文提取，未做语义改写）。内容：\n${m.text.slice(0, 1200)}${m.text.length > 1200 ? '\n…（已截断，完整见 transcript）' : ''}`;
  } else {
    summary = `${dur}没有可用的字幕或本地转写材料，无法生成内容摘要（不编造视频内容）。`;
  }
  return { ok: true, text: summary, summary, segments: m.segments, source: baseSource(media, m), _meta: { mode: 'summarize', durationMs: m.durationMs, transcriptSource: m.transcriptSource } };
}

/** transcript：能拿到字幕则返回带时间码分段；否则本地转写文本（segments:[]，不伪造时间码）；都没有则空文本+说明。 */
export async function transcriptVideo({ input, dataHome, workspaceRoot, paths = resolveAudioPaths({}), run = runProcess, signal = null, language = '' } = {}) {
  const media = requireVideoInput({ input, dataHome, workspaceRoot, paths });
  const m = await collectVideoMaterial({ absPath: media.absPath, mediaRef: media.sourceRef, dataHome, workspaceRoot, paths, run, signal, language });
  const text = m.text || m.segments.map((s) => s.text).join('\n') || '';
  return { ok: true, text, segments: m.segments, ...(m.noTimestamps ? {} : {}), source: baseSource(media, m), _meta: { mode: 'transcript', durationMs: m.durationMs, transcriptSource: m.transcriptSource } };
}

/** 从视频在 atMs 处抽 1 张真实关键帧到 temp 并落受控 image MediaRef（只落 <DATA_HOME>/capabilities/media）。 */
export async function extractVideoFrame({ srcPath, atMs = 0, workDir, paths, run = runProcess, signal = null, dataHome, workspaceRoot, taskId = '', now = Date.now } = {}) {
  if (!fs.existsSync(paths.ffmpeg)) throw domainError('CAPABILITY_NOT_CONFIGURED', '缺少 ffmpeg，无法抽关键帧');
  const out = path.join(workDir, `frame-${Math.max(0, Math.round(atMs))}.jpg`);
  const ss = (Math.max(0, Number(atMs) || 0) / 1000).toFixed(3);
  const r = await run(paths.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', ss, '-i', srcPath, '-frames:v', '1', '-q:v', '3', '-vf', "scale='min(1280,iw)':-2", out], { timeoutMs: 30000, signal, maxOutput: 65536 });
  if (!r.ok) {
    if (r?.aborted || r?.code === 'AUDIO_CANCELLED') throw domainError('CAPABILITY_CANCELLED', '关键帧抽取已取消');
    if (r?.timedOut || r?.code === 'AUDIO_TIMEOUT') throw domainError('CAPABILITY_TIMEOUT', '关键帧抽取超时');
    throw domainError('CAPABILITY_PROVIDER_ERROR', `关键帧抽取失败（退出码 ${r?.exitCode ?? '未知'}）`, '确认视频在对应时间点有画面且编码可被 ffmpeg 解码');
  }
  let bytes = 0; try { bytes = fs.statSync(out).size; } catch {}
  if (!bytes) throw domainError('CAPABILITY_PROVIDER_ERROR', '关键帧抽取结果为空', '换一个时间点或检查视频');
  const ref = storeArtifact({ dataHome, workspaceRoot, srcPath: out, kind: 'image', mime: 'image/jpeg', ext: '.jpg', provenance: { adapter: 'local.video.pipeline', model: 'local-video-pipeline', taskId }, prefix: 'frame', now });
  return ref;
}

/** ask：问题→从字幕/转写里找证据行（带时间码引用）；抽 1 张真实关键帧（MediaRef）；绝不编造材料里没有的答案或时间码。 */
export async function askVideo({ input, question = '', dataHome, workspaceRoot, paths = resolveAudioPaths({}), run = runProcess, signal = null, language = '', maxFrames = 1, startSec = undefined, endSec = undefined, taskId = '', now = Date.now } = {}) {
  const q = String(question || '').trim();
  if (!q) throw domainError('CAPABILITY_INVALID_ARGS', 'ask 模式需要 question', '给具体问题（≤4000 字）');
  const media = requireVideoInput({ input, dataHome, workspaceRoot, paths });
  const m = await collectVideoMaterial({ absPath: media.absPath, mediaRef: media.sourceRef, dataHome, workspaceRoot, paths, run, signal, language });
  const duration = Math.max(0, Number(m.durationMs) || 0);
  let kws = [];
  try { kws = extractKeywords(q) || []; } catch { kws = []; }
  const kwList = (Array.isArray(kws) ? kws : []).map((k) => String(k).toLowerCase()).filter((k) => k.length >= 1);
  let citedSegments = []; let answerText = ''; let citations = [];
  if (m.segments.length) {
    const score = (s) => { const t = s.text.toLowerCase(); const n = kwList.filter((k) => t.includes(k)).length; return n; };
    const windowOk = (s) => (startSec === undefined || s.endMs >= Number(startSec) * 1000) && (endSec === undefined || s.startMs <= Number(endSec) * 1000);
    const pool = m.segments.filter(windowOk);
    const hits = pool.filter((s) => score(s) > 0);
    citedSegments = (hits.length ? hits : pool).slice(0, 12);
    citations = citedSegments.map((s) => ({ timeMs: s.startMs, text: s.text }));
    answerText = `根据视频字幕材料${hits.length ? '（与问题关键词相关的段落）' : '（材料里没有直接出现问题关键词，以下为时间窗内/全部字幕证据，未做推断）'}：\n`
      + citedSegments.map((s) => `[${fmtTime(s.startMs)}–${fmtTime(s.endMs)}] ${s.text}`).join('\n');
  } else if (m.text) {
    const sentences = m.text.split(/(?<=[。！？!?；;\n])/).map((s) => s.trim()).filter(Boolean);
    const hits = sentences.filter((s) => kwList.some((k) => s.toLowerCase().includes(k)));
    const picked = (hits.length ? hits : sentences).slice(0, 8);
    answerText = `根据本地转写材料（无时间码，仅原文证据，无法给出时间点）：\n${picked.join('\n')}`;
    citations = [];
  } else {
    answerText = '材料里没有可用的字幕或本地转写，无法根据视频内容回答这个问题（不编造答案）。';
  }
  const frames = [];
  let frameCount = Math.max(0, Math.min(4, Number.isFinite(Number(maxFrames)) ? Math.trunc(Number(maxFrames)) : 1));
  if (frameCount > 0 && fs.existsSync(paths.ffmpeg)) {
    let atMs = 0;
    if (citedSegments.length) atMs = Math.max(0, Number(citedSegments[0].startMs) || 0);
    else if (startSec !== undefined && Number.isFinite(Number(startSec))) atMs = Math.max(0, Number(startSec) * 1000);
    if (duration > 0) atMs = Math.min(atMs, Math.max(0, duration - 100));
    frameCount = Math.min(frameCount, 1); // ask 只取问题相关的 1 张真实帧（frames 模式可多张）
    await withTempDir({ prefix: 'genzai-hear-frames-' }, async (dir) => {
      const ref = await extractVideoFrame({ srcPath: media.absPath, atMs, workDir: dir, paths, run, signal, dataHome, workspaceRoot, taskId, now });
      frames.push({ timeMs: Math.round(atMs), media: ref });
    });
  }
  return {
    ok: true, text: answerText, ...(citedSegments.length ? { segments: citedSegments } : {}), citations, ...(frames.length ? { frames } : {}),
    source: baseSource(media, m, { question: q.slice(0, 200), ...(startSec !== undefined ? { startSec: Number(startSec) } : {}), ...(endSec !== undefined ? { endSec: Number(endSec) } : {}) }),
    _meta: { mode: 'ask', durationMs: m.durationMs, transcriptSource: m.transcriptSource },
  };
}

/** frames：按时间窗等间隔抽真实关键帧（最多 4 张）→ image MediaRef；不依赖转写。 */
export async function framesVideo({ input, dataHome, workspaceRoot, paths = resolveAudioPaths({}), run = runProcess, signal = null, maxFrames = 3, startSec = undefined, endSec = undefined, taskId = '', now = Date.now } = {}) {
  const media = requireVideoInput({ input, dataHome, workspaceRoot, paths });
  if (!fs.existsSync(paths.ffmpeg)) throw domainError('CAPABILITY_NOT_CONFIGURED', '缺少 ffmpeg，无法抽关键帧');
  const durationMs = await probeDurationMs(media.absPath, { paths, run });
  let start = Math.max(0, Number.isFinite(Number(startSec)) ? Number(startSec) * 1000 : 0);
  let end = Math.min(durationMs > 0 ? durationMs : start + 1000, Number.isFinite(Number(endSec)) ? Number(endSec) * 1000 : (durationMs > 0 ? durationMs : start + 1000));
  if (!(end > start)) { start = 0; end = durationMs > 0 ? durationMs : 1000; }
  const n = Math.max(1, Math.min(4, Number.isFinite(Number(maxFrames)) ? Math.trunc(Number(maxFrames)) : 3));
  const frames = [];
  await withTempDir({ prefix: 'genzai-hear-frames-' }, async (dir) => {
    for (let i = 0; i < n; i += 1) {
      const atMs = n === 1 ? Math.round((start + end) / 2) : Math.round(start + ((end - start) * i) / (n - 1));
      const safeAt = Math.min(Math.max(0, atMs), Math.max(0, (durationMs || end) - 100));
      const ref = await extractVideoFrame({ srcPath: media.absPath, atMs: safeAt, workDir: dir, paths, run, signal, dataHome, workspaceRoot, taskId, now });
      frames.push({ timeMs: Math.round(safeAt), media: ref });
    }
  });
  return { ok: true, text: `已从视频抽取 ${frames.length} 张关键帧（本地 ffmpeg，受控图片引用）。`, frames, source: { inputRef: media.sourceRef, durationMs, model: 'local-video-pipeline', engine: 'ffmpeg' }, _meta: { mode: 'frames', durationMs } };
}
