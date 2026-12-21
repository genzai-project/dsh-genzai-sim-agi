/**
 * @file lib/subsystems/supervisor/intent.js
 * @role 自主意图：每天最多 1 件的到点判定/播报/回合收尾（默认关）。
 * @exports mountIntent
 * @note P64-R14 结构拆分：本域沿用拆分前的同一实现，跨域调用统一走 ctx.fns.*，行为不变。
 */
import { readSubsystemState, patchSubsystemState, appendSubsystemAudit } from '../../../../../src/subsystems/state.js';
// P63-R4/R5：自主意图（每天最多 1 件想做的小事；默认关）——到点判定/状态迁移/提示块是纯逻辑，
// 文档走 intent-store；「意图回合进行中」的跨进程标记给 genzai-tool-restrict 的 tools.guard 读。
import { normalizeIntentConfig, planIntentWake, intentPromptBlock, localDayOf as intentDayOf, rollIntentDay } from '../../../../../src/subsystems/intent.js';
import { readIntent, patchIntent } from '../../../../../src/subsystems/intent-store.js';
import { markIntentActive, clearIntentActive, readIntentActive, INTENT_ACTIVE_RENEW_MS } from '../../../../../src/subsystems/intent-active.js';
import { appendConsoleRecord } from '../../console-chat-store.js';
import { appendConsoleMessage } from '../../../../../src/subsystems/console-inbox.js';

