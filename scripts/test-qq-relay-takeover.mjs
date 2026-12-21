// P23：relay 接管状态（active/exited、换角色、损坏、重启重置）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  relayTakeoverPath, readRelayTakeover, ensureRelayTakeover, setRelayTakeover, resetRelayTakeover,
} from '../src/relay-takeover.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-relay-takeover-'));
try {
  const key = 'private:10001';
  const first = ensureRelayTakeover(tmp, { platform: 'qq', key, characterId: 'c1', ownerId: '10001', now: 1000 });
  ok(first.ok === true && first.entry.active === true && first.entry.reason === 'owner-private', '首次自动进入接管', JSON.stringify(first));
  ok(fs.existsSync(relayTakeoverPath(tmp)), '状态文件已写');

  const reads = readRelayTakeover(tmp, { platform: 'qq', key, characterId: 'c1' });
  ok(reads?.active === true && reads.lastOwnerAt === 1000, '读回 active/lastOwnerAt');
  ok(readRelayTakeover(tmp, { platform: 'qq', key, characterId: 'c2' }) === null, '换角色读不到');

  const again = ensureRelayTakeover(tmp, { platform: 'qq', key, characterId: 'c1', now: 2000 });
  ok(again.ok === true && again.entry.active === true && again.entry.lastOwnerAt === 2000, '再次私聊刷新 lastOwnerAt');

  const exit = setRelayTakeover(tmp, { platform: 'qq', key, active: false, reason: 'main-exit', characterId: 'c1', now: 3000 });
  ok(exit.ok === true && exit.entry.active === false && exit.entry.reason === 'main-exit', '主循环退出接管');
  const kept = ensureRelayTakeover(tmp, { platform: 'qq', key, characterId: 'c1', now: 4000 });
  ok(kept.ok === true && kept.entry.active === false && kept.kept === true, '退出后主人再说话不重新激活');
  ok(kept.entry.lastOwnerAt === 4000, '退出状态仍刷新 lastOwnerAt');

  const resume = setRelayTakeover(tmp, { platform: 'qq', key, active: true, reason: 'main-continue', characterId: 'c1' });
  ok(resume.ok === true && resume.entry.active === true, '主循环可主动恢复接管');

  const bad = setRelayTakeover(tmp, { platform: 'qq', key, active: 'no', characterId: 'c1' });
  ok(bad.ok === false && bad.code === 'RELAY_ACTIVE', 'active 必须是布尔');
  const noDir = setRelayTakeover('', { platform: 'qq', key, active: true });
  ok(noDir.ok === false && noDir.code === 'RELAY_ARGS', '无 stateDir 拒绝');

  // 损坏当空；再 ensure 会重新建。
  fs.writeFileSync(relayTakeoverPath(tmp), '{bad json', 'utf8');
  ok(readRelayTakeover(tmp, { platform: 'qq', key, characterId: 'c1' }) === null, '损坏文件当空');
  const rebuilt = ensureRelayTakeover(tmp, { platform: 'qq', key, characterId: 'c1', now: 5000 });
  ok(rebuilt.ok === true && rebuilt.entry.active === true, '损坏后重新进入接管');

  // 换角色覆盖旧条目
  const other = ensureRelayTakeover(tmp, { platform: 'qq', key, characterId: 'c9', now: 6000 });
  ok(other.ok === true && other.entry.characterId === 'c9' && other.entry.active === true, '换角色重建条目');

  const reset = resetRelayTakeover(tmp);
  ok(reset.ok === true && !fs.existsSync(relayTakeoverPath(tmp)), '重启重置删除文件');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-qq-relay-takeover 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-relay-takeover 通过');
