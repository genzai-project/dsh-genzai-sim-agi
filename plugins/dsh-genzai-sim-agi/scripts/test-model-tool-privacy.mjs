#!/usr/bin/env node
/**
 * test-model-tool-privacy.mjs —— 模型工具的可见性/scope/写前隐私闸门契约。
 *
 * 这个测试专门防 2026-11-09 发现的三类回归：
 *   1) home_character_card(read) 的 values 把 private/secret 字段也给模型；
 *   2) home_character_card(patch) 能写当前场景不可见字段，或 force 覆盖主人；
 *   3) home_skill / home_memory_deep 的 list/index 把别的 scope 的条目给模型。
 * 另外钉住模型写路径与宿主共用 privacy guard，防止以后又各写一套。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  emptyCharacterCard, activeFieldList, audienceAllows, applyCardPatch, addCustomField,
} from '../../../src/character-card.js';
import { projectCardValues, filterFieldMeta } from '../../../src/model-visibility.js';
import { visibleSkillEntries } from '../../../src/skills.js';
import { filterMemoryIndexByKey } from '../../../src/memory-v2.js';
import {
  scanCard, scanPlans, scanSkillText, scanMemoryText, backupBeforeWrite,
} from '../../../src/character-home-guard.js';

const fail = (message) => { throw new Error(message); };

// ── 1. audience 矩阵 ────────────────────────────────────────────────────────
const publicField = { path: 'ji.identity.realName', visibility: 'public' };
const privateField = { path: 'ji.romance.firstLove', visibility: 'private' };
const secretField = { path: 'ji.identity.idNumber', visibility: 'secret' };
for (const audience of ['qq-group', 'qq-private', 'bili', 'pet']) {
  assert.equal(audienceAllows(publicField, audience), true, `${audience} 应看到 public`);
  assert.equal(audienceAllows(secretField, audience), false, `${audience} 不应看到 secret`);
}
assert.equal(audienceAllows(privateField, 'qq-group'), false, '群聊不应看到 private');
assert.equal(audienceAllows(privateField, 'bili'), false, 'B站不应看到 private');
assert.equal(audienceAllows(privateField, 'qq-private'), true, '私聊应看到 private');
assert.equal(audienceAllows(privateField, 'pet'), true, '桌宠应看到 private');

// ── 2. 卡 values / fieldMeta 投影 ───────────────────────────────────────────
let card = emptyCharacterCard({ name: '隐私测试', characterId: 'char-privacy' });
card.values.ji.identity.realName = '鲸鲸';
card.values.ji.identity.idNumber = '110101199001011234';
card.values.ji.romance.firstLove = '秘密';
card.fieldMeta['ji.identity.realName'] = { source: 'owner', at: '2026-11-09T00:00:00.000Z' };
card.fieldMeta['ji.identity.idNumber'] = { source: 'owner', at: '2026-11-09T00:00:00.000Z' };
card.fieldMeta['ji.romance.firstLove'] = { source: 'owner', at: '2026-11-09T00:00:00.000Z' };

const added = addCustomField(card, {
  dimension: 'ji', group: 'identity', label: '私密口头禅', visibility: 'private',
});
assert.equal(added.code, undefined, 'addCustomField 不应失败');
card = added.card;
card.values.ji.identity[added.field.id] = '只给私聊看';
card.fieldMeta[added.field.path] = { source: 'owner', at: '2026-11-09T00:00:00.000Z' };

const groupValues = projectCardValues(card, 'qq-group');
assert.equal(groupValues.ji.identity.realName, '鲸鲸');
assert.equal(groupValues.ji.identity.idNumber, undefined, '群聊 values 不应含 secret');
assert.equal(groupValues.ji.romance?.firstLove, undefined, '群聊 values 不应含 private');
assert.equal(groupValues.ji.identity[added.field.id], undefined, '群聊 values 不应含 private 自定义项');

const privateValues = projectCardValues(card, 'qq-private');
assert.equal(privateValues.ji.identity.realName, '鲸鲸');
assert.equal(privateValues.ji.identity.idNumber, undefined, '私聊 values 也不应含 secret');
assert.equal(privateValues.ji.romance.firstLove, '秘密', '私聊 values 应含 private');
assert.equal(privateValues.ji.identity[added.field.id], '只给私聊看', '私聊 values 应含 private 自定义项');

const groupMeta = filterFieldMeta(card, 'qq-group');
assert.ok(groupMeta['ji.identity.realName'], '群聊 fieldMeta 应含 public');
assert.equal(groupMeta['ji.identity.idNumber'], undefined, '群聊 fieldMeta 不应含 secret');
assert.equal(groupMeta['ji.romance.firstLove'], undefined, '群聊 fieldMeta 不应含 private');
const privateMeta = filterFieldMeta(card, 'qq-private');
assert.ok(privateMeta['ji.romance.firstLove'], '私聊 fieldMeta 应含 private');
assert.equal(privateMeta['ji.identity.idNumber'], undefined, '私聊 fieldMeta 不应含 secret');

// ── 3. patch 不可见字段：整次拒绝，不部分写入 ────────────────────────────────
card.values.ji.identity.realName = '旧名字';
const mixed = applyCardPatch(card, {
  ji: { identity: { realName: '新名字' }, romance: { firstLove: '新秘密' } },
}, { audience: 'qq-group' });
assert.equal(mixed.forbidden.length, 1, '群聊 patch private 应进 forbidden');
assert.equal(mixed.changed.length, 0, '有 forbidden 时不应部分写入可见字段');
assert.equal(mixed.card.values.ji.identity.realName, '旧名字', '可见字段也不应被写入');

const privatePatch = applyCardPatch(card, {
  ji: { romance: { firstLove: '新秘密' } },
}, { audience: 'qq-private' });
assert.equal(privatePatch.forbidden.length, 0, '私聊 patch private 不应被拒');
assert.equal(privatePatch.changed.length, 1, '私聊 patch private 应写入');
assert.equal(privatePatch.card.values.ji.romance.firstLove, '新秘密');

// ── 4. 技巧 scope ───────────────────────────────────────────────────────────
const skills = [
  { id: 'g', scope: 'global', updatedAt: '2026-11-09T00:00:01.000Z' },
  { id: 'qg', scope: 'qq-group', updatedAt: '2026-11-09T00:00:02.000Z' },
  { id: 'qp', scope: 'qq-private', updatedAt: '2026-11-09T00:00:03.000Z' },
  { id: 'b', scope: 'bili', updatedAt: '2026-11-09T00:00:04.000Z' },
];
assert.deepEqual(visibleSkillEntries(skills, 'qq-group').map((x) => x.id), ['g', 'qg']);
assert.deepEqual(visibleSkillEntries(skills, 'qq-private').map((x) => x.id), ['g', 'qp']);
assert.deepEqual(visibleSkillEntries(skills, 'bili').map((x) => x.id), ['g', 'b']);

// ── 5. 记忆索引 scope ───────────────────────────────────────────────────────
const index = [
  { id: 'pub', scope: '' },
  { id: 'shared', scope: 'shared' },
  { id: 'g1', scope: 'group:1' },
  { id: 'g2', scope: 'group:2' },
  { id: 'p1', scope: 'private:1' },
  { id: 'bili', scope: 'bili' },
];
assert.deepEqual(filterMemoryIndexByKey(index, 'group:1').map((x) => x.id), ['g1'], 'P26：空/shared 不再给群');
assert.deepEqual(filterMemoryIndexByKey(index, 'private:1').map((x) => x.id), ['p1'], 'P26：空/shared 不再给私聊');
assert.deepEqual(filterMemoryIndexByKey(index, 'bili').map((x) => x.id), ['bili'], 'P26：空/shared 不再给 B站');
assert.deepEqual(filterMemoryIndexByKey(index, '').map((x) => x.id), ['pub', 'shared'], 'P74-R3：主循环默认只读内围（旧空/shared 归内围）');
assert.deepEqual(filterMemoryIndexByKey(index, '', { mode: 'on-demand' }).map((x) => x.id), ['pub', 'shared', 'g1', 'g2', 'p1', 'bili'], 'P74-R3：主循环 on-demand 入口可读全部非真空');
assert.deepEqual(filterMemoryIndexByKey(index, '', { principal: { id: 'work' } }).map((x) => x.id), [], 'P74-R3：工作不再全权读角色聊天记忆');

// ── 6. 共享隐私 guard ───────────────────────────────────────────────────────
assert.equal(scanCard(emptyCharacterCard({ name: '干净' })), null, '空卡不应命中隐私');
const secretCard = emptyCharacterCard({ name: '脏卡' });
secretCard.values.ji.identity.realName = `sk-${'a'.repeat(24)}`;
assert.equal(scanCard(secretCard)?.code, 'CARD_PRIVACY');

const planProblem = scanPlans({ plans: { short: [{ text: '我的身份证 110101199001011234' }], medium: [], long: [] } });
assert.equal(planProblem?.code, 'INNER_PRIVACY');
assert.equal(scanPlans({ plans: { short: [], medium: [], long: [] } }), null);

assert.equal(scanSkillText({ body: `ghp_${'a'.repeat(24)}` })?.code, 'SKILL_PRIVACY');
assert.equal(scanSkillText({ title: '干净技巧', summary: '一句话', body: '正常内容' }), null);

assert.equal(scanMemoryText('住址：北京市朝阳区某小区')?.code, 'MEMORY_PRIVACY');
assert.equal(scanMemoryText('今天下雨，她想起小时候。'), null);

// 备份：同目录 backups/，保留上限生效
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-guard-'));
try {
  const file = path.join(temp, 'character-card.json');
  fs.writeFileSync(file, '{"a":1}\n');
  for (let i = 0; i < 3; i += 1) {
    const dest = backupBeforeWrite(file, { label: 'character-card', keep: 2 });
    assert.ok(dest && fs.existsSync(dest), `第 ${i + 1} 次备份应落盘`);
  }
  const backups = fs.readdirSync(path.join(temp, 'backups'))
    .filter((name) => name.startsWith('character-card-') && name.endsWith('.json'));
  assert.equal(backups.length, 2, `备份应只保留 2 份，实际 ${backups.length}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

// ── 7. 源码接线：桥接必须用这些函数，模型面不能有 force ──────────────────────
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const bridge = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
const homeTools = fs.readFileSync(path.join(root, 'src/bridge/routes/social-v2-home-tools.js'), 'utf8');
const bridgeSources = `${bridge}\n${homeTools}`;
for (const marker of [
  'projectCardValues(card, audience)',
  'filterFieldMeta(card, audience)',
  'CARD_FIELD_VISIBILITY',
  'CARD_FORCE_FORBIDDEN',
  'filterMemoryIndexByKey',
  'visibleSkillEntries',
  'scanCard(',
  'scanPlans(state)',
  'scanSkillText({ ...body',
  'scanMemoryText(',
]) {
  assert.ok(bridgeSources.includes(marker), `bridge/home-tools 缺少接线标记：${marker}`);
}
const mcp = fs.readFileSync(path.join(root, 'src/mcp-snowluma-safe.js'), 'utf8');
assert.ok(!/force:\s*z\.boolean/.test(mcp), 'MCP 不应再把 force 暴露给模型');
const characterRoutes = fs.readFileSync(path.join(root, 'plugins/dsh-genzai-sim-agi/lib/routes/characters.js'), 'utf8');
assert.ok(characterRoutes.includes('CHARACTER_DELETE_CURRENT'), 'handleCharacters 应给当前角色删除稳定 code');

console.log('✓ test-model-tool-privacy');
