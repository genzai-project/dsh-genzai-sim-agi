// R21：信箱路由 + 命令新动作 + MCP 工具名静态契约。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import { requireCapability } from '../src/subsystems/capabilities.js';
import { createCommand, readCommands } from '../src/subsystems/commands.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-contracts-'));
const chDir = path.join(tmp, 'character');
fs.mkdirSync(chDir, { recursive: true });

let body = {};
let delivered = null;
const principalFor = (key) => {
  if (key === 'bili') return { id: 'bili', kind: 'subsystem', key };
  if (key === 'subsystem:main') return { id: 'main', kind: 'subsystem', key };
  if (String(key).startsWith('subsystem:work')) return { id: 'work', kind: 'subsystem', key };
  return { id: 'qq', kind: 'subsystem', key };
};
const base = new Proxy({
  readBody: async () => body,
  currentCharacterDir: () => chDir,
  readCurrentCharacter: () => ({ id: 'c1', name: '测试', dir: chDir }),
  principalFor,
  getCfg: () => ({}),
  requireCapability,
  deliverPrompt: async (key, text) => { delivered = { key, text }; return { ok: true }; },
}, {
  get(target, prop) {
    if (prop in target) return target[prop];
    return () => {};
  },
});

function call(handler, key, payload, headers = { 'x-agent-token': 't' }) {
  return new Promise((resolve) => {
    body = { key, ...payload };
    let result = null;
    handler(
      { method: 'POST', headers },
      {},
      new URL(`http://x/api/socialV2/${key === 'bili' ? 'mailbox' : 'command'}?key=${encodeURIComponent(key)}`),
      (payloadResult) => { result = payloadResult; },
    ).then(() => resolve(result)).catch((error) => resolve({ ok: false, error: String(error?.message ?? error) }));
  });
}

