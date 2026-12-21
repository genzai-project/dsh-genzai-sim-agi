// P18-R5：主人私聊接管的命令链路——ask(context=takeover) → dispatch → answer → done。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createCommand, dispatchCommand, answerCommand, readCommands,
} from '../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-takeover-relay-'));
try {
  const created = createCommand(tmp, {
    target: 'main',
    kind: 'ask',
    goal: '主人问：你在吗？',
    question: '主人问：你在吗？',
    payload: { kind: 'takeover', platform: 'qq', key: 'private:10001', owner: '主人', takeover: true },
  }, { by: 'qq', characterId: 'c1' });
  ok(created.ok === true, 'ask 创建成功', created.error || '');
  const id = created.command?.id;
  ok(Boolean(id), '有命令 id');
  ok(created.command.payload?.takeover === true, 'payload.takeover=true');
  ok(created.command.payload?.platform === 'qq' && created.command.payload?.key === 'private:10001', 'payload 带平台/会话');

  const dispatched = dispatchCommand(tmp, id, { by: 'qq', note: 'takeover relay' });
  ok(dispatched.ok === true && ['planned', 'running'].includes(dispatched.command.state),
    'dispatch 后进入可回答状态', dispatched.command?.state || dispatched.error || '');

  const answered = answerCommand(tmp, id, { answer: '在的，刚在忙。', by: 'main' });
  ok(answered.ok === true, 'answer 成功', answered.error || '');
  ok(answered.command.state === 'done', 'answer 后 done', answered.command.state);
  ok(answered.command.answer === '在的，刚在忙。', 'answer 原文落库');

  const store = readCommands(tmp);
  ok(store.items.length === 1, '只有一条命令，没有另起一条');
  ok(store.items[0].payload?.takeover === true, '落库保留 takeover 标记');

  // 路由/工具接线：context 进入 payload，并归一 takeover 标记；MCP schema 暴露 context。
  const route = fs.readFileSync(new URL('../src/bridge/routes/subsystems.js', import.meta.url), 'utf8');
  ok(route.includes('body.context') && route.includes("context.kind === 'takeover'") && route.includes('{ payload }'), 'ask 路由接 context/takeover');
  const mcp = fs.readFileSync(new URL('../src/mcp-snowluma-safe.js', import.meta.url), 'utf8');
  ok(mcp.includes("context: z.record") && mcp.includes('...(context && typeof context'), 'MCP home_command 暴露并透传 context');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p18-takeover-relay 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p18-takeover-relay 通过');
