// 小字门禁（P16-R6）：`.qbw-hint` 只放状态/上限/后果；超过 80 字的解释必须进问号。
import assert from 'node:assert/strict';
import { MAX_HINT_CHARS, scanHintsFiles, scanHints } from './scan-ui-hints.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

ok(MAX_HINT_CHARS === 80, '阈值是 80 字');

const short = scanHintsFiles([
  { file: 'a.js', text: 'h("div", { className: "qbw-hint" }, "桥接在跑：暂不能归档")' },
]);
ok(short.length === 0, '短小字不报');

const longText = '这'.repeat(81);
const long = scanHintsFiles([
  { file: 'a.js', text: `h("div", { className: "qbw-hint" }, "${longText}")` },
]);
ok(long.length === 1, '超长小字被拦下');
ok(long[0].chars === 81, '记录实际字数', String(long[0]?.chars));
ok(long[0].line === 1 && long[0].file === 'a.js', '记录位置');

const ignored = scanHintsFiles([
  { file: 'a.js', text: `h(Module, { help: "${longText}" })` },
]);
ok(ignored.length === 0, 'help 里的长文（进问号）不报');

const hintOnly = scanHintsFiles([
  { file: 'a.js', text: `h("div", { className: "qbw-hint" }, "x")` },
]);
ok(hintOnly.length === 0, '不相关行不误报');

const real = scanHints({});
ok(Array.isArray(real), '真实扫描返回数组');
assert.deepEqual(real, [], `真实界面里不应有超长小字：${JSON.stringify(real.slice(0, 3))}`);

console.log(`✅ test-ui-hints：${passed} 项通过`);
