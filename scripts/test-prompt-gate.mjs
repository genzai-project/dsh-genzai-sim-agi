// R28：提示词门禁——必读/必调缺失判断 + home_prompt(read) 标记已读。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promptGateBlock } from '../src/prompt-gate.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
import { savePromptGates, readPromptGates } from '../src/prompt-modules.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prompt-gate-'));

try {
  const gate = { requiredReads: ['pointer-address'], requiredTools: ['home_character_card'], enforceAt: 'close' };
  const blocked = promptGateBlock({ gate, reads: new Set(), tools: new Set() });
  ok(blocked?.code === 'PROMPT_GATE_REQUIRED' && blocked.missingReads[0] === 'pointer-address', '缺必读时拒绝');
  ok(blocked.missingTools[0] === 'home_character_card', '缺必调工具时拒绝');
  const readOk = promptGateBlock({ gate, reads: new Set(['pointer-address']), tools: new Set(['home_character_card']) });
  ok(readOk === null, '必读+必调完成时放行');
  const toolPrefixed = promptGateBlock({
    gate: { requiredTools: ['home_character_card'] },
    reads: new Set(),
    tools: new Set(['mcp__genzai__home_character_card']),
  });
  ok(toolPrefixed === null, '工具名带 MCP 前缀也能匹配');

  // home_prompt(read) 会标记已读，供桥接收尾门禁使用。
  fs.writeFileSync(path.join(tmp, 'prompt-modules.json'), JSON.stringify({
    version: 3,
    layout: { qq: ['qq-time', 'identity', 'qq-expression'] },
    segments: { 'qq-expression': { body: '【QQ 表达】测试覆盖' } },
  }), 'utf8');
  let noted = null;
  const deps = new Proxy({
    principalFor: () => ({ id: 'qq', kind: 'subsystem', key: 'private:1' }),
    currentCharacterDir: () => tmp,
    readBody: async () => ({ action: 'read', id: 'qq-expression' }),
    notePromptRead: (key, id) => { noted = { key, id }; },
  }, {
    get(target, prop) { return prop in target ? target[prop] : () => {}; },
  });
  const routes = createSocialV2HomeToolRoutes(deps);
  let response = null;
  await routes.prompt(
    { headers: { 'x-agent-token': 't' } }, {},
    new URL('http://x/api/socialV2/prompt?key=private:1'),
    (data) => { response = data; },
  );
  ok(response?.ok === true && response.body.includes('测试覆盖'), 'home_prompt read 返回正文');
  ok(noted?.key === 'private:1' && noted.id === 'qq-expression', 'home_prompt read 标记已读', JSON.stringify(noted));

  // 2026-11-21：默认 QQ 门禁不再引用 pointer-address（它不在布局里，读会 409 → 必读永远满足不了）。
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prompt-gate-default-'));
  try {
    const defaultGate = readPromptGates(fresh, 'qq');
    ok(defaultGate.requiredReads.length === 0, '默认 QQ 门禁不挂必读', JSON.stringify(defaultGate));
    ok(defaultGate.enforceAt === 'close', '默认 QQ 门禁保留 close 语义');
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
  const disabledGate = savePromptGates(tmp, 'qq', { requiredReads: ['pointer-address'], enforceAt: 'close' });
  ok(disabledGate.ok === false && disabledGate.code === 'PROMPT_GATE_ID', '未启用的段不能当必读');

  // 门禁存/读（供 UI/桥接）：用这个临时角色里已启用的段
  const saved = savePromptGates(tmp, 'qq', { requiredReads: ['qq-expression'], enforceAt: 'close' });
  ok(saved.ok === true && readPromptGates(tmp, 'qq').requiredReads[0] === 'qq-expression', '门禁保存/读回');
  savePromptGates(tmp, 'qq', { requiredReads: [], requiredTools: [], enforceAt: 'off' });
  ok(readPromptGates(tmp, 'qq').enforceAt === 'off', '门禁可关（off）');
  ok(promptGateBlock({ gate: readPromptGates(tmp, 'qq'), reads: new Set(), tools: new Set() }) === null, 'off 时不拦');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-prompt-gate 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-prompt-gate 通过');
