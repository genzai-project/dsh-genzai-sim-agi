// M-12 回归：坏 pending.json 不能静默崩。
//
// apply-update 在 DSH 退出后运行；pending 文件被写坏（断电/手改）时旧实现直接抛异常，
// 既不写 .failed 也不清 pending，下次启动还会再崩一次。现在必须留证据 + 清任务 + exit 1。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-apply-update-'));
try {
  const pending = path.join(temp, 'updates-pending.json');
  fs.writeFileSync(pending, '{ "kind": "zip", "target": ', 'utf8');
  const result = spawnSync(process.execPath, [path.resolve('scripts/apply-update.mjs'), '--pending', pending], {
    encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 1, `坏 pending 必须 exit 1（实际 ${result.status}）`);
  assert.equal(fs.existsSync(pending), false, '坏 pending 必须被清掉，避免下次再崩');
  const failed = JSON.parse(fs.readFileSync(`${pending}.failed`, 'utf8'));
  assert.equal(failed.code, 'pending-parse-failed');
  assert.equal(typeof failed.error, 'string');
  assert.equal(fs.existsSync(`${pending}.started`), false, '解析失败不能写 .started');
  const log = fs.readFileSync(path.join(temp, 'apply-update.log'), 'utf8');
  assert.match(log, /解析失败/);

  // 文件不存在仍是 exit 2（与旧契约一致）
  const missing = spawnSync(process.execPath, [path.resolve('scripts/apply-update.mjs'), '--pending', path.join(temp, 'nope.json')], {
    encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(missing.status, 2);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log('apply-update corrupt-pending tests OK');
