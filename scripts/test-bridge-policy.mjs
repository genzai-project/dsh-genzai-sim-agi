// P36-R3：残留桥接策略（纯函数）。
import assert from 'node:assert/strict';
import { shouldRepairStaleBridge } from '../plugins/dsh-genzai-sim-agi/lib/services/bridge-policy.js';

const cases = [
  [{ autoStart: true, anySubsystemOn: false }, true, 'auto-start'],
  [{ autoStart: false, anySubsystemOn: true }, true, 'subsystem'],
  [{ autoStart: true, anySubsystemOn: true }, true, 'auto-start'],
  [{ autoStart: false, anySubsystemOn: false }, false, 'no-demand'],
  [{}, false, 'no-demand'],
];
let pass = 0;
for (const [input, repair, reason] of cases) {
  const result = shouldRepairStaleBridge(input);
  assert.equal(result.repair, repair, `repair ${JSON.stringify(input)}`);
  assert.equal(result.reason, reason, `reason ${JSON.stringify(input)}`);
  pass += 2;
}
console.log(`✅ test-bridge-policy：${pass} 项通过`);
