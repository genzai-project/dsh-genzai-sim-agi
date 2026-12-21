// M-8 回归：明文迁移备份保留策略。
//
// 规则：测试夹具移走；同内容去重；永远保留最新 config.before-dpapi.json；
// 其余按 mtime 保留到 keep 份；执行时移动到隔离目录而不是直接删。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { planSecretBackupPrune, shouldRestorePlaintextBackup, defaultQuarantineDir, collectBackupFiles } from './lib/secret-backup-prune.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prune-backups-'));
const dir = path.join(base, 'secret-migrations');
fs.mkdirSync(path.join(dir, 'dpapi-test'), { recursive: true });
const write = (rel, content, mtimeSec) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  const t = new Date(mtimeSec * 1000);
  fs.utimesSync(file, t, t);
  return file;
};
try {
  const before = write('config.before-dpapi.json', '{"a":1}\n', 1000);
  const duplicate = write('config.2026-01.json', '{"a":1}\n', 900); // 与 before 同内容
  const b = write('config.2026-02.json', '{"b":2}\n', 800);
  const c = write('config.2026-03.json', '{"c":3}\n', 700);
  const d = write('config.2026-04.json', '{"d":4}\n', 600);
  const fixture = write('dpapi-test/config.json', '{"fake":true}\n', 2000);

  const plan = planSecretBackupPrune(dir, { keep: 3 });
  assert.equal(plan.keep.length, 3, '最多保留 3 份');
  assert.ok(plan.keep.includes(before), '永远保留最新的 config.before-dpapi.json');
  assert.ok(plan.keep.includes(b) && plan.keep.includes(c), '按 mtime 保留较新的真实备份');
  assert.ok(plan.move.includes(d), '最旧的真实备份应移走（保留 3 份含 canonical）');
  assert.ok(plan.move.includes(duplicate), '同内容旧副本应移走');
  assert.ok(plan.move.includes(fixture), '测试夹具应移走');
  assert.ok(plan.duplicates.includes(duplicate), '重复内容要标记出来');
  assert.ok(plan.fixtures.includes(fixture), '夹具要标记出来');

  // 迁移失败是否回写的纯逻辑
  assert.equal(shouldRestorePlaintextBackup({ renamed: false, configValid: true }), true, '未替换前失败应恢复');
  assert.equal(shouldRestorePlaintextBackup({ renamed: true, configValid: false }), true, '替换后文件不可用应恢复');
  assert.equal(shouldRestorePlaintextBackup({ renamed: true, configValid: true }), false,
    '已替换且文件有效时绝不回写明文');

  // NF-7：默认隔离目录必须在 state/ 内（ACL 收口范围），不能回落到项目外 _work。
  {
    const quarantine = defaultQuarantineDir(base, '2026-11-12T00-00-00-000Z');
    assert.equal(quarantine, path.join(base, 'state', 'secret-backup-quarantine', '2026-11-12T00-00-00-000Z'),
      '默认隔离目录必须是 <root>/state/secret-backup-quarantine/<stamp>');
    assert.ok(quarantine.startsWith(path.join(base, 'state')), '隔离目录必须在 state/ 内');
    // 隔离目录内的旧备份不能再被收集/计划（否则会反复搬运）。
    const oldQuarantine = path.join(dir, 'secret-backup-quarantine', 'old', 'config.2026-00-00.json');
    fs.mkdirSync(path.dirname(oldQuarantine), { recursive: true });
    fs.writeFileSync(oldQuarantine, '{"old":true}\n', 'utf8');
    assert.equal(collectBackupFiles(dir).includes(oldQuarantine), false, '隔离目录不得被收集');
    assert.equal(planSecretBackupPrune(dir, { keep: 3 }).files.includes(oldQuarantine), false,
      '隔离目录不得进入清理计划');
  }

  // CLI：dry-run 不改文件；NF-7 默认落点打印 state 内隔离目录
  const cli = path.resolve('scripts/prune-secret-backups.mjs');
  const dry = spawnSync(process.execPath, [cli, `--dir=${dir}`, '--keep=3'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry-run/);
  assert.match(dry.stdout, /secret-backup-quarantine/, 'dry-run 必须提示 state 内隔离目录（不再是 _work）');
  assert.equal(fs.existsSync(fixture), true, 'dry-run 不得移动文件');

  // CLI：--yes 移到隔离目录（保留相对路径）
  const moveRoot = path.join(base, 'moved');
  const moved = spawnSync(process.execPath, [cli, `--dir=${dir}`, '--keep=3', '--yes', `--move-dir=${moveRoot}`], {
    encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(fs.existsSync(fixture), false, '夹具应被移走');
  assert.equal(fs.existsSync(path.join(moveRoot, 'dpapi-test', 'config.json')), true, '隔离目录保留相对路径');
  assert.equal(fs.existsSync(path.join(moveRoot, 'config.2026-04.json')), true, '被移走的真实备份保留相对路径');
  assert.equal(fs.existsSync(path.join(moveRoot, 'config.2026-01.json')), true, '重复副本也在隔离目录');
  assert.equal(fs.existsSync(path.join(dir, 'dpapi-test')), false, '清空后的夹具目录应删除');
  assert.equal(fs.existsSync(before), true, '保留的备份必须还在');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

console.log('prune-secret-backups tests OK');
