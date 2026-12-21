/**
 * @file lib/subsystems/supervisor/paint.js
 * @role 画画子系统：额度闸、代际会话退役、换段交接、派单、停止、跨角色队列对账。
 * @exports mountPaint
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { isLifeSleeping } from '../../../../../src/life-gate.js';
import { subsystemsConfig } from '../../../../../src/subsystems/config.js';
import { onDemandPlan, onDemandAuditFor } from '../../../../../src/subsystems/ondemand.js';
import { issuePrincipalToken } from '../../../../../src/subsystems/principal.js';
import { readSubsystemState, patchSubsystemState, readDesiredHandoff, appendSubsystemAudit, clearDesiredHandoff } from '../../../../../src/subsystems/state.js';
import { subsystemWorkspacePath, formatSessionTitle } from '../../../../../src/subsystems/registry.js';
// P59-R14：画画会话按角色一份（纯规则）；队列仍跨角色共用。
import { paintSessionId, PAINT_RETIRED_GENERATIONS } from '../../../../../src/subsystems/paint-session.js';
import { updateCommand, cancelCommand } from '../../../../../src/subsystems/commands.js';
// P58-R5：技巧按场景书单注入（书号+标题+什么时候用；会话内去重 + 6 小时冷却）。
import { SKILL_HINT } from '../../../../../src/skill-hint.js';
import { buildPaintTaskPrompt, buildPaintResumePrompt } from '../paint-runtime.js';
import { listPaintReferences } from '../../../../../src/paint-inbox.js';
// P43-R5：画画命令 payload v2（图片/视频/音乐；3D 仍拒收）。
import { normalizePaintCommand } from '../../../../../src/paint-media.js';
import { resolveSubsystemModel } from '../../../../../src/subsystems/model-config.js';
import { buildLiteHandoff, renderHandoffBlock } from '../../../../../src/subsystems/handoff.js';
import { appendContextHandoff } from '../../../../../src/context-handoffs.js';
import { PROJECT_ROOT, RETRY_AFTER_ERROR_MS } from './ctx.js';
// P74-S7 R20：画画面按角色 × 本地自然日一次完整手册。
import { dailyManualDue, markDailyManual, buildDailyManualHash, dailyPromptEnabled } from '../../../../../src/prompt-daily.js';

export function mountPaint(ctx) {
  const {
    runtime,
    sessions,
    state,
    pluginLog,
    tokenBudget,
    stateDir,
    ownerNameOf,
    config,
    queueOwnerTargets,
    paintCharacterAllowed,
  } = ctx;

  async function retirePaintOldSessions(characterId) {
    const slug = String(characterId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    for (const generation of PAINT_RETIRED_GENERATIONS) {
      const key = `${slug}:${generation}`;
      if (state.retiredPaintGens.has(key)) continue;
      state.retiredPaintGens.add(key);
      const old = `genzai-paint-${slug}-${generation}`;
      try { await sessions.archive(old); } catch {}
    }
  }

  async function paintBudgetGate() {
    try {
      if (typeof tokenBudget?.block !== 'function') return { blocked: false, message: '' };
      return await tokenBudget.block('paint');
    } catch {
      return { blocked: false, message: '' };
    }
  }

  function applyPaintBudget(gate) {
    if (gate?.blocked) {
      runtime.paint.budgetPaused = true;
      runtime.paint.error = `画画额度已到上限，暂停派新单（${gate.message || '见「用量与额度」页'}）`;
      return true;
    }
    if (runtime.paint.budgetPaused) {
      runtime.paint.budgetPaused = false;
      if (runtime.paint.error.startsWith('画画额度已到上限')) runtime.paint.error = '';
    }
    return false;
  }

  async function rolloverPaint(chDir, character, cfg, { summary = '', reason = 'requested', by = 'paint' } = {}) {
    if (runtime.paint.turnActive) return { ok: false, code: 'PAINT_TURN_ACTIVE', error: '画画回合还在跑，等结束再交接' };
    const stateNow = readSubsystemState(chDir, character.id);
    const old = runtime.paint.sessionId || String(stateNow?.sessions?.paint || '');
    const epoch = Date.now().toString(36);
    let sessionId = paintSessionId(character.id, epoch);
    if (old && old === sessionId) return { ok: false, code: 'PAINT_HANDOFF_SAME', error: '画画新会话 id 与旧会话相同' };
    const session = await sessions.ensureSession({
      sessionId,
      workspacePath: subsystemWorkspacePath(PROJECT_ROOT, 'paint'),
      title: 'GENZAI-画画',
      sessionTitle: formatSessionTitle(`${character.name ?? '角色'} · 画画`, Date.now()),
      preset: 'genzai-paint',
    });
    if (!session.ok) {
      runtime.paint.error = session.error || '画画交接时新会话创建失败';
      runtime.paint.nextAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
      return { ok: false, code: 'PAINT_HANDOFF_SESSION', error: runtime.paint.error };
    }
    // P75-S4-R9：以 DSH 实际返回的会话 id 为准（新 id 被另铸时采用 actualId）。
    sessionId = String(session.sessionId || sessionId);
    if (old && old !== sessionId) {
      try { await sessions.cancel(old); } catch {}
      try { await sessions.archive(old); } catch {}
    }
    const at = new Date().toISOString();
    runtime.paint.running = false;
    runtime.paint.currentCommandId = '';
    runtime.paint.prompted = '';
    runtime.paint.lastPromptAt = 0;
    runtime.paint.turnActive = false;
    runtime.paint.contextTokens = 0;
    runtime.paint.sessionId = sessionId;
    runtime.paint.pendingHandoff = {
      summary: String(summary || `画画上一段正常结束；下一步接下一张画单。`).slice(0, 1200),
      at,
      fromSession: old,
      by,
    };
    try {
      patchSubsystemState(chDir, character.id, (state) => {
        state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
        state.sessions.paint = sessionId;
        state.paintSessionEpoch = epoch;
        state.paintPrimedSession = '';
        return state;
      });
    } catch {}
    try {
      appendSubsystemAudit(chDir, {
        action: 'paint-handoff', by, reason, fromSession: old, sessionId, summaryChars: runtime.paint.pendingHandoff.summary.length,
      });
    } catch {}
    try {
      if (stateDir) appendContextHandoff(stateDir, { category: 'paint', sessionId: old, reason }, { source: 'plugin' });
    } catch {}
    pluginLog(`[subsystems] 画画已换段：${old || '（无旧会话）'} -> ${sessionId}（${reason}）`);
    return { ok: true, sessionId, handoff: runtime.paint.pendingHandoff };
  }

  async function startPaint(command, chDir, character, cfg) {
  // P74-R8：life=sleeping 时不新起画画任务/不派发（命令/队列保留，醒来后 reconcile 恢复）。
  if (isLifeSleeping(chDir)) return { ok: false, skipped: 'sleep', code: 'LIFE_SLEEPING' };
    const payload = command.payload && typeof command.payload === 'object' ? command.payload : {};
    const parsed = normalizePaintCommand(payload);
    if (!parsed.ok) {
      const message = parsed.error;
      try {
        if (command.state === 'planned') {
          cancelCommand(chDir, command.id, { by: 'system', note: message });
        } else {
          updateCommand(chDir, command.id, {
            state: 'failed', result: { ok: false, error: message },
          }, { by: 'system', note: 'paint unsupported kind' });
        }
      } catch {}
      runtime.paint.error = `${message}${parsed.hint ? `（${parsed.hint}）` : ''}`;
      runtime.paint.armed = true;
      pluginLog(`[subsystems] 画画拒单：${command.id} kind=${String(payload.kind ?? '')} media=${String(payload.media ?? payload.mediaType ?? '')}`);
      return { ok: false, error: message };
    }
    const paintCfg = subsystemsConfig(cfg).paint;
    const stateBefore = readSubsystemState(chDir, character.id);
    // P58-R12：队列串行，同一时刻只有一个归属者；换人时清掉上一段的上下文/交接计数。
    if (runtime.paint.characterId && runtime.paint.characterId !== String(character.id ?? '')) {
      runtime.paint.contextTokens = 0;
      runtime.paint.contextUpdatedAt = 0;
      runtime.paint.pendingHandoff = null;
      runtime.paint.lastNudgeAt = 0;
    }
    runtime.paint.characterId = String(character.id ?? '');
    runtime.paint.characterName = String(character.name ?? '');
    runtime.paint.chDir = chDir;
    const epoch = String(stateBefore.paintSessionEpoch || '');
    let sessionId = paintSessionId(character.id, epoch);
    const inherited = String(stateBefore?.sessions?.paint || '') === sessionId;
    const primed = String(stateBefore?.paintPrimedSession || '') === sessionId;
    const workspacePath = subsystemWorkspacePath(PROJECT_ROOT, 'paint');
    await retirePaintOldSessions(character.id);
    runtime.paint.running = true;
    runtime.paint.armed = true;
    runtime.paint.sessionId = sessionId;
    runtime.paint.currentCommandId = command.id;
    runtime.paint.error = '';
    runtime.paint.startedAt = Date.now();
    runtime.paint.prompted = '';
    const session = await sessions.ensureSession({
      sessionId,
      workspacePath,
      title: 'GENZAI-画画',
      sessionTitle: formatSessionTitle(`${character.name ?? '角色'} · 画画`, Date.now()),
      preset: 'genzai-paint',
      inherited,
    });
    if (!session.ok) {
      runtime.paint.error = session.error || '画画会话创建失败';
      runtime.paint.nextAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
      runtime.paint.running = false;
      return { ok: false, error: runtime.paint.error };
    }
    // P75-S4-R9：宿主 create 可能返回与请求不同的实际 id（新 id 被另铸）→ 之后一律以返回 id 为准。
    {
      const activeSessionId = String(session.sessionId || sessionId);
      if (activeSessionId !== sessionId) {
        pluginLog(`[subsystems] 画画会话以 DSH 实际返回 id 为准：${sessionId} -> ${activeSessionId}`);
        sessionId = activeSessionId;
        runtime.paint.sessionId = sessionId;
      }
    }
    if (sessions.selectModel) {
      try {
        const paintModel = resolveSubsystemModel(cfg, 'paint');
        const selected = await sessions.selectModel({
          sessionId,
          effort: paintModel.effort,
          provider: paintModel.provider,
          model: paintModel.model,
        });
        if (selected?.ok === false) pluginLog(`[subsystems] 画画模型未应用：${selected.error || selected.code}`);
      } catch (error) {
        pluginLog(`[subsystems] 画画模型异常：${String(error?.message ?? error)}`);
      }
    }
    const token = issuePrincipalToken(chDir, 'paint');
    let inboxText = '';
    try {
      const refs = listPaintReferences({ config: cfg, limit: 5 });
      inboxText = refs.length
        ? refs.map((item) => `${item.path}（${item.source || '参考图'}）`).join('\n')
        : '（还没有参考图；可让主人上传或 QQ 私聊发图说“存/参考/画这个”）';
    } catch {}
    const dailyEnabled = dailyPromptEnabled(cfg) && Boolean(chDir);
    const dailyGate = dailyEnabled
      ? dailyManualDue({ characterDir: chDir, surface: 'paint', now: Date.now(), config: cfg })
      : { enabled: false, due: false };
    const dailyManual = Boolean(dailyGate.enabled && dailyGate.due);
    const useResume = dailyEnabled
      ? !dailyManual
      : (primed && session.created !== true && session.contextSeen !== false);
    // P58-R5：画画只在首轮（bootstrap，不是短续接）给 ≤3 本书单。
    const paintSkills = useResume ? null : ctx.fns.skillHintFor(chDir, 'paint', sessionId, SKILL_HINT.triggerLimit);
    const prompt = useResume
      ? buildPaintResumePrompt({
        command,
        characterName: character.name ?? '（未命名角色）',
        owner: ownerNameOf(cfg, chDir),
        token,
        characterDir: chDir,
        config: cfg,
      })
      : buildPaintTaskPrompt({
        command,
        characterName: character.name ?? '（未命名角色）',
        owner: ownerNameOf(cfg, chDir),
        token,
        characterDir: chDir,
        config: cfg,
        inboxText,
        skillHintBlock: paintSkills?.text || '',
      });
    pluginLog(`[subsystems] 画画提示 variant=${useResume ? 'resume' : 'bootstrap'} chars=${prompt.length}`);
    // P39-R6：交接块 + 到线提醒（只提醒，不打断这单）。
    const pending = runtime.paint.pendingHandoff;
    const handoffBlock = pending?.summary
      ? renderHandoffBlock({ ...pending, by: 'paint' })
      : '';
    const nowPaint = Date.now();
    const budget = Math.max(20000, Number(paintCfg.contextBudgetTokens) || 300000);
    const tokensNow = Number(runtime.paint.contextTokens) || 0;
    const nudgeText = paintCfg.singleSession === false && paintCfg.handoffEnabled !== false && !handoffBlock && tokensNow >= budget
      && nowPaint - Number(runtime.paint.lastNudgeAt || 0) > 5 * 60 * 1000
      ? `【上下文】约 ${Math.round(tokensNow / 10000)} 万（提醒 ${Math.round(budget / 10000)} 万）：这单做完先用一句话写交接（home_subsystem(action="handoff", summary="上一段在做什么 / 卡在哪 / 下一步")），再领下一单。`
      : '';
    if (nudgeText) runtime.paint.lastNudgeAt = nowPaint;
    const finalPrompt = [handoffBlock, nudgeText, prompt].filter(Boolean).join('\n\n');
    const delivered = await sessions.prompt(sessionId, finalPrompt);
    if (!delivered.ok) {
      runtime.paint.error = delivered.error || '画画提示词投递失败';
      runtime.paint.nextAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
      runtime.paint.running = false;
      return { ok: false, error: runtime.paint.error };
    }
    if (dailyManual) {
      try {
        markDailyManual({
          characterDir: chDir, surface: 'paint', sessionId,
          hash: buildDailyManualHash(finalPrompt), now: Date.now(), config: cfg,
        });
      } catch {}
    }
    ctx.fns.commitSkillHintsFor(chDir, character.id, paintSkills);
    if (pending?.summary) runtime.paint.pendingHandoff = null;
    let marked = true;
    try {
      if (command.state === 'planned') {
        const updated = updateCommand(chDir, command.id, { state: 'running' }, { by: 'system', note: 'paint dispatched' });
        marked = updated?.ok !== false;
      }
    } catch {
      marked = false;
    }
    runtime.paint.prompted = marked ? `${command.id}:running` : '';
    runtime.paint.lastPromptAt = Date.now();
    try {
      patchSubsystemState(chDir, character.id, (state) => {
        state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
        state.sessions.paint = sessionId;
        state.paintPrimedSession = sessionId;
        return state;
      });
      appendSubsystemAudit(chDir, { action: 'paint-start', by: 'supervisor', commandId: command.id, sessionId });
    } catch {}
    pluginLog(`[subsystems] 画画任务已投递：${sessionId}（${command.id}）`);
    return { ok: true, sessionId };
  }

  async function stopPaint(reason = '', { cancel = false } = {}) {
    const sessionId = runtime.paint.sessionId;
    if (cancel && sessionId) {
      try { await sessions.cancel(sessionId); } catch {}
      runtime.paint.sessionId = '';
    }
    runtime.paint.running = false;
    runtime.paint.currentCommandId = '';
    runtime.paint.prompted = '';
    runtime.paint.turnActive = false;
    runtime.paint.lastPromptAt = 0;
    runtime.paint.nextAttemptAt = 0;
    runtime.paint.lastActiveAt = 0;
    if (reason) pluginLog(`[subsystems] 画画已停（${reason}）`);
  }

  async function reconcilePaint(queue, switches, cfg) {
    // P59-R14：禁用角色不建画画会话；它的旧命令留在自己命令表里，不替它跑、也不删。
    const allowedQueue = queue.filter((item) => paintCharacterAllowed(item.character?.id));
    const commands = allowedQueue.map((item) => item.command);
    // 命令 id 是“每角色目录内自增”，跨角色可能重号；找归属必须 id + characterId 一起比。
    const entryOf = (command, ownerId = '') => {
      if (!command) return null;
      const wantedId = String(command.id);
      const wantedOwner = String(ownerId || '');
      return queue.find((item) => String(item.command.id) === wantedId
        && (!wantedOwner || String(item.character.id) === wantedOwner)) || null;
    };
    const paintPlan = onDemandPlan({
      config: cfg, id: 'paint', commands, switches,
      running: runtime.paint.running, lastActiveAt: runtime.paint.lastActiveAt, now: Date.now(),
    });
    runtime.paint.mode = paintPlan.mode;
    if (paintPlan.openCount > 0) runtime.paint.lastActiveAt = Date.now();
    const ondemand = paintPlan.mode === 'ondemand' && paintPlan.kernelOnDemand === true;
    const effectiveOn = paintPlan.mode === 'off'
      ? false
      : ondemand
        ? (paintPlan.openCount > 0 || runtime.paint.running === true)
        : (switches.paint === true || paintPlan.mode === 'always');
    runtime.paint.armed = effectiveOn;
    if (!effectiveOn) {
      runtime.paint.budgetPaused = false;
      if (runtime.paint.running || runtime.paint.sessionId) await stopPaint('switch-off', { cancel: true });
      return;
    }
    if (!queue.length && !runtime.paint.running) return;
    const currentEntry = runtime.paint.running && runtime.paint.currentCommandId
      ? entryOf(commands.find((item) => String(item.id) === String(runtime.paint.currentCommandId)), runtime.paint.characterId)
      : null;
    const current = currentEntry?.command ?? null;
    if (runtime.paint.running && !current) {
      const pending = queue.find((item) => item.command.state === 'planned' || item.command.state === 'running');
      if (ondemand && !paintPlan.shouldStop && pending) {
        // 空闲窗口内来了新单：复用会话直接接，不先停再起（也不算一次新的 autostart）。
        await startPaint(pending.command, pending.chDir, pending.character, cfg);
        return;
      }
      if (ondemand && !paintPlan.shouldStop) {
        return; // 收口后空闲宽限期（默认 3 分钟），等新单或到点停
      }
      await stopPaint(ondemand && paintPlan.shouldStop ? 'idle-timeout' : 'task-finished');
      if (ondemand) {
        const audit = onDemandAuditFor({ id: 'paint', plan: paintPlan, stopped: true });
        if (audit) {
          try { appendSubsystemAudit(runtime.paint.chDir || queue[0].chDir, audit); } catch {}
        }
      }
    }
    if (applyPaintBudget(await paintBudgetGate())) return;
    if (runtime.paint.running && currentEntry) {
      if (runtime.paint.turnActive) return;
      if (current.state === 'planned' && runtime.paint.prompted !== `${current.id}:running`) {
        await startPaint(current, currentEntry.chDir, currentEntry.character, cfg);
        return;
      }
      if (current.state === 'running' && !runtime.paint.lastPromptAt) {
        await startPaint(current, currentEntry.chDir, currentEntry.character, cfg);
      }
      return;
    }
    if (runtime.paint.running && !commands.some((item) => item.state === 'planned' || item.state === 'running')) return;
    // P39-R6：空闲时消费交接请求 / 到强制线自动换段；有任务时等这单结束。
    // 交接请求写在各角色目录里；先看当前画画会话的归属，再看队首。
    const fallbackTarget = queueOwnerTargets().find((item) => paintCharacterAllowed(item.character?.id)) || null;
    const handoffEntry = currentEntry || allowedQueue[0] || null;
    const handoffDir = runtime.paint.chDir || handoffEntry?.chDir || fallbackTarget?.dir || '';
    const handoffCharacter = runtime.paint.characterId
      ? { id: runtime.paint.characterId, name: runtime.paint.characterName, dir: handoffDir }
      : (handoffEntry?.character || fallbackTarget?.character || null);
    if (!handoffDir || !handoffCharacter) return;
    const paintCfg = subsystemsConfig(cfg).paint;
    const desiredHandoff = readDesiredHandoff(handoffDir, { target: 'paint' });
    if (desiredHandoff?.summary) {
      const done = await rolloverPaint(handoffDir, handoffCharacter, cfg, {
        summary: desiredHandoff.summary, by: desiredHandoff.by || 'paint', reason: 'requested',
      });
      if (done.ok) {
        try { clearDesiredHandoff(handoffDir, { target: 'paint' }); } catch {}
      }
      return;
    }
    if (paintCfg.singleSession === false && paintCfg.handoffEnabled !== false) {
      const budget = Math.max(20000, Number(paintCfg.contextBudgetTokens) || 300000);
      const forceAt = Math.max(budget, Number(paintCfg.forceAtTokens) || 350000);
      const tokens = Number(runtime.paint.contextTokens) || 0;
      if (tokens >= forceAt) {
        const last = commands[0] ?? null;
        const done = await rolloverPaint(handoffDir, handoffCharacter, cfg, {
          summary: buildLiteHandoff({
            label: '画画', activeCommand: last,
            next: '接下一张画单；先读任务单和参考图。',
          }),
          reason: 'auto-context', by: 'paint',
        });
        if (done.ok) return;
      }
    }
    if (Date.now() < runtime.paint.nextAttemptAt) return;
    const candidate = allowedQueue.find((item) => item.command.state === 'planned' || item.command.state === 'running');
    if (candidate) {
      const wasRunning = runtime.paint.running === true;
      const started = await startPaint(candidate.command, candidate.chDir, candidate.character, cfg);
      if (started?.ok !== false && !wasRunning && ondemand) {
        const audit = onDemandAuditFor({ id: 'paint', plan: paintPlan, started: true });
        if (audit) {
          try { appendSubsystemAudit(candidate.chDir, audit); } catch {}
        }
      }
    }
  }

  ctx.fns.retirePaintOldSessions = retirePaintOldSessions;
  ctx.fns.paintBudgetGate = paintBudgetGate;
  ctx.fns.applyPaintBudget = applyPaintBudget;
  ctx.fns.rolloverPaint = rolloverPaint;
  ctx.fns.startPaint = startPaint;
  ctx.fns.stopPaint = stopPaint;
  ctx.fns.reconcilePaint = reconcilePaint;
}
