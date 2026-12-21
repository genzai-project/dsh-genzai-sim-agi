/**
 * @file video/watch-cli.mjs
 * @role 看片命令的公共薄壳：解析旧参数 → 取源（适配器）→ pipeline → 返回文本/错误码。
 * @exports runWatchCli, WATCH_USAGE
 * @note `bili-watch.mjs` / `video-watch.mjs` 都只调它再打印；参数词法与退出码与旧 bili-watch 一致：
 *       2 = 用法/参数错，3 = 取源失败，6 = 抽帧失败，7 = 分镜失败，0 = 成功（含 285s 文字回退）。
 *       本文件**不打印**（emit 由命令层给），也不认 B站 API。
 */
import {
  parseWatchArgs, parseGrid, applyWatchDefaults,
} from '../frame-plan.mjs';
import { config, normalizeWatchConfig } from '../config.mjs';
import { requireFfmpeg } from '../ffmpeg.mjs';
import { resolveSource } from './source.mjs';
import { runVideo } from './pipeline.mjs';
import { normalizeProvider } from './asr.mjs';
import { normalizeLanguage } from './asr-language.mjs';
import { readVideoConfigFromDisk } from '../../../lib/video-config.js';
import { progressLine } from './output.mjs';

export const WATCH_USAGE = '用法: node bili-watch.mjs <BV> [--uniform] [3x3] [outDir] [--from 05:00] [--to 08:00] '
  + '[--keep-mp4] [--max-mb 200] [--substrip 7] [--burn index|index+time|none] [--pick mid|sharp] '
  + '[--budget N] [--max-cells N] [--no-strip] [--subtitle-file 路径] [--no-subtitle] '
  + '[--asr] [--no-asr] [--asr-provider auto|sensevoice|qwen] [--kind speech|music] [--language auto|zh|en|ja|ko|yue] '
  + '[--local 文件名] [--list-local]（说话人分离用 video listen --speakers）';

/**
 * 跑一次看片命令。
 * @param {{argv?:string[], emit?:(line:string)=>void, env?:object, now?:number, usage?:string}} [opts]
 * @returns {Promise<{ok:boolean, exitCode:number, text:string[], errors:string[], result?:object}>}
 */
export async function runWatchCli({ argv = [], emit = null, env = process.env, usage = WATCH_USAGE } = {}) {
  const lines = [];
  const errors = [];
  const out = (line) => {
    const text = String(line);
    lines.push(text);
    if (typeof emit === 'function') {
      try { emit(text); } catch { /* 打印失败不影响流程 */ }
    }
  };
  const args = parseWatchArgs(Array.isArray(argv) ? argv : []);
  // P54-R9：watch 不重复抽音频打标；给明确下一步，不半接。
  if (args.speakers) out('台词: --speakers 请用 video listen --speakers（watch 不重复抽音频打标）。');
  if (!args.bvid && !args.local && !args.listLocal) {
    errors.push(usage);
    return { ok: false, exitCode: 2, text: lines, errors };
  }
  if (args.local && args.listLocal) {
    errors.push('--local 与 --list-local 只能给一个');
    return { ok: false, exitCode: 2, text: lines, errors };
  }
  const grid = parseGrid(args.grid) ?? parseGrid('3x3');
  if (!grid) {
    errors.push(`格子格式不对：${args.grid}`);
    return { ok: false, exitCode: 2, text: lines, errors };
  }
  // P53-R8：默认按配置自动听（enabled/auto/autoMaxSec）；--asr 强制、--no-asr 关。
  const asrConfig = (() => {
    try { return readVideoConfigFromDisk({ env }).config.asr; } catch { return {}; }
  })();
  const providerRaw = args.asrProvider || asrConfig.provider || 'auto';
  const asrProviderReq = normalizeProvider(providerRaw);
  if (!asrProviderReq.ok) {
    errors.push(`${asrProviderReq.code}: ${asrProviderReq.error}（${asrProviderReq.hint}）`);
    return { ok: false, exitCode: 2, text: lines, errors };
  }
  const languageReq = normalizeLanguage(args.language || asrConfig.language || 'zh');
  if (!languageReq.ok) {
    errors.push(`${languageReq.code}: ${languageReq.error}（${languageReq.hint}）`);
    return { ok: false, exitCode: 2, text: lines, errors };
  }
  const asrOpts = {
    force: Boolean(args.asr) && !args.noAsr,
    noAsr: args.noAsr === true,
    enabled: asrConfig.enabled !== false,
    auto: asrConfig.auto !== false,
    autoMaxSec: Math.max(60, Math.min(7200, Number(asrConfig.autoMaxSec) || 1800)),
    provider: asrProviderReq.provider,
    language: languageReq.language,
    contentKind: String(args.kind || 'speech'),
    cloud: asrConfig.cloud === true || asrProviderReq.provider === 'cloud-dashscope',
  };

  let ffmpeg = '';
  try {
    ffmpeg = requireFfmpeg();
  } catch (e) {
    if (!args.listLocal) {
      errors.push(String(e.message));
      return { ok: false, exitCode: 2, text: lines, errors };
    }
    errors.push('（没有 ffmpeg：只列文件名/大小，读不出时长）');
  }

  if (args.listLocal) {
    const result = await runVideo({ ffmpeg, emit: out, env }, { mode: 'list', args, watchOpts: {} });
    return { ...result, text: lines, errors: [...errors, ...(result.errors || [])] };
  }

  let watch = {};
  try { watch = normalizeWatchConfig(config().watch); } catch { watch = normalizeWatchConfig({}); }
  const watchOpts = applyWatchDefaults({ hd: args.hd, budget: args.budget, maxCells: args.maxCells }, watch);

  // P49-R3：进度行（`--no-progress` 全关）；1/4 在取源前，2/4–4/4 由 pipeline 打。
  if (!args.noProgress) out(progressLine('1/4', '解析片源'));

  /** P49-R4：--at/--cell/--hd 走 DASH 最高视频流；默认分镜仍走 720P（行为/字节不变）。 */
  const wantsHighSource = !args.local && Boolean(watchOpts.hd || args.at || args.cell);
  // DASH 高清流没有音轨：--asr/自动听与它们不兼容（不要为了耳朵把画面降级，直接说清楚）。
  if (wantsHighSource && (asrOpts.force || (asrOpts.enabled && asrOpts.auto))) {
    out('（--hd/--at/--cell 高清源没有音轨：本次不自动识别；要听请去掉这些参数）');
    asrOpts.force = false;
    asrOpts.enabled = false;
  }
  const resolved = await resolveSource({
    kind: args.local ? 'file' : 'bili',
    spec: args.local || args.bvid,
    opts: { ffmpeg, high: wantsHighSource },
  });
  if (!resolved.ok) {
    errors.push(`${resolved.code}: ${resolved.error}`);
    return { ok: false, exitCode: 3, text: lines, errors };
  }
  const result = await runVideo(
    { src: resolved.src, ffmpeg, emit: out, env },
    { args, watchOpts, grid, asr: asrOpts },
  );
  return { ...result, text: lines, errors: [...errors, ...(result.errors || [])] };
}
