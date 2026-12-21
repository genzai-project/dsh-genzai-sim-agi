#!/usr/bin/env node
/**
 * P45-R5：B站 三态按需启停（off 绝对 / ondemand 有单才启、空闲 2–5 分钟停 / always 不停）。
 * 只测纯判定 + supervisor 接线；不启动调度器、不读 data/、不发 B站。
 */
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ON_DEMAND_IDLE_MS, ON_DEMAND_OPEN_STATES, activeCommandsFor, onDemandAuditFor,
  onDemandIdleMs, onDemandPlan, pendingCommandsFor,
} from '../src/subsystems/ondemand.js';
import { subsystemStartDecision } from '../src/subsystems/config.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const now = 1_800_000_000_000;
const ondemandCfg = {
  kernel: { ondemand: true },
  subsystems: { bili: { enabled: false, mode: 'ondemand' } },
};
const alwaysCfg = {
  kernel: { ondemand: true },
  subsystems: { bili: { enabled: true, mode: 'always' } },
};
const offCfg = {
  kernel: { ondemand: true },
  subsystems: { bili: { enabled: false, mode: 'off' } },
};
const planned = { id: 'cmd-bili-1', target: 'bili', state: 'planned' };
const runningCmd = { id: 'cmd-bili-2', target: 'bili', state: 'running' };
const done = { id: 'cmd-bili-3', target: 'bili', state: 'done' };
const draft = { id: 'cmd-bili-4', target: 'bili', state: 'draft' };
const waiting = { id: 'cmd-bili-5', target: 'bili', state: 'waiting_approval' };
const otherTarget = { id: 'cmd-qq-1', target: 'qq', state: 'planned' };

// 0) 常量/工具
ok(ON_DEMAND_IDLE_MS === 180000, '默认空闲 3 分钟');
ok(ON_DEMAND_OPEN_STATES.join(',') === 'planned,running', '只有 planned/running 算有单');
ok(onDemandIdleMs({ kernel: { ondemandIdleMs: 1000 } }) === 120000, '空闲下限 clamp 2 分钟');
ok(onDemandIdleMs({ kernel: { ondemandIdleMs: 999999 } }) === 300000, '空闲上限 clamp 5 分钟');
ok(onDemandIdleMs({ kernel: { ondemandIdleMs: 240000 } }) === 240000, '区间内保留 4 分钟');
ok(pendingCommandsFor([planned, done, draft, waiting, otherTarget], 'bili').map((item) => item.id).join(',') === 'cmd-bili-1',
  'pendingCommandsFor 只留 planned/running + 自己的 target');
ok(activeCommandsFor([planned, done, draft], 'bili').length === 2, 'activeCommandsFor 不把 done 当活');

// 1) off 绝对：enabled=false（主人关）不启动
const off = onDemandPlan({ config: offCfg, id: 'bili', commands: [planned], switches: { bili: true }, running: false, now });
ok(off.ok === false && off.code === 'SUBSYSTEM_SWITCH_OFF', 'off：返回 SUBSYSTEM_SWITCH_OFF');
ok(off.mode === 'off' && off.shouldRun === false, 'off：绝不启动');
const offRunning = onDemandPlan({ config: offCfg, id: 'bili', commands: [], switches: { bili: true }, running: true, now });
ok(offRunning.shouldStop === true, 'off：已经在跑就停');
const startOff = subsystemStartDecision(offCfg, 'bili');
ok(startOff.ok === false && startOff.code === 'SUBSYSTEM_SWITCH_OFF', '路由层 start 对 off 同样拒绝');

