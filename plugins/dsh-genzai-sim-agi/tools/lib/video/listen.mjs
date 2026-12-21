/**
 * @file video/listen.mjs
 * @role `video listen` 的实现：`<BV|--local 文件> [--from/--to] [--provider] [--json]`。
 * @exports LISTEN_USAGE, parseListenArgs, runListen
 * @note 只做「取源 → 抽音频 → 本地 ASR」；不写分镜、不动观看历史。
 *       默认 provider=auto；失败带 code/error/hint（源失败 exit 3，ASR 失败 exit 4）。
 */
import { parseClock, parseWindow } from '../frame-plan.mjs';
import { requireFfmpeg } from '../ffmpeg.mjs';
import path from 'node:path';
import {
  formatTime, extractWav, makeTempDir, cleanupTempDir,
} from './audio.mjs';
import { videoTmpRoot } from './store.mjs';
import { readMusicConfigFromDisk } from '../../../lib/music-config.js';
import {
  diarizeWav, assignSpeakers, speakersLine,
} from './diarize.mjs';
import { resolveSource } from './source.mjs';
import {
  normalizeProvider, providerMeta, transcribe, asrLinesFromResult,
} from './asr.mjs';
import { normalizeLanguage } from './asr-language.mjs';
import { transcribeStream, formatPartialLine, STREAM_MODEL } from './asr-stream.mjs';
import { transcribeWithAudiocpp } from './asr-audiocpp.mjs';

export const LISTEN_USAGE = '用法: node video.mjs listen <BV|--local 文件名> [--from 05:00] [--to 08:00] '
  + '[--provider auto|sensevoice|qwen|cloud] [--kind speech|music] [--language auto|zh|en|ja|ko|yue] '
  + '[--stream] [--speakers|--no-speakers] [--json] [--no-cache]';

/**
 * 解析 listen 参数（纯函数）。
 * @param {string[]} argv
 * @returns {{ok:true, bvid:string, local:string, from:string, to:string, provider:string,
 *            language:string, json:boolean, noCache:boolean}|{ok:false, code:string, error:string}}
 */
export function parseListenArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const out = {
    bvid: '', local: '', from: '', to: '', provider: 'auto', language: 'zh', kind: 'speech', json: false, noCache: false,
    // null = 跟随 music.speakers.enabled；true = --speakers 强制开；false = --no-speakers 强制关。
    speakers: null,
    stream: false,
  };
  const valueFlags = new Set(['from', 'to', 'provider', 'language', 'local', 'kind']);
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (!arg.startsWith('--')) {
      if (out.bvid) return { ok: false, code: 'LISTEN_ARGS', error: `只能给一个 BV（多了：${arg}）` };
      out.bvid = arg;
      continue;
    }
    const name = arg.slice(2);
    if (name === 'json') { out.json = true; continue }
    if (name === 'no-cache') { out.noCache = true; continue }
    if (name === 'stream') { out.stream = true; continue }
    if (name === 'speakers') { out.speakers = true; continue }
    if (name === 'no-speakers') { out.speakers = false; continue }
    if (!valueFlags.has(name)) return { ok: false, code: 'LISTEN_ARGS', error: `不认识的参数：--${name}` };
    const next = list[i + 1];
    if (next === undefined || next.startsWith('--')) {
      return { ok: false, code: 'LISTEN_ARGS', error: `--${name} 后面要给值` };
    }
    i += 1;
    out[name] = next;
  }
  if (!out.bvid && !out.local) return { ok: false, code: 'LISTEN_ARGS', error: '要给 BV 或 --local 文件名' };
  if (out.bvid && out.local) return { ok: false, code: 'LISTEN_ARGS', error: 'BV 与 --local 只能给一个' };
  if (out.from && parseClock(out.from) == null) return { ok: false, code: 'LISTEN_ARGS', error: `--from 不是合法时间：${out.from}` };
  if (out.to && parseClock(out.to) == null) return { ok: false, code: 'LISTEN_ARGS', error: `--to 不是合法时间：${out.to}` };
  // P76-S4：新增本地新栈 provider（Fun-ASR-Nano/audio.cpp）；旧 provider 归一保持原样。
  const rawProvider = String(out.provider || '').trim().toLowerCase();
  if (['audiocpp', 'local-audiocpp', 'funasr', 'fun-asr-nano'].includes(rawProvider)) {
    out.provider = 'local-audiocpp';
  } else {
    const provider = normalizeProvider(out.provider);
    if (!provider.ok) return { ok: false, code: provider.code, error: `${provider.error}（${provider.hint}）` };
    out.provider = provider.provider;
  }
  const language = normalizeLanguage(out.language);
  if (!language.ok) return { ok: false, code: language.code, error: language.error };
  out.language = language.language;
  if (out.stream && !['auto', 'zh'].includes(out.language)) {
    return {
      ok: false, code: 'ASR_LANGUAGE',
      error: `流式模型只支持中文/auto（收到 ${out.language}）`,
      hint: '要听英文/日文/韩语/粤语请去掉 --stream，用 SenseVoice',
    };
  }
  out.kind = String(out.kind || 'speech').trim().toLowerCase();
  if (!['speech', 'music'].includes(out.kind)) {
    return { ok: false, code: 'LISTEN_ARGS', error: `--kind 只能是 speech / music（收到 ${out.kind}）` };
  }
  return { ok: true, ...out };
}

