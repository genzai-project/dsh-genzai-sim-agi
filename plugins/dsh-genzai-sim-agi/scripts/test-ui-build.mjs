#!/usr/bin/env node
/**
 * test-ui-build.mjs —— 前端产物契约：lib/client.js 必须与 src-ui/ 同步，且能通过语法解析。
 *
 * 为什么需要：界面源码拆成 src-ui/*.js 后，产物是生成文件。手改产物、或改了源码忘记
 * 重新构建，都会让「线上跑的」和「仓库里的」不是同一份东西——这类漂移最难查。
 *
 * 断言：
 *   1. src-ui 至少有一个模块，且文件名以两位数字开头（顺序由文件名决定）。
 *   2. build-client --check 通过（产物 == 按序拼接）。
 *   3. 产物里每个模块的头部标记都在（防止有人只改了产物没改源码）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const SRC_DIR = path.join(PLUGIN, 'src-ui');
const OUT = path.join(PLUGIN, 'lib', 'client.js');
const fails = [];
const ok = (cond, message) => { if (!cond) fails.push(message); };

const modules = fs.existsSync(SRC_DIR)
  ? fs.readdirSync(SRC_DIR).filter((n) => n.endsWith('.js')).sort()
  : [];
ok(modules.length > 0, 'src-ui 下没有模块');
ok(modules.every((n) => /^\d{2}[a-z]?-/.test(n)), `模块名必须以两位数字开头：${modules.filter((n) => !/^\d{2}[a-z]?-/.test(n)).join(', ')}`);

let checkOutput = '';
try {
  checkOutput = execFileSync(process.execPath, [path.join(HERE, 'build-client.mjs'), '--check'], { encoding: 'utf8' });
} catch (error) {
  fails.push(`产物与源码不同步：${String(error.stdout || error.message).trim()}`);
}
ok(/已是最新/.test(checkOutput), `构建自检没有给出「已是最新」：${checkOutput.trim()}`);

const built = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
ok(Boolean(built), 'lib/client.js 不存在');
ok(built.includes('window.__ModuleLoader__.load('), '产物缺少 ModuleLoader 入口');
ok(built.includes('exports.apply = apply'), '产物缺少 apply 导出');

// 每个源码模块的招牌函数都要出现在产物里：证明拼接没有丢块。
const probes = {
  '03-primitives.js': 'function Module(',
  '05-schema.js': 'const QQ_FIELDS',
  '07-overview.js': 'function OverviewTab(',
  '13-characters.js': 'function CharactersTab(',
  '16-security.js': 'function SecurityTab(',
  '16b-snowluma.js': 'function SnowLumaStatusBar(',
  '16c-about.js': 'function AboutTab(',
  '16d-work.js': 'function WorkTab(',
  '16h-tools.js': 'function ToolsTab(',
  '17-app.js': 'function apply(ctx)',
};
for (const [file, marker] of Object.entries(probes)) {
  ok(fs.existsSync(path.join(SRC_DIR, file)), `缺少源模块：${file}`);
  ok(built.includes(marker), `产物里找不到 ${file} 的标记 ${marker}`);
}

if (fails.length) {
  console.error('✗ test-ui-build 失败：');
  for (const message of fails) console.error(`  - ${message}`);
  process.exit(1);
}
console.log(`✓ test-ui-build：${modules.length} 个模块，产物 ${(Buffer.byteLength(built) / 1024).toFixed(0)} KB，已同步`);
