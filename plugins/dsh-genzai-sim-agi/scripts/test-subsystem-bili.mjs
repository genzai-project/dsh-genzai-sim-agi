// R6：B站 开关成为调度唯一启停入口；关掉停调度；没登录时不每 5 秒重试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../lib/subsystems/supervisor.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-bili-subsystem-'));
try {
  let config = {
    admin: { displayName: '主人' },
    subsystems: {
      main: { enabled: false }, qq: { enabled: false },
      bili: { enabled: true }, work: { enabled: false },
    },
  };
  let schedulerStatus = { running: false, lastError: null, reason: 'disabled', sessionId: null, lastTickAt: null };
  let starts = 0;
  let stops = 0;
  let startResult = { running: true, sessionId: 'bili-1', agentPreset: 'genzai-bili' };
  const supervisor = createSubsystemSupervisor({
    ctx: { get: () => null },
    dshHome: tmp,
    readQqConfig: () => ({ config }),
    readCurrentCharacter: () => ({ id: 'c1', name: '测试', dir: tmp }),
    characterPaths: () => ({ dir: tmp }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    getSchedulerStatus: () => schedulerStatus,
    startBiliScheduler: () => {
      starts += 1;
      if (startResult.running) schedulerStatus = { running: true, lastError: null, reason: '', sessionId: 'bili-1', lastTickAt: null, agentPreset: 'genzai-bili' };
      else schedulerStatus = { running: false, lastError: startResult.lastError || null, reason: startResult.reason || 'failed', sessionId: null, lastTickAt: null };
      return startResult;
    },
    stopBiliScheduler: () => {
      stops += 1;
      schedulerStatus = { running: false, lastError: null, reason: 'switch-off', sessionId: null, lastTickAt: null };
      return { ok: true, wasRunning: true };
    },
  });

  await supervisor.reconcile();
  ok(starts === 1, 'B站 开关打开后启动调度');
  ok(supervisor.status().bili.running === true, '状态 running=true');
  // 状态同步在下一次 reconcile 读 schedulerStatus；再对一次，模拟宿主 5 秒循环。
  await supervisor.reconcile();
  // R18：scheduler 的 sessionId 必须进 state.sessions.bili（R17.2 传错参数，永远写不进去）。
  const stateFile = path.join(tmp, 'subsystems', 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  ok(state.sessions?.bili === 'bili-1', 'bili 会话写进状态表', JSON.stringify(state.sessions));
  ok(supervisor.status().bili.sessionId === 'bili-1', 'status 能读到 bili sessionId');

  config = { ...config, subsystems: { ...config.subsystems, bili: { enabled: false } } };
  await supervisor.reconcile();
  ok(stops === 1, 'B站 开关关掉后停调度');
  ok(supervisor.status().bili.running === false, '关掉后状态 running=false');

  // 旧运行态：开关关但调度还在跑，reconcile 应该停掉
  schedulerStatus = { running: true, lastError: null, reason: '', sessionId: 'legacy', lastTickAt: null };
  await supervisor.reconcile();
  ok(stops === 2, '旧运行态也会被开关关掉');
  ok(supervisor.status().bili.running === false, '旧运行态清掉');

  // 没登录：开关开但起不来，60 秒内不重复尝试
  config = { ...config, subsystems: { ...config.subsystems, bili: { enabled: true } } };
  startResult = { running: false, lastError: '', reason: 'not-logged-in' };
  await supervisor.reconcile();
  const afterFail = starts;
  ok(supervisor.status().bili.error.includes('not-logged-in'), '启动失败原因进状态', JSON.stringify(supervisor.status().bili));
  await supervisor.reconcile();
  ok(starts === afterFail, '失败后 60 秒内不重复启动');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystem-bili 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-bili 通过');