export function mountIntent(ctx) {
  const {
    runtime,
    intentAnnounceFailAt,
    state,
    notifyPhone,
    resolveCharacter,
    runAsMain,
    config,
    mainCfg,
mainEnergyModeOf,
isLifeSleeping,
    blockedByLimits,
  } = ctx;

  function intentCfg() {
    try { return normalizeIntentConfig(mainCfg().intent); } catch { return normalizeIntentConfig({}); }
  }

  function currentIntentBlock(chDir, characterId) {
    try {
      const cfg = intentCfg();
      if (cfg.enabled !== true) return '';
      const doc = readIntent(chDir, { characterId });
      return intentPromptBlock({ doc, config: cfg });
    } catch {
      return '';
    }
  }

  function renewIntentActive() {
    try {
      if (runtime.main.turn.active !== true) return false;
      const active = readIntentActive();
      if (!active) return false;
      const sessionId = String(active.sessionId || '');
      if (!sessionId || sessionId !== String(runtime.main.sessionId || '')) return false;
      const now = Date.now();
      if (now - Number(active.at || 0) < INTENT_ACTIVE_RENEW_MS) return false;
      if (intentCfg().enabled !== true) return false;
      const current = resolveCharacter();
      if (!current?.character?.id) return false;
      return markIntentActive({
        sessionId, characterId: current.character.id, now, reason: 'intent-renew',
      });
    } catch {
      return false;
    }
  }

  function maybeIntent(characterId = '') {
    return runAsMain(String(characterId ?? ''), () => maybeIntentUnscoped());
  }

  async function maybeIntentUnscoped() {
    const renewed = renewIntentActive();
    if (!runtime.main.running || !runtime.main.sessionId) return { ok: false, skipped: 'not-running', renewed };
    // 默认关：不读盘、不写盘、不投 prompt（连配置以外的文件都不碰）。
    const cfg = intentCfg();
    if (cfg.enabled !== true) return { ok: true, skipped: 'disabled', renewed };
    if (runtime.main.delivering) return { ok: true, skipped: 'delivering', renewed };
    if (runtime.main.turn.active === true) return { ok: true, skipped: 'turn-active', renewed };
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
    const chDir = current.dir;
    const characterId = current.character.id;
    const now = Date.now();
    const doc = readIntent(chDir, { characterId });
    // P74-R7：睡眠/清醒只看 life.json（旧 mainEnergyMode 不再作为门控）。
    const sleeping = isLifeSleeping(current);
    const gateBlocked = await blockedByLimits();
    const idleMs = Number(runtime.main.lastOwnerAt) > 0 ? Math.max(0, now - Number(runtime.main.lastOwnerAt)) : 0;
    const plan = planIntentWake({
      doc, config: cfg, now,
      sleeping, gateBlocked: gateBlocked || false,
      mainRunning: runtime.main.running === true,
      idleMs,
    });
    if (plan.due !== true) return { ok: true, skipped: plan.reason, renewed };
    // 硬闸：先把「意图回合进行中」标记落盘；写不上就拒绝这次唤醒（不能没标记还放行）。
    if (!markIntentActive({ sessionId: runtime.main.sessionId, characterId, now })) {
      appendSubsystemAudit(chDir, { action: 'intent-gate-error', by: 'supervisor' });
      return { ok: false, skipped: 'gate', renewed };
    }
    // 记一次尝试（attempt/at）：回合没交付就靠它 + 当天 skipped 状态做冷却/上限。
    const today = intentDayOf(now);
    patchIntent(chDir, characterId, (currentDoc) => {
      const rolled = rollIntentDay(currentDoc, now, cfg.textMaxChars);
      return {
        ...rolled,
        day: today,
        at: new Date(now).toISOString(),
        attempts: (Number(rolled.attempts) || 0) + 1,
        updatedAt: now,
      };
    });
    appendSubsystemAudit(chDir, { action: 'intent-wake', by: 'supervisor', reason: plan.reason });
    const block = currentIntentBlock(chDir, characterId) || intentPromptBlock({ config: cfg });
    // 常驻 wait 里：wakeMain 只会 poke wait，不会投提示词；把意图块写进控制台收件箱再 poke，
    // 由 wait 的 console 分支交给模型（与自选任务同一条路）。
    let waiting = false;
    try { waiting = Number(readSubsystemState(chDir, characterId)?.mainWaitingSince) > 0; } catch {}
    if (waiting) {
      const appended = appendConsoleMessage(chDir, { text: block, at: now, origin: 'spontaneous' });
      if (appended?.ok === true) {
        try {
          patchSubsystemState(chDir, characterId, (state) => { state.mainWakeAt = Date.now(); return state; });
        } catch {}
        return { ok: true, woke: true, mode: 'wait-inbox' };
      }
      clearIntentActive({ sessionId: runtime.main.sessionId });
      appendSubsystemAudit(chDir, { action: 'intent-deliver-failed', by: 'supervisor', phase: 'wait-inbox' });
      return { ok: false, skipped: 'deliver-failed' };
    }
    const delivery = await ctx.fns.wakeMain({ reason: 'intent', detail: block });
    // queued（被合并窗口挡一下）也算已受理：wakeGate 里还存着意图块，下一拍会投。
    // failed（投递本身失败）要清标记，否则 10 分钟 TTL 内主循环一直被白名单锁着。
    const delivered = delivery?.ok !== false && delivery?.action !== 'failed';
    if (!delivered) {
      clearIntentActive({ sessionId: runtime.main.sessionId });
      appendSubsystemAudit(chDir, { action: 'intent-deliver-failed', by: 'supervisor' });
      return { ok: false, skipped: 'deliver-failed', delivery };
    }
    return { ok: true, woke: true, mode: 'wake', delivery };
  }

  function maybeAnnounceIntent(characterId = '') {
    return runAsMain(String(characterId ?? ''), () => maybeAnnounceIntentUnscoped());
  }

  async function maybeAnnounceIntentUnscoped() {
    const cfg = intentCfg();
    if (cfg.enabled !== true) return { ok: true, skipped: 'disabled' };
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
    const chDir = current.dir;
    const characterId = current.character.id;
    const doc = readIntent(chDir, { characterId });
    // 只播「今天的新提案、还没播过」；已接受/已拒绝都不再播。
    if (doc.status !== 'proposed' || !doc.text || Number(doc.announcedAt) > 0) {
      return { ok: true, skipped: 'nothing' };
    }
    // 写控制台失败时节流记一次（10 分钟），避免每 2 秒审计刷屏。
    const now = Date.now();
    const lastFail = Number(intentAnnounceFailAt.get(characterId) || 0);
    let written = null;
    try {
      let ownerQQ = '';
      try { ownerQQ = String(config()?.ownerQQ ?? '').trim(); } catch { ownerQQ = ''; }
      written = appendConsoleRecord(chDir, {
        role: 'assistant',
        text: `今天想做：${doc.text}（等你点头）`,
        characterId,
      }, { ownerQQ });
    } catch (error) {
      written = { ok: false, error: String(error?.message ?? error) };
    }
    if (!written || written.ok === false) {
      if (now - lastFail >= 10 * 60_000) {
        intentAnnounceFailAt.set(characterId, now);
        appendSubsystemAudit(chDir, {
          action: 'intent-announce-failed', by: 'supervisor', code: String(written?.code ?? 'CONSOLE_WRITE'),
        });
      }
      return { ok: false, skipped: 'write-failed' };
    }
    if (typeof notifyPhone === 'function' && written.record) {
      try { notifyPhone(written.record, characterId); } catch {}
    }
    patchIntent(chDir, characterId, (currentDoc) => ({
      ...currentDoc,
      announcedAt: Date.now(),
      status: currentDoc.status === 'proposed' ? 'proposed' : currentDoc.status,
      updatedAt: Date.now(),
    }));
    appendSubsystemAudit(chDir, {
      action: 'intent-announce', by: 'supervisor', chars: String(doc.text).length,
    });
    return { ok: true, announced: true };
  }

  function finalizeIntentTurn(sid, event) {
    const active = readIntentActive();
    if (!active) return false;
    if (sid && String(active.sessionId || '') && String(active.sessionId) !== String(sid)) return false;
    clearIntentActive({ sessionId: sid });
    const current = resolveCharacter();
    if (!current?.character?.id) return false;
    const chDir = current.dir;
    const characterId = current.character.id;
    const now = Date.now();
    const cfg = intentCfg();
    const day = intentDayOf(now);
    const kind = String(event?.data?.reason?.kind || '');
    let changed = false;
    patchIntent(chDir, characterId, (doc) => {
      const rolled = rollIntentDay(doc, now, cfg.textMaxChars);
      // 已经提了（proposed）→ 保留，别覆盖；等主人点头/拒绝/做完。
      if (rolled.day === day && rolled.status === 'proposed' && rolled.text) return rolled;
      changed = true;
      return {
        ...rolled,
        day,
        status: 'skipped',
        at: new Date(now).toISOString(),
        attempts: Math.max(1, Number(rolled.attempts) || 0),
        updatedAt: now,
      };
    });
    if (changed) {
      appendSubsystemAudit(chDir, {
        action: 'intent-skip', by: 'supervisor', reason: kind || 'no-proposal',
      });
    }
    return true;
  }

  ctx.fns.intentCfg = intentCfg;
  ctx.fns.currentIntentBlock = currentIntentBlock;
  ctx.fns.renewIntentActive = renewIntentActive;
  ctx.fns.maybeIntent = maybeIntent;
  ctx.fns.maybeAnnounceIntent = maybeAnnounceIntent;
  ctx.fns.finalizeIntentTurn = finalizeIntentTurn;
}
