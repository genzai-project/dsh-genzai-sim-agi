/**
 * @file video/pipeline.mjs
 * @role 看片管线：窗口 → 扫描 → 分镜/九宫格 → 字幕/对齐 → 清单 → 统计 → 历史。
 * @exports runVideo, cellStripTimes, uniformPlan, shouldRunSequential, HARD_DEADLINE_MS, HD_PACK
 * @note **不认 B站**：只消费统一 src（见 `source.mjs`/`adapters/*`），不写 stdout（由 `emit` 回调决定），
 *       返回 `{ok, text, errors, exitCode, artifacts, stats}`。命令层（bili-watch / video watch）只打印。
 *       所有产物路径经 `store.mjs`；观看历史只经 `history.mjs`（4 处 appendWatch 全部走它）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  parseClock, parseWindow, planTimes, snapTimes, formatTimes, resolveWatchMode,
} from '../frame-plan.mjs';
import {
  scanScenes, extractFrame, extractFrames, tileFrames, subsBand, subsStrip, FrameError,
} from '../frames.mjs';
import { scanVideo } from '../video-scan.mjs';
import { planStoryboard, chooseStoryboardProfile, imageTokens } from '../storyboard-plan.mjs';
import {
  renderStoryboard, extractFrameRaw, StoryboardError, pullFrameRaw, encodeBoard, reencodeDownscale,
} from '../storyboard-render.mjs';
import {
  renderStoryboardSequential, renderStripSequential, probeAvgFrameRate,
  SEQ_MAX_SPAN_SEC, SEQ_MIN_SPAN_SEC,
} from '../sequential-frames.mjs';
import { drawTextOutlined, textHeight, BADGE_FG, BADGE_OUTLINE } from '../bitmap-font.mjs';
import { pickZoomTarget, zoomBadgeLabel, resolutionNote, zoomFileName } from '../zoom.mjs';
import {
  loadSubtitleFile, alignLinesToCells, formatIndex, hardSubScore, likelyHardSubs, clockText,
  stripTimesFromLines,
} from './subtitles.mjs';
import { findSidecar, listLocalVideos } from '../local-video.mjs';
import { sourceIdFor, fileSourceId, scanCacheKey, readScanCache, writeScanCache } from '../scan-cache.mjs';
import { shotsRoot, shotsPath, fallbackShotsRoot } from '../shots-cache.mjs';
import {
  videoShotsRoot, videoSubsRoot, videoAsrSubsRoot, writeTextFile, writeJsonFile, fileBytes, pruneShotsStats,
} from './store.mjs';
import { historyEnabled, historySource, appendWatchSafe } from './history.mjs';
import {
  transcribe, shouldRunAsr, asrDecision, asrLinesFromResult, providerMeta,
} from './asr.mjs';
import {
  progressLine, headerLines, indexLine, sheetLine, subsLine, stripLine, linesLine,
  elapsedLine, statsLine,
} from './output.mjs';

/** 单帧图上限与 bili_cli-images 同口径（1.2MB）；超了先降质量、再报错。 */
const MAX_ZOOM_BYTES = Math.floor(1.2 * 1024 * 1024);
/** P49-R3：分镜图上限 / 285s 安全网（env 只给测试把线缩短）。 */
const MAX_BOARD_BYTES = Math.floor(1.2 * 1024 * 1024);
export const HARD_DEADLINE_MS = Number(process.env.BILI_WATCH_DEADLINE_MS) > 0
  ? Number(process.env.BILI_WATCH_DEADLINE_MS)
  : 285000;
export const HD_PACK = Object.freeze({
  canvasWidth: 1280, maxHeight: 1080, budget: 1400000, maxCells: 12, normalMinW: 426, normalMinH: 240,
});

/** 管线内部“带错误退出”：命令层负责打印 errors 后 exit。 */
class PipelineFail extends Error {
  constructor(errors, exitCode = 7) {
    super(Array.isArray(errors) ? errors.join(' / ') : String(errors));
    this.errors = Array.isArray(errors) ? errors : [String(errors)];
    this.exitCode = exitCode;
  }
}

/** 管线内部“正常收口但提前结束”（285s 文字回退等）；exitCode 默认 0。 */
class PipelineDone extends Error {
  constructor({ ok = true, exitCode = 0, errors = [] } = {}) {
    super('pipeline done');
    this.ok = ok;
    this.exitCode = exitCode;
    this.errors = errors;
  }
}

const fail = (errors, exitCode = 7) => { throw new PipelineFail(errors, exitCode); };
const finish = (opts = {}) => { throw new PipelineDone(opts); };

/**
 * R7：`opts.asr` 归一（只认显式旗标；默认不跑）。
 * @param {object} raw `{force, provider, language, contentKind}`
 */
export function normalizeAsrOptions(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    force: input.force === true,
    noAsr: input.noAsr === true,
    enabled: input.enabled !== false,
    auto: input.auto === true,
    autoMaxSec: Math.max(0, Number(input.autoMaxSec) || 1800),
    provider: String(input.provider || 'auto'),
    language: String(input.language || 'zh'),
    contentKind: String(input.contentKind || 'speech'),
    cloud: input.cloud === true,
    cloudKey: String(input.cloudKey || ''),
    cloudBaseUrl: String(input.cloudBaseUrl || ''),
    cloudUsageFile: String(input.cloudUsageFile || ''),
  };
}

/**
 * 跑一次看片。
 * @param {{src?:object, ffmpeg?:string, emit?:(line:string)=>void, env?:object, now?:number}} ctx
 * @param {{mode?:'storyboard'|'uniform'|'list', args?:object, watchOpts?:object, window?:object}} [opts]
 * @returns {Promise<{ok:boolean, exitCode:number, text:string[], errors:string[], artifacts:object, stats:object|null, historyEntry:object|null}>}
 */
export async function runVideo(ctx = {}, opts = {}) {
  const args = opts.args && typeof opts.args === 'object' ? opts.args : {};
  const watchOpts = opts.watchOpts && typeof opts.watchOpts === 'object' ? opts.watchOpts : {};
  const lines = [];
  const emit = (line) => {
    const text = String(line);
    lines.push(text);
    if (typeof ctx.emit === 'function') {
      try { ctx.emit(text); } catch { /* 输出回调失败不影响管线 */ }
    }
  };
  const p = {
    args,
    watchOpts,
    src: ctx.src || null,
    ffmpeg: String(ctx.ffmpeg || ''),
    emit,
    errors: [],
    env: ctx.env || process.env,
    startedAt: Date.now(),
    win: null,
    local: false,
    watchId: '',
    source: null,
    fallbacks: [],
    artifacts: {},
    stats: null,
    historyEntry: null,
    gridCols: Math.max(1, Math.round(Number(opts.grid?.cols) || 3)),
    gridRows: Math.max(1, Math.round(Number(opts.grid?.rows) || 3)),
    fallbackShotsRoot: fallbackShotsRoot(),
    asr: normalizeAsrOptions(opts.asr),
    asrError: null,
  };
  try {
    if (opts.mode === 'list') {
      runList(p);
      return doneResult(p, lines);
    }
    if (!p.src) fail(['内部错误：没有片源'], 2);
    p.local = p.src.kind === 'file';
    p.source = p.src.video;
    p.fallbacks = Array.isArray(p.src.fallbacks) ? p.src.fallbacks : [];
    p.watchId = SafeWatchId(p);
    for (const notice of Array.isArray(p.src.notices) ? p.src.notices : []) emit(notice);
    p.win = opts.window || parseWindow({ from: args.from, to: args.to }, p.src.duration);
    if (p.win.error) fail([p.win.error], 2);
    for (const line of headerLines(p.src)) emit(line);
    const watchMode = resolveWatchMode(args);
    if (watchMode.notice) emit(watchMode.notice);
    validateZoomArgs(p);
    if (watchMode.mode === 'storyboard') {
      if (args.gridGiven) emit('（分镜模式忽略 --grid / 格子格式；要旧等间隔九宫格请加 --uniform）');
      if (args.at || args.cell) await runZoom(p);
      else await runStoryboard(p);
      return doneResult(p, lines);
    }
    if (p.local && args.keepMp4) {
      emit('（本地视频不需要 --keep-mp4：文件本来就在 `<数据根>/videos/`）');
    }
    await runUniform(p);
    return doneResult(p, lines);
  } catch (error) {
    if (error instanceof PipelineDone) {
      return {
        ok: error.ok !== false,
        exitCode: error.exitCode ?? 0,
        text: lines,
        errors: [...p.errors, ...(error.errors || [])],
        artifacts: p.artifacts,
        stats: p.stats,
        historyEntry: p.historyEntry,
      };
    }
    if (error instanceof PipelineFail) {
      return {
        ok: false,
        exitCode: error.exitCode,
        text: lines,
        errors: [...p.errors, ...error.errors],
        artifacts: p.artifacts,
        stats: p.stats,
        historyEntry: p.historyEntry,
      };
    }
    return {
      ok: false,
      exitCode: 7,
      text: lines,
      errors: [...p.errors, `分镜失败：${String(error?.message ?? error).slice(0, 240)}`],
      artifacts: p.artifacts,
      stats: p.stats,
      historyEntry: p.historyEntry,
    };
  }
}

