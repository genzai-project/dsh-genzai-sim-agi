// P39-R6：多子系统交接槽 + 权限 + 轻量兜底摘要。
import { readSupervisorSource } from './lib/supervisor-source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  patchDesiredHandoff, readDesiredHandoff, clearDesiredHandoff, readDesired,
} from '../src/subsystems/state.js';
import { buildLiteHandoff } from '../src/subsystems/handoff.js';
import { can } from '../src/subsystems/capabilities.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-subsystem-handoff-'));
try {
  // 1) 主循环旧槽保持兼容。
  patchDesiredHandoff(dir, { summary: '主循环上一段', by: 'main' });
  const desired = readDesired(dir);
  ok(desired.handoff?.summary === '主循环上一段', '主循环仍写旧 handoff 槽');
  ok(readDesiredHandoff(dir, { target: 'main' })?.summary === '主循环上一段', '主循环读旧槽');

  // 2) B站/画画/QQ 各写各的槽；互不覆盖。
  patchDesiredHandoff(dir, { target: 'bili', summary: 'B站上一段', by: 'bili' });
  patchDesiredHandoff(dir, { target: 'paint', summary: '画画上一段', by: 'paint' });
  patchDesiredHandoff(dir, { target: 'qq', key: 'group:123', summary: '群 123 上一段', by: 'qq' });
  patchDesiredHandoff(dir, { target: 'qq', key: 'private:456', summary: '私聊 456 上一段', by: 'qq' });
  ok(readDesiredHandoff(dir, { target: 'bili' })?.summary === 'B站上一段', 'B站槽独立');
  ok(readDesiredHandoff(dir, { target: 'paint' })?.summary === '画画上一段', '画画槽独立');
  ok(readDesiredHandoff(dir, { target: 'qq', key: 'group:123' })?.summary === '群 123 上一段', 'QQ 群槽独立');
  ok(readDesiredHandoff(dir, { target: 'qq', key: 'private:456' })?.summary === '私聊 456 上一段', 'QQ 私聊槽独立');
  ok(readDesiredHandoff(dir, { target: 'main' })?.summary === '主循环上一段', '其他系统不覆盖主循环槽');
  ok(readDesiredHandoff(dir, { target: 'qq', key: 'group:999' }) === null, '没有的 QQ key 返回 null');

  // 3) 消费只清自己的槽。
  clearDesiredHandoff(dir, { target: 'bili' });
  ok(readDesiredHandoff(dir, { target: 'bili' }) === null, '清 B站槽');
  ok(readDesiredHandoff(dir, { target: 'paint' })?.summary === '画画上一段', '清 B站不影响画画');
  clearDesiredHandoff(dir, { target: 'qq', key: 'group:123' });
  ok(readDesiredHandoff(dir, { target: 'qq', key: 'group:123' }) === null, '清 QQ 指定 key');
  ok(readDesiredHandoff(dir, { target: 'qq', key: 'private:456' })?.summary === '私聊 456 上一段', 'QQ 其他 key 保留');
  clearDesiredHandoff(dir); // 旧用法：清主循环
  ok(readDesiredHandoff(dir, { target: 'main' }) === null, '旧 clearDesiredHandoff 仍清主循环');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 4) 轻量兜底摘要：带上还在做/最后一句/下一步，且不超上限。
const lite = buildLiteHandoff({
  label: '画画',
  activeCommand: { id: 'cmd-1', state: 'running', goal: '画一张海边日落' },
  lastUser: '主人说先画一张试试',
  lastAssistant: '好，我先看可用工作流',
  next: '接下一张画单',
});
ok(lite.includes('cmd-1') && lite.includes('海边日落'), '兜底摘要带还在做的命令');
ok(lite.includes('主人说先画一张试试') && lite.includes('好，我先看可用工作流'), '兜底摘要带最后听到/说');
ok(lite.includes('接下一张画单'), '兜底摘要带下一步');
ok(lite.length <= 700, `兜底摘要 ≤700（实际 ${lite.length}）`);
ok(buildLiteHandoff({ label: 'B站', maxChars: 120 }).length <= 120, '自定义上限生效');

// 5) 权限：四个常驻系统可交接，工作不行。
ok(can({ id: 'main' }, 'subsystem.handoff') === true, '主循环可交接');
ok(can({ id: 'qq' }, 'subsystem.handoff') === true, 'QQ 可交接');
ok(can({ id: 'bili' }, 'subsystem.handoff') === true, 'B站可交接');
ok(can({ id: 'paint' }, 'subsystem.handoff') === true, '画画可交接');
ok(can({ id: 'work' }, 'subsystem.handoff') === false, '工作不可交接');

// 6) 接线静态契约：宿主侧两套 rollover 都接上了配置/日志/回调。
{
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const supervisor = readSupervisorSource(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'subsystems'));
  ok(supervisor.includes('rolloverPaint') && supervisor.includes('readDesiredHandoff'), '宿主 supervisor 接画画交接');
  ok(supervisor.includes('paintSessionEpoch') && supervisor.includes('buildLiteHandoff'), '画画交接有代际与兜底摘要');
  const scheduler = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'scheduler.js'), 'utf8');
  ok(scheduler.includes('rolloverBili') && scheduler.includes('getContextTokens'), 'B站 scheduler 接交接与上下文');
  ok(scheduler.includes('onSessionChanged') && scheduler.includes('appendContextHandoff'), 'B站交接回写 sessionId 并记日志');
  const runtime = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'services', 'runtime-control.js'), 'utf8');
  ok(runtime.includes('getContextTokens') && runtime.includes('onSessionChanged') && runtime.includes('stateDir'), 'runtime-control 透传交接依赖');
  const bridge = readBridgeSource();
  ok(bridge.includes('prepareQqHandoff') && bridge.includes('contextTokensBySession'), 'QQ 桥接跟踪上下文');
  ok(bridge.includes('retireSession(key)') && bridge.includes('appendContextHandoff(STATE_DIR'), 'QQ 交接先退役并记日志');
  const prompt = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'prompt.js'), 'utf8');
  ok(prompt.includes('prepareQqHandoff') && prompt.includes('renderHandoffBlock'), 'QQ prompt 注入交接块');
  ok(prompt.includes('clearQqHandoff'), 'QQ 交接只发一次');
}

if (failures) {
  console.error(`\n❌ test-subsystem-handoff 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-handoff 通过');
