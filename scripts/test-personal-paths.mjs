// 个人信息门禁：禁止真实 Windows 用户名出现在公开仓库的代码/文档里（占位符 <用户目录>/%USERPROFILE% 允许）。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('.');
// `build` / `.gradle` / `.kotlin` 是构建生成物（安卓壳会写入本机绝对路径），
// 已由 .gitignore 排除、不进仓库；扫它们只会把 CI 文件名当隐私泄露。
const SKIP = new Set(['node_modules', 'data', '.git', '_work', 'release', 'assets', 'dist', 'build', '.gradle', '.kotlin']);
const TEXT = /\.(md|js|mjs|cjs|json|txt|yml|yaml|bat|ps1|html|css)$/i;
const files = [];
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (TEXT.test(e.name)) files.push(p);
  }
}
walk(ROOT);

const offenders = [];
const userPath = /C:\\Users\\(?!<|%|你|用户|someone|example|user)[A-Za-z0-9._-]{2,}/g;
const qqFixture = new RegExp('private:' + '100200300', 'g');
for (const file of files) {
  const rel = path.relative(ROOT, file);
  if (rel.startsWith('docs/cases/')) continue; // 历史 case 已归档；新 case 不写个人信息
  const text = fs.readFileSync(file, 'utf8');
  for (const re of [userPath, qqFixture]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const line = text.slice(0, m.index).split('\n').length;
      offenders.push(`${rel}:${line} ${m[0]}`);
    }
  }
}

if (offenders.length) {
  console.error(`❌ 发现 ${offenders.length} 处本机个人信息：`);
  for (const line of offenders.slice(0, 30)) console.error(`   - ${line}`);
  console.error('   改成 <用户目录> / %USERPROFILE% / 10001 等占位符。');
  process.exit(1);
}
console.log(`✓ test-personal-paths：${files.length} 个文件，无本机用户路径/真实 QQ 夹具`);
