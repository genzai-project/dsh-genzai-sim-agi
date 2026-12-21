#!/usr/bin/env node
/**
 * P45-R7：工作三态按需（off 绝对 / ondemand 有任务才起、任务收口/阶段停后停 / always 现有生命周期）。
 * 关键：work 是一任务一会话，阶段之间不能因“没有 planned/running”被按需停掉。
 */
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onDemandPlan, pendingCommandsFor } from '../src/subsystems/ondemand.js';
import { subsystemStartDecision } from '../src/subsystems/config.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const now = 1_800_000_000_000;
const WORK_OPEN = ['draft', 'reviewed', 'owner_approved', 'planned', 'main_approved', 'running', 'waiting_approval'];
const ondemandCfg = { kernel: { ondemand: true }, subsystems: { work: { enabled: false, mode: 'ondemand' } } };
const alwaysCfg = { kernel: { ondemand: true }, subsystems: { work: { enabled: true, mode: 'always' } } };
const offCfg = { kernel: { ondemand: true }, subsystems: { work: { enabled: false, mode: 'off' } } };
const cmd = (state) => ({ id: `cmd-work-${state}`, target: 'work', state });

// 1) off 绝对
const off = onDemandPlan({ config: offCfg, id: 'work', commands: [cmd('draft')], switches: { work: true }, openStates: WORK_OPEN, now });
ok(off.ok === false && off.code === 'SUBSYSTEM_SWITCH_OFF' && off.shouldRun === false, 'work off：start 被拒');
ok(subsystemStartDecision(offCfg, 'work')?.code === 'SUBSYSTEM_SWITCH_OFF', '路由层 start 对 work off 同样拒绝');

// 2) ondemand：任意未收口阶段都算有任务（不只 planned/running）
for (const state of WORK_OPEN) {
  const plan = onDemandPlan({ config: ondemandCfg, id: 'work', commands: [cmd(state)], switches: {}, openStates: WORK_OPEN, now });
  ok(plan.openCount === 1 && plan.shouldRun === true, `ondemand 有 ${state} 任务 → 启动`);
}
const done = onDemandPlan({ config: ondemandCfg, id: 'work', commands: [cmd('done')], switches: {}, openStates: WORK_OPEN, now });
ok(done.openCount === 0 && done.shouldRun === false, '任务收口（done）后不新起');
const genericDraft = onDemandPlan({ config: ondemandCfg, id: 'work', commands: [cmd('draft')], switches: {}, now });
ok(genericDraft.openCount === 0, '默认 planned/running 规则不被 work 污染（paint/bili 仍只认 planned/running）');
ok(pendingCommandsFor([cmd('draft'), cmd('planned'), cmd('done')], 'work', WORK_OPEN).map((item) => item.state).join(',') === 'draft,planned',
  'pendingCommandsFor 支持自定义开放阶段');

// 阶段之间不按空闲停：running 时即使没有 planned/running 也保持（supervisor 不调用 shouldStop）
const between = onDemandPlan({ config: ondemandCfg, id: 'work', commands: [cmd('reviewed')], switches: {}, running: true, openStates: WORK_OPEN, now });
ok(between.shouldRun === false && between.openCount === 1, 'reviewed 阶段：会话保持（openCount>0），不会再起');
const idleNoWork = onDemandPlan({ config: ondemandCfg, id: 'work', commands: [], switches: {}, running: true, lastActiveAt: now - 999_999, openStates: WORK_OPEN, now });
ok(idleNoWork.shouldStop === true, '任务真的收口后 onDemandPlan 给出停止信号（由 stopWork 处理）');

// 3) always：保持现有生命周期
const always = onDemandPlan({ config: alwaysCfg, id: 'work', commands: [cmd('draft')], switches: { work: true }, openStates: WORK_OPEN, now });
ok(always.shouldRun === true && always.reason === 'always', 'work always 按现有生命周期起');

// 4) flag 关 = 现状
const legacy = onDemandPlan({
  config: { kernel: { ondemand: false }, subsystems: { work: { enabled: false, mode: 'ondemand' } } },
  id: 'work', commands: [cmd('draft')], switches: { work: false }, openStates: WORK_OPEN, now,
});
ok(legacy.reason === 'legacy' && legacy.shouldRun === false, 'ondemand flag 关时 work 不自动启动');

// 5) supervisor 接线与阶段生命周期
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const supervisorSrc = readSupervisorSource(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/subsystems'));
ok(supervisorSrc.includes("openStates: workOpenStates"), 'reconcileWork 把工作开放阶段交给 onDemandPlan');
ok(!supervisorSrc.includes("stopWork('idle-timeout')"), '工作没有按空闲停（阶段之间不打断）');
ok(supervisorSrc.includes("action: 'subsystem-autostart'") && supervisorSrc.includes("subsystem: 'work'"), '工作 autostart 审计');
ok(supervisorSrc.includes("action: 'subsystem-autostop'") && supervisorSrc.includes("'task-finished', 'stalled', 'review-rejected'"), '工作收口/阶段停 autostop 审计');
for (const phase of ["phase === 'review' && current.state === 'reviewed'", "phase === 'plan' && current.state === 'planned'",
  "phase === 'code' && current.state === 'main_approved'", "phase === 'danger' && current.state === 'main_approved'"]) {
  ok(supervisorSrc.includes(phase), `阶段推进保留：${phase}`);
}
ok(supervisorSrc.includes('workPendingNow') && supervisorSrc.includes('workOnDemandNow'), 'needsBridge 覆盖 work ondemand');
ok(supervisorSrc.includes('config: cfg') && supervisorSrc.includes('buildWorkPhasePrompt'), '工作提示词带 config 进 overlay');

if (failures) {
  console.error(`\n❌ test-work-on-demand 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-work-on-demand 通过');
