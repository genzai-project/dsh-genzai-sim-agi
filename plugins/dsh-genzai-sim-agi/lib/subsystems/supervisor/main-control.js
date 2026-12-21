/**
 * @file lib/subsystems/supervisor/main-control.js
 * @role 主循环生命周期与投递：start/stop、旧会话清扫、wake 投递、控制台消息。
 * @exports mountMainControl
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { issuePrincipalToken } from '../../../../../src/subsystems/principal.js';
import { readSubsystemState, patchSubsystemState, appendSubsystemAudit, patchKernelState } from '../../../../../src/subsystems/state.js';
import { normalizeKernelState, planAutoResume, resetRecovery } from '../../../../../src/subsystems/kernel.js';
// P62-R11：作息自规划——主动唤醒集合/睡醒归一/能量行（纯逻辑，不读盘）。
import { readSelfWork } from '../../../../../src/subsystems/self-work-store.js';
import { markSelfWorkActive, clearSelfWorkActive } from '../../../../../src/subsystems/self-work-active.js';
// P63-R4/R5：自主意图（每天最多 1 件想做的小事；默认关）——到点判定/状态迁移/提示块是纯逻辑，
// 文档走 intent-store；「意图回合进行中」的跨进程标记给 genzai-tool-restrict 的 tools.guard 读。
import { intentPromptBlock } from '../../../../../src/subsystems/intent.js';
import { enqueueMainWake, takeMainWakeBatch, normalizeMainWakeQueue } from '../../../../../src/subsystems/main-wake-queue.js';
import { markIntentActive } from '../../../../../src/subsystems/intent-active.js';
import { subsystemWorkspacePath, formatSessionTitle } from '../../../../../src/subsystems/registry.js';
// P41-fix1：工具面代际（改名后旧主循环会话要自动退役，见 src/tool-scope.js 的 TOOL_GENERATION）。
import { TOOL_GENERATION } from '../../../../../src/tool-scope.js';
import { readMemoryRevision } from '../../../../../src/memory-write-service.js';
import { mailboxUnreadCount } from '../../../../../src/subsystems/mailbox.js';
import { peekConsoleMessages } from '../../../../../src/subsystems/console-inbox.js';
// P58-R5：技巧按场景书单注入（书号+标题+什么时候用；会话内去重 + 6 小时冷却）。
import { skillHintDue, SKILL_HINT } from '../../../../../src/skill-hint.js';
import { bootstrapDecision } from '../sessions.js';
import { buildMainBootstrapPrompt, buildMainTickPrompt, buildMainResumePrompt } from '../main-runtime.js';
import { resolveSubsystemModel } from '../../../../../src/subsystems/model-config.js';
import { readHandoff, handoffNeedsInjection } from '../../../../../src/subsystems/handoff.js';
import { PROJECT_ROOT, RETRY_AFTER_ERROR_MS, OWNER_WAKE_REASONS } from './ctx.js';
import { RETIRED_WAKE_REASONS } from '../../../../../src/subsystems/main-wake.js';
// P76-S2 G2：主循环当次回合的可信来源标记（付费能力闸用；只由宿主 supervisor 的可信 prompt 路径写）。
import { beginMainTurn, noteMainTurnInjected, clearMainTurnOrigin, originForWakeReason } from '../../../../../src/subsystems/main-turn-origin.js';

/** P74-R11：主循环专属节律心跳理由（不是主人/别人来找她）。 */
function isRhythmWakeReason(reason) {
  const r = String(reason ?? '');
  return r === 'rhythm-self' || r === 'rhythm-active';
}

