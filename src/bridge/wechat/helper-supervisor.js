/**
 * @file src/bridge/wechat/helper-supervisor.js
 * @role P73-S5：Python 微信小助手进程托管（按开关 autoStart 拉起 / 停止 / 健康心跳 / 退避重启，有上限）
 * @exports buildHelperSpawnPlan, helperBackoffMs, maskWechatAccount, createWechatHelperSupervisor
 * @note 真实 spawn 路径未在真机验证（S3 R9 PENDING）；测试一律注入 fake spawn + fake probe。
 *       spawn 不经过 shell；只读 helper.json 运行态（0600）探活；token 只在文件里，不写日志/状态。
 */
import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeWechatConfig } from '../../wechat/config.js';
import { createWechatHelperClient } from '../../wechat/helper-client.js';

function cleanText(value, max = 200) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 账号打码：保留前 4 后 2（wxid 短号只留首尾），概览/日志只用它。 */
export function maskWechatAccount(account) {
  const text = String(account ?? '').trim();
  if (!text) return '';
  if (text.length <= 6) return `${text.slice(0, 1)}***${text.slice(-1)}`;
  return `${text.slice(0, 4)}***${text.slice(-2)}`;
}

/**
 * 健康探测短暂失败的容忍（S8 真机缺陷 B）。
 * 小助手用 vendor UIA/COM 发送时 /health 可能变慢或超时；已健康过的子进程单次/短暂
 * WECHAT_TIMEOUT 只当作「正在忙」，**不得立刻 kill**。规则：
 * - WECHAT_TIMEOUT：连续 HELPER_TIMEOUT_STRIKES 次，且距第一次失败已过 HELPER_TRANSIENT_GRACE_MS，才杀+退避重启；
 * - WECHAT_HELPER_NOT_RUNNING / WECHAT_HELPER_ERROR：连续 HELPER_UNREACHABLE_STRIKES 次，且同样过宽限，才杀；
 * - 任何一次健康成功（ok:true+health）立即清零全部连续失败计数；
 * - 子进程 exit 事件仍由 markExited 立即退避重启（真死不等阈值）；
 * - 从未健康过的子进程仍按 startTimeoutMs 启动宽限处理。
 * 默认 healthIntervalMs=10s，3 次连续且至少 30s 宽限 ≈ 最早第 4 次探活（约 30s）才杀，给一次正常发送（约 10s）留足余量。
 */
export const HELPER_TIMEOUT_STRIKES = 3;
export const HELPER_UNREACHABLE_STRIKES = 3;
export const HELPER_TRANSIENT_GRACE_MS = 30000;

/** 退避：restartBackoffMs * 2^(n-1)，封顶 10 分钟。n 从 1 开始。 */
export function helperBackoffMs(baseMs, attempt) {
  const base = Math.max(100, Number(baseMs) || 1000);
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  return Math.min(10 * 60_000, base * (2 ** Math.min(10, n - 1)));
}

/**
 * 纯函数：算出真实 spawn 的参数（README §7 口径）。
 * @returns {{command:string,args:string[],options:object}}
 */
export function buildHelperSpawnPlan({ pythonPath = 'python', repoRoot, dataRoot, expectedAccount, env = {} } = {}) {
  const root = String(repoRoot ?? '').trim();
  const data = path.resolve(String(dataRoot ?? '').trim());
  const script = root ? path.join(root, 'wechat-helper', 'server.py') : path.join('wechat-helper', 'server.py');
  const args = [
    script,
    '--adapter', 'vendor',
    '--data-dir', path.join(data, 'wechat'),
    '--expected-account', String(expectedAccount ?? '').trim(),
    '--log-file', path.join(data, 'wechat', 'logs', 'helper.log'),
  ];
  return {
    command: String(pythonPath ?? '').trim() || 'python',
    args,
    options: {
      cwd: root || process.cwd(),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' },
    },
  };
}

/**
 * 小助手进程托管。
 * @param {object} deps
 * @param {string} deps.dataRoot
 * @param {string} deps.repoRoot 仓库根（server.py 所在）
 * @param {Function} deps.getConfig 返回桥接完整配置（每次读最新）
 * @param {Function} [deps.resolveExpectedAccount] 返回绑定角色 profile.wechat.account
 * @param {Function} [deps.spawnImpl] (command,args,options)=>ChildProcess（测试注入）
 * @param {Function} [deps.probeHealth] async ()=> {ok, code?, error?, hint?, health?, meta?}
 * @param {Function} [deps.now]
 * @param {Function} [deps.setTimeoutImpl]
 * @param {Function} [deps.clearTimeoutImpl]
 * @param {Function} [deps.log]
 */
