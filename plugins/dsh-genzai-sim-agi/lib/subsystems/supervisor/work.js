/**
 * @file lib/subsystems/supervisor/work.js
 * @role 工作子系统：额度闸、启停、写前备份、阶段提示、卡住补提示、跨角色队列对账。
 * @exports mountWork
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { isLifeSleeping } from '../../../../../src/life-gate.js';
import { subsystemsConfig, kernelConfig } from '../../../../../src/subsystems/config.js';
import { onDemandPlan } from '../../../../../src/subsystems/ondemand.js';
import { issuePrincipalToken } from '../../../../../src/subsystems/principal.js';
import { readSubsystemState, patchSubsystemState, appendSubsystemAudit } from '../../../../../src/subsystems/state.js';
import { formatSessionTitle } from '../../../../../src/subsystems/registry.js';
import { issueApprovalCode, updateCommand, requestGate } from '../../../../../src/subsystems/commands.js';
import { sendMailbox } from '../../../../../src/subsystems/mailbox.js';
// P58-R5：技巧按场景书单注入（书号+标题+什么时候用；会话内去重 + 6 小时冷却）。
import { SKILL_HINT } from '../../../../../src/skill-hint.js';
import { buildWorkPhasePrompt } from '../work-runtime.js';
import { resolveSubsystemModel } from '../../../../../src/subsystems/model-config.js';
import path from 'node:path';
import fs from 'node:fs';
import { RETRY_AFTER_ERROR_MS, MAIN_SUPERVISION_TIMEOUT_MS, WORK_BUDGET_RETRY_MS, WORK_STALL_MS, WORK_RETRY_MAX, WORK_OPEN_STATES } from './ctx.js';

export function mountWork(ctx) {
  const {
    runtime,
    sessions,
    state,
    pluginLog,
    tokenBudget,
    ownerNameOf,
    config,
    workAllowedRoots,
    workRootFor,
    safeTaskFolder,
    workDirFor,
    workSessionId,
    workPresetForLevel,
  } = ctx;

  async function workBudgetGate() {
    if (!tokenBudget?.block) return { blocked: false, message: '' };
    try {
      const gate = await tokenBudget.block('work');
      return { blocked: Boolean(gate?.blocked), message: String(gate?.message ?? '') };
    } catch {
      // 额度服务不可用时不误伤工作；真正的拦截仍由命令流程兜底。
      return { blocked: false, message: '' };
    }
  }

  function applyWorkBudget(gate) {
    if (gate?.blocked) {
      runtime.work.budgetPaused = true;
      runtime.work.error = `工作额度已到上限，暂停派新任务（${gate.message || '见「用量与额度」页'}）`;
      runtime.work.nextAttemptAt = Date.now() + WORK_BUDGET_RETRY_MS;
      return true;
    }
    if (runtime.work.budgetPaused) {
      runtime.work.budgetPaused = false;
      if (runtime.work.error.startsWith('工作额度已到上限')) runtime.work.error = '';
      runtime.work.nextAttemptAt = 0;
    }
    return false;
  }

  async function stopWork(reason = 'stopped') {
    const sessionId = runtime.work.sessionId;
    const taskId = runtime.work.taskId;
    const wasRunning = runtime.work.running === true;
    const wasMode = runtime.work.mode;
    const chDir = runtime.work.chDir;
    runtime.work.running = false;
    runtime.work.taskId = '';
    runtime.work.code = '';
    runtime.work.prompted = '';
    runtime.work.backupDir = '';
    runtime.work.phase = '';
    runtime.work.turnActive = false;
    runtime.work.lastPromptAt = 0;
    runtime.work.promptedUpdatedAt = '';
    runtime.work.retryCount = 0;
    runtime.work.retryAt = 0;
    // 一个任务一个会话：任务终止/开关关闭时归档该任务会话。
    if (sessionId) {
      try { await sessions.cancel(sessionId); } catch {}
      try { await sessions.archive(sessionId); } catch {}
      runtime.work.sessionId = '';
    }
    runtime.work.startedAt = 0;
    // P45-R7：按需模式下任务收口/阶段停写审计；关开关/退出不写。
    const ondemandStop = wasRunning && wasMode === 'ondemand'
      && ['task-finished', 'stalled', 'review-rejected'].includes(String(reason));
    if (ondemandStop && chDir) {
      try {
        appendSubsystemAudit(chDir, {
          action: 'subsystem-autostop', by: 'supervisor', subsystem: 'work',
          reason: String(reason), commandId: taskId || '',
        });
      } catch {}
    }
    if (taskId) pluginLog(`[subsystems] 工作任务已停：${taskId}（${reason}）`);
  }

  function sensitiveBackupPath(file) {
    const norm = String(file ?? '').replace(/\\/g, '/').toLowerCase();
    if (/\/config\.json$/.test(norm)) return true;
    if (/\/state(\/|$)/.test(norm)) return true;
    if (/\/\.dsh\/(surfcore|profiles)(\/|$)/.test(norm)) return true;
    if (/\/\.env(\.|$)/.test(norm)) return true;
    if (/\.(key|pem|p12|pfx)$/.test(norm)) return true;
    return false;
  }

  function backupWorkFiles(command, cfg, workDir, level = 3) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(workDir, 'backups', stamp);
    const copied = [];
    const skipped = [];
    const roots = workAllowedRoots(cfg).map((item) => path.resolve(item));
    for (const rel of Array.isArray(command.files) ? command.files : []) {
      const raw = String(rel ?? '').trim();
      const clean = raw.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!clean || clean.includes('..')) { skipped.push(clean || '(empty)'); continue; }
      let source = '';
      let label = clean;
      if (path.isAbsolute(raw)) {
        // 3 级只碰工作区内；2/1 级才允许备份工作区外文件（备份是只读复制）。
        if (level === 3) { skipped.push(clean); continue; }
        const absolute = path.resolve(raw);
        if (sensitiveBackupPath(absolute)) { skipped.push(clean); continue; }
        if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
          source = absolute;
          const drive = (absolute.match(/^([A-Za-z]):/) || [])[1] || 'x';
          const rest = absolute.replace(/^[A-Za-z]:/, '').replace(/^[\\/]+/, '').split(/[\\/]+/).filter(Boolean);
          label = path.join('_outside', drive, ...rest);
        }
      } else {
        for (const root of roots) {
          const candidate = path.resolve(root, clean);
          if (candidate !== root && !candidate.startsWith(root + path.sep)) continue;
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) { source = candidate; break; }
        }
      }
      if (!source) { skipped.push(clean); continue; }
      const dest = path.join(dir, label);
      const relative = path.relative(dir, dest);
      if (relative.startsWith('..') || path.isAbsolute(relative)) { skipped.push(clean); continue; }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(source, dest);
      copied.push(path.isAbsolute(raw) ? source : clean);
    }
    if (copied.length) fs.mkdirSync(dir, { recursive: true });
    return { dir: copied.length ? dir : '', copied, skipped };
  }

  async function startWork(command, chDir, character, cfg, fullCfg = null) {
  // P74-R8：life=sleeping 时不新起工作回合/不推进新阶段（命令保持原状态，醒来后 reconcile 恢复）。
  if (isLifeSleeping(chDir)) return { ok: false, skipped: 'sleep', code: 'LIFE_SLEEPING' };
    const taskId = command.id;
    let sessionId = workSessionId(character.id, command);
    const workspacePath = workRootFor(cfg);
    const taskDir = workDirFor(command, cfg);
    const taskTitle = formatSessionTitle(`${character.name ?? '角色'} · ${safeTaskFolder(command)}`, Date.now());
    runtime.work.chDir = chDir;
    runtime.work.characterId = String(character.id ?? '');
    runtime.work.characterName = String(character.name ?? '');
    const appCfg = fullCfg ?? config();
    const workMode = subsystemsConfig(appCfg).work?.mode ?? 'off';
    runtime.work.mode = workMode === 'ondemand' ? 'ondemand' : workMode === 'always' ? 'always' : 'off';
    const workOnDemand = runtime.work.mode === 'ondemand' && kernelConfig(appCfg).ondemand === true;
    fs.mkdirSync(taskDir, { recursive: true });
    // P58-R12：共享工作区里每个任务目录写一份归属，A/B 各自派单不会互相认错人。
    try {
      const ownerFile = path.join(taskDir, 'owner.json');
      let previous = {};
      try { previous = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) || {}; } catch {}
      const owner = {
        characterId: String(character.id ?? ''),
        characterName: String(character.name ?? ''),
        createdAt: String(previous?.createdAt || new Date().toISOString()),
      };
      fs.writeFileSync(ownerFile, `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
    } catch (error) {
      pluginLog(`[subsystems] 写工作归属失败（继续）：${String(error?.message ?? error).slice(0, 120)}`);
    }
    const level = [1, 2, 3].includes(Number(command.level))
      ? Number(command.level)
      : (command.risk === 'R3' ? 1 : command.outside ? 2 : 3);
    const dangerOk = Boolean(command.dangerApproved?.codeHash);
    const phase = command.state === 'draft'
      ? 'review'
      : command.state === 'reviewed'
        ? 'plan'
        : command.state === 'owner_approved'
          ? 'plan'
          : command.state === 'planned'
            ? 'code'
            : command.state === 'main_approved'
              ? ((level === 1 || level === 2) && !dangerOk ? 'danger' : 'execute')
              : command.state === 'waiting_approval'
                ? 'waiting_approval'
                : 'execute';
    const backup = backupWorkFiles(command, cfg, taskDir, level);
    // P14-R3：同一任务的下一个阶段复用已有会话，不再 ensureSession（避免产生 413 字节空壳）。
    const reuseSession = runtime.work.running === true
      && runtime.work.taskId === taskId
      && runtime.work.sessionId === sessionId;
    runtime.work.backupDir = backup.dir || '';
    runtime.work.running = true;
    runtime.work.taskId = taskId;
    runtime.work.sessionId = sessionId;
    runtime.work.error = '';
    runtime.work.startedAt = runtime.work.startedAt || Date.now();
    runtime.work.code = '';
    runtime.work.prompted = '';
    runtime.work.phase = phase;
    const session = reuseSession
      ? { ok: true, sessionId, created: false }
      : await sessions.ensureSession({
        sessionId,
        workspacePath,
        title: 'GENZAI-工作',
        sessionTitle: taskTitle,
        preset: workPresetForLevel(level),
      });
    if (!session.ok) {
      runtime.work.error = session.error || '工作会话创建失败';
      runtime.work.nextAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
      await stopWork('session-create-failed');
      return { ok: false, error: runtime.work.error };
    }
    // P75-S4-R9：新 id 被宿主另铸时采用返回的实际 id，之后 selectModel/prompt/状态/日志都用它。
    {
      const activeSessionId = String(session.sessionId || sessionId);
      if (activeSessionId !== sessionId) {
        pluginLog(`[subsystems] 工作会话以 DSH 实际返回 id 为准：${sessionId} -> ${activeSessionId}`);
        sessionId = activeSessionId;
        runtime.work.sessionId = sessionId;
      }
    }
    if (!reuseSession && session.ok && sessions.selectModel) {
      try {
        const workModel = resolveSubsystemModel(cfg, 'work');
        const selected = await sessions.selectModel({
          sessionId,
          effort: command.effort || workModel.effort,
          provider: workModel.provider,
          model: workModel.model,
        });
        if (selected?.ok === false) pluginLog(`[subsystems] 工作 effort 未应用：${selected.error || selected.code}`);
        runtime.work.effort = selected?.effort || command.effort || workModel.effort || '';
        runtime.work.model = selected?.model || workModel.model || '';
      } catch (error) {
        pluginLog(`[subsystems] 工作 effort 异常：${String(error?.message ?? error)}`);
      }
    }
    const token = issuePrincipalToken(chDir, 'work');
    let code = '';
    if (phase === 'code') {
      const issued = issueApprovalCode(chDir, taskId, { ttlMs: cfg.codeTtlMs });
      if (!issued.ok) {
        runtime.work.error = issued.error || '验证码生成失败';
        runtime.work.nextAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
        await stopWork('code-failed');
        return { ok: false, error: runtime.work.error };
      }
      code = issued.code;
      runtime.work.code = code;
    }
    // P33-R2（诊断 R-5）：不再生成/投递 12 位"工作区外码"。
    // 以前的流程把系统生成的 12 位码写进工作会话提示词，工作可以直接拿它去
    // home_work_fs 自批工作区外写（提示词注入即可绕）。现在 12 位码只认主人
    // QQ 私聊入站的 owner-code：主人在私聊发码 → 桥接绑定到本命令 →
    // home_work_fs 自动校验/消费；1 级还要主循环 approve-danger(ownerPresent=true)。
    // P58-R5：工作只在首轮（本任务首次派单）给 ≤3 本书单；阶段之间不重复。
    const workSkills = !reuseSession ? ctx.fns.skillHintFor(chDir, 'work', sessionId, SKILL_HINT.triggerLimit) : null;
    const prompt = buildWorkPhasePrompt({
      command,
      phase,
      characterName: character.name ?? '',
      owner: ownerNameOf(appCfg, chDir),
      token,
      characterDir: chDir,
      config: appCfg,
      code: phase === 'code' ? code : '',
      workDir: taskDir,
      workspaceRoot: workspacePath,
      allowedRoots: workAllowedRoots(cfg),
      maxFiles: cfg.maxFiles,
      maxCommands: cfg.maxCommands,
      commandTimeoutMs: cfg.commandTimeoutMs,
      backupDir: backup.dir,
      backedUpFiles: backup.copied,
      skillHintBlock: workSkills?.text || '',
    });
    const delivered = await sessions.prompt(sessionId, prompt);
    if (!delivered.ok) {
      runtime.work.error = delivered.error || '工作提示词投递失败';
      runtime.work.nextAttemptAt = Date.now() + RETRY_AFTER_ERROR_MS;
      await stopWork('prompt-failed');
      return { ok: false, error: runtime.work.error };
    }
    ctx.fns.commitSkillHintsFor(chDir, character.id, workSkills);
    runtime.work.prompted = `${taskId}:${phase}`;
    runtime.work.lastPromptAt = Date.now();
    runtime.work.promptedUpdatedAt = String(command.updatedAt ?? '');
    runtime.work.retryCount = 0;
    runtime.work.retryAt = Date.now() + WORK_STALL_MS;
    if (phase === 'execute' && command.state === 'main_approved') {
      try { updateCommand(chDir, taskId, { state: 'running' }, { by: 'system', note: 'work execute prompted' }); } catch {}
    }
    try {
      patchSubsystemState(chDir, character.id, (state) => {
        state.sessions = state.sessions && typeof state.sessions === 'object' ? state.sessions : {};
        state.sessions.work = sessionId;
        state.lastWorkTask = taskId;
        return state;
      });
      appendSubsystemAudit(chDir, { action: 'work-start', by: 'supervisor', commandId: taskId, sessionId });
    } catch {}
    if (workOnDemand && !reuseSession) {
      try {
        appendSubsystemAudit(chDir, {
          action: 'subsystem-autostart', by: 'supervisor', subsystem: 'work',
          reason: 'work-task', commandId: taskId, phase,
        });
      } catch {}
    }
    pluginLog(`[subsystems] 工作会话已启动：${sessionId}（${command.state}）`);
    return { ok: true, sessionId, code };
  }

  async function maybeRetryStalledWork(command, chDir) {
    if (!runtime.work.running || !runtime.work.sessionId || !runtime.work.lastPromptAt) return false;
    if (runtime.work.turnActive) return false;
    const updated = String(command?.updatedAt ?? '');
    if (updated && runtime.work.promptedUpdatedAt && updated !== runtime.work.promptedUpdatedAt) return false;
    const now = Date.now();
    if (now - Number(runtime.work.lastPromptAt) < WORK_STALL_MS) return false;
    if (now < Number(runtime.work.retryAt || 0)) return false;
    if (runtime.work.retryCount >= WORK_RETRY_MAX) {
      const state = String(command?.state ?? '');
      runtime.work.error = `工作卡住：${command?.id || ''} 停在 ${state}，已补提示 ${runtime.work.retryCount} 次`;
      try {
        sendMailbox(chDir, {
          from: 'work', to: 'main', kind: 'note',
          text: `${runtime.work.error}；请主循环处理（不要自己重开新单，先看命令表）`,
          refs: [String(command?.id ?? '')],
        });
      } catch {}
      try {
        appendSubsystemAudit(chDir, {
          action: 'work-stalled', by: 'supervisor', commandId: command?.id || '', state,
          retries: runtime.work.retryCount,
        });
      } catch {}
      await stopWork('stalled');
      return true;
    }
    try {
      const prompt = `接到上一条后 3 分钟没有更新状态。接着做；做不了就 `
        + `home_command(action="update", id="${command?.id || ''}", `
        + `command={state:"failed", result:{ok:false, error:"卡在哪 / 原始报错"}})，不要空转。`;
      const delivered = await sessions.prompt(runtime.work.sessionId, prompt);
      if (!delivered.ok) {
        pluginLog(`[subsystems] 工作补提示失败：${delivered.error || '未知'}`);
        runtime.work.retryAt = now + RETRY_AFTER_ERROR_MS;
        return true;
      }
      runtime.work.retryCount += 1;
      runtime.work.lastPromptAt = now;
      runtime.work.retryAt = now + WORK_STALL_MS;
      appendSubsystemAudit(chDir, {
        action: 'work-retry', by: 'supervisor', commandId: command?.id || '',
        attempt: runtime.work.retryCount,
      });
      pluginLog(`[subsystems] 工作阶段没动，已补提示（${runtime.work.retryCount}/${WORK_RETRY_MAX}）`);
    } catch (error) {
      pluginLog(`[subsystems] 工作补提示异常：${String(error?.message ?? error).slice(0, 160)}`);
      runtime.work.retryAt = now + RETRY_AFTER_ERROR_MS;
    }
    return true;
  }

  async function reconcileWork(queue, switches, cfg, fullCfg = null) {
    const appCfg = fullCfg ?? config();
    const commands = queue.map((item) => item.command);
    // 命令 id 每个角色目录各自自增，跨角色可能重号；找当前任务必须 id + 角色一起比。
    const entryOf = (command, ownerId = '') => {
      if (!command) return null;
      const wantedId = String(command.id);
      const wantedOwner = String(ownerId || '');
      return queue.find((item) => String(item.command.id) === wantedId
        && (!wantedOwner || String(item.character.id) === wantedOwner)) || null;
    };
    const workOpenStates = [...WORK_OPEN_STATES];
    // P45-R7：三态按需。work 是一任务一会话：off 绝对；ondemand 有任务（任意未收口阶段）才起，
    // 阶段之间不因“没有 planned/running”停会话；任务收口/阶段停后再停；always 保持现有生命周期。
    const plan = onDemandPlan({
      config: appCfg, id: 'work', commands, switches,
      running: runtime.work.running, now: Date.now(), openStates: workOpenStates,
    });
    runtime.work.mode = plan.mode;
    const ondemand = plan.mode === 'ondemand' && plan.kernelOnDemand === true;
    const effectiveOn = plan.mode === 'off'
      ? false
      : ondemand
        ? (runtime.work.running === true || plan.openCount > 0)
        : (switches.work === true || plan.mode === 'always');
    runtime.work.armed = effectiveOn;
    if (!effectiveOn) {
      if (runtime.work.running) {
        const taskId = runtime.work.taskId;
        if (taskId && runtime.work.chDir) {
          try { updateCommand(runtime.work.chDir, taskId, { state: 'failed', result: { ok: false, error: '工作子系统开关关闭' } }, { by: 'work', note: 'work switch off' }); } catch {}
        }
        await stopWork('switch-off');
      }
      return;
    }
    if (!queue.length && !runtime.work.running) return;
    const currentEntry = runtime.work.running && runtime.work.taskId
      ? entryOf(commands.find((item) => String(item.id) === String(runtime.work.taskId)), runtime.work.characterId)
      : null;
    const current = currentEntry?.command ?? null;
    if (runtime.work.running && !current) {
      await stopWork('task-finished');
    }
    // P12：工作额度到顶 → 不派新任务、不开新一阶段；进行中的回合不打断。
    if (applyWorkBudget(await workBudgetGate())) return;
    if (runtime.work.running && currentEntry && current) {
      // 1 级任务：主循环既不 wait、又长时间没有事件 → 先暂停，别自己跑完。
      if (current.level === 1 && current.state === 'running') {
        const mainState = readSubsystemState(currentEntry.chDir, currentEntry.character.id);
        const mainWaiting = Number(mainState.mainWaitingSince) > 0;
        const lastMainAt = Number(mainState.mainLastEventAt) || Number(mainState.lastMainPromptAt) || 0;
        if (!mainWaiting && lastMainAt > 0 && Date.now() - lastMainAt > MAIN_SUPERVISION_TIMEOUT_MS) {
          runtime.work.error = '主循环失联超过 3 分钟，1 级任务已暂停';
          const paused = requestGate(currentEntry.chDir, current.id, { gateId: 'main-offline', label: '主循环失联，等待恢复', by: 'work' });
          if (!paused.ok) pluginLog(`[subsystems] 1 级暂停失败：${paused.error || paused.code}`);
          runtime.work.prompted = 'waiting';
          return;
        }
      }
      // 关键节点等待：不要重复投 prompt，等主循环 approve-gate 后状态回 running。
      if (current.state === 'waiting_approval') {
        runtime.work.prompted = 'waiting';
        return;
      }
      // 工作审阅通过 → 计划；不通过就停会话，命令留给主循环处理。
      if (runtime.work.phase === 'review' && current.state === 'reviewed') {
        if (current.review?.ok !== true) {
          runtime.work.error = `工作审阅未通过：${(current.review?.reasons ?? []).join('；') || '未写原因'}`;
          await stopWork('review-rejected');
          return;
        }
        await startWork(current, currentEntry.chDir, currentEntry.character, cfg, appCfg);
        return;
      }
      // 计划完成 → 生成 6 位码并让工作显示给主人。
      if (runtime.work.phase === 'plan' && current.state === 'planned') {
        await startWork(current, currentEntry.chDir, currentEntry.character, cfg, appCfg);
        return;
      }
      // 6 位码批过 → 2/1 级显示 12 位码，3 级直接执行。
      if (runtime.work.phase === 'code' && current.state === 'main_approved') {
        await startWork(current, currentEntry.chDir, currentEntry.character, cfg, appCfg);
        return;
      }
      // 12 位码已放行 → 执行；未放行就等主循环 approve-danger。
      if (runtime.work.phase === 'danger' && current.state === 'main_approved') {
        if (current.dangerApproved?.codeHash) await startWork(current, currentEntry.chDir, currentEntry.character, cfg, appCfg);
        return;
      }
      // 关键节点批过 → 继续执行（runtime.work.prompted 在 waiting 时被清掉）。
      if (current.state === 'running' && runtime.work.prompted !== `${current.id}:execute`) {
        await startWork(current, currentEntry.chDir, currentEntry.character, cfg, appCfg);
        return;
      }
      // P14-R3：阶段没动、回合也结束了 → 补提示 / 停掉留言。
      if (await maybeRetryStalledWork(current, currentEntry.chDir)) return;
      return;
    }
    if (runtime.work.running) return;
    if (Date.now() < runtime.work.nextAttemptAt) return;
    const reviewedOk = queue.find((item) => item.command.state === 'reviewed' && item.command.review?.ok === true) || null;
    const reviewedFailed = queue.find((item) => item.command.state === 'reviewed' && item.command.review?.ok !== true) || null;
    const candidateEntry = queue.find((item) => item.command.state === 'draft')
      || reviewedOk
      || queue.find((item) => item.command.state === 'owner_approved')
      || queue.find((item) => item.command.state === 'planned')
      || queue.find((item) => item.command.state === 'main_approved')
      || queue.find((item) => item.command.state === 'running');
    if (!candidateEntry) {
      if (reviewedFailed) {
        runtime.work.error = `工作审阅未通过：${(reviewedFailed.command.review?.reasons ?? []).join('；') || '未写原因'}`;
      }
      return;
    }
    await startWork(candidateEntry.command, candidateEntry.chDir, candidateEntry.character, cfg, appCfg);
  }

  ctx.fns.workBudgetGate = workBudgetGate;
  ctx.fns.applyWorkBudget = applyWorkBudget;
  ctx.fns.stopWork = stopWork;
  ctx.fns.sensitiveBackupPath = sensitiveBackupPath;
  ctx.fns.backupWorkFiles = backupWorkFiles;
  ctx.fns.startWork = startWork;
  ctx.fns.maybeRetryStalledWork = maybeRetryStalledWork;
  ctx.fns.reconcileWork = reconcileWork;
}
