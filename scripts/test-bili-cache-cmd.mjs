// P49-R5：`cache` 命令统计/清理 scan-cache + videos/.trash（临时数据根，不碰真实缓存）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BILI = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'tools', 'bili.mjs');
const tmpBase = path.join(ROOT, '..', '_work', '.tmp-tests');
fs.mkdirSync(tmpBase, { recursive: true });
const home = fs.mkdtempSync(path.join(tmpBase, 'p49-cache-'));
const home2 = fs.mkdtempSync(path.join(tmpBase, 'p53-cache-new-'));
const old = Date.now() - 10 * 24 * 60 * 60 * 1000;
const now = Date.now();

function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
function age(file, ms) {
  try { fs.utimesSync(file, new Date(ms), new Date(ms)); } catch {}
}
function scanEntry(key, createdAt) {
  return JSON.stringify({
    version: 1, scannerVersion: 1, key, sourceId: `bv:BVtest:cid:1`,
    from: 0, to: 31, mode: 'storyboard', threshold: 'auto', createdAt,
    cuts: [], scores: [], stats: {},
  });
}

const shots = path.join(home, 'shots');
const scanDir = path.join(shots, 'scan-cache');
const oldShot = write(path.join(shots, 'video', 'old-board.jpg'));
const newShot = write(path.join(shots, 'video', 'new-board.jpg'));
age(oldShot, old);
const oldKey = 'a'.repeat(40);
const newKey = 'b'.repeat(40);
const oldScan = write(path.join(scanDir, `${oldKey}.json`), scanEntry(oldKey, new Date(old).toISOString()));
const newScan = write(path.join(scanDir, `${newKey}.json`), scanEntry(newKey, new Date(now).toISOString()));
const oldTrash = write(path.join(home, 'videos', '.trash', '2026-01-01', 'old.mp4'));
const newTrash = write(path.join(home, 'videos', '.trash', '2026-12-03', 'new.mp4'));
age(oldTrash, old);

function run(args, homeDir = home) {
  return spawnSync(process.execPath, [BILI, 'cache', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    // DSH_HOME 也放临时目录：--legacy 会清更老的 ~/.dsh/shots，不能碰真实用户目录。
    env: { ...process.env, GENZAI_DATA_HOME: homeDir, DSH_HOME: path.join(homeDir, 'dsh') },
  });
}

try {
  // 默认：清 shots 超期 + 清 .trash 超期；scan-cache 只统计（不删）。
  const first = run([]);
  assert.equal(first.status, 0, `cache 默认退出 0：${first.stderr}`);
  const out = String(first.stdout ?? '');
  assert.match(out, /B站缓存：/);
  assert.match(out, /扫描缓存：2 个/);
  assert.match(out, /本地视频回收站：1 个/, '默认清掉旧 .trash，留新');
  assert.equal(fs.existsSync(oldShot), false, '默认清 shots 超期');
  assert.equal(fs.existsSync(newShot), true, '默认保留 shots 未超期');
  assert.equal(fs.existsSync(oldScan), true, '默认不删 scan-cache');
  assert.equal(fs.existsSync(newScan), true);
  assert.equal(fs.existsSync(oldTrash), false, '默认清 .trash 超期');
  assert.equal(fs.existsSync(newTrash), true, '默认保留 .trash 未超期');
  assert.match(out, /加 --scan 清理/, '默认提示 --scan');

  // --scan --days 1：清 scan-cache 超期；新 cache 保留。
  const second = run(['--scan', '--days', '1']);
  assert.equal(second.status, 0, `cache --scan 退出 0：${second.stderr}`);
  const out2 = String(second.stdout ?? '');
  assert.match(out2, /扫描缓存：1 个/);
  assert.match(out2, /保留 1 天/);
  assert.match(out2, /本次清 1 个/);
  assert.equal(fs.existsSync(oldScan), false, '--scan 清 scan-cache 超期');
  assert.equal(fs.existsSync(newScan), true, '--scan 保留未超期 scan-cache');
  assert.equal(fs.existsSync(newTrash), true, '--days 1 保留未超期 .trash');

  // --days=0：不按天清（scan 都保留）。
  const third = run(['--scan', '--days=0']);
  assert.equal(third.status, 0, `cache --days=0 退出 0：${third.stderr}`);
  assert.equal(fs.existsSync(newScan), true, 'days=0 不按天清');
  assert.match(String(third.stdout ?? ''), /保留 0 天/);

  // ── P53-R4：新根存在时默认只清新根；--legacy 才清旧 <home>/shots 与更老的 ~/.dsh/shots ──
  const newShotsRoot = path.join(home2, 'video', 'shots');
  const legacyRoot = path.join(home2, 'shots');
  const ancientRoot = path.join(home2, 'dsh', 'shots');
  const newShotOld = write(path.join(newShotsRoot, 'video', 'new-old.jpg'));
  const newShotFresh = write(path.join(newShotsRoot, 'video', 'new-fresh.jpg'));
  const oldShotKeep = write(path.join(legacyRoot, 'video', 'old-keep.jpg'));
  const ancientShot = write(path.join(ancientRoot, 'video', 'ancient.jpg'));
  age(newShotOld, old);
  age(oldShotKeep, old);
  age(ancientShot, old);
  const newRootTrash = write(path.join(home2, 'video', 'videos', '.trash', '2026-01-01', 'new-old.mp4'));
  age(newRootTrash, old);
  const newScanRoot = path.join(newShotsRoot, 'scan-cache');
  const oldScanRoot = path.join(legacyRoot, 'scan-cache');
  write(path.join(newScanRoot, `${'c'.repeat(40)}.json`), scanEntry('c'.repeat(40), new Date(old).toISOString()));
  write(path.join(oldScanRoot, `${'d'.repeat(40)}.json`), scanEntry('d'.repeat(40), new Date(old).toISOString()));
  const newOnly = run([], home2);
  assert.equal(newOnly.status, 0, `新根 cache 默认退出 0：${newOnly.stderr}`);
  assert.equal(fs.existsSync(newShotOld), false, '默认清新根超期 shots');
  assert.equal(fs.existsSync(newShotFresh), true, '默认保留新根未超期');
  assert.equal(fs.existsSync(newRootTrash), false, '默认清新根 .trash 超期');
  assert.equal(fs.existsSync(oldShotKeep), true, '默认不动旧 <home>/shots');
  assert.equal(fs.existsSync(path.join(oldScanRoot, `${'d'.repeat(40)}.json`)), true, '默认不动旧 scan-cache');
  const legacyRun = run(['--legacy', '--scan'], home2);
  assert.equal(legacyRun.status, 0, `cache --legacy 退出 0：${legacyRun.stderr}`);
  assert.equal(fs.existsSync(oldShotKeep), false, '--legacy 清旧 <home>/shots');
  assert.equal(fs.existsSync(ancientShot), false, '--legacy 清更老 ~/.dsh/shots');
  assert.equal(fs.existsSync(path.join(oldScanRoot, `${'d'.repeat(40)}.json`)), false, '--legacy 清旧 scan-cache');
} finally {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(home2, { recursive: true, force: true }); } catch {}
}

console.log('✅ test-bili-cache-cmd: scan-cache/.trash 统计与清理通过');
