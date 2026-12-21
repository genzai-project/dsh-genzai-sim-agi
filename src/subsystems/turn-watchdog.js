/**
 * @file src/subsystems/turn-watchdog.js
 * @role P54-R2 回合卡住检测与恢复判定（纯逻辑）：waiting 双倍超时、非 waiting 无进展、
 *       每回合一次的安全 steer / 自动重启档位
 * @exports WAIT_TIMEOUT_FALLBACK_MS, WAIT_STUCK_EXTRA_MS, STUCK_STEER_TEXT,
 *          waitStuckThresholdMs, decideTurnStuck, planTurnRecovery, turnRecoverRequestValid
 * @depends (仅标准库)
 * @note 本文件不读文件、不调 DSH、不 kill 进程；真正的 steer/cancel 由宿主 supervisor 执行，
 *       桥接只借用同一个判定函数做「现在到底算不算卡住」。
 * @ai 改这个文件前：① waiting 阶段以 wait 自身超时为准，别把正常长轮询判成卡住；
 *     ② 安全档默认开、重启档默认关；③ 每个回合只自动触发一次（episodeAt）。
 */

/** wait 入口没写 timeoutMs 时的兜底（桥接默认 300 秒）。 */
export const WAIT_TIMEOUT_FALLBACK_MS = 300000;

/** waiting 判卡住的额外宽限：2×timeout + 60 秒，避免误杀正常长轮询。 */
export const WAIT_STUCK_EXTRA_MS = 60000;

/** 卡住时发给主循环的唯一一句 steer（不 kill、不删消息）。 */
export const STUCK_STEER_TEXT = '你好像卡住了，先收一下当前回合：把做到哪、下一步一句话写回，然后结束这一轮。';

/** waiting 阶段判卡住的阈值（ms）。 */
export function waitStuckThresholdMs(waitTimeoutMs = WAIT_TIMEOUT_FALLBACK_MS) {
  const timeout = Math.max(1000, Math.round(Number(waitTimeoutMs) || WAIT_TIMEOUT_FALLBACK_MS));
  return timeout * 2 + WAIT_STUCK_EXTRA_MS;
}

function timeMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * 回合卡住判定（纯函数）。
 *
 * 口径（P54 计划 §5.1 / design §1.2）：
 *   - 回合没在跑 → 不算卡住；
 *   - 在 wait → 只认 wait 自身超时：waitAge > 2×timeout + 60s；
 *   - 不在 wait → now - max(lastProgressAt, turnStartedAt) > kernel.stuckTurnMs。
 *
 * @param {{turnActive?:boolean, waiting?:boolean, waitingSince?:number, waitTimeoutMs?:number,
 *          waitEventDriven?:boolean,
 *          lastProgressAt?:number, turnStartedAt?:number, kernelTurnStartedAt?:number,
 *          stuckTurnMs?:number, now?:number}} input
 * @returns {{stuck:boolean, waiting:boolean, idleMs:number, thresholdMs:number,
 *            lastActiveAt:number, reason:string}}
 */