function doneResult(p, lines) {
  return {
    ok: true,
    exitCode: 0,
    text: lines,
    errors: p.errors,
    artifacts: p.artifacts,
    stats: p.stats,
    historyEntry: p.historyEntry,
  };
}

/** 产物文件名 id：B站 BV；本地文件名清洗。 */
function SafeWatchId(p) {
  if (!p.local) return String(p.src.meta?.bvid || p.src.id || '');
  return String(p.src.id || 'local');
}

/** `--list-local`：只列清单，不出图（不需要 ffmpeg 也能列名字/大小）。 */
function runList(p) {
  const list = listLocalVideos({ ffmpeg: p.ffmpeg });
  if (!list.ok) fail([`${list.code}: ${list.error}`], 3);
  p.emit(`本地视频目录: ${list.root}`);
  if (!list.items.length) {
    p.emit(list.missing ? '（目录不存在：把视频放进这个目录，或先建目录）' : '（这个目录里还没有支持格式的视频）');
    return;
  }
  p.emit(`本地视频: ${list.items.length} 个${list.truncated ? '（只列前 200 个）' : ''}`);
  for (const item of list.items) {
    const size = `${(item.size / 1024 / 1024).toFixed(1)} MB`;
    const dur = item.probeError ? '时长读不出' : clockText(item.duration);
    p.emit(`- ${item.name}（${size}，${dur}）`);
  }
}

/** `--at` / `--cell` 参数校验（互斥、时间合法、在窗口内）。 */
function validateZoomArgs(p) {
  const { args } = p;
  if (!args.at && !args.cell) return;
  if (args.uniform) fail(['--at/--cell 只能和分镜一起用（不要加 --uniform）'], 2);
  if (args.at && args.cell) fail(['--at 与 --cell 只能给一个'], 2);
  if (args.at) {
    const atSec = parseClock(args.at);
    if (atSec == null) fail([`--at 不是合法时间：${args.at}`], 2);
    if ((args.from || args.to) && (atSec < p.win.start - 1e-6 || atSec > p.win.end + 1e-6)) {
      fail([`--at ${args.at} 不在窗口 ${clockText(p.win.start)}–${clockText(p.win.end)} 内`], 2);
    }
  }
  if (Array.isArray(args.unknown) && args.unknown.includes('cell')) fail(['--cell 不是合法格号（1 起，整数）'], 2);
}

function progress(p, step, text) {
  if (p.args.noProgress) return;
  p.emit(progressLine(step, text));
}

/**
 * 分镜规划（扫描/缓存 → 分格/档位/打包 → 字幕/对齐/清单）。runStoryboard 与 runZoom 共用。
 * 窗口（`--from/--to`）只截取这一段来规划：切点/分数先平移到窗口相对时间，
 * 渲染时再把窗口起点补回去，所以 `SHEET` 里的第 1 格就是窗口开头。
 * @returns {Promise<object>} 规划上下文（plan/subInfo/aligned/耗时/缓存状态）
 */
