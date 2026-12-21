// 只读报告：测试脆化程度（不进门禁，B2/B3 用它选试点、量降幅）。
//
// 统计口径：
//   · totalIncludes：文件里所有 `.includes(`；
//   · sourceIncludes：只统计「fs.readFileSync 读源码」那个变量上的 `.includes(`；
//     数据文件（dsh/agent-presets、config.example.json 等）不算源码扫描。
// 这样不会为了凑 -100 去删行为断言（那些 `.includes()` 是断言服务返回值，不是读源码）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const JSON_OUT = process.argv.includes('--json');
const SOURCE_MARKERS = ['src/', 'lib/client.js', 'lib/index.js', 'lib/routes/', 'lib/services/', 'plugins/dsh-genzai-sim-agi/lib/', 'src-ui/'];

function isSourcePath(text) {
  const s = String(text ?? '').replaceAll('\\', '/');
  return SOURCE_MARKERS.some((marker) => s.includes(marker));
}

const rows = [];
for (const name of fs.readdirSync(SCRIPTS)) {
  if (!name.startsWith('test-') || !name.endsWith('.mjs')) continue;
  if (name === 'test-audit.mjs' || name === 'test-tags.mjs') continue;
  const text = fs.readFileSync(path.join(SCRIPTS, name), 'utf8');
  const totalIncludes = (text.match(/\.includes\(/g) || []).length;
  const reads = [...text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*fs\.readFileSync\(([^\n]*)/g)]
    .map((match) => ({ variable: match[1], pathText: match[2] }));
  const sourceVars = reads.filter((entry) => isSourcePath(entry.pathText));
  let sourceIncludes = 0;
  for (const entry of sourceVars) sourceIncludes += text.split(`${entry.variable}.includes(`).length - 1;
  if (!totalIncludes) continue;
  rows.push({
    file: name,
    totalIncludes,
    sourceIncludes,
    readsSource: sourceVars.length > 0,
    sourceVars: sourceVars.map((entry) => entry.variable),
  });
}

rows.sort((a, b) => b.sourceIncludes - a.sourceIncludes || b.totalIncludes - a.totalIncludes);
const totalSource = rows.reduce((sum, row) => sum + row.sourceIncludes, 0);
const totalAll = rows.reduce((sum, row) => sum + row.totalIncludes, 0);
const testsWithSource = rows.filter((row) => row.readsSource).length;

if (JSON_OUT) {
  console.log(JSON.stringify({ totalIncludes: totalAll, totalSourceIncludes: totalSource, testsWithSource, rows }, null, 2));
} else {
  console.log('测试脆化报告（只读；sourceIncludes = fs.readFileSync 源码变量上的 .includes()）');
  console.log(`扫描 ${rows.length} 个测试；全部 .includes() ${totalAll} 处；源码扫描型 ${totalSource} 处；读源码的测试 ${testsWithSource} 个。\n`);
  console.log('source  total  测试');
  for (const row of rows.slice(0, 30)) {
    console.log(`${String(row.sourceIncludes).padStart(6)}  ${String(row.totalIncludes).padStart(4)}  ${row.file}${row.sourceVars.length ? `  (${row.sourceVars.join(',')})` : ''}`);
  }
  if (rows.length > 30) console.log(`…另有 ${rows.length - 30} 个测试`);
}
