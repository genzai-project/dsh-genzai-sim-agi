// P22-R4：角色 prompt-modules.json 的“50 万→30 万”迁移（dry-run/apply/check + 备份）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p22-migrate-'));
const dataDir = path.join(tmp, 'data');
const charDir = path.join(dataDir, 'characters', 'c1');
const backupDir = path.join(tmp, 'backup');
fs.mkdirSync(charDir, { recursive: true });
const file = path.join(charDir, 'prompt-modules.json');
fs.writeFileSync(file, `${JSON.stringify({
  version: 4,
  segments: {
    'main-checklist': { title: '必读清单', body: '【必读清单】\n3) 上下文到 50 万先写交接再继续。\n其它文字不动。' },
  },
}, null, 2)}\n`);

const env = { ...process.env, GENZAI_DATA_HOME: dataDir, P22_BACKUP_ROOT: backupDir };
const run = (args) => spawnSync(process.execPath, [path.join(root, 'scripts', 'migrate-p22-context.mjs'), ...args], {
  cwd: root, env, encoding: 'utf8', timeout: 30_000,
});

try {
  const dry = run(['--json']);
  ok(dry.status === 0, 'dry-run 正常结束', dry.stderr);
  const dryOut = JSON.parse(dry.stdout);
  ok(dryOut.report.some((item) => item.status === 'would-change' && item.matches === 1), 'dry-run 找到 1 处');

  const checkDirty = run(['--check']);
  ok(checkDirty.status === 1, '--check 对未迁移文件 exit 1');

  const apply = run(['--apply']);
  ok(apply.status === 0, '--apply 成功', apply.stderr);
  const text = fs.readFileSync(file, 'utf8');
  ok(text.includes('上下文到 30 万') && !text.includes('上下文到 50 万'), '文件已替换为 30 万');
  ok(text.includes('其它文字不动。'), '只改阈值，不动其它文字');
  const backups = fs.existsSync(backupDir) ? fs.readdirSync(backupDir, { recursive: true }).filter((name) => String(name).endsWith('prompt-modules.json')) : [];
  ok(backups.length === 1, '写前备份存在');

  const checkClean = run(['--check']);
  ok(checkClean.status === 0, '迁移后 --check 通过');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-p22-context-migration 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p22-context-migration 通过');
