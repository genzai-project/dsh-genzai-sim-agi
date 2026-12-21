// @domain prompt
// P27-R7：功能标签接线——语言模式 6 条自动带 功能:语言模式/模式/对象；桌宠只给 功能:桌宠。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureLanguageModes, readLanguageModes, readLanguageModeBody } from '../src/language-modes.js';
import { saveSkill, readSkillsIndex, readSkill } from '../src/skills.js';
import { functionTagsFor } from '../src/skill-tags.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p27-tags-'));
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

try {
  const ensured = ensureLanguageModes(tmp);
  ok(ensured.ok === true && ensured.created.length === 6, '初始化 6 条语言模式', JSON.stringify(ensured.problems || []));
  const index = readSkillsIndex(tmp);
  const langEntries = index.entries.filter((entry) => entry.id.startsWith('lang-'));
  ok(langEntries.length === 6, '语言模式 6 条在索引里');
  ok(langEntries.every((entry) => entry.tags.includes('功能:语言模式')), '每条都带功能:语言模式');
  ok(langEntries.every((entry) => entry.tags.some((tag) => tag.startsWith('模式:'))), '每条都带模式标签');
  ok(langEntries.every((entry) => entry.tags.some((tag) => tag.startsWith('对象:'))), '每条都带对象标签');

  const modes = readLanguageModes(tmp);
  ok(modes.ok && modes.modes.length === 3, '按标签/兼容读出 3 个模式');
  ok(modes.modes.every((mode) => Object.values(mode.variants).every((variant) => !variant.missing)), '6 条正文都在');
  const body = readLanguageModeBody(tmp, 'sim', 'owner');
  ok(body.ok && body.body.length > 0, '按模式/对象读正文');

  saveSkill(tmp, { id: 'pet-rule', title: '桌宠规则', body: '正文', readers: ['pet'] });
  ok(readSkill(tmp, 'pet-rule').tags.includes('功能:桌宠'), '桌宠技巧自动带功能:桌宠');

  saveSkill(tmp, { id: 'global-rule', title: '通用规则', body: '正文', readers: ['qq-group', 'qq-private', 'bili', 'pet'] });
  ok(!readSkill(tmp, 'global-rule').tags.includes('功能:桌宠'), '全读者不自动挂桌宠');

  ok(functionTagsFor({ id: 'lang-min-owner', readers: ['qq-private'] }).includes('功能:语言模式'), 'functionTagsFor 语言模式');
  ok(functionTagsFor({ id: 'pet-x', readers: ['pet'] }).includes('功能:桌宠'), 'functionTagsFor 桌宠');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (process.exitCode) console.error('\n❌ test-p27-function-tags 失败');
else console.log(`\n✅ test-p27-function-tags 通过（${passed} 项）`);