async function buildStoryboardPlan(p, { emitIndex = true } = {}) {
  const { args, watchOpts, src, ffmpeg, local } = p;
  const sbStamp = new Date().toISOString().replace(/[:.]/g, '-');
  const root = videoShotsRoot();
  const offset = p.win.start;
  const dur = p.win.end - p.win.start;
  const profile = chooseStoryboardProfile({ duration: dur });
  const hd = watchOpts.hd;
  const requestedMax = watchOpts.maxCells ?? (hd ? Math.min(profile.maxCells, HD_PACK.maxCells) : profile.maxCells);
  const maxCells = hd ? Math.min(requestedMax, HD_PACK.maxCells) : requestedMax;
  const budget = watchOpts.budget ?? (hd ? HD_PACK.budget : profile.budget);
  const canvasWidth = hd ? HD_PACK.canvasWidth : undefined;
  const maxHeight = hd ? HD_PACK.maxHeight : undefined;
  if (args.outDir) p.emit('（分镜产物固定写 `<数据根>/shots/video`；outDir 只对旧九宫格生效）');
  p.emit('看视频方式: 分镜（切点密度 1/1–1/8）');
  p.emit(`档位: auto chose ${profile.name}（${profile.note}；上限 ${maxCells} 格 / 预算 ${budget}${hd ? ' · --hd 1280 宽' : ''}${watchOpts.maxCells != null || watchOpts.budget != null ? '，含手动覆盖' : ''}）`);
  progress(p, '2/4', '扫描切点');

  let scan;
  // P49-R2：扫描缓存。key 含 sourceId（B站 cid / 本地 realpath+mtime+size）+ 窗口 + 模式 + 阈值。
  // 命中时 cuts/scores 仍是绝对时间，后面照旧 `- offset` 平移；`--no-scan-cache` 强制重扫。
  const cacheSourceId = local
    ? fileSourceId(src.meta?.file)
    : sourceIdFor({ bvid: src.meta?.bvid, cid: src.cid });
  const cacheKey = cacheSourceId
    ? scanCacheKey({ sourceId: cacheSourceId, from: offset, to: p.win.end, mode: 'storyboard', threshold: 'auto' })
    : '';
  let cacheState = 'miss';
  const scanStartedAt = Date.now();
  if (cacheKey && !args.noScanCache) {
    const cached = readScanCache(cacheKey);
    if (cached.hit) {
      cacheState = 'hit';
      scan = {
        ok: true,
        mode: cached.entry.scanMode || 'rawvideo',
        cuts: Array.isArray(cached.entry.cuts) ? cached.entry.cuts : [],
        scores: Array.isArray(cached.entry.scores) ? cached.entry.scores : [],
        threshold: cached.entry.scanThreshold ?? cached.entry.threshold ?? 'auto',
        stats: cached.entry.stats ?? {},
        elapsedMs: 0,
        cached: true,
      };
    }
  }
  if (!scan) {
    try {
      scan = await scanVideo(ffmpeg, p.source, {
        duration: src.duration,
        start: offset,
        span: dur,
        timeoutMs: 120000,
      });
    } catch (error) {
      fail([
        `分镜失败：扫描抛错 ${String(error?.message ?? error).slice(0, 200)}`,
        '（要回旧的等间隔九宫格：加 --uniform 重跑；分镜失败不影响其它命令）',
      ], 7);
    }
    if (!scan.ok) {
      fail([
        `分镜失败：${scan.code} ${scan.error}`,
        '（要回旧的等间隔九宫格：加 --uniform 重跑；分镜失败不影响其它命令）',
      ], 7);
    }
    if (cacheKey && !args.noScanCache) {
      try {
        writeScanCache({
          key: cacheKey,
          sourceId: cacheSourceId,
          bvid: local ? '' : src.meta?.bvid,
          cid: local ? null : src.cid,
          from: offset,
          to: p.win.end,
          span: dur,
          mode: 'storyboard',
          threshold: 'auto',
          scanThreshold: scan.threshold,
          elapsedMs: scan.elapsedMs,
          scanMode: scan.mode,
          cuts: scan.cuts ?? [],
          scores: scan.scores ?? [],
          stats: scan.stats ?? {},
        });
      } catch {}
    }
  }
  const scanMs = (Date.now() - scanStartedAt) / 1000;
  const cuts = (scan.cuts ?? [])
    .map((c) => ({ ...c, t: Number((Number(c.t) - offset).toFixed(3)) }))
    .filter((c) => c.t > 0 && c.t < dur);
  const scores = (scan.scores ?? [])
    .map((s) => ({ ...s, t: Number((Number(s.t) - offset).toFixed(3)) }))
    .filter((s) => s.t >= 0 && s.t < dur);
  const planStartedAt = Date.now();
  const plan = planStoryboard({
    duration: dur,
    cuts,
    scores,
    motionP90: scan.stats?.p90 ?? 0,
    maxCells,
    budget,
    ...(canvasWidth ? { canvasWidth } : {}),
    ...(maxHeight ? { maxHeight } : {}),
    ...(hd ? {
      normalMinW: HD_PACK.normalMinW,
      normalMinH: HD_PACK.normalMinH,
      hdLayout: true,
      forceCanvasWidth: HD_PACK.canvasWidth,
    } : {}),
  });
  p.emit(`分镜: ${plan.count} 格 / 画布 ${plan.width}x${plan.height} / 估算 ${plan.tokens} token`);
  if (plan.mergedCells > 0) {
    p.emit(`（合并短格 ${plan.mergedCells} 处：<1.0s 的格并给相邻格，时间轴仍全覆盖）`);
  }
  if (plan.shortCells > 0) {
    p.emit(`（提示：窗口太短，仍有 ${plan.shortCells} 个 <1.0s 的格；要细看请分段）`);
  }
  if (cacheState === 'hit') {
    p.emit(`扫描: 复用缓存（0.0s，${cuts.length} 处切点，${scan.mode}）`);
  } else {
    p.emit(`切点: 窗口内 ${cuts.length} 处（${scan.mode}，阈值 ${scan.threshold}，扫描 ${(scan.elapsedMs / 1000).toFixed(1)}s）`);
  }
  {
    const normal = plan.pack.minNormalW ? `正常格 ≥${plan.pack.minNormalW}x${plan.pack.minNormalH}` : '';
    const fast = plan.pack.minFastW ? `快切格 ≥${plan.pack.minFastW}x${plan.pack.minFastH}（只够看换镜头）` : '';
    p.emit(`可读性: ${[normal, fast].filter(Boolean).join(' · ')}${plan.readability.warn ? ` ⚠ ${plan.readability.warn}` : ''}`);
  }

  // ── 字幕源 → 逐格对齐 → 文字清单（R4/R5）──
  let subInfo = await resolveStoryboardSubtitles(p);
  // R8：字幕优先；字幕为空时默认按配置自动听（enabled/auto/autoMaxSec），--asr 强制、--no-asr 关。
  const fullDuration = Number(src.duration) > 0 ? Number(src.duration) : dur;
  const decision = asrDecision(p.asr, subInfo, { durationSec: fullDuration });
  if (decision.reason === 'subtitle' && p.asr.force) {
    p.emit('（有字幕：字幕优先，--asr 不覆盖）');
  } else if (decision.run === true && shouldRunAsr(p.asr, subInfo, { durationSec: fullDuration })) {
    subInfo = await resolveAsrSubtitles(p, { offset, duration: dur });
  } else if (decision.reason === 'too-long') {
    p.emit(`（本片 ${Math.round(fullDuration)}s 超过自动识别上限 ${Math.round(p.asr.autoMaxSec)}s；要转写请加 --asr）`);
  } else if (decision.reason === 'disabled' && p.asr.noAsr) {
    p.emit('（--no-asr：不跑本地识别）');
  }
  // 窗口：格是窗口相对时间，字幕是原片绝对时间；先平移再对齐，写清单时再补回绝对时间。
  const windowLines = subInfo.lines
    .map((line) => ({ ...line, from: Number(line.from) - offset, to: Number(line.to) - offset }))
    .filter((line) => line.to > 0 && line.from < dur);
  const aligned = alignLinesToCells(plan.rects, windowLines, { maxCharsPerCell: 240, markCarryOver: true });
  if (subInfo.ok) {
    p.emit(`字幕对齐: 窗口内 ${windowLines.length} 句（共 ${subInfo.lines.length} 句）`);
  }
  const windowLabel = (offset > 0 || Math.abs(dur - src.duration) > 0.01)
    ? `${clockText(p.win.start)}–${clockText(p.win.end)}`
    : '';
  let indexText = '';
  let indexPath = '';
  if (emitIndex) {
    indexText = formatIndex({
      input: local ? `本地 ${src.meta?.name || src.title}` : src.meta?.bvid,
      duration: dur,
      width: plan.width,
      height: plan.height,
      cells: aligned,
      lines: windowLines,
      source: subInfo.source,
      tokens: plan.tokens,
      maxChars: profile.indexMaxChars,
      offset,
      windowLabel,
    });
    indexPath = path.join(root, `${p.watchId}-${sbStamp}-index.txt`);
    const written = writeTextFile(indexPath, `${indexText}\n`);
    if (!written.ok) p.emit(`INDEX: 写盘失败（${String(written.error ?? '未知错误').slice(0, 120)}）`);
  }
  // P49-R3：完整台词总是落盘（0 句也写），路径给 `LINES:`；debrief 可复用。
  // R7：ASR 生成的台词写 `<数据根>/video/subs`（与 `data/video/{asr,subs,tmp}` 边界一致）；
  //     字幕转录仍写原来的 `shots/subs`，不改既有行为。
  let linesPath = '';
  const linesDir = subInfo.asr ? videoAsrSubsRoot() : videoSubsRoot();
  const linesFile = path.join(linesDir, `${p.watchId}-${sbStamp}-lines.json`);
  {
    const payload = {
      source: subInfo.source || '',
      bvid: local ? '' : src.meta?.bvid,
      from: Number(p.win.start.toFixed(3)),
      to: Number(p.win.end.toFixed(3)),
      ...(subInfo.asr ? { asr: subInfo.asr } : {}),
      lines: windowLines.map((line) => ({
        from: Number((Number(line.from) + offset).toFixed(3)),
        to: Number((Number(line.to) + offset).toFixed(3)),
        text: line.text,
      })),
    };
    const written = writeJsonFile(linesFile, payload);
    if (written.ok) linesPath = linesFile;
  }
  const planMs = (Date.now() - planStartedAt) / 1000;
  return {
    sbStamp, root, offset, dur, profile, maxCells, budget, hd,
    scan, cuts, scores, plan, cacheState, scanMs, planMs,
    subInfo, windowLines, aligned, indexText, indexPath, linesPath,
  };
}

