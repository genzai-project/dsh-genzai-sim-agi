/**
 * @file lib/subsystems/supervisor/main-loop.js
 * @role 主循环节拍：事件观测、常驻 kernel 泵、离线看门狗、卡住/时限、tick、整理、按角色 pump、启动清扫。
 * @exports mountMainLoop
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { subsystemsConfig } from '../../../../../src/subsystems/config.js';
import { issuePrincipalToken } from '../../../../../src/subsystems/principal.js';
import { readSubsystemState, patchSubsystemState, appendSubsystemAudit, patchKernelState } from '../../../../../src/subsystems/state.js';
import { normalizeKernelState, decideLedgerAction, softTurnLimitDecision, tasksFromCommands, turnEndPhase, planAutoResume } from '../../../../../src/subsystems/kernel.js';
import { readMemoryRevision } from '../../../../../src/memory-write-service.js';
import { sendMailbox, mailboxUnreadCount } from '../../../../../src/subsystems/mailbox.js';
import { normalizeConsolidationConfig, consolidationDue, consolidateNow } from '../../../../../src/memory-consolidation.js';
import { buildMainResumePrompt } from '../main-runtime.js';
import { readHandoff } from '../../../../../src/subsystems/handoff.js';
import { usageOfEvent } from '../../../../../src/token-ledger.js';
import { normalizeUsage, totalTokensOf, addBuckets } from '../../../../../src/model-prices.js';
import path from 'node:path';
import fs from 'node:fs';
import { COMMAND_PROMPT_GAP_MS, RESIDENT_RESUME_MS, TURN_ABORT_COOLDOWN_MS } from './ctx.js';
// P76-S2 G2：主循环回合来源可信标记（turn/start 无标记→external；turn/end 清；恢复类 prompt 记 system）。
import { beginMainTurn, clearMainTurnOrigin, ensureMainTurnStart, originForWakeReason } from '../../../../../src/subsystems/main-turn-origin.js';

export function mountMainLoop(ctx) {
  const {
    runtime,
    sessions,
    wakeGate,
    staleCancelAt,
    state,
    dshHome,
    readCurrentCharacter,
    characterPaths,
    pluginLog,
    innerStateService,
    localText,
    fleet,
    characterDirOf,
    ownerNameOf,
    localDay,
    resolveCharacter,
    runAsMain,
    fleetSnapshot,
    mainStateForSession,
    config,
    mainMemoryWindow,
    rememberMainMemoryWindow,
    mainCfg,
mainKernel,
mainEnergyModeOf,
isLifeSleeping,
mainEnergyLineFor,
    activeCommands,
    fleetEntryOf,
    handoffBlocksFor,
    heartbeatView,
    flushCharacterCost,
    blockedByLimits,
  } = ctx;

  function commandSignature(commands) {
    return commands.map((item) => `${item.id}:${item.state}:${item.updatedAt}`).sort().join('|').slice(0, 2000);
  }

  function commandDetail(commands) {
    return commands.slice(0, 6).map((item) => `${item.id} ${item.target} ${item.state} ${String(item.goal ?? '').slice(0, 60)}`).join('\n');
  }

  function openPlanCount(chDir, characterId) {
    try {
      const snapshot = innerStateService?.snapshot?.(characterId);
      const state = snapshot?.state;
      if (!state) return 0;
      let count = 0;
      for (const layer of ['short', 'medium', 'long']) {
        for (const plan of state.plans?.[layer] ?? []) {
          if (plan && (plan.status === 'open' || plan.status === 'doing')) count += 1;
        }
      }
      return count;
    } catch {
      return 0;
    }
  }

  function cancelStaleMainSession(sid) {
    if (!sid || !sid.startsWith('genzai-main-')) return;
    // P58-R11：任何角色当前/待接管的会话都不算旧会话（多实例各自有 main session）。
    const known = [...runtime.mains.values()];
    if (known.some((m) => m.sessionId === sid || (m.pendingSessionId && m.pendingSessionId === sid))) return;
    if (!known.some((m) => m.running)) return;
    const now = Date.now();
    const last = Number(staleCancelAt.get(sid) || 0);
    if (now - last < 3000) return;
    const first = last === 0;
    staleCancelAt.set(sid, now);
    if (staleCancelAt.size > 40) {
      const oldest = staleCancelAt.keys().next().value;
      if (oldest) staleCancelAt.delete(oldest);
    }
    if (first) {
      const currentIds = known.map((m) => m.sessionId).filter(Boolean).join(',');
      pluginLog(`[subsystems] 发现旧主循环会话 ${sid}，已 abort（当前 ${currentIds || '无'}）`);
      const activeDir = known.find((m) => m.running && m.chDir)?.chDir || '';
      try {
        if (activeDir) {
          appendSubsystemAudit(activeDir, {
            action: 'main-stale-cancel', by: 'supervisor', session: sid, current: currentIds,
          });
        }
      } catch {}
    }
    void sessions.cancel(sid).catch(() => {});
  }

  function observeSessionEvent(session, event) {
    try {
      const sid = String(session?.id ?? session?.sessionId ?? '');
      if (!sid) return;
      const type = String(event?.type ?? '');
      // P14-R3：工作回合是否在跑，决定“卡住重试”能不能补提示。
      if (runtime.work.sessionId && sid === runtime.work.sessionId) {
        if (type === 'turn/start') runtime.work.turnActive = true;
        else if (type === 'turn/end') runtime.work.turnActive = false;
        return;
      }
      if (runtime.paint.sessionId && sid === runtime.paint.sessionId) {
        if (type === 'turn/start') runtime.paint.turnActive = true;
        else if (type === 'turn/end') runtime.paint.turnActive = false;
        else if (type === 'assistant/message' || type === 'assistant/attempt') {
          const usage = usageOfEvent(event);
          const tokens = usage ? totalTokensOf(normalizeUsage(usage)) : 0;
          if (tokens > 0) {
            runtime.paint.contextTokens = tokens;
            runtime.paint.contextUpdatedAt = Date.now();
          }
        }
        return;
      }
      // P58-R11：先按会话 id 找它属于哪个角色的主循环；找不到才算旧会话。
      const hit = mainStateForSession(sid);
      if (!hit) { cancelStaleMainSession(sid); return; }
      runAsMain(hit.characterId, () => observeMainEvent(sid, event));
    } catch {}
  }

  function observeMainEvent(sid, event) {
    try {
      const type = String(event?.type ?? '');
      if (sid !== runtime.main.sessionId) {
        cancelStaleMainSession(sid);
        return;
      }
      // P74-R30：主循环真实活动（turn/start、assistant/message|attempt、工具调用等会话事件）都刷新进展时钟（3s 节流）。
      if (type !== 'turn/end') {
        try {
          const progressNow = Date.now();
          patchKernelState(runtime.main.chDir, runtime.main.characterId, (kernel) =>
            (progressNow - Number(kernel.lastProgressAt || 0) < 3000 ? kernel : { ...kernel, lastProgressAt: progressNow }));
        } catch {}
      }
      if (type === 'turn/start') {
        runtime.main.turn.active = true;
        runtime.main.turn.startedAt = Date.now();
        runtime.main.turn.turn = Number(event?.data?.turn) || 0;
        // 有可信 prompt 预先写好的来源标记就保留；没有（例如别的路径直接 prompt 主会话）→ 一律 external。
        try { ensureMainTurnStart({ characterDir: runtime.main.chDir }); } catch {}
        if (mainKernel().residentMain === true) {
          try {
            patchKernelState(runtime.main.chDir, runtime.main.characterId, (kernel) => ({
              ...kernel, phase: 'running', turnStartedAt: runtime.main.turn.startedAt, steers: 0,
              // P54-R2：新回合从 0 开始计「本回合卡住过一次」。
              stuckEpisodeAt: 0,
            }));
          } catch {}
        }
        return;
      }
      if (type === 'turn/end') {
        runtime.main.turn.active = false;
        runtime.main.turn.endedAt = Date.now();
        // 回合结束清来源标记：下一次调用若不经过可信 beginMainTurn，resolveOrigin 只会回 external。
        try { clearMainTurnOrigin({ characterDir: runtime.main.chDir }); } catch {}
        // P62-R12：自选回合收尾（清标记 + 失败/中止记一次；正常收尾没交付则回 pending）。
        try { ctx.fns.finalizeSelfWorkTurn(sid, event); } catch {}
        // P63-R5：意图回合收尾（清标记；没提成记 skipped，提成了保持 proposed 等主人点头）。
        try { ctx.fns.finalizeIntentTurn(sid, event); } catch {}
        // P58-R13：回合结束就把这段累计花掉的钱写进角色名册（不用等下一次唤醒）。
        try { flushCharacterCost(runtime.main.turn.endedAt); } catch {}
        if (mainKernel().residentMain === true) {
          const endReason = event?.data?.reason || {};
          const kind = String(endReason.kind || '');
          try {
            const stateNow = readSubsystemState(runtime.main.chDir, runtime.main.characterId);
            const taskWork = Array.isArray(stateNow?.kernel?.tasks)
              && stateNow.kernel.tasks.some((item) => item.state === 'open' || item.state === 'waiting');
            const commandWork = (() => {
              try { return activeCommands(runtime.main.chDir).length > 0; } catch { return false; }
            })();
            const phase = turnEndPhase({
              kind,
              hasWork: taskWork || commandWork,
              handingOff: runtime.main.handoffing === true,
              // P61-R10：开关开着（常驻 + main 启用）时正常收尾 → waiting，不再下线（D-001）。
              residentMain: true,
              mainEnabled: mainCfg().enabled === true,
            });
            patchKernelState(runtime.main.chDir, runtime.main.characterId, (kernel) => ({
              ...kernel,
              phase,
              turnStartedAt: 0,
              // P54-R2：回合结束，本回合的卡住 episode 清 0（下一回合重新计）。
              stuckEpisodeAt: 0,
              lastTurnEnd: kind,
              stopReason: kind,
              lastError: kind === 'error' ? String(endReason.error?.message || 'turn/end error').slice(0, 400) : kernel.lastError,
            }));
          } catch {}
        }
        return;
      }
      if (type === 'assistant/message' || type === 'assistant/attempt') {
        const usage = usageOfEvent(event);
        if (!usage) return;
        const buckets = normalizeUsage(usage);
        const tokens = totalTokensOf(buckets);
        if (tokens > 0) {
          const at = Date.now();
          const day = localDay(at);
          if (runtime.main.costDay !== day) {
            runtime.main.costDay = day;
            runtime.main.costBuckets = null;
          }
          // P58-R13：按角色累计 token 桶；下一次成功唤醒/回合结束时折算成金额写进名册。
          runtime.main.costBuckets = addBuckets(runtime.main.costBuckets, buckets);
          runtime.main.contextTokens = tokens;
          runtime.main.contextUpdatedAt = at;
          // 桥接的 wait 提示要读这个值；每秒写盘太贵，最多 60 秒落一次。
          const now = at;
          if (runtime.main.chDir && now - Number(runtime.main.lastContextPersistAt || 0) >= 60000) {
            runtime.main.lastContextPersistAt = now;
            try {
              patchSubsystemState(runtime.main.chDir, runtime.main.characterId, (state) => {
                state.mainContextTokens = tokens;
                return state;
              });
            } catch {}
          }
        }
      }
    } catch {}
  }

  function mergedKernelTasks(persisted, commands) {
    const byId = new Map();
    for (const item of persisted) {
      if (item.kind === 'command') continue;
      byId.set(item.id, item);
    }
    for (const item of tasksFromCommands(commands)) byId.set(item.id, item);
    return [...byId.values()].slice(-50);
  }

  function syncKernelTasks(chDir, characterId, commands, kernel, signature, now = Date.now()) {
    const tasks = mergedKernelTasks(kernel.tasks, commands);
    if (signature && signature !== kernel.lastSignature) {
      try {
        patchKernelState(chDir, characterId, (current) => ({
          ...current, tasks, lastSignature: signature, lastProgressAt: now,
        }));
      } catch {}
    }
    return tasks;
  }

  function markRecoveryExhausted(chDir, characterId, plan, now = Date.now()) {
    try {
      patchKernelState(chDir, characterId, () => ({ ...plan.state, lastRecoveryAt: now }));
    } catch {}
    appendSubsystemAudit(chDir, { action: 'main-recovery-exhausted', by: 'supervisor' });
    try {
      sendMailbox(chDir, {
        from: 'supervisor', to: 'main', kind: 'note',
        text: '自动续接已用完（最多 1 次）；等主人或事件手动叫醒后再继续。',
      });
    } catch {}
  }

  async function kernelResumePromptFor(chDir, character, commands, kernel, reason = 'resume', detail = '', energyLine = '', intentBlock = '', stateHint = null) {
    const cfg = config();
    let handoff = null;
    try { handoff = readHandoff(chDir); } catch {}
    // P63-R10（F-C2）：同会话第二次恢复只补增量提醒；新会话/换段仍全套。
    const handoffBlocks = handoffBlocksFor(chDir, character?.id ?? '', handoff, stateHint);
    const inner = ctx.fns.innerSummary(chDir, character?.id ?? '', 'resume');
    const memWindow = mainMemoryWindow('resume', runtime.main.lastPromptAt);
    const prompt = buildMainResumePrompt({
      reason,
      detail: detail || '上一回合结束；先看交接和台账，有活就继续，没活就 wait',
      characterName: character?.name ?? '',
      owner: ownerNameOf(cfg, chDir),
      characterDir: chDir,
      token: issuePrincipalToken(chDir, 'main'),
      config: cfg,
      commands,
      revision: readMemoryRevision(chDir).rev,
      previousRevision: runtime.main.lastMemoryRevision,
      mailboxUnread: mailboxUnreadCount(chDir, 'main'),
      heartbeatText: String(kernel?.heartbeatText || '').slice(0, 500),
      handoff: handoffBlocks.handoff,
      handoffIncremental: handoffBlocks.handoffIncremental,
      innerSummary: inner.text,
      recentLimitChars: memWindow.limitChars,
      recentMaxRounds: memWindow.maxRounds,
      maxChars: memWindow.maxChars,
      energyLine,
      // P76-S9：每日首次完整手册（daily gate due）时带当前能力概况；普通续接不注入。
      capabilityCard: await ctx.capabilityCardFor?.() || '',
      // P63-R5：只有 intent 唤醒才拼「自主意图」块（≤300 字），不新增提示词段。
      intentBlock,
      daily: true,
      sessionId: runtime.main.sessionId,
      characterId: character?.id ?? '',
    });
    return { prompt, inner, memWindow };
  }

  function kernelPump(characterId = '') {
    return runAsMain(characterId, () => kernelPumpUnscoped());
  }

  async function kernelPumpUnscoped() {
    if (!runtime.main.running || !runtime.main.sessionId) return { ok: false, skipped: 'not-running' };
    if (runtime.main.delivering) return { ok: true, skipped: 'delivering' };
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
    const k = mainKernel();
    if (k.residentMain !== true) return { ok: true, skipped: 'kernel-off' };
    const chDir = current.dir;
    const characterId = current.character.id;
    const now = Date.now();
    const state = readSubsystemState(chDir, characterId);
    // P74-R7：生命状态 sleeping → 主循环自驱全部停（不做心跳/软提醒/交接/自驱/恢复/租约消费，零模型回合）。
    if (isLifeSleeping(current)) return { ok: true, skipped: 'sleep' };
    const kernel = normalizeKernelState(state.kernel);
    const commands = activeCommands(chDir);
    const signature = commandSignature(commands);
    const tasks = syncKernelTasks(chDir, characterId, commands, kernel, signature, now);

    // 上下文到线仍然先交接；flag 关时由 mainPump 的旧路径调用。
    await ctx.fns.maybeRequestHandoff();
    if (!runtime.main.running) return { ok: true, skipped: 'handoff' };

    if (runtime.main.turn.active) {
      await enforceSoftTurnLimit();
      return { ok: true, skipped: 'turn-active' };
    }

    // P74-R6：等待租约（回退模式）。回合已收尾、无 HTTP wait 时：
    //  - 有 mainLeaseWake（桥接探针在真实事件到来时写）→ wakeMain 唤回同一会话一次；
    //  - 否则视为正在等待：不做心跳/tick/resume，零模型调用。
    const waitLease = state?.mainWaitLease;
    if (waitLease && (waitLease.state === 'active' || waitLease.state === 'waking')) {
      const leaseWake = state?.mainLeaseWake;
      const leaseWakeAt = Number(leaseWake?.at) || 0;
      if (leaseWakeAt > 0 && Number(leaseWake?.consumedAt || 0) < leaseWakeAt) {
        try {
          patchSubsystemState(chDir, characterId, (next) => {
            if (next.mainLeaseWake?.id === leaseWake.id) next.mainLeaseWake = { ...next.mainLeaseWake, consumedAt: Date.now() };
            return next;
          });
        } catch {}
        return ctx.fns.wakeMain({ reason: String(leaseWake.reason || 'resume'), detail: String(leaseWake.detail || '') });
      }
      return { ok: true, skipped: 'wait-lease' };
    }

    const waiting = Number(state.mainWaitingSince) > 0;
    // P74-R11：旧 5 分钟固定心跳彻底退役（不再生成/记录旧心跳文本、不再 poke 旧 heartbeat）。
    // 主循环在 wait 时只等真实事件；自驱/有活节拍由宿主 rhythm-service 以 rhythm-self/rhythm-active
    // 走独立通道（等待中由 wait 返回 rhythm 帧，非等待时由 deliverPendingWake 投同一会话提示词）。
    if (waiting) return { ok: true, skipped: 'waiting-events' };

    // 回合不在：异常中断 → 短续接一次（planAutoResume 只给异常）；
    // 正常收尾没活 → waiting，不在 wait 超过 60 秒由 mainOfflineWatchdog 拉回（P61-R10）。
    // 任何自动 resume 都过 planAutoResume：最多 2 次，第二次睡觉 + 审计/信箱，不再投。
    const hasWork = tasks.some((item) => item.state === 'open' || item.state === 'waiting');
    if (kernel.phase === 'sleeping' && kernel.lastError === 'recovery exhausted' && hasWork) {
      return { ok: true, skipped: 'recovery-exhausted' };
    }
    if (['interrupted', 'resuming'].includes(kernel.phase) || (kernel.phase === 'sleeping' && hasWork)) {
      const plan = planAutoResume(kernel, { now, maxRetries: 2 });
      if (plan.action === 'exhausted') {
        markRecoveryExhausted(chDir, characterId, plan, now);
        return { ok: true, skipped: 'recovery-exhausted' };
      }
      const resumeEnergy = await mainEnergyLineFor(chDir, characterId);
      const { prompt, inner, memWindow } = await kernelResumePromptFor(chDir, current.character, commands, plan.state, 'resume',
        kernel.phase === 'interrupted' ? '上一回合异常结束；短续接一次，先看交接再继续' : '台账里还有没干完的活；短续接一次',
        resumeEnergy, '', state);
      try { beginMainTurn({ characterDir: chDir, origin: originForWakeReason('resume'), reason: 'resume' }); } catch {}
      const delivered = await sessions.prompt(runtime.main.sessionId, prompt);
      if (!delivered.ok) return { ok: false, skipped: 'resume-failed', error: delivered.error };
      const at = Date.now();
      runtime.main.lastPromptAt = at;
      runtime.main.lastTrigger = 'resume';
      runtime.main.lastResumeAt = at;
      rememberMainMemoryWindow(memWindow, at);
      ctx.fns.commitInnerInject(chDir, characterId, inner, inner.mode);
      patchKernelState(chDir, characterId, () => ({ ...plan.state, lastProgressAt: at }));
      appendSubsystemAudit(chDir, {
        action: 'main-recovery', by: 'supervisor', reason: kernel.phase,
        attempt: plan.state.recoveryCount,
      });
      return { ok: true, resumed: true };
    }
    if (!hasWork) {
      // P61-R10：开关开着时这里**不再写 sleeping**（sleeping 只由 stopMain/关开关写，D-001）。
      // 没活又不在 wait = 会话离线；交给 mainOfflineWatchdog 满 60 秒投一次「回 wait」，
      // 这里只把阶段收敛成等待态，不投任何 prompt（不打扰会话）。
      if (kernel.phase !== 'waiting') {
        patchKernelState(chDir, characterId, (currentKernel) => ({
          ...currentKernel, phase: 'waiting', turnStartedAt: 0,
        }));
      }
      return { ok: true, skipped: 'kernel-offline-wait' };
    }
    const decision = decideLedgerAction({
      tasks,
      now,
      waitingMs: 45000,
      signature,
      lastSignature: kernel.lastSignature,
      lastProgressAt: kernel.lastProgressAt,
      spinWindowMs: Math.max(60000, k.spinHeartbeats * k.heartbeatMs),
    });
    if (decision.action === 'act') {
      if (now < Number(runtime.main.kernelNextAt || 0)) return { ok: true, skipped: 'kernel-short-sleep' };
      runtime.main.kernelNextAt = now + 15000;
      if (kernel.phase === 'sleeping' || kernel.phase === 'interrupted' || kernel.phase === 'resuming') {
        const plan = planAutoResume(kernel, { now, maxRetries: 2 });
        if (plan.action === 'exhausted') {
          markRecoveryExhausted(chDir, characterId, plan, now);
          return { ok: true, skipped: 'recovery-exhausted' };
        }
        const resumeEnergy = await mainEnergyLineFor(chDir, characterId);
        const { prompt, inner, memWindow } = await kernelResumePromptFor(chDir, current.character, commands, plan.state, 'resume', decision.task?.summary || '台账里有活', resumeEnergy, '', state);
        try { beginMainTurn({ characterDir: chDir, origin: originForWakeReason('resume'), reason: 'resume' }); } catch {}
        const delivered = await sessions.prompt(runtime.main.sessionId, prompt);
        if (!delivered.ok) return { ok: false, skipped: 'resume-failed', error: delivered.error };
        runtime.main.lastResumeAt = Date.now();
        rememberMainMemoryWindow(memWindow, runtime.main.lastResumeAt);
        ctx.fns.commitInnerInject(chDir, characterId, inner, inner.mode);
        patchKernelState(chDir, characterId, () => ({ ...plan.state }));
        return { ok: true, resumed: true };
      }
      return ctx.fns.wakeMain({
        reason: commands.length ? 'command' : 'resume',
        detail: commandDetail(commands) || decision.task?.summary || '台账里有活',
        bypassLimits: true,
      });
    }
    if (decision.action === 'short-sleep') {
      runtime.main.kernelNextAt = now + Math.max(30000, Number(decision.retryInMs) || 45000);
      return { ok: true, skipped: 'kernel-short-sleep' };
    }
    if (decision.action === 'spin') {
      if (now - Number(runtime.main.kernelLastNudgeAt || 0) >= 600000) {
        runtime.main.kernelLastNudgeAt = now;
        appendSubsystemAudit(chDir, { action: 'main-spin-nudge', by: 'supervisor', tasks: decision.tasks?.length ?? 0 });
      }
      return { ok: true, skipped: 'kernel-spin' };
    }
    return { ok: true, skipped: 'kernel-wait' };
  }

  function mainOfflineWatchdog(opts = {}) {
    return runAsMain(String(opts?.characterId ?? ''), () => mainOfflineWatchdogUnscoped(opts));
  }

  async function mainOfflineWatchdogUnscoped() {
    // P74-R11：离线看门狗退场——不再自动投递 offline-resume / 「回 wait」提示（旧 60 秒一轮的空转源）。
    // 真正异常中断（interrupted/resuming）仍由 kernelPump 的 planAutoResume 短续接处理；正常收尾后不拉回。
    runtime.main.offlineSince = 0;
    return { ok: true, fired: false, skipped: 'retired-offline-resume' };
  }
  function subsystemModeOf(id) {
    try {
      const raw = subsystemsConfig(config())[id];
      return raw?.mode || (raw?.enabled ? 'always' : 'off');
    } catch { return 'off'; }
  }

  function enforceSoftTurnLimit(characterId = '') {
    return runAsMain(characterId, () => enforceSoftTurnLimitUnscoped());
  }

  async function enforceSoftTurnLimitUnscoped() {
    // P74-R30：旧「软提醒：本回合 X 分钟了；先把交接写清楚…」的自动 steer 与常驻单会话长回合/不强制交接新口径冲突 →
    // 对主循环退场（永不自动发）。配置键 kernel.softTurnLimitMs 与纯函数 softTurnLimitDecision 保留兼容/单测；
    // 人工恢复走 maybeRecoverStuckTurn 的手动 mainRecoverRequest（不经过这里）。
    return false;
  }

  function tickMain(characterId = '') {
    return runAsMain(characterId, () => tickMainUnscoped());
  }

async function tickMainUnscoped() {
    if (mainKernel().residentMain === true) return { ok: true, skipped: 'kernel-resident' };
    if (!runtime.main.running) return { ok: false, skipped: 'not-running' };
    if (runtime.main.delivering) return { ok: true, skipped: 'delivering' };
    if (runtime.main.turn.active) {
      // 回合在跑：活跃事件由常驻 wait 自己带回来，不能再往会话里塞 prompt。
      return { ok: true, skipped: 'turn-active' };
    }
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
    const now = Date.now();
    const previousTickAt = runtime.main.lastTickAt;
    runtime.main.lastTickAt = now;
    let state = null;
    try { state = readSubsystemState(current.dir, current.character.id); } catch {}
    if (isLifeSleeping(current)) return { ok: true, skipped: 'sleep' };
    if (Number(state?.mainWaitingSince) > 0) {
      return { ok: true, skipped: 'resident-waiting' };
    }
    // P74-R6：等待租约期间非驻留兜底 tick 也不拉回（resume 由真实事件/租约唤醒触发）。
    if (state?.mainWaitLease && (state.mainWaitLease.state === 'active' || state.mainWaitLease.state === 'waking')) {
      return { ok: true, skipped: 'wait-lease' };
    }
    const chDirNow = current.dir;
    const commandsNow = activeCommands(chDirNow);
    const signatureNow = commandSignature(commandsNow);
    if (signatureNow && signatureNow !== runtime.main.lastCommandSignature) {
      runtime.main.lastCommandSignature = signatureNow;
      // 常驻 wait 已经把这条变化带给主循环过（state 里有水位）：不要再投一遍。
      if (String(state?.mainSeenCommandSignature || '') === signatureNow) {
        return { ok: true, skipped: 'command-seen' };
      }
      if (now - runtime.main.lastCommandPromptAt >= COMMAND_PROMPT_GAP_MS) {
        runtime.main.lastCommandPromptAt = now;
        return ctx.fns.wakeMain({ reason: 'command', detail: commandDetail(commandsNow) });
      }
    }
    const lastEventAt = Number(state?.mainLastEventAt) || Number(state?.lastMainPromptAt) || runtime.main.lastPromptAt || 0;
    if (now - lastEventAt < RESIDENT_RESUME_MS) {
      // 常驻 wait 正在建立/刚返回；不要插 tick 提示。
      return { ok: true, skipped: 'resident-active' };
    }
    // 兜底：wait 意外结束后，命令/规划仍能推动主循环；正常常驻时上面已 return。
    // P74-R11：旧 tick/think 定时叫醒与「没活也回 wait」的定时兜底退场；非驻留模式只保留命令/真实事件反应，
    // 不再按 tickMs/thinkIntervalMs 周期性唤醒模型（主循环自己的节拍统一由宿主 rhythm-service 负责）。
    return { ok: true, skipped: 'no-periodic-wake' };
  }
  function enforceTurnLimit(characterId = '') {
    return runAsMain(characterId, () => enforceTurnLimitUnscoped());
  }

  async function enforceTurnLimitUnscoped() {
    if (mainKernel().residentMain === true) return false; // P45：常驻时只软提醒，见 enforceSoftTurnLimit
    if (!runtime.main.running || !runtime.main.sessionId) return false;
    if (!runtime.main.turn.active || !runtime.main.turn.startedAt) return false;
    const now = Date.now();
    if (now - Number(runtime.main.lastTurnAbortAt || 0) < TURN_ABORT_COOLDOWN_MS) return false;
    const main = mainCfg();
    const limit = Math.max(600_000, Number(main.turnHardLimitMs) || 3_600_000);
    if (now - Number(runtime.main.turn.startedAt || 0) < limit) return false;
    const current = resolveCharacter();
    if (!current?.character?.id) return false;
    if (isLifeSleeping(current)) return false;
    let waiting = false;
    try { waiting = Number(readSubsystemState(current.dir, current.character.id)?.mainWaitingSince) > 0; } catch {}
    if (waiting) return false; // 常驻等待不算超时
    runtime.main.lastTurnAbortAt = now;
    const sessionId = runtime.main.sessionId;
    try {
      await sessions.cancel(sessionId);
    } catch (error) {
      pluginLog(`[subsystems] 主循环强制收尾失败：${String(error?.message ?? error).slice(0, 160)}`);
    }
    runtime.main.turn.active = false;
    runtime.main.turn.endedAt = now;
    runtime.main.turn.startedAt = 0;
    try {
      appendSubsystemAudit(current.dir, {
        action: 'main-turn-abort', by: 'supervisor', sessionId, limitMs: limit,
        turn: runtime.main.turn.turn,
      });
    } catch {}
    pluginLog(`[subsystems] 主循环单轮超过 ${Math.round(limit / 60000)} 分钟，已强制收尾`);
    wakeGate.enqueue({
      reason: 'resume',
      detail: '上一轮超过时限被强制收尾；接着手上的事做，做完先 wait',
      at: now,
    });
    return true;
  }

  async function maybeConsolidate() {
    if (runtime.consolidating) return { ok: false, skipped: 'busy' };
    if (!localText || typeof localText.complete !== 'function') return { ok: false, skipped: 'no-local-text' };
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
    const cfg = normalizeConsolidationConfig(config()?.characterHome?.memoryConsolidation);
    if (!cfg.enabled) return { ok: false, skipped: 'disabled' };
    const now = Date.now();
    let state = null;
    try { state = readSubsystemState(current.dir, current.character.id); } catch {}
    if (!consolidationDue({ lastAt: state?.lastConsolidationAt || 0, everyDays: cfg.everyDays, hour: cfg.hour, now })) {
      return { ok: false, skipped: 'not-due' };
    }
    runtime.consolidating = true;
    try {
      const result = await consolidateNow({
        characterDir: current.dir,
        characterId: current.character.id,
        characterName: current.character.name || '',
        config: cfg,
        now,
        localText,
        sendMailboxImpl: sendMailbox,
        patchState: (mutator) => patchSubsystemState(current.dir, current.character.id, mutator),
        log: pluginLog,
      });
      try {
        patchSubsystemState(current.dir, current.character.id, (next) => {
          next.lastConsolidationAt = now;
          if (result.ok) {
            next.lastConsolidationDraftId = result.draftId;
            next.consolidationLastError = '';
            if (result.mailbox === 'sent') next.consolidationDue = null;
          } else {
            next.consolidationLastError = String(result.error || result.code || '').slice(0, 300);
          }
          return next;
        });
      } catch {}
      try {
        appendSubsystemAudit(current.dir, {
          action: 'memory-consolidation', by: 'supervisor', ok: result.ok === true,
          draftId: result.draftId || '', mailbox: result.mailbox || '',
          chars: Number(result.materialChars) || 0, ms: Number(result.ms) || 0,
          ...(result.ok ? {} : { reason: String(result.code || '').slice(0, 80) }),
        });
      } catch {}
      pluginLog(`[subsystems] 整理层：${result.ok
        ? `草稿 ${result.draftId}（取材 ${result.materialChars} 字 / ${result.ms}ms / 信箱 ${result.mailbox}）`
        : `本周跳过（${result.code || '失败'}）：${String(result.error || '').slice(0, 120)}`}`);
      return result;
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 200);
      try {
        patchSubsystemState(current.dir, current.character.id, (next) => {
          next.lastConsolidationAt = now;
          next.consolidationLastError = message;
          return next;
        });
      } catch {}
      pluginLog(`[subsystems] 整理层异常：${message}`);
      return { ok: false, code: 'CONSOLIDATION_ERROR', error: message };
    } finally {
      runtime.consolidating = false;
    }
  }

  function mainPumpTargets() {
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    const currentId = String(current?.character?.id ?? '');
    const targets = [];
    const push = (id) => {
      const value = String(id ?? '').trim();
      if (value && !targets.includes(value)) targets.push(value);
    };
    if (currentId) push(currentId);
    const snap = fleetSnapshot();
    const max = Math.max(1, Number(snap.maxConcurrent) || 1);
    for (const item of (Array.isArray(snap.characters) ? snap.characters : [])) {
      if (item?.enabled !== true) continue;
      if (targets.length >= max) break;
      push(item.id);
    }
    return targets;
  }

  function mainReconcileTargets() {
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    const targets = [];
    const push = (target) => {
      const id = String(target?.character?.id ?? '');
      if (!id || targets.some((item) => item.character.id === id)) return;
      targets.push(target);
    };
    if (current) push(current);
    for (const id of mainPumpTargets()) {
      if (id !== current?.character?.id) push(resolveCharacter(id));
    }
    for (const [id, state] of runtime.mains) {
      if (state.running) push(resolveCharacter(id));
    }
    return targets;
  }

  async function pumpMainFor(characterId) {
    return runAsMain(characterId, async () => {
      // P54-R2：有结果僵尸单回收 + 卡住回合恢复（按角色，A 的节流不影响 B）。
      try { await ctx.fns.maybeReclaimCommands({ characterId }); } catch (error) {
        pluginLog(`[subsystems] 回收节拍异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
      try { await ctx.fns.maybeRecoverStuckTurn({ characterId }); } catch (error) {
        pluginLog(`[subsystems] 卡住恢复节拍异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
      // P61-R10：离线看门狗（2 秒节拍上纯判定；开关开着却不在 wait 超 60 秒才投一次）。
      try { await mainOfflineWatchdog({ characterId }); } catch (error) {
        pluginLog(`[subsystems] 离线看门狗异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
      // P62-R12：自选任务（默认关）——先看早上汇报到点没有，再看有没有到点的活。
      // 都跑在现有 2 秒节拍上，不新建定时器；睡着时 `self` 会被 R11 的主动集合拦住。
      try { await ctx.fns.maybeSelfWorkReport(characterId); } catch (error) {
        pluginLog(`[subsystems] 自选任务汇报异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
      try { await ctx.fns.maybeSelfWork(characterId); } catch (error) {
        pluginLog(`[subsystems] 自选任务节拍异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
      // P63-R5：自主意图（默认关）——先播报已写好的提案（只播一次），再看今天要不要提一件。
      try { await ctx.fns.maybeAnnounceIntent(characterId); } catch (error) {
        pluginLog(`[subsystems] 自主意图播报异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
      try { await ctx.fns.maybeIntent(characterId); } catch (error) {
        pluginLog(`[subsystems] 自主意图节拍异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
      // P77-FIX2：每日一次「今天还没写日记」提醒——挂在同一条 2 秒节拍，不新建定时器。
      try { await ctx.fns.maybeRemindDiary(characterId); } catch (error) {
        pluginLog(`[subsystems] 日记提醒节拍异常：${String(error?.message ?? error).slice(0, 160)}`);
      }
      if (mainKernel().residentMain === true) {
        await kernelPump(characterId);
        return;
      }
      await enforceTurnLimit(characterId);
      await ctx.fns.maybeRequestHandoff(characterId);
      await tickMain(characterId);
      await ctx.fns.deliverPendingWake({}, characterId);
    });
  }

  async function mainPump() {
    const startedAt = Date.now();
    try {
      // P52-R10：后台整理不阻塞主节拍；没到点/正在跑时立即返回（当前角色任务，每拍最多一次）。
      void maybeConsolidate().catch((error) => pluginLog(`[subsystems] 整理节拍异常：${String(error?.message ?? error).slice(0, 160)}`));
      const targets = mainPumpTargets();
      for (const characterId of targets) {
        try {
          await pumpMainFor(characterId);
        } catch (error) {
          pluginLog(`[subsystems] 主循环节拍异常（${characterId || '当前角色'}）：${String(error?.message ?? error).slice(0, 160)}`);
        }
      }
    } catch (error) {
      pluginLog(`[subsystems] 主循环节拍异常：${String(error?.message ?? error).slice(0, 160)}`);
    } finally {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 100) pluginLog(`[perf] mainPump ${elapsed}ms`);
    }
  }

  function sweepStaleMainSessions() {
    try {
      const current = characterDirOf(readCurrentCharacter, characterPaths);
      if (!current?.character?.id) return;
      // P58-R11：多角色时每个调度角色的待继承会话都要保留，别的才清。
      const keeps = new Set();
      for (const target of mainReconcileTargets()) {
        try {
          const saved = readSubsystemState(target.dir, target.character.id)?.sessions?.main;
          if (saved) keeps.add(String(saved));
        } catch {}
      }
      const keep = [...keeps].join(',');
      const root = path.join(dshHome, 'sessions');
      if (!fs.existsSync(root)) return;
      const ids = [];
      const walk = (dir, depth) => {
        if (depth > 3 || ids.length > 40) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const name = entry.name;
          if (/^genzai-main-char-/.test(name)) {
            if (!keeps.has(name)) ids.push(name);
            continue;
          }
          walk(path.join(dir, name), depth + 1);
        }
      };
      walk(root, 0);
      if (!ids.length) return;
      for (const id of ids) void sessions.cancel(id).catch(() => {});
      try {
        appendSubsystemAudit(current.dir, {
          action: 'main-stale-sweep', by: 'supervisor', keep, cancelled: ids.slice(0, 20),
        });
      } catch {}
      pluginLog(`[subsystems] 启动清扫旧主循环会话 ${ids.length} 个（保留 ${keep || '无'}）`);
    } catch (error) {
      pluginLog(`[subsystems] 清扫旧主循环会话失败：${String(error?.message ?? error)}`);
    }
  }

  ctx.fns.commandSignature = commandSignature;
  ctx.fns.commandDetail = commandDetail;
  ctx.fns.openPlanCount = openPlanCount;
  ctx.fns.cancelStaleMainSession = cancelStaleMainSession;
  ctx.fns.observeSessionEvent = observeSessionEvent;
  ctx.fns.observeMainEvent = observeMainEvent;
  ctx.fns.mergedKernelTasks = mergedKernelTasks;
  ctx.fns.syncKernelTasks = syncKernelTasks;
  ctx.fns.markRecoveryExhausted = markRecoveryExhausted;
  ctx.fns.kernelResumePromptFor = kernelResumePromptFor;
  ctx.fns.kernelPump = kernelPump;
  ctx.fns.mainOfflineWatchdog = mainOfflineWatchdog;
  ctx.fns.subsystemModeOf = subsystemModeOf;
  ctx.fns.enforceSoftTurnLimit = enforceSoftTurnLimit;
  ctx.fns.tickMain = tickMain;
  ctx.fns.enforceTurnLimit = enforceTurnLimit;
  ctx.fns.maybeConsolidate = maybeConsolidate;
  ctx.fns.mainPumpTargets = mainPumpTargets;
  ctx.fns.mainReconcileTargets = mainReconcileTargets;
  ctx.fns.pumpMainFor = pumpMainFor;
  ctx.fns.mainPump = mainPump;
  ctx.fns.sweepStaleMainSessions = sweepStaleMainSessions;
}
