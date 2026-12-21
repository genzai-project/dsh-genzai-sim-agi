// D4：安全基线文档 + start.bat 引用不悬空。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const guide = path.join(ROOT, 'docs', 'SECURITY.md');
const startBat = path.join(ROOT, 'start.bat');

assert.equal(fs.existsSync(guide), true, '安全文档必须存在');
const text = fs.readFileSync(guide, 'utf8');
for (const token of ['ACL', 'DPAPI', 'CurrentUser', 'state/', 'config.json', '未覆盖']) {
  assert.ok(text.includes(token), `安全文档缺少：${token}`);
}
assert.ok(fs.readFileSync(startBat, 'utf8').includes('docs/SECURITY.md'),
  'start.bat 仍应指向安全文档');
assert.equal(fs.existsSync(path.join(ROOT, 'docs', 'SECURITY.md')), true,
  'start.bat 引用的路径必须存在');

console.log('✅ security-baseline：文档/引用/关键章节通过');
