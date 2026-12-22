/**
 * @file lib/subsystems/supervisor/game.js
 * @role 游戏子系统（第七面）在 supervisor 上的挂载：建运行时、暴露 start/stop/switch/status/detect、每拍 reconcile。
 * @exports mountGame
 * @note P80-S6：本文件**不在 supervisor.js 里自动挂载**（lead 按 _work/P80/s6/WIRING.md 加两行）。
 *       真正的探活/起停/归档在 ../game-runtime.js；这里只做依赖注入与节流，不自己起定时器。
 *       enabled=false 一律不启动；同一时间只活跃一个游戏；会话复用 createSubsystemSessionManager。
 */
import { createGameRuntime, mountGameReconcile } from '../game-runtime.js';
import { createGameAdapter } from '../../game-adapters/index.js';
import { PROJECT_ROOT } from './ctx.js';

/** 两次 reconcile 之间至少隔多久（游戏面不抢主循环/画画的节拍）。 */
export const GAME_RECONCILE_MS = 60000;

export function mountGame(ctx) {
  const { sessions, pluginLog = () => {} } = ctx || {};
  let built = null;
  let reconciler = null;
  let lastReconcileAt = 0;

  function current() {
    try {
      const cur = typeof ctx.characterDirOf === 'function'
        ? ctx.characterDirOf(ctx.readCurrentCharacter, ctx.characterPaths)
        : null;
      if (!cur?.character?.id) return null;
      return { ...cur.character, dir: cur.dir };
    } catch {
      return null;
    }
  }

  /** 懒建：第一次用到时才读配置/建对象（不开会话、不探活）。 */
  function game() {
    if (built) return built;
    built = createGameRuntime({
      getConfig: () => (typeof ctx.config === 'function' ? ctx.config() : {}),
      sessions,
      character: current,
      pluginLog,
      projectRoot: PROJECT_ROOT,
      // P80-S7：真实适配器由宿主注入（runtime 不隐式连本机游戏；GENZAI_GAME_FAKE=1 时 runtime 自建 fake）。
      createAdapter: (payload) => createGameAdapter(payload),
      // 起会话后把 game_brief 摘要作为首条 kickoff；失败只记日志，不挡启动。
      kickoffOnStart: true,
    });
    if (!reconciler) reconciler = mountGameReconcile({ gameRuntime: built, pluginLog });
    return built;
  }

  // 运行态放进既有 runtime 槽位（views/诊断/页面按这个读）。
  if (ctx?.runtime) {
    try { ctx.runtime.game = game().runtime; } catch { ctx.runtime.game = null; }
  }

  ctx.fns.gameRuntime = game;
  ctx.fns.gameStatus = () => game().status();
  ctx.fns.gameDetect = (options = {}) => game().detect(options);
  ctx.fns.gameStart = (gameId, options = {}) => game().startSession(gameId, options);
  ctx.fns.gameStop = (options = {}) => game().stop(options);
  ctx.fns.gameSwitch = (gameId, options = {}) => game().switchTo(gameId, options);
  ctx.fns.gameRecap = (options = {}) => game().recap(options);
  ctx.fns.gameTouch = (at = Date.now()) => game().touch(at);

  /** 每拍调用（reconcile 里挂；用 GAME_RECONCILE_MS 节流）。失败只记日志，不影响别的面。 */
  const reconcileGame = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && now - lastReconcileAt < GAME_RECONCILE_MS) return { ok: true, skipped: 'throttle' };
    lastReconcileAt = now;
    if (!reconciler) game();
    if (!reconciler) return { ok: false, code: 'GAME_RUNTIME_MISSING' };
    try {
      return await reconciler.reconcile();
    } catch (error) {
      pluginLog(`[game] reconcile 失败：${String(error?.message ?? error).slice(0, 200)}`);
      return { ok: false, code: 'GAME_TICK', error: String(error?.message ?? error).slice(0, 200) };
    }
  };
  ctx.fns.reconcileGame = reconcileGame;

  return { game, reconcileGame };
}
