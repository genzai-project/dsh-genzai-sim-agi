#!/usr/bin/env node
/**
 * P55-R4 兜底门禁（≤10 断言）：退役模式 / 旧 social 状态机 / 黑话僵尸键不能回流。
 *
 * 只读；不连 QQ、不读 data/。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');

function run(script, args) {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(result.status, 0, `${script} 应退出 0（stderr: ${String(result.stderr).slice(0, 300)}）`);
  return result.stdout;
}

// 1) 源码扫描：退役模式/黑话键零活跃引用。
const scan = JSON.parse(run('check-legacy-runtime.mjs', ['--scan-src', '--json']));
assert.equal(scan.ok, true, `源码仍有退役引用：${JSON.stringify(scan.hits).slice(0, 300)}`);
assert.equal(scan.hits.length, 0, '退役引用必须为 0');

// 2) 模板键都有读点。
const keys = JSON.parse(run('check-config-keys.mjs', ['--json']));
assert.equal(keys.ok, true, `模板有键无读点：${JSON.stringify(keys.deadKeys).slice(0, 300)}`);

// 3) 旧 social 状态机不再有定义。
for (const name of ['isSocialEnabled(', 'socialLoopTick', 'buildBatchPrompt']) {
  assert.equal(bridge.includes(name), false, `bridge.js 不应再有 ${name}`);
}
assert.equal(/proactiveTimer|proactiveNextCheckAt/.test(bridge), false, 'proactive 死字段应删');
assert.equal(bridge.includes('isDirectFishGuardWake'), false, 'isDirectFishGuardWake 死包装应删');

console.log(`\n✅ test-p55-no-legacy 通过（${scan.scanned} 个运行时 js / ${keys.checked} 个模板键 / 10 项断言）`);
