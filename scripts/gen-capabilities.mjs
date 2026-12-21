#!/usr/bin/env node
/**
 * gen-capabilities.mjs —— `src-ui/05b-capabilities.js` 生成器（P61-R9，收 R1 审计 A12）。
 *
 * 为什么：前端不是 ESM，不能 import 后端的 `src/capabilities/catalog.js`；P60-R11 起
 * `05b-capabilities.js` 是**手抄同构副本**（50.8KB vs 后端 31.9KB），靠 `test-capability-catalog`
 * 的 C6' 逐项比对防漂移——改能力目录要改两处，忘一处就红。
 * 现在：后端目录是唯一写处，05b 由本脚本生成；前端专属的 NAV/PAGES 派生搬进
 * `src-ui/05c-capability-helpers.js`（手写，不塞进生成物）。
 *
 * 稳定性：直接 `import` 后端纯数据模块，按 `JSON.stringify(catalog, null, 2)` 输出；
 * 能力顺序/对象键序都来自后端，重跑逐字节一致。文件头写明「自动生成 + 源 + 命令」。
 *
 * 用法：
 *   node scripts/gen-capabilities.mjs            # 写 05b-capabilities.js
 *   node scripts/gen-capabilities.mjs --check    # 只校验（不一致 → 退出 1，打印首个差异）
 *   node scripts/gen-capabilities.mjs --json     # 机器读校验结果
 *
 * 只读（默认模式除外）：除默认模式写 05b 外不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CATALOG_FILE = path.join(ROOT, 'src', 'capabilities', 'catalog.js');
export const OUT_FILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '05b-capabilities.js');

const HEADER = `/* eslint-disable */
/* ============================================================================
 * 自动生成 —— 勿手改！
 * 源：src/capabilities/catalog.js（能力目录唯一真源）
 * 重新生成：node scripts/gen-capabilities.mjs
 * 校验：node scripts/gen-capabilities.mjs --check
 *
 * 本文件只放数据；前端专属辅助（NAV/PAGES 派生）在 05c-capability-helpers.js（手写）。
 * 改能力目录改后端 source，构建 lib/client.js 前会先跑本生成器。
 * ========================================================================== */
`;

function assertCatalog(catalog) {
  if (!Array.isArray(catalog) || !catalog.length) throw new Error('后端能力目录必须是非空数组');
  for (const cap of catalog) {
    if (!cap || typeof cap !== 'object') throw new Error('能力条目必须是对象');
    for (const field of ['id', 'label', 'icon', 'group']) {
      if (typeof cap[field] !== 'string' || !cap[field]) throw new Error(`能力 ${cap.id ?? '?'} 缺少 ${field}`);
    }
    if (!cap.page || cap.page.id !== cap.id || typeof cap.page.title !== 'string' || typeof cap.page.desc !== 'string') {
      throw new Error(`能力 ${cap.id} 的 page（id/title/desc）不完整`);
    }
  }
}

/** 把后端目录渲染成 05b 的完整文本（纯函数，测试可复用）。 */
export function renderCapabilities(catalog) {
  assertCatalog(catalog);
  const data = JSON.stringify(catalog, null, 2);
  return `${HEADER}const CAPABILITY_CATALOG = Object.freeze(${data});\n`;
}

/** 读后端目录并返回 05b 文本。 */
export async function generateCapabilities() {
  const mod = await import(pathToFileURL(CATALOG_FILE).href);
  return renderCapabilities(mod.CAPABILITY_CATALOG);
}

/** 只校验：返回 { ok, expected, current, firstDiff }。 */
export async function checkCapabilities() {
  const expected = await generateCapabilities();
  const current = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : '';
  const ok = expected === current;
  let firstDiff = null;
  if (!ok) {
    const a = expected.split('\n');
    const b = current.split('\n');
    const limit = Math.max(a.length, b.length);
    for (let i = 0; i < limit; i += 1) {
      if (a[i] !== b[i]) {
        firstDiff = { line: i + 1, expected: a[i] ?? '(文件结束)', current: b[i] ?? '(文件结束)' };
        break;
      }
    }
  }
  return { ok, expected, current, firstDiff };
}

async function main() {
  const json = process.argv.includes('--json');
  const check = process.argv.includes('--check');
  if (check) {
    let result;
    try {
      result = await checkCapabilities();
    } catch (error) {
      console.error(`✗ 能力目录无法生成：${error.message}`);
      process.exit(1);
    }
    if (json) {
      console.log(JSON.stringify({ ok: result.ok, out: path.relative(ROOT, OUT_FILE), firstDiff: result.firstDiff }, null, 2));
    } else if (result.ok) {
      console.log(`✓ ${path.relative(ROOT, OUT_FILE)} 与 src/capabilities/catalog.js 一致`
        + `（${Buffer.byteLength(result.expected)} 字节）。`);
    } else {
      console.error('❌ 05b-capabilities.js 与后端能力目录不一致：');
      if (result.firstDiff) {
        console.error(`   首个差异在第 ${result.firstDiff.line} 行：`);
        console.error(`   期望 ${result.firstDiff.expected}`);
        console.error(`   实际 ${result.firstDiff.current}`);
      }
      console.error('   修法：node scripts/gen-capabilities.mjs（改数据改 src/capabilities/catalog.js，别手改产物）');
    }
    process.exit(result.ok ? 0 : 1);
  }

  try {
    const text = await generateCapabilities();
    fs.writeFileSync(OUT_FILE, text, 'utf8');
    console.log(`✓ 已生成 ${path.relative(ROOT, OUT_FILE)}：${Buffer.byteLength(text)} 字节`
      + '（源 src/capabilities/catalog.js）。');
  } catch (error) {
    console.error(`✗ 生成失败：${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