export function createWechatHelperSupervisor(deps = {}) {
  const {
    dataRoot, repoRoot, getConfig = () => ({}), resolveExpectedAccount = () => '',
    spawnImpl = nodeSpawn, probeHealth = null, now = () => Date.now(),
    setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout, log = () => {},
    killGraceMs = 3000, env = process.env,
    timeoutStrikes = HELPER_TIMEOUT_STRIKES,
    unreachableStrikes = HELPER_UNREACHABLE_STRIKES,
    transientGraceMs = HELPER_TRANSIENT_GRACE_MS,
  } = deps;
  if (!dataRoot) throw new Error('createWechatHelperSupervisor: 缺少 dataRoot');
  const dataRootAbs = path.resolve(String(dataRoot));
  const helperFile = path.join(dataRootAbs, 'wechat', 'helper.json');
  const timeoutStrikeLimit = Math.max(1, Math.floor(Number(timeoutStrikes) || HELPER_TIMEOUT_STRIKES));
  const unreachableStrikeLimit = Math.max(1, Math.floor(Number(unreachableStrikes) || HELPER_UNREACHABLE_STRIKES));
  const transientGrace = Math.max(0, Number.isFinite(Number(transientGraceMs)) ? Math.floor(Number(transientGraceMs)) : HELPER_TRANSIENT_GRACE_MS);

  let child = null;
  let childPid = 0;
  let childStartedAt = 0;
  let childHealthyOnce = false;
  let killTimer = null;
  let childExited = false;
  let healthy = false;
  let healthInfo = null;
  let healthMeta = null;
  let lastError = '';
  let lastErrorCode = '';
  let lastProbeAt = 0;
  let nextProbeAt = 0;
  let nextStartAt = 0;
  let restarts = 0;
  let spawnCount = 0;
  let lastAction = '';
  let lastOutput = '';
  let stopped = false;
  // P73-S7：控制台手动控制（start/stop/restart）。stopped 只给桥接退出用；
  // manualStopped 是「主人点了停止」：不自动重启、不自动拉起，直到再点启动/重启或关掉开关重开。
  let manualStopped = false;
  // 手动「启动/重启」时给 tick 的一次性放行：即使 autoStart=false 或还在退避里，也立刻探活并试拉一次。
  let forceSpawn = false;
  let expectedAccount = '';
  let lastExpectedAt = 0;
  let probing = false;
  let probingPromise = null;
  // S8 缺陷 B：已健康过的子进程连续探测失败计数（成功一次即清零；真死走 exit 事件不靠这些计数）。
  let consecutiveTimeouts = 0;
  let consecutiveUnreachable = 0;
  let firstTransientFailureAt = 0;

  function resetProbeFailureStreaks() {
    consecutiveTimeouts = 0;
    consecutiveUnreachable = 0;
    firstTransientFailureAt = 0;
  }

  function safeLog(message) {
    try { log(message); } catch {}
  }

  function readCfg() {
    let cfg = {};
    try { cfg = getConfig() || {}; } catch { cfg = {}; }
    const enabled = cfg?.subsystems?.wechat?.enabled === true;
    const wcfg = normalizeWechatConfig(cfg?.wechat || {});
    return { cfg, enabled, helper: wcfg.helper };
  }

  function defaultProbe(helperCfg) {
    const client = createWechatHelperClient({
      dataRoot: dataRootAbs,
      healthTimeoutMs: helperCfg.healthTimeoutMs,
      timeoutMs: helperCfg.healthTimeoutMs,
    });
    return client.health();
  }

  async function runProbe(helperCfg) {
    try {
      const res = probeHealth ? await probeHealth() : await defaultProbe(helperCfg);
      return res && typeof res === 'object' ? res : { ok: false, code: 'WECHAT_HELPER_ERROR', error: '健康探测无返回' };
    } catch (error) {
      return { ok: false, code: 'WECHAT_HELPER_ERROR', error: `健康探测异常：${cleanText(error?.message ?? error, 120)}` };
    }
  }

  function clearKillTimer() {
    if (killTimer) { try { clearTimeoutImpl(killTimer); } catch {} killTimer = null; }
  }

  function killChild(reason = '') {
    const current = child;
    if (!current) return;
    clearKillTimer();
    try {
      if (typeof current.kill === 'function') current.kill('SIGTERM');
    } catch {}
    killTimer = setTimeoutImpl(() => {
      killTimer = null;
      // 宽限期到：无论托管槽位是否已清空，只要这个子进程还没退出就强杀兜底。
      try { if (typeof current.kill === 'function') current.kill('SIGKILL'); } catch {}
    }, Math.max(100, Number(killGraceMs) || 3000));
    try { killTimer?.unref?.(); } catch {}
    if (reason) lastAction = `stop:${reason}`;
  }

  function markExited(which) {
    if (child !== which) return;
    child = null;
    childPid = 0;
    childExited = true;
    healthy = false;
    resetProbeFailureStreaks();
    clearKillTimer();
    const t = now();
    const { enabled } = readCfg();
    if (!stopped && enabled) scheduleRestart(t, 'child-exited');
  }

  function attachChild(proc) {
    child = proc;
    childPid = Number(proc?.pid) || 0;
    childExited = false;
    childHealthyOnce = false;
    resetProbeFailureStreaks();
    if (typeof proc?.on === 'function') {
      proc.on('exit', () => markExited(proc));
      proc.on('error', (error) => {
        if (child === proc) {
          lastErrorCode = 'WECHAT_HELPER_SPAWN_ERROR';
          lastError = `小助手进程启动失败：${cleanText(error?.message ?? error, 120)}`;
        }
      });
      try { proc.stdout?.on?.('data', (chunk) => { lastOutput = cleanText(`${lastOutput}${chunk}`, 300); }); } catch {}
      try { proc.stderr?.on?.('data', (chunk) => { lastOutput = cleanText(`${lastOutput}${chunk}`, 300); }); } catch {}
    }
  }

  function scheduleRestart(t, reason) {
    const { helper } = readCfg();
    restarts += 1;
    lastErrorCode = 'WECHAT_HELPER_RESTART';
    lastError = `小助手不可用（${reason}），准备第 ${restarts} 次重启`;
    nextStartAt = t + helperBackoffMs(helper.restartBackoffMs, restarts);
    nextProbeAt = nextStartAt;
  }

  function trySpawn(t, helper) {
    forceSpawn = false;
    const account = cleanText(expectedAccount, 128);
    if (!account) {
      lastErrorCode = 'WECHAT_HELPER_NO_ACCOUNT';
      lastError = '没有绑定角色的小号（profile.wechat.account 为空），不自动启动小助手';
      nextStartAt = t + 60_000;
      return false;
    }
    const plan = buildHelperSpawnPlan({
      pythonPath: helper.pythonPath, repoRoot, dataRoot: dataRootAbs, expectedAccount: account, env,
    });
    try {
      const proc = spawnImpl(plan.command, plan.args, plan.options);
      spawnCount += 1;
      lastAction = 'spawn';
      lastError = '';
      lastErrorCode = '';
      attachChild(proc);
      childStartedAt = t;
      nextProbeAt = t + 300;
      return true;
    } catch (error) {
      lastErrorCode = 'WECHAT_HELPER_SPAWN_ERROR';
      lastError = `拉起小助手失败：${cleanText(error?.message ?? error, 140)}`;
      scheduleRestart(t, 'spawn-failed');
      return false;
    }
  }

  /**
   * 推进一步（由 runtime 的 tick 调用；也用于测试手动推进）。永不 throw。
   */
  async function tick() {
    if (stopped) return status();
    const t = now();
    const { enabled, helper } = readCfg();

    // 绑定的小号每次按需重读（角色绑定变了不用重启桥接）。
    if (t - lastExpectedAt > 5000 || !expectedAccount) {
      lastExpectedAt = t;
      try { expectedAccount = cleanText(resolveExpectedAccount?.() ?? '', 128); } catch { expectedAccount = ''; }
    }

    if (!enabled) {
      if (child) {
        killChild('disabled');
        child = null; childPid = 0; childExited = true;
      }
      healthy = false; healthInfo = null; healthMeta = null; lastError = ''; lastErrorCode = '';
      restarts = 0; nextStartAt = 0; nextProbeAt = 0; lastAction = 'disabled';
      manualStopped = false; forceSpawn = false;
      resetProbeFailureStreaks();
      return status();
    }

    // 主人手动点了「停止」：保持停止，不探活、不自动拉起、不自动重启。
    if (manualStopped && !forceSpawn) return status();

    if (!helper.autoStart && !forceSpawn) {
      // 不自动拉起，只读健康（手工启动的小助手也能被页面看到状态）。
      if (t >= nextProbeAt && !probing) {
        probing = true;
        probingPromise = runProbe(helper);
        let probe;
        try { probe = await probingPromise; } finally { probing = false; probingPromise = null; }
        lastProbeAt = t;
        nextProbeAt = t + helper.healthIntervalMs;
        applyProbe(probe, helper, t);
      }
      return status();
    }

    // 到点探活（先探活再判启动超时：一次 tick 跨过探活点与超时点时，以真实健康结果为准）。
    // probing=true 表示上一轮探活还没返回（探活可能超时 1.5s，runtime tick 2s）：不并发重复探活/重复计数。
    if (t < nextProbeAt || probing) return status();

    probing = true;
    probingPromise = runProbe(helper);
    let probe;
    try { probe = await probingPromise; } finally { probing = false; probingPromise = null; }
    lastProbeAt = t;
    nextProbeAt = t + helper.healthIntervalMs;
    const ok = applyProbe(probe, helper, t);
    if (ok) { forceSpawn = false; return status(); }

    // 子进程活着、从未就绪过且超过启动宽限期 → 杀掉重来（有上限）。
    // 已经健康过的子进程后来报明确状态（版本不符/未登录等）不算启动超时：只报告，不杀。
    if (child && !healthy && !childHealthyOnce && t - childStartedAt > helper.startTimeoutMs) {
      lastErrorCode = 'WECHAT_HELPER_START_TIMEOUT';
      lastError = `小助手 ${Math.round(helper.startTimeoutMs / 1000)}s 内没有就绪`;
      killChild('start-timeout');
      child = null; childPid = 0; childExited = true;
      resetProbeFailureStreaks();
      scheduleRestart(t, 'start-timeout');
      return status();
    }

    const code = String(probe?.code || '');
    const isTimeout = code === 'WECHAT_TIMEOUT';
    const isUnreachable = code === 'WECHAT_HELPER_NOT_RUNNING' || code === 'WECHAT_HELPER_ERROR';
    if (child && !isTimeout && !isUnreachable) {
      // 子进程活着、helper 明确报告状态（未登录/版本不符等）：只报告，不重启。
      return status();
    }
    if (child) {
      // 刚拉起、从未健康过的小助手还在启动宽限期内（startTimeoutMs）：只当“还没就绪”，不杀不重启；
      // 超过 startTimeoutMs 的已由上面的 start-timeout 分支杀掉+退避重启。
      if (!childHealthyOnce) return status();
      // S8 缺陷 B：已健康过的子进程遇到 WECHAT_TIMEOUT（很可能正在发送/忙）或短暂的
      // NOT_RUNNING/HELPER_ERROR，不立刻 kill：要连续达到阈值且过了失联宽限才杀+退避重启。
      const strikes = isTimeout ? consecutiveTimeouts : consecutiveUnreachable;
      const limit = isTimeout ? timeoutStrikeLimit : unreachableStrikeLimit;
      const sinceFirst = firstTransientFailureAt > 0 ? t - firstTransientFailureAt : 0;
      if (strikes < limit || sinceFirst < transientGrace) {
        lastAction = isTimeout ? 'busy-wait' : 'unreachable-wait';
        return status();
      }
      const reason = isTimeout ? 'timeout-streak' : 'unreachable-streak';
      safeLog(`[wechat] 小助手连续 ${strikes} 次${isTimeout ? '健康探测超时' : '不可达/探测异常'}（已持续 ${Math.round(sinceFirst / 1000)}s ≥ 宽限 ${Math.round(transientGrace / 1000)}s），终止子进程并退避重启 pid=${childPid || 0}`);
      killChild(reason);
      child = null; childPid = 0; childExited = true;
      resetProbeFailureStreaks();
      scheduleRestart(t, reason);
      return status();
    }
    if (t < nextStartAt) return status();
    if (restarts > helper.maxRestarts) {
      lastErrorCode = 'WECHAT_HELPER_RESTART_EXHAUSTED';
      lastError = `小助手连续重启 ${helper.maxRestarts} 次仍不可用，已停止自动重启`;
      return status();
    }
    trySpawn(t, helper);
    return status();
  }

  function applyProbe(probe, helper, t) {
    if (probe?.ok === true && probe.health) {
      const wasHealthy = healthy;
      healthy = true;
      if (child) childHealthyOnce = true;
      resetProbeFailureStreaks();
      healthInfo = probe.health;
      healthMeta = probe.meta || null;
      restarts = 0;
      nextStartAt = 0;
      lastError = '';
      lastErrorCode = '';
      lastAction = wasHealthy ? 'healthy' : 'became-healthy';
      return true;
    }
    healthy = false;
    healthInfo = null;
    healthMeta = probe?.meta || null;
    const code = cleanText(probe?.code || 'WECHAT_HELPER_UNHEALTHY', 64);
    lastErrorCode = code;
    let reason = cleanText(probe?.error || '小助手健康检查未通过', 180);
    if (code === 'WECHAT_TIMEOUT') {
      consecutiveTimeouts += 1;
      if (firstTransientFailureAt === 0) firstTransientFailureAt = t;
      if (child && childHealthyOnce) {
        reason = `${reason}（小助手可能正在发送/忙；连续超时 ${consecutiveTimeouts}/${timeoutStrikeLimit} 次，暂不重启）`;
        safeLog(`[wechat] 小助手健康探测超时（连续 ${consecutiveTimeouts}/${timeoutStrikeLimit}），已健康过、视为忙，暂不 kill pid=${childPid || 0}`);
      }
    } else if (code === 'WECHAT_HELPER_NOT_RUNNING' || code === 'WECHAT_HELPER_ERROR') {
      consecutiveUnreachable += 1;
      if (firstTransientFailureAt === 0) firstTransientFailureAt = t;
      if (child && childHealthyOnce) {
        reason = `${reason}（连续 ${consecutiveUnreachable}/${unreachableStrikeLimit} 次连不上/探测异常，暂不重启）`;
        safeLog(`[wechat] 小助手健康探测不可达/异常（连续 ${consecutiveUnreachable}/${unreachableStrikeLimit}）：${code}，暂不 kill pid=${childPid || 0}`);
      }
    }
    lastError = reason;
    // 版本不符/未登录是明确状态，不触发重启 storm：把下次探活按 healthIntervalMs 走即可。
    return false;
  }

  /** 立即停止子进程（释放/关闭开关时用；同步发出终止信号）。 */
  function stop() {
    stopped = true;
    if (child) {
      killChild('shutdown');
      child = null; childPid = 0; childExited = true;
    }
    healthy = false;
    resetProbeFailureStreaks();
    lastAction = 'stopped';
  }

  function resetStopped() { stopped = false; }

  /**
   * P73-S7：控制台手动控制小助手（真影响托管的子进程/退避；不是假按钮）。
   * - start：清掉手动停止/退避，立刻探活；不可用且已开子系统、绑定了小号 → 立刻拉起（autoStart=false 也认手动启动）。
   * - stop：终止受管子进程并保持停止，不自动重启（再点 start/restart 或重开子系统开关恢复）。
   * - restart：终止受管子进程、清退避/重启计数 → 立刻重新拉起。
   * 永不 throw；业务失败带 code/error/hint。真实 spawn 仍以 S8 真机验证为准。
   */
  async function control(action) {
    const act = String(action ?? '').trim().toLowerCase();
    if (act !== 'start' && act !== 'stop' && act !== 'restart') {
      return { ok: false, action: act, code: 'WECHAT_HELPER_ACTION', error: '不支持的小助手动作', hint: 'action 只支持 start / stop / restart' };
    }
    if (act === 'stop') {
      manualStopped = true;
      forceSpawn = false;
      if (child) {
        killChild('manual-stop');
        child = null; childPid = 0; childExited = true;
      }
      healthy = false; healthInfo = null; healthMeta = null;
      nextStartAt = 0; nextProbeAt = 0;
      resetProbeFailureStreaks();
      lastAction = 'manual-stop';
      return { ok: true, action: 'stop', ...status() };
    }
    if (stopped) {
      return { ok: false, action: act, code: 'WECHAT_RUNTIME_STOPPED', error: '微信运行时正在关闭，不能操作小助手', hint: '稍后重试或重启桥接' };
    }
    // 若有上一轮探活还在飞（最长 healthTimeoutMs），等它收尾再操作，避免与手动 start/restart 抢子进程。
    if (probing && probingPromise) { try { await probingPromise; } catch {} }
    const { enabled, helper } = readCfg();
    if (!enabled) {
      return {
        ok: false, action: act, code: 'WECHAT_SUBSYSTEM_DISABLED',
        error: '微信子系统没开，小助手不会启动',
        hint: '先在微信页打开子系统开关并保存，再启动小助手；关闭状态下不会拉起进程',
      };
    }
    // 绑定的小号立刻重读（控制台刚在角色卡里改过也能马上用）。
    lastExpectedAt = now();
    try { expectedAccount = cleanText(resolveExpectedAccount?.() ?? '', 128); } catch { expectedAccount = ''; }
    if (!expectedAccount) {
      lastErrorCode = 'WECHAT_HELPER_NO_ACCOUNT';
      lastError = '没有绑定角色的小号（profile.wechat.account 为空），不启动小助手';
      lastAction = `manual-${act}-blocked`;
      return {
        ok: false, action: act, code: 'WECHAT_HELPER_NO_ACCOUNT', error: lastError,
        hint: '先到角色卡把 ta 的微信小号绑定到角色，再回来启动；程序不负责扫码登录',
      };
    }
    const hadChild = Boolean(child);
    if (act === 'restart' && hadChild) {
      killChild('manual-restart');
      child = null; childPid = 0; childExited = true;
      healthy = false; healthInfo = null; healthMeta = null;
    }
    manualStopped = false;
    restarts = 0; nextStartAt = 0; nextProbeAt = 0;
    resetProbeFailureStreaks();
    forceSpawn = true;
    lastAction = act === 'restart' ? 'manual-restart' : 'manual-start';
    const spawnsBefore = spawnCount;
    const st = await tick();
    const spawnedNow = spawnCount > spawnsBefore;
    const alive = st.childAlive === true || st.running === true;
    if (alive) {
      if (act === 'restart' && !hadChild && !spawnedNow) {
        return {
          ok: false, action: 'restart', started: false,
          code: 'WECHAT_HELPER_NOT_MANAGED',
          error: '当前小助手不是桥接托管的子进程，没法替它重启',
          hint: '先点「停止」再点「启动」；或到小助手/微信那边手动重启',
          ...st,
        };
      }
      return { ok: true, action: act, started: st.childAlive === true, ...st };
    }
    return {
      ok: false, action: act, started: false,
      code: st.lastErrorCode || 'WECHAT_HELPER_NOT_RUNNING',
      error: st.lastError || '小助手没有起来',
      hint: '查看小助手日志（wechat/logs/helper.log）；确认 Python 依赖与绑定的小号',
      ...st,
    };
  }

  function status() {
    return {
      running: healthy === true || (Boolean(child) && healthy === true),
      childAlive: Boolean(child) && !childExited,
      pid: childPid || 0,
      spawnCount,
      restarts,
      lastError,
      lastErrorCode,
      lastProbeAt,
      nextProbeAt,
      nextStartAt,
      lastAction,
      manualStopped,
      expectedAccountMasked: maskWechatAccount(expectedAccount),
      health: healthInfo ? {
        loggedIn: healthInfo.loggedIn === true,
        windowFound: healthInfo.windowFound === true,
        wechatVersion: cleanText(healthInfo.wechatVersion, 32),
        supportedVersion: cleanText(healthInfo.supportedVersion, 32),
        accountMasked: maskWechatAccount(healthInfo.account?.id || ''),
        accountName: cleanText(healthInfo.account?.name || '', 40),
      } : null,
      meta: healthMeta ? { adapter: cleanText(healthMeta.adapter || '', 24), simulated: healthMeta.simulated === true } : null,
    };
  }

  return {
    helperFile,
    tick,
    stop,
    resetStopped,
    control,
    status,
    /** 测试/诊断：当前受管子进程 pid。 */
    childPid: () => childPid || 0,
  };
}
