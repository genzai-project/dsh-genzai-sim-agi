// R20：QQ/B站 派单、5 秒 MAIN_BUSY、主人通知、信箱 wait 事件。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemRoutes, clampRequestWaitMs } from '../src/bridge/routes/subsystems.js';
import { createCommand, dispatchCommand, readCommands } from '../src/subsystems/commands.js';
import { readInnerRequests, resolveInnerRequest } from '../src/subsystems/requests.js';
import { sendMailbox } from '../src/subsystems/mailbox.js';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-dispatch-'));
const chDir = path.join(tmp, 'character');
fs.mkdirSync(chDir, { recursive: true });

let body = {};
let delivered = null;
const notices = [];
const deps = new Proxy({
  readBody: async () => body,
  currentCharacterDir: () => chDir,
  readCurrentCharacter: () => ({ id: 'c1', name: '测试', dir: chDir }),
  principalFor: (key) => ({ id: String(key).startsWith('subsystem:main') ? 'main' : 'qq', kind: 'subsystem', key }),
  getCfg: () => ({}),
  requireCapability: () => ({ ok: true }),
  deliverPrompt: async (key, text, opts) => { delivered = { key, text, opts }; return { ok: true }; },
  notifyOwner: async (text) => { notices.push(text); return { ok: true }; },
}, {
  get(target, prop) {
    if (prop in target) return target[prop];
    return () => {};
  },
});

