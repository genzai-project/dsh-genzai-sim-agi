// R29：QQ 等待/收尾决策树、提醒、时间；提问未答时 close 给可直接执行的下一步。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const h = await bridgeHarness();
try {
  const wake = h.buildWakePromptV2('group:456', 'question');
  for (const text of ['【这次醒来怎么做】', '先回', 'purpose="reply"', '连续 5 分钟', 'followUpAfterMs', '最多补发 2 次', '+08:00']) {
    assert.ok(wake.includes(text), `唤醒决策树缺：${text}`);
  }
  assert.match(wake, /自然结束本回合/, 'P74-R21：唤醒决策树要有自然结束分支');
  assert.match(wake, /followUpAfterMs/, 'P74-R21：唤醒决策树要区分补发提醒');

  const reminder = h.buildWakeReminderPromptV2('group:456');
  for (const text of ['【聊天提醒】', '连续 5 分钟', 'followUpAfterMs', '最多补发 2 次', '+08:00']) {
    assert.ok(reminder.includes(text), `收尾提醒缺：${text}`);
  }

  const key = 'private:123';
  h.appendSocialV2Message(key, '主人', '在吗？', '在吗？', false, true, 'q1');
  const st = h.getSocialV2State(key);
  st.modelSeenSeqs = new Set(st.unread.map((m) => m.seq));
  let blocked = null;
  try {
    h.closeConversationV2(key, { reason: 'natural', summary: '测试' });
  } catch (error) {
    blocked = error;
  }
  assert.ok(blocked, '对方提问未答时 close 应被拒');
  assert.equal(blocked.code, 'open-question');
  assert.match(String(blocked.hint), /qq_wait_for_messages\(purpose="reply"\)/, 'close 拒绝要提示先回/等');
  assert.equal(blocked.nextStep, 'send', 'close 拒绝要给出下一步 send');

  console.log('✅ test-wake-decision-tree 通过');
} finally {
  await h.close();
}