export function decideTurnStuck({
  turnActive = false,
  waiting = false,
  waitingSince = 0,
  waitTimeoutMs = WAIT_TIMEOUT_FALLBACK_MS,
  waitEventDriven = false,
  lastProgressAt = 0,
  turnStartedAt = 0,
  kernelTurnStartedAt = 0,
  stuckTurnMs = 720000,
  now = Date.now(),
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const isWaiting = waiting === true;
  if (turnActive !== true) {
    return { stuck: false, waiting: isWaiting, idleMs: 0, thresholdMs: 0, lastActiveAt: 0, reason: 'inactive' };
  }
  if (isWaiting) {
    const since = timeMs(waitingSince);
    if (!since) {
      return {
        stuck: false, waiting: true, idleMs: 0,
        thresholdMs: waitStuckThresholdMs(waitTimeoutMs), lastActiveAt: 0, reason: 'no-wait-since',
      };
    }
    const idleMs = Math.max(0, nowMs - since);
    // P74-R6：事件化长等待（只在真实事件返回，timeoutMs 不再是期限）永远不算 wait 超时卡住，
    // 否则旧的 2×timeout+60s 看门狗会在长等待里 steer 模型，制造模型回合。
    if (waitEventDriven === true) {
      return { stuck: false, waiting: true, idleMs, thresholdMs: 0, lastActiveAt: since, reason: 'waiting-events' };
    }
    const thresholdMs = waitStuckThresholdMs(waitTimeoutMs);
    return {
      stuck: idleMs > thresholdMs,
      waiting: true,
      idleMs,
      thresholdMs,
      lastActiveAt: since,
      reason: idleMs > thresholdMs ? 'wait-overrun' : 'waiting',
    };
  }
  const lastActiveAt = Math.max(timeMs(lastProgressAt), timeMs(turnStartedAt), timeMs(kernelTurnStartedAt));
  const thresholdMs = Math.max(60000, Math.round(Number(stuckTurnMs) || 720000));
  if (!lastActiveAt) {
    return { stuck: false, waiting: false, idleMs: 0, thresholdMs, lastActiveAt: 0, reason: 'no-progress-clock' };
  }
  const idleMs = Math.max(0, nowMs - lastActiveAt);
  return {
    stuck: idleMs > thresholdMs,
    waiting: false,
    idleMs,
    thresholdMs,
    lastActiveAt,
    reason: idleMs > thresholdMs ? 'no-progress' : 'working',
  };
}

/**
 * 恢复档位判定（纯函数）。每个回合只自动触发一次：episodeAt 记首次判定时间。
 *
 * @param {{stuck?:boolean, now?:number, stuckEpisodeAt?:number, autoSteerStuck?:boolean,
 *          autoRestartStuck?:boolean, stuckRecoverMs?:number,
 *          manualMode?:''|'safe'|'restart'}} input
 * @returns {{action:'none'|'safe'|'restart'|'wait'|'busy', mode:string, episodeAt:number,
 *            reason:string}}
 */
export function planTurnRecovery({
  stuck = false,
  now = Date.now(),
  stuckEpisodeAt = 0,
  autoSteerStuck = true,
  autoRestartStuck = false,
  stuckRecoverMs = 300000,
  manualMode = '',
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const episodeAt = timeMs(stuckEpisodeAt);
  const mode = manualMode === 'restart' ? 'restart' : manualMode === 'safe' ? 'safe' : '';
  const recoverMs = Math.max(60000, Math.round(Number(stuckRecoverMs) || 300000));
  if (!stuck) {
    // 没卡住：把 episode 归零，下一回合重新计。
    return { action: 'none', mode: '', episodeAt: 0, reason: 'not-stuck' };
  }
  if (mode === 'restart') {
    // 手动重启不排队、不等 safe 冷却：主人/页面点了就做（默认关的是「自动」重启）。
    return { action: 'restart', mode: 'restart', episodeAt: episodeAt || nowMs, reason: 'manual-restart' };
  }
  if (episodeAt <= 0) {
    if (mode === 'safe' || autoSteerStuck === true) {
      return { action: 'safe', mode: 'safe', episodeAt: nowMs, reason: mode === 'safe' ? 'manual-safe' : 'auto-safe' };
    }
    // 安全档关着也记一次 episode：后面 autoRestartStuck 才有起点。
    return { action: 'none', mode: '', episodeAt: nowMs, reason: 'auto-steer-off' };
  }
  if (mode === 'safe') {
    return { action: 'busy', mode: 'safe', episodeAt, reason: 'already-safe' };
  }
  if (autoRestartStuck === true && nowMs - episodeAt >= recoverMs) {
    return { action: 'restart', mode: 'restart', episodeAt, reason: 'auto-restart' };
  }
  return { action: 'wait', mode: '', episodeAt, reason: 'recover-wait' };
}

/** 桥接写的「手动恢复请求」是否还新鲜（默认 2 分钟；太老说明宿主没在跑，别乱执行）。 */
export function turnRecoverRequestValid(request, { now = Date.now(), maxAgeMs = 120000 } = {}) {
  const src = request && typeof request === 'object' && !Array.isArray(request) ? request : null;
  if (!src) return false;
  const mode = String(src.mode ?? '');
  if (mode !== 'safe' && mode !== 'restart') return false;
  const at = timeMs(src.at);
  if (!at) return false;
  return Number(now) - at <= Math.max(1000, Number(maxAgeMs) || 120000);
}
