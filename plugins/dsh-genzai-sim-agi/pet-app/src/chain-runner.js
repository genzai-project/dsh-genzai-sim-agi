/**
 * GENZAI 桌宠 · 动作链接线器（P71-S4 R16）
 *
 * 把 chain-core.js 的纯解释器接到主进程：step-start 播动作/起移动，50ms tick 喂
 * 「互锁原因 / 帧包 one-shot ended 计数」，chain-end 收尾。不碰 Electron/窗口/定时器：
 * 由 main.js 注入 onScene / onMove / onFinish，now 也由调用方传（方便假时钟测试）。
 *
 * 互锁映射（S3 common.interruptOn 同口径）：
 *   drag→user-drag、menu→menu-open、hidden→hidden、lock→lock-screen、
 *   fullscreen→fullscreen、focus→focus-mode、quiet→quiet、whale→form-change、window→error。
 */
'use strict';

const chainCore = require('./chain-core.js');

const BLOCK_REASONS = Object.freeze({
  drag: 'user-drag',
  menu: 'menu-open',
  hidden: 'hidden',
  lock: 'lock-screen',
  fullscreen: 'fullscreen',
  focus: 'focus-mode',
  quiet: 'quiet',
  whale: 'form-change',
  window: 'error',
});

/**
 * @param {object} options
 *   · doc：链文档（缺省内置）
 *   · now：() => ms
 *   · onScene(scene)：发送 `pet:scene`（主进程里就是 send('pet:scene', scene)）
 *   · onMove(move, step)：执行移动；返回 {ok, arrived?, reason?}
 *   · onFinish(evt)：chain-end 收尾（evt.reason/code/interruptReason/ifCancelled/returnTo…）
 *   · log(msg)
 */
function createChainRunner(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const onScene = typeof opts.onScene === 'function' ? opts.onScene : () => {};
  const onMove = typeof opts.onMove === 'function' ? opts.onMove : () => ({ ok: true });
  const onFinish = typeof opts.onFinish === 'function' ? opts.onFinish : () => {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const doc = opts.doc || chainCore.getDefaultChainDoc();

  let interp = null;
  let active = null;

  function handleEvent(evt) {
    if (!active || !evt || typeof evt !== 'object') return;
    if (evt.type === 'step-start') {
      active.stepIndex = evt.stepIndex;
      active.lastEnded = active.latestEnded;
      active.moveFlag = '';
      active.moveReason = '';
      onScene(`action:${String(evt.action || 'idle')}`);
      const move = evt.move;
      if (move && typeof move === 'object' && move.mode && move.mode !== 'none') {
        if (move.mode === 'fly') {
          // 2D 飞行位移归 S5；本轮只播飞行动作。要求 positionReached 的飞行步如实失败，不假装飞到了。
          if (evt.until && evt.until.type === 'positionReached') {
            active.moveFlag = 'failed';
            active.moveReason = 'fly-move-unsupported';
          }
        } else if (move.mode === 'walk' || move.mode === 'run') {
          let result = null;
          try { result = onMove(move, evt) || {}; } catch { result = { ok: false, reason: 'move-error' }; }
          if (result.ok !== true) {
            active.moveFlag = 'failed';
            active.moveReason = String(result.reason || 'move-blocked');
          } else if (result.arrived === true) {
            active.moveFlag = 'reached';
          }
        }
      }
      return;
    }
    if (evt.type === 'chain-end') {
      const finished = active;
      active = null;
      log(`动作链结束：${evt.chainId}（${evt.reason}${evt.code ? ' / ' + evt.code : ''}${evt.interruptReason ? ' / ' + evt.interruptReason : ''}）`);
      try { onFinish({ ...evt }); } catch { /* 收尾回调失败不能卡死 */ }
      return;
    }
  }

  function start(chainId, startOptions) {
    if (active || (interp && interp.isActive())) {
      return { ok: false, code: 'PET_CHAIN_BUSY', error: '已经有一条动作链在跑', hint: '等它结束，或先拖拽/开菜单打断它' };
    }
    const o = startOptions && typeof startOptions === 'object' ? startOptions : {};
    const ended = Number(o.endedCount);
    interp = chainCore.createChainInterpreter({ doc, now, hooks: { onEvent: handleEvent } });
    active = {
      chainId: String(chainId || ''),
      form: String(o.form || ''),
      stepIndex: -1,
      latestEnded: Number.isFinite(ended) ? ended : 0,
      lastEnded: Number.isFinite(ended) ? ended : 0,
      moveFlag: '',
      moveReason: '',
    };
    const result = interp.start(String(chainId || ''), {
      form: o.form,
      availableActions: o.availableActions,
      now: o.now === undefined ? now() : o.now,
    });
    if (!result.ok) {
      active = null;
      interp = null;
      return result;
    }
    return result;
  }

  /**
   * 主进程 50ms 调一次。
   * @param {number} nowInput
   * @param {{ blocked?:string, endedCount?:number }} facts blocked = movementBlockedReason() 原值
   */
  function tick(nowInput, facts) {
    if (!active || !interp) return { active: false };
    const stamp = Number.isFinite(Number(nowInput)) ? Number(nowInput) : now();
    const f = facts && typeof facts === 'object' ? facts : {};
    if (Number.isFinite(Number(f.endedCount))) active.latestEnded = Number(f.endedCount);
    const blocked = String(f.blocked || '');
    if (blocked) {
      interp.interrupt(BLOCK_REASONS[blocked] || blocked, { force: true });
      return { active: false, interrupted: true, reason: BLOCK_REASONS[blocked] || blocked };
    }
    if (active.latestEnded > active.lastEnded) {
      active.lastEnded = active.latestEnded;
      interp.notify({ type: 'actionEnd', now: stamp });
    }
    if (!active || !interp || !interp.isActive()) return { active: false };
    if (active.moveFlag === 'reached') {
      active.moveFlag = '';
      interp.notify({ type: 'positionReached', now: stamp });
    }
    if (!active || !interp || !interp.isActive()) return { active: false };
    if (active.moveFlag === 'failed') {
      const why = active.moveReason || 'move-blocked';
      active.moveFlag = '';
      interp.interrupt(why === 'fly-move-unsupported' ? 'error' : why, { force: true });
      return { active: false, failed: why };
    }
    const advanced = interp.advance(stamp);
    return { active: Boolean(active), ...advanced };
  }

  /** 主进程 finishMotion 走完链的移动后调用（异步到达）。 */
  function moveReached() {
    if (active) active.moveFlag = 'reached';
  }

  function moveFailed(reason) {
    if (active) {
      active.moveFlag = 'failed';
      active.moveReason = String(reason || 'move-blocked');
    }
  }

  function interrupt(reason, interruptOptions) {
    if (!interp || !interp.isActive()) return { ok: false, code: 'PET_CHAIN_IDLE' };
    const iopts = interruptOptions && typeof interruptOptions === 'object' ? interruptOptions : { force: true };
    return interp.interrupt(String(reason || 'override'), iopts);
  }

  return {
    start,
    tick,
    moveReached,
    moveFailed,
    interrupt,
    status: (nowInput) => (interp ? interp.status(nowInput) : { active: false }),
    isActive: () => Boolean(active && interp && interp.isActive()),
    chainId: () => (active ? active.chainId : ''),
  };
}

module.exports = { createChainRunner, BLOCK_REASONS };
