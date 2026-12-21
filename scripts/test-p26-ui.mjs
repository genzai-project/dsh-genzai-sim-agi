#!/usr/bin/env node
/** test-p26-ui.mjs —— P26：安全页申请卡、记忆页会话/范围筛选、控制台新增 UI 已移除。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const client = fs.readFileSync(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js'), 'utf8');
const security = fs.readFileSync(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '16-security.js'), 'utf8');
const memoryUi = fs.readFileSync(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '11b-memory-v2.js'), 'utf8');
const backend = fs.readFileSync(path.join(root, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'memory-v2.js'), 'utf8');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${error.message}`); }
}

console.log('test-p26-ui');

check('安全页有跨会话申请卡（指向记忆页审批小卡）', () => {
  assert.match(security, /跨会话记忆申请/);
  // P74-S8 R26：批准入口从「QQ 私聊」迁到「记忆 → 跨会话记忆审批」小卡
  assert.match(security, /跨会话记忆审批/);
  assert.doesNotMatch(security, /批准走 QQ 私聊/);
  assert.match(client, /跨会话记忆申请/);
});

check('记忆页有会话/范围筛选', () => {
  assert.match(memoryUi, /全部会话/);
  assert.match(memoryUi, /全部范围/);
  assert.match(client, /全部会话/);
});

check('控制台新增 UI 已移除', () => {
  for (const text of ['手动记日记', '新增关键记忆', 'MemoryEditorModal', 'saveEditor', 'add-long', 'add-key']) {
    assert.equal(memoryUi.includes(text), false, `memory UI 仍含 ${text}`);
    assert.equal(client.includes(text), false, `client 仍含 ${text}`);
  }
});

check('控制台新增后端停写', () => {
  assert.match(backend, /MEMORY_ADD_DISABLED/);
  assert.match(backend, /控制台不再手动新增/);
});

if (failures) {
  console.error(`\n❌ test-p26-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p26-ui 通过');
