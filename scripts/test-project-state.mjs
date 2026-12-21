#!/usr/bin/env node
/**
 * test-project-state.mjs —— 状态页门禁（P61-R4）。
 *
 * 钉四件事：
 *   1. `docs/PROJECT-STATE.md` 存在（所有「会变的数字」的唯一写处）；
 *   2. 抬头有「更新于」+ 日期，且写明生成方式（怎么更新、谁是权威）；
 *   3. `gen-project-state.mjs` 的每个字段在页面上都有、且非空（字段清单由生成器导出，改口径只改一处）；
 *   4. 跑 `node scripts/gen-project-state.mjs --check`：页面数字与实测不一致 → 退出 1（门禁红）。
 *
 * 只读：不写任何文件（`--check` 也只是读 + 跑门禁命令）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FIELD_LABELS, STATE_FILE, parsePage } from './gen-project-state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

ok(fs.existsSync(STATE_FILE), '存在 docs/PROJECT-STATE.md');
if (!fs.existsSync(STATE_FILE)) { console.error('\n1 项失败'); process.exit(1); }

const text = fs.readFileSync(STATE_FILE, 'utf8');
const size = fs.statSync(STATE_FILE).size;

// 2. 抬头：更新于 + 日期 + 生成方式（允许 `**更新于**：` 这种加粗写法）
ok(/更新于\**\s*[：:]\s*\d{4}-\d{2}-\d{2}/.test(text), '抬头有「更新于」+ 日期');
ok(text.includes('gen-project-state.mjs'), '抬头写明生成方式（gen-project-state.mjs）');
ok(text.includes('PROJECT-STATE') && (text.includes('唯一') || text.includes('只有')), '抬头写明「唯一写会变数字的地方」');
ok(!/手动[改维]?[护]?数字/.test(text), '没有鼓励手改数字的说法');

// 3. 每个字段都在且非空
const fields = parsePage(text);
for (const label of FIELD_LABELS) {
  const value = fields.get(label);
  ok(value !== undefined && value.trim().length > 0, `字段「${label}」有值`,
    value === undefined ? '页面里找不到这一行' : '值为空');
}

// 关键字段的形态（不是钉具体数字，是钉「别写空话」）
ok(/^\d+\.\d+\.\d+$/.test((fields.get('版本') ?? '').trim()), '版本是 x.y.z 形态', fields.get('版本'));
ok(/\d/.test(fields.get('门禁文件数') ?? ''), '门禁文件数是数字', fields.get('门禁文件数'));
ok(/\d/.test(fields.get('断言数（静态计数）') ?? ''), '断言数带数字', fields.get('断言数（静态计数）'));
ok(/\d/.test(fields.get('bridge.js 行数') ?? ''), 'bridge.js 行数带数字', fields.get('bridge.js 行数'));

// 4. 与实测一致（调生成器 --check）
const result = spawnSync(process.execPath, ['scripts/gen-project-state.mjs', '--check'], {
  cwd: ROOT, encoding: 'utf8', timeout: 300_000,
});
ok(result.status === 0, 'gen-project-state --check 通过（数字与实测一致）',
  `${(result.stdout ?? '').trim()}\n${(result.stderr ?? '').trim()}`.trim());

if (failures) { console.error(`\n❌ test-project-state 失败 ${failures} 项`); process.exit(1); }
console.log(`\n✅ test-project-state 通过（${size} B，${FIELD_LABELS.length} 个字段与实测一致）`);
