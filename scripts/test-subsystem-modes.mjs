// P45-R2：三态 off/ondemand/always 迁移（dry-run）+ desired 冲突清理 + off 绝对。
import {
  DEFAULT_SUBSYSTEMS_CONFIG, SUBSYSTEM_IDS, SUBSYSTEM_MODES, normalizeMode, normalizeSubsystemsConfig,
  subsystemMode, subsystemStartDecision, planSubsystemModeMigration, planDesiredConflictCleanup,
} from '../src/subsystems/config.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

ok(SUBSYSTEM_MODES.join(',') === 'off,ondemand,always', '三态只有三个值');
ok(normalizeMode('ondemand', true) === 'ondemand', 'enabled=true + 显式 ondemand 保留');
ok(normalizeMode('always', true) === 'always', 'enabled=true + 显式 always 保留');
ok(normalizeMode('', false) === 'off' && normalizeMode('', true) === 'always', '旧 enabled false→off / true→always');
ok(normalizeMode('off', true) === 'always', 'enabled=true + mode=off 按开关修成 always（R10-fix）');
ok(normalizeMode('ondemand', false) === 'ondemand' && normalizeMode('always', false) === 'always', '显式三态在 enabled=false 下也保留');
ok(normalizeMode('bogus', true) === 'always', '非法 mode 回落到 enabled');

const cfg = normalizeSubsystemsConfig({
  main: { enabled: true, mode: 'always' },
  qq: { enabled: false, mode: 'ondemand' },
  bili: { enabled: true },
});
ok(cfg.main.mode === 'always' && cfg.qq.mode === 'ondemand' && cfg.bili.mode === 'always', '归一保留三态');
ok(subsystemMode({ subsystems: { work: { mode: 'ondemand' } } }, 'work') === 'ondemand', 'subsystemMode 读三态');
ok(subsystemMode({ subsystems: {} }, 'nope') === 'off', '未知子系统 off');

const startOff = subsystemStartDecision({ subsystems: { work: { enabled: false, mode: 'off' } } }, 'work');
ok(startOff.ok === false && startOff.code === 'SUBSYSTEM_SWITCH_OFF', 'off 绝对：start 被拒');
const startOn = subsystemStartDecision({ subsystems: { work: { mode: 'ondemand' } } }, 'work');
ok(startOn.ok === true && startOn.autostart === true, 'ondemand 允许按需启动');
const startAlways = subsystemStartDecision({ subsystems: { work: { mode: 'always' } } }, 'work');
ok(startAlways.ok === true && startAlways.autostart === false, 'always 不自动启停');
// P45-R6：画画复用同一套三态闸门。
const paintOndemand = subsystemStartDecision({ subsystems: { paint: { enabled: false, mode: 'ondemand' } } }, 'paint');
ok(paintOndemand.ok === true && paintOndemand.autostart === true, 'paint ondemand 允许按需启动');
const paintOff = subsystemStartDecision({ subsystems: { paint: { enabled: false, mode: 'off' } } }, 'paint');
ok(paintOff.ok === false && paintOff.code === 'SUBSYSTEM_SWITCH_OFF', 'paint off 绝对（enabled=false）');
const paintLegacy = subsystemStartDecision({ subsystems: { paint: { enabled: true, mode: 'off' } } }, 'paint');
ok(paintLegacy.ok === true && paintLegacy.mode === 'always', 'enabled=true/mode=off 按开关修成 always');
ok(normalizeSubsystemsConfig({ paint: { enabled: false, mode: 'ondemand' } }).paint.mode === 'ondemand', 'paint mode 归一保留 ondemand');
// P45-R7：工作复用同一套三态闸门（21 段旧布局/任务一会话）。
const workOndemand = subsystemStartDecision({ subsystems: { work: { enabled: false, mode: 'ondemand' } } }, 'work');
ok(workOndemand.ok === true && workOndemand.autostart === true, 'work ondemand 允许按需启动');
const workOff = subsystemStartDecision({ subsystems: { work: { enabled: false, mode: 'off' } } }, 'work');
ok(workOff.ok === false && workOff.code === 'SUBSYSTEM_SWITCH_OFF', 'work off 绝对（enabled=false）');

const migration = planSubsystemModeMigration({
  main: { enabled: true },
  qq: { enabled: false },
  bili: { enabled: true, mode: 'ondemand' },
});
ok(migration.dryRun === true && migration.changed === true, '迁移是 dry-run 且有变化');
ok(migration.entries.length === SUBSYSTEM_IDS.length && SUBSYSTEM_IDS.includes('wechat'), '迁移覆盖全部子系统（含微信，P73-S2 起 6 个）');
ok(migration.entries.find((item) => item.id === 'main')?.to === 'always', 'main true→always');
ok(migration.entries.find((item) => item.id === 'main')?.enabledTo === true, 'always/ondemand 同步 enabled=true');
ok(migration.entries.find((item) => item.id === 'bili')?.action === 'keep', '已是三态则 keep');
ok(planSubsystemModeMigration({}).changes.length === SUBSYSTEM_IDS.length, `缺省配置补 ${SUBSYSTEM_IDS.length} 条 mode=off（含微信）`);
ok(planSubsystemModeMigration({}).entries.every((item) => item.to === 'off'), '缺省全部 off');

const cleanup = planDesiredConflictCleanup({
  desired: { targets: { work: { desired: true, by: 'main' }, bili: { desired: true }, paint: { desired: false } } },
  subsystems: { work: { enabled: false }, bili: { mode: 'ondemand' }, paint: { enabled: false } },
});
ok(cleanup.dryRun === true && cleanup.count === 1, '只清 desired=true 且 off 的项');
ok(cleanup.clear[0]?.id === 'work', 'work 冲突被列出');
ok(!cleanup.clear.some((item) => item.id === 'bili'), 'ondemand 不算冲突');
ok(!cleanup.clear.some((item) => item.id === 'paint'), 'desired=false 不动');

ok(DEFAULT_SUBSYSTEMS_CONFIG.main.mode === 'off', '默认 main.mode=off');

if (failures) {
  console.error(`\n❌ test-subsystem-modes 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-modes 通过');