try {
  const routes = createSubsystemRoutes(deps);

  // 1) QQ 派单：planned → running，投到 payload.key
  const qq = createCommand(chDir, {
    target: 'qq', goal: '给主人发一条', payload: { key: 'private:123', text: '今晚一起看电影' },
  }, { by: 'main' });
  assert.equal(qq.ok, true, qq.error);
  assert.equal(dispatchCommand(chDir, qq.command.id, { by: 'main' }).ok, true, 'QQ 命令 dispatch');
  body = { commandId: qq.command.id };
  let dispatched = null;
  await routes.dispatch({ headers: {} }, {}, new URL('http://x/api/subsystems/dispatch'), (payload) => { dispatched = payload; });
  ok(dispatched?.ok === true, 'QQ 派单返回 ok', JSON.stringify(dispatched));
  ok(delivered?.key === 'private:123' && delivered.text.includes('今晚一起看电影'), 'QQ 投到目标会话并带内容');
  ok(delivered?.opts?.includeAgentToken === true, 'QQ 派单要求投递层补【会话令牌】');
  const bridgeSource = readBridgeSource();
  ok(/deliverPrompt:\s*\(key,\s*text,\s*opts\)\s*=>\s*deliverPrompt\(key,\s*text,\s*opts\)/.test(bridgeSource),
    'bridge 投递通道把 opts 透传给 deliverPrompt');
  ok(readCommands(chDir).items.find((item) => item.id === qq.command.id)?.state === 'running', 'QQ 派单后 running');

  // 1b) QQ 命令没有 payload.key：创建阶段就拒绝；有 refCommand 时继承来源 key。
  body = { key: 'subsystem:main', action: 'create', command: { target: 'qq', goal: '没有 key 的转告' } };
  let noKey = null;
  await routes.command({ method: 'POST', headers: { 'x-agent-token': 't' } }, {}, new URL('http://x/api/socialV2/command'), (payload) => { noKey = payload; });
  ok(noKey?.code === 'COMMAND_QQ_KEY', 'QQ 命令缺 key 创建阶段拒绝', JSON.stringify(noKey));
  const sourceAsk = createCommand(chDir, {
    target: 'main', kind: 'ask', goal: '来源', question: '来源', payload: { key: 'private:123' },
  }, { by: 'qq' });
  assert.equal(sourceAsk.ok, true, sourceAsk.error);
  body = {
    key: 'subsystem:main', action: 'create',
    command: { target: 'qq', goal: '带 ref 的转告', refCommand: sourceAsk.command.id },
  };
  let inherited = null;
  await routes.command({ method: 'POST', headers: { 'x-agent-token': 't' } }, {}, new URL('http://x/api/socialV2/command'), (payload) => { inherited = payload; });
  ok(inherited?.ok === true && inherited.command?.id
    && readCommands(chDir).items.find((item) => item.id === inherited.command.id)?.payload?.key === 'private:123',
  'QQ 命令从 refCommand 继承 key', JSON.stringify(inherited));

  // 2) 5 秒上限 + MAIN_BUSY + 主人通知
  ok(clampRequestWaitMs(30000) === 5000, 'waitMs 上限 5000');
  ok(clampRequestWaitMs(0) === 0, '未传 waitMs 立即返回');
  body = { key: 'group:1', action: 'request-change', kind: 'inner', changes: { emotions: {} }, reason: 'busy test', waitMs: 1 };
  let busy = null;
  await routes.subsystem(
    { method: 'POST', headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/subsystem'), (payload) => { busy = payload; },
  );
  await sleep(10);
  ok(busy?.code === 'MAIN_BUSY', '未解决 → MAIN_BUSY', JSON.stringify(busy));
  ok(notices.length === 1 && notices[0].includes('主循环暂时连不上'), 'QQ 提交超时会私聊主人', JSON.stringify(notices));

  // 3) 信箱 wait 事件（先把上一段的 pending request 处理掉，避免 wait 先返回 request）
  for (const item of readInnerRequests(chDir, { status: 'pending' }).items) {
    resolveInnerRequest(chDir, item.id, { status: 'applied', by: 'main', note: 'clear' });
  }
  // 命令表也清掉：wait 会先返回 command 事件，这里只测 mailbox。
  fs.rmSync(path.join(chDir, 'subsystems', 'commands.json'), { force: true });
  const sent = sendMailbox(chDir, { from: 'qq', to: 'main', kind: 'note', text: 'B站 那边问能不能结束本轮' });
  assert.equal(sent.ok, true, sent.error);
  body = { key: 'subsystem:main', action: 'wait', timeoutMs: 2000 };
  let waited = null;
  await routes.subsystem(
    { method: 'POST', headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/subsystem'), (payload) => { waited = payload; },
  );
  ok(waited?.event === 'mailbox' && waited.messages?.[0]?.text.includes('B站'), 'wait 返回 mailbox 事件', JSON.stringify(waited));

  // 4) supervisor 派单 hook
  const qq2 = createCommand(chDir, {
    target: 'qq', goal: '派一条 QQ', payload: { key: 'private:123', text: 'hi' },
  }, { by: 'main' });
  dispatchCommand(chDir, qq2.command.id, { by: 'main' });
  const bili = createCommand(chDir, {
    target: 'bili', goal: '看一个视频', payload: { action: 'watch', args: ['BV1xx'] },
  }, { by: 'main' });
  dispatchCommand(chDir, bili.command.id, { by: 'main' });

  const bridged = [];
  const woken = [];
  const supervisor = createSubsystemSupervisor({
    ctx: { get: () => null },
    dshHome: tmp,
    readQqConfig: () => ({ config: { subsystems: { main: { enabled: true }, qq: { enabled: true }, bili: { enabled: true }, work: { enabled: false } } } }),
    readCurrentCharacter: () => ({ id: 'c1', name: '测试', dir: chDir }),
    characterPaths: () => ({ dir: chDir }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    callBridge: async (pathname, opts) => { bridged.push({ pathname, opts }); return { ok: true, data: { ok: true } }; },
    wakeBiliCommand: async (command) => { woken.push(command.id); return { ok: true }; },
    getSchedulerStatus: () => ({ running: false }),
  });
  await supervisor.reconcile();
  ok(bridged.some((item) => item.pathname === '/api/subsystems/dispatch' && item.opts?.body?.commandId === qq2.command.id), 'supervisor 派 QQ 命令');
  ok(woken.includes(bili.command.id), 'supervisor 派 B站 命令');
  ok(readCommands(chDir).items.find((item) => item.id === bili.command.id)?.state === 'running', 'B站 派单后 running');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystem-dispatch 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-dispatch 通过');
