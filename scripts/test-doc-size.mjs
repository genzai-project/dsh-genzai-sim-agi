#!/usr/bin/env node
/**
 * test-doc-size.mjs —— 文档限长门禁（P61-R4）。
 *
 * 钉四件事（`docs/STANDARDS.md` §6 的「限长」一行就是这张表）：
 *   · `docs/SESSION-BRIEF.md` ≤ 8KB   —— 交接简报只写「现在/下一步/未验/最近提交」
 *   · `docs/CONTEXT-MAP.md`   ≤ 8KB   —— 一页纸，不许长成第二个 SESSION-BRIEF
 *   · `AGENTS.md`             ≤ 12KB  —— 干活规矩，只留能改变行为的
 *   · `docs/STANDARDS.md`     ≤ 20KB  —— 一页标准入口（`test-standards-links` 也钉同一上限）
 *
 * 只读：不写任何文件。超了就把历史挪走（`docs/archive/` 或工作区 `_work/`），别靠删段落压字数。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIMITS = Object.freeze([
  { file: 'docs/SESSION-BRIEF.md', max: 8 * 1024, why: '交接简报只写现在/下一步/未验/最近提交；历史进 docs/archive 或 _work' },
  { file: 'docs/CONTEXT-MAP.md', max: 8 * 1024, why: '一页纸：该读什么/别读什么；不要写成第二个 SESSION-BRIEF' },
  { file: 'AGENTS.md', max: 12 * 1024, why: '只留能改变行为的规矩；细节链到 docs/' },
  { file: 'docs/STANDARDS.md', max: 20 * 1024, why: '一页标准入口，细则在专题文档' },
]);

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

for (const { file, max, why } of LIMITS) {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) { ok(false, `存在 ${file}`); continue; }
  const size = fs.statSync(abs).size;
  const kb = (max / 1024).toFixed(0);
  ok(size <= max, `${file} ≤${kb}KB（当前 ${size} B）`, `超了 ${size - max} B —— ${why}`);
}

// 反向保护：四份文档都得在，别用「删文件」过关。
for (const { file } of LIMITS) ok(fs.existsSync(path.join(ROOT, file)), `${file} 仍在仓库里`);

if (failures) { console.error(`\n❌ test-doc-size 失败 ${failures} 项`); process.exit(1); }
console.log('\n✅ test-doc-size 通过');
