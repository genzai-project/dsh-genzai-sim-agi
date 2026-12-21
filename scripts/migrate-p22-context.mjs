#!/usr/bin/env node
// P22-R4：把角色级 prompt-modules.json 里的“上下文到 50 万”迁移成 30 万。
//
// 为什么需要单独迁移：注册表默认正文改了，但当前角色/其它角色可能覆盖了
// `main-checklist`/`main-framework`，覆盖正文里的 50 万不会自动跟着变。
// 只改这一句，不动其它文字；默认 dry-run，--apply 前备份到工作区 _work。
//
// 用法：
//   node scripts/migrate-p22-context.mjs            # 预演，列出会改哪些角色
//   node scripts/migrate-p22-context.mjs --apply    # 备份后真写
//   node scripts/migrate-p22-context.mjs --check    # 幂等检查：还有 50 万就 exit 1
//   node scripts/migrate-p22-context.mjs --json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths } from '../src/data-home.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const CHECK = args.includes('--check');
const JSON_OUT = args.includes('--json');
const FROM = '上下文到 50 万';
const TO = '上下文到 30 万';

function atomicWrite(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupRoot = process.env.P22_BACKUP_ROOT
  ? path.resolve(process.env.P22_BACKUP_ROOT)
  : path.join(ROOT, '..', '_work', `P22-backup-${stamp}`);
const charactersDir = dataPaths().characters;
const report = [];

if (!fs.existsSync(charactersDir)) {
  console.error(`角色目录不存在：${charactersDir}`);
  process.exit(2);
}

for (const entry of fs.readdirSync(charactersDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const file = path.join(charactersDir, entry.name, 'prompt-modules.json');
  if (!fs.existsSync(file)) continue;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    report.push({ character: entry.name, file, status: 'read-failed', error: String(error?.message ?? error) });
    continue;
  }
  const count = text.split(FROM).length - 1;
  if (!count) {
    report.push({ character: entry.name, file, status: 'clean', matches: 0 });
    continue;
  }
  if (CHECK) {
    report.push({ character: entry.name, file, status: 'dirty', matches: count });
    continue;
  }
  if (!APPLY) {
    report.push({ character: entry.name, file, status: 'would-change', matches: count, backup: path.join(backupRoot, entry.name, 'prompt-modules.json') });
    continue;
  }
  const backupDir = path.join(backupRoot, entry.name);
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, 'prompt-modules.json');
  fs.copyFileSync(file, backupFile);
  atomicWrite(file, text.split(FROM).join(TO));
  report.push({ character: entry.name, file, status: 'migrated', matches: count, backup: backupFile });
}

if (JSON_OUT) {
  console.log(JSON.stringify({ apply: APPLY, check: CHECK, backupRoot, report }, null, 2));
} else {
  if (APPLY) console.log(`备份根：${backupRoot}`);
  for (const item of report) {
    if (item.status === 'clean') continue;
    const extra = item.matches ? ` ×${item.matches}` : '';
    console.log(`[${item.status}] ${item.character}${extra}${item.backup ? `\n  备份：${item.backup}` : ''}${item.error ? `\n  ${item.error}` : ''}`);
  }
  const dirty = report.filter((item) => item.status === 'dirty' || item.status === 'would-change' || item.status === 'migrated');
  if (!dirty.length) console.log('没有需要迁移的“上下文到 50 万”。');
  if (CHECK && dirty.length) {
    console.error(`\n❌ 还有 ${dirty.length} 个角色文件含“上下文到 50 万”`);
    process.exit(1);
  }
}

if (CHECK && report.some((item) => item.status === 'dirty')) process.exitCode = 1;
