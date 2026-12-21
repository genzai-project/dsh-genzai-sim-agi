#!/usr/bin/env node
/**
 * migrate-text-dsh.mjs —— P76-S3 旧文字配置 → DSH 文字分配的维护窗口迁移工具（默认只预演，不写盘）。
 *
 * 用法（只在主人同意的维护窗口运行；开发/测试期不要对真实 data/ 执行）：
 *   node scripts/migrate-text-dsh.mjs --data-home <数据根> [--legacy-config <旧 config.json 路径>]
 *   node scripts/migrate-text-dsh.mjs --apply --data-home <数据根> [--legacy-config <旧 config.json 路径>]
 *   node scripts/migrate-text-dsh.mjs --rollback --data-home <数据根>
 *
 * 只会写 <DATA_HOME>/capabilities/{preferences.json,backups/,migrations/text-v1.json}；不修改旧配置/旧数据文件。
 * 应用前先备份旧 config 与已有 preferences 并校验 sha256；幂等（已 applied 再跑直接跳过）；可 --rollback。
 * 不接受省略 --data-home 的“猜默认目录”，避免误触真实数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createCapabilityStore } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/store.js';
import {
  planTextAssignments, applyTextMigration, rollbackTextMigration,
} from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-migration.js';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1] || '') : '';
}
const dataHome = arg('--data-home');
if (!dataHome) {
  console.error('用法：node scripts/migrate-text-dsh.mjs [--apply|--rollback] --data-home <数据根> [--legacy-config <旧 config.json>]');
  console.error('默认只预演（不写盘）；必须显式给 --data-home；不会自动读取/修改真实 data/。');
  process.exit(2);
}
const legacyConfigPath = arg('--legacy-config');
const rollback = process.argv.includes('--rollback');
const apply = process.argv.includes('--apply');
try {
  if (rollback) {
    const result = rollbackTextMigration({ dataHome });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
  if (!apply) {
    let legacy = {};
    if (legacyConfigPath) {
      try { legacy = JSON.parse(fs.readFileSync(legacyConfigPath, 'utf8')); } catch { legacy = {}; }
    }
    let before = {};
    try { const store = createCapabilityStore({ dataHome }); before = store.readPreferences().preferences; } catch {}
    const plan = planTextAssignments({ legacyConfig: legacy, currentPreferences: before, catalog: null });
    console.log(JSON.stringify({ mode: 'dry-run', dataHome, legacyConfigPath: legacyConfigPath || '', textAssignments: plan.textAssignments, added: plan.added, warnings: plan.warnings, note: '只预演，未写任何文件；加 --apply 才写（先备份+幂等+可 --rollback）' }, null, 2));
    process.exit(0);
  }
  const result = applyTextMigration({ dataHome, legacyConfigPath, catalog: null });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: 'TEXT_MIGRATION_CLI_FAILED', error: String(error?.code || error?.name || 'error') }));
  process.exit(1);
}
