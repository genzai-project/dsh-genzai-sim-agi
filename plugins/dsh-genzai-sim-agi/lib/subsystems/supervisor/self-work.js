/**
 * @file lib/subsystems/supervisor/self-work.js
 * @role 自选任务：到点唤醒/硬白名单标记/回合收尾/早上汇报（默认关）。
 * @exports mountSelfWork
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { readSubsystemState, patchSubsystemState, appendSubsystemAudit } from '../../../../../src/subsystems/state.js';
// P62-R12：自选任务（她给自己排活）——排期/预算/汇报是纯逻辑；队列/日志走子系统目录；
// 「自选回合进行中」的跨进程标记给 genzai-tool-restrict 的 tools.guard 读（硬白名单）。
import { normalizeSelfWorkConfig, planSelfWork, applySelfWorkWake, settleSelfWorkTask, releaseSelfWorkTask, noteSelfWorkDefer, noteSelfWorkBudget, selfWorkPromptBlock, selfWorkReport, markSelfWorkReported, markSelfWorkReportAttempt, pruneSelfWorkDoc, windowUsageOf } from '../../../../../src/subsystems/self-work.js';
import { readSelfWork, patchSelfWork, appendSelfWorkLog, readSelfWorkLogSince } from '../../../../../src/subsystems/self-work-store.js';
import { markSelfWorkActive, clearSelfWorkActive, readSelfWorkActive, SELF_WORK_ACTIVE_RENEW_MS } from '../../../../../src/subsystems/self-work-active.js';
import { appendConsoleRecord } from '../../console-chat-store.js';
import { appendConsoleMessage } from '../../../../../src/subsystems/console-inbox.js';

export function mountSelfWork(ctx) {
  const {
    runtime,
    state,
    notifyPhone,
    localDay,
    resolveCharacter,
    runAsMain,
    config,
    mainCfg,
mainEnergyModeOf,
isLifeSleeping,
  } = ctx;

  function selfWorkCfg() {
    try { return normalizeSelfWorkConfig(mainCfg().selfWork); } catch { return normalizeSelfWorkConfig({}); }
  }

  function currentSelfWorkBlock(chDir, characterId) {
    try {
      const cfg = selfWorkCfg();
      const doc = readSelfWork(chDir, { characterId });
      const activeTaskId = String(doc.window?.activeTaskId || '');
      const task = doc.tasks.find((item) => item.id === activeTaskId && item.status === 'woke')
        || [...doc.tasks].reverse().find((item) => item.status === 'woke')
        || null;
      return selfWorkPromptBlock({ task, config: cfg, usage: windowUsageOf(doc, Date.now(), cfg) });
    } catch {
      return '';
    }
  }

  function renewSelfWorkActive() {
    try {
      if (runtime.main.turn.active !== true) return false;
      const active = readSelfWorkActive();
      if (!active) return false;
      const sessionId = String(active.sessionId || '');
      if (!sessionId || sessionId !== String(runtime.main.sessionId || '')) return false;
      const now = Date.now();
      if (now - Number(active.at || 0) < SELF_WORK_ACTIVE_RENEW_MS) return false;
      if (selfWorkCfg().enabled !== true) return false;
      const current = resolveCharacter();
      if (!current?.character?.id) return false;
      const doc = readSelfWork(current.dir, { characterId: current.character.id });
      const wanted = String(active.taskId || '');
      const task = doc.tasks.find((item) => item.id === wanted)
        || [...doc.tasks].reverse().find((item) => item.status === 'woke')
        || null;
      if (!task || task.status !== 'woke') return false;
      return markSelfWorkActive({
        sessionId,
        characterId: current.character.id,
        taskId: task.id,
        now,
        reason: 'self-renew',
      });
    } catch {
      return false;
    }
  }

  function maybeSelfWork(characterId = '') {
    return runAsMain(String(characterId ?? ''), () => maybeSelfWorkUnscoped());
  }

  async function maybeSelfWorkUnscoped() {
    if (!runtime.main.running || !runtime.main.sessionId) return { ok: false, skipped: 'not-running' };
    // P62-R13-fix2：先续期。回合在跑时下面会提前 return，续期必须放在最前面；
    // 否则 30/60 分钟预算的活跑过 10 分钟，守卫就回落到 profile 白名单（硬闸失效）。
    const renewed = renewSelfWorkActive();
    if (runtime.main.delivering) return { ok: true, skipped: 'delivering', renewed };
    const cfg = selfWorkCfg();
    if (cfg.enabled !== true) return { ok: true, skipped: 'disabled', renewed };
    if (runtime.main.turn.active === true) return { ok: true, skipped: 'turn-active', renewed };
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
    const chDir = current.dir;
    const characterId = current.character.id;
    const now = Date.now();
    const doc = readSelfWork(chDir, { characterId });
    // P74-R7：睡眠/清醒只看 life.json（旧 mainEnergyMode 不再作为门控）。
    const sleeping = isLifeSleeping(current);
    const plan = planSelfWork({ doc, config: cfg, now, sleeping });
    if (plan.action === 'defer-sleep') {
      // 睡着：不硬叫醒（self 属主动集合，wakeMain 本身也会拦）；只把 defer 记一次审计。
      const noted = noteSelfWorkDefer(doc, plan.task?.id, now);
      if (noted.audit) {
        patchSelfWork(chDir, characterId, () => noted.doc);
        appendSelfWorkLog(chDir, {
          atMs: now, action: 'deferred-sleep', id: plan.task?.id ?? '', kind: plan.task?.kind ?? '',
        });
        appendSubsystemAudit(chDir, {
          action: 'self-work-deferred-sleep', by: 'supervisor',
          taskId: plan.task?.id ?? '', kind: plan.task?.kind ?? '',
        });
      }
      return { ok: true, skipped: 'sleep' };
    }
    if (plan.action === 'budget') {
      const noted = noteSelfWorkBudget(doc, now);
      if (noted.audit) {
        patchSelfWork(chDir, characterId, () => noted.doc);
        appendSelfWorkLog(chDir, {
          atMs: now, action: 'budget', id: plan.task?.id ?? '', kind: plan.task?.kind ?? '',
          reason: String(plan.reason || ''),
        });
        appendSubsystemAudit(chDir, {
          action: 'self-work-budget', by: 'supervisor', reason: String(plan.reason || ''),
          taskId: plan.task?.id ?? '', kind: plan.task?.kind ?? '',
        });
      }
      return { ok: true, skipped: 'budget' };
    }
    if (plan.action !== 'wake' || !plan.task) return { ok: true, skipped: plan.action };
    // 先把「自选回合进行中」的跨进程标记落盘：写不上就拒绝这次唤醒（不能没标记还放行）。
    if (!markSelfWorkActive({
      sessionId: runtime.main.sessionId,
      characterId,
      taskId: plan.task.id,
      now,
    })) {
      appendSubsystemAudit(chDir, {
        action: 'self-work-gate-error', by: 'supervisor', taskId: plan.task.id, kind: plan.task.kind,
      });
      return { ok: false, skipped: 'gate' };
    }
    const woke = applySelfWorkWake(doc, plan, now);
    patchSelfWork(chDir, characterId, () => woke.doc);
    appendSelfWorkLog(chDir, {
      atMs: now, action: 'woke', id: plan.task.id, kind: plan.task.kind,
      dueAt: plan.task.dueAt, budgetMinutes: plan.task.budgetMinutes,
    });
    appendSubsystemAudit(chDir, {
      action: 'self-work-wake', by: 'supervisor', taskId: plan.task.id, kind: plan.task.kind,
      budgetMinutes: plan.task.budgetMinutes, gpuCost: plan.gpuCost ?? 0,
    });
    const block = selfWorkPromptBlock({ task: plan.task, config: cfg, usage: plan.usage });
    let delivered = false;
    let mode = '';
    let delivery = null;
    let waiting = false;
    try { waiting = Number(readSubsystemState(chDir, characterId)?.mainWaitingSince) > 0; } catch {}
    if (waiting) {
      // 常驻 wait 里：把提示块写进控制台收件箱并 poke（wait 的 console 分支会把它交给模型）。
      const appended = appendConsoleMessage(chDir, { text: block, at: now, origin: 'spontaneous' });
      if (appended?.ok === true) {
        try {
          patchSubsystemState(chDir, characterId, (state) => { state.mainWakeAt = Date.now(); return state; });
        } catch {}
        delivered = true;
        mode = 'wait-inbox';
      }
    } else {
      delivery = await ctx.fns.wakeMain({ reason: 'self', detail: block });
      // queued（被 60 秒合并窗口挡一下）也算已受理：wakeGate 里还存着自选块，下一拍会投。
      delivered = delivery?.ok !== false;
      mode = 'wake';
    }
    if (!delivered) {
      clearSelfWorkActive({ sessionId: runtime.main.sessionId });
      patchSelfWork(chDir, characterId, (next) => releaseSelfWorkTask(next, plan.task.id, Date.now()).doc);
      appendSubsystemAudit(chDir, {
        action: 'self-work-deliver-failed', by: 'supervisor', taskId: plan.task.id, kind: plan.task.kind,
      });
      return { ok: false, skipped: 'deliver-failed', delivery };
    }
    return { ok: true, woke: true, taskId: plan.task.id, mode, delivery };
  }

  function finalizeSelfWorkTurn(sid, event) {
    const active = readSelfWorkActive();
    if (!active) return false;
    if (sid && String(active.sessionId || '') && String(active.sessionId) !== String(sid)) return false;
    clearSelfWorkActive({ sessionId: sid });
    const current = resolveCharacter();
    if (!current?.character?.id) return false;
    const chDir = current.dir;
    const characterId = current.character.id;
    const now = Date.now();
    const kind = String(event?.data?.reason?.kind || '');
    const doc = readSelfWork(chDir, { characterId });
    const taskId = String(active.taskId || doc.window?.activeTaskId || '');
    if (!taskId) return false;
    const target = doc.tasks.find((task) => task.id === taskId);
    if (!target || target.status !== 'woke') return false;
    if (kind === 'error' || kind === 'aborted') {
      const settled = settleSelfWorkTask(doc, { taskId, ok: false, result: '回合没跑完', now });
      patchSelfWork(chDir, characterId, () => {
        const pruned = pruneSelfWorkDoc(settled.doc, now);
        pruned.window = { ...(pruned.window ?? {}), activeTaskId: '' };
        return pruned;
      });
      appendSelfWorkLog(chDir, {
        atMs: now,
        action: settled.task?.status === 'failed' ? 'failed' : 'retry',
        id: taskId, kind: target.kind, result: '回合没跑完',
      });
      appendSubsystemAudit(chDir, {
        action: 'self-work-settle', by: 'supervisor', taskId, kind: target.kind,
        result: settled.task?.status ?? 'unknown', attempts: settled.task?.attempts ?? 0,
      });
      return true;
    }
    // completed：任务还在 woke = 这次没交付（可能只 wait 了）；回到 pending，不算失败。
    patchSelfWork(chDir, characterId, (next) => {
      const released = releaseSelfWorkTask(next, taskId, now);
      released.doc.window = { ...(released.doc.window ?? {}), activeTaskId: '' };
      return released.doc;
    });
    appendSubsystemAudit(chDir, { action: 'self-work-release', by: 'supervisor', taskId, kind: target.kind });
    return true;
  }

  function maybeSelfWorkReport(characterId = '') {
    return runAsMain(String(characterId ?? ''), () => maybeSelfWorkReportUnscoped());
  }

  async function maybeSelfWorkReportUnscoped() {
    const cfg = selfWorkCfg();
    if (cfg.enabled !== true) return { ok: true, skipped: 'disabled' };
    if (!runtime.main.running || !runtime.main.sessionId) return { ok: true, skipped: 'not-running' };
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
    const chDir = current.dir;
    const characterId = current.character.id;
    const now = Date.now();
    const doc = readSelfWork(chDir, { characterId });
    // 失败重试节流：今天还没报过、但一小时内刚试过（上次写失败）→ 先不重试，避免反复刷。
    const day = localDay(now);
    if (String(doc.report.lastDay ?? '') !== day
      && Number(doc.report.lastAttemptAt) > 0
      && now - Number(doc.report.lastAttemptAt) < 60 * 60_000) {
      return { ok: true, skipped: 'retry-cooldown' };
    }
    const sinceMs = Number(doc.report.lastAt) > 0 ? Number(doc.report.lastAt) : now - 24 * 60 * 60_000;
    let logEntries = [];
    try { logEntries = readSelfWorkLogSince(chDir, { sinceMs, limit: 400 }); } catch {}
    const report = selfWorkReport({ doc, logEntries, config: cfg, now });
    if (report.due !== true) return { ok: true, skipped: report.reason || 'not-due' };
    let written = null;
    try {
      let ownerQQ = '';
      try { ownerQQ = String(config()?.ownerQQ ?? '').trim(); } catch { ownerQQ = ''; }
      written = appendConsoleRecord(chDir, {
        role: 'assistant',
        text: report.text,
        characterId,
      }, { ownerQQ });
    } catch (error) {
      written = { ok: false, error: String(error?.message ?? error) };
    }
    if (!written || written.ok === false) {
      patchSelfWork(chDir, characterId, (next) => markSelfWorkReportAttempt(next, now));
      appendSubsystemAudit(chDir, {
        action: 'self-work-report-failed', by: 'supervisor', code: String(written?.code ?? 'CONSOLE_WRITE'),
      });
      return { ok: false, skipped: 'write-failed' };
    }
    // 手机：只扇给已配对的主人设备（在线才收到；离线只留控制台，不重试、不进 QQ）。
    if (typeof notifyPhone === 'function' && written.record) {
      try { notifyPhone(written.record, characterId); } catch {}
    }
    patchSelfWork(chDir, characterId, (next) => markSelfWorkReported(next, now));
    appendSelfWorkLog(chDir, { atMs: now, action: 'report', result: report.text.slice(0, 120) });
    appendSubsystemAudit(chDir, {
      action: 'self-work-report', by: 'supervisor', count: report.count, chars: report.text.length,
    });
    return { ok: true, reported: true, count: report.count };
  }

  ctx.fns.selfWorkCfg = selfWorkCfg;
  ctx.fns.currentSelfWorkBlock = currentSelfWorkBlock;
  ctx.fns.renewSelfWorkActive = renewSelfWorkActive;
  ctx.fns.maybeSelfWork = maybeSelfWork;
  ctx.fns.finalizeSelfWorkTurn = finalizeSelfWorkTurn;
  ctx.fns.maybeSelfWorkReport = maybeSelfWorkReport;
}
