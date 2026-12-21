// R7：一条技巧可以同时有文本层+程序层；任一层可空；程序权限分级；提议只有批准后才落库。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveSkill, readSkill, readSkillsIndex, skillStats, archiveSkill } from '../src/skills.js';
import { proposeSkill, listPendingSkillProposals, resolveSkillProposal } from '../src/skill-proposals.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skill-layers-'));
try {
  const text = saveSkill(tmp, { id: 'mix', title: '混合技巧', summary: '两层', body: '文本正文', scope: 'global' });
  ok(text.ok && text.entry.text === true && text.entry.program === false, '先建文本层');
  let skill = readSkill(tmp, 'mix');
  ok(skill.body.includes('文本正文') && !skill.code, '文本层可读');

  saveSkill(tmp, { id: 'mix', title: '混合技巧', summary: '两层', body: '文本正文', code: 'module.exports = () => ({ok:true})', kind: 'both', permissions: 1, enabled: false });
  skill = readSkill(tmp, 'mix');
  ok(skill.text === true && skill.program === true && skill.body && skill.code, '同一 id 可以两层都有');
  ok(skill.permissions === 1 && skill.enabled === false, '程序默认草稿/1 级');

  saveSkill(tmp, { id: 'rebuild', title: '重建示例', body: '正文', code: 'module.exports = () => 1', kind: 'both', permissions: 1 });
  fs.rmSync(path.join(tmp, 'skills', 'index.json'), { force: true });
  const rebuilt = readSkill(tmp, 'rebuild');
  ok(rebuilt?.text === true && rebuilt?.program === true && rebuilt.body && rebuilt.code, '重建索引保留两层');

  saveSkill(tmp, { id: 'mix', title: '混合技巧', summary: '两层', body: '', code: 'module.exports = () => ({ok:true})', kind: 'program', permissions: 2, enabled: true });
  skill = readSkill(tmp, 'mix');
  ok(skill.text === false && skill.program === true, '可以只留程序层');
  ok(skill.permissions === 2 && skill.enabled === true, '主人可存 2 级权限');
  ok(fs.readdirSync(path.join(tmp, 'skills', '_archive')).some((name) => name.startsWith('mix-text')), '移除的文本层进归档');

  const model = saveSkill(tmp, { id: 'model', title: '模型程序', code: 'module.exports = () => 1', source: 'model', permissions: 1, enabled: true });
  ok(model.entry.enabled === false, '模型写入不能自己启用');

  const stats = skillStats(tmp);
  ok(stats.total >= 2 && stats.programs >= 2, 'stats 程序计数');
  ok(readSkillsIndex(tmp).version === 4, '索引版本 4');

  // 提议：批准前不落库
  const proposal = proposeSkill(tmp, { action: 'create', title: '工作提议', summary: '待确认', body: '正文', code: 'module.exports=()=>2', skillId: 'proposed', permissions: 1 }, { proposedBy: 'work', note: '测试' });
  ok(proposal.ok === true && listPendingSkillProposals(tmp).length === 1, '工作可提议新技巧');
  ok(readSkill(tmp, 'proposed') === null, '批准前不落库');
  const approved = resolveSkillProposal(tmp, proposal.proposal.id, 'approve', { by: 'owner' });
  ok(approved.ok === true, '主人批准');
  const proposed = readSkill(tmp, 'proposed');
  ok(proposed?.text === true && proposed?.program === true, '批准后两层落库');
  ok(proposed?.enabled === false, '批准的新程序仍是草稿');
  ok(listPendingSkillProposals(tmp).length === 0, '批准后从待办移除');

  // grant 提议：批准后改权限
  const grant = proposeSkill(tmp, { action: 'grant', skillId: 'mix', permissions: 1 }, { proposedBy: 'work' });
  const before = readSkill(tmp, 'mix');
  resolveSkillProposal(tmp, grant.proposal.id, 'approve', { by: 'owner' });
  const after = readSkill(tmp, 'mix');
  ok(before.permissions === 2 && after.permissions === 1, 'grant 提议批准后权限生效');

  const rejected = proposeSkill(tmp, { action: 'grant', skillId: 'mix', permissions: 3 }, { proposedBy: 'work' });
  resolveSkillProposal(tmp, rejected.proposal.id, 'reject', { by: 'owner' });
  ok(readSkill(tmp, 'mix').permissions === 1, '拒绝的提议不改权限');

  archiveSkill(tmp, 'mix');
  ok(readSkill(tmp, 'mix') === null, '归档后读不到');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-skill-layers 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-skill-layers 通过');
