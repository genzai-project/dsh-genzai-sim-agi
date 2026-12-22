/**
 * @file lib/subsystems/supervisor/views.js
 * @role 只读视图与展示辅助：status/mainStatus/consoleState、可靠性/队列/审计尾巴、内心与技巧注入块。
 * @exports mountViews
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { subsystemsConfig } from '../../../../../src/subsystems/config.js';
import { SUBSYSTEM_CATALOG } from '../../../../../src/subsystems/catalog.js';
import { readSubsystemState, patchSubsystemState, readDesired, appendSubsystemAudit, subsystemsDir } from '../../../../../src/subsystems/state.js';
import { normalizeKernelState } from '../../../../../src/subsystems/kernel.js';
// P54-R2：卡住回合检测/恢复的纯判定（桥接侧也用它，保证「算不算卡住」只有一份口径）。
import { decideTurnStuck, WAIT_TIMEOUT_FALLBACK_MS } from '../../../../../src/subsystems/turn-watchdog.js';
// P54-R2：wait/唤醒指标（写点在桥接 wait 入口；宿主只读）。
import { waitStatsForDay } from '../../../../../src/subsystems/wait-stats.js';
// P62-R12：自选任务（她给自己排活）——排期/预算/汇报是纯逻辑；队列/日志走子系统目录；
// 「自选回合进行中」的跨进程标记给 genzai-tool-restrict 的 tools.guard 读（硬白名单）。
import { normalizeSelfWorkConfig, selfWorkStatusSummary } from '../../../../../src/subsystems/self-work.js';
import { readSelfWork } from '../../../../../src/subsystems/self-work-store.js';
// P63-R4/R5：自主意图（每天最多 1 件想做的小事；默认关）——到点判定/状态迁移/提示块是纯逻辑，
// 文档走 intent-store；「意图回合进行中」的跨进程标记给 genzai-tool-restrict 的 tools.guard 读。
import { normalizeIntentConfig, intentStatusSummary } from '../../../../../src/subsystems/intent.js';
import { readIntent } from '../../../../../src/subsystems/intent-store.js';
import { subsystemWorkspacePath } from '../../../../../src/subsystems/registry.js';
import { readCommands, updateCommand, reclaimThresholds, reclaimDecision } from '../../../../../src/subsystems/commands.js';
import { mailboxUnreadCount } from '../../../../../src/subsystems/mailbox.js';
// P58-R3：内心按变化发（焦点/置顶心念/情绪一行，指纹去重）。renderInnerTickBrief 留给工具/测试，主循环不再用。
import { buildInnerBlock } from '../../../../../src/inner-inject.js';
// P58-R5：技巧按场景书单注入（书号+标题+什么时候用；会话内去重 + 6 小时冷却）。
import { buildSkillHintBlock, commitSkillHints, skillHintDue, SKILL_HINT } from '../../../../../src/skill-hint.js';
import { subsystemModel } from '../../../../../src/subsystems/model-config.js';
import path from 'node:path';
import fs from 'node:fs';
import { PROJECT_ROOT, WORK_OPEN_STATES } from './ctx.js';

export function mountViews(ctx) {
  const {
    runtime,
    wakeGate,
    state,
    readCurrentCharacter,
    characterPaths,
    getSchedulerStatus,
    innerStateService,
    fleet,
    characterDirOf,
    switchesFor,
    inQuietHours,
    resolveCharacter,
    runAsMain,
    fleetSnapshot,
    config,
    mainCfg,
    mainKernel,
    resetPromptDay,
    activeCommands,
    queueOwnerTargets,
    heartbeatView,
    workConfig,
    workRootFor,
  } = ctx;

  function queueByOwnerView(target, { runningOwnerId = '', runningCommandId = '' } = {}) {
    const rows = [];
    for (const owner of queueOwnerTargets()) {
      const id = String(owner.character.id);
      const commands = activeCommands(owner.dir).filter((item) => {
        if (String(item?.target ?? '') !== target) return false;
        if (target === 'paint') return ['planned', 'running'].includes(String(item.state));
        return WORK_OPEN_STATES.includes(String(item.state));
      });
      const running = runningOwnerId === id && commands.some((item) => String(item.id) === String(runningCommandId)) ? 1 : 0;
      const queued = commands.filter((item) => !(running && String(item.id) === String(runningCommandId))).length;
      if (running || queued) {
        rows.push({
          characterId: id,
          name: String(owner.character.name ?? id),
          running,
          queued,
        });
      }
    }
    return rows;
  }

  function innerSummary(chDir, characterId, mode = 'tick') {
    try {
      const snapshot = innerStateService?.snapshot?.(characterId);
      const state = snapshot?.state;
      if (!state) return { text: '', sig: '', changed: false, mode, bootstrapped: false };
      let saved = null;
      try { saved = readSubsystemState(chDir, characterId); } catch {}
      const bootstrapped = Boolean(saved?.mainBootstrapped) && saved.mainBootstrapped === runtime.main.sessionId;
      const lastSig = String(saved?.innerInject?.sig ?? '');
      const requested = ['bootstrap', 'resume', 'tick'].includes(mode) ? mode : 'tick';
      // 老会话还没 bootstrap 过（比如升级后直接续接）→ 先给一次完整块；否则按调用方要的模式。
      const effective = bootstrapped ? requested : 'bootstrap';
      const block = buildInnerBlock({ state, mode: effective, lastSig, now: Date.now() });
      return { ...block, mode: effective, bootstrapped };
    } catch {
      return { text: '', sig: '', changed: false, mode, bootstrapped: false };
    }
  }

  function commitInnerInject(chDir, characterId, block, mode = 'tick') {
    if (!block || typeof block !== 'object' || !block.sig) return;
    try {
      const at = new Date().toISOString();
      patchSubsystemState(chDir, characterId, (state) => {
        const prevFocus = state.innerInject && typeof state.innerInject === 'object' ? state.innerInject.focusAt : null;
        state.innerInject = {
          sig: block.sig,
          at,
          mode,
          focusAt: mode === 'bootstrap' ? { date: at.slice(0, 10), at } : (prevFocus ?? null),
        };
        return state;
      });
    } catch {}
  }

  function skillHintFor(chDir, scene, sessionKey, limit = SKILL_HINT.firstLimit) {
    try {
      return buildSkillHintBlock({ characterDir: chDir, scene, sessionKey, limit, now: Date.now() });
    } catch {
      return { items: [], text: '', chars: 0, scene, sessionKey: String(sessionKey ?? ''), now: Date.now() };
    }
  }

  function skillHintTriggerFor(chDir, scene, sessionKey, limit = SKILL_HINT.triggerLimit) {
    try {
      if (!skillHintDue(chDir, scene, { now: Date.now() })) return null;
      const block = skillHintFor(chDir, scene, sessionKey, limit);
      return block.text ? block : null;
    } catch {
      return null;
    }
  }

  function commitSkillHintsFor(chDir, characterId, block) {
    try { commitSkillHints(chDir, characterId, block); } catch {}
  }

  function auditTailLines(chDir, { maxLines = 200, maxBytes = 65536 } = {}) {
    if (!chDir) return [];
    try {
      const file = path.join(subsystemsDir(chDir), 'audit.jsonl');
      const stat = fs.statSync(file);
      if (!stat.size) return [];
      const start = Math.max(0, stat.size - maxBytes);
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        const lines = buf.toString('utf8').split('\n');
        if (start > 0) lines.shift();
        return lines.filter(Boolean).slice(-maxLines);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return [];
    }
  }

  function summarizeReliabilityEvent(entry = {}) {
    const action = String(entry.action ?? '');
    if (action === 'command-reclaimed') {
      const minutes = Math.round((Number(entry.idleMs) || 0) / 60000);
      return `${String(entry.commandId ?? '')} ${String(entry.target ?? '')} 空闲 ${minutes} 分钟`.trim();
    }
    if (action === 'turn-stuck') {
      const mode = String(entry.mode ?? '') === 'restart' ? '已重启' : '已安全提醒';
      return `回合卡住${mode}`;
    }
    if (action === 'turn-recover-request') return `手动恢复请求：${String(entry.mode ?? '')}`;
    if (action === 'main-handoff' || action === 'paint-handoff') {
      return `交接${entry.tokens ? ` ${Math.round(Number(entry.tokens) / 1000)}k tokens` : ''}`;
    }
    if (action === 'main-turn-abort') return '回合超时强制收尾';
    if (action === 'main-soft-nudge') return `单轮软提醒（${Number(entry.minutes) || 0} 分钟）`;
    return action || '事件';
  }

  function recentReliabilityEvents(chDir, { limit = 5 } = {}) {
    const wanted = new Set([
      'command-reclaimed', 'turn-stuck', 'turn-recover-request',
      'main-handoff', 'paint-handoff', 'main-turn-abort', 'main-soft-nudge',
    ]);
    const events = [];
    for (const line of auditTailLines(chDir)) {
      let entry = null;
      try { entry = JSON.parse(line); } catch { continue; }
      const action = String(entry?.action ?? '');
      if (!wanted.has(action)) continue;
      events.push({ at: String(entry.at ?? ''), kind: action, summary: summarizeReliabilityEvent(entry) });
    }
    return events.slice(-limit).reverse();
  }

  function reliabilitySnapshot(chDir, state, cfg) {
    const now = Date.now();
    const thresholds = reclaimThresholds(cfg);
    let allItems = [];
    if (chDir) {
      try { allItems = readCommands(chDir).items ?? []; } catch { allItems = []; }
    }
    const running = allItems.filter((item) => item.state === 'running');
    let reclaimable = 0;
    for (const item of running) {
      try {
        if (reclaimDecision(item, { now, thresholds }).reclaimable) reclaimable += 1;
      } catch {}
    }
    const reclaimed24h = allItems.filter((item) => {
      const at = Date.parse(String(item?.reclaimedAt ?? ''));
      return Number.isFinite(at) && now - at <= 24 * 3600_000;
    }).length;
    const waitingSince = Number(state?.mainWaitingSince) || 0;
    const kernelState = normalizeKernelState(state?.kernel);
const stuck = decideTurnStuck({
  turnActive: runtime.main.turn.active === true,
  waiting: waitingSince > 0,
  waitingSince,
  waitTimeoutMs: Number(state?.mainWaitTimeoutMs) || WAIT_TIMEOUT_FALLBACK_MS,
  waitEventDriven: state?.mainWaitEventDriven === true,
  lastProgressAt: kernelState.lastProgressAt,
      turnStartedAt: runtime.main.turn.startedAt,
      kernelTurnStartedAt: kernelState.turnStartedAt,
      stuckTurnMs: mainKernel().stuckTurnMs,
      now,
    });
    const waitStats = waitStatsForDay(state?.mainWaitStats, { now });
    return {
      commands: {
        running: running.length,
        reclaimable,
        reclaimed24h,
        enabled: thresholds.enabled === true,
        thresholdsMs: thresholds.targets,
      },
      turn: {
        active: runtime.main.turn.active === true,
        waiting: waitingSince > 0,
        phase: String(kernelState.phase || ''),
        sinceMs: waitingSince > 0 ? Math.max(0, now - waitingSince) : 0,
        lastProgressMs: stuck.idleMs,
        stuck: stuck.stuck === true,
        thresholdMs: stuck.thresholdMs,
        episodeAt: Number(kernelState.stuckEpisodeAt) || 0,
      },
      wait: {
        day: waitStats.day,
        calls: waitStats.calls,
        wakes: waitStats.wakes,
        timeouts: waitStats.timeouts,
        errors: waitStats.errors,
        manualWakes: waitStats.manualWakes,
        lastWakeSource: waitStats.lastWakeSource,
        lastWaitMs: waitStats.lastWaitMs,
      },
      recentEvents: recentReliabilityEvents(chDir),
    };
  }

  function mainStatus(characterId = '') {
    return runAsMain(characterId, () => {
      const target = resolveCharacter(characterId);
      const chDir = target?.dir ?? '';
      let state = null;
      try { state = chDir ? readSubsystemState(chDir, target?.character?.id ?? '') : null; } catch {}
      const main = mainCfg();
      resetPromptDay();
      const commands = chDir ? activeCommands(chDir) : [];
      // P63-R9：心跳基准/退避后/闲置时长一起给状态卡（只读；旧字段 heartbeatMs 保留=退避后；R11 起仅展示）。
      const heartbeat = heartbeatView(target?.character?.id ?? '', state);
      // P74-R11：主循环节律只读快照（配置摘要 + 上次状态心跳/自驱/有活/真实活动时间；不含正文/路径/令牌）。
      let rhythm = null;
      try { const snap = ctx.publicApi?.rhythmStatus?.(target?.character?.id ?? ''); if (snap?.ok === true) rhythm = { config: snap.config, state: snap.state, fileKnown: snap.fileKnown === true }; } catch {}
      return {
        running: runtime.main.running === true,
        online: runtime.main.running === true,
        waiting: Number(state?.mainWaitingSince) > 0,
        waitingSince: Number(state?.mainWaitingSince) || 0,
        lastEventAt: Number(state?.mainLastEventAt) || 0,
        starting: runtime.main.starting === true,
        sessionId: runtime.main.sessionId,
        error: runtime.main.error,
        startedAt: runtime.main.startedAt,
        lastPromptAt: runtime.main.lastPromptAt || state?.lastMainPromptAt || 0,
        lastTrigger: runtime.main.lastTrigger,
        // P58-R7：上次醒来用的最近记忆窗口（wide=隔夜/久别，narrow=连着聊）；给状态卡显示用。
        recentWindow: { ...runtime.main.recentWindow },
        promptCountToday: runtime.main.promptCount,
        dailyMax: main.dailyMax,
        dailyMaxIgnored: true,
        heartbeatMs: heartbeat.effectiveMs,
        heartbeatBaseMs: heartbeat.baseMs,
        heartbeatEffectiveMs: heartbeat.effectiveMs,
        heartbeatIdleMs: heartbeat.idleMs,
        heartbeatBackoffEnabled: heartbeat.enabled,
        heartbeatBackoffMaxMs: heartbeat.maxMs,
        heartbeatLastAt: Number(state?.mainLastHeartbeatAt) || 0,
        ...(rhythm ? { rhythm } : {}),
        quiet: inQuietHours(Date.now(), main),
        nextThinkAt: runtime.main.lastThinkAt ? runtime.main.lastThinkAt + main.thinkIntervalMs : 0,
        lastMemoryRevision: runtime.main.lastMemoryRevision,
        activeCommands: commands.length,
        lastSkip: runtime.main.lastSkip,
        // P14：上下文/回合/唤醒门控（只读，给开关页和诊断用）
        turnActive: runtime.main.turn.active === true,
        turnStartedAt: runtime.main.turn.startedAt || 0,
        contextTokens: runtime.main.contextTokens || 0,
        contextBudgetTokens: Number(main.contextBudgetTokens) || 300000,
        contextForceTokens: Math.max(
          Number(main.contextBudgetTokens) || 300000,
          Number(main.forceAtTokens) || 350000,
        ),
        contextUpdatedAt: runtime.main.contextUpdatedAt || 0,
        handoffDue: state?.mainHandoffDue ?? null,
        lastHandoffAt: state?.lastHandoffAt ?? '',
        bootstrapped: state?.mainBootstrapped === runtime.main.sessionId,
        pendingWake: wakeGate.snapshot().pending,
        lastWakeSkip: runtime.main.wakeSkip || '',
        lastWakeDrop: runtime.main.wakeDrop || '',
        lastDeliveredAgeMs: runtime.main.lastDeliveredAgeMs || 0,
        lastDeliveredMerged: runtime.main.lastDeliveredMerged || 0,
        preset: 'genzai-main',
        model: runtime.main.model || main.model || '',
        effort: runtime.main.effort || main.effort || '',
        workspace: target ? subsystemWorkspacePath(PROJECT_ROOT, 'main') : '',
        // P62-R12：自选任务只读摘要（开关/本窗口用量/下次到点/上次汇报）；默认关时 enabled=false。
        selfWork: (() => {
          try {
            const cfg = normalizeSelfWorkConfig(main.selfWork);
            const doc = chDir ? readSelfWork(chDir, { characterId: target?.character?.id ?? '' }) : null;
            return selfWorkStatusSummary(doc, cfg, Date.now());
          } catch {
            return null;
          }
        })(),
        // P63-R5：自主意图只读摘要（开关/今天想做什么/状态/播报）；默认关时 enabled=false、不读文件。
        intent: (() => {
          try {
            const cfg = normalizeIntentConfig(main.intent);
            if (cfg.enabled !== true || !chDir) return intentStatusSummary(null, cfg, Date.now());
            const doc = readIntent(chDir, { characterId: target?.character?.id ?? '' });
            return intentStatusSummary(doc, cfg, Date.now());
          } catch {
            return null;
          }
        })(),
      };
    });
  }

  function fleetView() {
    const snap = fleetSnapshot();
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    const currentId = String(current?.character?.id ?? '');
    const mains = [...runtime.mains.entries()].map(([id, state]) => ({
      id,
      running: state.running === true,
      sessionId: state.sessionId || '',
      lastPromptAt: Number(state.lastPromptAt) || 0,
      lastError: String(state.error || ''),
      contextTokens: Number(state.contextTokens) || 0,
      turnActive: state.turn.active === true,
    }));
    return {
      maxConcurrent: Math.max(1, Number(snap.maxConcurrent) || 1),
      foregroundId: String(snap.foregroundId || ''),
      enabledCount: (Array.isArray(snap.characters) ? snap.characters : []).filter((item) => item?.enabled === true).length,
      currentId,
      characters: (Array.isArray(snap.characters) ? snap.characters : []).map((item) => {
        const entry = mains.find((row) => row.id === item.id) || null;
        return {
          id: item.id,
          name: String(item.name ?? item.id),
          enabled: item.enabled === true,
          isForeground: String(snap.foregroundId || '') === item.id,
          heartbeatMs: Number(item.heartbeatMs) || 300000,
          lastTickAt: Number(item.lastTickAt) || 0,
          lastError: String(item.lastError || ''),
          cost: item.cost && typeof item.cost === 'object' ? item.cost : { cny: 0, tokens: 0 },
          running: entry ? entry.running : false,
          sessionId: entry ? entry.sessionId : '',
          contextTokens: entry ? entry.contextTokens : 0,
          turnActive: entry ? entry.turnActive : false,
        };
      }),
    };
  }

  function status() {
    const cfg = config();
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    const chDir = current?.dir ?? '';
    let desired = { targets: {} };
    let state = null;
    try { desired = chDir ? readDesired(chDir) : desired; } catch {}
    try { state = chDir ? readSubsystemState(chDir, current?.character?.id ?? '') : null; } catch {}
    let scheduler = { running: false };
    try { scheduler = getSchedulerStatus() ?? scheduler; } catch {}
    const switches = switchesFor(cfg);
    const main = mainCfg();
    const biliModel = subsystemModel(config(), 'bili');
    const qqModel = subsystemModel(config(), 'qq');
    const wechatModel = subsystemModel(config(), 'wechat');
    const paintModel = subsystemModel(config(), 'paint');
    const paintCfg = subsystemsConfig(config()).paint;
    resetPromptDay();
    const commands = chDir ? activeCommands(chDir) : [];
    // P54-R2：只读可靠性块（回收/卡住/wait 计数/最近事件）；数据都来自已有文件。
    const reliability = reliabilitySnapshot(chDir, state, cfg);
    return {
      ok: true,
      ready: Boolean(current?.character?.id),
      character: current ? { id: current.character.id, name: current.character.name ?? '' } : null,
      switches,
      // 开关页/以后的新子系统从这份目录渲染；未知 id 不会再被漏掉。
      catalog: SUBSYSTEM_CATALOG.map((item) => ({
        id: item.id,
        label: item.label,
        icon: item.icon,
        kind: item.kind,
        description: item.description,
        dependent: item.dependent === true,
      })),
      // P58-R11：主循环块按当前角色算（字段与改动前一致）；fleet 是多角色视图。
      main: mainStatus(current?.character?.id ?? ''),
      fleet: fleetView(),
      work: {
        armed: runtime.work.armed === true,
        running: runtime.work.running === true,
        sessionId: runtime.work.sessionId || state?.sessions?.work || '',
        taskId: runtime.work.taskId,
        error: runtime.work.error || '',
        startedAt: runtime.work.startedAt,
        phase: runtime.work.phase || (runtime.work.running ? 'execute' : 'idle'),
        effort: runtime.work.effort || '',
        model: runtime.work.model || '',
        budgetPaused: runtime.work.budgetPaused === true,
        root: workRootFor(workConfig()),
        retryCount: runtime.work.retryCount || 0,
        pending: runtime.work.budgetPaused
          ? '额度到顶：进行中的回合照常跑完，新的任务/阶段先不派'
          : runtime.work.running ? `执行中（${runtime.work.phase || 'execute'}）；完成后回写命令表` : (switches.work ? '常驻空闲；任务用 tasks/<代号>/' : '已关闭'),
        pendingCommands: chDir ? activeCommands(chDir).filter((item) => item.target === 'work').length : 0,
        // P58-R12：跨角色共用队列的归属分布（「队列 N（A 2 / B 1）」）。
        queueByOwner: queueByOwnerView('work', {
          runningOwnerId: runtime.work.running ? runtime.work.characterId : '',
          runningCommandId: runtime.work.running ? runtime.work.taskId : '',
        }),
        commands: chDir ? activeCommands(chDir).filter((item) => item.target === 'work').slice(0, 20).map((item) => ({
          id: item.id, state: item.state, goal: item.goal, risk: item.risk, plan: item.plan, updatedAt: item.updatedAt,
        })) : [],
      },
      bili: {
        enabled: switches.bili,
        running: runtime.bili.running === true || scheduler.running === true,
        error: runtime.bili.error || scheduler.error || scheduler.lastError || '',
        lastStartAt: runtime.bili.lastStartAt,
        pendingCommands: chDir ? activeCommands(chDir).filter((item) => item.target === 'bili').length : 0,
        sessionId: state?.sessions?.bili ?? scheduler.sessionId ?? '',
        model: biliModel.configured ? `${biliModel.provider}/${biliModel.model}` : '',
        effort: biliModel.effort,
        pending: switches.bili
          ? (runtime.bili.running || scheduler.running ? 'R6 已接调度；命令表里的 B站 任务会注入唤醒' : '开关已开，等登录/调度启动')
          : '已关闭；R6 开关关时会停调度',
        dispatchError: runtime.bili.dispatchError || '',
      },
      paint: {
        enabled: switches.paint,
        armed: runtime.paint.armed === true,
        running: runtime.paint.running === true,
        sessionId: runtime.paint.sessionId || state?.sessions?.paint || '',
        currentCommandId: runtime.paint.currentCommandId || '',
        error: runtime.paint.error || '',
        startedAt: runtime.paint.startedAt || 0,
        lastPromptAt: runtime.paint.lastPromptAt || 0,
        contextTokens: runtime.paint.contextTokens || 0,
        contextUpdatedAt: runtime.paint.contextUpdatedAt || 0,
        contextBudgetTokens: Number(paintCfg.contextBudgetTokens) || 300000,
        contextForceTokens: Math.max(
          Number(paintCfg.contextBudgetTokens) || 300000,
          Number(paintCfg.forceAtTokens) || 350000,
        ),
        handoffEnabled: paintCfg.handoffEnabled !== false,
        handoffPending: Boolean(runtime.paint.pendingHandoff?.summary),
        budgetPaused: runtime.paint.budgetPaused === true,
        model: paintModel.configured ? `${paintModel.provider}/${paintModel.model}` : '',
        effort: paintModel.effort,
        pending: runtime.paint.budgetPaused
          ? '额度到顶：暂停派新单；正在生成的图会跑完'
          : runtime.paint.running ? '任务执行中；完成后回写命令表' : (switches.paint ? '常驻空闲；等主循环派单' : '已关闭'),
        pendingCommands: chDir ? activeCommands(chDir).filter((item) => item.target === 'paint').length : 0,
        // P58-R12：画画的归属分布（同一队列串行，队首决定用谁的人格与目录）。
        queueByOwner: queueByOwnerView('paint', {
          runningOwnerId: runtime.paint.running ? runtime.paint.characterId : '',
          runningCommandId: runtime.paint.running ? runtime.paint.currentCommandId : '',
        }),
        commands: chDir ? activeCommands(chDir).filter((item) => item.target === 'paint').slice(0, 20).map((item) => ({
          id: item.id, state: item.state, goal: item.goal, updatedAt: item.updatedAt,
        })) : [],
      },
      // P80-S9：第七面「游戏」（运行态来自 supervisor/game.js 的 ctx.runtime.game / f.gameStatus）。
      game: {
        enabled: switches.game === true,
        armed: switches.game === true,
        running: Boolean(runtime.game?.activeGame),
        activeGame: runtime.game?.activeGame || '',
        sessionId: runtime.game?.sessionId || state?.sessions?.game || '',
        startedAt: runtime.game?.startedAt || 0,
        mode: runtime.game?.mode || 'teammate',
        error: runtime.game?.lastError || '',
      },
      qq: {
        enabled: switches.qq,
        bridgeRunning: runtime.qq.bridgeRunning === true,
        model: qqModel.configured ? `${qqModel.provider}/${qqModel.model}` : '',
        effort: qqModel.effort,
        pending: 'R5 接入收发；当前桥接可独立运行',
        dispatchError: runtime.qq.dispatchError || '',
      },
      // P73-S5：第六面状态块（真实运行态在桥接 /api/wechat/overview；这里给总控/诊断可读的开关与派单状态）。
      wechat: {
        enabled: switches.wechat,
        bridgeRunning: runtime.wechat.bridgeRunning === true || runtime.qq.bridgeRunning === true,
        model: wechatModel.configured ? `${wechatModel.provider}/${wechatModel.model}` : '',
        effort: wechatModel.effort,
        pending: '运行态见桥接 GET /api/wechat/overview（由 S7 宿主服务代理到页面）',
        dispatchError: runtime.wechat.dispatchError || '',
      },
      desired: desired.targets ?? {},
      lastReconcileAt: runtime.lastReconcileAt,
      lastError: runtime.main.error || '',
      // P54-R2：只读可靠性（页面「可靠性卡」用；不含 result 正文/路径）。
      reliability,
      kernel: (() => {
        const ks = normalizeKernelState(state?.kernel);
        const kc = mainKernel();
        const open = ks.tasks.filter((item) => item.state === 'open' || item.state === 'waiting');
        return {
          residentMain: kc.residentMain === true,
          spinePrompt: kc.spinePrompt === true,
          spinePlatforms: kc.spinePlatforms,
          phase: ks.phase,
          heartbeatAt: ks.heartbeatAt,
          lastHeartbeatAt: ks.lastHeartbeatAt,
          heartbeatText: ks.heartbeatText,
          lastTurnEnd: ks.lastTurnEnd,
          recoveryCount: ks.recoveryCount,
          steers: ks.steers,
          tasksOpen: open.length,
          tasksOldestAt: open.length ? Math.min(...open.map((item) => item.createdAt || Date.now())) : 0,
          pendingEvents: (() => { try { return mailboxUnreadCount(chDir, 'main'); } catch { return 0; } })(),
        };
      })(),
    };
  }

  function consoleState(characterId = '') {
    return runAsMain(characterId, () => {
    const cfg = config();
    const current = resolveCharacter();
    const characterId = String(current?.character?.id ?? '');
    let state = null;
    if (current?.dir && characterId) {
      try { state = readSubsystemState(current.dir, characterId); } catch {}
    }
    const mainSwitch = subsystemsConfig(cfg).main;
    const kernel = normalizeKernelState(state?.kernel);
    // P46-fix2：turn/end completed 后 kernel 会写 waiting，但这时并没有真的阻塞在 wait；
    // 控制台状态字要区分“在 wait”与“已 idle”，否则会让人以为回合还挂着。
    const rawPhase = String(kernel.phase ?? '');
    const phase = rawPhase === 'waiting' && Number(state?.mainWaitingSince) <= 0 ? 'idle' : rawPhase;
    // P63-R5：控制台 1 秒轮询只要开关（默认关不读盘）；开着才多读一份小 JSON。
    let intentCfgNow = null;
    try { intentCfgNow = normalizeIntentConfig(mainSwitch?.intent); } catch { intentCfgNow = null; }
    const intentOn = intentCfgNow?.enabled === true;
    let intentNow = null;
    if (intentOn && current?.dir) {
      try { intentNow = intentStatusSummary(readIntent(current.dir, { characterId }), intentCfgNow, Date.now()); } catch {}
    }
    // P63-R9：1 秒轮询里只多算几个数（纯逻辑，不额外读盘）；旧字段 heartbeatMs = 退避后（R11 起仅展示）。
    const heartbeat = heartbeatView(characterId, state);
    // P74-R11：主循环节律只读快照（配置摘要 + 时间/计数）。
    let rhythm = null;
    try { const snap = ctx.publicApi?.rhythmStatus?.(characterId); if (snap?.ok === true) rhythm = { config: snap.config, state: snap.state }; } catch {}
    return {
      mainEnabled: String(mainSwitch?.mode ?? 'off') !== 'off',
      running: runtime.main.running === true,
      starting: runtime.main.starting === true,
      waiting: Number(state?.mainWaitingSince) > 0,
      turnActive: runtime.main.turn.active === true,
      sessionId: runtime.main.sessionId || String(state?.sessions?.main ?? ''),
      phase,
      lastError: String(runtime.main.error || state?.lastMainError || ''),
      contextTokens: Number(runtime.main.contextTokens) || Number(state?.mainContextTokens) || 0,
      heartbeatMs: heartbeat.effectiveMs,
      heartbeatBaseMs: heartbeat.baseMs,
      heartbeatEffectiveMs: heartbeat.effectiveMs,
      heartbeatIdleMs: heartbeat.idleMs,
      heartbeatBackoffEnabled: heartbeat.enabled,
      heartbeatBackoffMaxMs: heartbeat.maxMs,
      ...(rhythm ? { rhythm } : {}),
      intentEnabled: intentOn === true,
      ...(intentNow ? { intent: intentNow } : {}),
      character: current?.character
        ? { id: String(current.character.id), name: String(current.character.name ?? '') }
        : null,
    };
    });
  }

  function workCommands() {
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    if (!current?.dir) return [];
    return activeCommands(current.dir).filter((item) => item.target === 'work');
  }

  function recordSwitchApply({ switches = {}, changed = [], autoEnabled = [] } = {}) {
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    if (!current?.dir) return false;
    return appendSubsystemAudit(current.dir, {
      action: 'subsystems-apply',
      by: 'owner',
      switches,
      changed,
      autoEnabled,
    });
  }

  function ownerUpdateWorkCommand(id, state, note = '') {
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    if (!current?.dir) return { ok: false, status: 409, code: 'COMMAND_NO_CHARACTER', error: '还没有当前角色' };
    return updateCommand(current.dir, id, { state, note }, { by: 'owner', note });
  }

  ctx.fns.queueByOwnerView = queueByOwnerView;
  ctx.fns.innerSummary = innerSummary;
  ctx.fns.commitInnerInject = commitInnerInject;
  ctx.fns.skillHintFor = skillHintFor;
  ctx.fns.skillHintTriggerFor = skillHintTriggerFor;
  ctx.fns.commitSkillHintsFor = commitSkillHintsFor;
  ctx.fns.auditTailLines = auditTailLines;
  ctx.fns.summarizeReliabilityEvent = summarizeReliabilityEvent;
  ctx.fns.recentReliabilityEvents = recentReliabilityEvents;
  ctx.fns.reliabilitySnapshot = reliabilitySnapshot;
  ctx.fns.mainStatus = mainStatus;
  ctx.fns.fleetView = fleetView;
  ctx.fns.status = status;
  ctx.fns.consoleState = consoleState;
  ctx.fns.workCommands = workCommands;
  ctx.fns.recordSwitchApply = recordSwitchApply;
  ctx.fns.ownerUpdateWorkCommand = ownerUpdateWorkCommand;
}
