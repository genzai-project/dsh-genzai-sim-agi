#!/usr/bin/env node
/**
 * build-client.mjs —— 把 src-ui/*.js 按文件名顺序拼成 lib/client.js。
 *
 * 为什么是「拼接」而不是打包器：
 *   · DSH 客户端插件只按 package.json 的 exports["./client"] 加载**一个**文件，
 *     不能从浏览器里 import 兄弟文件；所以源码模块化、产物单文件是硬约束。
 *   · 拼接产物可逐字节复现（无变量重命名、无 tree-shaking），出问题能直接对照源码。
 *
 * 规则（改 src-ui 前先读）：
 *   1. 文件名决定顺序：`NN-name.js` 按字符串排序拼接。新模块要插在 `17-app.js` 之前，
 *      因为 `17-app.js` 里是主组件与 `apply()`，文件也在末尾用 `});` 收掉 ModuleLoader。
 *   2. 每个文件都是「工厂函数内部的一段顶层代码」，不是 ESM 模块：不要写 import/export，
 *      直接用之前文件声明的变量（h、useState、api、Row、Field…）。
 *   3. 拼接后整体必须是合法 JS：构建结束会跑一次语法检查（new Function 解析），失败即退出码 1。
 *   4. 改完必须重新构建；`npm run test:ui-build` 会检查 lib/client.js 是否与 src-ui 同步。
 *
 * 用法：node scripts/build-client.mjs [--check]
 *   --check  只校验 lib/client.js 是否最新（不写文件），供测试/CI 用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const SRC_DIR = path.join(PLUGIN, 'src-ui');
const OUT_FILE = path.join(PLUGIN, 'lib', 'client.js');
const MANIFEST = path.join(SRC_DIR, 'build.manifest.json');
const CHECK = process.argv.includes('--check');
// P61-R9：05b-capabilities.js 是生成物（源 src/capabilities/catalog.js）。
// 拼接前先跑生成（--check 时只校验），保证 lib/client.js 永远来自后端真源。
const CAPABILITIES_GEN = path.resolve(PLUGIN, '..', '..', 'scripts', 'gen-capabilities.mjs');

const BANNER = `/* eslint-disable */
/* ============================================================================
 * 自动生成文件 —— 不要手改！
 * 源文件：plugins/dsh-genzai-sim-agi/src-ui/*.js（按文件名顺序拼接）
 * 重新生成：node scripts/build-client.mjs
 * 校验同步：node scripts/build-client.mjs --check
 * ========================================================================== */
`;

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

// 能力目录：先让生成器把 05b 对齐后端真源（--check 模式只校验，不一致直接失败）。
try {
  execFileSync(process.execPath, [CAPABILITIES_GEN, ...(CHECK ? ['--check'] : [])], { cwd: PLUGIN, stdio: 'inherit' });
} catch {
  fail('能力目录生成/校验失败：05b-capabilities.js 必须由 src/capabilities/catalog.js 生成（node scripts/gen-capabilities.mjs）');
}

const files = fs.existsSync(SRC_DIR)
  ? fs.readdirSync(SRC_DIR).filter((name) => name.endsWith('.js')).sort()
  : [];
if (!files.length) fail(`没有找到源模块：${SRC_DIR}`);

const parts = [];
const CSS_FILE = path.join(SRC_DIR, 'console.css');
if (!fs.existsSync(CSS_FILE)) fail('缺少 src-ui/console.css');
// 去掉 BOM：BOM 跟在 `<style>` 内容开头会让 `:root{--qbw-*}` 这条规则的选择器变成
// “\uFEFF :root”，整条失效 → 卡片/边框/颜色全退回浏览器默认（P40 实踩）。
const css = fs.readFileSync(CSS_FILE, 'utf8').replace(/^\uFEFF/, '');
if (Buffer.byteLength(css) < 10000) fail('src-ui/console.css 太短，疑似被截断');
const cssJson = JSON.stringify(css);
const manifest = {
  version: 1,
  generatedBy: 'scripts/build-client.mjs',
  css: { name: 'console.css', sha256: createHash('sha256').update(css).digest('hex'), bytes: Buffer.byteLength(css) },
  files: [],
};
for (const name of files) {
  let raw = fs.readFileSync(path.join(SRC_DIR, name), 'utf8');
  if (name === '01-core.js') {
    if (!raw.includes('__QBW_CSS_JSON__')) fail('01-core.js 缺少 __QBW_CSS_JSON__ 占位符');
    raw = raw.replace('__QBW_CSS_JSON__', cssJson);
  }
  // 每个模块尾部统一成一个换行：保证拼接后模块之间不会粘在一行上。
  const body = raw.replace(/[ \t]+$/gm, '').replace(/\n*$/, '\n');
  parts.push(body);
  manifest.files.push({ name, sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw) });
}

const output = BANNER + parts.join('\n');
manifest.output = { file: 'lib/client.js', sha256: createHash('sha256').update(output).digest('hex'), bytes: Buffer.byteLength(output) };

// 语法自检：client.js 是「工厂函数体」，用 Function 构造器解析最贴近真实加载方式。
try {
  new Function('window', 'document', output);
} catch (error) {
  // 出错时把行号映射回源模块，方便定位（拼接后行号与原文件无关）。
  const line = Number(String(error.message).match(/line (\d+)/)?.[1] ?? 0);
  let offset = BANNER.split('\n').length;
  let where = '(未知模块)';
  if (line) {
    const outLines = output.split('\n');
    let cursor = 1;
    for (const part of parts) {
      const count = part.split('\n').length;
      if (line >= cursor && line < cursor + count) {
        const name = files[parts.indexOf(part)];
        where = `${name}:${line - cursor + 1}`;
        break;
      }
      cursor += count;
    }
  }
  fail(`拼接结果不是合法 JS：${error.message}\n  位置约 ${where}（banner 偏移 ${offset} 行）`);
}

if (CHECK) {
  const current = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : '';
  if (current !== output) fail('lib/client.js 与 src-ui/ 不同步：请运行 node scripts/build-client.mjs');
  console.log(`✓ lib/client.js 已是最新（${files.length} 个模块，${Buffer.byteLength(output)} 字节）`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, output, 'utf8');
fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`✓ 已生成 lib/client.js：${files.length} 个模块，${Buffer.byteLength(output)} 字节`);
console.log(`  sha256 ${manifest.output.sha256.slice(0, 16)}…`);
