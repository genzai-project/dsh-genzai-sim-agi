/**
 * @file plugins/dsh-genzai-sim-agi/lib/services/foreground-switch.js
 * @role P58-R13：切前台角色的运行态编排（停 QQ/B站 → 归档桥接会话 → 写 foregroundId → 原来在跑才重启）
 * @exports createForegroundSwitch
 * @note P60-R8：写指针一步改走 `setIdentity`（identity-switch：fleet 真源 + current 镜像）；
 *       没注入时退回只写 fleet 的旧行为（兼容旧测试）。本模块只做“停/归档/切/重启”的编排，
 *       不自己决定写哪个文件。
 */
export function createForegroundSwitch({
  fleet = null,
  // P60-R8：写身份的唯一入口（fleet 真源 + current 镜像）。没接时退回只写 fleet（旧行为/旧测试）。
  setIdentity = null,
  bridgeStatus = async () => ({ running: false }),
  stopBridge = async () => ({ ok: true }),
  startBridge = async () => ({ ok: true }),
  stopAllBridgeSessions = async () => {},
  archiveBridgeRuntimeState = () => ({ dir: '', moved: [] }),
  getSchedulerStatus = () => ({ running: false }),
  startSchedulerNow = null,
  setScheduler = null,
  setSchedulerStatus = null,
  currentDshUrl = () => '',
  pluginLog = () => {},
} = {}) {
  if (!fleet || typeof fleet.setForeground !== 'function') {
    throw new TypeError('createForegroundSwitch: 缺少 fleet.setForeground');
  }

  async function apply(id) {
    const wanted = String(id ?? '').trim();
    const before = fleet.snapshot();
    if (!wanted) return { ok: false, code: 'FLEET_CHARACTER_ID', error: '缺少角色 id', hint: '传 id' };
    if (String(before.foregroundId || '') === wanted) {
      return { ok: true, already: true, foregroundId: wanted, archived: null, bridgeRestarted: false, schedulerRestarted: false };
    }
    let bridgeWasRunning = false;
    try { bridgeWasRunning = (await bridgeStatus())?.running === true; } catch { bridgeWasRunning = false; }
    let schedulerWasRunning = false;
    try { schedulerWasRunning = getSchedulerStatus()?.running === true; } catch { schedulerWasRunning = false; }

    // 1) 停 QQ/B站：先退 B站 调度，再让桥接结束旧的 QQ 会话并停进程。
    if (schedulerWasRunning) {
      try { setScheduler?.(null); } catch {}
      try { setSchedulerStatus?.({ running: false, startedAt: null, lastError: null, lastTickAt: null }); } catch {}
    }
    if (bridgeWasRunning) {
      try { await stopAllBridgeSessions(); } catch (error) {
        pluginLog(`[fleet] 切前台：停止旧 QQ 会话失败（继续停桥接）：${String(error?.message ?? error).slice(0, 160)}`);
      }
      let stopped;
      try { stopped = await stopBridge(); } catch (error) {
        stopped = { ok: false, error: String(error?.message ?? error) };
      }
      if (stopped?.ok === false) {
        if (schedulerWasRunning && startSchedulerNow) {
          try { startSchedulerNow({ manual: true }); } catch {}
        }
        return {
          ok: false, code: 'FLEET_FOREGROUND_STOP',
          error: `切前台失败：QQ 桥接没停下来（${stopped.error || '未知原因'}）`,
          hint: '检查桥接进程后重试；前台没有改变',
        };
      }
    }

    // 2) 归档桥接会话映射（sessions.json / social-v2.json），新前台从空会话开始。
    let archived = null;
    try { archived = archiveBridgeRuntimeState(); } catch (error) {
      pluginLog(`[fleet] 切前台：归档桥接会话失败（继续切）：${String(error?.message ?? error).slice(0, 160)}`);
    }

    // 3) 写运行身份（P60-R8：默认只写 fleet；装配了 identity-switch 时 fleet + current 镜像一起写）。
    let switched;
    try {
      switched = typeof setIdentity === 'function'
        ? await setIdentity(wanted)
        : fleet.setForeground(wanted);
    } catch (error) {
      switched = { ok: false, error: String(error?.message ?? error) };
    }
    if (!switched || switched.ok !== true) {
      // 写失败：把刚才停掉的进程按原状拉回来，前台不变。
      if (bridgeWasRunning) {
        try { await startBridge({ dshWebUrl: currentDshUrl() }); } catch {}
      }
      if (schedulerWasRunning && startSchedulerNow) {
        try { startSchedulerNow({ manual: true }); } catch {}
      }
      return {
        ok: false,
        code: switched?.code || 'FLEET_FOREGROUND',
        error: switched?.error || '切前台失败：角色名册没有写成',
        hint: switched?.hint || '前台没有改变',
      };
    }

    // 4) 原来在跑才重启。
    let bridgeRestarted = false;
    if (bridgeWasRunning) {
      try {
        const started = await startBridge({ dshWebUrl: currentDshUrl() });
        bridgeRestarted = started?.ok === true;
        if (!bridgeRestarted) pluginLog(`[fleet] 切前台：桥接重启失败：${started?.error || started?.message || '未知'}`);
      } catch (error) {
        pluginLog(`[fleet] 切前台：桥接重启异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
    }
    let schedulerRestarted = false;
    if (schedulerWasRunning && startSchedulerNow) {
      try {
        const started = startSchedulerNow({ manual: true }) ?? {};
        schedulerRestarted = started.running === true;
      } catch (error) {
        pluginLog(`[fleet] 切前台：B站 调度重启异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
    }
    return {
      ok: true,
      already: false,
      foregroundId: wanted,
      archived,
      bridgeRestarted,
      schedulerRestarted,
      current: switched.snapshot ?? fleet.snapshot(),
    };
  }

  return { apply };
}
