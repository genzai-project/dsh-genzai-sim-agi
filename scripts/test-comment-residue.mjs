// 注释残留门禁：M1（迁移断言型留痕）与 M2（自我指涉的删除说明）必须为 0。
//
// 背景：46 刀结构拆分完成后，源码里留下大量「@note 从 bridge.js 第 N 刀抽出；…语义不变」。
// 这些注释描述的是"当时的动作"而不是"现在的约束"，后来的人会以为代码还在别处。
// 2026-11-10 清理了 73 条 @note + 2 条 @role + 3 处特殊注释；这个测试防止它们再长回来。
//
// 注意：R 类（以前/旧实现/原本…）**故意不计入门禁**：多数是"为什么这么写"的设计理由，
// 删掉会让人重新踩坑。扫描器只统计它们，交给人工判断。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCANNER = path.join(ROOT, 'scripts', 'scan-comment-residue.mjs');

const r = spawnSync(process.execPath, [SCANNER, '--json'], {
  cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
});
assert.equal(r.status, 0, `扫描器应正常退出：${r.stderr}`);
const report = JSON.parse(r.stdout);

assert.ok(report.scannedFiles > 400, `扫描面太小（${report.scannedFiles}），根目录可能写错了`);
assert.equal(report.counts.M1, 0, `仍有 ${report.counts.M1} 行迁移断言型注释（@note 从 X 抽出 / @role 第N刀）`);
assert.equal(report.counts['M1-inline'], 0, `仍有 ${report.counts['M1-inline']} 行行尾迁移注释，需人工改`);
assert.equal(report.counts.M2, 0, `仍有 ${report.counts.M2} 行自我指涉的删除说明（本文件曾经…已删除）`);

// 扫描器自己不能出现在结果里（否则它注释里的示例会被当成残留）。
assert.equal(
  report.hits.some((hit) => hit.file === 'scripts/scan-comment-residue.mjs'),
  false,
  '扫描器不应扫描自己',
);

// --check 是门禁开关：清零时必须 exit 0。
const check = spawnSync(process.execPath, [SCANNER, '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
assert.equal(check.status, 0, 'M1/M2 已清零时 --check 必须 exit 0');

console.log(`✅ 注释残留门禁通过（扫描 ${report.scannedFiles} 文件；R 类保留 ${report.counts.R} 行供人工判断）`);