// 2) ondemand：有已派单命令才起；收口后空闲 2–5 分钟停
const idle = onDemandPlan({ config: ondemandCfg, id: 'bili', commands: [], switches: { bili: false }, running: false, now });
ok(idle.ok === true && idle.reason === 'idle' && idle.shouldRun === false, 'ondemand 没单不起');
const withDraft = onDemandPlan({ config: ondemandCfg, id: 'bili', commands: [draft, waiting], switches: {}, running: false, now });
ok(withDraft.shouldRun === false, '草稿/待批不拉起 B站');
const withPlanned = onDemandPlan({ config: ondemandCfg, id: 'bili', commands: [planned], switches: {}, running: false, now });
ok(withPlanned.shouldRun === true && withPlanned.reason === 'command-pending', 'ondemand 有 planned 命令 → 自动启动');
ok(withPlanned.open.join(',') === 'cmd-bili-1', '计划带上命令 id');
const withRunning = onDemandPlan({ config: ondemandCfg, id: 'bili', commands: [runningCmd], switches: {}, running: true, now });
ok(withRunning.reason === 'command-pending' && withRunning.shouldStop === false, '命令 running 期间不停');
const idleWait = onDemandPlan({ config: ondemandCfg, id: 'bili', commands: [done], switches: {}, running: true, lastActiveAt: now - 60_000, now });
ok(idleWait.shouldStop === false && idleWait.reason === 'idle-wait', '收口 1 分钟仍在宽限内');
const idleStop = onDemandPlan({ config: ondemandCfg, id: 'bili', commands: [done], switches: {}, running: true, lastActiveAt: now - 180_000, now });
ok(idleStop.shouldStop === true && idleStop.reason === 'idle-timeout', '收口空闲 3 分钟 → 自动停');
const auditStart = onDemandAuditFor({ id: 'bili', plan: withPlanned, started: true });
ok(auditStart?.action === 'subsystem-autostart' && auditStart.subsystem === 'bili' && auditStart.commands.join(',') === 'cmd-bili-1',
  '自动启动审计带 id/命令，不带 token');
const auditStop = onDemandAuditFor({ id: 'bili', plan: idleStop, stopped: true });
ok(auditStop?.action === 'subsystem-autostop' && auditStop.idleMs === 180000, '自动停止审计带 idleMs');
ok(onDemandAuditFor({ id: 'bili', plan: withPlanned, started: false }) === null, '没真启动不写 autostart');
ok(onDemandAuditFor({ id: 'bili', plan: idle, stopped: true }) === null, '不是空闲停不写 autostop');
const auditText = JSON.stringify([auditStart, auditStop]);
ok(!/token|secret|cookie/i.test(auditText), '审计不含 token/secret/cookie');

// 3) always：保持运行，不自动停
const alwaysIdle = onDemandPlan({ config: alwaysCfg, id: 'bili', commands: [], switches: { bili: true }, running: false, now });
ok(alwaysIdle.shouldRun === true && alwaysIdle.reason === 'always', 'always 没单也启动');
const alwaysRunning = onDemandPlan({ config: alwaysCfg, id: 'bili', commands: [], switches: { bili: true }, running: true, lastActiveAt: now - 999_999, now });
ok(alwaysRunning.shouldStop === false, 'always 空闲很久也不自动停');
ok(onDemandAuditFor({ id: 'bili', plan: alwaysRunning, stopped: true }) === null, 'always 不写按需停审计');

// 4) flag 关 = 现状：只认 enabled
const legacy = onDemandPlan({
  config: { kernel: { ondemand: false }, subsystems: { bili: { enabled: false, mode: 'ondemand' } } },
  id: 'bili', commands: [planned], switches: { bili: false }, running: false, now,
});
ok(legacy.reason === 'legacy' && legacy.shouldRun === false, 'ondemand flag 关时不自动启动（现状）');
const legacyOn = onDemandPlan({
  config: { kernel: { ondemand: false }, subsystems: { bili: { enabled: true, mode: 'always' } } },
  id: 'bili', commands: [], switches: { bili: true }, running: false, now,
});
ok(legacyOn.shouldRun === true, 'flag 关 + 开关开 → 保持旧启动');

// 5) supervisor/路由接线
const supervisorSrc = readSupervisorSource(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/subsystems'));
ok(supervisorSrc.includes('onDemandPlan(') && supervisorSrc.includes('onDemandAuditFor('), 'supervisor 调 onDemandPlan/审计');
ok(supervisorSrc.includes("bili: biliDispatchOn"), '只有调度在跑才派 B站 命令');
ok(supervisorSrc.includes('lastActiveAt'), 'supervisor 维护 B站 空闲计时');
const routeSrc = fs.readFileSync(path.join(root, 'src/bridge/routes/subsystems.js'), 'utf8');
ok(routeSrc.includes('subsystemStartDecision(getCfg(), target)'), '路由 start 走三态闸门');

if (failures) {
  console.error(`\n❌ test-bili-on-demand 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-bili-on-demand 通过');
