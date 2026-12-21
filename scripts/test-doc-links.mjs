// 文档站内链接检查：只查 docs/ 与根 README 的相对 .md / 文件链接，跳过 http/#/mailto。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('.');
const files = [];
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (['node_modules', 'data', '.git', '_work'].includes(e.name)) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.md')) files.push(p);
  }
}
walk(path.join(ROOT, 'docs'));
for (const name of ['README.md', 'README.en.md', 'AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md']) {
  const p = path.join(ROOT, name);
  if (fs.existsSync(p)) files.push(p);
}

const broken = [];
const linkRe = /\]\(([^)\s]+)\)/g;
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  let m;
  while ((m = linkRe.exec(text))) {
    let target = m[1];
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    target = target.split('#')[0];
    if (!target || !target.includes('.')) continue;
    const abs = path.resolve(path.dirname(file), target);
    if (!fs.existsSync(abs)) broken.push(`${path.relative(ROOT, file)} -> ${target}`);
  }
}

if (broken.length) {
  console.error(`❌ 文档坏链 ${broken.length} 处：`);
  for (const line of broken.slice(0, 40)) console.error(`   - ${line}`);
  process.exit(1);
}
console.log(`✓ test-doc-links：${files.length} 个文档，链接全部有效`);
