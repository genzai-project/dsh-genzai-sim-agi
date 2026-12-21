/**
 * @file lib/plan-alarms.js
 * @role 内心活动规划闹钟：到点叫醒模型一次，不自动发消息
 * @exports createPlanAlarmService, DEFAULT_PLAN_ALARM_CONFIG
 * @depends lib/inner-state.js, lib/bridge.js(callBridge), store
 * @note 闹钟到点只投递一条“提醒”提示词；做不做、发不发由角色决定。
 *       宿主拥有 inner-state 写入权；桥接只负责把提醒送到主人私聊主循环。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic } from './store.js';

export const DEFAULT_PLAN_ALARM_CONFIG = Object.freeze({
  enabled: true,
  quietStart: '23:30',
  quietEnd: '08:30',
  dailyMax: 8,
});

const MINUTE = 60 * 1000;
const RETRY_MS = 5 * MINUTE;
const MAX_ATTEMPTS = 3;
const STATE_VERSION = 1;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function parseClock(value, fallback) {
  const text = String(value ?? '').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallback;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export function normalizePlanAlarmConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: src.enabled !== false,
    quietStart: parseClock(src.quietStart, DEFAULT_PLAN_ALARM_CONFIG.quietStart),
    quietEnd: parseClock(src.quietEnd, DEFAULT_PLAN_ALARM_CONFIG.quietEnd),
    dailyMax: clampInt(src.dailyMax, DEFAULT_PLAN_ALARM_CONFIG.dailyMax, 0, 24),
  };
}

function minuteOfDay(now) {
  const d = new Date(now);
  return d.getHours() * 60 + d.getMinutes();
}

function clockMinutes(text) {
  const [h, m] = String(text).split(':').map(Number);
  return h * 60 + m;
}

/** 安静时段是否包含 now；开始=结束视为不启用。 */
export function inQuietHours(now, config = DEFAULT_PLAN_ALARM_CONFIG) {
  const start = clockMinutes(config.quietStart);
  const end = clockMinutes(config.quietEnd);
  if (start === end) return false;
  const current = minuteOfDay(now);
  return start < end ? current >= start && current < end : current >= start || current < end;
}

