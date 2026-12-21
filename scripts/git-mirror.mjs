#!/usr/bin/env node
/**
 * git-mirror.mjs —— P60-R17：把本仓库镜像到本地裸仓库（默认 `<本机路径>`）。
 *
 * 为什么：`main` 只有本机一份，没有远端（不 push 是铁律）。收口前把全部 refs 复制到
 * 另一块盘上的裸仓库，机器/磁盘坏掉时还能从镜像恢复。**镜像只读源、绝不反向写工作区。**
 *
 * 两种模式：
 *   --check（默认）只读比对：镜像不存在 → 报「镜像不存在」；存在 → 比对 HEAD 与全部 refs，
 *                   打印差异；0 差异 exit 0，否则 exit 1。**不改任何东西**。
 *   --apply       更新镜像：不存在就 `git clone --mirror <仓库> <镜像>`（自动建父目录）；
 *                   已存在就 `git -C <镜像> remote update --prune`（幂等）。
 *                   跑完自动再 --check 一次。
 *
 * 边界（写死）：
 *   · **不 push、不加远端**：源仓库只跑只读命令（rev-parse / for-each-ref / ls-tree）；
 *   · **不碰工作区文件**：镜像操作全部带 `--git-dir=<镜像>`，或 cwd 在镜像目录；
 *   · 镜像不存在且不给 --apply 时只报告，不建目录。
 *
 * 用法：
 *   node scripts/git-mirror.mjs                 # 只读比对（默认）
 *   node scripts/git-mirror.mjs --check         # 同上（显式）
 *   node scripts/git-mirror.mjs --apply         # 建/更新镜像
 *   node scripts/git-mirror.mjs --apply --mirror D:\backup\genzai.git
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const CHECK = !APPLY || args.includes('--check');
const DEFAULT_MIRROR = '<本机路径>';

function argOf(name, fallback) {
  const eq = args.find((item) => item.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : fallback;
}

const REPO = path.resolve(argOf('--repo', ROOT));
const MIRROR = path.resolve(argOf('--mirror', DEFAULT_MIRROR));

function git(gitArgs, cwd = REPO) {
  return execFileSync('git', gitArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function gitDir(gitArgs) {
  return execFileSync('git', [`--git-dir=${MIRROR}`, ...gitArgs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function mirrorLooksValid() {
  if (!fs.existsSync(MIRROR)) return false;
  try {
    execFileSync('git', [`--git-dir=${MIRROR}`, 'rev-parse', '--git-dir'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function headOf(runner) {
  try { return runner(['rev-parse', '--verify', 'HEAD']); } catch { return ''; }
}

function refsOf(runner) {
  const map = new Map();
  const text = runner(['for-each-ref', '--format=%(refname) %(objectname)']);
  for (const line of text.split(/\r?\n/)) {
    const [name, sha] = line.trim().split(/\s+/);
    if (name && sha) map.set(name, sha);
  }
  return map;
}

function currentBranch() {
  try { return git(['symbolic-ref', '--short', 'HEAD']); } catch { return '（detached）'; }
}

function trackedFileCount() {
  try { return git(['ls-tree', '-r', '--name-only', 'HEAD']).split(/\r?\n/).filter(Boolean).length; } catch { return 0; }
}

function short(sha) {
  return sha ? sha.slice(0, 12) : '（无）';
}

/** 只读比对；返回 { ok, lines }。 */
function check() {
  const lines = [];
  const repoHead = headOf((cmd) => git(cmd));
  const repoRefs = refsOf((cmd) => git(cmd));
  lines.push(`仓库：${REPO}（分支 ${currentBranch()}，HEAD ${short(repoHead)}，refs ${repoRefs.size}，跟踪文件 ${trackedFileCount()}）`);
  lines.push(`镜像：${MIRROR}`);

  if (!mirrorLooksValid()) {
    lines.push('镜像状态：**不存在**（或不是 git 仓库）');
    lines.push('差异：镜像不存在，无法比对');
    return { ok: false, lines };
  }

  const mirrorHead = headOf((cmd) => gitDir(cmd));
  const mirrorRefs = refsOf((cmd) => gitDir(cmd));
  lines.push(`镜像 HEAD ${short(mirrorHead)}，refs ${mirrorRefs.size}`);
  try {
    const origin = gitDir(['config', '--get', 'remote.origin.url']);
    lines.push(`镜像 origin：${origin}${path.resolve(origin) === REPO ? '（指向本仓库）' : '（注意：与当前仓库不同）'}`);
  } catch { lines.push('镜像 origin：（未配置）'); }

  const diffs = [];
  for (const [name, sha] of repoRefs) {
    if (!mirrorRefs.has(name)) diffs.push(`仅工作区有：${name} ${short(sha)}`);
    else if (mirrorRefs.get(name) !== sha) diffs.push(`更新：${name} ${short(mirrorRefs.get(name))} → ${short(sha)}`);
  }
  for (const name of mirrorRefs.keys()) {
    if (!repoRefs.has(name)) diffs.push(`仅镜像有：${name} ${short(mirrorRefs.get(name))}`);
  }
  if (repoHead && mirrorHead !== repoHead) diffs.push(`HEAD：${short(mirrorHead)} → ${short(repoHead)}`);

  if (diffs.length) {
    lines.push(`差异：${diffs.length} 处`);
    for (const line of diffs.slice(0, 40)) lines.push(`  - ${line}`);
    if (diffs.length > 40) lines.push(`  …还有 ${diffs.length - 40} 处`);
    return { ok: false, lines };
  }
  lines.push('差异：0 —— 镜像与工作区 refs 完全一致');
  return { ok: true, lines };
}

const result = check();
for (const line of result.lines) console.log(line);

if (!result.ok) {
  if (APPLY) {
    console.log('');
    if (!mirrorLooksValid()) {
      fs.mkdirSync(path.dirname(MIRROR), { recursive: true });
      console.log(`→ 首次创建镜像：git clone --mirror ${REPO} ${MIRROR}`);
      execFileSync('git', ['clone', '--mirror', REPO, MIRROR], { stdio: 'inherit' });
    } else {
      console.log(`→ 幂等更新镜像：git --git-dir=${MIRROR} remote update --prune`);
      execFileSync('git', [`--git-dir=${MIRROR}`, 'remote', 'update', '--prune'], { stdio: 'inherit' });
    }
    const after = check();
    for (const line of after.lines) console.log(line);
    if (!after.ok) {
      console.error('❌ 镜像更新后仍有差异；请人工检查。');
      process.exit(1);
    }
    console.log('✅ 镜像已更新：0 差异（工作区未被修改，也没有 push/加远端）。');
    process.exit(0);
  }
  console.error('\n❌ 镜像未就绪。确认路径后加 --apply（只写镜像，不动工作区）。');
  process.exit(1);
}

console.log('✅ git-mirror：镜像与工作区 refs 一致（0 差异）。');
