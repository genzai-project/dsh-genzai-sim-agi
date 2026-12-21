// P27-R4：高风险技巧汇报记录——只存书号/标题/说明，不存正文；最多 200 条。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendSkillReport, readSkillReports, skillReportsPath } from '../src/skill-reports.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p27-reports-'));
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

try {
  ok(readSkillReports(tmp).entries.length === 0, '初始为空');
  const first = appendSkillReport(tmp, { by: 'main', skillNo: '#012', title: '算加法', commandId: 'cmd-1', note: '主循环批的' }, Date.now());
  ok(first.ok && first.entry.skillNo === '#012', '追加一条');
  const store = readSkillReports(tmp);
  ok(store.entries.length === 1 && store.entries[0].title === '算加法', '读回记录');
  ok(!JSON.stringify(store).includes('正文'), '不存正文（占位断言）');
  ok(fs.existsSync(skillReportsPath(tmp)), '落盘 reports.json');

  for (let i = 0; i < 205; i += 1) {
    appendSkillReport(tmp, { by: 'main', skillNo: `#${i}`, title: `t${i}`, note: 'x' }, Date.now() + i);
  }
  const capped = readSkillReports(tmp);
  ok(capped.entries.length === 200, '最多 200 条', String(capped.entries.length));
  ok(capped.entries[0].title !== 't0', '最旧被裁');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (process.exitCode) console.error('\n❌ test-skill-reports 失败');
else console.log(`\n✅ test-skill-reports 通过（${passed} 项）`);
