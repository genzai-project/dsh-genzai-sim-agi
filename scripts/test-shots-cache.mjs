// B站 shots 缓存：默认根走数据根、配置覆盖、旧根清理、轮转只删超期普通文件、命令接线契约。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatShotsStats, pruneShots, resolveShotsRoot, fallbackShotsRoot, legacyShotsRoot,
} from '../plugins/dsh-genzai-sim-agi/tools/lib/shots-cache.mjs';

// ── 1) 根目录解析（纯函数，不碰真实 data/）──
const home = path.join(os.tmpdir(), 'genzai-home-probe');
assert.equal(resolveShotsRoot({ cfg: { shots: { dir: '' } }, home }), path.join(home, 'shots'), '留空 = 新根不存在时回退 <数据根>/shots');
assert.equal(resolveShotsRoot({ cfg: { shots: { dir: 'C:\\elsewhere\\shots' } }, home }), path.resolve('C:\\elsewhere\\shots'), '绝对路径直接用');
assert.equal(resolveShotsRoot({ cfg: { shots: { dir: 'cache/shots' } }, home }), path.resolve(home, 'cache/shots'), '相对路径按数据根解析');
// P53-R4：新根存在用新根；GENZAI_VIDEO_LEGACY=1 强制旧根；显式 shots.dir 仍最优先。
const homeNew = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-home-probe-new-'));
fs.mkdirSync(path.join(homeNew, 'video', 'shots'), { recursive: true });
assert.equal(resolveShotsRoot({ cfg: { shots: { dir: '' } }, home: homeNew }), path.join(homeNew, 'video', 'shots'), '新根存在 = <数据根>/video/shots');
assert.equal(resolveShotsRoot({ cfg: { shots: { dir: '' } }, home: homeNew, legacy: true }), path.join(homeNew, 'shots'), 'legacy=true 强制旧根');
assert.equal(resolveShotsRoot({ cfg: { shots: { dir: 'C:\\elsewhere\\shots' } }, home: homeNew, legacy: true }), path.resolve('C:\\elsewhere\\shots'), '显式 shots.dir 仍最优先');
fs.rmSync(homeNew, { recursive: true, force: true });
assert.ok(fallbackShotsRoot().endsWith(path.join('runtime', 'bili-shots')), '回退根在 runtime 下');
assert.ok(legacyShotsRoot().endsWith('shots'), '旧根仍可指认');