try {
  const subsystemRoutes = createSubsystemRoutes(base);
  const homeRoutes = createSocialV2HomeToolRoutes(base);

  // 信箱：QQ → B站，B站 能读，主循环能读全部，工作被拒
  body = { action: 'send', to: 'bili', kind: 'note', text: 'B站 帮我看下这个' };
  let mailboxResult = null;
  await homeRoutes.mailbox(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/mailbox?key=group:1'),
    (r) => { mailboxResult = r; },
  );
  ok(mailboxResult?.ok === true, 'QQ 发信箱', JSON.stringify(mailboxResult));

  body = { action: 'list' };
  let biliList = null;
  await homeRoutes.mailbox(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/mailbox?key=bili'),
    (r) => { biliList = r; },
  );
  ok(biliList?.ok === true && biliList.items?.length === 1, 'B站 能读自己的信箱', JSON.stringify(biliList));

  body = { action: 'list', scope: 'all' };
  let mainList = null;
  await homeRoutes.mailbox(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/mailbox?key=subsystem:main'),
    (r) => { mainList = r; },
  );
  ok(mainList?.ok === true && mainList.items?.length === 1, '主循环可读全部', JSON.stringify(mainList));

  // MCP home_mailbox 把 key 放在 body、URL 不带 query；路由必须两种都认。
  body = { action: 'list', key: 'subsystem:main', scope: 'all' };
  let bodyKeyList = null;
  await homeRoutes.mailbox(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/mailbox'),
    (r) => { bodyKeyList = r; },
  );
  ok(bodyKeyList?.ok === true && bodyKeyList.items?.length === 1, 'body 里的 key 也能读信箱', JSON.stringify(bodyKeyList));

  body = { action: 'send', to: 'qq', text: '工作不该能发' };
  let workMail = null;
  await homeRoutes.mailbox(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/mailbox?key=subsystem:work:t1'),
    (r) => { workMail = r; },
  );
  ok(workMail?.ok === false && workMail.code === 'SUBSYSTEM_CAPABILITY', '工作不能发信箱', JSON.stringify(workMail));

  // 命令：create → dispatch → status；QQ ask → 主循环 answer
  body = { action: 'create', command: { target: 'qq', goal: '发一条', payload: { key: 'private:123', text: 'hi' } } };
  let created = null;
  await subsystemRoutes.command(
    { method: 'POST', headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/command?key=subsystem:main'),
    (r) => { created = r; },
  );
  ok(created?.ok === true && created.command?.state === 'draft', '命令 create', JSON.stringify(created));
  const qqCmd = created.command.id;

  body = { action: 'dispatch', id: qqCmd };
  let dispatched = null;
  await subsystemRoutes.command(
    { method: 'POST', headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/command?key=subsystem:main'),
    (r) => { dispatched = r; },
  );
  ok(dispatched?.ok === true && dispatched.command?.state === 'planned', '命令 dispatch', JSON.stringify(dispatched));

  body = { action: 'status', id: qqCmd };
  let statusResult = null;
  await subsystemRoutes.command(
    { method: 'POST', headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/command?key=subsystem:main'),
    (r) => { statusResult = r; },
  );
  ok(statusResult?.ok === true && statusResult.command?.id === qqCmd, '命令 status', JSON.stringify(statusResult));

  body = { action: 'ask', question: '可以结束本轮吗？' };
  let asked = null;
  await subsystemRoutes.command(
    { method: 'POST', headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/command?key=group:1'),
    (r) => { asked = r; },
  );
  ok(asked?.ok === true && asked.command?.kind === 'ask' && asked.command?.target === 'main' && asked.command?.state === 'planned', 'QQ ask 生成给主循环的问答命令', JSON.stringify(asked));

  body = { action: 'answer', id: asked.command.id, answer: '可以' };
  let answered = null;
  await subsystemRoutes.command(
    { method: 'POST', headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/command?key=subsystem:main'),
    (r) => { answered = r; },
  );
  ok(answered?.ok === true && answered.command?.state === 'done' && answered.answer === '可以', '主循环 answer', JSON.stringify(answered));

  // 提示词模块 v2：主循环也能读全局 + main 模块
  body = { action: 'list' };
  let promptIndex = null;
  await homeRoutes.prompt(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/prompt?key=subsystem:main'),
    (r) => { promptIndex = r; },
  );
  ok(promptIndex?.ok === true && promptIndex.index?.some((m) => m.id === 'main-framework')
    && promptIndex.index?.some((m) => m.id === 'main-tools') && promptIndex.index?.some((m) => m.id === 'main-expression'),
    '主循环 home_prompt list 含框架/工具速查/main 模块', JSON.stringify(promptIndex).slice(0, 300));

  body = { action: 'read', id: 'main-expression' };
  let promptRead = null;
  await homeRoutes.prompt(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/prompt?key=subsystem:main'),
    (r) => { promptRead = r; },
  );
  ok(promptRead?.ok === true && promptRead.body?.includes('第一人称'), '主循环 home_prompt read main 模块', JSON.stringify(promptRead).slice(0, 200));

  // 静态契约：MCP 工具名与动作存在
  const mcp = fs.readFileSync(path.join(here, '..', 'src', 'mcp-snowluma-safe.js'), 'utf8');
  ok(mcp.includes("'home_mailbox'"), 'MCP 注册 home_mailbox');
  ok(mcp.includes('/api/socialV2/mailbox?${q.toString()}')
    && mcp.includes('new URLSearchParams({ key })'), 'MCP home_mailbox URL 带 key');
  for (const action of ['review', 'approve-danger', 'approve-gate', 'ask', 'answer', 'status', 'wait']) {
    ok(mcp.includes(`'${action}'`), `MCP home_command 含 ${action}`);
  }

  const stored = readCommands(chDir).items.find((item) => item.id === asked.command.id);
  ok(stored?.state === 'done' && stored?.answer === '可以', '问答命令持久化');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-subsystem-contracts 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-subsystem-contracts 通过');
