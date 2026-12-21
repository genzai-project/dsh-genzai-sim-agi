// @domain config-security
// 一次性备份清理：只动时间戳文件；目录/不可识别/P* 标签保留；先移到回收站。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planPrune, applyPrune } from './prune-data-backups.mjs';

let passed = 0;
const ok = (cond, label) => {
  if (!cond) { console.error(`❌ ${label}`); process.exit(1); }
  passed += 1;
};

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-prune-data-'));
const dir = path.join(base, 'backups');
const trash = path.join(base, 'trash');
fs.mkdirSync(dir, { recursive: true });
const stamp = (n) => `2026-11-28T10-00-00-${String(100 + n)}Z`;
const write = (label, n, ext = '.json') => {
  const file = path.join(dir, `${label}-${stamp(n)}${ext}`);
  fs.writeFileSync(file, 'x');
  const t = new Date(Date.now() + n * 1000);
  fs.utimesSync(file, t, t);
  return file;
};

try {
  for (let i = 0; i < 12; i += 1) write('qq-config', i);
  for (let i = 0; i < 3; i += 1) write('P25-memory', i);
  fs.writeFileSync(path.join(dir, 'not-a-backup.json'), 'x');
  fs.mkdirSync(path.join(dir, 'deleted-character-123'));
  fs.writeFileSync(path.join(dir, 'deleted-character-123', 'a.json'), 'x');

  const plan = planPrune(dir, 10);
  ok(plan.remove.length === 2, 'qq-config 12 → 留 10，待回收 2');
  ok(plan.preserved.length === 3, 'P25 标签全部保留');
  ok(fs.readdirSync(dir).length === 12 + 3 + 1 + 1, '规划阶段不移动文件');

  const result = applyPrune(plan, trash);
  ok(result.errors.length === 0, '移动到回收站无错误');
  ok(result.moved.length === 2, '移动 2 个文件');
  ok(fs.readdirSync(dir).filter((n) => n.startsWith('qq-config-')).length === 10, '源目录留 10 份');
  ok(fs.readdirSync(trash).length === 2, '回收站收到 2 个');
  ok(fs.existsSync(path.join(dir, 'P25-memory-2026-11-28T10-00-00-100Z.json')), 'P25 文件仍在');
  ok(fs.existsSync(path.join(dir, 'not-a-backup.json')), '不可识别文件仍在');
  ok(fs.existsSync(path.join(dir, 'deleted-character-123')), '目录仍在');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(`✅ test-prune-data-backups：${passed} 项通过`);
