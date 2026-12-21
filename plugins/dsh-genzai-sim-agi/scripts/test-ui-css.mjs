#!/usr/bin/env node
/** CSS 已从 01-core.js 拆到 console.css；这里只做静态完整性检查。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const cssFile = path.join(dir, '..', 'src-ui', 'console.css');
const css = fs.readFileSync(cssFile, 'utf8');
assert.ok(Buffer.byteLength(css) > 10000, `console.css 太短：${Buffer.byteLength(css)}`);
// P40 实踩：CSS 开头带 BOM 会让 `:root{--qbw-*}` 选择器变成 `\uFEFF :root`，变量整条失效。
assert.ok(!css.startsWith('\uFEFF'), 'console.css 不能以 BOM 开头（会让 :root 变量规则失效）');
assert.ok(!css.includes('</style>'), 'console.css 不得包含 </style>');
assert.ok(!css.includes('__QBW_CSS_JSON__'), 'console.css 不应含构建占位符');
let depth = 0;
for (const ch of css) {
  if (ch === '{') depth += 1;
  if (ch === '}') depth -= 1;
  assert.ok(depth >= 0, 'console.css 花括号提前闭合');
}
assert.equal(depth, 0, 'console.css 花括号未闭合');
assert.ok(css.includes('.qbw-v3'), 'console.css 缺少 .qbw-v3 作用域');

const client = fs.readFileSync(path.join(dir, '..', 'lib', 'client.js'), 'utf8');
assert.ok(!client.includes('__QBW_CSS_JSON__'), 'lib/client.js 仍含 CSS 占位符');
assert.ok(client.includes('.qbw-v3'), 'lib/client.js 未注入 CSS');

const manifest = JSON.parse(fs.readFileSync(path.join(dir, '..', 'src-ui', 'build.manifest.json'), 'utf8'));
assert.ok(manifest.css?.sha256 && manifest.css?.bytes > 10000, 'build.manifest.json 缺少 CSS 指纹');

console.log('✓ test-ui-css');
