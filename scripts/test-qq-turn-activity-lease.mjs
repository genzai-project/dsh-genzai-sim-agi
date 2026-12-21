#!/usr/bin/env node
// @domain qq
/**
 * P74 R30 修复（QQ 同类审计）：回合「判忙租约」按最近一次真实活动续期。
 * - S5 合法长回合（等待工具里反复被新消息重置、持续 >15 分钟）不能被固定 turnStartedAt+15min 判成「不忙」而重复 wake / 重复投 prompt；
 * - 真实活动时钟 v2TurnActivityAt 由 turn.js 在任意会话事件（turn/start、tool/call、tool/result、assistant/*…）刷新，turn/end/retire 清理；
 * - 没有活动时仍按 TURN_BUSY_LEASE_MS（15 分钟）空闲兜底解除忙碌（不会永远判忙）。
 * 另确认：QQ 路径没有「固定 turn timeout → retire/归档会话」的看门狗；自动交接仅在显式 singleSession:false 回退开关下才可能（默认关闭）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWakeTimerService } from '../src/bridge/wake-timers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
const ok = (c, m) => { checks += 1; assert.ok(c, m); };
const eq = (a, b, m) => { checks += 1; assert.deepEqual(a, b, m); };
const LEASE = 15 * 60 * 1000;
const NOW = 1_800_000_000_000;
const realNow = Date.now;
function withNow(t, fn) { Date.now = () => t; try { return fn(); } finally { Date.now = realNow; } }

function makeService({ startedAgoMs, activityAgoMs = null, sessionId = 'sess-1' }) {
  const v2TurnStartAt = new Map([[sessionId, NOW - startedAgoMs]]);
  const v2TurnActivityAt = new Map();
  if (activityAgoMs !== null) v2TurnActivityAt.set(sessionId, NOW - activityAgoMs);
  const pendingWakeKeys = new Set();
  const svc = createWakeTimerService({
    getCfg: () => ({}), getCurrentMode: () => 'reserved2', getSocialV2: () => ({ conversations: new Map() }),
    getSocialV2State: () => ({}), getState: () => ({ sessions: { 'private:1': sessionId } }), getPromptQueues: () => new Map(),
    pendingWakeKeys, v2TurnStartAt, v2TurnActivityAt, collectors: new Map(), turnLeaseNoted: new Set(), TURN_BUSY_LEASE_MS: LEASE,
    sendWakePromptV2: async () => {}, closureSuppressesWake: () => false, isSessionAllowedInCurrentMode: () => true,
    qqSendChannelStatus: () => ({ ok: true }), ensureWakeableV2: () => {}, log: () => {}, setTimeout, clearTimeout,
  });
  return { svc, v2TurnStartAt, v2TurnActivityAt, pendingWakeKeys };
}

// 1) 固定起始时间已 >15 分钟，但最近有真实活动 → 仍判忙（不会重复 wake/重复投 prompt）
withNow(NOW, () => {
  const a = makeService({ startedAgoMs: 16 * 60 * 1000, activityAgoMs: 1000 });
  eq(a.svc.isConversationBusyV2('private:1', {}), true, '起始 16 分钟前、最近活动 1s 前 → 仍判忙（活动续期）');
  // 2) 活动时钟也超过 15 分钟 → 解除忙碌（turn/end 丢失时的空闲兜底仍有效，不会永远判忙）
  const b = makeService({ startedAgoMs: 30 * 60 * 1000, activityAgoMs: 16 * 60 * 1000 });
  eq(b.svc.isConversationBusyV2('private:1', {}), false, '最近活动也超过 15 分钟 → 解除忙碌（空闲兜底仍有效）');
  // 3) 没有活动记录（旧数据/从未有事件）→ 退回按起始时间判忙，与原行为兼容
  const c = makeService({ startedAgoMs: 5 * 60 * 1000, activityAgoMs: null });
  eq(c.svc.isConversationBusyV2('private:1', {}), true, '无活动记录但起始 5 分钟前 → 判忙（兼容）');
  const d = makeService({ startedAgoMs: 16 * 60 * 1000, activityAgoMs: null });
  eq(d.svc.isConversationBusyV2('private:1', {}), false, '无活动记录且起始 16 分钟前 → 解除忙碌（兼容旧兜底）');
  // 4) 真实活动（tool/result 等）把活动时钟刷新后，busy 恢复 true
  const e = makeService({ startedAgoMs: 20 * 60 * 1000, activityAgoMs: 20 * 60 * 1000 });
  eq(e.svc.isConversationBusyV2('private:1', {}), false, '活动也过期 → 不忙');
  e.v2TurnActivityAt.set('sess-1', NOW - 500);
  eq(e.svc.isConversationBusyV2('private:1', {}), true, '刷新活动（模拟 turn.js 收到 tool/result 会话事件）→ 重新判忙');
});

// 5) 源码接线：bridge.js 持有 v2TurnActivityAt 并传给 wakeTimers/turnService、retire 清理；turn.js 在任意回合事件刷新、收尾清理
{
  const bridge = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');
  ok(bridge.includes('const v2TurnActivityAt = new Map();'), 'bridge.js 定义 v2TurnActivityAt（与 v2TurnStartAt 分离，不改变无行动判定）');
  ok(/createWakeTimerService\(\{[\s\S]*?v2TurnStartAt, v2TurnActivityAt, collectors/.test(bridge), 'wakeTimers 注入 v2TurnActivityAt');
  ok(/createTurnService\(\{[\s\S]*?v2TurnActivityAt,/.test(bridge), 'turnService 注入 v2TurnActivityAt');
  ok(/retireSession[\s\S]*?v2TurnStartAt\.delete\(sessionId\);\s*\n\s*v2TurnActivityAt\.delete\(sessionId\);/.test(bridge), 'retireSession 清理 v2TurnActivityAt');
  const turn = fs.readFileSync(path.join(ROOT, 'src/bridge/turn.js'), 'utf8');
  ok(turn.includes('v2TurnActivityAt = null') && turn.includes('if (v2TurnActivityAt) v2TurnActivityAt.set(frame.sessionId, Date.now());'), 'turn.js 任意会话事件刷新活动时钟');
  ok(/v2TurnStartAt\.delete\(frame\.sessionId\);\s*\n\s*v2TurnActivityAt\?\.delete\?\.\(frame\.sessionId\);/.test(turn), 'turn/end 收尾清理活动时钟');
  ok(!/retireSession\([^)]*\)[\s\S]{0,40}turn-timeout/.test(turn) && !bridge.includes("'turn-timeout'"), 'QQ 桥接没有「固定 turn timeout → retire/归档会话」的看门狗');
  ok(bridge.includes('if (!desired?.summary && qqCfg.singleSession !== false) return null;'), 'QQ 自动交接默认关闭（singleSession 默认 true；只有显式 singleSession:false 才回退旧行为）');
  const cfg = fs.readFileSync(path.join(ROOT, 'src/subsystems/config.js'), 'utf8');
  ok(/singleSession: true/.test(cfg), 'subsystems config 默认 singleSession=true（无固定 30/35 万自动交接）');
}

console.log(`✓ test-qq-turn-activity-lease (${checks} checks)`);
