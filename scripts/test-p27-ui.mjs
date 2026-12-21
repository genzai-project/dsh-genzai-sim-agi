#!/usr/bin/env node
/** test-p27-ui.mjs —— P27-R5：技巧页固定高度工作台/书号/筛选/详情，不再是无限长。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plugin = path.join(root, 'plugins', 'dsh-genzai-sim-agi');
const client = fs.readFileSync(path.join(plugin, 'lib', 'client.js'), 'utf8');
const source = fs.readFileSync(path.join(plugin, 'src-ui', '13b-skills.js'), 'utf8');
const css = fs.readFileSync(path.join(plugin, 'src-ui', 'console.css'), 'utf8');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failures += 1; console.error(`  ✗ ${name}\n    ${error.message}`); }
}

console.log('test-p27-ui');

check('固定高度工作台 + 左右独立滚动', () => {
  assert.match(css, /\.qbw-skill-workspace\{[^}]*--qbw-skill-h:clamp\(480px,62vh,720px\)/);
  assert.match(css, /\.qbw-skill-pane\{[^}]*height:var\(--qbw-skill-h/);
  assert.match(css, /\.qbw-skill-scroll\{[^}]*overflow-y:auto/);
  assert.match(css, /@container \(max-width:780px\)\{[^}]*qbw-skill-workspace/);
});

check('页面有书号/搜索/标签/读者筛选', () => {
  assert.match(source, /qbw-skill-no/);
  assert.match(source, /formatNo/);
  // P64-R5：占位从「或打拼音」改成真实可命中示例（接话/群规/早安）。
  assert.match(source, /搜标题\/标签，例如 接话/);
  assert.match(source, /qbw-skill-tagrow/);
  assert.match(source, /全部读者/);
  assert.match(source, /仅主循环\/工作/);
});

check('列表/详情/编辑分离', () => {
  assert.match(source, /qbw-skill-list/);
  assert.match(source, /qbw-skill-row/);
  assert.match(source, /qbw-skill-pane/);
  assert.match(source, /startEdit/);
  assert.match(source, /保存技巧/);
});

check('语言模式/程序区保留', () => {
  assert.match(source, /语言模式正文只在「提示词注入 → 语言模式」改/);
  assert.match(source, /试运行/);
  assert.match(source, /允许程序运行/);
});

check('旧的无限长两列样式已退役', () => {
  assert.equal(css.includes('.qbw-skill-layout'), false, 'CSS 仍有 qbw-skill-layout');
  assert.equal(source.includes('qbw-skill-layout'), false, '页面仍用 qbw-skill-layout');
});

check('子卡不写 height:100%', () => {
  assert.equal(source.includes('height: "100%"'), false);
  assert.equal(source.includes("height: '100%'"), false);
});

check('client 已包含新页面', () => {
  assert.match(client, /qbw-skill-workspace/);
  assert.match(client, /qbw-skill-toolbar/);
  assert.match(client, /详细设置 · 设置与模块/);
});

check('权限/书单/待审视图', () => {
  assert.match(source, /权限与书单/);
  assert.match(source, /常用书单/);
  assert.match(source, /待审技巧申请/);
  assert.match(source, /编辑后通过/);
  assert.match(source, /set-shelf/);
  assert.match(css, /\.qbw-skill-shelfrow/);
  assert.match(css, /\.qbw-skill-tabs/);
});

check('安全页有高风险技巧汇报卡', () => {
  const security = fs.readFileSync(path.join(plugin, 'src-ui', '16-security.js'), 'utf8');
  assert.match(security, /高风险技巧汇报/);
  assert.match(security, /skillReports/);
  assert.match(client, /高风险技巧汇报/);
});

if (failures) {
  console.error(`\n❌ test-p27-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p27-ui 通过');