// ── 2) 轮转：只删超期普通文件；不碰新文件/未知目录；按总大小兜底 ──
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-shots-'));
const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-shots-legacy-'));
const now = Date.now();
const old = new Date(now - 10 * 24 * 3600_000);
const fresh = new Date(now - 1 * 3600_000);
const make = (base, sub, name, size, mtime) => {
  const dir = path.join(base, sub);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'x'.repeat(size));
  fs.utimesSync(file, mtime, mtime);
  return file;
};
try {
  const oldVideo = make(root, 'video', 'old.mp4', 200, old);
  const freshVideo = make(root, 'video', 'fresh.mp4', 100, fresh);
  make(root, 'covers', 'old.jpg', 100, old);
  const freshSub = make(root, 'subs', 'fresh.txt', 100, fresh);
  fs.mkdirSync(path.join(root, 'video', '.frames-old'));
  fs.utimesSync(path.join(root, 'video', '.frames-old'), old, old);
  fs.mkdirSync(path.join(root, 'video', '.frames-new'));
  const outside = path.join(root, 'not-a-shot.txt');
  fs.writeFileSync(outside, 'keep');

  const r = pruneShots({ root, retentionDays: 7, maxMB: 0, now });
  assert.equal(r.errors.length, 0);
  assert.ok(!fs.existsSync(oldVideo), '超期原片被清理');
  assert.ok(fs.existsSync(freshVideo), '新原片保留');
  assert.ok(fs.existsSync(freshSub), '新字幕保留');
  assert.ok(!fs.existsSync(path.join(root, 'covers', 'old.jpg')), '超期封面被清理');
  assert.ok(!fs.existsSync(path.join(root, 'video', '.frames-old')), '超期临时帧目录被清理');
  assert.ok(fs.existsSync(path.join(root, 'video', '.frames-new')), '新临时帧目录保留');
  assert.ok(fs.existsSync(outside), '不碰 shots 根下的非目标文件');
  assert.equal(r.removed, 3);
  assert.ok(formatShotsStats(r).includes('B站缓存'));

  // ── 3) 旧根：只有显式 legacyRoot 才清；新根不动 ──
  const legacyOld = make(legacy, 'video', 'legacy-old.mp4', 300, old);
  const legacyFresh = make(legacy, 'covers', 'legacy-fresh.jpg', 50, fresh);
  const withLegacy = pruneShots({ root, legacyRoot: legacy, retentionDays: 7, maxMB: 0, now });
  assert.ok(!fs.existsSync(legacyOld), '--legacy 时旧根的过期文件被清理');
  assert.ok(fs.existsSync(legacyFresh), '旧根的新文件保留');
  assert.equal(withLegacy.legacy.root, legacy);
  assert.equal(withLegacy.legacy.files, 1, '旧根剩余统计');
  assert.ok(withLegacy.removed >= 1, '旧根清理计入总数');

  // P53-R4：legacyRoots 数组能同时覆盖旧 <home>/shots 与更老的 ~/.dsh/shots。
  const legacy2 = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-shots-legacy2-'));
  const legacy2Old = make(legacy2, 'video', 'legacy2-old.mp4', 400, old);
  const withTwo = pruneShots({ root, legacyRoots: [legacy, legacy2], retentionDays: 7, maxMB: 0, now });
  assert.ok(!fs.existsSync(legacy2Old), 'legacyRoots 第二个根也被清理');
  assert.ok(withTwo.legacy.roots.includes(legacy2), 'legacy.roots 记下两个旧根');
  fs.rmSync(legacy2, { recursive: true, force: true });

  // 总大小兜底：从最旧开始清，直到低于上限（这里上限极小，只剩最新的一个文件）。
  const maxed = pruneShots({ root, retentionDays: 0, maxMB: 0.00015, now });
  assert.ok(maxed.files <= 1, '总大小上限生效');
  assert.ok(fs.existsSync(freshSub) || fs.existsSync(freshVideo), '至少保留一个最新文件');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(legacy, { recursive: true, force: true });
}

// ── 4) 命令接线契约（P42-R2：默认不下载原片；统一目录 + 清理）──
const read = (rel) => fs.readFileSync(new URL(`../plugins/dsh-genzai-sim-agi/tools/${rel}`, import.meta.url), 'utf8');
// P53-R3：实现拆到 lib/video/*；薄壳 + 核心拼起来看契约。
const watch = [
  'commands/bili-watch.mjs',
  'lib/video/watch-cli.mjs',
  'lib/video/pipeline.mjs',
  'lib/video/adapters/bili.mjs',
  'lib/video/store.mjs',
  'lib/video/output.mjs',
].map(read).join('\n');
const debrief = read('commands/debrief.mjs');
const subtitles = read('commands/subtitles.mjs');
// P79-S6：pipeline.mjs 里那条 `shotsPath` 是未用导入（已清），统一目录改由 shotsRoot 体现；
// 清理仍看 pruneShots，两者都在 watch 这组文件里。
assert.ok(watch.includes('--keep-mp4') && watch.includes('pruneShots') && watch.includes('shotsRoot'), 'watch 必须支持保留开关并触发清理');
assert.ok(watch.includes('downloadToFile') && watch.includes('原片未下载'), 'watch 默认不下载原片，--keep-mp4 才下');
assert.ok(watch.includes('SHEET:') && watch.includes('SUBS:') && watch.includes('STRIP:'), 'watch 输出行格式保持（debrief/MCP 依赖）');
assert.ok(debrief.includes('--substrip') && debrief.includes('pruneShots') && debrief.includes('shotsPath'), 'debrief 必须透传字幕条并触发清理');
assert.ok(subtitles.includes('pruneShots') && subtitles.includes('shotsPath'), 'subtitles 必须走统一目录并触发清理');
console.log('✅ shots 缓存轮转测试通过');
