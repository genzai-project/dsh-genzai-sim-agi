#!/usr/bin/env node
/**
 * gen-config-example.mjs —— `config.example.json` 生成器（P61-R8，收 A10/A21）。
 *
 * 为什么：示例配置是「出厂默认值」，以前手写，和代码里的 `DEFAULT_*` 各写一套——
 * P45 打开的 `kernel.steerQq/spinePlatforms/ondemand` 在示例里还是关闭值，直到 P61-R3
 * 才发现（R1 审计 A10）；而 `check-config-keys` 只查「有没有读点」，不查值（A21）。
 * 现在**唯一写处**是 `src/config-defaults.js`（能 import 的一律 import 模块里的 DEFAULT_*），
 * 本脚本按 `scripts/config-example.template.json` 的键序写出来。
 *
 * 模板只提供「键顺序 + `_comment*` 分段说明」，不提供值；
 * `_comment*` 刻意**不写进产物**：根 `config.example.json` 会被 `lib/store.js` 的
 * `readQqConfig()` 当默认值深合并、`saveQqConfig()` 再整棵写回用户 `data/bridge.json`，
 * 说明键写进去就成了用户配置（还会被 `test-config-keys` 当成 template-only 差异）。
 * 说明留在模板里由人读；`check-config-keys` 已加 `_comment` 跳过作为防御。
 *
 * 用法：
 *   node scripts/gen-config-example.mjs            # 写 config.example.json
 *   node scripts/gen-config-example.mjs --check    # 只校验（不一致 → 退出 1，打印首个差异）
 *   node scripts/gen-config-example.mjs --json     # 机器读（校验结果）
 *
 * 只读（默认模式除外）：除默认模式写 config.example.json 外不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PATHS, readDefaultConfig } from '../src/config-defaults.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATE_FILE = path.join(ROOT, 'scripts', 'config-example.template.json');
export const EXAMPLE_FILE = path.join(ROOT, 'config.example.json');

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));

/**
 * 按模板键序把默认值树摊成示例配置。
 * @returns {{data: object, commentPaths: string[], realKeys: number}}
 */
export function buildExample({ defaults = readDefaultConfig(), template } = {}) {
  const tpl = template ?? JSON.parse(fs.readFileSync(TEMPLATE_FILE, 'utf8'));
  const commentPaths = [];
  const missing = [];
  const typeMismatch = [];

  const walk = (node, def, prefix) => {
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      const here = prefix ? `${prefix}.${key}` : key;
      if (key.startsWith('_comment')) {
        if (typeof value !== 'string' || !value.trim()) {
          throw new Error(`模板说明键必须是非空字符串：${here}`);
        }
        commentPaths.push(here);
        continue;
      }
      const fallback = isPlainObject(def) ? def[key] : undefined;
      if (fallback === undefined) {
        missing.push(here);
        continue;
      }
      if (isPlainObject(value)) {
        if (!isPlainObject(fallback)) typeMismatch.push(`${here}（模板是对象，默认值不是）`);
        else out[key] = walk(value, fallback, here);
      } else if (Array.isArray(value)) {
        if (!Array.isArray(fallback)) typeMismatch.push(`${here}（模板是数组，默认值不是）`);
        else out[key] = clone(fallback);
      } else {
        if (isPlainObject(fallback) || Array.isArray(fallback)) typeMismatch.push(`${here}（模板是值，默认值是对象/数组）`);
        else out[key] = clone(fallback);
      }
    }
    return out;
  };

  const data = walk(tpl, defaults, '');
  if (missing.length) {
    throw new Error(`模板有键但 src/config-defaults.js 没有默认值（${missing.length} 个）：\n  - ${missing.join('\n  - ')}`);
  }
  if (typeMismatch.length) {
    throw new Error(`模板与默认值类型不一致（${typeMismatch.length} 个）：\n  - ${typeMismatch.join('\n  - ')}`);
  }
  const realKeys = countLeaves(data);
  return { data, commentPaths, realKeys };
}

export function countLeaves(value, out = 0) {
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) out = countLeaves(item, out);
    return out;
  }
  return out + 1;
}

/** 产物文本（固定 2 空格缩进 + 结尾换行；键序来自模板，稳定）。 */
export function renderExample() {
  return `${JSON.stringify(buildExample().data, null, 2)}\n`;
}

/** 只校验：返回 { ok, expected, current, commentPaths, realKeys, firstDiff }。 */
export function checkExample() {
  const expected = renderExample();
  const current = fs.existsSync(EXAMPLE_FILE) ? fs.readFileSync(EXAMPLE_FILE, 'utf8') : '';
  const ok = expected === current;
  let firstDiff = null;
  if (!ok) {
    const a = expected.split('\n');
    const b = current.split('\n');
    const limit = Math.max(a.length, b.length);
    for (let i = 0; i < limit; i += 1) {
      if (a[i] !== b[i]) {
        firstDiff = {
          line: i + 1,
          expected: a[i] ?? '(文件结束)',
          current: b[i] ?? '(文件结束)',
          context: a.slice(Math.max(0, i - 2), i + 3),
        };
        break;
      }
    }
  }
  return { ok, expected, current, firstDiff, ...buildExample() };
}

function main() {
  const json = process.argv.includes('--json');
  const check = process.argv.includes('--check');
  if (check) {
    let result;
    try {
      result = checkExample();
    } catch (error) {
      console.error(`✗ config.example.json 无法生成：${error.message}`);
      process.exit(1);
    }
    if (json) {
      console.log(JSON.stringify({
        ok: result.ok,
        realKeys: result.realKeys,
        comments: result.commentPaths.length,
        sources: DEFAULT_PATHS.length,
        firstDiff: result.firstDiff,
      }, null, 2));
    } else if (result.ok) {
      console.log(`✓ config.example.json 与默认值树一致（${result.realKeys} 个叶子键，`
        + `${result.commentPaths.length} 条模板说明，${DEFAULT_PATHS.length} 段真源）。`);
    } else {
      console.error('❌ config.example.json 与 src/config-defaults.js 不一致：');
      if (result.firstDiff) {
        console.error(`   首个差异在第 ${result.firstDiff.line} 行：`);
        console.error(`   期望 ${result.firstDiff.expected}`);
        console.error(`   实际 ${result.firstDiff.current}`);
      }
      console.error('   修法：node scripts/gen-config-example.mjs（改默认值改 src/config-defaults.js，别手改产物）');
    }
    process.exit(result.ok ? 0 : 1);
  }

  try {
    const text = renderExample();
    fs.writeFileSync(EXAMPLE_FILE, text, 'utf8');
    const { realKeys, commentPaths } = buildExample();
    console.log(`✓ 已生成 config.example.json：${realKeys} 个叶子键（按模板键序），`
      + `${commentPaths.length} 条说明留在模板；${DEFAULT_PATHS.length} 段真源。`);
  } catch (error) {
    console.error(`✗ 生成失败：${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