/** 285s 安全网/规划估算后的文字回退：INDEX/LINES 照给，**不出 SHEET**，exit 0。 */
function deadlineFallback(p, planCtx, { startedAt, reason = 'deadline' } = {}) {
  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (planCtx.indexPath && planCtx.indexText) {
    p.emit(indexLine(planCtx.indexPath));
    p.emit(planCtx.indexText);
  }
  if (planCtx.linesPath) p.emit(linesLine(planCtx.linesPath));
  p.stats = {
    scanMs: planCtx.scanMs, planMs: planCtx.planMs, renderMs: 0, totalSec,
    tokens: planCtx.plan.tokens, bytes: 0, cache: planCtx.cacheState,
  };
  p.emit(elapsedLine({
    totalSec, scanMs: planCtx.scanMs, renderMs: 0, cells: `${planCtx.plan.count} 格`,
    tokens: planCtx.plan.tokens, imageBytes: 0,
  }));
  p.emit(statsLine({
    scanMs: planCtx.scanMs, planMs: planCtx.planMs, renderMs: 0, totalSec,
    tokens: planCtx.plan.tokens, bytes: 0, hd: planCtx.hd, cache: planCtx.cacheState, aborted: reason,
  }));
  appendHistory(p, {
    mode: 'storyboard',
    frames: false,
    sheet: '',
    subs: '',
    board: '',
    cells: 0,
    cellCount: 0,
    imageBytes: 0,
    hasLines: planCtx.windowLines.length > 0,
    tokenEstimate: planCtx.plan.tokens,
    index: planCtx.indexPath,
    aborted: true,
  }, `（超时回退 · 文字清单）`);
  finish({
    ok: true,
    exitCode: 0,
    errors: ['（超时保护：已回文字清单，没有出图；建议 --from/--to 分段）'],
  });
}

/** 慢源/顺序回退的 SLOW 行（stdout；debrief 会转发 `SLOW:`）。 */
function reportSlow(p, info) {
  if (!info) return;
  if (info.kind === 'skip') {
    p.emit(`SLOW: skipped ${info.index}/${info.total}`);
    return;
  }
  p.emit(`SLOW: 取帧失败 ${info.index}/${info.total}，已用备用源（qn ${info.qn ?? '?'}）`);
}

/**
 * 分镜路径：规划（buildStoryboardPlan）→ 逐格取帧拼图 → 编码 JPEG → 字幕条 → 记账。
 * 任何一步失败都带原因退出（7），旧九宫格路径不受影响；285s 收口时走文字回退（exit 0）。
 * P49-R4：窗口 32–240s 的 B站 片优先「单次顺序取帧」，失败回退逐点 + 备用直链。
 */
async function runStoryboard(p) {
  const startedAt = Date.now();
  const planCtx = await buildStoryboardPlan(p, { emitIndex: true });
  const {
    sbStamp, root, offset, plan, profile, subInfo, windowLines, cacheState, scanMs, planMs, hd,
    indexText, indexPath, linesPath,
  } = planCtx;
  const deadline = startedAt + HARD_DEADLINE_MS;
  const estRenderMs = 3000 + plan.count * 700 + (Number(profile.stripRows) || 24) * 150;
  if (Date.now() > deadline) deadlineFallback(p, planCtx, { startedAt });
  if (deadline - Date.now() < estRenderMs) deadlineFallback(p, planCtx, { startedAt });
  if (indexPath) {
    p.emit(indexLine(indexPath));
    if (indexText) p.emit(indexText);
  }
  if (linesPath) p.emit(linesLine(linesPath));

  const out = path.join(root, `${p.watchId}-${sbStamp}-board.jpg`);
  /**
   * P49-R4：顺序取帧只在 B站 窗口 32–240s + 段中点时启用。
   * 31s 默认样片的 SHEET/SUBS 要逐字节回归，所以 ≤31s 仍走原逐点路径。
   */
  const seqEligible = !p.local
    && p.args.pick !== 'sharp'
    && planCtx.dur > SEQ_MIN_SPAN_SEC
    && planCtx.dur <= SEQ_MAX_SPAN_SEC;
  let seqFps = 0;
  if (seqEligible) seqFps = await probeAvgFrameRate(p.ffmpeg, p.source);
  const frameAt = (rect) => offset + Number(rect.frameAt ?? (Number(rect.from) + Number(rect.to)) / 2);
  let rendered;
  let usedSequential = false;
  const renderStartedAt = Date.now();
  let progressBucket = 0;
  const onCell = (i) => {
    if (Date.now() > deadline) {
      throw new StoryboardError('到 285s 收口线，停止取帧', { code: 'STORYBOARD_DEADLINE' });
    }
    const bucket = Math.floor(((i + 1) * 8) / Math.max(1, plan.count));
    if (bucket > progressBucket) {
      progressBucket = bucket;
      progress(p, '3/4', `取帧 ${i + 1}/${plan.count}`);
    }
    if (i === plan.count - 1) progress(p, '4/4', '拼图编码');
  };
  const baseRender = {
    source: p.source,
    width: plan.width,
    height: plan.height,
    rects: plan.rects,
    ffmpeg: p.ffmpeg,
    out,
    frameAt,
    burn: p.args.burn,
    root: shotsRoot(),
    onCell,
  };
  if (seqEligible) {
    try {
      progress(p, '3/4', `顺序取帧 ${plan.count} 格`);
      rendered = await renderStoryboardSequential({
        ...baseRender,
        start: offset,
        span: planCtx.dur,
        fps: seqFps,
        timeoutMs: Math.max(5000, Math.min(180000, deadline - Date.now())),
      });
      usedSequential = true;
    } catch (error) {
      const code = error instanceof StoryboardError ? error.code : 'STORYBOARD_SEQUENTIAL_FAILED';
      if (code === 'STORYBOARD_DEADLINE') deadlineFallback(p, planCtx, { startedAt });
      p.emit('SLOW: sequential-fallback');
      p.emit(`（顺序取帧失败：${String(error?.message ?? error).slice(0, 160)}；回退逐点 seek）`);
    }
  }
  if (!rendered) {
    try {
      rendered = await renderStoryboard({
        ...baseRender,
        pick: p.args.pick,
        fallbackSources: p.fallbacks,
        onSlow: (info) => reportSlow(p, info),
      });
    } catch (error) {
      const code = error instanceof StoryboardError ? error.code : 'STORYBOARD_FAILED';
      if (code === 'STORYBOARD_DEADLINE') deadlineFallback(p, planCtx, { startedAt });
      const messages = [`分镜失败：${code} ${String(error?.message ?? error).slice(0, 240)}`];
      const line = String(error?.stderr ?? '').trim().split('\n').slice(-2).join(' / ');
      if (line) messages.push(`  ${line}`);
      messages.push('（要回旧的等间隔九宫格：加 --uniform 重跑；分镜失败不影响其它命令）');
      fail(messages, 7);
    }
  }
  // P49-R4 调试：`--compare-sequential` 再跑一遍逐点路径，只比格数/画布/字节，不改变最终产物。
  if (p.args.compareSequential && usedSequential) {
    const cmpOut = path.join(root, `${p.watchId}-${sbStamp}-board-cmp.jpg`);
    try {
      const point = await renderStoryboard({
        ...baseRender, out: cmpOut, pick: p.args.pick, fallbackSources: p.fallbacks, onSlow: (info) => reportSlow(p, info),
      });
      const match = rendered.cells.length === point.cells.length
        && rendered.width === point.width && rendered.height === point.height;
      p.emit(`SEQ-COMPARE: cells=${rendered.cells.length}/${point.cells.length} canvas=${rendered.width}x${rendered.height}/${point.width}x${point.height} bytes=${rendered.bytes}/${point.bytes} match=${match ? 1 : 0}`);
    } catch (error) {
      p.emit(`SEQ-COMPARE: failed ${String(error?.message ?? error).slice(0, 120)}`);
    } finally {
      try { fs.rmSync(cmpOut, { force: true }); } catch {}
    }
  }

  // P49-R3：--hd 超过 1.2MB → 1152/q5 降档一次；仍超报 STORYBOARD_TOO_LARGE。
  if (hd && rendered.bytes > MAX_BOARD_BYTES) {
    const before = rendered.bytes;
    try {
      const small = await reencodeDownscale(p.ffmpeg, rendered.out, { maxWidth: 1152, quality: 5, root: shotsRoot() });
      p.emit(`（--hd 自动降档：${rendered.width}→${small.width} 宽 / q=5 · ${before}→${small.bytes} 字节）`);
      rendered = { ...rendered, out: small.out, bytes: small.bytes, width: small.width, height: small.height };
    } catch (error) {
      fail([`分镜失败：STORYBOARD_ENCODE_FAILED ${String(error?.message ?? error).slice(0, 200)}`], 7);
    }
  }
  if (hd && rendered.bytes > MAX_BOARD_BYTES) {
    fail([`分镜失败：STORYBOARD_TOO_LARGE ${rendered.bytes} 字节 > 1.2MB；建议 --max-cells 减少格数`], 7);
  }

  p.emit(sheetLine(rendered.out));
  let strip = null;
  if (deadline - Date.now() >= 5000) {
    strip = await maybeSubtitleStrip(
      p, planCtx, subInfo, plan.rects, offset, windowLines, windowLines.length > 0, profile.stripRows,
      {
        frameRate: seqFps,
        sequential: seqEligible,
        timeoutMs: Math.max(5000, Math.min(180000, deadline - Date.now())),
      },
    );
  } else {
    p.emit('（剩余时间不足，跳过字幕条；SHEET 已出）');
  }
  const imageBytes = rendered.bytes + (strip?.bytes ?? 0);
  const renderMs = (Date.now() - renderStartedAt) / 1000;
  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  p.emit(`（${plan.count} 格 · ${rendered.bytes} 字节 · 取帧 ${p.args.pick === 'sharp' ? 'sharp（3 候选比锐度）' : '段中点'} · 总耗时 ${totalSec}s）`);
  p.stats = {
    scanMs, planMs, renderMs, totalSec, tokens: plan.tokens, bytes: imageBytes, cache: cacheState,
  };
  p.emit(elapsedLine({
    totalSec, scanMs, renderMs, cells: `${plan.count} 格`, tokens: plan.tokens, imageBytes,
  }));
  p.emit(statsLine({
    scanMs, planMs, renderMs, totalSec, tokens: plan.tokens, bytes: imageBytes,
    hd, cache: cacheState, seq: usedSequential,
  }));
  if (p.args.keepMp4) p.emit(p.local ? '（本地视频不需要 --keep-mp4）' : '（分镜模式不下载原片：需要原片请用 --uniform --keep-mp4）');
  const statsText = pruneShotsStats();
  if (statsText) p.emit(statsText);

  // 观看历史：分镜单独记 mode=storyboard（旧记录不受影响）。
  appendHistory(p, {
    mode: 'storyboard',
    frames: true,
    sheet: rendered.out,
    subs: strip?.path ?? '',
    board: rendered.out,
    cells: plan.count,
    cellCount: plan.count,
    imageBytes,
    hasLines: windowLines.length > 0,
    tokenEstimate: plan.tokens,
    index: indexPath,
    aborted: false,
  }, `（分镜 ${plan.count} 格）`);
  p.artifacts = { board: rendered.out, subs: strip?.path ?? '', index: indexPath, lines: linesPath };
}

