// M-11 回归：卸载脚本不得递归删真实目录。
//
// 旧实现 `--yes` 对 linkPlugin/linkProfile 一律 rmSync(recursive)；如果用户把仓库直接放在
// 链接位置（不是 junction），就会整棵删掉代码/未提交改动。现在：只删链接；真实目录默认跳过，
// --force-real-dir 也只改名隔离。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const script = path.resolve('scripts/uninstall.mjs');
const run = (home, extra = []) => spawnSync(process.execPath, [script, '--yes', '--profile', 'web', ...extra], {
  encoding: 'utf8', timeout: 20_000,
  env: { ...process.env, DSH_HOME: home, USERPROFILE: home, HOME: home },
});

function fixture(caseName) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-uninstall-${caseName}-`));
  fs.mkdirSync(path.join(home, 'profiles', 'web'), { recursive: true });
  fs.writeFileSync(path.join(home, 'profiles', 'web', 'package.json'), JSON.stringify({ name: 'p', dependencies: {} }));
  const linkPath = path.join(home, 'plugins', 'dsh-genzai-sim-agi');
  fs.mkdirSync(linkPath, { recursive: true });
  fs.writeFileSync(path.join(linkPath, 'keep.txt'), 'do not delete', 'utf8');
  return { home, linkPath };
}

// 1) 真实目录：--yes 默认跳过
{
  const { home, linkPath } = fixture('real');
  try {
    const result = run(home);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.existsSync(path.join(linkPath, 'keep.txt')), true, '真实目录不得被递归删除');
    assert.match(result.stdout, /跳过真实目录/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

// 2) 真实目录 + --force-real-dir：只改名隔离
{
  const { home, linkPath } = fixture('force');
  try {
    const result = run(home, ['--force-real-dir']);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.existsSync(linkPath), false, '改名隔离后原路径不应存在');
    const moved = fs.readdirSync(path.dirname(linkPath)).find((name) => name.startsWith('dsh-genzai-sim-agi.uninstalled-'));
    assert.ok(moved, '必须留下 .uninstalled-* 目录');
    assert.equal(fs.readFileSync(path.join(path.dirname(linkPath), moved, 'keep.txt'), 'utf8'), 'do not delete');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

// 3) 真 junction：--yes 正常删除链接，但目标目录必须保留
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-uninstall-link-'));
  try {
    fs.mkdirSync(path.join(home, 'profiles', 'web'), { recursive: true });
    fs.writeFileSync(path.join(home, 'profiles', 'web', 'package.json'), JSON.stringify({ name: 'p', dependencies: {} }));
    const target = path.join(home, 'repo-target');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'keep.txt'), 'target', 'utf8');
    const linkPath = path.join(home, 'plugins', 'dsh-genzai-sim-agi');
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    let linked = false;
    try {
      fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch { /* 没有创建链接权限：跳过这条 */ }
    if (linked) {
      const result = run(home);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.equal(fs.existsSync(linkPath), false, '链接应被删除');
      assert.equal(fs.existsSync(path.join(target, 'keep.txt')), true, '链接目标不得被删除');
    } else {
      console.log('（无法创建 symlink/junction，跳过链接用例）');
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

console.log('uninstall safety tests OK');
