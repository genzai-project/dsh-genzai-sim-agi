// 规划闹钟宿主调度器：到点只叫醒、静默/日上限、失败重试、响过清空。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPlanAlarmService, normalizePlanAlarmConfig, inQuietHours } from '../plugins/dsh-genzai-sim-agi/lib/plan-alarms.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-plan-alarm-'));
const stateFile = path.join(temp, 'plan-alarms.json');
let now = Date.parse('2026-11-14T10:00:00+08:00');
const calls = [];
const actions = [];
let plans = [
  { id: 'p1', text: '记得浇花', layer: 'medium', status: 'open', importance: 7, alarmAt: '2026-11-14T09:00:00+08:00' },
];
let bridgeOk = true;
const service = createPlanAlarmService({
  innerStateService: {
    snapshot: () => ({ ok: true, state: { plans: { short: [], medium: plans, long: [] } } }),
    action: (id, body) => {
      actions.push({ id, body });
      if (body.action === 'alarm-fired') plans = plans.map((p) => (p.id === body.id ? { ...p, alarmAt: '', alarmLastFiredAt: body.at } : p));
      return { ok: true };
    },
  },
  readCurrentCharacter: () => ({ id: 'c1', name: '测试' }),
  readQqConfig: () => ({ config: { ownerQQ: '10001', characterHome: { planAlarms: { quietStart: '23:30', quietEnd: '08:30', dailyMax: 1 } } } }),
  bridgeStatus: async () => ({ running: true }),
  callBridge: async (p, opts) => {
    calls.push({ path: p, body: opts?.body });
    return bridgeOk ? { ok: true, status: 200, data: { ok: true, sessionId: 's1' } } : { ok: false, status: 409, data: { ok: false, error: '主人正在聊天' } };
  },
  stateFile,
  log: () => {},
  now: () => now,
});

try {
  assert.deepEqual(normalizePlanAlarmConfig({ dailyMax: 99, quietStart: '25:00' }), {
    enabled: true, quietStart: '23:30', quietEnd: '08:30', dailyMax: 24,
  }, '配置 clamp');
  assert.equal(inQuietHours(Date.parse('2026-11-14T23:45:00+08:00'), normalizePlanAlarmConfig(null)), true);
  assert.equal(inQuietHours(Date.parse('2026-11-14T07:00:00+08:00'), normalizePlanAlarmConfig(null)), true);
  assert.equal(inQuietHours(Date.parse('2026-11-14T10:00:00+08:00'), normalizePlanAlarmConfig(null)), false);

  // 10:00 已经过了 09:00 的闹钟：只叫醒，不发送。
  const fired = await service.tick();
  assert.equal(fired.ok, true, JSON.stringify(fired));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/plan-alarms/wake');
  assert.equal(calls[0].body.key, 'private:10001');
  assert.equal(calls[0].body.text, '记得浇花');
  assert.ok(actions.some((a) => a.body.action === 'alarm-fired' && a.body.id === 'p1'), '成功后回写 alarm-fired');
  assert.equal(plans[0].alarmAt, '', '响过清空');

  // 同一天已有一次，日上限 1：不再叫。
  const capped = await service.tick();
  assert.equal(capped.skipped, 'daily-max', JSON.stringify(capped));

  // 新的一天 + 失败：保留闹钟，记 error + 退避。
  now = Date.parse('2026-11-15T10:00:00+08:00');
  plans = [{ id: 'p2', text: '失败测试', layer: 'short', status: 'open', importance: 5, alarmAt: '2026-11-15T09:00:00+08:00' }];
  bridgeOk = false;
  const failed = await service.tick();
  assert.equal(failed.ok, false);
  assert.ok(actions.some((a) => a.body.action === 'alarm-error' && a.body.id === 'p2'), '失败记 alarm-error');
  const retry = await service.tick();
  assert.equal(retry.skipped, 'none', '重试窗口内不再打桥接');
  assert.equal(calls.filter((c) => c.body.planId === 'p2').length, 1);

  // 静默时段：不叫。
  now = Date.parse('2026-11-15T23:45:00+08:00');
  const quiet = await service.tick();
  assert.equal(quiet.skipped, 'quiet', JSON.stringify(quiet));

  assert.ok(fs.existsSync(stateFile), '状态文件应落盘');

  // R4：主循环在跑时优先叫醒主循环；只有主循环不可用才回落 QQ 私聊。
  {
    const temp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-plan-alarm-main-'));
    const stateFile2 = path.join(temp2, 'plan-alarms.json');
    const mainWakes = [];
    const bridgeCalls = [];
    let mainOk = true;
    let plans2 = [{ id: 'mp1', text: '主循环优先', layer: 'short', status: 'open', importance: 5, alarmAt: '2026-11-16T09:00:00+08:00' }];
    const actions2 = [];
    now = Date.parse('2026-11-16T10:00:00+08:00');
    const service2 = createPlanAlarmService({
      innerStateService: {
        snapshot: () => ({ ok: true, state: { plans: { short: plans2, medium: [], long: [] } } }),
        action: (id, body) => { actions2.push(body); return { ok: true }; },
      },
      readCurrentCharacter: () => ({ id: 'c2', name: '测试' }),
      readQqConfig: () => ({ config: { ownerQQ: '10001', characterHome: { planAlarms: { quietStart: '23:30', quietEnd: '08:30', dailyMax: 8 } } } }),
      bridgeStatus: async () => ({ running: true }),
      callBridge: async (p, opts) => { bridgeCalls.push({ path: p, body: opts?.body }); return { ok: true, data: { ok: true, sessionId: 'qq-1' } }; },
      wakeMain: async (payload) => {
        mainWakes.push(payload);
        return mainOk ? { ok: true, delivered: true, sessionId: 'main-1' } : { ok: false, error: 'main down', fallback: true };
      },
      stateFile: stateFile2,
      log: () => {},
      now: () => now,
    });
    try {
      const first = await service2.tick();
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(mainWakes.length, 1, '主循环优先');
      assert.equal(mainWakes[0].reason, 'plan');
      assert.equal(mainWakes[0].bypassLimits, true);
      assert.equal(bridgeCalls.length, 0, '主循环接住时不再回落 QQ');
      assert.ok(actions2.some((a) => a.action === 'alarm-fired'), '主循环叫醒也回写 alarm-fired');
      mainOk = false;
      plans2 = [{ id: 'mp2', text: '回落 QQ', layer: 'short', status: 'open', importance: 5, alarmAt: '2026-11-17T09:00:00+08:00' }];
      now = Date.parse('2026-11-17T10:00:00+08:00');
      const second = await service2.tick();
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.equal(bridgeCalls.length, 1, '主循环不可用时回落 QQ');
      assert.equal(bridgeCalls[0].body.key, 'private:10001');
    } finally {
      service2.stop();
      fs.rmSync(temp2, { recursive: true, force: true });
    }
  }

  console.log('✓ test-plan-alarms');
} finally {
  service.stop();
  fs.rmSync(temp, { recursive: true, force: true });
}
