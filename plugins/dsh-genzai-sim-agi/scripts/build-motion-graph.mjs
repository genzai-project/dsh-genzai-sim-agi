#!/usr/bin/env node
/**
 * P72-S1：统一动作图内核的单源双产物构建器。
 *
 * 源（手写，唯一真源）：plugins/dsh-genzai-sim-agi/pet-app/src/motion-graph.source.mjs（ESM）
 * 产物（生成物，不要手改）：
 *   · plugins/dsh-genzai-sim-agi/pet-app/src/motion-graph.js  —— CJS，电脑主进程 require()
 *   · plugins/dsh-genzai-sim-agi/mobile/motion-graph.js       —— ESM，手机浏览器 import
 *
 * 用法（在项目根运行）：
 *   node plugins/dsh-genzai-sim-agi/scripts/build-motion-graph.mjs          # 生成/覆盖两份产物
 *   node plugins/dsh-genzai-sim-agi/scripts/build-motion-graph.mjs --check  # 只校验产物与源同步（不写盘）
 *
 * 变换规则（只认源文件的 3 种导出写法，出现别的 export 形态直接报错，避免静默生成坏产物）：
 *   export function / export const → function / const
 *   export default api;            → 删掉，末尾 module.exports = api;
 *   （具名导出全部由 `export function` / `export const` 声明；源里不再写 export { ... } 汇总块）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
export const SOURCE = path.join(PLUGIN, 'pet-app', 'src', 'motion-graph.source.mjs');
export const CJS_OUT = path.join(PLUGIN, 'pet-app', 'src', 'motion-graph.js');
export const ESM_OUT = path.join(PLUGIN, 'mobile', 'motion-graph.js');
export const BANNER = '// GENERATED FILE — do not edit. Source: plugins/dsh-genzai-sim-agi/pet-app/src/motion-graph.source.mjs; build: node plugins/dsh-genzai-sim-agi/scripts/build-motion-graph.mjs';

function normalizeSource(source) {
  return String(source).replace(/\r\n/g, '\n');
}

export function renderEsm(source) {
  const text = normalizeSource(source);
  if (!/^export default api;$/m.test(text)) throw new Error('motion-graph 源缺少 `export default api;`');
  return `${BANNER}\n${text}`;
}

export function renderCjs(source) {
  const text = normalizeSource(source);
  if (!/^export default api;$/m.test(text)) throw new Error('motion-graph 源缺少 `export default api;`');
  let body = text
    .replace(/^export default api;\s*$/m, '')
    .replace(/^export function /gm, 'function ')
    .replace(/^export const /gm, 'const ');
  const exportBlocks = body.match(/^export \{/gm) || [];
  if (exportBlocks.length !== 0) throw new Error('motion-graph 源不应再有 export { ... } 汇总块（会与 export const/function 重复导出）');
  const leftover = body.match(/^export\s+/m);
  if (leftover) throw new Error('motion-graph 源里出现了构建器不认识的 export 写法（只支持 export function/const 与 export default api）');
  return `${BANNER}\n'use strict';\n${body}\nmodule.exports = api;\n`;
}

export function checkArtifacts() {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const problems = [];
  for (const [file, expected, label] of [[CJS_OUT, renderCjs(source), 'CJS'], [ESM_OUT, renderEsm(source), 'ESM']]) {
    if (!fs.existsSync(file)) { problems.push(`${label} 产物缺失：${path.relative(ROOT, file)}`); continue; }
    const actual = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (actual !== expected.replace(/\r\n/g, '\n')) problems.push(`${label} 产物与源不同步：${path.relative(ROOT, file)}（重跑 build-motion-graph.mjs）`);
  }
  return problems;
}

function main(argv) {
  const check = argv.includes('--check');
  const source = fs.readFileSync(SOURCE, 'utf8');
  const cjs = renderCjs(source);
  const esm = renderEsm(source);
  if (check) {
    const problems = checkArtifacts();
    if (problems.length) {
      for (const p of problems) console.error(`❌ ${p}`);
      process.exit(1);
    }
    console.log('✅ motion-graph 产物与源同步（CJS + 手机 ESM）');
    return;
  }
  fs.writeFileSync(CJS_OUT, cjs, 'utf8');
  fs.writeFileSync(ESM_OUT, esm, 'utf8');
  console.log(`✅ 已生成 ${path.relative(ROOT, CJS_OUT)}`);
  console.log(`✅ 已生成 ${path.relative(ROOT, ESM_OUT)}`);
  const problems = checkArtifacts();
  if (problems.length) { for (const p of problems) console.error(`❌ ${p}`); process.exit(1); }
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) main(process.argv.slice(2));
