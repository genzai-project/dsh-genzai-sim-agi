// @domain bridge
// P76-FIX-S1：GENZAI 侧文字 provider 迁移（genzai-* → deepseek-official）离线测试：预演/备份/校验/原子写/幂等/回滚/损坏保护/只改模型 provider 字段。
// 全部在 $env:TEMP\genzai-text-provider-migration-* 临时根；不碰真实 config.json/data/DSH profile/记忆。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  planTextProviderMigration, applyTextProviderMigration, rollbackTextProviderMigration, providerMigrationPaths,
} from '../plugins/dsh-genzai-sim-agi/lib/capabilities/text-provider-migration.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-text-provider-migration-'));
if (!tempRoot.startsWith(os.tmpdir()) || !path.basename(tempRoot).startsWith('genzai-text-provider-migration-')) throw new Error('临时目录越界');

function setupCase(name, { config, preferences } = {}) {
  const programRoot = path.join(tempRoot, name);
  const dataHome = path.join(programRoot, 'data');
  fs.mkdirSync(path.join(dataHome, 'capabilities'), { recursive: true });
  fs.mkdirSync(path.join(dataHome, 'characters', 'char-a'), { recursive: true });
  // 与文字模型无关、绝不能被动到的文件
  fs.writeFileSync(path.join(dataHome, 'characters', 'char-a', 'memory.json'), '{"memo":"不要动","model":"genzai-main/deepseek-flash"}', 'utf8');
  fs.writeFileSync(path.join(dataHome, 'chat.jsonl'), '{"role":"user","text":"genzai-qq/deepseek-flash"}\n', 'utf8');
  fs.writeFileSync(path.join(programRoot, 'data', 'state-placeholder.txt'), 'keep', 'utf8');
  if (config !== undefined) fs.writeFileSync(path.join(programRoot, 'config.json'), config, 'utf8');
  if (preferences !== undefined) fs.writeFileSync(path.join(dataHome, 'capabilities', 'preferences.json'), preferences, 'utf8');
  return { programRoot, dataHome };
}

