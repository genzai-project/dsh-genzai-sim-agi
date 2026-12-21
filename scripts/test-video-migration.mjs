// P53-R4：视频迁移脚本（dry-run 不写 / apply 复制 / 幂等 / 冲突跳过 / verify / 不删源）。
// 临时 GENZAI_DATA_HOME；不碰真实 data/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'scripts', 'migrate-video-data.mjs');
const {
  buildMigrationPlan, applyMigration, verifyMigration,
} = await import('../plugins/dsh-genzai-sim-agi/scripts/migrate-video-data.mjs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-video-migrate-'));
const home = path.join(TMP, 'data');
const characters = path.join(home, 'characters');
const charDir = path.join(characters, 'char-test');

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

try {
  const a = write(path.join(home, 'shots', 'video', 'a.jpg'), 'aaaa');
  const b = write(path.join(home, 'shots', 'subs', 'b.json'), 'bb');
  const c = write(path.join(home, 'videos', 'c.mp4'), 'ccc');
  write(path.join(charDir, 'bili', 'watch-history.jsonl'), '{"a":1}\n{"a":2}\n');
  write(path.join(charDir, 'bili', 'watch-history.1.jsonl'), '{"a":3}\n');

  // ── dry-run：只读，不建 data/video ──
  const plan = buildMigrationPlan({ home, charactersDir: characters, now: new Date('2026-12-05T00:00:00.000Z') });
  ok(plan.groups[0].files.length === 2 && plan.groups[0].bytes === 6, 'dry-run shots 2 文件 / 6 B', JSON.stringify(plan.groups[0]));
  ok(plan.groups[1].files.length === 1 && plan.groups[1].bytes === 3, 'dry-run videos 1 文件 / 3 B');
  ok(plan.history.length === 2, '历史文件 2 个');
  const lineMap = Object.fromEntries(plan.history.map((item) => [item.name, item.lines]));
  ok(lineMap['watch-history.jsonl'] === 2 && lineMap['watch-history.1.jsonl'] === 1, '历史文件行数', JSON.stringify(lineMap));
  ok(plan.totals.files === 5 && plan.totals.bytes === 33, '合计 5 文件 / 33 B', JSON.stringify(plan.totals));
  ok(plan.totals.conflicts === 0 && plan.totals.already === 0, '初始无冲突/无已一致');
  ok(!fs.existsSync(path.join(home, 'video')), 'dry-run 不建 data/video');
  ok(!fs.existsSync(plan.manifestPath), 'dry-run 不写 manifest');
  const dryVerify = verifyMigration(plan);
  ok(dryVerify.ok === false && dryVerify.problems.length === 5, 'apply 前 verify 目标缺失 5 个');

  // ── apply：复制、写 manifest/marker、不动源 ──
  const applied = applyMigration(plan);
  ok(applied.ok && applied.copied.length === 5 && applied.skipped.length === 0, 'apply 复制 5 个', JSON.stringify({ copied: applied.copied.length, skipped: applied.skipped.length }));
  ok(fs.existsSync(path.join(home, 'video', 'shots', 'video', 'a.jpg')), 'shots 已复制到新根');
  ok(fs.existsSync(path.join(home, 'video', 'videos', 'c.mp4')), 'videos 已复制到新根');
  ok(fs.existsSync(path.join(charDir, 'video', 'watch-history.jsonl')) && fs.existsSync(path.join(charDir, 'video', 'watch-history.1.jsonl')), '历史已复制到 video/');
  ok(fs.existsSync(a) && fs.existsSync(c), '只复制不删除源文件');
  ok(fs.existsSync(plan.manifestPath) && fs.existsSync(plan.markerPath), 'manifest 与 .migration.json 已写');
  const manifest = JSON.parse(fs.readFileSync(plan.manifestPath, 'utf8'));
  ok(manifest.totals.copied === 5 && manifest.files.length === 5, 'manifest 计数/逐文件清单');
  ok(manifest.files.every((file) => file.sha256 && file.sha256.length === 64), 'manifest 带 sha256');

  // ── 幂等：第二次 apply 复制 0、verify 全过 ──
  const plan2 = buildMigrationPlan({ home, charactersDir: characters, now: new Date('2026-12-05T01:00:00.000Z') });
  ok(plan2.totals.already === 5 && plan2.totals.conflicts === 0, '第二次全部已一致');
  const applied2 = applyMigration(plan2);
  ok(applied2.copied.length === 0 && applied2.skipped.length === 5, '第二次 apply 复制 0 / 跳过 5');
  ok(verifyMigration(plan2).ok === true, '第二次 verify 全过');

  // ── 冲突：目标已存在且不同 → 列出、跳过、不覆盖 ──
  const conflictSource = write(path.join(home, 'shots', 'video', 'conflict.jpg'), 'source');
  const conflictTarget = write(path.join(home, 'video', 'shots', 'video', 'conflict.jpg'), 'target');
  const plan3 = buildMigrationPlan({ home, charactersDir: characters, now: new Date('2026-12-05T02:00:00.000Z') });
  ok(plan3.totals.conflicts === 1, '冲突 1 个');
  const applied3 = applyMigration(plan3);
  ok(applied3.copied.length === 0 && applied3.conflicts.length === 1, '冲突跳过不复制');
  ok(fs.readFileSync(conflictTarget, 'utf8') === 'target', '冲突不覆盖目标文件');
  const verify3 = verifyMigration(plan3);
  ok(verify3.ok === false && verify3.problems.length === 1 && /sha256/.test(verify3.problems[0].reason), 'verify 报冲突 sha256');
  ok(fs.existsSync(conflictSource), '冲突源文件仍在');

  // ── CLI：dry-run 不写；--apply 走同一套逻辑 ──
  const home2 = path.join(TMP, 'data2');
  write(path.join(home2, 'shots', 'video', 'x.jpg'), 'xxxx');
  write(path.join(home2, 'characters', 'char-test', 'character.json'), '{"id":"char-test"}');
  write(path.join(home2, 'characters', 'char-test', 'bili', 'watch-history.jsonl'), '{"a":1}\n');
  const env = { ...process.env, GENZAI_DATA_HOME: home2 };
  const dry = spawnSync(process.execPath, [SCRIPT, '--json'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
  ok(dry.status === 0, 'CLI dry-run exit 0', dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  ok(dryJson.mode === 'dry-run' && dryJson.totals.files === 2, 'CLI dry-run 计数');
  ok(!fs.existsSync(path.join(home2, 'video')), 'CLI dry-run 不建目录');
  const apply = spawnSync(process.execPath, [SCRIPT, '--apply'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
  ok(apply.status === 0 && /已复制: 2/.test(apply.stdout), 'CLI --apply 复制 2', apply.stderr);
  ok(fs.existsSync(path.join(home2, 'video', 'shots', 'video', 'x.jpg')), 'CLI apply 目标存在');
  const verify = spawnSync(process.execPath, [SCRIPT, '--verify'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
  ok(verify.status === 0 && /问题 0 个/.test(verify.stdout), 'CLI --verify 通过', verify.stdout);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`✅ test-video-migration: ${passed} 项断言通过`);
