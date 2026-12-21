// 规划闹钟桥接路由：只投递提醒，不发送 QQ；忙/模式/参数失败要结构化。
import assert from 'node:assert/strict';
import { createPlanAlarmRoutes } from '../src/bridge/routes/plan-alarms.js';

const prompts = [];
let busy = false;
let mode = 'reserved2';
const routes = createPlanAlarmRoutes({
  readBody: async (req) => req.body,
  deliverPrompt: async (key, prompt) => { prompts.push({ key, prompt }); return { ok: true, sessionId: 's1' }; },
  getSocialV2State: () => ({}),
  isConversationBusyV2: () => busy,
  getCurrentMode: () => mode,
  tokenGuardWakeBlock: () => null,
  log: () => {},
});

function req(body) { return { method: 'POST', body: JSON.stringify(body) }; }
function call() {
  let out = null;
  return { sendJson: (body, status = 200) => { out = { body, status }; }, get out() { return out; } };
}

{
  const sink = call();
  await routes.wake(req({ key: 'private:10001', planId: 'p1', text: '记得浇花', layer: 'medium', importance: 7 }), {}, {}, sink.sendJson);
  assert.equal(sink.out.status, 200, JSON.stringify(sink.out));
  assert.equal(sink.out.body.ok, true);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].key, 'private:10001');
  assert.ok(prompts[0].prompt.includes('记得浇花'), '提示词要带规划文本');
  assert.ok(prompts[0].prompt.includes('不是命令'), '提示词要写明不是强制命令');
  assert.ok(!prompts[0].prompt.includes('sendToQQ'), '不能把发送函数交给提示词');
}

{
  busy = true;
  const sink = call();
  await routes.wake(req({ key: 'private:10001', text: 'x' }), {}, {}, sink.sendJson);
  assert.equal(sink.out.status, 409);
  assert.equal(sink.out.body.code, 'PLAN_ALARM_BUSY');
  busy = false;
}

{
  mode = 'chat';
  const sink = call();
  await routes.wake(req({ key: 'private:10001', text: 'x' }), {}, {}, sink.sendJson);
  assert.equal(sink.out.status, 409);
  assert.equal(sink.out.body.code, 'PLAN_ALARM_MODE');
  mode = 'reserved2';
}

{
  const sink = call();
  await routes.wake(req({ key: 'group:1', text: 'x' }), {}, {}, sink.sendJson);
  assert.equal(sink.out.status, 400);
  assert.equal(sink.out.body.code, 'PLAN_ALARM_INPUT');
}

console.log('✓ test-bridge-plan-alarms');
