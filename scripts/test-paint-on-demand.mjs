#!/usr/bin/env node
/**
 * P45-R6：画画三态按需（off 绝对 / ondemand 有单才起、收口空闲停 / always 不停）。
 * 纯判定 + supervisor 接线；不启动画画会话、不连网关、不读 data/。
 */
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  onDemandAuditFor, onDemandIdleMs, onDemandPlan, pendingCommandsFor,
} from '../src/subsystems/ondemand.js';
import { subsystemStartDecision } from '../src/subsystems/config.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const now = 1_800_000_000_000;
const ondemandCfg = { kernel: { ondemand: true }, subsystems: { paint: { enabled: false, mode: 'ondemand' } } };
const alwaysCfg = { kernel: { ondemand: true }, subsystems: { paint: { enabled: true, mode: 'always' } } };
const offCfg = { kernel: { ondemand: true }, subsystems: { paint: { enabled: false, mode: 'off' } } };
const planned = { id: 'cmd-paint-1', target: 'paint', state: 'planned' };
const running = { id: 'cmd-paint-2', target: 'paint', state: 'running' };
const done = { id: 'cmd-paint-3', target: 'paint', state: 'done' };
const draft = { id: 'cmd-paint-4', target: 'paint', state: 'draft' };

ok(onDemandIdleMs({ kernel: { ondemandIdleMs: 1000 } }) === 120000, '空闲下限 clamp 2 分钟');
ok(pendingCommandsFor([planned, running, done, draft], 'paint').map((item) => item.id).join(',') === 'cmd-paint-1,cmd-paint-2',
  'paint 只把 planned/running 当活');

// 1) off 绝对：enabled=false（主人关）不启动；在跑就停
const off = onDemandPlan({ config: offCfg, id: 'paint', commands: [planned], switches: { paint: true }, running: false, now });
ok(off.ok === false && off.code === 'SUBSYSTEM_SWITCH_OFF' && off.shouldRun === false, 'paint off：start 被拒');
ok(subsystemStartDecision(offCfg, 'paint')?.code === 'SUBSYSTEM_SWITCH_OFF', '路由层 start 对 paint off 同样拒绝');
const offRunning = onDemandPlan({ config: offCfg, id: 'paint', commands: [], switches: { paint: true }, running: true, now });
ok(offRunning.shouldStop === true, 'paint off：在跑就停');

// 2) ondemand：有单才起；收口空闲 180s 停
const idle = onDemandPlan({ config: ondemandCfg, id: 'paint', commands: [], switches: { paint: false }, running: false, now });
ok(idle.shouldRun === false && idle.reason === 'idle', 'paint ondemand 没单不起');
const withPlanned = onDemandPlan({ config: ondemandCfg, id: 'paint', commands: [planned], switches: {}, running: false, now });
ok(withPlanned.shouldRun === true && withPlanned.reason === 'command-pending', 'paint 有 planned 命令 → 自动启动');
const withDraft = onDemandPlan({ config: ondemandCfg, id: 'paint', commands: [draft], switches: {}, running: false, now });
ok(withDraft.shouldRun === false, '草稿不拉起画画');
const idleWait = onDemandPlan({ config: ondemandCfg, id: 'paint', commands: [done], switches: {}, running: true, lastActiveAt: now - 60_000, now });
ok(idleWait.shouldStop === false && idleWait.reason === 'idle-wait', 'paint 收口 1 分钟仍在宽限内');
const idleStop = onDemandPlan({ config: ondemandCfg, id: 'paint', commands: [done], switches: {}, running: true, lastActiveAt: now - 180_000, now });
ok(idleStop.shouldStop === true && idleStop.reason === 'idle-timeout', 'paint 收口空闲 3 分钟 → 自动停');
ok(onDemandAuditFor({ id: 'paint', plan: withPlanned, started: true })?.action === 'subsystem-autostart', 'paint autostart 审计');
ok(onDemandAuditFor({ id: 'paint', plan: idleStop, stopped: true })?.action === 'subsystem-autostop', 'paint autostop 审计');

// 3) always：不自动停
const alwaysIdle = onDemandPlan({ config: alwaysCfg, id: 'paint', commands: [], switches: { paint: true }, running: false, now });
ok(alwaysIdle.shouldRun === true && alwaysIdle.reason === 'always', 'paint always 没单也保持');
const alwaysRunning = onDemandPlan({ config: alwaysCfg, id: 'paint', commands: [], switches: { paint: true }, running: true, lastActiveAt: now - 999_999, now });
ok(alwaysRunning.shouldStop === false, 'paint always 不让按需停');
ok(onDemandAuditFor({ id: 'paint', plan: alwaysRunning, stopped: true }) === null, 'always 不写按需停审计');

// 4) flag 关 = 现状
const legacy = onDemandPlan({
  config: { kernel: { ondemand: false }, subsystems: { paint: { enabled: false, mode: 'ondemand' } } },
  id: 'paint', commands: [planned], switches: { paint: false }, running: false, now,
});
ok(legacy.reason === 'legacy' && legacy.shouldRun === false, 'ondemand flag 关时 paint 不自动启动');

// 5) supervisor 接线
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const supervisorSrc = readSupervisorSource(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/subsystems'));
ok(supervisorSrc.includes("id: 'paint'"), 'supervisor 对 paint 调 onDemandPlan');
ok(supervisorSrc.includes("stopPaint(ondemand && paintPlan.shouldStop ? 'idle-timeout' : 'task-finished')"), 'paint 收口空闲停/任务完成停分开');
ok(supervisorSrc.includes("onDemandAuditFor({ id: 'paint'"), 'paint 写按需审计');
ok(supervisorSrc.includes('paintPendingNow') && supervisorSrc.includes('paintOnDemandNow'), 'needsBridge 覆盖 paint ondemand');
const runtimeSrc = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/subsystems/paint-runtime.js'), 'utf8');
ok(runtimeSrc.includes('spineEnabledFor(config, \'paint\')'), 'paint-runtime 受 spine flag 控制');

if (failures) {
  console.error(`\n❌ test-paint-on-demand 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-paint-on-demand 通过');