export function mountMainControl(ctx) {
  const {
    runtime,
    sessions,
    wakeGate,
    state,
    readCurrentCharacter,
    characterPaths,
    pluginLog,
    bridgeStatus,
    startBridge,
    currentDshUrl,
    fleet,
    characterDirOf,
    ownerNameOf,
    inQuietHours,
    noteMainAwake,
    contextCharacterId,
    resolveCharacter,
    runAsMain,
    config,
    mainMemoryWindow,
    rememberMainMemoryWindow,
    mainCfg,
    mainKernel,
mainEnergyModeOf,
isLifeSleeping,
mainEnergyLineFor,
    resetPromptDay,
    activeCommands,
    handoffBlocksFor,
    flushCharacterCost,
    mainSessionId,
    blockedByLimits,
  } = ctx;

  async function hydratePromptState(chDir, characterId) {
    try {
      const state = readSubsystemState(chDir, characterId);
      runtime.main.promptDay = runtime.main.promptDay || String(state.mainPromptDay ?? '');
      runtime.main.promptCount = Math.max(runtime.main.promptCount, Number(state.mainPromptCount) || 0);
      runtime.main.lastMemoryRevision = Math.max(runtime.main.lastMemoryRevision, Number(state.lastMemoryRevision) || 0);
      if (!runtime.main.lastPromptAt && state.lastMainPromptAt) runtime.main.lastPromptAt = Number(state.lastMainPromptAt) || 0;
    } catch {}
  }

  /**
   * P76-fix（主人手机发消息叫不醒）：`mainWaitingSince` 只有在本轮真的还活着（turn.active）时才算
   * “有 HTTP wait 在等”。桥接重启/上一轮已 turn/end 后残留的 waitingSince 是死标记——若只往里写
   * mainWakeAt，没有轮询者来取，主循环永远不醒。发现死标记就清掉并记审计，让调用方改走 queue/steer 真投递。
   */
  /**
   * P76-G3：什么算“真正还有 HTTP wait 在等”。
   * - 新桥接：waitForMainEvent 在等待期间持续写 mainWaitHeartbeatAt/mainWaitPollMs/mainWaitPid；
   *   只要心跳新鲜（且属主进程仍活着），即使睡眠中本轮已收尾（turn.active=false）也算活跃等待。
   *   桥接崩溃/重启留下旧心跳或已死 pid → 立即/过期后视为死标记，不再把手机消息只写进无人取走的 mainWakeAt。
   * - 旧桥接/旧夹具没有心跳字段：保持 P76-fix 口径，只认本轮活跃回合（turn.active===true）。
   */
  function mainWaitIsLive(state, nowMs = Date.now()) {
    if ((Number(state?.mainWaitingSince) || 0) <= 0) return false;
    const heartbeatAt = Number(state?.mainWaitHeartbeatAt) || 0;
    if (heartbeatAt > 0) {
      const pollMs = Math.max(1, Number(state?.mainWaitPollMs) || 500);
      const ttlMs = Math.max(5000, Math.min(15000, pollMs * 6));
      if (heartbeatAt - nowMs > 1000 || nowMs - heartbeatAt > ttlMs) return false;
      const pid = Number(state?.mainWaitPid) || 0;
      if (pid > 0) {
        try { process.kill(pid, 0); } catch (error) { if (error?.code === 'ESRCH') return false; }
      }
      return true;
    }
    return runtime.main.turn.active === true;
  }

  function healStaleMainWait(chDir, characterId, seenState = null) {
    if (runtime.main.turn.active === true) return false;
    let st = seenState;
    if (!st) { try { st = readSubsystemState(chDir, characterId); } catch { st = null; } }
    const staleSince = Number(st?.mainWaitingSince) || 0;
    if (staleSince <= 0) return false;
    if (mainWaitIsLive(st)) return false;
    try {
      patchSubsystemState(chDir, characterId, (next) => {
        if (Number(next.mainWaitingSince) === staleSince) {
          next.mainWaitingSince = 0;
          next.mainWaitEventDriven = false;
          next.mainWaitHeartbeatAt = 0;
          next.mainWaitPollMs = 0;
          next.mainWaitPid = 0;
          next.mainWakeAt = 0;
          next.mainWakeReason = '';
          next.mainWakeDetail = '';
        }
        return next;
      });
      try { appendSubsystemAudit(chDir, { action: 'main-stale-wait-cleared', by: 'supervisor', since: staleSince }); } catch {}
      pluginLog(`[subsystems] 发现残留等待标记（无活跃回合，since=${staleSince}），已清理并按真实事件唤醒主循环`);
      return true;
    } catch { return false; }
  }

  function startMain(opts = {}) {
    const characterId = String(
      opts?.characterId || opts?.current?.character?.id || opts?.current?.id || '',
    ).trim();
    return runAsMain(characterId, () => startMainUnscoped(opts));
  }

  async function startMainUnscoped({ cfg, current, chDir, fresh = false }) {
    const character = current?.character ?? current;
    if (!character?.id) return;
    // P14-R7：已经在跑就绝不重复建会话；`starting` 只防并发，`running` 防二次进入。
    if (runtime.main.running || runtime.main.starting) return;
    if (Date.now() < runtime.main.nextStartAttemptAt) return;
    runtime.main.starting = true;
    runtime.main.error = '';
    // P62-R12：新会话不带旧的自选回合标记（崩溃/重启后别把主循环锁在白名单里）。
    try { clearSelfWorkActive(); } catch {}
    try {
      // 工具通道：主循环的 home_* 由桥接提供；桥接没跑就先拉起（不经过“保存”路径）。
      let bridgeRunning = false;
      try { bridgeRunning = (await bridgeStatus())?.running === true; } catch {}
      if (!bridgeRunning && typeof startBridge === 'function') {
        const started = await startBridge({ dshWebUrl: typeof currentDshUrl === 'function' ? currentDshUrl() : '' });
        bridgeRunning = started?.ok === true;
        if (!bridgeRunning) {
          runtime.main.error = `桥接启动失败：${started?.error ?? started?.message ?? '未知'}`;
          runtime.main.nextStartAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
          return;
        }
      }
      runtime.qq.bridgeRunning = bridgeRunning;

      const token = issuePrincipalToken(chDir, 'main');
      const baseSessionId = mainSessionId(character.id);
      // 优先继承上次记录的主会话（可能在项目工作区），而不是硬编码 base id；
      // base id 可能属于旧 C 盘工作区，DSH 会拒绝把它换到当前工作区。
      const saved = readSubsystemState(chDir, character.id);
      const savedMainSession = saved?.sessions?.main;
      const lastCharacter = String(saved?.sessions?.mainCharacter || '');
      // P41-fix1：工具面代际不一致 ⇒ 旧会话里的工具名可能已被改名，执行期白名单会全部拒绝
      // （现象：主循环每次醒来调 home_* 都回「不在白名单内」）。只在“确实有旧会话”时判脏，
      // 新角色没有会话时仍用 base id，避免改名惯性把会话 id 全加上时间后缀。
      const savedToolGen = Number(saved?.mainSessionToolGen) || 0;
      const toolGenStale = Boolean(savedMainSession) && savedToolGen !== TOOL_GENERATION;
      // P14-R2：只有“主人点换新会话”“换角色”或“工具面代际变化”才新建；关→开、插件重启照旧继承。
      const characterChanged = Boolean(lastCharacter) && lastCharacter !== character.id;
      const wantFresh = fresh === true || characterChanged || toolGenStale;
      let sessionId = wantFresh
        ? `${baseSessionId}-${Date.now().toString(36)}`
        : (savedMainSession || baseSessionId);
      // P52-R2：本地记过同一个 id 才算继承；已给过这个 id 首启才算 primed。
      const inherited = Boolean(savedMainSession) && savedMainSession === sessionId && !wantFresh;
      const primed = Boolean(savedMainSession) && String(saved?.mainBootstrapped ?? '') === sessionId;
      if (wantFresh) {
        try {
          const old = savedMainSession;
          if (old && old !== sessionId) {
            await sessions.cancel(old);
            try { await sessions.archive(old); } catch {}
            pluginLog(toolGenStale
              ? `[subsystems] 工具面代际变化（${savedToolGen}→${TOOL_GENERATION}），主循环旧会话已归档：${old}`
              : `[subsystems] 主循环旧会话已归档：${old}`);
          }
        } catch {}
      }
      let session = await sessions.ensureSession({
        sessionId,
        workspacePath: subsystemWorkspacePath(PROJECT_ROOT, 'main'),
        title: 'GENZAI-主循环',
        sessionTitle: formatSessionTitle(character.name, Date.now()),
        preset: 'genzai-main',
        inherited,
      });
      // 旧会话可能绑定在 C 盘工作区；不迁移它，改在当前项目新开一个继续。
      if (!session.ok && /belongs to .* not /i.test(String(session.error ?? ''))) {
        const retryId = `${baseSessionId}-${Date.now().toString(36)}`;
        pluginLog(`[subsystems] 主循环会话工作区不匹配，改用 ${retryId}`);
        sessionId = retryId;
        session = await sessions.ensureSession({
          sessionId,
          workspacePath: subsystemWorkspacePath(PROJECT_ROOT, 'main'),
          title: 'GENZAI-主循环',
          sessionTitle: formatSessionTitle(character.name, Date.now()),
          preset: 'genzai-main',
          inherited: false,
        });
      }
      if (!session.ok) {
        runtime.main.error = session.error || '主循环会话创建失败';
        runtime.main.nextStartAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
        pluginLog(`[subsystems] ${runtime.main.error}${session.hint ? `（${session.hint}）` : ''}`);
        return;
      }
      // P75-S4-R9：DSH rc.4 的 create 可能返回与请求不同的实际会话 id（新 id 被另铸时采用它）；
      // 之后一律以返回的 session.sessionId 为准（selectModel/prompt/状态/日志/审计）。
      {
        const activeSessionId = String(session.sessionId || sessionId);
        if (activeSessionId !== sessionId) {
          pluginLog(`[subsystems] 主循环会话以 DSH 实际返回 id 为准：${sessionId} -> ${activeSessionId}`);
          sessionId = activeSessionId;
        }
      }
      const mainModel = resolveSubsystemModel(cfg, 'main');
      if (sessions.selectModel && (mainModel.configured || mainModel.effort)) {
        try {
          const selected = await sessions.selectModel({
            sessionId, effort: mainModel.effort, provider: mainModel.provider, model: mainModel.model,
          });
          if (selected?.ok === false) pluginLog(`[subsystems] 主循环模型未应用：${selected.error || selected.code}`);
          runtime.main.effort = selected?.effort || mainModel.effort || '';
          runtime.main.model = selected?.model || mainModel.model || '';
        } catch (error) {
          pluginLog(`[subsystems] 主循环模型异常：${String(error?.message ?? error)}`);
        }
      }
      runtime.main.sessionId = sessionId;
      runtime.main.running = true;
      runtime.main.startedAt = runtime.main.startedAt || Date.now();
      runtime.main.turn = { active: false, startedAt: 0, endedAt: 0, turn: 0 };
      runtime.main.chDir = chDir;
      runtime.main.characterId = character.id;
      wakeGate.reset();
      await hydratePromptState(chDir, character.id);
      patchSubsystemState(chDir, character.id, (state) => {
        state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
        state.sessions.main = sessionId;
        state.sessions.mainCharacter = character.id;
        // P41-fix1：记下这个会话装配时的工具面代际；下次启动对不上就自动换新。
        state.mainSessionToolGen = TOOL_GENERATION;
        state.lastMainError = '';
        return state;
      });
      if (mainKernel().residentMain === true) {
        patchKernelState(chDir, character.id, (kernel) => ({
          ...kernel,
          phase: 'starting',
          turnStartedAt: 0,
          heartbeatAt: Date.now() + mainKernel().heartbeatMs,
          stopReason: '',
        }));
      }
      const boot = bootstrapDecision({
        created: session.created === true,
        revived: session.revived === true,
        inherited,
        primed,
        fresh: wantFresh,
        toolGenStale,
        characterChanged,
        sessionId,
        bootstrapped: saved?.mainBootstrapped,
        contextSeen: session.contextSeen,
      });
      if (isLifeSleeping(chDir)) {
        // P74-R7：睡眠中启动只恢复会话映射/runtime，不投 bootstrap/resume prompt（不产生模型回合）。
        // 会话/上下文保留；闹铃/主人唤醒由 life-service → wakeMain → deliverPendingWake 走同一会话。
        appendSubsystemAudit(chDir, { action: 'main-start-deferred-sleep', by: 'supervisor', sessionId, boot });
        runtime.main.needsStartupPrompt = true;
        return;
      }
      if (boot === 'bootstrap') {
        // P25 修正：交接块只在一个新会话的首条提示里出现一次。
        // lastHandoffAt 是“已消费”标记；旧 handoff.json 留给状态/UI，不再每次 bootstrap 重放。
        const handoff = wantFresh ? null : readHandoff(chDir);
        const handoffForPrompt = handoffNeedsInjection(handoff, saved?.lastHandoffAt) ? handoff : null;
        // P58-R3：首启带一次内心（焦点 3 + 置顶心念 2 + 情绪一行），追加在指针之后。
        const bootInner = ctx.fns.innerSummary(chDir, character.id, 'bootstrap');
        // P58-R5：首轮给本场景书单（书号+标题+什么时候用，≤7 本、≤400 字）。
        const bootSkills = ctx.fns.skillHintFor(chDir, 'main', sessionId, SKILL_HINT.firstLimit);
        // P62-R11：首启也带一行额度/峰谷/睡醒（可选；tick 那条是主路径）。
        const bootEnergy = await mainEnergyLineFor(chDir, character.id);
        // P76-S9：启动/首次投递时强刷一次能力卡（与 home_capability list 的 card 同源）；服务缺失时为空、不阻塞旧路径。
        const bootCapabilityCard = await ctx.capabilityCardFor?.({ fresh: true }) || '';
        const prompt = buildMainBootstrapPrompt({
          characterName: character.name ?? '',
          owner: ownerNameOf(cfg, chDir),
          characterId: character.id,
          token,
          config: cfg,
          characterDir: chDir,
          handoff: handoffForPrompt,
          innerBlock: bootInner.text,
          skillHintBlock: bootSkills.text,
          energyLine: bootEnergy,
          capabilityCard: bootCapabilityCard,
          daily: true,
          sessionId,
        });
        const delivered = await sessions.prompt(sessionId, prompt);
        if (!delivered.ok) {
          runtime.main.error = delivered.error || '主循环引导投递失败';
          runtime.main.running = false;
          runtime.main.needsStartupPrompt = true;
          runtime.main.nextStartAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
          pluginLog(`[subsystems] ${runtime.main.error}`);
          return;
        }
        runtime.main.lastPromptAt = Date.now();
        runtime.main.lastThinkAt = Date.now();
        runtime.main.lastTrigger = 'bootstrap';
        noteMainAwake(chDir, runtime.main.lastPromptAt);
        runtime.main.lastDeliveredAgeMs = 0;
        runtime.main.lastDeliveredMerged = 0;
        wakeGate.markDelivered({ at: runtime.main.lastPromptAt, reason: 'startup' });
        patchSubsystemState(chDir, character.id, (state) => {
          state.lastMainPromptAt = runtime.main.lastPromptAt;
          state.mainBootstrapped = sessionId;
          if (handoffForPrompt) state.lastHandoffAt = handoffForPrompt.at;
          return state;
        });
        ctx.fns.commitInnerInject(chDir, character.id, bootInner, 'bootstrap');
        ctx.fns.commitSkillHintsFor(chDir, character.id, bootSkills);
        appendSubsystemAudit(chDir, {
          action: 'main-bootstrap', by: 'supervisor', sessionId,
          variant: 'bootstrap', chars: prompt.length,
          ...(session.revived ? { revived: true } : {}),
          ...(session.adopted ? { adopted: true } : {}),
          ...(session.existence ? { existence: session.existence } : {}),
        });
        pluginLog(`[subsystems] 主循环已启动：${sessionId}（bootstrap ${prompt.length} 字${session.revived ? '，复活已有会话' : ''}${session.adopted ? '，采用宿主返回的新 id' : ''}）`);
      } else {
        if (mainKernel().residentMain === true) {
          // P45-R4：复用旧会话启动时先清旧 inbox，避免升级前积压的 tick 在重启后反灌。
          // DSH 的 cancel 是“取消当前回合、保留 inbox”，清队列必须走 state + updateQueue remove；
          // 只在这一条“复用旧会话”路径做一次，审计 main-inbox-cleared。
          // P52-R15：这两步都是启动辅助——任何失败只记录，绝不挡住下面的 resume。
          let cancelled;
          try {
            cancelled = await sessions.cancel(sessionId);
          } catch (error) {
            cancelled = { ok: false, code: 'SESSION_CANCEL', error: String(error?.message ?? error) };
          }
          if (!cancelled.ok) pluginLog(`[subsystems] 主循环旧回合取消跳过：${cancelled.error || cancelled.code}`);
          let inbox;
          try {
            inbox = await sessions.clearInbox(sessionId);
          } catch (error) {
            inbox = { ok: false, code: 'SESSION_INBOX_STATE', error: String(error?.message ?? error) };
          }
          appendSubsystemAudit(chDir, {
            action: inbox.ok ? 'main-inbox-cleared' : 'main-inbox-clear-failed',
            by: 'supervisor',
            sessionId,
            count: Number(inbox.cleared) || 0,
            pending: Number(inbox.pending) || 0,
            ...(inbox.ok ? {} : {
              code: inbox.code || '',
              error: inbox.error || '',
              ...(inbox.failed ? { failed: inbox.failed } : {}),
            }),
          });
          if (inbox.cleared > 0) pluginLog(`[subsystems] 主循环旧 inbox 已清 ${inbox.cleared} 条：${sessionId}`);
          if (!inbox.ok) pluginLog(`[subsystems] 主循环 inbox 未清（${inbox.code || 'SESSION_INBOX'}），继续 resume：${inbox.error || ''}`);
          // P45-R3：老会话重启 → 短续接 + 交接；不重发框架。
          // 开关打开/主人启动视为手动动作：重置一次恢复预算。
          const baseKernel = resetRecovery(normalizeKernelState(readSubsystemState(chDir, character.id).kernel), Date.now());
          const plan = planAutoResume(baseKernel, { now: Date.now(), maxRetries: 2 });
          const kernelState = plan.state;
          const resumeInner = ctx.fns.innerSummary(chDir, character.id, 'resume');
          // P58-R7：隔夜/久别的恢复给宽窗（recent ≤1500、总长 ≤3200），连着聊维持窄窗。
          const resumeWindow = mainMemoryWindow('resume', runtime.main.lastPromptAt);
          // P58-R16-fix1：resume 是「进程重启后的第一次醒」，这条路上也要给一次首轮书单
          //（原来只有 bootstrap/tick 有，重启后可能几小时都没 tick，等于看不到技巧）。
          const resumeSkills = skillHintDue(chDir, 'main')
            ? ctx.fns.skillHintFor(chDir, 'main', sessionId, SKILL_HINT.firstLimit)
            : null;
          const resumeEnergy = await mainEnergyLineFor(chDir, character.id);
          // P63-R10（F-C2）：恢复旧会话时，同一个会话开头已经给过这个交接 → 只补增量；新会话仍全套。
          const resumeHandoff = handoffBlocksFor(chDir, character.id, readHandoff(chDir), saved);
          const resumePrompt = buildMainResumePrompt({
            reason: 'resume',
            detail: '上一段停在这里；先看交接和台账，有活就继续，没活就 wait',
            characterName: character.name ?? '',
            owner: ownerNameOf(cfg, chDir),
            characterDir: chDir,
            token,
            config: cfg,
            commands: activeCommands(chDir),
            revision: readMemoryRevision(chDir).rev,
            previousRevision: runtime.main.lastMemoryRevision,
            mailboxUnread: mailboxUnreadCount(chDir, 'main'),
            heartbeatText: kernelState.heartbeatText,
            handoff: resumeHandoff.handoff,
            handoffIncremental: resumeHandoff.handoffIncremental,
            innerSummary: resumeInner.text,
            recentLimitChars: resumeWindow.limitChars,
            recentMaxRounds: resumeWindow.maxRounds,
            maxChars: resumeWindow.maxChars,
            skillHintBlock: resumeSkills?.text || '',
            energyLine: resumeEnergy,
            capabilityCard: await ctx.capabilityCardFor?.({ fresh: true }) || '',
            daily: true,
            sessionId,
            characterId: character.id,
          });
          const delivered = await sessions.prompt(sessionId, resumePrompt);
          if (!delivered.ok) {
            runtime.main.needsStartupPrompt = true;
            runtime.main.error = delivered.error || '主循环恢复提示投递失败';
            runtime.main.nextStartAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
            return;
          }
          // P52-R15：resume 投递成功 = 主循环醒了一次。把 R15 真机里一直没回写的
          // lastMainPromptAt/mainPromptDay/mainPromptCount/mainWaitingSince 和 kernel
          // phase=resuming 一并归位；inbox 清失败也照常归位（失败事实已在上面的审计里）。
          const at = Date.now();
          runtime.main.lastPromptAt = at;
          runtime.main.lastTrigger = 'resume';
          resetPromptDay(at);
          runtime.main.promptCount += 1;
          rememberMainMemoryWindow(resumeWindow, at);
          noteMainAwake(chDir, at);
          wakeGate.markDelivered({ at, reason: 'resume' });
          const heartbeatMs = mainKernel().heartbeatMs;
          patchKernelState(chDir, character.id, () => ({
            ...plan.state,
            phase: 'waiting',
            heartbeatAt: at + heartbeatMs,
          }));
          patchSubsystemState(chDir, character.id, (state) => {
            state.lastMainPromptAt = at;
            state.mainPromptDay = runtime.main.promptDay;
            state.mainPromptCount = runtime.main.promptCount;
            state.lastMainTrigger = 'resume';
            state.mainWaitingSince = 0;
            // P65-R18-fix43：新会话/重启后的第一次 wait 先拒绝一次，提醒她读交接/未读/命令。
            state.mainBootstrapPending = true;
            return state;
          });
          ctx.fns.commitInnerInject(chDir, character.id, resumeInner, resumeInner.mode);
          if (resumeSkills?.items?.length) ctx.fns.commitSkillHintsFor(chDir, character.id, resumeSkills);
          appendSubsystemAudit(chDir, {
            action: 'main-resume', by: 'supervisor', reason: 'start-reuse', sessionId,
            variant: 'resume', chars: resumePrompt.length,
            ...(session.revived ? { revived: true } : {}),
            ...(session.reused && !session.revived ? { reused: true } : {}),
            ...(session.existence ? { existence: session.existence } : {}),
          });
          // revived 只在 DSH 证实旧会话存在/复活时说“复活”；未知按复用用中性说法，不再拿 inherited 冒充证据。
          const reuseNote = session.revived ? '，复活已有会话' : (session.reused ? '，沿用已有会话' : '');
          pluginLog(`[subsystems] 主循环会话已就绪（短续接 ${resumePrompt.length} 字${reuseNote}）：${sessionId}`);
        } else {
          runtime.main.needsStartupPrompt = true;
          pluginLog(`[subsystems] 主循环会话已就绪（沿用上次引导）：${sessionId}`);
        }
      }
    } catch (error) {
      runtime.main.error = String(error?.message ?? error);
      runtime.main.nextStartAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
      pluginLog(`[subsystems] 主循环启动异常：${runtime.main.error}`);
    } finally {
      runtime.main.starting = false;
    }
  }

  function stopMain(reason = 'switch-off', characterId = '') {
    return runAsMain(characterId, () => stopMainUnscoped(reason));
  }

  function stopMainUnscoped(reason = 'switch-off') {
    if (!runtime.main.running && !runtime.main.sessionId) return;
    // P62-R12：会话停了，自选回合标记一起清（下次醒来不背旧白名单）。
    try { clearSelfWorkActive(); } catch {}
    runtime.main.running = false;
    runtime.main.lastTrigger = '';
    runtime.main.turn.active = false;
    runtime.main.delivering = false;
    // P61-R10：停 = 允许 sleeping；离线计时一起清，重开后从新会话起算。
    runtime.main.offlineSince = 0;
    runtime.main.offlineLastFireAt = 0;
    runtime.main.offlineFires = [];
    wakeGate.reset();
    try {
      const current = characterDirOf(readCurrentCharacter, characterPaths);
      if (current?.dir) {
        // 先给常驻 wait 一个唤醒，让阻塞的 HTTP 工具尽快退出。
        patchSubsystemState(current.dir, current.character.id, (state) => {
          state.mainWakeAt = Date.now();
          state.mainWaitingSince = 0;
          return state;
        });
        // P14-R7：abort 只结束当前回合，不删会话内容；关开关/交接也必须 abort，
        // 否则卡在 wait 里的旧回合会在下一次事件时醒过来，变成第二个主循环。
        void sessions.cancel(runtime.main.sessionId).catch(() => {});
        if (mainKernel().residentMain === true) {
          try {
            patchKernelState(current.dir, current.character.id, (kernel) => ({
              ...kernel, phase: 'sleeping', stopReason: String(reason || 'switch-off'), heartbeatAt: 0,
            }));
          } catch {}
        }
        appendSubsystemAudit(current.dir, { action: 'main-stop', by: 'supervisor', reason, aborted: true });
        try { clearMainTurnOrigin({ characterDir: current.dir }); } catch {}
      }
    } catch {}
    pluginLog(`[subsystems] 主循环已停（${reason}）`);
  }

  function deliverPendingWake(opts = {}, characterId = '') {
    return runAsMain(characterId, () => deliverPendingWakeUnscoped(opts));
  }

  async function deliverPendingWakeUnscoped({ force = false } = {}) {
    if (runtime.main.delivering) return { action: 'busy', delivered: false };
    if (!runtime.main.running || !runtime.main.sessionId) return { action: 'idle', delivered: false };
    if (!wakeGate.peek()) return { action: 'idle', delivered: false };
    // P58-R11：按上下文角色取目录（单角色时就是当前角色，行为不变）。
    const current = resolveCharacter();
    if (!current?.character?.id) return { action: 'idle', delivered: false };
    const chDir = current.dir;
    const characterId = current.character.id;
    // P74-R7：生命状态 sleeping 时任何事件/唤醒都不投递给主循环（唯一合法唤醒是闹铃/主人立刻唤醒：
    // life-service 先把 life 置 awake 再 wakeMain；R8 做全系统耐久队列）。这里不清 wakeGate（不丢），
    // 等醒来后按原路径投递；也不写 mainWakeAt/不 sessions.prompt/不 steer。
    if (isLifeSleeping(chDir)) {
      runtime.main.lastSkip = 'sleep';
      // P74-R8：内存 wakeGate 有 stale 过期 → 把待投递条目落到 state.mainWakeQueue（耐久、不丢）。
      let queued = false;
      let droppedRhythm = false;
      try {
        const pending = wakeGate.take();
        if (pending) {
          // P74-R11：节律心跳是“此刻的节律包”，过期/睡眠时不入耐久队列、不堆积，下次按新状态重算。
          if (isRhythmWakeReason(pending.reason)) {
            droppedRhythm = true;
          } else {
            patchSubsystemState(chDir, characterId, (state) => {
              state.mainWakeQueue = enqueueMainWake(state.mainWakeQueue, { reason: pending.reason || 'resume', detail: pending.detail || '', at: pending.at || Date.now(), source: 'wakeGate' }).queue;
              return state;
            });
            queued = true;
          }
        }
      } catch {}
      return { action: 'sleep-defer', delivered: false, reason: 'sleep', queued, ...(droppedRhythm ? { dropped: 'rhythm' } : {}) };
    }
    const main = mainCfg();
    wakeGate.configure({
      coalesceMs: main.wakeCoalesceMs,
      staleMs: Math.max(60000, Number(main.wakeCoalesceMs) * 3),
    });
    let waiting = false;
    let waitState = null;
    try { waitState = readSubsystemState(chDir, characterId); } catch {}
    waiting = mainWaitIsLive(waitState);
    if (!waiting) healStaleMainWait(chDir, characterId, waitState);
    const kernelCfg = mainKernel();
    const itemForKernel = wakeGate.peek();
    if (kernelCfg.residentMain === true) {
      if (waiting) {
        const item = wakeGate.take();
        runtime.main.lastTrigger = item?.reason || 'manual';
        runtime.main.wakeSkip = 'resident-poke';
        try {
          patchSubsystemState(chDir, characterId, (state) => {
            state.mainWakeAt = Date.now();
            // P74-R6：poke 必须带理由，wait 只对 owner-wake(manual)/alarm(plan)/rhythm(rhythm-*) 返回，其余只清水位。
            state.mainWakeReason = String(item?.reason || '');
            // P74-R11：节律 poke 的节律包随 state 带给 wait 帧（wait 返回后清掉）。
            state.mainWakeDetail = isRhythmWakeReason(item?.reason) ? String(item?.detail || '').slice(0, 700) : '';
            return state;
          });
          appendSubsystemAudit(chDir, {
            action: 'main-wake-poke', by: 'supervisor', reason: item?.reason || '',
            merged: item?.merged ?? 0, ageMs: 0,
          });
        } catch {}
        return { action: 'poke', delivered: false, reason: item?.reason || '', waiting: true };
      }
      if (runtime.main.turn.active && itemForKernel && isRhythmWakeReason(itemForKernel.reason)) {
        // P74-R11：回合正在跑时不需要再叫醒；节律心跳直接丢弃（不 steer），下次按节奏重算。
        wakeGate.take();
        return { action: 'drop', delivered: false, reason: 'rhythm-turn-active' };
      }
      if (runtime.main.turn.active && itemForKernel) {
        runtime.main.delivering = true;
        try {
          const text = `【事件】${itemForKernel.reason || 'manual'}｜${String(itemForKernel.detail || '').slice(0, 300) || '有新事件'}；先处理它，没活就 home_subsystem(wait)。`;
          try { noteMainTurnInjected({ characterDir: chDir, origin: originForWakeReason(itemForKernel.reason), reason: `wake:steer:${itemForKernel.reason || ''}` }); } catch {}
          const delivered = await sessions.prompt(runtime.main.sessionId, text, { mode: 'steer' });
          if (!delivered.ok) {
            runtime.main.error = delivered.error || '主循环 steer 投递失败';
            return { action: 'failed', delivered: false, error: runtime.main.error };
          }
          const at = Date.now();
          wakeGate.take();
          wakeGate.markDelivered({ at, reason: itemForKernel.reason });
          runtime.main.lastPromptAt = at;
          runtime.main.lastTrigger = itemForKernel.reason;
          runtime.main.wakeSkip = '';
          try {
            patchKernelState(chDir, characterId, (kernel) => ({ ...kernel, steers: kernel.steers + 1, lastProgressAt: at }));
            appendSubsystemAudit(chDir, {
              action: 'main-steer', by: 'supervisor', reason: itemForKernel.reason,
              acceptedAt: new Date(at).toISOString(), fallback: delivered.fallback === true,
            });
          } catch {}
          return { action: 'steer', delivered: true, reason: itemForKernel.reason };
        } finally {
          runtime.main.delivering = false;
        }
      }
      // 回合不在：短恢复（不是旧 tick prompt）；没事件就等下一拍。
      if (!runtime.main.turn.active) {
        if (!itemForKernel) return { action: 'idle', delivered: false };
        runtime.main.delivering = true;
        try {
          const reason = itemForKernel.reason || 'resume';
          let kernel = normalizeKernelState(readSubsystemState(chDir, characterId).kernel);
          // P61-R10：离线看门狗拉回「正常收尾却没回 wait」的和异常中断是两件事——
          // 前者不消耗恢复预算（planAutoResume 只留给 interrupted，D-001：到线才算异常），
          // 投一条最短的「回 wait」，不改 recoveryCount、不写 resuming。
          if (reason === 'offline-resume') {
            const offlineText = `【常驻】${String(itemForKernel.detail || '常驻等待断了，重新进入 home_subsystem(wait)').slice(0, 300)}`
              + '\n上一回合已经收尾；没别的事就立刻调用 home_subsystem(action="wait") 继续等，有活就做完再回 wait。';
            try { beginMainTurn({ characterDir: chDir, origin: originForWakeReason(reason), reason: `wake:${reason}` }); } catch {}
            const delivered = await sessions.prompt(runtime.main.sessionId, offlineText, { mode: 'queue' });
            if (!delivered.ok) {
              runtime.main.error = delivered.error || '主循环离线拉回提示投递失败';
              return { action: 'failed', delivered: false, error: runtime.main.error };
            }
            const at = Date.now();
            wakeGate.take();
            wakeGate.markDelivered({ at, reason });
            runtime.main.lastPromptAt = at;
            runtime.main.lastTrigger = reason;
            runtime.main.wakeSkip = '';
            try {
              patchKernelState(chDir, characterId, (currentKernel) => ({
                ...currentKernel, phase: 'waiting', turnStartedAt: 0, lastProgressAt: at,
              }));
              appendSubsystemAudit(chDir, {
                action: 'main-resume', by: 'supervisor', reason,
                acceptedAt: new Date(at).toISOString(), variant: 'offline', chars: offlineText.length,
              });
            } catch {}
            return { action: 'resume', delivered: true, reason, variant: 'offline' };
          }
          // P62-R12：自选任务用「tick 提示词 + 自选块」投递，不走 planAutoResume——
          // 它是主动排的活，不是异常恢复，不该消耗恢复预算（也不该被恢复预算弹回 exhausted）。
          if (reason === 'self') {
            if (!markSelfWorkActive({
              sessionId: runtime.main.sessionId, characterId, now: Date.now(), reason: 'self',
              taskId: (() => { try { return String(readSelfWork(chDir, { characterId }).window?.activeTaskId || ''); } catch { return ''; } })(),
            })) {
              wakeGate.take();
              appendSubsystemAudit(chDir, { action: 'self-work-gate-error', by: 'supervisor', phase: 'resident-deliver' });
              return { action: 'drop', delivered: false, reason: 'self-work-gate' };
            }
            const selfToken = issuePrincipalToken(chDir, 'main');
            const selfRevision = readMemoryRevision(chDir).rev;
            const selfCommands = activeCommands(chDir);
            const selfCfg = config();
            const selfInner = ctx.fns.innerSummary(chDir, characterId, 'tick');
            const selfSkills = ctx.fns.skillHintTriggerFor(chDir, 'main', runtime.main.sessionId, SKILL_HINT.triggerLimit);
            const selfMemWindow = mainMemoryWindow('tick', runtime.main.lastPromptAt);
            const selfEnergy = await mainEnergyLineFor(chDir, characterId);
            const selfPrompt = buildMainTickPrompt({
              reason: 'self',
              detail: itemForKernel.detail,
              characterName: current.character.name ?? '',
              owner: ownerNameOf(selfCfg, chDir),
              token: selfToken,
              config: selfCfg,
              characterDir: chDir,
              commands: selfCommands,
              revision: selfRevision,
              previousRevision: runtime.main.lastMemoryRevision,
              innerSummary: selfInner.text,
              skillHintBlock: selfSkills?.text || '',
              recentLimitChars: selfMemWindow.limitChars,
              recentMaxRounds: selfMemWindow.maxRounds,
              maxChars: selfMemWindow.maxChars,
              energyLine: selfEnergy,
              capabilityCard: await ctx.capabilityCardFor?.() || '',
              selfWorkBlock: ctx.fns.currentSelfWorkBlock(chDir, characterId),
              now: Date.now(),
              daily: true,
              sessionId: runtime.main.sessionId,
              characterId,
            });
            try { beginMainTurn({ characterDir: chDir, origin: 'spontaneous', reason: 'wake:self' }); } catch {}
            const selfDelivered = await sessions.prompt(runtime.main.sessionId, selfPrompt, { mode: 'queue' });
            if (!selfDelivered.ok) {
              runtime.main.error = selfDelivered.error || '自选任务提示投递失败';
              return { action: 'failed', delivered: false, error: runtime.main.error };
            }
            const selfAt = Date.now();
            wakeGate.take();
            wakeGate.markDelivered({ at: selfAt, reason: 'self' });
            ctx.fns.commitInnerInject(chDir, characterId, selfInner, selfInner.mode);
            ctx.fns.commitSkillHintsFor(chDir, characterId, selfSkills);
            resetPromptDay(selfAt);
            runtime.main.lastPromptAt = selfAt;
            runtime.main.lastThinkAt = selfAt;
            runtime.main.lastTrigger = 'self';
            runtime.main.lastMemoryRevision = selfRevision;
            rememberMainMemoryWindow(selfMemWindow, selfAt);
            noteMainAwake(chDir, selfAt);
            runtime.main.wakeSkip = '';
            try {
              patchKernelState(chDir, characterId, (currentKernel) => ({
                ...currentKernel, phase: 'waiting', turnStartedAt: 0, lastProgressAt: selfAt,
              }));
              appendSubsystemAudit(chDir, {
                action: 'main-resume', by: 'supervisor', reason: 'self',
                acceptedAt: new Date(selfAt).toISOString(), variant: 'self-work', chars: selfPrompt.length,
              });
            } catch {}
            return { action: 'resume', delivered: true, reason: 'self', variant: 'self-work' };
          }
          // P74-R11：主循环专属节律心跳（自驱/有活）——不是异常恢复、不消耗恢复预算；把 ≤600 字节律包
          // 旁路追加进 tick 版提示词（不抢 console-inbox、不冒充主人/工作事件），同一会话继续。
          if (isRhythmWakeReason(reason)) {
            const rhythmAt = Date.now();
            const rhythmToken = issuePrincipalToken(chDir, 'main');
            const rhythmRevision = readMemoryRevision(chDir).rev;
            const rhythmCommands = activeCommands(chDir);
            const rhythmCfg = config();
            const rhythmInner = ctx.fns.innerSummary(chDir, characterId, 'tick');
            const rhythmSkills = ctx.fns.skillHintTriggerFor(chDir, 'main', runtime.main.sessionId, SKILL_HINT.triggerLimit);
            const rhythmMemWindow = mainMemoryWindow('tick', runtime.main.lastPromptAt);
            const rhythmEnergy = await mainEnergyLineFor(chDir, characterId);
            const rhythmPrompt = buildMainTickPrompt({
              reason,
              detail: reason === 'rhythm-active' ? '有活心跳：你留给自己的心跳，不是主人/别人来找你' : '自驱心跳：你留给自己的心跳，不是主人/别人来找你',
              characterName: current.character.name ?? '',
              owner: ownerNameOf(rhythmCfg, chDir),
              token: rhythmToken,
              config: rhythmCfg,
              characterDir: chDir,
              commands: rhythmCommands,
              revision: rhythmRevision,
              previousRevision: runtime.main.lastMemoryRevision,
              innerSummary: rhythmInner.text,
              skillHintBlock: rhythmSkills?.text || '',
              recentLimitChars: rhythmMemWindow.limitChars,
              recentMaxRounds: rhythmMemWindow.maxRounds,
              maxChars: rhythmMemWindow.maxChars,
              energyLine: rhythmEnergy,
              capabilityCard: await ctx.capabilityCardFor?.() || '',
              rhythmBlock: itemForKernel.detail || '',
              now: rhythmAt,
              daily: true,
              sessionId: runtime.main.sessionId,
              characterId,
            });
            try { beginMainTurn({ characterDir: chDir, origin: 'spontaneous', reason: 'wake:rhythm' }); } catch {}
            const rhythmDelivered = await sessions.prompt(runtime.main.sessionId, rhythmPrompt, { mode: 'queue' });
            if (!rhythmDelivered.ok) {
              runtime.main.error = rhythmDelivered.error || '节律心跳提示投递失败';
              return { action: 'failed', delivered: false, error: runtime.main.error };
            }
            wakeGate.take();
            wakeGate.markDelivered({ at: rhythmAt, reason });
            ctx.fns.commitInnerInject(chDir, characterId, rhythmInner, rhythmInner.mode);
            ctx.fns.commitSkillHintsFor(chDir, characterId, rhythmSkills);
            resetPromptDay(rhythmAt);
            runtime.main.lastPromptAt = rhythmAt;
            runtime.main.lastThinkAt = rhythmAt;
            runtime.main.lastTrigger = reason;
            runtime.main.lastMemoryRevision = rhythmRevision;
            rememberMainMemoryWindow(rhythmMemWindow, rhythmAt);
            noteMainAwake(chDir, rhythmAt);
            runtime.main.wakeSkip = '';
            try {
              patchKernelState(chDir, characterId, (currentKernel) => ({
                ...currentKernel, phase: 'waiting', turnStartedAt: 0, lastProgressAt: rhythmAt,
              }));
              appendSubsystemAudit(chDir, {
                action: 'main-resume', by: 'supervisor', reason,
                acceptedAt: new Date(rhythmAt).toISOString(), variant: 'rhythm', chars: rhythmPrompt.length,
              });
            } catch {}
            return { action: 'resume', delivered: true, reason, variant: 'rhythm' };
          }
          // 主人/事件手动唤醒（非自动 resume/tick/watchdog）重置一次恢复预算。
          if (!['resume', 'tick', 'watchdog'].includes(reason)) kernel = resetRecovery(kernel, Date.now());
          const plan = planAutoResume(kernel, { now: Date.now(), maxRetries: 2 });
          if (plan.action === 'exhausted') {
            wakeGate.take();
            if (kernel.lastError !== 'recovery exhausted') {
              ctx.fns.markRecoveryExhausted(chDir, characterId, plan, Date.now());
            }
            return { action: 'exhausted', delivered: false, reason };
          }
          const resumeEnergy = await mainEnergyLineFor(chDir, characterId);
          const { prompt, inner, memWindow } = await ctx.fns.kernelResumePromptFor(chDir, current.character, activeCommands(chDir), plan.state,
            reason, itemForKernel.detail || '', resumeEnergy,
            reason === 'intent' ? ctx.fns.currentIntentBlock(chDir, characterId) : '');
          // P74-R7：闹铃/主人立刻唤醒走同一会话 prompt 时，首行明确来源（不再靠旧 resume 文案）。
          const wakeReason = String(itemForKernel.reason || '');
          const wakeDetail = String(itemForKernel.detail || '').slice(0, 300);
          // plan 兼容旧规划提醒（detail 是计划正文，不加闹铃前缀）；life-service 的闹铃 detail 以【闹铃】开头。
          const wakeIsAlarm = wakeReason === 'plan' && (!wakeDetail || wakeDetail.startsWith('【闹铃'));
          const wakePrefix = wakeIsAlarm
            ? `${wakeDetail || '【闹铃醒来】你的闹铃到点了'}\n`
            : wakeReason === 'manual'
              ? `${wakeDetail ? (wakeDetail.startsWith('【') ? '' : '【主人立刻唤醒】') + wakeDetail : '【主人立刻唤醒】'}\n`
              : wakeDetail ? `【事件·${wakeReason || 'resume'}】${wakeDetail}\n` : '';
          const wakePrompt = wakePrefix ? `${wakePrefix}${prompt}` : prompt;
          try { beginMainTurn({ characterDir: chDir, origin: originForWakeReason(itemForKernel.reason), reason: `wake:${wakeReason || 'resume'}` }); } catch {}
          const delivered = await sessions.prompt(runtime.main.sessionId, wakePrompt, { mode: 'queue' });
          if (!delivered.ok) {
            runtime.main.error = delivered.error || '主循环恢复提示投递失败';
            return { action: 'failed', delivered: false, error: runtime.main.error };
          }
          const at = Date.now();
          wakeGate.take();
          wakeGate.markDelivered({ at, reason: itemForKernel.reason });
          ctx.fns.commitInnerInject(chDir, characterId, inner, inner.mode);
          runtime.main.lastPromptAt = at;
          runtime.main.lastTrigger = itemForKernel.reason;
          rememberMainMemoryWindow(memWindow, at);
          runtime.main.wakeSkip = '';
          try {
            patchKernelState(chDir, characterId, () => ({ ...plan.state, lastProgressAt: at }));
            appendSubsystemAudit(chDir, {
              action: 'main-resume', by: 'supervisor', reason: itemForKernel.reason,
              acceptedAt: new Date(at).toISOString(),
              variant: 'resume', chars: wakePrompt.length,
            });
          } catch {}
          return { action: 'resume', delivered: true, reason: itemForKernel.reason };
        } finally {
          runtime.main.delivering = false;
        }
      }
    }
    const blocked = await blockedByLimits();
    const decision = wakeGate.decide({ waiting, turnActive: runtime.main.turn.active, blocked, force });
    if (decision.action === 'idle') return { action: 'idle', delivered: false };
    if (decision.action === 'poke') {
      const item = wakeGate.take();
      runtime.main.lastTrigger = item?.reason || 'manual';
      runtime.main.wakeSkip = 'resident-poke';
      try {
        patchSubsystemState(chDir, characterId, (state) => {
          state.mainWakeAt = Date.now();
          state.mainWakeReason = String(item?.reason || '');
          // P74-R11：节律 poke 的节律包随 state 带给 wait 帧（wait 返回后清掉）。
          state.mainWakeDetail = isRhythmWakeReason(item?.reason) ? String(item?.detail || '').slice(0, 700) : '';
          return state;
        });
        appendSubsystemAudit(chDir, {
          action: 'main-wake-poke', by: 'supervisor', reason: item?.reason || '',
          merged: item?.merged ?? 0, ageMs: decision.ageMs ?? 0,
        });
      } catch {}
      return { action: 'poke', delivered: false, reason: item?.reason || '', waiting: true };
    }
    if (decision.action === 'drop') {
      const item = wakeGate.clear();
      runtime.main.lastSkip = decision.reason || 'drop';
      runtime.main.wakeDrop = decision.reason || 'drop';
      try {
        appendSubsystemAudit(chDir, {
          action: 'main-wake-drop', by: 'supervisor', reason: item?.reason || '',
          drop: decision.reason || '', ageMs: decision.ageMs ?? 0, merged: item?.merged ?? 0,
        });
      } catch {}
      return { action: 'drop', delivered: false, reason: decision.reason || '' };
    }
    if (decision.action === 'wait') {
      runtime.main.wakeSkip = decision.reason || 'wait';
      return { action: 'wait', delivered: false, retryInMs: decision.retryInMs || 0 };
    }
    const item = wakeGate.peek();
    if (!item) return { action: 'idle', delivered: false };
    const token = issuePrincipalToken(chDir, 'main');
    const revision = readMemoryRevision(chDir).rev;
    const commands = activeCommands(chDir);
    const cfg = config();
    runtime.main.delivering = true;
    try {
      // P58-R3：内心按变化发——没变就是空串（状态行显示「（无变化）」），变了只给变化项（≤250）。
      const inner = ctx.fns.innerSummary(chDir, characterId, 'tick');
      // P58-R5：换场景/距上次本场景提示 ≥6 小时才补 ≤3 本；平时 tick 不重复书单。
      const tickSkills = ctx.fns.skillHintTriggerFor(chDir, 'main', runtime.main.sessionId, SKILL_HINT.triggerLimit);
      // P58-R7：距上次提示 ≥2 小时（含隔夜）→ 宽窗，连着聊 → 窄窗。
      const memWindow = mainMemoryWindow('tick', runtime.main.lastPromptAt);
      // P62-R11：醒来第一行给额度/峰谷/睡醒（与 home_token 同源；读不到就写「额度未知」）。
      const energyLine = await mainEnergyLineFor(chDir, characterId);
      // P62-R12：自选任务回合——先确保「进行中」标记在盘上（写不上就不投，宁可不做这件事），
      // 再把自选说明当旁路块塞进 tick 提示词（不新增提示词段/不动 registry）。
      const isSelfWork = item.reason === 'self';
      let selfWorkBlock = '';
      if (isSelfWork) {
        let taskId = '';
        try { taskId = String(readSelfWork(chDir, { characterId }).window?.activeTaskId || ''); } catch {}
        if (!markSelfWorkActive({ sessionId: runtime.main.sessionId, characterId, taskId, now: Date.now(), reason: 'self' })) {
          appendSubsystemAudit(chDir, { action: 'self-work-gate-error', by: 'supervisor', phase: 'deliver' });
          wakeGate.take();
          return { action: 'drop', delivered: false, reason: 'self-work-gate' };
        }
        selfWorkBlock = ctx.fns.currentSelfWorkBlock(chDir, characterId);
      }
      // P63-R5：自主意图回合——同样先确保硬闸标记在盘上，再把 ≤300 字的提示块旁路塞进 tick。
      let intentBlock = '';
      if (item.reason === 'intent') {
        if (!markIntentActive({ sessionId: runtime.main.sessionId, characterId, now: Date.now(), reason: 'intent' })) {
          appendSubsystemAudit(chDir, { action: 'intent-gate-error', by: 'supervisor', phase: 'deliver' });
          wakeGate.take();
          return { action: 'drop', delivered: false, reason: 'intent-gate' };
        }
        intentBlock = ctx.fns.currentIntentBlock(chDir, characterId) || intentPromptBlock({ config: ctx.fns.intentCfg() });
      }
      const prompt = buildMainTickPrompt({
        reason: item.reason,
        detail: item.detail,
        characterName: current.character.name ?? '',
        owner: ownerNameOf(cfg, chDir),
        token,
        config: cfg,
        characterDir: chDir,
        commands,
        revision,
        previousRevision: runtime.main.lastMemoryRevision,
        innerSummary: inner.text,
        skillHintBlock: tickSkills?.text || '',
        recentLimitChars: memWindow.limitChars,
        recentMaxRounds: memWindow.maxRounds,
        maxChars: memWindow.maxChars,
        energyLine,
        capabilityCard: await ctx.capabilityCardFor?.() || '',
        selfWorkBlock,
        intentBlock,
        // P74-R11：只有节律心跳唤醒才带 ≤600 字节律包（其余唤醒为空，不膨胀提示词）。
        rhythmBlock: isRhythmWakeReason(item.reason) ? String(item.detail || '') : '',
        now: Date.now(),
        daily: true,
        sessionId: runtime.main.sessionId,
        characterId,
      });
      const delivered = await sessions.prompt(runtime.main.sessionId, prompt);
      if (!delivered.ok) {
        runtime.main.error = delivered.error || '主循环提示词投递失败';
        runtime.main.running = false;
        runtime.main.nextStartAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
        pluginLog(`[subsystems] 主循环醒来失败：${runtime.main.error}`);
        try { fleet?.noteTick?.(characterId, { at: Date.now(), error: runtime.main.error }); } catch {}
        return { action: 'failed', delivered: false, error: runtime.main.error };
      }
      const at = Date.now();
      wakeGate.take();
      wakeGate.markDelivered({ at, reason: item.reason });
      // 只有投递成功才推进指纹：失败的这次不会被吞掉，下一次醒来还会带上同样的变化。
      ctx.fns.commitInnerInject(chDir, characterId, inner, inner.mode);
      ctx.fns.commitSkillHintsFor(chDir, characterId, tickSkills);
      resetPromptDay(at);
      runtime.main.lastPromptAt = at;
      runtime.main.lastThinkAt = at;
      runtime.main.lastTrigger = item.reason;
      rememberMainMemoryWindow(memWindow, at);
      noteMainAwake(chDir, at);
      runtime.main.lastMemoryRevision = revision;
      runtime.main.promptCount += 1;
      runtime.main.lastSkip = '';
      runtime.main.lastDeliveredAgeMs = decision.ageMs ?? 0;
      runtime.main.lastDeliveredMerged = item.merged ?? 0;
      // P58-R11：名册里记一笔心跳（多角色卡显示各自上次醒来时间）。
      // P58-R13：这一次醒来的 token/花费按角色分账（增量累加，额度仍共用总额）。
      try { fleet?.noteTick?.(characterId, { at }); } catch {}
      try { flushCharacterCost(at); } catch {}
      try {
        patchSubsystemState(chDir, characterId, (state) => {
          state.mainPromptDay = runtime.main.promptDay;
          state.mainPromptCount = runtime.main.promptCount;
          state.lastMainPromptAt = at;
          state.lastMainTrigger = item.reason;
          state.lastMemoryRevision = revision;
          return state;
        });
        appendSubsystemAudit(chDir, {
          action: 'main-wake', by: 'supervisor', reason: item.reason, reasons: item.reasons,
          queuedAt: new Date(item.queuedAt).toISOString(), deliveredAt: new Date(at).toISOString(),
          ageMs: decision.ageMs ?? 0, merged: item.merged ?? 0,
        });
      } catch {}
      return { action: 'deliver', delivered: true, revision, reason: item.reason };
    } finally {
      runtime.main.delivering = false;
    }
  }

  async function deliverConsole(text, { block = '', parts = null, inboxId = '', characterId = '', origin = 'external' } = {}) {
    // P58-R13：手机端可以指定角色；在对应角色的 ALS 上下文里跑整段逻辑（不串台）。
    // P76-S2 G2：origin 是**受信任调用方**显式给的可信来源（主人控制台/手机主人私聊=owner；桌宠后台=system；手机群按 fromRole；缺省 external）。
    // 模型工具参数/消息正文无法设置它；这里只做白名单归一，未知值一律 external。
    const safeOrigin = ['owner', 'spontaneous', 'external', 'system'].includes(origin) ? origin : 'external';
    const requestedId = String(characterId ?? '').trim();
    if (requestedId && requestedId !== String(contextCharacterId())) {
      return runAsMain(requestedId, () => deliverConsole(text, { block, parts, inboxId, characterId: '', origin: safeOrigin }));
    }
    const content = String(block ?? '').trim() || String(text ?? '').trim();
    // parts 只在确实有内容块时生效；否则回退成字符串（P46 行为不变）。
    const promptContent = Array.isArray(parts) && parts.length ? parts : content;
    const chars = Array.from(content).length;
    const audit = (mode, extra = {}) => {
      try {
        const current = resolveCharacter();
        if (!current?.dir) return;
        appendSubsystemAudit(current.dir, {
          action: 'console-owner-send', by: 'owner', mode, chars, ...extra,
        });
      } catch {}
    };
    const current = resolveCharacter();
    if (!current?.character?.id) {
      return {
        ok: false, status: 409, code: 'CONSOLE_NO_CHARACTER',
        error: '还没有当前角色，控制台消息没地方送',
        hint: '先在「角色卡」页建一个角色',
      };
    }
    const chDir = current.dir;
    const targetCharacterId = String(current.character.id);
    if (!content) {
      return { ok: false, status: 400, code: 'CONSOLE_EMPTY', error: '正文为空', hint: '至少说一句话再发' };
    }
    // P63-R5：控制台说话 = 主人在场，记一次 lastOwnerAt（意图唤醒先不打扰）。
    runtime.main.lastOwnerAt = Date.now();
    if (runtime.main.starting === true && runtime.main.running !== true) {
      audit('starting', { ok: false });
      return {
        ok: false, status: 503, code: 'CONSOLE_STARTING',
        error: '主循环正在启动，稍等再发',
        hint: '一般几秒就好；不用重复点开关，消息没有重复发送',
      };
    }
    if (runtime.main.running !== true || !runtime.main.sessionId) {
      audit('off', { ok: false });
      return {
        ok: false, status: 409, code: 'CONSOLE_MAIN_OFF',
        error: '主循环关着，控制台消息发不出去',
        hint: '先到「开关」页把主循环打开，再发消息',
      };
    }
    const sessionId = runtime.main.sessionId;
    let state = null;
    try { state = readSubsystemState(chDir, targetCharacterId); } catch {}
    if (isLifeSleeping(chDir)) {
      // P74-R7：睡眠只入队（消息已由调用方写入 console-inbox），不 poke wait、不 steer、不 sessions.prompt。
      audit('sleep-defer', { ok: true, deferred: true });
      return { ok: true, mode: 'queued', deferred: true, sleep: true };
    }
    // P74-R11：主人在控制台说话是真实事件（给节律服务做冷却/合并窗；不触发任何唤醒以外的行为）。
    try { patchSubsystemState(chDir, targetCharacterId, (next) => { next.mainLastRealActivityAt = Date.now(); return next; }); } catch {}
    if (mainWaitIsLive(state)) {
      // wait 还阻塞着：消息将在 wait 返回时进入当前回合 —— 只降级不升级（owner 遇非 owner 降级；非 owner 不因主人插话升级）。
      try { noteMainTurnInjected({ characterDir: chDir, origin: safeOrigin, reason: 'console-wait' }); } catch {}
      // P56-R6a：wait 分支**不看 parts**（图片也不在这里投）——图片路径随收件箱条目走，
      // 由桥接 wait 取走后交给 MCP 读文件；这里只叫醒主循环。
      try {
        patchSubsystemState(chDir, targetCharacterId, (next) => { next.mainWakeAt = Date.now(); next.mainWakeReason = 'console'; return next; });
      } catch {}
      audit('wait', { ok: true });
      return { ok: true, mode: 'wait' };
    }
    if (Number(state?.mainWaitingSince) > 0) healStaleMainWait(chDir, targetCharacterId, state);
    const nowAt = () => { runtime.main.lastPromptAt = Date.now(); runtime.main.lastTrigger = 'console'; };
    // P53-R13-fix：主循环可能正卡在 home_subsystem(wait) 里，且 mainWaitingSince 因
    // 上一次 wait 的 fetch failed 被清掉；steer/queue 成功后也写一次 mainWakeAt，
    // 让还在轮询的 wait 立刻返回（消息本身已进会话/收件箱，不重复投递）。
    const wakeWaiting = () => {
      try {
        patchSubsystemState(chDir, targetCharacterId, (next) => { next.mainWakeAt = Date.now(); next.mainWakeReason = 'console'; return next; });
      } catch {}
    };
    let steerError = '';
    const turnWasActive = runtime.main.turn.active === true;
    if (runtime.main.turn.active === true) {
      try { noteMainTurnInjected({ characterDir: chDir, origin: safeOrigin, reason: 'console-steer' }); } catch {}
      const steered = await sessions.prompt(sessionId, promptContent, { mode: 'steer' });
      if (steered?.ok === true || steered?.fallback === true) {
        nowAt();
        wakeWaiting();
        audit('steer', { ok: true, ...(steered.fallback === true ? { fallback: true } : {}) });
        return { ok: true, mode: 'steer', ...(steered.fallback === true ? { fallback: true } : {}) };
      }
      steerError = String(steered?.error || steered?.code || '');
    }
    // 队列投递：回合已活跃（steer 失败回落 queue）→ 同一回合内注入，只降不升；回合不在 → 新回合，允许按本次来源重写标记。
    try {
      if (turnWasActive) noteMainTurnInjected({ characterDir: chDir, origin: safeOrigin, reason: 'console-queue-active' });
      else beginMainTurn({ characterDir: chDir, origin: safeOrigin, reason: 'console' });
    } catch {}
    const queued = await sessions.prompt(sessionId, promptContent, { mode: 'queue' });
    if (queued?.ok === true) {
      nowAt();
      wakeWaiting();
      audit('queue', { ok: true });
      return { ok: true, mode: queued.mode === 'steer' ? 'steer' : 'queue' };
    }
    let hasInbox = Boolean(String(inboxId ?? '').trim());
    if (!hasInbox) {
      try { hasInbox = peekConsoleMessages(chDir, { limit: 1 }).messages.length > 0; } catch {}
    }
    if (hasInbox) {
      try {
        patchSubsystemState(chDir, targetCharacterId, (next) => { next.mainWakeAt = Date.now(); next.mainWakeReason = 'console'; return next; });
      } catch {}
      audit('queued', { ok: true, deferred: true });
      return { ok: true, mode: 'queued', deferred: true };
    }
    audit('failed', { ok: false });
    const detail = queued?.error || steerError || '主循环没有接受这条消息';
    return {
      ok: false, status: 502, code: 'CONSOLE_SEND',
      error: `控制台消息没送进主循环：${String(detail).slice(0, 300)}`,
      hint: '消息不在收件箱；稍后重发一次。连续失败时看桥接/主循环是否卡住',
    };
  }

  function wakeMain(opts = {}) {
    return runAsMain(String(opts?.characterId ?? ''), () => wakeMainUnscoped(opts));
  }

  async function wakeMainUnscoped({ reason = 'manual', detail = '', bypassLimits = false } = {}) {
    if (!runtime.main.running || !runtime.main.sessionId) {
      return { ok: false, code: 'MAIN_NOT_RUNNING', error: '主循环没有在运行', fallback: true };
    }
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, code: 'MAIN_NO_CHARACTER', error: '还没有当前角色' };
    const now = Date.now();
    const rhythmReason = isRhythmWakeReason(reason);
    // P74-R11：旧定时/伪主动理由（tick/think/heartbeat/offline-resume）不再产生任何唤醒，也不入耐久队列。
    if (RETIRED_WAKE_REASONS.includes(String(reason ?? ''))) {
      runtime.main.lastSkip = 'retired-reason';
      return { ok: false, skipped: 'retired-reason', retired: true, fallback: false, reason };
    }
    // P74-R7：life.state=sleeping 是唯一睡眠门控（旧 mainEnergyMode 不再作门控）。
    // 睡眠中任何来源的 wakeMain 都不入槽/不投 prompt/不写 mainWakeAt；唯一合法唤醒由 life-service
    // 先把 life 置 awake（闹铃/主人立刻唤醒）再调用 wakeMain，所以能到这里的都是合法唤醒。
    if (isLifeSleeping(current)) {
      runtime.main.lastSkip = 'sleep';
      if (rhythmReason) {
        // P74-R11：节律心跳到点时已睡 → 直接跳过：不入 wakeGate、不写 mainWakeQueue、不投 prompt；下次按新状态重算。
        try { appendSubsystemAudit(current.dir, { action: 'main-wake-skip', by: 'supervisor', reason, skip: 'life-sleep-rhythm' }); } catch {}
        return { ok: false, skipped: 'sleep', fallback: true, mode: 'sleep', queued: false };
      }
      try {
        appendSubsystemAudit(current.dir, { action: 'main-wake-skip', by: 'supervisor', reason, skip: 'life-sleep' });
        // P74-R8：睡眠期间所有真实唤醒落耐久队列，醒来后按序重放；不丢。
        patchSubsystemState(current.dir, current.character.id, (state) => {
          state.mainWakeQueue = enqueueMainWake(state.mainWakeQueue, { reason, detail, at: Date.now(), source: 'wakeMain' }).queue;
          return state;
        });
      } catch {}
      return { ok: false, skipped: 'sleep', fallback: true, mode: 'sleep' };
    }
    // P63-R5：主人事件记一次 lastOwnerAt（意图唤醒靠它判断「主人刚说过话先不打扰」）。
    if (OWNER_WAKE_REASONS.includes(reason)) runtime.main.lastOwnerAt = now;
    if (rhythmReason) {
      // P74-R11：节律是 best-effort：已有待投递事件/另一条节律不合并、不抢 detail；回合正忙不 steer；
      // 都直接跳过，由下一次节律 tick 按新状态重算（不堆积旧节律包）。
      if (wakeGate.peek()) return { ok: true, delivered: false, queued: false, skipped: 'wake-pending', action: 'skip', reason };
      let waitingNow = false;
      try {
        waitingNow = mainWaitIsLive(readSubsystemState(current.dir, current.character.id));
      } catch {}
      if (!waitingNow && runtime.main.turn.active === true) {
        return { ok: true, delivered: false, queued: false, skipped: 'turn-active', action: 'skip', reason };
      }
    } else {
      // 真实事件/活动标记（给节律服务做冷却/合并窗；节律自己的唤醒不刷新它）。
      try {
        patchSubsystemState(current.dir, current.character.id, (state) => { state.mainLastRealActivityAt = now; return state; });
      } catch {}
    }
    runtime.main.lastTrigger = reason;
    const merged = wakeGate.enqueue({ reason, detail, at: now });
    const delivery = await deliverPendingWake({ force: reason === 'manual' });
    if (delivery.delivered === true) {
      return { ok: true, delivered: true, queued: false, reason, revision: delivery.revision };
    }
    if (rhythmReason) {
      if (delivery.action === 'poke') {
        return { ok: true, queued: false, delivered: false, waiting: true, action: 'poke', reason };
      }
      // 任何未真正投递（等待/冷却/被拦/异常）都不保留旧节律包：清掉自己这条，下次心跳按新状态生成。
      try { const pend = wakeGate.peek(); if (pend && isRhythmWakeReason(pend.reason)) wakeGate.take(); } catch {}
      return {
        ok: true, queued: false, delivered: false, reason, fallback: false,
        skipped: delivery.reason || delivery.action || 'not-delivered', action: delivery.action || 'drop',
      };
    }
    if (delivery.action === 'drop') {
      runtime.main.lastSkip = delivery.reason || 'drop';
      return { ok: false, skipped: delivery.reason || 'drop', fallback: delivery.reason === 'budget' ? false : true };
    }
    // 忙 / 常驻等待 / 冷却：对调用方算已受理，避免 QQ/计划闹钟重复回落。
    return {
      ok: true, queued: true, delivered: false, reason,
      waiting: delivery.action === 'poke', merged: merged?.merged ?? 0,
      action: delivery.action,
      retryInMs: delivery.retryInMs ?? 0,
    };
  }

  /** P74-R8：醒来后按入队顺序重放睡眠期间的耐久唤醒（一次取 1 条，忙/又睡则放回队首不丢不重）。 */
  function replayMainWakeQueue(characterId = '') {
    return runAsMain(characterId, () => replayMainWakeQueueUnscoped());
  }
  async function replayMainWakeQueueUnscoped() {
    if (!runtime.main.running || !runtime.main.sessionId) return { ok: false, skipped: 'not-running', delivered: 0 };
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character', delivered: 0 };
    if (isLifeSleeping(current)) return { ok: true, skipped: 'sleep', delivered: 0 };
    let delivered = 0;
    let attempted = 0;
    for (let i = 0; i < 8; i += 1) {
      if (runtime.main.turn.active || runtime.main.delivering) break;
      const st = readSubsystemState(current.dir, current.character.id);
      const q = normalizeMainWakeQueue(st?.mainWakeQueue);
      if (!q.items.length) break;
      const { batch, queue } = takeMainWakeBatch(q, { limit: 1, now: Date.now() });
      const item = batch[0];
      if (!item) break;
      patchSubsystemState(current.dir, current.character.id, (state) => { state.mainWakeQueue = queue; return state; });
      attempted += 1;
      // P74-R11：旧版本可能把节律心跳/已退役理由落进耐久队列——重放时直接跳过，不唤醒、不再放回。
      if (isRhythmWakeReason(item.reason) || RETIRED_WAKE_REASONS.includes(String(item.reason ?? ''))) continue;
      const res = await wakeMainUnscoped({ reason: item.reason, detail: item.detail });
      if (res?.delivered === true) { delivered += 1; continue; }
      // 排队/忙/又睡了：放回（保留原 at 会触发去重合并；用当前时间重新入队，不丢）。
      try {
        patchSubsystemState(current.dir, current.character.id, (state) => {
          state.mainWakeQueue = enqueueMainWake(state.mainWakeQueue, { reason: item.reason, detail: item.detail, at: Date.now(), source: 'replay-requeue' }).queue;
          return state;
        });
      } catch {}
      break;
    }
    return { ok: true, delivered, attempted };
  }

  /** P74-R8：sleep 成功后安全收束当前主循环回合（保留同一 sessionId/上下文，不产生额外模型回复）。 */
  function endMainTurnForSleep(characterId = '') {
    return runAsMain(characterId, async () => {
      if (!runtime.main.running || !runtime.main.sessionId) return { ok: false, skipped: 'not-running' };
      const current = resolveCharacter();
      if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
      const sessionId = runtime.main.sessionId;
      const wasActive = runtime.main.turn.active === true;
      try { await sessions.cancel(sessionId); } catch {}
      runtime.main.turn.active = false;
      runtime.main.turn.endedAt = Date.now();
      try { appendSubsystemAudit(current.dir, { action: 'main-sleep-turn-end', by: 'supervisor', sessionId, active: wasActive }); } catch {}
      return { ok: true, sessionId, cancelled: wasActive };
    });
  }

  ctx.fns.replayMainWakeQueue = replayMainWakeQueue;
  ctx.fns.endMainTurnForSleep = endMainTurnForSleep;
  ctx.fns.hydratePromptState = hydratePromptState;
  ctx.fns.startMain = startMain;
  ctx.fns.stopMain = stopMain;
  ctx.fns.deliverPendingWake = deliverPendingWake;
  ctx.fns.deliverConsole = deliverConsole;
  ctx.fns.wakeMain = wakeMain;
}
