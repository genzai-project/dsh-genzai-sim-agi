#!/usr/bin/env node
/**
 * verify-p26-r7.mjs —— P26 真机验收的只读自动部分。
 * 只读真实角色数据：不写 prompt/记忆、不发 QQ/B站、不改状态。
 * 手工部分（真发消息、主人审批）仍需主人按 docs/P26-PLAN.md R7 清单做。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCurrentCharacter } from '../src/character-persona.js';
import { readPromptModules } from '../src/prompt-modules.js';
import { renderMemoryDigest } from '../src/memory-digest.js';
import { readShortTerm, readLongTermIndex, readCriticalIndex, canSeeScope } from '../src/memory-v2.js';
import { readQqConfig } from '../plugins/dsh-genzai-sim-agi/lib/store.js';
import { memoryAccessSummary } from '../src/memory-access.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${error.message}`); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

console.log('verify-p26-r7（只读）');
const character = readCurrentCharacter();
if (!character?.dir) { console.error('没有当前角色'); process.exit(1); }
const ownerQQ = String(readQqConfig()?.config?.ownerQQ ?? '').trim();
const store = readPromptModules(character.dir);
const client = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js'), 'utf8');

check('当前角色 + registry 26', () => {
  assert(character.id, '角色 id 缺失');
  assert(store.registryVersion === 26, `registry=${store.registryVersion}`);
  assert((store.layout.main ?? []).length === 15, 'main 布局应为 15');
  assert((store.layout.qq ?? []).length === 25, 'qq 布局应为 25');
  assert((store.layout.bili ?? []).length === 37, '当前角色 B站布局应为 37');
  assert((store.layout.work ?? []).length === 19, 'work 布局应为 19');
  assert(!(store.layout.work ?? []).includes('memory-digest'), '工作仍含 memory-digest');
});

check('退役段/旧地址已清', () => {
  for (const id of ['qq-bili-memory', 'bili-qq-memory']) {
    assert(!store.segments?.[id] && !store.defaults?.[id], `退役段仍存在 ${id}`);
  }
  const materials = String(store.segments?.['bili-materials']?.body ?? '');
  assert(!/bili-(?:memory-card|qq-memory)|bili-alignmentbili-orchestrator/.test(materials), 'bili-materials 仍指向退役段');
});

check('主循环清单只有主人私聊（不列群/B站公开）', () => {
  const text = renderMemoryDigest(character.dir, { mode: 'owner', ownerQQ });
  assert(text.includes('主人的私聊'), '主循环清单标题不对');
  assert(!text.includes('B站自己的'), '主循环混入 B站公开');
  assert(!/\|QQ群聊\|/.test(text) && !/｜QQ群聊｜/.test(text), '主循环混入群聊线索');
});

check('B站清单不混入 QQ', () => {
  const text = renderMemoryDigest(character.dir, { mode: 'bili', key: 'bili' });
  assert(text === '' || text.includes('B站自己的'), 'B站清单标题不对');
  assert(!text.includes('主人的私聊'), 'B站混入主人私聊');
});

check('空范围/群范围不外泄', () => {
  assert(canSeeScope('', 'group:1') === false, '群能看到空范围');
  assert(canSeeScope('shared', 'group:1') === false, '群能看到 shared');
  assert(canSeeScope('group:2', 'group:1') === false, '群能看别群');
  assert(canSeeScope('group:1', 'group:1') === true, '本群范围被误拦');
  assert(canSeeScope('', '') === true, '主循环空 key 看不到空范围');
});

check('真实数据分布', () => {
  const short = readShortTerm(character.dir, { hours: 24 * 365, maxEvents: 5000 });
  const keys = {};
  for (const event of short) keys[event.key] = (keys[event.key] || 0) + 1;
  assert(keys['private:10001'] > 0, '没有主人短时');
  assert((readLongTermIndex(character.dir).entries ?? []).length > 0, '长时索引空');
  assert((readCriticalIndex(character.dir).entries ?? []).length > 0, '关键索引空');
});

check('安全页申请摘要可读', () => {
  const summary = memoryAccessSummary(character.dir);
  assert(summary && typeof summary === 'object', 'memoryAccessSummary 不可读');
  assert(Array.isArray(summary.requests), 'requests 不是数组');
  assert(summary.stats && typeof summary.stats.totalRequests === 'number', 'stats 缺失');
});

check('client 包含 P26 卡/筛选，不含新增入口', () => {
  assert(client.includes('跨会话记忆申请'), 'client 缺申请卡');
  assert(client.includes('全部会话') && client.includes('全部范围'), 'client 缺筛选');
  for (const text of ['手动记日记', '新增关键记忆', 'MemoryEditorModal', 'add-long', 'add-key']) {
    assert(!client.includes(text), `client 仍含 ${text}`);
  }
});

const summary = memoryAccessSummary(character.dir);
console.log(`\n数据：短时 ${readShortTerm(character.dir, { hours: 24 * 365, maxEvents: 5000 }).length} 条，长时 ${(readLongTermIndex(character.dir).entries ?? []).length}，关键 ${(readCriticalIndex(character.dir).entries ?? []).length}，申请 ${summary.stats?.totalRequests ?? 0} 条。`);
if (failures) {
  console.error(`\n❌ verify-p26-r7 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ verify-p26-r7 只读检查通过；真发消息/主人审批请按 P26-PLAN R7 手工清单继续。');
