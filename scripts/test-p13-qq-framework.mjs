// P13-R1：QQ 框架两处矛盾文案 + 默认门禁不再引用不可读段（不启桥接、不发 QQ）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_GATES,
  DEFAULT_LAYOUTS,
  PROMPT_SEGMENTS,
  findSegmentDef,
  listPromptSegments,
} from '../src/prompt-modules.js';
import { migrateStore, migrateFile } from './migrate-p13-qq-framework.mjs';

let passed = 0;
let failed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failed += 1; console.error(`❌ ${label} ${extra}`); }
}

// ── 1. 工厂正文：两条矛盾句已经换掉 ──────────────────────────────────────
const def = findSegmentDef('qq-framework', 'qq');
const body = String(def?.factoryBody ?? def?.referenceBody ?? '');
ok(body.includes('我不能跑 bili_cli'), 'P74-R21 框架：B站 走 bili_cli 的说法统一了且明确 QQ 不能跑');
ok(!body.includes('B站 只走 bili_cli'), '框架：不再有「B站 只走 bili_cli」');
ok(body.includes('心念=我的内心流水（主循环醒着尽量一分钟一条，没想好的先置顶）；QQ 这边只读、不能写，有想说的走 request。'), '框架：心念频率只对主循环成立');
ok(!body.includes('醒着尽量一分钟一条，没想好的先置顶；QQ 只能读，改走 request。'), '框架：不再有对 QQ 的「一分钟一条」');
ok(body.includes('不能跑 bili_cli'), '框架：QQ 不能跑 bili_cli 的边界保留');

// ── 2. 默认门禁：不再引用 pointer-address，且默认值都可在默认布局里满足 ──
ok(Array.isArray(DEFAULT_GATES.qq.requiredReads) && DEFAULT_GATES.qq.requiredReads.length === 0, '默认 QQ 门禁不挂必读');
for (const [platform, gate] of Object.entries(DEFAULT_GATES)) {
  const layout = new Set(DEFAULT_LAYOUTS[platform] ?? []);
  const missing = (gate.requiredReads ?? []).filter((id) => !layout.has(id));
  ok(missing.length === 0, `${platform} 默认门禁引用的段都在默认布局里`, JSON.stringify(missing));
}

// P18-R2：pointer-address 定义已删；QQ 不再有这段，也不作为必读
ok(!PROMPT_SEGMENTS.some((item) => item.id === 'pointer-address'), 'pointer-address 段定义已删除（P18-R2）');
const qqRows = listPromptSegments(os.tmpdir(), 'qq').segments ?? [];
ok(!qqRows.some((item) => item.id === 'pointer-address'), 'pointer-address 不在 QQ 列表');

// ── 3. 迁移：命中、幂等、dry-run 不写、apply 备份 ─────────────────────────
const oldBody = [
  '【QQ 框架】',
  '- 协作：B站 只走 bili_cli；子系统之间走命令表。',
  '  心念=内心流水，醒着尽量一分钟一条，没想好的先置顶；QQ 只能读，改走 request。',
  '- 运行：你不能跑 bili_cli。',
].join('\n');
const store = { version: 4, layout: { qq: ['qq-framework'] }, segments: { 'qq-framework': { body: oldBody } } };
const first = migrateStore(store);
ok(first.changed === true && first.hits[0] === 1 && first.hits[1] === 1, '迁移命中两处');
ok(store.segments['qq-framework'].body.includes('QQ 不碰') && store.segments['qq-framework'].body.includes('主循环醒着'), '迁移后是新文案');
const again = migrateStore(store);
ok(again.changed === false, '迁移幂等（第二次 0 改动）');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p13-migrate-'));
try {
  const file = path.join(tmp, 'prompt-modules.json');
  fs.writeFileSync(file, JSON.stringify({ version: 4, segments: { 'qq-framework': { body: oldBody } } }), 'utf8');
  const dry = migrateFile(file, { apply: false, backupDir: '' });
  ok(dry.ok === true && dry.changed === true, 'dry-run 报告待迁移');
  ok(JSON.parse(fs.readFileSync(file, 'utf8')).segments['qq-framework'].body === oldBody, 'dry-run 不写文件');
  const backupDir = path.join(tmp, 'backup');
  const applied = migrateFile(file, { apply: true, backupDir });
  ok(applied.ok === true && applied.changed === true, 'apply 成功');
  ok(applied.backup && fs.existsSync(applied.backup), 'apply 留了备份');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).segments['qq-framework'].body;
  ok(saved.includes('B站由 B站子系统经 bili_cli 执行，QQ 不碰') && saved.includes('主循环醒着尽量一分钟一条'), '写回的是 P13 迁移文案');
  ok(migrateFile(file, { apply: true, backupDir }).changed === false, '再次 apply 0 改动');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n❌ test-p13-qq-framework 失败 ${failed} 项`);
  process.exit(1);
}
console.log(`\n🎉 test-p13-qq-framework 通过（${passed} 项）`);
assert.ok(true);
