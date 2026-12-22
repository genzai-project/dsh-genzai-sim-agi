/**
 * @file lib/subsystems/supervisor.js
 * @role 装配根：把 supervisor/ 下按域拆开的模块挂到同一个 ctx，公开 API 与拆分前逐键一致。
 * @exports createSubsystemSupervisor
 * @depends ./supervisor/ctx.js, ./supervisor/{views,main-control,main-loop,reconcile,handoff,self-work,intent,work,paint}.js
 * @note P64-R14：拆分只挪代码，不改行为；跨域调用统一走 ctx.fns.*，共享状态在 ctx / ctx.state。
 *       拆分前的返回对象键一个不少（start/stop/.../deliverConsole），桥接/路由/测试不用改。
 */
import { createCtx } from './supervisor/ctx.js';
import { mountViews } from './supervisor/views.js';
import { mountMainControl } from './supervisor/main-control.js';
import { mountMainLoop } from './supervisor/main-loop.js';
import { mountHandoff } from './supervisor/handoff.js';
import { mountSelfWork } from './supervisor/self-work.js';
import { mountIntent } from './supervisor/intent.js';
import { mountDiaryReminder } from './supervisor/diary-reminder.js';
import { mountWork } from './supervisor/work.js';
import { mountPaint } from './supervisor/paint.js';
import { mountGame } from './supervisor/game.js';
import { mountReconcile } from './supervisor/reconcile.js';

export function createSubsystemSupervisor(options = {}) {
  const ctx = createCtx(options);
  // 挂载顺序固定：ctx 里的 core 先就位；域模块只把函数挂到 ctx.fns，运行期取用。
  mountViews(ctx);
  mountMainControl(ctx);
  mountMainLoop(ctx);
  mountHandoff(ctx);
  mountSelfWork(ctx);
  mountIntent(ctx);
  mountDiaryReminder(ctx);
  mountWork(ctx);
  mountPaint(ctx);
  mountGame(ctx);
  mountReconcile(ctx);
  const f = ctx.fns;
  const runtime = ctx.runtime;
  ctx.publicApi = {
    start: f.start, stop: f.stop, reconcile: f.reconcile, tickMain: f.tickMain, wakeMain: f.wakeMain,
    status: f.status, workCommands: f.workCommands, ownerUpdateWorkCommand: f.ownerUpdateWorkCommand,
    resetMain: f.resetMain,
    // P58-R11：多角色主循环——按角色状态块 / 只读实例表（测试与诊断用）。
    mainStatus: f.mainStatus,
    mains: () => runtime.mains,
    // P59-R16：会话 → 角色（非当前角色回话也能落自己的目录）。
    characterOfSession: ctx.characterOfSession,
    // P59-R14：当前画画会话的归属（paint_status 按调用者角色过滤自己的队列）。
    paintOwner: () => ({
      characterId: String(runtime.paint.characterId || ''),
      characterName: String(runtime.paint.characterName || ''),
      sessionId: String(runtime.paint.sessionId || ''),
      running: runtime.paint.running === true,
    }),
    // P80-S6：游戏面（第七子系统）。f.* 由 supervisor/game.js 挂上；enabled=false 时只做意外停止。
    gameStatus: f.gameStatus,
    gameDetect: f.gameDetect,
    gameStart: f.gameStart,
    gameStop: f.gameStop,
    gameSwitch: f.gameSwitch,
    gameRecap: f.gameRecap,
    gameRuntime: f.gameRuntime,
    reconcileGame: f.reconcileGame,
    // 兼容别名观测：单角色时应严格等于 runtime.mains.get(当前角色 id)。
    mainAlias: () => runtime.main,
    recordSwitchApply: f.recordSwitchApply,
    observeSessionEvent: f.observeSessionEvent, deliverPendingWake: f.deliverPendingWake,
    // P74-R8：耐久唤醒队列重放 / 睡眠时安全收束当前主循环回合（同会话保留）。
    replayMainWakeQueue: f.replayMainWakeQueue, endMainTurnForSleep: f.endMainTurnForSleep,
    // P74-R30：旧 2h 软提醒对主循环已退场（保留 API 供测试/兼容；恒返回 false、不 steer）。
    enforceSoftTurnLimit: f.enforceSoftTurnLimit,
    wakeSnapshot: () => ctx.wakeGate.snapshot(),
    sweepStaleMainSessions: f.sweepStaleMainSessions,
    maybeReapStaleCommands: f.maybeReapStaleCommands,
    // P54-R2：有结果僵尸单回收 + 卡住回合检测/恢复（内部函数，测试与桥接手动入口共用）
    maybeReclaimCommands: f.maybeReclaimCommands,
    maybeRecoverStuckTurn: f.maybeRecoverStuckTurn,
    // P61-R10：离线看门狗（开关开着却没守在 wait 超过 60 秒 → 投一次回 wait；不重启/不换会话）
    mainOfflineWatchdog: f.mainOfflineWatchdog,
    // P62-R12：自选任务节拍/早上汇报/回合收尾（2 秒 tick 内部调用；测试与诊断也可手动触发）
    maybeSelfWork: f.maybeSelfWork, maybeSelfWorkReport: f.maybeSelfWorkReport,
    finalizeSelfWorkTurn: f.finalizeSelfWorkTurn,
    // P63-R5：自主意图节拍/播报/回合收尾（默认关；测试与诊断也可手动触发）
    maybeIntent: f.maybeIntent, maybeAnnounceIntent: f.maybeAnnounceIntent,
    finalizeIntentTurn: f.finalizeIntentTurn,
    // P77-FIX2：每天一次「今天还没写日记」提醒（2 秒 tick 内部调用；也可手动触发做诊断）
    maybeRemindDiary: f.maybeRemindDiary,
    handoffMain: f.handoffMain, performHandoff: f.performHandoff,
    // P46-R4：控制台对话（页面轮询状态 + 主人消息投递）
    consoleState: f.consoleState, deliverConsole: f.deliverConsole,
  };
  return ctx.publicApi;
}
