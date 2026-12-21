/**
 * @file video/history.mjs
 * @role 观看历史的统一写入口：包住现有 `watch-history.mjs` / `memory-record.mjs`，
 *       保留 `SURFCORE_WATCH_PARENT` / `--no-history` / 30 分钟去重 / 2MB 轮转语义。
 * @exports WATCH_PARENT_ENV, WATCH_SOURCE_ENV, watchHistoryFile, historyEnabled,
 *          historySource, appendWatchSafe, readHistory
 * @note R3 仍写旧路径（角色 `bili/watch-history*.jsonl`）；R4 换新根时只改这里的路径封装。
 *       记录形状完全沿用 `normalizeWatchEntry`，不新增字段。
 */
import { appendWatch, readWatchHistory, normalizeWatchEntry, WATCH_HISTORY_FILE } from '../watch-history.mjs';

/** 被 debrief 等父命令调用时，父命令统一记账（避免同一次观看写两条）。 */
export const WATCH_PARENT_ENV = 'SURFCORE_WATCH_PARENT';
/** 记录来源（默认 watch）；debrief 会传 debrief。 */
export const WATCH_SOURCE_ENV = 'SURFCORE_WATCH_SOURCE';

/** 当前角色的观看历史文件（旧路径；R4 换根只改这里）。 */
export function watchHistoryFile() {
  return WATCH_HISTORY_FILE();
}

/**
 * 这次调用该不该写历史：父命令在跑（环境变量非空）或显式 --no-history 都不写。
 * 注意沿用旧语义：环境变量空串视为“没设置”，与 `if (!process.env.X)` 一致。
 */
export function historyEnabled({ noHistory = false, env = process.env } = {}) {
  if (noHistory === true) return false;
  return !env?.[WATCH_PARENT_ENV];
}

/** 记录来源；空串回退 watch。 */
export function historySource(env = process.env) {
  return String(env?.[WATCH_SOURCE_ENV] ?? '') || 'watch';
}

/**
 * 写一条观看历史（失败不抛，不影响看片）。
 * 30 分钟同模式去重、2MB 轮转、短时记忆都由 `appendWatch` 内部负责。
 * @param {object} entry  Watching 记录（字段同旧 bili-watch）
 * @param {{noHistory?:boolean, env?:object, file?:string}} [opts]
 * @returns {{ok:boolean, item?:object, file?:string, reason?:string, skipped?:string}}
 */
export function appendWatchSafe(entry = {}, { noHistory = false, env = process.env, file = '' } = {}) {
  if (!historyEnabled({ noHistory, env })) return { ok: false, skipped: 'disabled' };
  try {
    return appendWatch(entry, file ? { file } : undefined);
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

/** 读观看历史（保留旧签名；R4 新根优先/旧根回退改这里）。 */
export function readHistory(opts = {}) {
  return readWatchHistory(opts);
}

export { normalizeWatchEntry };