/** 单帧放大（`--at` / `--cell`）：复用分镜规划（扫描缓存/档位），取一帧原生分辨率（上限 1920×1080，
 * 不放大 720p），左下角烧「时间 格号」，只回 1 张 SHEET，并记 `mode=zoom`。
 */
async function runZoom(p) {
  const startedAt = Date.now();
  const planCtx = await buildStoryboardPlan(p, { emitIndex: false });
  const {
    sbStamp, root, offset, dur, plan, aligned, cacheState, scanMs, planMs, linesPath,
  } = planCtx;
  const cells = Array.isArray(plan.rects) ? plan.rects : [];
  if (!cells.length) fail(['放大失败：分镜规划没有格'], 7);

  const target = pickZoomTarget({
    cells,
    cell: p.args.cell,
    at: p.args.at ? Math.min(Math.max(0, parseClock(p.args.at)), Math.max(0, p.src.duration - 0.05)) : null,
    offset,
  });
  if (!target.ok) fail([`放大失败：${target.error}`], target.code === 'NO_CELLS' ? 7 : 2);
  const { rect, atAbs, cellIndex } = target;
  const fromAbs = offset + Number(rect?.from ?? 0);
  const toAbs = offset + Number(rect?.to ?? dur);

  const renderStartedAt = Date.now();
  let frame = null;
  let lastFrameError = null;
  const zoomSources = [p.source, ...p.fallbacks];
  for (let i = 0; i < zoomSources.length; i += 1) {
    try {
      frame = await pullFrameRaw(p.ffmpeg, zoomSources[i], atAbs, { maxWidth: 1920, maxHeight: 1080 });
      if (i > 0) p.emit(`SLOW: 取帧失败 1/1，已用备用源（qn ${zoomSources[i].qn ?? '?'}）`);
      break;
    } catch (error) {
      lastFrameError = error;
    }
  }
  if (!frame) {
    const code = lastFrameError instanceof StoryboardError ? lastFrameError.code : 'ZOOM_FRAME_FAILED';
    fail([`放大失败：${code} ${String(lastFrameError?.message ?? lastFrameError).slice(0, 240)}`], 7);
  }

  // 角标只用点阵字体（数字/冒号/空格）：`03:29 5`；「第 5 格 / 起–止」在 AT: 行里。
  const label = zoomBadgeLabel({ atSec: atAbs, cellIndex });
  const scale = 4;
  const badgeY = Math.max(2, frame.height - 16 - textHeight(scale));
  drawTextOutlined(frame.buffer, frame.width, frame.height, label, 16, badgeY, scale, BADGE_FG, BADGE_OUTLINE, 2);

  const out = path.join(root, zoomFileName(p.watchId, sbStamp));
  let rendered;
  try {
    rendered = await encodeBoard(frame.buffer, frame.width, frame.height, out, { ffmpeg: p.ffmpeg, quality: 2, root: shotsRoot() });
    if (rendered.bytes > MAX_ZOOM_BYTES) {
      rendered = await encodeBoard(frame.buffer, frame.width, frame.height, out, { ffmpeg: p.ffmpeg, quality: 5, root: shotsRoot() });
    }
    if (rendered.bytes > MAX_ZOOM_BYTES) {
      throw new StoryboardError(`单帧图超过 1.2MB（${rendered.bytes} 字节）`, { code: 'ZOOM_TOO_LARGE' });
    }
  } catch (error) {
    const code = error instanceof StoryboardError ? error.code : 'ZOOM_ENCODE_FAILED';
    fail([`放大失败：${code} ${String(error?.message ?? error).slice(0, 240)}`], 7);
  }

  const renderMs = (Date.now() - renderStartedAt) / 1000;
  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const tokens = imageTokens(frame.width, frame.height);
  const cell = aligned.find((item) => Number(item.index) === cellIndex);
  const lines = Array.isArray(cell?.lines) ? cell.lines : [];
  const preview = lines.slice(0, 6).map((line) => line.text).join(' / ');
  const native = resolutionNote(frame.width, frame.height);
  p.emit(sheetLine(rendered.out));
  if (linesPath) p.emit(linesLine(linesPath));
  p.emit(`AT: ${clockText(atAbs)} · 第 ${cellIndex} 格（${clockText(fromAbs)}–${clockText(toAbs)}）`);
  p.emit(`（单帧 ${native} · ${rendered.bytes} 字节 · 该格 ${lines.length} 句）`);
  if (preview) p.emit(`台词: ${preview}`);
  p.stats = {
    scanMs, planMs, renderMs, totalSec, tokens, bytes: rendered.bytes, cache: cacheState,
  };
  p.emit(elapsedLine({
    totalSec, scanMs, renderMs, cells: '单帧', tokens, imageBytes: rendered.bytes,
  }));
  p.emit(statsLine({
    scanMs, planMs, renderMs, totalSec, tokens, bytes: rendered.bytes, hd: false, cache: cacheState, zoom: true,
  }));

  appendHistory(p, {
    mode: 'zoom',
    frames: true,
    sheet: rendered.out,
    cells: 0,
    cellCount: 0,
    imageBytes: rendered.bytes,
    hasLines: lines.length > 0,
    tokenEstimate: tokens,
    zoom: {
      at: clockText(atAbs),
      cell: cellIndex,
      from: Number(fromAbs.toFixed(2)),
      to: Number(toAbs.toFixed(2)),
    },
  }, `（单帧 · ${clockText(atAbs)}）`);
  p.artifacts = { board: rendered.out, index: '', lines: linesPath };
}

