/**
 * @file lib/subsystems/turn-stopping.js
 * @role P45：回合将关时按台账决定是否 steer 续命；只在 kernel.turnStopping=true 时生效
 * @exports createTurnStoppingHandler, registerTurnStopping, KEEP_ALIVE_TEXT
 * @depends ../../../../src/subsystems/kernel.js
 * @note 事件语义（DSH 0.2.2-rc.1）：turn-stopping 在“本来要关回合”时 serial 触发；
 *       钩子里 steer 使 inbox.nextStep 非空即可留住回合。用户 cancel/error 不触发。
 *       handler 必须自己 try/catch；抛错会把正常收尾变成回合错误。
 * @ai 不要在 handler 里做网络/长任务；只判定 + steer。每 turn 最多 3 次；2 小时/到线不续。
 */
import { normalizeKernelState, shouldKeepAlive } from '../../../../src/subsystems/kernel.js';

export const KEEP_ALIVE_TEXT = '【继续】台账里还有没干完的活：先处理当前事件；没活就 home_subsystem(wait)，不要空转。';

/**
 * 生成一个 turn-stopping handler。依赖全部注入，方便单测。
 * @param {object} input
 * @param {() => object} input.getKernel 返回 kernelConfig
 * @param {(agent:object) => object} input.getState 返回该 agent 的 kernel state
 * @param {(agent:object) => boolean} input.hasWork 是否有未收口任务
 * @param {(agent:object, text:string) => Promise<any>} input.steer 投递 steer
 * @param {(message:string) => void} [input.log]
 * @param {number} [input.maxSteers]
 */
export function createTurnStoppingHandler({
  getKernel = () => ({}),
  getState = () => ({}),
  hasWork = () => false,
  steer = async () => {},
  log = () => {},
  maxSteers = 3,
} = {}) {
  const counts = new Map();

  return async function onTurnStopping(payload = {}) {
    try {
      const agent = payload.agent;
      const turn = Number(payload.turn) || 0;
      const kernel = getKernel() || {};
      if (kernel.turnStopping !== true) return;
      if (payload.signal?.aborted === true) return;
      if (!agent?.id) return;
      const state = normalizeKernelState(getState(agent));
      const work = hasWork(agent) === true;
      const turnStartedAt = Number(state.turnStartedAt) || 0;
      const verdict = shouldKeepAlive({
        kernel: { ...kernel, turnStopping: true },
        state,
        now: Date.now(),
        hasWork: work,
        turnStartedAt,
      });
      if (!verdict.keep) return;
      const key = `${agent.id}:${turn}`;
      const used = Number(counts.get(key) || 0);
      if (used >= Math.max(1, Number(maxSteers) || 3)) return;
      counts.set(key, used + 1);
      // 清掉旧 turn 的计数，避免 Map 无限增长。
      if (counts.size > 200) {
        for (const [k, v] of counts) {
          if (v > 0 && !k.endsWith(`:${turn}`)) counts.delete(k);
          if (counts.size <= 100) break;
        }
      }
      await steer(agent, KEEP_ALIVE_TEXT);
    } catch (error) {
      try { log(`[kernel] turn-stopping 失败：${String(error?.message ?? error).slice(0, 200)}`); } catch {}
    }
  };
}

/**
 * 注册到根 ctx：agent/created 时只给目标 agent 装 scoped listener。
 * 返回 disposer；没有 ctx.on 时返回 null。
 */
export function registerTurnStopping({
  ctx,
  getKernel = () => ({}),
  getState = () => ({}),
  hasWork = () => false,
  steer = async () => {},
  isTarget = () => false,
  log = () => {},
  maxSteers = 3,
} = {}) {
  if (!ctx || typeof ctx.on !== 'function') return null;
  const handler = createTurnStoppingHandler({ getKernel, getState, hasWork, steer, log, maxSteers });
  return ctx.on('agent/created', ({ agent } = {}) => {
    try {
      if (!agent || typeof agent.ctx?.on !== 'function') return;
      if (!isTarget(agent)) return;
      // P45-R3：始终给目标 agent 装 scoped listener；handler 里再判 flag。
      // 这样 UI 后开 turnStopping 不用重建 agent（flag 关时 handler 立即 return）。
      agent.ctx.on('agent/turn-stopping', handler);
    } catch (error) {
      try { log(`[kernel] turn-stopping 注册失败：${String(error?.message ?? error).slice(0, 200)}`); } catch {}
    }
  });
}
