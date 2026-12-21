// P18-R6：设置页的共用硬边界编辑器——源码、构建产物、样式、API 四处接线。
import assert from 'node:assert/strict';
import fs from 'node:fs';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const source = fs.readFileSync('plugins/dsh-genzai-sim-agi/src-ui/08c-prompt-inject.js', 'utf8');
const client = fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/client.js', 'utf8');
const css = fs.readFileSync('plugins/dsh-genzai-sim-agi/src-ui/console.css', 'utf8');
const route = fs.readFileSync('plugins/dsh-genzai-sim-agi/lib/routes/prompt-modules.js', 'utf8');

for (const [text, label] of [
  ['所有系统共用的硬边界', '标题'],
  ['hard-boundary-save', '保存动作'],
  ['hard-boundary-reset', '恢复动作'],
  ['hardBoundary', '读取字段'],
  ['data/hard-boundary.md', '落盘说明'],
]) {
  ok(source.includes(text), `源码有${label}`);
  ok(client.includes(text), `构建产物有${label}`);
}
ok(css.includes('.qbw-pi-hard'), '样式有硬边界卡');
ok(route.includes('hard-boundary-save') && route.includes('hard-boundary-reset'), 'API 有保存/恢复');
ok(route.includes('hardBoundary: hardBoundaryPayload'), 'GET/POST 返回 hardBoundary');
ok(!source.includes('import '), 'src-ui 不写 ESM import');

if (failures) {
  console.error(`\n❌ test-p18-hard-boundary-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p18-hard-boundary-ui 通过');