try {
  const baseConfig = {
    version: 1, dsh: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max', followDefaultModel: true },
    subsystems: {
      main: { enabled: true, model: 'genzai-main/deepseek-flash', effort: 'max', preset: 'genzai-main' },
      qq: { enabled: true, model: 'genzai-qq/deepseek-v4-pro', effort: 'high', preset: 'qq-chat-v2' },
      bili: { model: 'genzai-bili/deepseek-flash', effort: '', preset: 'genzai-bili' },
      work: { model: 'deepseek-official/deepseek-v4-pro', effort: 'low' },
      paint: { model: 'genzai-paint/deepseek-flash', effort: '' },
      wechat: { enabled: true, model: '', effort: '', preset: 'genzai-wechat' },
      commands: { foo: 'bar' },
    },
    localText: { defaultModel: 'qwen2.5:7b-instruct' },
  };
  const basePrefs = {
    schemaVersion: 1, defaults: {}, fallback: { text: 'none' }, updatedAt: '2026-12-19T00:00:00.000Z', updatedBy: 'owner',
    textAssignments: {
      main: { provider: 'genzai-main', model: 'deepseek-flash', reasoningEffort: 'low' },
      qq: { provider: 'ollama', model: 'deepseek-r1:8b' },
      work: 'default',
      background: { title: { provider: 'genzai-qq', model: 'deepseek-v4-pro' }, petChat: { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' } },
    },
  };
  const configRaw = `${JSON.stringify(baseConfig, null, 2)}\n`;

  // ── 1. 纯计划：只改 provider 映射 ──────────────────────────────────────────
  const plan = planTextProviderMigration({ config: baseConfig, preferences: basePrefs });
  eq(plan.configChanges.map((c) => c.field), ['subsystems.main.model', 'subsystems.qq.model', 'subsystems.bili.model', 'subsystems.paint.model'], '配置里 4 处旧 provider 被识别（canonical work/空 wechat 不动）');
  eq(plan.configChanges[0], { field: 'subsystems.main.model', from: 'genzai-main/deepseek-flash', to: 'deepseek-official/deepseek-flash' }, 'main → deepseek-official/deepseek-flash');
  eq(plan.configChanges[1].to, 'deepseek-official/deepseek-v4-pro', 'qq 保留 Pro 模型选择，只换 provider');
  eq(plan.nextConfig.subsystems.main.effort, 'max', 'effort 不被改动');
  eq(plan.nextConfig.subsystems.main.preset, 'genzai-main', 'preset 名（不是 provider）不被改动');
  eq(plan.nextConfig.subsystems.qq.enabled, true, '其它字段不被改动');
  eq(plan.nextConfig.subsystems.wechat.model, '', '空 model（跟随 DSH 默认）保持为空');
  eq(plan.nextConfig.dsh, baseConfig.dsh, 'dsh 默认配置不动');
  eq(plan.nextConfig.localText, baseConfig.localText, '旧 localText 只读配置不动');
  eq(plan.preferencesChanges.map((c) => c.field), ['textAssignments.main.provider', 'textAssignments.background.title.provider'], '偏好里只改 2 个槽位的 provider');
  eq(plan.nextPreferences.textAssignments.main, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }, 'reasoningEffort 保留，provider 统一');
  eq(plan.nextPreferences.textAssignments.qq, basePrefs.textAssignments.qq, 'Ollama 分配原样不动');
  eq(plan.nextPreferences.textAssignments.work, 'default', '显式 default 原样不动');
  eq(plan.nextPreferences.textAssignments.background.title, { provider: 'deepseek-official', model: 'deepseek-v4-pro' }, '后台旧 provider 归一');
  ok(plan.changed === true, 'changed=true');
  eq(planTextProviderMigration({ config: plan.nextConfig, preferences: plan.nextPreferences }).changed, false, '迁移后再次计划为 no-op（幂等）');

  // ── 2. 应用（临时根）：备份+校验+原子写+镜像备份 ────────────────────────────
  const c = setupCase('case-ok', { config: configRaw, preferences: `${JSON.stringify(basePrefs, null, 2)}\n` });
  const mirrorDir = path.join(tempRoot, 'mirror-backup');
  const prefsFile = path.join(c.dataHome, 'capabilities', 'preferences.json');
  const configFile = path.join(c.programRoot, 'config.json');
  const prefsRawBefore = fs.readFileSync(prefsFile, 'utf8');
  const res = applyTextProviderMigration({ programRoot: c.programRoot, mirrorBackupDir: mirrorDir, now: () => Date.parse('2026-12-20T04:00:00Z') });
  ok(res.ok === true && res.applied === true, '迁移应用成功');
  eq(res.changes.config.length, 4, '记录 4 处配置改动');
  eq(res.changes.preferences.length, 2, '记录 2 处偏好改动');
  const cfgAfter = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  eq(cfgAfter.subsystems.main.model, 'deepseek-official/deepseek-flash', '盘上 main 已是 deepseek-official');
  eq(cfgAfter.subsystems.qq.model, 'deepseek-official/deepseek-v4-pro', '盘上 qq 保留 Pro');
  eq(cfgAfter.subsystems.bili.model, 'deepseek-official/deepseek-flash', '盘上 bili 归一');
  eq(cfgAfter.subsystems.paint.model, 'deepseek-official/deepseek-flash', '盘上 paint 归一');
  eq(cfgAfter.subsystems.work, baseConfig.subsystems.work, '已规范的 work 不动');
  eq(cfgAfter.subsystems.wechat, baseConfig.subsystems.wechat, 'wechat 不动');
  eq(cfgAfter.subsystems.commands, baseConfig.subsystems.commands, 'commands 不动');
  eq(Object.keys(cfgAfter), Object.keys(baseConfig), '顶层键与顺序不变');
  const prefsAfter = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
  eq(prefsAfter.textAssignments.main.provider, 'deepseek-official', '盘上偏好 main 已归一');
  eq(prefsAfter.textAssignments.main.reasoningEffort, 'low', '盘上偏好 main 保留 reasoningEffort');
  eq(prefsAfter.textAssignments.background.title.provider, 'deepseek-official', '盘上偏好后台 title 已归一');
  eq(prefsAfter.updatedAt, basePrefs.updatedAt, '偏好其它字段（updatedAt/defaults/fallback）原样不动');
  ok(!/genzai-(main|qq|bili|work|paint|wechat)\/deepseek/.test(fs.readFileSync(configFile, 'utf8')), 'config.json 不再有旧 genzai-* 模型引用');
  ok(!/genzai-(main|qq|bili|work|paint|wechat)\/deepseek/.test(fs.readFileSync(prefsFile, 'utf8')), 'preferences.json 不再有旧 genzai-* 模型引用');
  // 备份 + 校验
  ok(fs.existsSync(res.backupManifest), '备份清单存在');
  eq(res.files.length, 2, '备份两个被改的文件');
  for (const f of res.files) {
    ok(fs.existsSync(f.backupFile), `备份文件存在：${f.kind}`);
    eq(f.backupFile.startsWith(path.join(c.dataHome, 'capabilities', 'backups')), true, '备份写在 data/capabilities/backups');
    const backupRaw = fs.readFileSync(f.backupFile, 'utf8');
    eq(backupRaw, f.kind === 'config' ? configRaw : prefsRawBefore, '备份内容与迁移前逐字一致');
  }
  ok(res.mirror && res.mirror.dir === path.resolve(mirrorDir), '镜像备份目录已写');
  eq(fs.readdirSync(mirrorDir).length, 3, '镜像备份目录有 2 个文件备份 + 1 个清单');
  const markerFile = providerMigrationPaths(c.programRoot, c.dataHome).markerFile;
  eq(JSON.parse(fs.readFileSync(markerFile, 'utf8')).status, 'applied', '标记 applied');
  // 无关文件逐字未动（角色记忆/聊天/其它）
  eq(fs.readFileSync(path.join(c.dataHome, 'characters', 'char-a', 'memory.json'), 'utf8'), '{"memo":"不要动","model":"genzai-main/deepseek-flash"}', '角色记忆文件完全没动（即使内容里有旧名）');
  eq(fs.readFileSync(path.join(c.dataHome, 'chat.jsonl'), 'utf8'), '{"role":"user","text":"genzai-qq/deepseek-flash"}\n', '聊天记录完全没动');

  // ── 3. 幂等：再次应用 no-changes，不产生新备份/不改盘 ───────────────────────
  const backupsBefore = fs.readdirSync(path.join(c.dataHome, 'capabilities', 'backups')).length;
  const cfgHash = fs.readFileSync(configFile, 'utf8');
  const res2 = applyTextProviderMigration({ programRoot: c.programRoot });
  eq(res2.skipped, 'no-changes', '第二次应用幂等跳过');
  eq(fs.readdirSync(path.join(c.dataHome, 'capabilities', 'backups')).length, backupsBefore, '幂等跳过不产生新备份');
  eq(fs.readFileSync(configFile, 'utf8'), cfgHash, '幂等跳过不改盘');

  // ── 4. 回滚：恢复原文；重复回滚幂等；可再次迁移 ─────────────────────────────
  const rolled = rollbackTextProviderMigration({ programRoot: c.programRoot, now: () => Date.parse('2026-12-20T04:10:00Z') });
  ok(rolled.ok === true && rolled.rolledBack === true, '回滚成功');
  eq(fs.readFileSync(configFile, 'utf8'), configRaw, '回滚后 config.json 与迁移前逐字一致');
  eq(fs.readFileSync(prefsFile, 'utf8'), prefsRawBefore, '回滚后 preferences.json 与迁移前逐字一致');
  eq(JSON.parse(fs.readFileSync(markerFile, 'utf8')).status, 'rolledBack', '回滚后标记 rolledBack');
  eq(rollbackTextProviderMigration({ programRoot: c.programRoot }).skipped, 'nothing-to-rollback', '重复回滚幂等跳过');
  const res3 = applyTextProviderMigration({ programRoot: c.programRoot });
  ok(res3.ok === true && res3.applied === true, '回滚后可再次迁移');

  // ── 5. 备份被篡改 → 回滚拒绝，当前配置不动 ──────────────────────────────────
  const c2 = setupCase('case-corrupt', { config: configRaw, preferences: `${JSON.stringify(basePrefs, null, 2)}\n` });
  const r2 = applyTextProviderMigration({ programRoot: c2.programRoot });
  ok(r2.applied === true, '第二临时根迁移成功');
  const tamper = r2.files.find((f) => f.kind === 'config').backupFile;
  fs.writeFileSync(tamper, fs.readFileSync(tamper, 'utf8').replace('genzai-main', 'genzai-xxxx'), 'utf8');
  const cfgC2 = fs.readFileSync(path.join(c2.programRoot, 'config.json'), 'utf8');
  const badRoll = rollbackTextProviderMigration({ programRoot: c2.programRoot });
  ok(badRoll.ok === false && badRoll.code === 'TEXT_PROVIDER_MIGRATION_BACKUP_CORRUPT', '备份被篡改 → 回滚拒绝');
  eq(fs.readFileSync(path.join(c2.programRoot, 'config.json'), 'utf8'), cfgC2, '回滚拒绝时当前配置不动');

  // ── 6. 非法 JSON / 无旧引用：安全中止/幂等 ──────────────────────────────────
  const c3 = setupCase('case-invalid', { config: '{ not json', preferences: '{}' });
  const r3 = applyTextProviderMigration({ programRoot: c3.programRoot });
  ok(r3.ok === false && r3.code === 'TEXT_PROVIDER_MIGRATION_CONFIG_INVALID', '非法 config.json 明确中止');
  eq(fs.readFileSync(path.join(c3.programRoot, 'config.json'), 'utf8'), '{ not json', '中止时不写盘');
  eq(fs.existsSync(path.join(c3.dataHome, 'capabilities', 'backups')), false, '中止时零备份目录');
  const c4 = setupCase('case-clean', { config: `${JSON.stringify({ subsystems: { main: { model: 'deepseek-official/deepseek-flash' } } }, null, 2)}\n` });
  const r4 = applyTextProviderMigration({ programRoot: c4.programRoot });
  eq(r4.skipped, 'no-changes', '没有旧引用时 no-changes');
  eq(fs.existsSync(path.join(c4.dataHome, 'capabilities', 'backups')), false, '没有旧引用不制造备份目录');
  eq(fs.existsSync(path.join(c4.dataHome, 'capabilities', 'preferences.json')), false, '没有 preferences.json 不凭空创建');

  // ── 7. CLI：默认只预演；--apply 写盘；--rollback 还原 ───────────────────────
  const c5 = setupCase('case-cli', { config: configRaw, preferences: `${JSON.stringify(basePrefs, null, 2)}\n` });
  const script = path.join(ROOT, 'scripts', 'migrate-text-providers.mjs');
  const dry = JSON.parse(execFileSync(process.execPath, [script, '--program-root', c5.programRoot], { encoding: 'utf8' }));
  eq(dry.mode, 'dry-run', 'CLI 默认 dry-run');
  eq(dry.configChanges.length, 4, 'CLI dry-run 报告 4 处配置改动');
  eq(fs.readFileSync(path.join(c5.programRoot, 'config.json'), 'utf8'), configRaw, 'CLI dry-run 不写盘');
  const appliedCli = JSON.parse(execFileSync(process.execPath, [script, '--apply', '--program-root', c5.programRoot, '--mirror-backup', mirrorDir + '-cli'], { encoding: 'utf8' }));
  eq(appliedCli.applied, true, 'CLI --apply 成功');
  eq(JSON.parse(fs.readFileSync(path.join(c5.programRoot, 'config.json'), 'utf8')).subsystems.main.model, 'deepseek-official/deepseek-flash');
  const rolledCli = JSON.parse(execFileSync(process.execPath, [script, '--rollback', '--program-root', c5.programRoot], { encoding: 'utf8' }));
  eq(rolledCli.rolledBack, true, 'CLI --rollback 成功');
  eq(fs.readFileSync(path.join(c5.programRoot, 'config.json'), 'utf8'), configRaw, 'CLI 回滚后逐字还原');

  console.log(`✅ test-text-provider-migration 通过（${checks} 项断言）`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