function segmentLines(result) {
  const lines = [];
  for (const segment of result.lines || result.segments || []) {
    const text = String(segment.text ?? '').trim();
    const speaker = String(segment.speaker ?? '').trim();
    if (text) lines.push(`  [${formatTime(segment.from)}–${formatTime(segment.to)}] ${speaker ? `[${speaker}] ` : ''}${text}`);
  }
  return lines;
}

/**
 * 跑一次 `video listen`。
 * @param {{argv?:string[], emit?:(line:string)=>void, env?:object, deps?:object}} [opts]
 * @returns {Promise<{ok:boolean, exitCode:number, text:string[], errors:string[], json?:object}>}
 */
export async function runListen({ argv = [], emit = null, env = process.env, deps = {} } = {}) {
  const text = [];
  const human = [];
  const errors = [];
  const out = (line) => {
    const value = String(line);
    text.push(value);
    if (typeof emit === 'function') {
      try { emit(value); } catch { /* 打印失败不影响流程 */ }
    }
  };
  const note = (line) => { human.push(String(line)); };
  const flush = () => { for (const line of human) out(line); };
  const parsed = parseListenArgs(argv);
  if (!parsed.ok) {
    const code = String(parsed.code || 'LISTEN_ARGS');
    errors.push(`${code}: ${parsed.error}`);
    return { ok: false, exitCode: 2, text, errors, code };
  }
  const resolveImpl = deps.resolveSource || resolveSource;
  const transcribeImpl = deps.transcribe || transcribe;
  let ffmpeg = '';
  if (deps.ffmpeg !== undefined) {
    ffmpeg = String(deps.ffmpeg || '');
  } else {
    try {
      ffmpeg = (deps.requireFfmpeg || requireFfmpeg)();
    } catch (error) {
      errors.push(String(error?.message || error));
      return { ok: false, exitCode: 2, text, errors };
    }
  }
  const resolved = await resolveImpl({
    kind: parsed.local ? 'file' : 'bili',
    spec: parsed.local || parsed.bvid,
    opts: { ffmpeg, high: false },
  });
  if (!resolved?.ok) {
    errors.push(`${resolved?.code || 'VIDEO_SOURCE_FAILED'}: ${resolved?.error || '取源失败'}`);
    return { ok: false, exitCode: 3, text, errors };
  }
  const src = resolved.src;
  const win = parseWindow({ from: parsed.from, to: parsed.to }, src.duration);
  if (win.error) {
    errors.push(win.error);
    return { ok: false, exitCode: 2, text, errors };
  }
  const meta = providerMeta(parsed.provider);
  note(`标题: ${String(src.title ?? '')}`);
  note(`UP: ${String(src.owner ?? '')}   时长: ${Number(src.duration) || 0}s`);
  note(`窗口: ${formatTime(win.start)}–${formatTime(win.end)}（${(win.end - win.start).toFixed(1)}s）`);
  const started = Date.now();
  let result;
  let partials = null;
  let streamInfo = null;
  let streamTmp = '';
  try {
    if (parsed.stream) {
      // P54-R11：流式只走本机 6011（CPU、0 显存）；先把窗口抽成 16k wav。
      const streamImpl = deps.transcribeStream || transcribeStream;
      const tempRoot = (() => { try { return videoTmpRoot(); } catch { return ''; } })();
      streamTmp = (deps.makeTempDir || makeTempDir)({ baseDir: tempRoot || undefined, prefix: 'genzai-stream-' });
      const wavPath = path.join(streamTmp, 'window.wav');
      const media = src.video && typeof src.video === 'object' ? src.video : src;
      const extracted = (deps.extractWav || extractWav)({ src: media, from: win.start, to: win.end, outPath: wavPath, ffmpeg });
      if (!extracted?.ok) {
        result = { ok: false, code: extracted?.code || 'ASR_AUDIO_FAILED', error: extracted?.error || '抽音频失败', hint: '检查 ffmpeg/音源' };
      } else {
        result = await streamImpl({
          wavPath: extracted.outPath,
          language: parsed.language,
          timeoutMs: deps.streamTimeoutMs,
          WebSocketImpl: deps.WebSocketImpl,
          server: deps.streamServer,
          root: deps.streamRoot,
          onPartial: parsed.json ? null : (item) => {
            // 时间码换成源绝对时间；节流在 transcribeStream 里（≤12 行/秒）。
            out(formatPartialLine(win.start + Number(item?.timeSec || 0), item?.text));
          },
        });
        if (result?.ok) {
          partials = Array.isArray(result.partials) ? result.partials : [];
          streamInfo = result.stream || { model: STREAM_MODEL };
        }
      }
    } else {
      // P76-S4：本地优先——未注入旧转写桩（生产）或显式请求新栈时，先走 Fun-ASR-Nano（audio.cpp）；
      // auto 下新栈不可用/失败/不支持该语言才回退旧 SenseVoice/Qwen。显式新栈失败不回退、不自动上云。
      const wantNew = parsed.provider === 'local-audiocpp' || (parsed.provider === 'auto' && (deps.transcribe === undefined || typeof deps.transcribeAudiocpp === 'function'));
      let newAttempt = null;
      if (wantNew) {
        const runNew = typeof deps.transcribeAudiocpp === 'function' ? deps.transcribeAudiocpp : transcribeWithAudiocpp;
        const tempRoot = (() => { try { return videoTmpRoot(); } catch { return ''; } })();
        let tmpNew = '';
        try {
          tmpNew = (deps.makeTempDir || makeTempDir)({ baseDir: tempRoot || undefined, prefix: 'genzai-audiocpp-win-' });
          const wavPath = path.join(tmpNew, 'window.wav');
          const media = src.video && typeof src.video === 'object' ? src.video : src;
          const extracted = (deps.extractWav || extractWav)({ src: media, from: win.start, to: win.end, outPath: wavPath, ffmpeg });
          if (extracted?.ok) {
            newAttempt = await runNew({ wavPath: extracted.outPath, language: parsed.language, timeoutMs: deps.audiocppTimeoutMs });
          } else {
            newAttempt = { ok: false, code: extracted?.code || 'ASR_AUDIOCPP_AUDIO', error: extracted?.error || '抽音频失败', hint: '回退旧栈' };
          }
        } catch (error) {
          newAttempt = { ok: false, code: 'ASR_AUDIOCPP_FAILED', error: String(error?.message || error).slice(0, 160), hint: '回退旧栈' };
        } finally {
          if (tmpNew) { try { (deps.cleanupTempDir || cleanupTempDir)(tmpNew, { baseDir: path.dirname(tmpNew), log: () => {} }); } catch {} }
        }
      }
      if (newAttempt && newAttempt.ok) {
        result = newAttempt;
      } else if (parsed.provider === 'local-audiocpp') {
        result = { ok: false, code: String(newAttempt?.code || 'ASR_AUDIOCPP_FAILED'), error: String(newAttempt?.error || '本地 Fun-ASR-Nano 转写失败'), hint: String(newAttempt?.hint || '') };
      } else {
        result = await transcribeImpl({
          src,
          from: win.start,
          to: win.end,
        provider: parsed.provider,
        language: parsed.language,
        contentKind: parsed.kind || 'speech',
        ffmpeg,
          cache: !parsed.noCache,
          deps: deps.asrDeps,
        });
        if (newAttempt && newAttempt.ok === false && result && result.ok) result = { ...result, _fallbackNote: `本地新栈未使用（${String(newAttempt.code || 'ASR_AUDIOCPP_FAILED')}），已回退旧栈` };
      }
    }
  } catch (error) {
    result = { ok: false, code: 'ASR_LOCAL_FAILED', error: String(error?.message ?? error) };
  } finally {
    if (streamTmp) {
      try {
        (deps.cleanupTempDir || cleanupTempDir)(streamTmp, { baseDir: path.dirname(streamTmp), log: () => {} });
      } catch {}
    }
  }
  if (!result || result.ok === false) {
    const code = String(result?.code || 'ASR_LOCAL_FAILED');
    const message = String(result?.error || '本地识别失败');
    errors.push(`${code}: ${message}`);
    if (result?.hint) errors.push(String(result.hint));
    return { ok: false, exitCode: 4, text, errors };
  }
  const mapped = asrLinesFromResult(result, { offset: win.start });
  const seconds = (Math.max(0, Number(result.ms) || (Date.now() - started)) / 1000).toFixed(1);
  const sourceLabel = `${providerMeta(result.provider).label} · ${result.model || meta.model}${result.cached ? ' · 缓存命中' : ''}`;
  if (result._fallbackNote) note(String(result._fallbackNote));
  note(`台词来源: ${sourceLabel} · ${seconds}s${mapped.lines.length ? ` · ${mapped.lines.length} 段` : ''}`);
  const plain = String(result.text ?? '').trim();
  note(`台词: ${plain || '（没有识别到台词）'}`);

  // P54-R9：说话人分离默认关；--speakers 强制开、--no-speakers 强制关，否则读 music.speakers.enabled。
  let lines = mapped.lines;
  let speakerInfo = null;
  let musicSpeakers = { enabled: false, maxSpeakers: 0 };
  try {
    const readConfig = deps.readMusicConfig || ((opts) => readMusicConfigFromDisk(opts));
    const cfg = readConfig({ env })?.config;
    if (cfg?.speakers && typeof cfg.speakers === 'object') musicSpeakers = cfg.speakers;
  } catch { /* 读不到配置按关处理 */ }
  const speakersOn = parsed.speakers === true
    ? true
    : parsed.speakers === false
      ? false
      : musicSpeakers.enabled === true;
  if (speakersOn) {
    const diarizeImpl = deps.diarize || diarizeWav;
    const extractImpl = deps.extractWav || extractWav;
    const tempRoot = (() => { try { return videoTmpRoot(); } catch { return ''; } })();
    let tmpDir = '';
    try {
      tmpDir = (deps.makeTempDir || makeTempDir)({ baseDir: tempRoot || undefined, prefix: 'genzai-diarize-' });
      const wavPath = path.join(tmpDir, 'window.wav');
      // `src` 是适配器包装；ffmpeg 输入在 `src.video`（本地文件/直链）。
      const media = src.video && typeof src.video === 'object' ? src.video : src;
      const extracted = extractImpl({ src: media, from: win.start, to: win.end, outPath: wavPath, ffmpeg });
      if (!extracted?.ok) {
        speakerInfo = { ok: false, code: String(extracted?.code || 'DIARIZE_RUN'), error: String(extracted?.error || '抽音频失败'), hint: '台词照常；检查 ffmpeg/音轨' };
      } else {
        const diar = await diarizeImpl({
          wav: extracted.outPath,
          numSpeakers: Number(musicSpeakers.maxSpeakers) || 0,
          cache: parsed.noCache !== true,
        });
        if (!diar?.ok) {
          speakerInfo = {
            ok: false,
            code: String(diar?.code || 'DIARIZE_RUN'),
            error: String(diar?.error || '说话人分离失败'),
            hint: String(diar?.hint || '台词照常；装模型用 install-video-env.mjs --diarization'),
          };
        } else {
          // 分离结果相对 wav 起点；转成源绝对时间再给行打标。
          const absolute = (Array.isArray(diar.segments) ? diar.segments : []).map((segment) => ({
            ...segment,
            start: Number((Number(segment.start) + win.start).toFixed(3)),
            end: Number((Number(segment.end) + win.start).toFixed(3)),
          }));
          lines = assignSpeakers(mapped.lines, absolute);
          speakerInfo = {
            ok: true,
            speakers: Array.isArray(diar.speakers) ? diar.speakers : [],
            segments: absolute,
            ms: Number(diar.ms) || 0,
            cached: diar.cached === true,
          };
          note(`SPEAKERS: ${speakersLine(absolute) || '（没有分离到说话人段）'}`);
        }
      }
    } catch (error) {
      speakerInfo = { ok: false, code: String(error?.code || 'DIARIZE_RUN'), error: String(error?.message || error), hint: '台词照常；换 listen --no-speakers 可关闭' };
    } finally {
      if (tmpDir) {
        try {
          (deps.cleanupTempDir || cleanupTempDir)(tmpDir, { baseDir: tempRoot || undefined, log: () => {} });
        } catch {}
      }
    }
    if (speakerInfo?.ok === false) {
      // 失败不阻断 listen：stderr 给一行原因，台词照常输出。
      errors.push(`${speakerInfo.code}: ${speakerInfo.error}`);
      if (speakerInfo.hint) errors.push(String(speakerInfo.hint));
      note(`SPEAKERS: 分离失败（${speakerInfo.code}：${speakerInfo.error}）；台词照常`);
    }
  }
  if (lines.length) {
    note('时间轴:');
    for (const line of segmentLines({ lines })) note(line);
  }
  const json = {
    ok: true,
    provider: result.provider,
    model: result.model || meta.model,
    text: plain,
    segments: lines,
    lang: String(result.lang || ''),
    ms: Math.max(0, Number(result.ms) || (Date.now() - started)),
    cached: result.cached === true,
    source: {
      kind: src.kind,
      id: String(src.id || ''),
      bvid: String(src.meta?.bvid || ''),
      title: String(src.title || ''),
      duration: Number(src.duration) || 0,
    },
    window: { from: Number(win.start.toFixed(3)), to: Number(win.end.toFixed(3)) },
  };
  if (speakerInfo) json.speakers = speakerInfo;
  if (parsed.stream) {
    json.stream = streamInfo || { model: STREAM_MODEL };
    json.partials = Array.isArray(partials) ? partials : [];
  }
  if (parsed.json) out(JSON.stringify(json, null, 2));
  else flush();
  return { ok: true, exitCode: 0, text, errors, json };
}
