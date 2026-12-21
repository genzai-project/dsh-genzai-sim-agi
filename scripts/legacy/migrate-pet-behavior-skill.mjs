#!/usr/bin/env node
/**
 * @file scripts/legacy/migrate-pet-behavior-skill.mjs
 * @role 桌宠行为进技巧库：给当前角色补一条 scope=pet 的 `pet-behavior` 文本技巧。
 * @usage node scripts/legacy/migrate-pet-behavior-skill.mjs                 # dry-run（默认）
 *        node scripts/legacy/migrate-pet-behavior-skill.mjs --apply         # 备份后写入
 *        node scripts/legacy/migrate-pet-behavior-skill.mjs --character=char-xxx --apply
 * @note 只新增一条技巧，幂等；已有同 id/同标题就跳过。apply 前把 skills/ 备份到工作区 _work/。
 *       P75-R7 / D5-BE-L1：定义模块仍在 src/pet-behavior-skill.js，但头注已标 legacy-only/非运行时（仅本脚本引用）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { characterPaths, readCurrentCharacter } from '../../src/character-persona.js';
import { ensurePetBehaviorSkill } from '../../src/pet-behavior-skill.js';

// P60-R15：搬进 scripts/legacy/ 后多一层目录；ROOT=仓库根、WORKSPACE=工作区根（备份写 _work/）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKSPACE = path.resolve(ROOT, '..');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const argOf = (name) => {
  const hit = args.find((item) => item.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : '';
};

function resolveCharacterDir() {
  const wanted = argOf('--character') || argOf('--id');
  if (wanted) return characterPaths(wanted).dir;
  const cur = readCurrentCharacter();
  if (!cur?.id) throw new Error('读不到当前角色；传 --character=char-xxx');
  return characterPaths(cur.id).dir;
}

function backupSkills(dir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = path.join(WORKSPACE, '_work', `pet-skill-backup-${stamp}`);
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(dir, path.join(dest, 'skills'), { recursive: true });
  return dest;
}

try {
  const dir = resolveCharacterDir();
  if (!fs.existsSync(dir)) throw new Error(`角色目录不存在：${dir}`);
  const plan = ensurePetBehaviorSkill(dir, { apply: false });
  console.log(`[pet-behavior] 角色目录：${dir}`);
  console.log(`[pet-behavior] 结果：${JSON.stringify(plan)}`);
  if (plan.skipped === 'exists') {
    console.log('[pet-behavior] 已存在，跳过（幂等）。');
    process.exit(0);
  }
  if (!APPLY) {
    console.log('[pet-behavior] dry-run：加 --apply 才会写入（会先备份 skills/）。');
    process.exit(0);
  }
  const backup = backupSkills(path.join(dir, 'skills'));
  const done = ensurePetBehaviorSkill(dir, { apply: true });
  console.log(`[pet-behavior] 已备份：${backup}`);
  console.log(`[pet-behavior] 已写入：${JSON.stringify(done)}`);
  console.log('[pet-behavior] 去「技巧 → 适用场景=桌宠」就能看到/修改；删掉它桌宠会退回基础规则。');
} catch (error) {
  console.error(`[pet-behavior] 失败：${error?.message ?? error}`);
  process.exit(1);
}
