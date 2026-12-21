/**
 * @file src/subsystems/apply.js
 * @role 总控“勾选 + 启动/停止所选”的纯逻辑：合并目标开关、补主循环、拦非法组合
 * @exports SUBSYSTEM_IDS, planSubsystemApply
 * @depends ./catalog.js（只读静态目录）
 * @note 默认值/归一仍在 `src/subsystems/config.js`；这里只决定“这一次要改哪几个键”。
 * @ai 改这个文件前：① 主循环是审批者：任何依赖它的子系统开着时不能单独关 main；
 *     ② 任一子系统打开时自动补 main=true；③ 无变化时不要写盘；④ 不在这里读写文件。
 */

import { DEPENDENT_IDS, SUBSYSTEM_IDS } from './catalog.js';

export { SUBSYSTEM_IDS, DEPENDENT_IDS };

const DEPENDENTS = DEPENDENT_IDS;

function boolMap(source = {}) {
  const out = {};
  for (const id of SUBSYSTEM_IDS) out[id] = source?.[id] === true;
  return out;
}

/**
 * 把“当前开关 + 本次勾选”算成一次可落盘的变更。
 *
 * @param {{
 *   current?: Record<string, boolean>,
 *   target?: Record<string, boolean>,
 *   currentModes?: Record<string, string>,
 * }} input
 * @returns {(
 *   {ok: true, changed: string[], switches: Record<string, boolean>,
 *    patch: Record<string, {enabled: boolean, mode: string}>, autoEnabled: string[], stops: string[], starts: string[]} |
 *   {ok: false, code: string, error: string, hint: string, others?: string[]}
 * )}
 */
export function planSubsystemApply({ current = {}, target = {}, currentModes = {} } = {}) {
  const cur = boolMap(current);
  const picked = [];
  for (const id of SUBSYSTEM_IDS) {
    if (!Object.prototype.hasOwnProperty.call(target ?? {}, id)) continue;
    if (typeof target[id] !== 'boolean') {
      return {
        ok: false,
        code: 'SUBSYSTEM_SWITCH_INVALID',
        error: `开关 ${id} 必须是 true / false`,
        hint: '界面只应传布尔值；刷新页面后重试',
      };
    }
    picked.push(id);
  }
  if (!picked.length) {
    return {
      ok: false,
      code: 'SUBSYSTEM_SWITCH_EMPTY',
      error: '没有选择要改的子系统',
      hint: '至少勾选一个再点启动/停止',
    };
  }

  // 先按勾选合并；未勾选的保持当前状态。
  const desired = { ...cur };
  for (const id of picked) desired[id] = target[id] === true;

  // 主循环是审批者：只要 QQ/B站/工作 要开，main 就必须开。
  const desiredDeps = DEPENDENTS.filter((id) => desired[id] === true);
  const explicitMainOff = picked.includes('main') && target.main === false;
  if (explicitMainOff && desiredDeps.length) {
    return {
      ok: false,
      code: 'MAIN_REQUIRED',
      error: '主循环是审批者：还有子系统开着时不能单独关主循环',
      hint: `先停止 ${desiredDeps.join(' / ')}，或点「一起停止」把相关子系统都关掉`,
      others: desiredDeps,
    };
  }

  const autoEnabled = [];
  if (desiredDeps.length && desired.main !== true) {
    desired.main = true;
    autoEnabled.push('main');
  }
  // 兜底：任何路径下都不允许出现“子系统开着、主循环关着”。
  if (desiredDeps.length && desired.main !== true) {
    return {
      ok: false,
      code: 'MAIN_REQUIRED',
      error: '主循环是审批者：还有子系统开着时不能单独关主循环',
      hint: '先停止这些子系统，或相关子系统一起停',
      others: desiredDeps,
    };
  }

  // P45-R10-fix：开关和 mode 必须一起写，否则会出现 enabled=true + mode=off，
  // 主循环按“off 绝对”拒绝启动。启动保留已有 ondemand，否则 always；停止一律 off。
  const changed = [];
  const patch = {};
  const modes = currentModes && typeof currentModes === 'object' ? currentModes : {};
  for (const id of SUBSYSTEM_IDS) {
    const enabledChanged = desired[id] !== cur[id];
    const wantedMode = desired[id] === true
      ? (String(modes[id] ?? '').trim() === 'ondemand' ? 'ondemand' : 'always')
      : 'off';
    const modeChanged = Object.prototype.hasOwnProperty.call(modes, id)
      && String(modes[id] ?? '').trim() !== wantedMode;
    if (!enabledChanged && !(desired[id] === true && modeChanged)) continue;
    changed.push(id);
    patch[id] = { enabled: desired[id], mode: wantedMode };
  }
  return {
    ok: true,
    changed,
    switches: desired,
    patch,
    autoEnabled,
    starts: changed.filter((id) => desired[id] === true),
    stops: changed.filter((id) => desired[id] === false),
  };
}
