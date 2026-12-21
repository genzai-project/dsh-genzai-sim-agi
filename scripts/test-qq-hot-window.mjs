#!/usr/bin/env node
/** P45-R4：主人私聊 3 分钟热窗口（默认/边界/回复检查；群聊不变）。 */
import assert from 'node:assert/strict';
import { ownerHotWindowMs, isOwnerPrivateKey } from '../src/subsystems/config.js';
import { createWakeTimerService } from '../src/bridge/wake-timers.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(ownerHotWindowMs({}) === 180000, '默认 180000（3 分钟）');
ok(ownerHotWindowMs({ socialV2: { wake: { ownerHotWindowMs: 300000 } } }) === 300000, '可配 300000');
ok(ownerHotWindowMs({ socialV2: { wake: { ownerHotWindowMs: 1000 } } }) === 30000, '下限 30000');
ok(ownerHotWindowMs({ socialV2: { wake: { ownerHotWindowMs: 9999999 } } }) === 600000, '上限 600000');
ok(ownerHotWindowMs({ socialV2: { wake: { ownerHotWindowMs: 'bad' } } }) === 180000, '非法值回默认');
ok(isOwnerPrivateKey('private:10001', { ownerQQ: '10001' }) === true, 'owner private 命中');
ok(isOwnerPrivateKey('private:20002', { ownerQQ: '10001' }) === false, '别人私聊不命中');
ok(isOwnerPrivateKey('group:10001', { ownerQQ: '10001' }) === false, '群聊不命中');
ok(isOwnerPrivateKey('private:10001', {}) === false, '没配 ownerQQ 不命中');

function replyCheckDelay(key) {
  const st = { recentMessages: [], wakeConfig: {} };
  let delay = null;
  const svc = createWakeTimerService({
    getCfg: () => ({ ownerQQ: '10001', socialV2: { enabled: true, autoReplyCheckMs: 30000, wake: { ownerHotWindowMs: 180000 } } }),
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => ({ paused: false, conversations: new Map([[key, st]]) }),
    getSocialV2State: () => st,
    getState: () => ({ sessions: {} }),
    getPromptQueues: () => new Map(),
    pendingWakeKeys: new Set(),
    v2TurnStartAt: new Map(),
    collectors: new Map(),
    turnLeaseNoted: new Set(),
    TURN_BUSY_LEASE_MS: 600000,
    sendWakePromptV2: async () => {},
    closureSuppressesWake: () => false,
    isSessionAllowedInCurrentMode: () => true,
    qqSendChannelStatus: () => ({ ok: true }),
    ensureWakeableV2: () => {},
    log: () => {},
    setTimeout: (fn, ms) => { delay = ms; return { unref() {} }; },
    clearTimeout: () => {},
  });
  svc.scheduleReplyCheckV2(key);
  return delay;
}

ok(replyCheckDelay('private:10001') === 180000, 'owner 回复检查推迟到热窗口 180000');
ok(replyCheckDelay('group:1') === 30000, '群聊回复检查仍 30000（不变）');
ok(replyCheckDelay('private:20002') === 30000, '别人私聊仍 30000（不变）');

if (failures) {
  console.error(`\n❌ test-qq-hot-window 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-hot-window 通过');
