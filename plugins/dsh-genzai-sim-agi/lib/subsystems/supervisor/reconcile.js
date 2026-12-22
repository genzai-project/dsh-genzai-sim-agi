/**
 * @file lib/subsystems/supervisor/reconcile.js
 * @role 对账与启停：reconcile、QQ/B站派单、僵尸单/卡住回合维护、start/stop/resetMain。
 * @exports mountReconcile
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { subsystemsConfig, kernelConfig } from '../../../../../src/subsystems/config.js';
// P76-S2 G2：系统 steer（看门狗）注入同回合时只降级当前回合来源标记。
import { noteMainTurnInjected } from '../../../../../src/subsystems/main-turn-origin.js';
import { onDemandPlan, onDemandAuditFor } from '../../../../../src/subsystems/ondemand.js';
import { SUBSYSTEM_IDS } from '../../../../../src/subsystems/catalog.js';
import { readSubsystemState, patchSubsystemState, readDesired, patchDesired, appendSubsystemAudit, clearDesiredHandoff, patchKernelState } from '../../../../../src/subsystems/state.js';
import { normalizeKernelState } from '../../../../../src/subsystems/kernel.js';
// P54-R2：卡住回合检测/恢复的纯判定（桥接侧也用它，保证「算不算卡住」只有一份口径）。
import { decideTurnStuck, planTurnRecovery, turnRecoverRequestValid, STUCK_STEER_TEXT, WAIT_TIMEOUT_FALLBACK_MS } from '../../../../../src/subsystems/turn-watchdog.js';
import { updateCommand, reapStaleCommands, reclaimStaleRunning, reclaimThresholds } from '../../../../../src/subsystems/commands.js';
import { RECONCILE_MS, TICK_CHECK_MS, STALE_COMMAND_HOURS, STALE_COMMAND_SCAN_MS, AUTO_RECLAIM_TARGETS, WORK_OPEN_STATES } from './ctx.js';

export function mountReconcile(ctx) {
  const {
    runtime,
    sessions,
    wakeGates,
    wakeGate,
    mainContext,
    state,
    readCurrentCharacter,
    characterPaths,
    pluginLog,
    bridgeStatus,
    startBridge,
    restartBridge,
    bridgeStaleReason,
    callBridge,
    wakeBiliCommand,
    currentDshUrl,
    getSchedulerStatus,
    startBiliScheduler,
    stopBiliScheduler,
    characterDirOf,
    switchesFor,
    resolveCharacter,
    runAsMain,
    migrateKnownWorkspaces,
    config,
mainKernel,
isLifeSleeping,
activeCommands,
    ownedCommandQueue,
    workConfig,
  } = ctx;

  function maybeReapStaleCommands(opts = {}) {
    return runAsMain(String(opts?.characterId ?? ''), () => maybeReapStaleCommandsUnscoped(opts));
  }

  async function maybeReapStaleCommandsUnscoped({ apply = false, force = false } = {}) {
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, reason: 'no-character', cancelled: 0, ids: [], skipped: 0, scanned: 0 };
    const now = Date.now();
    if (!force && now < runtime.main.nextStaleScanAt) return { ok: true, reason: 'throttled', cancelled: 0, ids: [], skipped: 0, scanned: 0 };
    runtime.main.nextStaleScanAt = now + STALE_COMMAND_SCAN_MS;
    let result;
    try {
      result = reapStaleCommands(current.dir, {
        olderThanHours: STALE_COMMAND_HOURS,
        now,
        dryRun: apply !== true,
      });
    } catch (error) {
      pluginLog(`[subsystems] 僵尸命令扫描失败：${String(error?.message ?? error)}`);
      return { ok: false, error: String(error?.message ?? error), cancelled: 0, ids: [], skipped: 0, scanned: 0 };
    }
    if (result.ok && result.cancelled > 0) {
      try {
        appendSubsystemAudit(current.dir, {
          action: 'main-stale-commands',
          by: 'supervisor',
          dryRun: apply !== true,
          scanned: result.scanned,
          cancelled: result.cancelled,
          ids: result.ids.slice(0, 20),
        });
      } catch {}
      pluginLog(`[subsystems] 僵尸命令${apply === true ? '已取消' : '待清理（dry-run）'} ${result.cancelled}/${result.scanned}：${result.ids.slice(0, 10).join(', ')}`);
    }
    return result;
  }

  function maybeReclaimCommands(opts = {}) {
    return runAsMain(String(opts?.characterId ?? ''), () => maybeReclaimCommandsUnscoped(opts));
  }

  async function maybeReclaimCommandsUnscoped({ now = Date.now(), force = false } = {}) {
    const current = resolveCharacter();
    if (!current?.character?.id) {
      return { ok: false, reason: 'no-character', reclaimed: 0, ids: [], reclaimable: [], skipped: 0, scanned: 0, errors: [] };
    }
    const cfg = config();
    const thresholds = reclaimThresholds(cfg);
    if (thresholds.enabled !== true) {
      return { ok: true, reason: 'disabled', reclaimed: 0, ids: [], reclaimable: [], skipped: 0, scanned: 0, errors: [] };
    }
    if (!force && now < runtime.main.nextReclaimScanAt) {
      return { ok: true, reason: 'throttled', reclaimed: 0, ids: [], reclaimable: [], skipped: 0, scanned: 0, errors: [] };
    }
    runtime.main.nextReclaimScanAt = now + Math.max(5000, Number(thresholds.intervalMs) || 60000);
    if (runtime.main.reclaiming) return { ok: true, reason: 'busy', reclaimed: 0, ids: [], reclaimable: [], skipped: 0, scanned: 0, errors: [] };
    runtime.main.reclaiming = true;
    try {
      const result = reclaimStaleRunning(current.dir, {
        now,
        targets: [...AUTO_RECLAIM_TARGETS],
        apply: true,
        config: cfg,
        by: 'auto',
      });
      if (result.ok && result.reclaimed > 0) {
        pluginLog(`[subsystems] 回收有结果的僵尸单 ${result.reclaimed}/${result.scanned}：${result.ids.slice(0, 10).join(', ')}`);
      } else if (!result.ok) {
        pluginLog(`[subsystems] 回收僵尸单失败：${result.error || result.code || '未知'}`);
      }
      return result;
    } catch (error) {
      pluginLog(`[subsystems] 回收僵尸单异常：${String(error?.message ?? error)}`);
      return { ok: false, reason: 'exception', reclaimed: 0, ids: [], reclaimable: [], skipped: 0, scanned: 0, errors: [String(error?.message ?? error)] };
    } finally {
      runtime.main.reclaiming = false;
    }
  }

  function maybeRecoverStuckTurn(opts = {}) {
    return runAsMain(String(opts?.characterId ?? ''), () => maybeRecoverStuckTurnUnscoped(opts));
  }

  async function maybeRecoverStuckTurnUnscoped({ now = Date.now() } = {}) {
    if (!runtime.main.running || !runtime.main.sessionId) {
      return { ok: false, skipped: 'not-running', stuck: false, action: 'none' };
    }
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character', stuck: false, action: 'none' };
    const chDir = current.dir;
    const characterId = current.character.id;
    // P74-R7：生命睡眠中不做卡住判定/steer/restart（本轮收尾不打扰，不产生模型回合）。
    if (isLifeSleeping(current)) return { ok: true, stuck: false, action: 'none', skipped: 'sleep', reason: 'life-sleep' };
    let state = null;
    try { state = readSubsystemState(chDir, characterId); } catch {}
    const kernel = normalizeKernelState(state?.kernel);
    const k = mainKernel();
    const waitingSince = Number(state?.mainWaitingSince) || 0;
    const decision = decideTurnStuck({
      turnActive: runtime.main.turn.active === true,
      waiting: waitingSince > 0,
      waitingSince,
      waitTimeoutMs: Number(state?.mainWaitTimeoutMs) || WAIT_TIMEOUT_FALLBACK_MS,
      // P74-R6：事件化长等待不算 wait 超时卡住（不 steer、不重启、不产生空回合）。
      waitEventDriven: state?.mainWaitEventDriven === true,
      lastProgressAt: kernel.lastProgressAt,
      turnStartedAt: runtime.main.turn.startedAt,
      kernelTurnStartedAt: kernel.turnStartedAt,
      stuckTurnMs: k.stuckTurnMs,
      now,
    });
    const request = state?.mainRecoverRequest ?? null;
    const manualMode = turnRecoverRequestValid(request, { now }) ? String(request.mode) : '';

    // 消耗/清理过期的恢复请求（新鲜请求在处理路径里清；这里清过期的，避免下回合误触发）。
    if (request && !manualMode) {
      try {
        patchSubsystemState(chDir, characterId, (next) => { next.mainRecoverRequest = null; return next; });
      } catch {}
    }

    const plan = planTurnRecovery({
      stuck: decision.stuck,
      now,
      // P74-R30：自动 safe steer 退场后，自动检测记下的 stuckEpisodeAt 只用于可选的 autoRestart 恢复窗口；
      // 主人手动“收一下”（manualMode='safe'）必须随时可用，不能被自动 episode 判成 already-safe/busy。
      stuckEpisodeAt: manualMode === 'safe' ? 0 : kernel.stuckEpisodeAt,
      // P74-R30：旧“你好像卡住了，先收一下当前回合…写交接结束”的自动 safe steer 与单会话常驻/不强制交接新口径冲突，
      // 对主循环**硬停用**（即使旧配置/旧 state 里 autoSteerStuck:true 也不自动发，不写 turn-stuck/safe）；
      // 保留手动恢复（mainRecoverRequest manualMode='safe'/'restart'）与显式开启的可选自动 restart（autoRestartStuck，默认关）。
      autoSteerStuck: false,
      autoRestartStuck: k.autoRestartStuck === true,
      stuckRecoverMs: k.stuckRecoverMs,
      manualMode,
    });

    // 不卡住：清本回合的 episode，等下一次真卡住。
    if (decision.stuck !== true) {
      if (Number(kernel.stuckEpisodeAt) > 0) {
        try {
          patchKernelState(chDir, characterId, (currentKernel) => ({ ...currentKernel, stuckEpisodeAt: 0 }));
        } catch {}
      }
      if (manualMode) {
        try {
          patchSubsystemState(chDir, characterId, (next) => { next.mainRecoverRequest = null; return next; });
        } catch {}
      }
      return {
        ok: true, stuck: false, action: 'none', reason: decision.reason,
        idleMs: decision.idleMs, thresholdMs: decision.thresholdMs,
      };
    }

    // 首次判定：先把 episode 钉住（每回合只自动触发一次）。
    if (plan.episodeAt && Number(kernel.stuckEpisodeAt) !== Number(plan.episodeAt)) {
      try {
        patchKernelState(chDir, characterId, (currentKernel) => ({
          ...currentKernel, stuckEpisodeAt: Number(plan.episodeAt) || now,
        }));
      } catch {}
    }
    if (plan.action === 'safe') {
      if (runtime.main.recovering) return { ok: true, stuck: true, skipped: 'busy', action: 'none' };
      runtime.main.recovering = true;
      try {
        // P76-S2 G2：看门狗 steer 是系统注入——同一回合内只降不升（owner 回合被注入后，付费能力在本回合变为不可用）。
        try { noteMainTurnInjected({ characterDir: runtime.main.chDir, origin: 'system', reason: 'stuck-steer' }); } catch {}
        const delivered = await sessions.prompt(runtime.main.sessionId, STUCK_STEER_TEXT, { mode: 'steer' });
        if (delivered?.ok === false) {
          pluginLog(`[subsystems] 卡住提醒投递失败：${delivered.error || '未知'}`);
          return { ok: false, stuck: true, action: 'safe-failed', error: String(delivered.error || ''), idleMs: decision.idleMs };
        }
        const at = Date.now();
        try {
          patchKernelState(chDir, characterId, (currentKernel) => ({ ...currentKernel, lastProgressAt: at }));
          appendSubsystemAudit(chDir, {
            action: 'turn-stuck', by: 'supervisor', mode: 'safe', reason: plan.reason,
            idleMs: decision.idleMs, thresholdMs: decision.thresholdMs,
            waiting: decision.waiting, turnStartedAt: runtime.main.turn.startedAt || 0,
          });
        } catch {}
        pluginLog(`[subsystems] 回合卡住（${decision.waiting ? 'wait 超时' : '无进展'} ${Math.round(decision.idleMs / 60000)} 分钟），已发一次安全提醒`);
        return {
          ok: true, stuck: true, action: 'safe', mode: 'safe', reason: plan.reason,
          idleMs: decision.idleMs, thresholdMs: decision.thresholdMs,
        };
      } catch (error) {
        pluginLog(`[subsystems] 卡住提醒异常：${String(error?.message ?? error).slice(0, 160)}`);
        return { ok: false, stuck: true, action: 'safe-failed', error: String(error?.message ?? error), idleMs: decision.idleMs };
      } finally {
        runtime.main.recovering = false;
        if (manualMode) {
          try {
            patchSubsystemState(chDir, characterId, (next) => { next.mainRecoverRequest = null; return next; });
          } catch {}
        }
      }
    }

    if (plan.action === 'restart') {
      if (runtime.main.recovering) return { ok: true, stuck: true, skipped: 'busy', action: 'none' };
      runtime.main.recovering = true;
      const sessionId = runtime.main.sessionId;
      try {
        // 只停当前回合、起新回合；不归档、不删消息、不碰 QQ/B站/画画子进程。
        try { await sessions.cancel(sessionId); } catch (error) {
          pluginLog(`[subsystems] 重启卡住回合失败：${String(error?.message ?? error).slice(0, 160)}`);
        }
        const at = Date.now();
        runtime.main.turn.active = false;
        runtime.main.turn.endedAt = at;
        runtime.main.turn.startedAt = 0;
        try {
          patchKernelState(chDir, characterId, (currentKernel) => ({
            ...currentKernel, phase: 'resuming', stuckEpisodeAt: 0, lastProgressAt: at,
          }));
          appendSubsystemAudit(chDir, {
            action: 'turn-stuck', by: 'supervisor', mode: 'restart', reason: plan.reason,
            idleMs: decision.idleMs, thresholdMs: decision.thresholdMs,
            waiting: decision.waiting, sessionId,
          });
        } catch {}
        wakeGate.enqueue({
          reason: 'resume',
          detail: '上一回合卡住已被重启；接着手上的事做，做完先 home_subsystem(wait)',
          at,
        });
        pluginLog(`[subsystems] 卡住回合已重启（${plan.reason}）：${sessionId}`);
        return {
          ok: true, stuck: true, action: 'restart', mode: 'restart', reason: plan.reason,
          idleMs: decision.idleMs, thresholdMs: decision.thresholdMs,
        };
      } finally {
        runtime.main.recovering = false;
        if (manualMode) {
          try {
            patchSubsystemState(chDir, characterId, (next) => { next.mainRecoverRequest = null; return next; });
          } catch {}
        }
      }
    }

    // 已经 safe 过、还在等恢复窗口；或安全档关着：只报状态，不再动。
    return {
      ok: true, stuck: decision.stuck, action: plan.action, reason: plan.reason,
      idleMs: decision.idleMs, thresholdMs: decision.thresholdMs,
      episodeAt: plan.episodeAt,
    };
  }

  async function reconcileDispatched(chDir, switches) {
    if (!switches.qq && !switches.bili && !switches.wechat) return;
    // P74-R8：life=sleeping 时不派发 QQ/微信/B站 的 planned 命令（保持 planned，醒来后 reconcile 正常恢复）。
    if (isLifeSleeping(chDir)) return;
    const candidates = activeCommands(chDir)
      .filter((item) => ['qq', 'wechat', 'bili'].includes(item.target) && item.state === 'planned');
    for (const command of candidates) {
      if (command.target === 'qq' || command.target === 'wechat') {
        // P73-S5：target=wechat 与 QQ 同一条桥接派单入口（/api/subsystems/dispatch 内部按 target 分流到微信运行时）。
        const isWechat = command.target === 'wechat';
        const slot = isWechat ? runtime.wechat : runtime.qq;
        const label = isWechat ? '微信' : 'QQ';
        if (isWechat ? !switches.wechat : !switches.qq) continue;
        if (Date.now() < slot.nextDispatchAt) continue;
        if (typeof callBridge !== 'function') {
          slot.dispatchError = `桥接调用不可用，${label}命令无法派发`;
          slot.nextDispatchAt = Date.now() + 60_000;
          continue;
        }
        let result = null;
        try {
          result = await callBridge('/api/subsystems/dispatch', {
            method: 'POST', body: { commandId: command.id }, timeoutMs: 8_000,
          });
        } catch (error) {
          result = { ok: false, error: String(error?.message ?? error) };
        }
        const ok = result?.ok === true && result?.data?.ok !== false;
        if (!ok) {
          slot.dispatchError = `${label} 命令派发失败：${result?.data?.error || result?.error || result?.status || '未知'}`;
          slot.nextDispatchAt = Date.now() + 60_000;
          pluginLog(`[subsystems] ${slot.dispatchError}`);
        } else {
          slot.dispatchError = '';
          slot.nextDispatchAt = 0;
          pluginLog(`[subsystems] ${label} 命令已派发：${command.id}`);
        }
        continue;
      }
      if (!switches.bili) continue;
      if (Date.now() < runtime.bili.nextDispatchAt) continue;
      if (typeof wakeBiliCommand !== 'function') {
        runtime.bili.dispatchError = 'B站调度器没有暴露 wakeForCommand，命令暂时无法派发';
        runtime.bili.nextDispatchAt = Date.now() + 60_000;
        continue;
      }
      try {
        const result = await wakeBiliCommand(command);
        if (result?.ok === false) throw new Error(result.error || result.code || 'B站命令派发失败');
        const updated = updateCommand(chDir, command.id, { state: 'running' }, { by: 'system', note: 'bili dispatched' });
        if (!updated.ok) throw new Error(updated.error || 'B站命令状态推进失败');
        runtime.bili.dispatchError = '';
        runtime.bili.nextDispatchAt = 0;
        pluginLog(`[subsystems] B站命令已派发：${command.id}`);
      } catch (error) {
        runtime.bili.dispatchError = `B站命令派发失败：${String(error?.message ?? error)}`;
        runtime.bili.nextDispatchAt = Date.now() + 60_000;
        pluginLog(`[subsystems] ${runtime.bili.dispatchError}`);
      }
    }
  }

  async function reconcile() {
    if (state.reconciling) return ctx.fns.status();
    state.reconciling = true;
    const startedAt = Date.now();
    try {
      const cfg = config();
      const switches = switchesFor(cfg);
      // 先把四个子系统 + 黑话的旧 junction 工作区登记统一迁到 canonical，
      // 再启动任何会话；否则又是“谁先跑谁才修”。
      await migrateKnownWorkspaces();
      // P14-R2：关→开不再新建会话；只有换角色或主人点「换新会话」才 fresh（见 startMain）。
      runtime.main.wasEnabled = switches.main;
      const current = characterDirOf(readCurrentCharacter, characterPaths);
      runtime.lastReconcileAt = Date.now();
      // P45-R5/R6：B站/画画 ondemand 时，即使总开关关着，只要有已派单命令/调度在跑也要工具通道。
      const activeCommandsNow = current?.dir ? activeCommands(current.dir) : [];
      const biliModeNow = subsystemsConfig(cfg).bili?.mode ?? 'off';
      const biliOnDemandNow = kernelConfig(cfg).ondemand === true && biliModeNow === 'ondemand';
      const biliPendingNow = biliOnDemandNow && activeCommandsNow
        .some((item) => item.target === 'bili' && ['planned', 'running'].includes(item.state));
      const paintModeNow = subsystemsConfig(cfg).paint?.mode ?? 'off';
      const paintOnDemandNow = kernelConfig(cfg).ondemand === true && paintModeNow === 'ondemand';
      const paintPendingNow = paintOnDemandNow && activeCommandsNow
        .some((item) => item.target === 'paint' && ['planned', 'running'].includes(item.state));
      const workModeNow = subsystemsConfig(cfg).work?.mode ?? 'off';
      const workOnDemandNow = kernelConfig(cfg).ondemand === true && workModeNow === 'ondemand';
      const workOpenNow = WORK_OPEN_STATES;
      const workPendingNow = workOnDemandNow && activeCommandsNow
        .some((item) => item.target === 'work' && workOpenNow.includes(String(item.state ?? '')));
      const needsBridge = SUBSYSTEM_IDS.some((id) => switches[id] === true)
        || biliPendingNow || (biliOnDemandNow && runtime.bili.running === true)
        || paintPendingNow || (paintOnDemandNow && runtime.paint.running === true)
        || workPendingNow || (workOnDemandNow && runtime.work.running === true);
      let bridgeNow = null;
      try { bridgeNow = await bridgeStatus(); } catch {}
      runtime.qq.bridgeRunning = bridgeNow?.running === true;
      // P36：有子系统要用工具通道时，残留桥接（连着旧 DSH）要立刻修，不能等 2 分钟自愈。
      const stale = runtime.qq.bridgeRunning ? String(bridgeStaleReason?.(bridgeNow) || '') : '';
      if (needsBridge && stale && typeof restartBridge === 'function') {
        try {
          pluginLog(`[subsystems] 工具通道是残留桥接（${stale}），先重启`);
          const restarted = await restartBridge({ dshWebUrl: typeof currentDshUrl === 'function' ? currentDshUrl() : '' });
          runtime.qq.bridgeRunning = restarted?.ok !== false;
        } catch (error) {
          pluginLog(`[subsystems] 残留桥接重启异常：${String(error?.message ?? error)}`);
        }
      }
      // 四个子系统都靠桥接的 home_* 工具；只要开了一个，就把工具通道拉起来。
      if (!runtime.qq.bridgeRunning && needsBridge && typeof startBridge === 'function') {
        try {
          const started = await startBridge({ dshWebUrl: typeof currentDshUrl === 'function' ? currentDshUrl() : '' });
          runtime.qq.bridgeRunning = started?.ok === true;
          if (!runtime.qq.bridgeRunning) pluginLog(`[subsystems] 桥接工具通道启动失败：${started?.error ?? started?.message ?? '未知'}`);
        } catch (error) {
          pluginLog(`[subsystems] 桥接工具通道启动异常：${String(error?.message ?? error)}`);
        }
      }
      if (!current) {
        if (runtime.main.running) ctx.fns.stopMain('no-character');
        if (runtime.work.running) await ctx.fns.stopWork('no-character');
        runtime.work.armed = false;
        return ctx.fns.status();
      }
      // P58-R11：主循环按角色对账。当前角色永远在内（单角色行为不变）；
      // 其余角色取名册 enabled（受 maxConcurrent 限制）；已经跑着但被禁用/超上限的也进来停掉。
      const scheduledIds = new Set(ctx.fns.mainPumpTargets());
      for (const target of ctx.fns.mainReconcileTargets()) {
        const targetId = String(target?.character?.id ?? '');
        if (!targetId) continue;
        await mainContext.run(targetId, async () => {
          const targetStateNow = readSubsystemState(target.dir, targetId);
          const targetDesired = readDesired(target.dir).targets ?? {};
          // P52-R15：僵尸命令只扫描计数（默认 dry-run，不改数据）；按角色节流。
          try { await maybeReapStaleCommands({ characterId: targetId }); } catch {}
          if (targetDesired.main?.desired === false && runtime.main.running) ctx.fns.stopMain('desired-stop', targetId);
          const scheduled = scheduledIds.has(targetId);
          if (switches.main && scheduled && targetDesired.main?.desired !== false) {
            if (!runtime.main.running) await ctx.fns.startMain({ cfg, current: target.character, chDir: target.dir });
          } else if (runtime.main.running) {
            ctx.fns.stopMain(scheduled ? 'switch-off' : 'fleet-disabled', targetId);
          }
          // P14-R2：模型自己或主人点「交接」→ 宿主在这里换会话。
          if (runtime.main.running && !runtime.main.handoffing) {
            const latestDesired = readDesired(target.dir);
            const latestState = readSubsystemState(target.dir, targetId);
            const wanted = String(latestDesired.handoff?.at || '');
            const doneAt = String(latestState.lastHandoffAt || '');
            const cooling = Date.now() < Number(runtime.main.nextHandoffAt || 0);
            if (wanted && wanted > doneAt && !cooling) {
              const handoff = await ctx.fns.performHandoff({
                summary: latestDesired.handoff.summary || '',
                by: latestDesired.handoff.by || 'main',
                reason: 'requested',
              });
              // 成功才清请求；失败保留，等冷却后重试（不会 5 秒刷一次）。
              if (handoff?.ok === true) {
                try { clearDesiredHandoff(target.dir); } catch {}
              }
            }
          }
          if (runtime.main.running && runtime.main.needsStartupPrompt) {
            runtime.main.needsStartupPrompt = false;
            await ctx.fns.wakeMain({ reason: 'startup', characterId: targetId });
          }
          // 控制面短暂 fetch failed 后，回合可能已结束但开关仍开着：watchdog 拉回一次。
          // P45：常驻内核自己用心跳/恢复，不再投 watchdog tick。
          if (runtime.main.running && switches.main && mainKernel().residentMain !== true && !targetStateNow.mainWaitingSince
            && Date.now() - Number(runtime.main.lastPromptAt || 0) > 90_000
            && Date.now() >= Number(runtime.main.nextWatchdogAt || 0)) {
            runtime.main.nextWatchdogAt = Date.now() + 5 * 60_000;
            await ctx.fns.wakeMain({ reason: 'watchdog', detail: 'main idle after control-plane interruption', characterId: targetId });
          }
        });
      }
      // P58-R12：画画 desired-stop 看当前画画会话归属（没有在跑时回退当前角色）。
      const paintDesiredDir = runtime.paint.running && runtime.paint.chDir ? runtime.paint.chDir : current.dir;
      const desiredNow = readDesired(paintDesiredDir).targets ?? {};
      if (desiredNow.paint?.desired === false && runtime.paint.running) {
        await ctx.fns.stopPaint('desired-stop', { cancel: true });
      }

      // B站：三态为唯一启停入口；off 会停调度，ondemand 有单才起，always 尝试起调度（需要已登录）。
      const biliStatus = (() => { try { return getSchedulerStatus() ?? {}; } catch { return {}; } })();
      if (biliStatus.lastError && biliStatus.running !== true) {
        runtime.bili.error = String(biliStatus.lastError);
      }
      if (biliStatus.sessionId) {
        runtime.bili.sessionId = String(biliStatus.sessionId);
        // B站 scheduler 自己建会话，不经过 work/main 的 sessions 映射；同步给状态表，
        // 主循环 status 的 sessions 才看得到 bili 条目。
        try {
          const st = readSubsystemState(current.dir, current.character.id);
          if (st?.sessions?.bili !== String(biliStatus.sessionId)) {
            // patchSubsystemState 的第三个参数必须是 mutator 函数；传对象会被当成非法参数
            // 直接忽略（R17.2 的 bug：bili 会话永远不会写进状态表）。
            patchSubsystemState(current.dir, current.character.id, (state) => {
              state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
              state.sessions.bili = String(biliStatus.sessionId);
              // P65-R18-fix50：把实时运行态写进 state，start 路由据此复用现有会话。
              state.bili = {
                ...(state.bili && typeof state.bili === 'object' ? state.bili : {}),
                running: biliStatus.running === true,
                sessionId: String(biliStatus.sessionId),
                updatedAt: Date.now(),
              };
              return state;
            });
          }
        } catch {}
      }
      // P65-R18-fix59：无论调度器有没有 sessionId，都刷新 bili 运行态和时间，避免 start 路由
      // 读到上一次运行留下的 stale true（重启后以为 B站 还在跑，实际调度器没起）。
      try {
        patchSubsystemState(current.dir, current.character.id, (state) => {
          state.bili = {
            ...(state.bili && typeof state.bili === 'object' ? state.bili : {}),
            running: biliStatus.running === true,
            sessionId: String(biliStatus.sessionId || state.sessions?.bili || ''),
            updatedAt: Date.now(),
          };
          return state;
        });
      } catch {}
      // P45-R5：B站 三态按需。off 绝对；ondemand 有已派单命令才起、收口空闲 2–5 分钟停；always 常开。
      // 第一次看到“已在跑”时先记一次活跃时间，避免切换三态后立刻被当成空闲停掉。
      if (runtime.bili.lastActiveAt === 0 && biliStatus.running === true) runtime.bili.lastActiveAt = Date.now();
      const biliPlan = onDemandPlan({
        config: cfg, id: 'bili', commands: activeCommandsNow, switches,
        running: biliStatus.running === true, lastActiveAt: runtime.bili.lastActiveAt, now: Date.now(),
      });
      runtime.bili.mode = biliPlan.mode;
      if (biliPlan.openCount > 0) runtime.bili.lastActiveAt = Date.now();
      if (biliPlan.shouldStop) {
        if (biliStatus.running === true && typeof stopBiliScheduler === 'function') {
          try { stopBiliScheduler(); } catch (error) { pluginLog(`[subsystems] B站 调度停止失败：${String(error?.message ?? error)}`); }
        }
        runtime.bili.running = false;
        runtime.bili.error = '';
        runtime.bili.lastActiveAt = 0;
        const audit = onDemandAuditFor({ id: 'bili', plan: biliPlan, stopped: true });
        if (audit) {
          try { appendSubsystemAudit(current.dir, audit); } catch {}
        }
      } else if (biliPlan.shouldRun) {
        runtime.bili.running = biliStatus.running === true;
        if (!runtime.bili.running && typeof startBiliScheduler === 'function' && Date.now() >= runtime.bili.nextAttemptAt) {
          try {
            const started = startBiliScheduler({ manual: true }) ?? {};
            runtime.bili.running = started.running === true;
            runtime.bili.lastStartAt = Date.now();
            if (runtime.bili.running) runtime.bili.lastActiveAt = runtime.bili.lastActiveAt || Date.now();
            runtime.bili.error = started.running === true ? '' : String(started.lastError || started.reason || 'B站 调度没启动');
            if (!runtime.bili.running) runtime.bili.nextAttemptAt = Date.now() + 60000;
            const audit = onDemandAuditFor({ id: 'bili', plan: biliPlan, started: runtime.bili.running });
            if (audit) {
              try { appendSubsystemAudit(current.dir, audit); } catch {}
            }
          } catch (error) {
            runtime.bili.error = `B站 调度启动异常：${String(error?.message ?? error)}`;
            runtime.bili.nextAttemptAt = Date.now() + 60000;
          }
        }
      } else {
        runtime.bili.running = biliStatus.running === true;
      }
      // P65-R18-fix49：主循环的「启动 B站」请求由插件消费。调度器已经在跑时，宿主不要再
      // 按同一个固定 sessionId 建第二个会话（DSH 会加随机后缀，变成 ...-hmxgahhwp 空壳）。
      if (readDesired(current.dir)?.targets?.bili?.desired === true && runtime.bili.running === true) {
        try {
          patchDesired(current.dir, 'bili', {
            desired: false,
            by: 'supervisor',
            note: '调度器已在跑，启动请求已消费',
          });
          pluginLog(`[subsystems] B站启动请求已消费：复用调度器会话 ${biliStatus.sessionId || runtime.bili.sessionId || '（未知）'}，不再建第二个会话`);
        } catch (error) {
          pluginLog(`[subsystems] 消费 B站启动请求失败：${String(error?.message ?? error)}`);
        }
      }
      // always/legacy 保持旧派单语义；ondemand 只有调度真在跑才派，off 绝不派。
      const biliDispatchOn = biliPlan.mode === 'off'
        ? false
        : biliPlan.mode === 'ondemand'
          ? runtime.bili.running === true
          : biliPlan.mode === 'always'
            ? true
            : switches.bili === true;
      // P58-R12：画画/工作队列跨角色共用；队首属于谁就用谁的目录/人格（FIFO，串行 1 个）。
    await ctx.fns.reconcilePaint(ownedCommandQueue('paint'), switches, cfg);
    // P80-S6：游戏面节拍（60 秒节流；enabled=false 时不启动，意外在跑则停）。
    try { await ctx.fns.reconcileGame?.(); } catch (error) {
      ctx.log?.(`[game] reconcile 失败：${String(error?.message || error).slice(0, 120)}`);
    }
    await ctx.fns.reconcileWork(ownedCommandQueue('work'), switches, workConfig(), cfg);
      await reconcileDispatched(current.dir, { ...switches, bili: biliDispatchOn });
      return ctx.fns.status();
    } finally {
      state.reconciling = false;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 100) pluginLog(`[perf] reconcile ${elapsed}ms`);
    }
  }

  function start() {
    if (runtime.reconcileTimer) return;
    try { runtime.bili.running = getSchedulerStatus()?.running === true; } catch {}
    ctx.fns.sweepStaleMainSessions();
    runtime.reconcileTimer = setInterval(() => { void reconcile(); }, RECONCILE_MS);
    runtime.reconcileTimer.unref?.();
    // P14：2 秒节拍同时负责强制收尾、tick 和“唯一一次投递”。
    runtime.tickTimer = setInterval(() => { void ctx.fns.mainPump(); }, TICK_CHECK_MS);
    runtime.tickTimer.unref?.();
    void reconcile();
  }

  function stop() {
    if (runtime.reconcileTimer) clearInterval(runtime.reconcileTimer);
    if (runtime.tickTimer) clearInterval(runtime.tickTimer);
    runtime.reconcileTimer = null;
    runtime.tickTimer = null;
    for (const gate of wakeGates.values()) {
      try { gate.reset(); } catch {}
    }
    // P58-R11：每个角色各自停；单角色时就是原来的 ctx.fns.stopMain('supervisor-stop')。
    for (const id of [...runtime.mains.keys()]) {
      try { ctx.fns.stopMain('supervisor-stop', id); } catch {}
    }
    runtime.main.delivering = false;
    runtime.main.turn.active = false;
    void ctx.fns.stopWork('supervisor-stop');
    void ctx.fns.stopPaint('supervisor-stop', { cancel: true });
  }

  async function resetMain() {
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    if (!current?.character?.id) return { ok: false, code: 'MAIN_NO_CHARACTER', error: '还没有当前角色' };
    ctx.fns.stopMain('manual-reset');
    try {
      // 不在这里清 sessions.main：ctx.fns.startMain(fresh) 需要它来归档旧会话。
      patchSubsystemState(current.dir, current.character.id, (state) => {
        state.mainHandoffDue = null;
        state.mainHandoffNudges = 0;
        state.mainContextTokens = 0;
        return state;
      });
    } catch {}
    await ctx.fns.startMain({ cfg: config(), current, chDir: current.dir, fresh: true });
    return { ok: !!runtime.main.running, ...ctx.fns.status() };
  }

  ctx.fns.maybeReapStaleCommands = maybeReapStaleCommands;
  ctx.fns.maybeReclaimCommands = maybeReclaimCommands;
  ctx.fns.maybeRecoverStuckTurn = maybeRecoverStuckTurn;
  ctx.fns.reconcileDispatched = reconcileDispatched;
  ctx.fns.reconcile = reconcile;
  ctx.fns.start = start;
  ctx.fns.stop = stop;
  ctx.fns.resetMain = resetMain;
}