/**
 * 字幕源：`--subtitle-file` 优先 → 本地 sidecar → B站 官方/AI 字幕。
 * `--no-subtitle` 或显式空 JSON 表示"这条没有字幕"，**不再回退去抓 B站**；失败不阻塞画面。
 * @returns {Promise<{ok:boolean, lines:Array, source:string, error?:string, empty?:boolean}>}
 */
async function resolveStoryboardSubtitles(p) {
  const { args, local, src } = p;
  if (args.noSubtitle) {
    p.emit('字幕: 明确没有字幕（--no-subtitle），不抓 B站');
    return { ok: false, lines: [], source: '', error: '--no-subtitle', empty: true };
  }
  if (args.subtitleFile) {
    const loaded = loadSubtitleFile(args.subtitleFile);
    if (loaded.ok && loaded.empty) {
      p.emit(`字幕: ${loaded.source}（0 句，明确没有字幕；不抓 B站）`);
      return { ok: false, lines: [], source: '', error: '字幕文件为空（明确没有字幕）', empty: true };
    }
    if (loaded.ok) {
      p.emit(`字幕: ${loaded.source}（--subtitle-file）`);
      return loaded;
    }
    if (local) {
      p.emit(`字幕: --subtitle-file 读失败（${loaded.error}）；本地视频不再抓 B站`);
      return { ok: false, lines: [], source: '', error: loaded.error };
    }
    p.emit(`字幕: --subtitle-file 读失败（${loaded.error}）→ 继续找 B站 字幕`);
  }
  if (local) {
    const side = findSidecar(src.meta?.file);
    if (side.ok) {
      const loaded = loadSubtitleFile(side.path);
      if (loaded.ok) {
        const source = `sidecar-${side.ext}`;
        p.emit(`字幕: ${source}（${loaded.lines.length} 句）`);
        return { ...loaded, source };
      }
      p.emit(`字幕: sidecar-${side.ext} 解析失败（${loaded.error}）`);
    } else {
      p.emit('字幕: 无（本地视频没有同名 .srt/.ass/.vtt）');
    }
    return { ok: false, lines: [], source: '', error: side.error || '本地视频没有字幕' };
  }
  const sub = await src.subtitles();
  if (sub.ok) {
    p.emit(`字幕: ${sub.source}`);
    return sub;
  }
  p.emit(`字幕: 无（${sub.error}）`);
  return { ok: false, lines: [], source: '', error: sub.error };
}

/**
 * R7：显式 `--asr` 且字幕为空时跑本地耳朵。
 * 失败**不阻塞画面**（与字幕失败同口径）：打印可读原因，返回空行；绝不偷偷上云。
 * @returns {Promise<{ok:boolean, lines:Array, source:string, error?:string, asr?:object}>}
 */
async function resolveAsrSubtitles(p, { offset = 0, duration = 0 } = {}) {
  if (p.src?.dash) {
    p.emit('台词: 跳过本地识别（--hd/--at/--cell 的高清源只有画面，没有音轨；去掉这些参数再试）');
    p.asrError = 'ASR_NO_AUDIO_STREAM';
    return { ok: false, lines: [], source: '', error: '高清源没有音轨', asr: false };
  }
  const meta = providerMeta(p.asr.provider);
  const label = p.asr.cloud ? `${meta.label} + 云端兜底` : meta.label;
  p.emit(`台词: 本地识别（${label} · ${p.asr.language || 'auto'}）…`);
  let result;
  try {
    result = await transcribe({
      src: p.src,
      from: offset,
      to: offset + duration,
      provider: p.asr.provider,
      contentKind: p.asr.contentKind,
      language: p.asr.language,
      ffmpeg: p.ffmpeg,
      cache: true,
      cloud: p.asr.cloud,
      cloudKey: p.asr.cloudKey,
      cloudBaseUrl: p.asr.cloudBaseUrl,
      cloudUsageFile: p.asr.cloudUsageFile,
    });
  } catch (error) {
    result = {
      ok: false,
      code: 'ASR_LOCAL_FAILED',
      error: String(error?.message ?? error).slice(0, 300),
      hint: '本地识别失败不阻塞画面；可先看字幕/画面',
    };
  }
  const mapped = asrLinesFromResult(result, { offset });
  if (!mapped.ok) {
    p.asrError = mapped.code || 'ASR_LOCAL_FAILED';
    p.emit(`台词: 本地识别失败（${mapped.code || 'ASR_LOCAL_FAILED'}：${mapped.error || '没有识别到台词'}）`);
    p.emit('（不偷偷上云；SenseVoice 看 <本机路径> 环境，Qwen 先起边车）');
    return { ok: false, lines: [], source: '', error: mapped.error || '本地识别失败', asr: false };
  }
  const seconds = (Math.max(0, Number(result.ms) || 0) / 1000).toFixed(1);
  const sourceKind = result.provider === 'cloud-dashscope' ? '云端识别' : '本地识别';
  p.emit(`台词来源: ${sourceKind}（${providerMeta(result.provider).label}）`);
  if (result.cost) p.emit(`（云端计费：${Number(result.cost.seconds || 0).toFixed(1)}s · ¥${Number(result.cost.cny || 0).toFixed(4)}）`);
  p.emit(`台词: ${sourceKind}（${providerMeta(result.provider).label} · ${mapped.lines.length} 句 · ${seconds}s${result.cached ? ' · 缓存命中' : ''}）`);
  return {
    ok: true,
    lines: mapped.lines,
    source: mapped.source,
    asr: { provider: mapped.provider, model: mapped.model, ms: mapped.ms, cached: mapped.cached, lang: mapped.lang },
  };
}

/** 窗口里取 3 个点粗判是否烧了硬字幕（320×180 raw 帧，够算白字/暗底对比）。 */
async function detectHardSubs(p) {
  const start = p.win.start;
  const span = p.win.end - p.win.start;
  const scores = [];
  for (const ratio of [0.2, 0.5, 0.8]) {
    const at = start + span * ratio;
    try {
      const frame = await extractFrameRaw(p.ffmpeg, p.source, at, 320, 180, { timeoutMs: 20000 });
      scores.push(hardSubScore(frame.buffer, 320, 180));
    } catch {
      return false;
    }
  }
  return likelyHardSubs(scores);
}