function localDay(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function emptyState(now) {
  return { version: STATE_VERSION, day: localDay(now), count: 0, attempts: {}, updatedAt: new Date(now).toISOString() };
}

function loadState(file, now) {
  const raw = readJson(file, null);
  const state = raw && typeof raw === 'object' ? raw : emptyState(now);
  const day = localDay(now);
  if (state.day !== day) {
    state.day = day;
    state.count = 0;
    state.attempts = {};
  }
  state.count = clampInt(state.count, 0, 0, 1000);
  if (!state.attempts || typeof state.attempts !== 'object') state.attempts = {};
  const cutoff = now - 7 * 24 * 60 * MINUTE;
  for (const [id, item] of Object.entries(state.attempts)) {
    if (!item || Number(item.lastAt) < cutoff) delete state.attempts[id];
  }
  return state;
}

export function createPlanAlarmService({
  innerStateService,
  readCurrentCharacter,
  readQqConfig,
  callBridge,
  wakeMain = null,
  // P74-R7：生命状态 sleeping 时不触发（不叫醒主循环、不回落 QQ）；由 index.js 注入 lifeService.isSleeping。
  isSleeping = null,
  bridgeStatus = null,
  stateFile,
  log = () => {},
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  intervalMs = 30_000,
} = {}) {
  if (!innerStateService || !readCurrentCharacter || !readQqConfig || !callBridge || !stateFile) {
    throw new Error('createPlanAlarmService: 缺少必要依赖');
  }
  let timer = null;
  let running = false;

  function alarmConfig() {
    try {
      return normalizePlanAlarmConfig(readQqConfig().config?.characterHome?.planAlarms);
    } catch {
      return normalizePlanAlarmConfig(null);
    }
  }

  function ownerId() {
    try {
      return String(readQqConfig().config?.ownerQQ || '').replace(/[^\d]/g, '').slice(0, 12);
    } catch { return ''; }
  }

  async function fire(plan, charId, cfg, state) {
    const at = now();
    const owner = ownerId();
    if (!owner) return { ok: false, error: '未配置 ownerQQ' };
    // 主循环在跑：优先叫醒主循环（绕过主循环自己的静默/日上限；计划闹钟已有自己的）。
    let mainDelivery = null;
    if (typeof wakeMain === 'function') {
      try {
        const result = await wakeMain({
          reason: 'plan',
          detail: plan.text,
          planId: plan.id,
          layer: plan.layer,
          importance: plan.importance,
          bypassLimits: true,
        });
        if (result?.delivered === true || result?.queued === true) mainDelivery = result;
        // P74-R7：睡眠/门控跳过 → 不回落 QQ（旧旁路不允许绕过生命睡眠）。
        if (result?.skipped === 'sleep') return { ok: false, skipped: 'sleep', error: '角色在睡眠中，规划提醒不触发' };
        else if (result?.ok === false && result?.fallback !== true) {
          return { ok: false, error: result?.error || `主循环没接：${result?.skipped || 'busy'}` };
        }
      } catch (error) {
        log(`[规划闹钟] 主循环叫醒异常，回落 QQ：${String(error?.message ?? error).slice(0, 120)}`);
      }
    }
    let data = {};
    if (!mainDelivery) {
      if (bridgeStatus) {
        try {
          const st = await bridgeStatus();
          if (st && st.running === false) return { ok: false, error: 'QQ 桥接未运行' };
        } catch {}
      }
      const result = await callBridge('/api/plan-alarms/wake', {
        method: 'POST',
        timeoutMs: 30_000,
        body: {
          key: `private:${owner}`,
          planId: plan.id,
          layer: plan.layer,
          importance: plan.importance,
          text: plan.text,
        },
      });
      data = result?.data ?? {};
      if (result?.ok === false || data.ok === false) {
        return { ok: false, error: String(data.error || result?.error || `HTTP ${result?.status || '?'}`) };
      }
    }
    state.count += 1;
    delete state.attempts[plan.id];
    state.updatedAt = new Date(at).toISOString();
    writeJsonAtomic(stateFile, state);
    try {
      await innerStateService.action(charId, { action: 'alarm-fired', id: plan.id, at: new Date(at).toISOString() });
    } catch (error) {
      log(`[规划闹钟] 回写失败：${String(error?.message ?? error)}`);
    }
    log(`[规划闹钟] 已叫醒：${plan.text.slice(0, 40)}（${plan.layer}，${mainDelivery ? '主循环' : 'QQ'}）`);
    return { ok: true, sessionId: mainDelivery?.sessionId || data.sessionId || '', via: mainDelivery ? 'main' : 'qq' };
  }

  async function tick() {
    if (running) return { ok: false, reason: 'busy' };
    running = true;
    try {
      const cfg = alarmConfig();
      if (!cfg.enabled) return { ok: true, skipped: 'disabled' };
      const current = readCurrentCharacter();
      if (!current?.id) return { ok: true, skipped: 'no-character' };
      // P74-R7：生命睡眠中规划闹钟只等待、不投递（醒来后的下一拍仍会按合法主循环路径提醒）。
      if (typeof isSleeping === 'function' && isSleeping(current.id)) return { ok: true, skipped: 'sleep' };
      const at = now();
      if (inQuietHours(at, cfg)) return { ok: true, skipped: 'quiet' };
      const state = loadState(stateFile, at);
      if (cfg.dailyMax > 0 && state.count >= cfg.dailyMax) return { ok: true, skipped: 'daily-max' };

      const snapshot = innerStateService.snapshot(current.id);
      if (snapshot?.ok === false || !snapshot?.state) return { ok: false, error: snapshot?.error || '读取内心活动失败' };
      const plans = [];
      for (const layer of ['short', 'medium', 'long']) {
        for (const plan of snapshot.state.plans?.[layer] ?? []) {
          if (!plan || (plan.status !== 'open' && plan.status !== 'doing') || !plan.alarmAt) continue;
          const alarmMs = Date.parse(plan.alarmAt);
          if (!Number.isFinite(alarmMs) || alarmMs > at) continue;
          const attempt = state.attempts[plan.id];
          if (attempt && Number(attempt.nextAt) > at) continue;
          plans.push({ ...plan, layer });
        }
      }
      if (!plans.length) return { ok: true, skipped: 'none' };
      plans.sort((a, b) => String(a.alarmAt).localeCompare(String(b.alarmAt)));
      const plan = plans[0];
      const result = await fire(plan, current.id, cfg, state);
      if (result.ok) return { ok: true, planId: plan.id };
      const attempt = state.attempts[plan.id] || { count: 0 };
      attempt.count += 1;
      attempt.lastAt = at;
      attempt.nextAt = at + RETRY_MS;
      attempt.lastError = result.error;
      state.attempts[plan.id] = attempt;
      state.updatedAt = new Date(at).toISOString();
      writeJsonAtomic(stateFile, state);
      try {
        await innerStateService.action(current.id, {
          action: attempt.count >= MAX_ATTEMPTS ? 'alarm-failed' : 'alarm-error',
          id: plan.id,
          error: result.error,
        });
      } catch {}
      log(`[规划闹钟] 叫醒失败（第 ${attempt.count} 次）：${result.error}`);
      return { ok: false, planId: plan.id, error: result.error, attempts: attempt.count };
    } catch (error) {
      log(`[规划闹钟] tick 异常：${String(error?.message ?? error)}`);
      return { ok: false, error: String(error?.message ?? error) };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    try { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); } catch {}
    timer = setIntervalFn(() => { void tick(); }, intervalMs);
    timer.unref?.();
    log(`[规划闹钟] 已启动：每 ${Math.round(intervalMs / 1000)} 秒检查一次`);
  }

  function stop() {
    if (!timer) return;
    clearIntervalFn(timer);
    timer = null;
  }

  return { start, stop, tick, config: alarmConfig, inQuietHours };
}
