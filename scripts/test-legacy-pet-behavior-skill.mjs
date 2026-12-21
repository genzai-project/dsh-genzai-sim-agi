#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-legacy-pet-behavior-skill.mjs —— P75-R7 / D5-BE-L1：pet-behavior-skill 只属于 legacy 一次性迁移。
 * 临时目录夹具；不碰真实 data/，不执行写真实角色的迁移脚本。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensurePetBehaviorSkill, PET_BEHAVIOR_ID, PET_BEHAVIOR_TITLE, PET_BEHAVIOR_BODY } from '../src/pet-behavior-skill.js';

const ROOT = process.cwd();
const SRC_MOD = path.join(ROOT, 'src', 'pet-behavior-skill.js');
const LEGACY_DUP = path.join(ROOT, 'scripts', 'legacy', 'pet-behavior-skill.mjs');
const MIGRATE = path.join(ROOT, 'scripts', 'legacy', 'migrate-pet-behavior-skill.mjs');

// 1) 位置：定义留在原路径（不破坏安装清单/旧迁移脚本），头注标 legacy-only；无重复 legacy 定义
assert.equal(fs.existsSync(SRC_MOD), true, 'src/pet-behavior-skill.js 保留原路径');
assert.equal(fs.existsSync(LEGACY_DUP), false, 'scripts/legacy/ 下没有重复定义副本');
const migrateSrc = fs.readFileSync(MIGRATE, 'utf8');
assert.ok(migrateSrc.includes("from '../../src/pet-behavior-skill.js'"), '迁移脚本引用保持不变（旧链不断）');
const legacyModSrc = fs.readFileSync(SRC_MOD, 'utf8');
assert.ok(legacyModSrc.includes("from './skills.js'"), '定义仍按原相对路径 import src/skills.js');
assert.ok(legacyModSrc.includes('非运行时模块') && legacyModSrc.includes('legacy-only'), '定义头注写明 legacy-only/非运行时');
assert.ok(legacyModSrc.includes('请勿在任何运行时链路接入它'), '头注提醒不要在运行时接入');

// 2) 运行时（src / plugins lib / pet-app src）不再引用它
const hits = [];
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'legacy' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}
for (const dir of [path.join(ROOT, 'src'), path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib'), path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src')]) {
  for (const file of walk(dir)) {
    if (path.resolve(file) === path.resolve(SRC_MOD)) continue; // 定义文件自身（含头注文件名）不算运行时引用
    const src = fs.readFileSync(file, 'utf8');
    if (/pet-behavior-skill|ensurePetBehaviorSkill|PET_BEHAVIOR_TITLE/.test(src)) hits.push(path.relative(ROOT, file));
  }
}
assert.deepEqual(hits, [], `运行时源码（除定义文件自身）仍引用 pet-behavior-skill：${hits.join(', ')}`);

// 3) 迁移逻辑仍可用：dry-run 只计划不写盘；apply 幂等新增；重复调用 skipped=exists（临时目录）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p75-r7-pet-behavior-'));
try {
  assert.equal(PET_BEHAVIOR_ID, 'pet-behavior');
  assert.equal(PET_BEHAVIOR_TITLE, '桌宠怎么说话');
  assert.ok(PET_BEHAVIOR_BODY.includes('桌宠') && PET_BEHAVIOR_BODY.length > 100, '技巧正文常量仍完整');
  const plan = ensurePetBehaviorSkill(tmp, { apply: false });
  assert.equal(plan.ok, true);
  assert.equal(plan.planned, true, 'dry-run 返回计划');
  assert.equal(plan.id, 'pet-behavior');
  const dryIndexFile = path.join(tmp, 'skills', 'index.json');
  const dryEntries = fs.existsSync(dryIndexFile) ? JSON.parse(fs.readFileSync(dryIndexFile, 'utf8')).entries || [] : [];
  assert.equal(fs.existsSync(path.join(tmp, 'skills', 'pet-behavior.md')), false, 'dry-run 不写 pet-behavior 技巧文件');
  assert.equal(dryEntries.some((entry) => entry.id === 'pet-behavior'), false, 'dry-run 不把 pet-behavior 写进索引');
  const created = ensurePetBehaviorSkill(tmp, { apply: true });
  assert.equal(created.ok, true);
  assert.equal(created.created, true, 'apply 首次创建');
  assert.ok(created.chars === PET_BEHAVIOR_BODY.length && created.chars > 100);
  const again = ensurePetBehaviorSkill(tmp, { apply: true });
  assert.equal(again.ok, true);
  assert.equal(again.skipped, 'exists', '重复执行幂等跳过');
  const skillMd = path.join(tmp, 'skills', 'pet-behavior.md');
  assert.equal(fs.existsSync(skillMd), true, 'skills/pet-behavior.md 已落盘技巧文件');
  const savedText = fs.readFileSync(skillMd, 'utf8');
  assert.ok(savedText.includes('桌宠怎么说话') && savedText.includes('## 怎么做'), '落盘技巧含标题与正文');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log('✓ test-legacy-pet-behavior-skill');
