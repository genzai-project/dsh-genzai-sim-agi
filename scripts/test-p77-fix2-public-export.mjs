// @domain release
// P77-FIX2：公开导出检查脚本 `scripts/check-public-export.mjs` 的行为门禁。
//
// 证明什么：
//   · 默认模拟模式：本机仓库有顶层 assets/ 时只告警、不失败；不是完整应用仓库时兜底检查跳过；
//   · 公开模式：`git ls-files assets` 非空、`git archive` 树里仍有顶层 assets/ → 退出 1；
//   · 移除 assets/ 后再 `--public` → 退出 0；
//   · `--zip` 指到含 assets/ 或缺兜底图的发行 zip → 退出 1；换成干净 zip → 退出 0；
//   · `--all-assets` 把 android 等其它层 assets/ 也算失败；
//   · 非 git 目录 → 退出 2（用法/环境错误，不是“检查不通过”）。
//
// 临时仓库/临时 zip 全部在 os.tmpdir()/genzai-* 下，结束删除；不碰真实仓库与 data/。
// 运行：node scripts/test-p77-fix2-public-export.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createZip } from '../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const ROOT = path.resolve('.');
const SCRIPT = path.join(ROOT, 'scripts', 'check-public-export.mjs');
const FALLBACK = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile', 'icons', 'icon-192.png');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-public-export-test-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const REPO = path.join(BASE, 'repo');
fs.mkdirSync(REPO, { recursive: true });
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'genzai-test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'genzai-test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
};
function git(args) {
  const result = spawnSync('git', ['-C', REPO, ...args], { encoding: 'utf8', env: GIT_ENV, windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${result.stderr}`);
  return result.stdout;
}
function write(rel, data) {
  const file = path.join(REPO, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
function commit(message) {
  git(['add', '-A']);
  git(['commit', '-qm', message]);
}
function makeZip(file, entries) {
  fs.writeFileSync(file, createZip(entries.map(([name, data]) => ({ name, data }))));
}
function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8', cwd: ROOT, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse(result.stdout); } catch {}
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json };
}
const checkOf = (json, id) => (json?.checks ?? []).find((item) => item.id === id);

git(['init', '-q']);
write('README.md', '# temp public export fixture\n');
write('assets/sample.png', PNG);
write('android/app/src/main/assets/icon.png', PNG);
commit('fixture with assets');

// ── 1. 默认模拟：有 assets 只告警；非完整应用仓库时兜底检查跳过 ───────────
{
  const result = run(['--repo', REPO, '--json']);
  eq(result.code, 0, '模拟模式：有 assets 时退出 0');
  ok(result.json?.mode === 'simulate', '模拟模式：mode=simulate');
  eq(checkOf(result.json, 'tracked-assets')?.status, 'warn', '模拟模式：tracked assets 只告警');
  eq(checkOf(result.json, 'archive-assets')?.status, 'warn', '模拟模式：archive assets 只告警');
  eq(checkOf(result.json, 'avatar-fallback')?.status, 'skip', '模拟模式：非完整应用仓库跳过兜底 HTTP 检查');
  eq(checkOf(result.json, 'release-zip')?.status, 'skip', '模拟模式：没有 zip 时跳过');
}

// ── 2. 公开模式 + 含 assets 的 zip：必须失败 ─────────────────────────────
{
  const badZip = path.join(BASE, 'bad.zip');
  makeZip(badZip, [['README.md', '# bad\n'], ['assets/leak.png', PNG]]);
  const result = run(['--repo', REPO, '--public', '--zip', badZip, '--json']);
  eq(result.code, 1, '公开模式：有 assets/ 时退出 1');
  eq(checkOf(result.json, 'tracked-assets')?.status, 'fail', '公开模式：tracked assets 失败');
  eq(checkOf(result.json, 'archive-assets')?.status, 'fail', '公开模式：archive assets 失败');
  eq(checkOf(result.json, 'release-zip')?.status, 'fail', '公开模式：zip 含 assets/ 失败');
}

// ── 3. 移除顶层 assets/ 后公开模式通过；干净 zip 通过 ────────────────────
{
  git(['rm', '-r', '-q', 'assets']);
  commit('remove top-level assets');
  const cleanZip = path.join(BASE, 'clean.zip');
  makeZip(cleanZip, [
    ['README.md', '# clean\n'],
    ['plugins/dsh-genzai-sim-agi/mobile/icons/icon-192.png', fs.readFileSync(FALLBACK)],
  ]);
  const result = run(['--repo', REPO, '--public', '--zip', cleanZip, '--json']);
  eq(result.code, 0, '公开模式：移除 assets/ 后退出 0', result.stderr || result.stdout);
  eq(checkOf(result.json, 'tracked-assets')?.status, 'ok', '公开模式：tracked assets 为空');
  eq(checkOf(result.json, 'archive-assets')?.status, 'ok', '公开模式：archive 无顶层 assets');
  eq(checkOf(result.json, 'release-zip')?.status, 'ok', '公开模式：干净 zip 通过（含兜底图）');
}

// ── 4. --all-assets：android 的 assets/ 也算失败 ─────────────────────────
{
  const result = run(['--repo', REPO, '--public', '--all-assets', '--json']);
  eq(result.code, 1, '--all-assets：android assets/ 仍存在时退出 1');
  eq(checkOf(result.json, 'archive-assets-nested')?.status, 'fail', '--all-assets：archive 其它层 assets 失败');
  eq(checkOf(result.json, 'tracked-assets-nested')?.status, 'fail', '--all-assets：tracked 其它层 assets 失败');
}

// ── 5. 非 git 目录：用法/环境错误 2 ─────────────────────────────────────
{
  const plain = path.join(BASE, 'plain');
  fs.mkdirSync(plain);
  const result = run(['--repo', plain, '--json']);
  eq(result.code, 2, '非 git 目录：退出 2');
  ok(!result.json, '非 git 目录：不输出 JSON 结果');
}

fs.rmSync(BASE, { recursive: true, force: true });
console.log(`\n✅ test-p77-fix2-public-export 通过（${passed} 条断言）`);
