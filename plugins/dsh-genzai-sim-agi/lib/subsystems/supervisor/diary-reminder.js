/**
 * @file lib/subsystems/supervisor/diary-reminder.js
 * @role P77-FIX2 f3：主循环节拍里的「今天还没写日记」提醒（每天最多一次；走既有 console-inbox 通道）
 * @exports mountDiaryReminder
 * @depends ../../../../../src/memory-diary.js, ../../../../../src/subsystems/console-inbox.js,
 *          ../../../../../src/local-time.js, ../../../../../src/subsystems/state.js
 * @note 不新建定时器：挂在现有 2 秒主循环 pump 上；只读长时层（日记真源）判断当天有没有写。
 *       没写 → 往**主循环自己的收件箱**（subsystems/console-inbox.json，origin=spontaneous）投一条提醒；
 *       主循环在 wait 里取走，属于 ta 自己的上下文，不给主人弹窗、不写 console-log。
 *       已在当天写过 / 当天已提醒过 → 直接跳过（写进 subsystem state 的 lastDiaryReminderDay，重启后仍去重）。
 *       睡眠中不提醒；回合进行中不打断，等下一拍。
 * @ai 改这个文件前：① 不要给主人发通知/弹窗；② 不要换通道（与自选任务/意图同一条收件箱）；
 *     ③ 一天只提醒一次；④ 读盘失败不重试轰炸（下一拍再判，但状态写失败时用内存节流兜底）。
 */
import { appendConsoleMessage } from '../../../../../src/subsystems/console-inbox.js';
import { appendSubsystemAudit, patchSubsystemState, readSubsystemState } from '../../../../../src/subsystems/state.js';
import { diaryDayKey, diaryReminderText, readDiaryStatus } from '../../../../../src/memory-diary.js';
import { resolveTimezone, DEFAULT_TIMEZONE } from '../../../../../src/local-time.js';

/** 同一天内两次「查日记」的最小间隔：正常一查就定（写了/提醒了），只是防止状态写失败时每 2 秒读盘。 */
const DIARY_CHECK_INTERVAL_MS = 10 * 60 * 1000;

export function mountDiaryReminder(ctx) {
  const {
    runtime, runAsMain, resolveCharacter, isLifeSleeping, config, pluginLog,
  } = ctx;
  // 进程内缓存：day = 今天；written = 今天已确认写过；checkAt = 上次读盘时间。
  const memo = { day: '', written: false, checkAt: 0 };

  function resetMemo(day) {
    if (memo.day === day) return;
    memo.day = day;
    memo.written = false;
    memo.checkAt = 0;
  }

  function maybeRemindDiary(characterId = '') {
    return runAsMain(String(characterId ?? ''), () => maybeRemindDiaryUnscoped());
  }

  function maybeRemindDiaryUnscoped() {
    if (runtime.main.running !== true) return { ok: false, skipped: 'not-running' };
    if (runtime.main.delivering === true) return { ok: true, skipped: 'delivering' };
    if (runtime.main.turn.active === true) return { ok: true, skipped: 'turn-active' };
    const current = resolveCharacter();
    if (!current?.character?.id) return { ok: false, skipped: 'no-character' };
    if (isLifeSleeping(current)) return { ok: true, skipped: 'sleep' };
    const cfg = config() || {};
    if (cfg?.characterHome?.memoryEnabled === false) return { ok: true, skipped: 'memory-disabled' };
    const tz = resolveTimezone(cfg) || DEFAULT_TIMEZONE;
    const now = Date.now();
    const day = diaryDayKey(now, tz);
    resetMemo(day);
    const characterIdNow = current.character.id;
    let state = null;
    try { state = readSubsystemState(current.dir, characterIdNow); } catch { state = null; }
    // 当天已提醒过：不再读盘、不再投递。
    if (String(state?.lastDiaryReminderDay ?? '') === day) {
      memo.written = true;
      return { ok: true, skipped: 'already-reminded', day };
    }
    if (memo.written) return { ok: true, skipped: 'written', day };
    if (memo.checkAt && now - memo.checkAt < DIARY_CHECK_INTERVAL_MS) {
      return { ok: true, skipped: 'checked-recently', day };
    }
    const status = readDiaryStatus(current.dir, { now, timeZone: tz });
    memo.checkAt = now;
    if (!status.ok) return { ok: false, skipped: 'read-error', day, error: status.error || '' };
    if (status.written) {
      memo.written = true;
      return { ok: true, skipped: 'written', day, count: status.count };
    }
    // 今天还没写：投到主循环自己的收件箱（与自选任务/意图同一条既有通道）。
    const block = diaryReminderText();
    const appended = appendConsoleMessage(current.dir, { text: block, at: now, origin: 'spontaneous' });
    if (appended?.ok !== true) {
      appendSubsystemAudit(current.dir, { action: 'diary-reminder-failed', by: 'supervisor', code: appended?.code || '' });
      pluginLog(`[diary] 提醒投递失败：${String(appended?.code || appended?.error || 'unknown').slice(0, 120)}`);
      return { ok: false, skipped: 'deliver-failed', day, code: appended?.code || '' };
    }
    // 先记「今天提醒过」，再 poke；状态读失败也不影响这一次已投递的事实。
    try {
      patchSubsystemState(current.dir, characterIdNow, (next) => {
        next.lastDiaryReminderDay = day;
        next.lastDiaryReminderAt = now;
        return next;
      });
    } catch (error) {
      pluginLog(`[diary] 提醒状态写入失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
    // 主循环正守在 wait 里：poke 一下让它把收件箱这条交给模型（与意图/自选任务同一写法）。
    const waiting = Number(state?.mainWaitingSince) > 0;
    if (waiting) {
      try {
        patchSubsystemState(current.dir, characterIdNow, (next) => {
          next.mainWakeAt = Date.now();
          return next;
        });
      } catch { /* poke 失败不影响收件箱里的提醒 */ }
    }
    appendSubsystemAudit(current.dir, {
      action: 'diary-reminder', by: 'supervisor', day, mode: waiting ? 'wait-inbox' : 'inbox',
    });
    return { ok: true, reminded: true, day, mode: waiting ? 'wait-inbox' : 'inbox' };
  }

  ctx.fns.maybeRemindDiary = maybeRemindDiary;
  return { maybeRemindDiary };
}