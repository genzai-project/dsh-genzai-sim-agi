// P23：还有 relay ask 在等主循环时，收尾闸（源码接线）+ pending 判定。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createCommand, dispatchCommand, answerCommand, hasPendingRelayAsk,
} from '../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-relay-closure-'));
try {
  const created = createCommand(tmp, {
    target: 'main', kind: 'ask', goal: '主人问：在吗', question: '主人问：在吗',
    payload: { kind: 'takeover', platform: 'qq', key: 'private:10001', takeover: true },
  }, { by: 'qq', characterId: 'c1' });
  dispatchCommand(tmp, created.command.id, { by: 'qq' });
  ok(hasPendingRelayAsk(tmp, 'private:10001') === true, 'pending 时 close 应被拦');
  answerCommand(tmp, created.command.id, { answer: '要点：在', by: 'main', takeover: false });
  ok(hasPendingRelayAsk(tmp, 'private:10001') === false, '答完后允许 close');

  const bridge = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  // P59-R11：目录按「会话 → 通道 → 角色」取，调用形如 currentCharacterDir(key)；
  // 单号/无通道时它内部回落当前角色，所以这里只要求「以会话 key 查 pending」。
  ok(/hasPendingRelayAsk\(currentCharacterDir\((?:key)?\), key\)/.test(bridge), 'closeConversationV2 调 pending 判定');
  ok(bridge.includes("code = 'RELAY_ASK_PENDING'") && bridge.includes('error.statusCode = 409'), '返回 409 RELAY_ASK_PENDING');
  ok(bridge.indexOf('RELAY_ASK_PENDING') < bridge.indexOf('planClose({'), '闸在 planClose 之前');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-qq-relay-closure 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-relay-closure 通过');
