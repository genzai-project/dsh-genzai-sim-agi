// 把 config.json 的三个 token 从明文迁移为 Windows DPAPI 密文。
//
// 默认只 dry-run；--yes 才写。写前备份到 state/secret-migrations/；
// 不打印任何 token 值，只打印字段状态。DPAPI 绑定当前 Windows 用户。
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_SECRET_PATHS, decodeConfigSecrets, encodeConfigSecrets } from '../src/config-secrets.js';
import { isSecretEnvelope } from '../src/secret-codec.js';
import { shouldRestorePlaintextBackup } from './lib/secret-backup-prune.mjs';
import { bridgeConfigFile, dataPaths, resolveDataHome } from '../src/data-home.js';

const ROOT = process.cwd();
const DATA = dataPaths(resolveDataHome());
const args = process.argv.slice(2);
const yes = args.includes('--yes');
const fileArg = args.find((a) => a.startsWith('--file='));
const backupArg = args.find((a) => a.startsWith('--backup-dir='));
const FILE = path.resolve(fileArg ? fileArg.slice(7) : bridgeConfigFile());
const BACKUP_DIR = path.resolve(backupArg ? backupArg.slice(13) : path.join(DATA.state, 'secret-migrations'));

function get(config, [section, key]) {
  const target = section ? config?.[section] : config;
  return target && typeof target === 'object' && Object.prototype.hasOwnProperty.call(target, key)
    ? target[key]
    : undefined;
}

function label([section, key]) { return section ? `${section}.${key}` : key; }

let config;
try {
  config = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (error) {
  console.error(`❌ 读不了配置：${error?.message ?? error}`);
  process.exit(1);
}
if (!config || typeof config !== 'object' || Array.isArray(config)) {
  console.error('❌ config 顶层不是对象，拒绝迁移');
  process.exit(1);
}

const rows = [];
for (const field of CONFIG_SECRET_PATHS) {
  const value = get(config, field);
  const status = value == null || value === '' ? 'empty' : (isSecretEnvelope(value) ? 'encrypted' : 'plaintext');
  rows.push({ field, value, status });
}
const plaintext = rows.filter((r) => r.status === 'plaintext');
console.log(`配置：${FILE}`);
for (const row of rows) console.log(`- ${label(row.field)}：${row.status}`);
if (!plaintext.length) {
  console.log('✅ 没有需要迁移的明文字段（已加密或为空）');
  process.exit(0);
}
if (!yes) {
  console.log(`\n(dry-run) 将加密 ${plaintext.length} 个字段；确认后加 --yes。`);
  process.exit(0);
}

let backupPath = '';
let renamed = false;
try {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  backupPath = path.join(BACKUP_DIR, `config.${stamp}.json`);
  fs.copyFileSync(FILE, backupPath);
  try { fs.chmodSync(backupPath, 0o600); } catch {}
  console.log(`备份：${backupPath}（明文，勿提交）`);

  const encoded = encodeConfigSecrets(config);
  const decoded = decodeConfigSecrets(encoded);
  for (const row of plaintext) {
    const [section, key] = row.field;
    const after = section ? decoded?.[section]?.[key] : decoded?.[key];
    if (after !== row.value) throw new Error(`${label(row.field)} 回读不一致`);
  }

  const tmp = `${FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(encoded, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, FILE);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
  renamed = true;
  // chmod 失败（Windows 上常见）不影响“已经写成了密文”这个事实，不能因此回滚明文。
  try { fs.chmodSync(FILE, 0o600); } catch (error) {
    console.warn(`⚠️ 收紧文件权限失败（不影响加密结果）：${error?.message ?? error}`);
  }
  // 写盘后再校验一次“落盘内容确实全是密文”，失败才视为需要恢复。
  try {
    const now = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    for (const row of plaintext) {
      const [section, key] = row.field;
      const value = section ? now?.[section]?.[key] : now?.[key];
      if (!isSecretEnvelope(value)) throw new Error(`${label(row.field)} 落盘后不是密文`);
    }
  } catch (error) {
    throw new Error(`写盘后校验失败：${error?.message ?? error}`);
  }
  console.log(`✅ 已加密 ${plaintext.length} 个字段；回读校验通过`);
  console.log(`保留策略：node scripts/prune-secret-backups.mjs --yes（保留最近 3 份，旧文件移到 _work）`);
} catch (error) {
  // 只有“还没替换主文件”或“替换后当前文件不可用”才把明文备份回写；否则会把密文倒回明文。
  let configValid = true;
  try {
    const now = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    for (const row of plaintext) {
      const [section, key] = row.field;
      const value = section ? now?.[section]?.[key] : now?.[key];
      if (!isSecretEnvelope(value)) { configValid = false; break; }
    }
  } catch { configValid = false; }
  if (backupPath && fs.existsSync(backupPath) && shouldRestorePlaintextBackup({ renamed, configValid })) {
    try { fs.copyFileSync(backupPath, FILE); console.error('↩️ 已从明文备份恢复原文件'); } catch {}
  } else if (renamed) {
    console.error('ℹ️ 主配置已是密文，未回写明文备份（避免把加密结果倒回明文）');
  }
  console.error(`❌ 迁移失败：${error?.message ?? error}`);
  process.exit(1);
}
