/**
 * @file src/subsystems/ondemand.js
 * @role P45 三态按需启停的纯判定（off 绝对 / ondemand 有单才启、空闲停 / always 常开）
 * @exports ON_DEMAND_IDLE_MS, ON_DEMAND_OPEN_STATES, onDemandIdleMs,
 *          activeCommandsFor, pendingCommandsFor, onDemandPlan, onDemandAuditFor
 * @depends ./catalog.js（id 白名单）、./config.js（三态归一 + kernel.ondemand）
 * @note 只算“该不该启停”，不碰进程/文件；supervisor 负责执行并写
 *       `subsystem-autostart` / `subsystem-autostop` 审计。
 * @ai 改这里前：① off 是绝对闸门，任何路径都不能把它改成开；
 *     ② ondemand 只看“已派单且未收口”的命令（planned/running），草稿/待审不算；
 *     ③ 默认空闲 2–5 分钟，超区间 clamp；④ 不读 data/、不带 token。
 */
import { SUBSYSTEM_IDS } from './catalog.js';
import { kernelConfig, subsystemMode } from './config.js';

/** 空闲多久自动停：2–5 分钟；默认 3 分钟。 */
export const ON_DEMAND_IDLE_MIN_MS = 120_000;
export const ON_DEMAND_IDLE_MAX_MS = 300_000;
export const ON_DEMAND_IDLE_MS = 180_000;

/** 只有这两态算“已派单且未跑完”的活；草稿/审阅/待批不拉起子系统。 */
export const ON_DEMAND_OPEN_STATES = Object.freeze(['planned', 'running']);

const TERMINAL_STATES = new Set(['done', 'failed', 'cancelled']);

/** 某子系统空闲停的毫秒数（kernel.ondemandIdleMs，clamp 2–5 分钟）。 */
export function onDemandIdleMs(config) {
  const raw = Number(config?.kernel?.ondemandIdleMs);
  const value = Number.isFinite(raw) ? raw : ON_DEMAND_IDLE_MS;
  return Math.min(ON_DEMAND_IDLE_MAX_MS, Math.max(ON_DEMAND_IDLE_MIN_MS, Math.round(value)));
}

/** 目标子系统所有未收口命令（含草稿/待批）；给状态展示用。 */
export function activeCommandsFor(commands, id) {
  const key = String(id ?? '').trim();
  return (Array.isArray(commands) ? commands : [])
    .filter((item) => String(item?.target ?? '').trim() === key)
    .filter((item) => !TERMINAL_STATES.has(String(item?.state ?? '')));
}

/** 已派单且未收口的命令（默认 planned/running）；ondemand 只看这一组。 */
export function pendingCommandsFor(commands, id, openStates = ON_DEMAND_OPEN_STATES) {
  const allowed = new Set(Array.isArray(openStates) && openStates.length ? openStates : ON_DEMAND_OPEN_STATES);
  return activeCommandsFor(commands, id)
    .filter((item) => allowed.has(String(item?.state ?? '')));
}

/**
 * 纯判定：当前时刻该启动、保持还是停止某个子系统。
 *
 * @param {{
 *   config?: object, id: string, commands?: object[], switches?: Record<string, boolean>,
 *   running?: boolean, lastActiveAt?: number, now?: number,
 * }} input
 * @returns {{
 *   ok: boolean, id: string, mode: string, reason: string,
 *   shouldRun: boolean, shouldStop: boolean, running: boolean,
 *   open: string[], openCount: number, idleMs: number, idleFor: number,
 *   kernelOnDemand: boolean, code?: string, error?: string,
 * }}
 */
export function onDemandPlan({
  config = {}, id, commands = [], switches = {}, running = false, lastActiveAt = 0, now = Date.now(),
  openStates = ON_DEMAND_OPEN_STATES,
} = {}) {
  const key = String(id ?? '').trim();
  const base = {
    id: key,
    running: running === true,
    open: [],
    openCount: 0,
    idleMs: onDemandIdleMs(config),
    idleFor: 0,
    kernelOnDemand: kernelConfig(config).ondemand === true,
    shouldRun: false,
    shouldStop: false,
  };
  if (!SUBSYSTEM_IDS.includes(key)) {
    return { ok: false, code: 'SUBSYSTEM_UNKNOWN', error: `未知子系统：${key}`, mode: 'off', reason: 'unknown', ...base };
  }
  const mode = subsystemMode(config, key);
  const open = pendingCommandsFor(commands, key, openStates);
  const openIds = open.map((item) => String(item.id ?? '')).filter(Boolean);
  const idleFor = Math.max(0, Number(now) - Number(lastActiveAt || 0));
  const common = { ...base, mode, open: openIds, openCount: openIds.length, idleFor };

  // off 绝对：不启动；已经在跑就停（主人关开关的既有语义）。
  if (mode === 'off') {
    return { ok: false, code: 'SUBSYSTEM_SWITCH_OFF', error: `${key} 被主人关着；不自动启动`, reason: 'switch-off', ...common, shouldRun: false, shouldStop: common.running };
  }

  // flag 关 = 现状：沿用 enabled 开关，不自动启停。
  if (!common.kernelOnDemand) {
    const on = switches?.[key] === true;
    return { ok: true, reason: 'legacy', ...common, shouldRun: on && !common.running, shouldStop: common.running && !on };
  }

  // always：保持运行，不自动停。
  if (mode === 'always') {
    return { ok: true, reason: 'always', ...common, shouldRun: !common.running, shouldStop: false };
  }

  // ondemand：有派单就起；全部收口后空闲 2–5 分钟停。
  if (openIds.length > 0) {
    return { ok: true, reason: 'command-pending', ...common, shouldRun: !common.running, shouldStop: false };
  }
  if (common.running && common.idleFor >= common.idleMs) {
    return { ok: true, reason: 'idle-timeout', ...common, shouldRun: false, shouldStop: true };
  }
  return { ok: true, reason: common.running ? 'idle-wait' : 'idle', ...common, shouldRun: false, shouldStop: false };
}

/**
 * 只给按需启停写审计：ondemand 因命令启动 / 因空闲停止；always/legacy/off 不写。
 * 返回 null 表示这次不需要审计。
 */
export function onDemandAuditFor({ id, plan, started = false, stopped = false } = {}) {
  const key = String(id ?? '').trim();
  if (!key || !plan) return null;
  if (started && plan.reason === 'command-pending') {
    return { action: 'subsystem-autostart', by: 'supervisor', subsystem: key, reason: plan.reason, commands: plan.open ?? [] };
  }
  if (stopped && plan.reason === 'idle-timeout') {
    return { action: 'subsystem-autostop', by: 'supervisor', subsystem: key, reason: plan.reason, idleMs: plan.idleMs, commands: plan.open ?? [] };
  }
  return null;
}