/** 字幕条取点回退（没有字幕行时）：按格中点，近似等间隔；最多 `maxRows` 个。 */
export function cellStripTimes(rects, offset, maxRows = 24) {
  const abs = (Array.isArray(rects) ? rects : [])
    .map((r) => offset + Number(r.frameAt ?? (Number(r.from) + Number(r.to)) / 2))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
  if (abs.length <= maxRows) return abs;
  return Array.from({ length: maxRows }, (_, i) => abs[Math.round((i * (abs.length - 1)) / Math.max(1, maxRows - 1))]);
}

/**
 * 字幕条：裁画面下方 16%（0.82–0.98）、宽 1280、最多 `stripRows` 行，复用旧 `subsBand`。
 *
 * R7 取样：有字幕行时按**行中点**（去重连续同文本、最多 24 行），不再按格 frameAt——
 * 这样 47s 不会把同一句抽三遍，29min 长格里的 46 句也不会只截一段。
 * 没有字幕行才退回格中点/硬字幕。没有字幕源也没有硬字幕时跳过（不报错）；`--no-strip` 直接关。
 */
async function maybeSubtitleStrip(p, planCtx, subInfo, rects, offset, windowLines, hasLines, stripRows = 24, {
  frameRate = 0, sequential = false, timeoutMs = 0,
} = {}) {
  if (p.args.noStrip) { p.emit('（--no-strip：不出字幕条）'); return null; }
  let sourceLabel = subInfo.ok ? subInfo.source : '';
  if (!hasLines) {
    let hard = false;
    try { hard = await detectHardSubs(p); } catch {}
    if (!hard) {
      p.emit('（没有字幕源、也没检出硬字幕 → 跳过字幕条）');
      return null;
    }
    sourceLabel = '硬字幕（粗判）';
    p.emit('（无字幕轨，按硬字幕出条）');
  }
  const spanEnd = offset + planCtx.dur;
  const lineTimes = (hasLines ? stripTimesFromLines(windowLines, { offset, maxRows: stripRows }) : [])
    .filter((t) => t >= offset - 0.01 && t <= spanEnd + 0.01);
  const fromLines = hasLines && lineTimes.length > 0;
  const times = fromLines ? lineTimes : cellStripTimes(rects, offset, stripRows);
  if (!times.length) return null;
  const out = path.join(planCtx.root, `${p.watchId}-${planCtx.sbStamp}-subs.jpg`);
  // P49-R4：顺序路径一次解出所有字幕行（失败回退逐行 seek，不整单失败）。
  if (sequential) {
    try {
      const seq = await renderStripSequential({
        ffmpeg: p.ffmpeg,
        source: p.source,
        start: offset,
        span: planCtx.dur,
        times,
        width: 1280,
        band: [0.82, 0.98],
        out,
        root: shotsRoot(),
        fps: frameRate,
        timeoutMs: timeoutMs > 0 ? timeoutMs : 180000,
      });
      p.emit(`${subsLine(seq.out)}\n（画面下方 16% 字幕带，竖排 ${seq.rows} 条 · ${sourceLabel}${fromLines ? ' · 按字幕行中点取样' : ' · 按格中点取样'}）`);
      return { path: seq.out, bytes: seq.bytes, sequential: true };
    } catch (error) {
      p.emit('SLOW: sequential-fallback');
      p.emit(`（字幕条顺序取帧失败：${String(error?.message ?? error).slice(0, 120)}；回退逐行 seek）`);
    }
  }
  const dir = path.join(planCtx.root, `.frames-${planCtx.sbStamp}-subs`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 末尾 seek 可能抽不到帧（容器比视频流长）：单点失败跳过，编号连续才不会让 subsBand 断档。
    let grabbed = 0;
    for (const at of times) {
      try {
        extractFrame(p.ffmpeg, p.source, at, path.join(dir, `s${String(grabbed).padStart(2, '0')}.jpg`), { timeoutMs: 45000 });
        grabbed += 1;
      } catch {}
    }
    if (!grabbed) { p.emit('（字幕条没取到帧，忽略——不影响 SHEET）'); return null; }
    const strip = subsBand(p.ffmpeg, dir, 's', grabbed, out, { width: 1280, band: [0.82, 0.98] });
    if (!strip) { p.emit('（字幕条没生成，忽略——不影响 SHEET）'); return null; }
    const bytes = fileBytes(strip);
    p.emit(`${subsLine(strip)}\n（画面下方 16% 字幕带，竖排 ${grabbed} 条 · ${sourceLabel}${fromLines ? ' · 按字幕行中点取样' : ' · 按格中点取样'}）`);
    return { path: strip, bytes };
  } catch (error) {
    p.emit(`（字幕条生成失败，忽略：${String(error?.message ?? error).slice(0, 120)}）`);
    return null;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * 旧等间隔九宫格路径（`--uniform`）：转场吸附 + 抽 N 帧 + 拼图 + 可选字幕带/字幕条 + 原片。
 * 产物写 `outDir`（默认 `<数据根>/shots/video`）；写盘失败回退 runtime 根。
 */
async function runUniform(p) {
  const { args, src } = p;
  const N = p.gridCols * p.gridRows;
  const span = p.win.end - p.win.start;
  let times = planTimes({ duration: src.duration, count: N, start: p.win.start, end: p.win.end });
  let how = `等间隔（窗口 ${p.win.start.toFixed(1)}–${p.win.end.toFixed(1)}s，每 ${(span / N).toFixed(1)} 秒一帧）`;
  if (!args.uniform) {
    // 转场扫描：R1 实测 1138s 的视频全片扫一遍 5.8s；给 90 秒兜底，超时就退回纯等间隔。
    const scenes = scanScenes(p.ffmpeg, p.source, { threshold: 0.3, timeoutMs: 90000 });
    if (scenes === null) {
      how = `纯等间隔（转场扫描超时/失败 → 每 ${(span / N).toFixed(1)} 秒一帧）`;
    } else {
      const inWindow = scenes.filter((t) => t >= p.win.start && t <= p.win.end);
      const half = span / N / 2;
      const snapped = snapTimes({ times, scenes: inWindow, half });
      times = snapped.times;
      how = inWindow.length
        ? `等间隔骨架（保覆盖）+ 吸附画面变化点（${inWindow.length} 处；${snapped.snapped}/${N} 帧吸到，阈值 0.3）`
        : `纯等间隔（窗口内未检出画面变化${scenes.length ? `；全片 ${scenes.length} 处` : ''} → 每 ${(span / N).toFixed(1)} 秒一帧）`;
    }
  }
  p.emit(`取帧方式: ${how}`);
  p.emit(`时间点  : ${formatTimes(times)}`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const defaultDir = videoShotsRoot();
  const outDir = args.outDir ? path.resolve(args.outDir) : defaultDir;
  const isDefaultOutDir = path.resolve(outDir) === path.resolve(defaultDir);
  const sheetPathFor = (root) => path.join(root, `${p.watchId}-${stamp}-${p.gridCols}x${p.gridRows}.jpg`);
  const subsPathFor = (root) => path.join(root, `${p.watchId}-${stamp}-subs.jpg`);
  const stripPathFor = (root) => path.join(root, `${p.watchId}-${stamp}-substrip.jpg`);
  const isWriteFailure = (error) => {
    const text = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
    return /Could not open file|Permission denied|I\/O error|No such file or directory|磁盘|拒绝访问/i.test(text);
  };

  /**
   * 一轮完整抽帧：抽 N 帧 → 拼九宫格；可选字幕带 / 字幕条。
   * 帧目录和产物都落在 root 下，避免跨盘搬家。
   */
  const render = (root) => {
    const frameDir = path.join(root, `.frames-${stamp}`);
    const stripDir = path.join(root, `.frames-${stamp}-strip`);
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(frameDir, { recursive: true });
    const sheet = sheetPathFor(root);
    let subs = '';
    try {
      extractFrames(p.ffmpeg, p.source, times, frameDir, { prefix: 'f', timeoutMs: 60000 });
      tileFrames(p.ffmpeg, frameDir, 'f', times.length, p.gridCols, p.gridRows, sheet, { width: 480 });
      p.emit(`\nSHEET: ${sheet}`);
      try {
        const band = subsBand(p.ffmpeg, frameDir, 'f', times.length, subsPathFor(root));
        if (band) { subs = band; p.emit(`${subsLine(band)}\n（同一批帧的底部字幕带，竖排 ${times.length} 条）`); }
      } catch {
        p.emit('（字幕带版生成失败，忽略——不影响 SHEET）');
      }
      if (args.substrip) {
        try {
          const every = Math.max(1, Number(args.substrip) || 7);
          const rows = Math.max(4, Math.min(20, Math.ceil(span / every)));
          const dense = planTimes({ duration: src.duration, count: rows, start: p.win.start, end: p.win.end });
          fs.mkdirSync(stripDir, { recursive: true });
          extractFrames(p.ffmpeg, p.source, dense, stripDir, { prefix: 's', timeoutMs: 60000 });
          const strip = subsStrip(p.ffmpeg, stripDir, 's', dense.length, stripPathFor(root));
          if (strip) p.emit(`${stripLine(strip)}\n（每 ${every} 秒一帧 × ${dense.length} 行 · 画面下方 32% 字幕带）`);
        } catch (e) {
          p.emit(`（字幕条生成失败，忽略：${String(e.message).slice(0, 120)}）`);
        }
      }
    } finally {
      for (const dir of [frameDir, stripDir]) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    }
    return { sheet, subs };
  };

  let root = outDir;
  let result;
  let frameError = null;
  let usedFallback = false;
  try {
    result = render(root);
  } catch (error) {
    if (isDefaultOutDir && error instanceof FrameError && isWriteFailure(error)) {
      // 兜底：本机工程目录是 Low 完整性，万一数据根没写权限，就落到 runtime 下（同盘同级）。
      root = path.join(p.fallbackShotsRoot, 'video');
      usedFallback = true;
      p.emit(`\n（默认缓存目录写不进去，已回退：${root}）`);
      try { result = render(root); } catch (error2) { frameError = error2; }
    } else {
      frameError = error;
    }
  }
  if (frameError) {
    const messages = [`ffmpeg 抽帧失败：${String(frameError.message).slice(0, 200)}`];
    const line = String(frameError.stderr ?? '').split('\n').map((s) => s.trim()).filter(Boolean).slice(-2).join(' / ');
    if (line) messages.push(`  ${line}`);
    fail(messages, 6);
  }

  // ── 原片：默认不落盘；只有显式 --keep-mp4 才下载（有体积上限；本地视频不用下载） ──
  if (args.keepMp4 && !p.local) {
    const mp4 = path.join(root, `${p.watchId}-${stamp}.mp4`);
    const maxBytes = (args.maxMb ?? 200) * 1024 * 1024;
    const dl = await p.src.downloadOriginal({ dest: mp4, maxBytes, timeoutMs: 240000 });
    if (dl.ok) p.emit(`（原片保留: ${mp4}（${(dl.bytes / 1024 / 1024).toFixed(2)} MB）`);
    else p.emit(`（原片下载失败：${dl.code} ${dl.error}；不影响已生成的图）`);
  } else if (!p.local) {
    p.emit('（原片未下载；需要换参数重抽时加 --keep-mp4）');
  }

  if (isDefaultOutDir && !usedFallback) {
    const statsText = pruneShotsStats();
    if (statsText) p.emit(statsText);
  } else if (usedFallback) {
    const statsText = pruneShotsStats({ root: p.fallbackShotsRoot });
    if (statsText) p.emit(statsText);
  } else {
    p.emit('（自定义 outDir：跳过默认 shots 清理）');
  }

  if (!p.local) {
    p.emit('（提示：这条视频若有官方字幕，先跑 `node bili.mjs subtitles <BV>` 更省也更准——'
      + '抽帧是给"字幕没官方轨、或要看画面/界面"的情况用的）');
  }

  appendHistory(p, {
    mode: 'frames',
    frames: true,
    sheet: result.sheet,
    subs: result.subs || '',
  }, '（抽帧）');
  p.artifacts = { board: result.sheet, subs: result.subs || '' };
}

/**
 * 统一写观看历史：`--no-history` / `SURFCORE_WATCH_PARENT` 由 history.mjs 判断；
 * 记录字段与旧 bili-watch 逐字一致；成功后打印 `[观看历史] 已记一笔：…`。
 */
function appendHistory(p, partial, label) {
  if (!historyEnabled({ noHistory: p.args.noHistory, env: p.env })) return null;
  const local = p.local;
  const entry = {
    at: new Date().toISOString(),
    bvid: local ? '' : (p.src.meta?.bvid || ''),
    aid: local ? '' : (p.src.aid || ''),
    title: p.src.title,
    up: p.src.owner,
    upMid: p.src.upMid,
    duration: p.src.duration,
    tname: p.src.tname,
    source: historySource(p.env),
    local: Boolean(local),
    ...partial,
  };
  const rec = appendWatchSafe(entry, { noHistory: p.args.noHistory, env: p.env });
  if (rec.ok) {
    const name = local ? (p.src.meta?.name || p.src.title) : (p.src.meta?.bvid || p.watchId);
    p.historyEntry = rec.item || entry;
    p.emit(`[观看历史] 已记一笔：${name}${label}`);
  }
  return rec;
}

/**
 * 纯函数：旧九宫格的时间点与说明（`--uniform` 的扫描吸附结果由调用方给 scenes）。
 * 抽出来给测试；`scenes === null` 表示扫描失败/超时。
 * @param {{duration:number, count:number, start:number, end:number, scenes?:number[]|null, uniform?:boolean}} opts
 */
export function uniformPlan({ duration, count, start = 0, end = duration, scenes = undefined, uniform = false } = {}) {
  const N = Math.max(1, Math.floor(Number(count) || 1));
  const span = Math.max(0, Number(end) - Number(start));
  let times = planTimes({ duration, count: N, start, end });
  let how = `等间隔（窗口 ${Number(start).toFixed(1)}–${Number(end).toFixed(1)}s，每 ${(span / N).toFixed(1)} 秒一帧）`;
  if (!uniform) {
    if (scenes === null) {
      how = `纯等间隔（转场扫描超时/失败 → 每 ${(span / N).toFixed(1)} 秒一帧）`;
    } else if (Array.isArray(scenes)) {
      const inWindow = scenes.filter((t) => t >= start && t <= end);
      const half = span / N / 2;
      const snapped = snapTimes({ times, scenes: inWindow, half });
      times = snapped.times;
      how = inWindow.length
        ? `等间隔骨架（保覆盖）+ 吸附画面变化点（${inWindow.length} 处；${snapped.snapped}/${N} 帧吸到，阈值 0.3）`
        : `纯等间隔（窗口内未检出画面变化${scenes.length ? `；全片 ${scenes.length} 处` : ''} → 每 ${(span / N).toFixed(1)} 秒一帧）`;
    }
  }
  return { times, how };
}

/** 分镜顺序取帧是否适用（纯函数；测试用）。 */
export function shouldRunSequential(local, dur, pick) {
  return !local && pick !== 'sharp' && dur > SEQ_MIN_SPAN_SEC && dur <= SEQ_MAX_SPAN_SEC;
}
