// 四子系统配置归一：默认全关、坏值收敛、未知键保留、旧 config 缺块也能用。
import assert from 'node:assert/strict';
import {
  DEFAULT_SUBSYSTEMS_CONFIG,
  SUBSYSTEM_IDS,
  normalizeSubsystemsConfig,
  subsystemsConfig,
  subsystemEnabled,
} from '../src/subsystems/config.js';
import { normalizeQqConfig } from '../plugins/dsh-genzai-sim-agi/lib/store.js';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

const empty = normalizeSubsystemsConfig(null);
for (const id of SUBSYSTEM_IDS) {
  ok(empty[id].enabled === false, `缺省 ${id}.enabled=false`);
}
ok(empty.main.tickMs === 60000, '主循环 tick 默认 60s');
ok(empty.work.allowedRoots.join(',') === '_work', '工作默认只允许 _work');
ok(empty.work.includeSecretCard === false, '工作默认不读 secret');
ok(empty.work.codeTtlMs === 300000, '验证码默认 5 分钟');
ok(empty.qq.preset === 'qq-chat-v2', 'QQ 默认 preset');
ok(empty.bili.preset === 'genzai-bili', 'B站 默认 preset');
ok(empty.work.preset === 'genzai-work', '工作默认 preset');
ok(empty.paint.preset === 'genzai-paint', '画画默认 preset');
ok(empty.paint.gatewayUrl === 'http://127.0.0.1:8190', '画画默认网关');
ok(empty.paint.outputDir.includes('chengping'), '画画默认成片目录');
ok(empty.main.quietStart === '23:30' && empty.main.quietEnd === '08:30', '主循环安静时段默认');
// P14：上下文/唤醒节奏默认值
ok(empty.main.contextBudgetTokens === 300000, '上下文预算默认 30 万');
ok(empty.qq.contextBudgetTokens === 300000 && empty.bili.contextBudgetTokens === 300000 && empty.paint.contextBudgetTokens === 300000, 'P39：QQ/B站/画画提醒线默认 30 万');
ok(empty.qq.forceAtTokens === 350000 && empty.bili.forceAtTokens === 350000 && empty.paint.forceAtTokens === 350000, 'P39：QQ/B站/画画强制线默认 35 万');
ok(empty.qq.handoffEnabled === true && empty.bili.handoffEnabled === true && empty.paint.handoffEnabled === true, 'P39：QQ/B站/画画交接默认开');
ok(empty.main.wakeCoalesceMs === 60000, '唤醒合并默认 60 秒');
ok(empty.main.turnHardLimitMs === 3600000, '单轮上限默认 60 分钟');
ok(empty.main.innerStaleHours === 6, '内心新鲜度默认 6 小时');

const wild = normalizeSubsystemsConfig({
  futureKey: 123,
  main: { enabled: 'yes', tickMs: 1, dailyMax: 9999, quietStart: '25:99' },
  work: { enabled: true, allowedRoots: [' x ', 'x', '', '_work'], maxFiles: 0, codeTtlMs: 1 },
});
ok(wild.futureKey === 123, '未知键保留（后续版本不丢数据）');
ok(wild.main.enabled === true, '工作开着时主循环强制在线');
ok(normalizeSubsystemsConfig({ qq: { enabled: true } }).main.enabled === true, 'QQ 开着时主循环强制在线');
ok(normalizeSubsystemsConfig({ main: { enabled: false } }).main.enabled === false, '没有子系统时主循环可关');
ok(wild.main.tickMs === 5000, 'tick 下限收敛');
ok(wild.main.dailyMax === 96, 'dailyMax 上限收敛');
ok(wild.main.quietStart === '23:30', '非法时钟回默认');
// P14：新键也走归一，越界回落到上下限
const clamped = normalizeSubsystemsConfig({
  main: { contextBudgetTokens: 1, wakeCoalesceMs: 1, turnHardLimitMs: 1, innerStaleHours: 999 },
  qq: { contextBudgetTokens: 1, forceAtTokens: 0, handoffEnabled: 'no' },
});
ok(clamped.main.contextBudgetTokens === 20000, '上下文预算下限收敛');
const qqClamped = normalizeSubsystemsConfig({ qq: { contextBudgetTokens: 400000, forceAtTokens: 350000 } });
ok(qqClamped.qq.forceAtTokens === 400000, 'P39：QQ 强制线不低于提醒线');
ok(qqClamped.qq.contextBudgetTokens === 400000, 'P39：QQ 提醒线可调高');
ok(clamped.main.wakeCoalesceMs === 5000, '唤醒合并下限收敛');
ok(clamped.main.turnHardLimitMs === 600000, '单轮上限下限收敛');
ok(clamped.main.innerStaleHours === 168, '内心新鲜度上限收敛');
ok(wild.work.enabled === true, '显式 true 生效');
ok(wild.work.allowedRoots.join(',') === 'x,_work', '允许根去重/去空');
ok(wild.work.maxFiles === 1, '文件上限下限收敛');
ok(wild.work.codeTtlMs === 60000, '验证码有效期下限收敛');

ok(subsystemsConfig({ subsystems: { qq: { enabled: true } } }).qq.enabled === true, 'subsystemsConfig 读开');
ok(subsystemEnabled({ subsystems: { bili: { enabled: true } } }, 'bili') === true, 'subsystemEnabled 读开');
ok(subsystemEnabled({}, 'nope') === false, '未知子系统返回 false');

const qq = normalizeQqConfig({ subsystems: { main: { enabled: true } } });
ok(qq.subsystems.main.enabled === true, 'normalizeQqConfig 保留开关');
ok(qq.subsystems.qq.enabled === false, 'normalizeQqConfig 补默认关');
ok(qq.subsystems.work.allowedRoots.join(',') === '_work', 'normalizeQqConfig 补默认允许根');

// 默认常量本身不可变，防止运行时被改。
ok(Object.isFrozen(DEFAULT_SUBSYSTEMS_CONFIG), '默认值对象冻结');

if (failures) {
  console.error(`\n❌ test-subsystems-config 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystems-config 通过');
