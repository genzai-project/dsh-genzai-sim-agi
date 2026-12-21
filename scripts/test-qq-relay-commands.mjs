// P23：ask/answer 的 takeover 字段、system 取消、pending relay ask 判定。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createCommand, dispatchCommand, answerCommand, updateCommand, readCommands, hasPendingRelayAsk,
} from '../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-qq-relay-commands-'));
try {
  const ask = (payload, question = '主人问：你在吗') => createCommand(tmp, {
    target: 'main', kind: 'ask', goal: question, question, payload,
  }, { by: 'qq', characterId: 'c1' });

  const a = ask({ kind: 'takeover', platform: 'qq', key: 'private:10001', takeover: true });
  ok(a.ok === true, '创建 QQ relay ask', a.error || '');
  const id = a.command.id;
  const dispatched = dispatchCommand(tmp, id, { by: 'qq', note: 'relay ask' });
  ok(dispatched.ok === true && dispatched.command.state === 'planned', 'dispatch 后 planned');
  ok(hasPendingRelayAsk(tmp, 'private:10001') === true, 'pending relay ask=true');
  ok(hasPendingRelayAsk(tmp, 'private:20002') === false, '别的 key 不算');

  const answered = answerCommand(tmp, id, { answer: '要点：在的；态度：别急', by: 'main', takeover: false });
  ok(answered.ok === true && answered.command.state === 'done', 'answer 成功');
  ok(answered.command.takeover === false, 'answer 落 takeover=false');
  ok(hasPendingRelayAsk(tmp, 'private:10001') === false, '答完不再 pending');

  const b = ask({ kind: 'takeover', platform: 'qq', key: 'private:10001', takeover: true });
  dispatchCommand(tmp, b.command.id, { by: 'qq' });
  const keep = answerCommand(tmp, b.command.id, { answer: '要点：继续', by: 'main' });
  ok(keep.ok === true && keep.command.takeover === null, '不传 takeover 保持 null');

  const c = ask({ kind: 'takeover', platform: 'qq', key: 'private:10001', takeover: true });
  dispatchCommand(tmp, c.command.id, { by: 'qq' });
  const cancelled = updateCommand(tmp, c.command.id, {
    state: 'cancelled', note: '主循环 90 秒未回应',
  }, { by: 'system', note: 'relay timeout' });
  ok(cancelled.ok === true && cancelled.command.state === 'cancelled', 'system 可取消 planned ask', cancelled.error || '');
  const late = answerCommand(tmp, c.command.id, { answer: '来晚了', by: 'main', takeover: true });
  ok(late.ok === false && late.code === 'COMMAND_ANSWER_STATE', '晚到 answer 被拒');
  ok(hasPendingRelayAsk(tmp, 'private:10001') === false, '取消后不再 pending');

  const bili = ask({ kind: 'takeover', platform: 'bili', key: 'bili', takeover: true });
  dispatchCommand(tmp, bili.command.id, { by: 'bili' });
  ok(hasPendingRelayAsk(tmp, 'bili') === false, 'B站 relay ask 不进 QQ close 闸');

  const plain = createCommand(tmp, { target: 'qq', goal: '普通任务' }, { by: 'main', characterId: 'c1' });
  ok(plain.ok === true && plain.command.takeover === null, '普通命令 takeover 归一 null');
  const store = readCommands(tmp);
  ok(store.items.every((item) => item.takeover === null || typeof item.takeover === 'boolean'), '落库字段合法');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-qq-relay-commands 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-relay-commands 通过');
