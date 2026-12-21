// P23：当前角色三段提示词迁移——dry-run 文案/幂等/自定义不覆盖/check。
import assert from 'node:assert/strict';
import {
  migrateRelayStore, relayStoreMissing,
} from './migrate-p23-relay.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const WAKE_OLD = '2) 有人刚说/提问/没答完 → 先回；不确定 → qq_wait_for_messages(purpose="reply")，不 close。你刚发完 → 有人回就接，没人回再判断。';
const REMINDER_OLD = '你还没收尾。还在聊就回；';
const TOOLS_OLD = '不新建命令、不改别人的命令。';

const store = {
  segments: {
    'qq-wake-steps': { body: `【这次醒来怎么做】\n${WAKE_OLD}\n3) 决定潜水` },
    'qq-reminder': { body: `【提醒】${REMINDER_OLD}等补充就 wait。` },
    'qq-tools': { body: `- 命令：home_command；${TOOLS_OLD}` },
  },
};
const first = migrateRelayStore(store);
ok(first.changes.length === 3, '三段都识别', JSON.stringify(first));
ok(relayStoreMissing(store).length === 0, '迁移后 check 通过', JSON.stringify(relayStoreMissing(store)));
ok(store.segments['qq-wake-steps'].body.includes('主人私聊：先按【主人私聊 · 接管与分流】'), 'wake-steps 新句');
ok(store.segments['qq-reminder'].body.includes('还在等主循环时先别 close'), 'reminder 新句');
ok(store.segments['qq-tools'].body.includes('takeover=true/false'), 'tools 新句');

const second = migrateRelayStore(store);
ok(second.changes.length === 0, '幂等：第二次不改');
ok(second.skipped.length === 3, '第二次全部跳过', JSON.stringify(second.skipped));

const custom = {
  segments: {
    'qq-wake-steps': { body: '我的自定义第 2 条' },
    'qq-reminder': { body: '我的自定义提醒' },
    'qq-tools': { body: '我的自定义工具' },
  },
};
const customResult = migrateRelayStore(custom);
ok(customResult.changes.length === 0 && customResult.skipped.length === 3, '自定义不覆盖');
ok(relayStoreMissing(custom).length === 3, '自定义时 check 报三项未到');

const broken = migrateRelayStore({ segments: [] });
ok(broken.changes.length === 0 && broken.skipped.length === 1, 'segments 不是对象时拒绝');

if (failures) {
  console.error(`\n❌ test-p23-relay-data-migration 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p23-relay-data-migration 通过');
