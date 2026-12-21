#!/usr/bin/env node
/**
 * P76-FIX-S1：GENZAI 侧文字模型 provider 迁移（旧 genzai-…/xxx → deepseek-official/xxx）。默认只预演，不写盘。
 *
 * 用法：
 *   node scripts/migrate-text-providers.mjs --program-root <仓库根> [--data-home <数据根>]            # 预演（只读）
 *   node scripts/migrate-text-providers.mjs --apply --program-root <仓库根> [--mirror-backup <目录>]  # 备份+校验+原子写+标记
 *   node scripts/migrate-text-providers.mjs --rollback --program-root <仓库根>                       # 按备份回滚
 * 只改：<programRoot>/config.json 的 subsystems.<id>.model（provider 部分）与 <dataHome>/capabilities/preferences.json 的 textAssignments.<槽位>.provider；
 * 不改 DSH profile、不改角色记忆/聊天/附件/密钥、不改模型名/effort/其它字段。必须显式给 --program-root，不猜真实目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  planTextProviderMigration, applyTextProviderMigration, rollbackTextProviderMigration, providerMigrationPaths,
} from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-provider-migration.js';

function arg(name) { const i = process.argv.indexOf(name); return i >= 0 ? String(process.argv[i + 1] || '') : ''; }
const programRoot = arg('--program-root');
if (!programRoot) {
  console.error('用法：node scripts/migrate-text-providers.mjs [--apply|--rollback] --program-root <仓库根> [--data-home <数据根>] [--mirror-backup <目录>]');
  console.error('默认只预演（不写盘）；必须显式给 --program-root。');
  process.exit(2);
}
const dataHomeArg = arg('--data-home');
const mirrorBackupDir = arg('--mirror-backup');
const rollback = process.argv.includes('--rollback');
const apply = process.argv.includes('--apply');
try {
  if (rollback) {
    const result = rollbackTextProviderMigration({ programRoot, dataHome: dataHomeArg });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
  if (!apply) {
    const paths = providerMigrationPaths(programRoot, dataHomeArg);
    let config = null; let preferences = null;
    try { config = JSON.parse(fs.readFileSync(paths.configFile, 'utf8')); } catch {}
    try { preferences = JSON.parse(fs.readFileSync(paths.preferencesFile, 'utf8')); } catch {}
    const plan = planTextProviderMigration({ config, preferences });
    console.log(JSON.stringify({ mode: 'dry-run', programRoot: path.resolve(programRoot), configFile: paths.configFile, preferencesFile: paths.preferencesFile, preferencesExists: fs.existsSync(paths.preferencesFile), configChanges: plan.configChanges, preferencesChanges: plan.preferencesChanges, changed: plan.changed, note: '只预演，未写任何文件；加 --apply 才写（先备份+校验+原子写+幂等+可 --rollback）' }, null, 2));
    process.exit(0);
  }
  const result = applyTextProviderMigration({ programRoot, dataHome: dataHomeArg, mirrorBackupDir });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: 'TEXT_PROVIDER_MIGRATION_CLI_FAILED', error: String(error?.code || error?.name || 'error') }));
  process.exit(1);
}
