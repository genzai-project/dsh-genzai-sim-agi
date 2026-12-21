// P27-R2：技巧 v4 底座——书号稳定、读者、标签、重建、归档不复用、使用次数不动排序。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILLS_VERSION, saveSkill, readSkill, readSkillsIndex, archiveSkill, setSkillReaders,
  skillStats, skillsPaths,
} from '../src/skills.js';
import { readSkillShelves, writeSkillShelves, seedShelves } from '../src/skill-shelves.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skill-v4-'));
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

try {
  const first = saveSkill(tmp, { id: 'alpha', title: '甲技巧', summary: '第一条', whenToUse: '甲什么时候用', body: '正文甲', readers: ['qq-group'] });
  ok(first.ok && first.entry.no > 0, '保存时分配书号');
  ok(first.entry.whenToUse === '甲什么时候用', '保存时写 whenToUse');
  ok(saveSkill(tmp, { id: 'alpha', title: '甲技巧', whenToUse: '乙'.repeat(60), body: '正文甲' }).entry.whenToUse.length <= 40, 'whenToUse 超过 40 字被截断');
  saveSkill(tmp, { id: 'alpha', title: '甲技巧', summary: '第一条', whenToUse: '甲什么时候用', body: '正文甲', readers: ['qq-group'] });
  const alphaNo = first.entry.no;
  saveSkill(tmp, { id: 'beta', title: '乙技巧', summary: '第二条', body: '正文乙', readers: ['qq-private'] });
  const index = readSkillsIndex(tmp);
  ok(index.version === SKILLS_VERSION, '索引版本 4');
  const betaNo = index.entries.find((entry) => entry.id === 'beta').no;
  ok(betaNo > alphaNo, '后建的拿到更大的书号');
  ok(new Set(index.entries.map((entry) => entry.no)).size === index.entries.length, '书号不重复');

  // 按书号读、按 id 读
  const byNo = readSkill(tmp, `#${String(alphaNo).padStart(3, '0')}`);
  ok(byNo?.id === 'alpha', '按 #003 形式读书号');
  ok(readSkill(tmp, 'alpha')?.body.includes('正文甲'), '按 id 读正文');

  // 读正文只动 useCount/lastUsedAt，不动 updatedAt
  const before = readSkillsIndex(tmp).entries.find((entry) => entry.id === 'alpha');
  const bumped = readSkill(tmp, 'alpha', { count: true });
  const after = readSkillsIndex(tmp).entries.find((entry) => entry.id === 'alpha');
  ok(bumped.useCount === before.useCount + 1, '读正文 useCount +1');
  ok(after.updatedAt === before.updatedAt, '读正文不更新 updatedAt（排序不跳）');
  ok(after.lastUsedAt && after.lastUsedAt !== before.lastUsedAt, '读正文更新 lastUsedAt');

  // 索引丢了：从 md + meta 重建，书号/读者/标签不丢
  fs.rmSync(skillsPaths(tmp).index, { force: true });
  const rebuilt = readSkillsIndex(tmp);
  const alpha = rebuilt.entries.find((entry) => entry.id === 'alpha');
  ok(alpha && alpha.no === alphaNo, '重建后书号不变');
  ok(alpha && alpha.readers.includes('qq-group'), '重建后读者不丢');
  ok(alpha?.whenToUse === '甲什么时候用', '重建后 whenToUse 不丢');
  ok(alpha?.tags.includes('场景:群聊') === false, '没有系统标签的条目不会凭空加功能标签');

  // 语言模式：功能标签自动挂，主人删不掉
  saveSkill(tmp, { id: 'lang-sim-owner', title: '语言模式 · 仿真（主人）', summary: '例子', body: '正文', tags: ['场景:私聊'], readers: ['qq-private'] });
  let lang = readSkill(tmp, 'lang-sim-owner');
  ok(lang.tags.includes('功能:语言模式') && lang.tags.includes('模式:仿真') && lang.tags.includes('对象:主人'), '语言模式自动挂功能标签');
  saveSkill(tmp, { id: 'lang-sim-owner', title: '语言模式 · 仿真（主人）', tags: ['只有自由标签'], body: '正文', readers: ['qq-private'] });
  lang = readSkill(tmp, 'lang-sim-owner');
  ok(lang.tags.includes('功能:语言模式') && lang.tags.includes('只有自由标签'), '主人改标签不能删功能标签');

  // 桌宠：读者含 pet 且只给 pet 时挂功能:桌宠；移走读者后系统标签撤掉
  saveSkill(tmp, { id: 'pet-rule', title: '桌宠规则', body: '正文', readers: ['pet'] });
  ok(readSkill(tmp, 'pet-rule').tags.includes('功能:桌宠'), '桌宠技巧自动挂功能:桌宠');
  setSkillReaders(tmp, 'pet-rule', ['qq-group']);
  ok(!readSkill(tmp, 'pet-rule').tags.includes('功能:桌宠'), '读者移走后撤掉功能:桌宠');
  ok(readSkill(tmp, 'pet-rule').readers.includes('qq-group'), '读者改成功');

  // 归档后书号不复用
  const archivedNo = readSkill(tmp, 'beta').no;
  archiveSkill(tmp, 'beta');
  saveSkill(tmp, { id: 'gamma', title: '丙技巧', body: '正文丙' });
  ok(readSkill(tmp, 'gamma').no > archivedNo, '归档后新技巧不复用旧书号');
  ok(readSkill(tmp, 'gamma').readers.length === 0, '新技巧默认只有主循环/工作能读');

  // 书单播种：只存书号，且按读者过滤
  const shelf = seedShelves(readSkillsIndex(tmp).entries, { limit: 3 });
ok(Object.keys(shelf.shelves).length === 7, '七个系统各一份书单（P73-S2 加微信）');
  const petShelf = shelf.shelves.pet;
  ok(petShelf.every((no) => {
    const entry = readSkillsIndex(tmp).entries.find((row) => row.no === no);
    return entry && entry.readers.includes('pet');
  }), '桌宠书单只含桌宠能读的');
  writeSkillShelves(path.join(tmp, 'skills'), shelf);
  const written = readSkillShelves(path.join(tmp, 'skills'));
  ok(Object.values(written.shelves).every((list) => list.every((no) => Number.isInteger(no))), '书单只装序号');
  ok(written.shelves.pet.length === petShelf.length, '书单落盘');

  const stats = skillStats(tmp);
  ok(stats.byReader.pet >= 1 || stats.byReader['qq-group'] >= 1, 'stats 带读者计数');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (process.exitCode) {
  console.error(`\n❌ test-skill-v4 失败`);
} else {
  console.log(`\n✅ test-skill-v4 通过（${passed} 项）`);
}
