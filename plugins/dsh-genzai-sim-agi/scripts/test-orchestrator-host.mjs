#!/usr/bin/env node
/**
 * test-orchestrator-host.mjs —— 主编排宿主服务 + 三平台接线。
 *
 * 用临时 DSH_HOME/SURFCORE_ROOT 建一个角色，验证：
 *   · status() 给开关页的 enabled/ready/character/steps/platforms；
 *   · B站/桌宠 inlineBlock 带卡/内心/技巧，B站不含 private/secret，桌宠含 private；
 *   · 总开关关闭后 inlineBlock 为空；
 *   · scheduler/pet-chat/index 的源码确实接上了 orchestrator。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-orch-root-'));
const tempDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-orch-dsh-'));
fs.mkdirSync(path.join(tempRoot, 'src'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'src', 'bridge.js'), '// fixture\n');
fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({ characterHome: { enabled: true } }, null, 2));
process.env.SURFCORE_ROOT = tempRoot;
process.env.DSH_HOME = tempDsh;
process.env.USERPROFILE = tempDsh;
process.env.SURFCORE_SKIP_AUTOSTART = '1';

const { createOrchestratorService } = await import('../lib/orchestrator.js');
const { createCharacter, switchCharacter, characterPaths } = await import('../../../src/character-persona.js');
const { emptyCharacterCard } = await import('../../../src/character-card.js');
const { writeCharacterCard } = await import('../../../src/character-card-store.js');
const { emptyInnerState } = await import('../../../src/inner-state.js');
const { saveSkill } = await import('../../../src/skills.js');

try {
  const orchestrator = createOrchestratorService();
  const before = orchestrator.status();
  assert.equal(before.ready, false, '没有角色时 ready 必须 false');
  assert.equal(before.enabled, true);
  assert.equal(before.steps.length, 4);
  assert.equal(before.platforms.length, 2, '桌宠是第三方模块，不出现在主编排平台列表');
  assert.equal(before.platforms.some((p) => p.id === 'pet'), false);
  assert.equal(orchestrator.inlineBlock('bili'), '', '没有角色时不应生成内联块');

  const created = createCharacter({ name: '主编排测试', personaText: '# 角色卡：主编排测试\n' });
  switchCharacter(created.character.id);
  const paths = characterPaths(created.character.id);

  const card = emptyCharacterCard({ name: '主编排测试', characterId: created.character.id });
  card.values.ji.identity.realName = '主编排测试';
  card.values.ji.identity.idNumber = '110101199001011234';
  card.values.ji.romance.firstLove = '只给私聊';
  writeCharacterCard(paths.dir, card, { name: '主编排测试', backup: false });
  fs.writeFileSync(paths.innerState, JSON.stringify(emptyInnerState(), null, 2));
  saveSkill(paths.dir, {
    title: 'B站先看评论区', summary: '先看氛围再说话', scope: 'bili',
    body: '先读评论区，再决定要不要接话。', source: 'owner',
  }, Date.now());

  const status = orchestrator.status({ bridgeRunning: true, schedulerRunning: false, petRunning: false });
  assert.equal(status.ready, true);
  assert.equal(status.character.name, '主编排测试');
  assert.equal(status.platforms.find((p) => p.id === 'qq')?.running, true);
  assert.equal(status.platforms.find((p) => p.id === 'bili')?.running, false);

  const bili = orchestrator.inlineBlock('bili');
  assert.match(bili, /角色之家 · 主编排（B站生物钟专属对话框）/);
  assert.ok(bili.includes('主编排测试'));
  assert.ok(bili.includes('【技巧 · 入口】') && bili.includes('home_skill'), 'B站块只给技巧入口');
  assert.ok(!bili.includes('B站先看评论区'), 'B站块不注入技巧标题/正文');
  assert.ok(!bili.includes('110101199001011234'), 'B站块不得含 secret');
  assert.ok(!bili.includes('只给私聊'), 'B站块不得含 private');

  const pet = orchestrator.inlineBlock('pet');
  assert.match(pet, /角色之家 · 主编排（桌宠专属对话框）/);
  assert.ok(pet.includes('只给私聊'), '桌宠块应含 private');
  assert.ok(!pet.includes('110101199001011234'), '桌宠块不得含 secret');

  fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({ characterHome: { enabled: false } }, null, 2));
  assert.equal(orchestrator.enabled(), false);
  assert.equal(orchestrator.inlineBlock('bili'), '', '总开关关闭后 B站块必须为空');
  assert.equal(orchestrator.inlineBlock('pet'), '', '总开关关闭后桌宠块必须为空');

  const scheduler = fs.readFileSync(new URL('../lib/scheduler.js', import.meta.url), 'utf8');
  assert.ok(scheduler.includes("orchestrator?.inlineBlock?.('bili')"), 'scheduler 未接主编排');
  const petChat = fs.readFileSync(new URL('../lib/pet-chat.js', import.meta.url), 'utf8');
  assert.ok(petChat.includes("orchestrator?.inlineBlock?.('pet')"), 'pet-chat 未接主编排');
  const index = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  const overview = fs.readFileSync(new URL('../lib/routes/overview.js', import.meta.url), 'utf8');
  assert.ok(index.includes('createOrchestratorService'), 'index 未创建主编排服务');
  assert.ok(overview.includes('orchestrator.status('), 'overview 未返回主编排状态');

  console.log('✓ test-orchestrator-host');
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tempDsh, { recursive: true, force: true }); } catch {}
}
