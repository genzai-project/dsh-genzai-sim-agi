/**
 * @file lib/capabilities/text-provider-migration.js
 * @role P76-FIX-S1 GENZAI 侧文字模型配置迁移：把旧 `genzai-…/xxx` provider 引用改写为 `deepseek-official/xxx`（只改模型 provider 映射，不动其它字段）。
 * @exports planTextProviderMigration, applyTextProviderMigration, rollbackTextProviderMigration, providerMigrationPaths
 * @note 只碰两处文字模型字段：
 *       1) <programRoot>/config.json 的 subsystems.<id>.model（字符串且 provider 是旧别名）；
 *       2) <dataHome>/capabilities/preferences.json 的 textAssignments 里 {provider,model,...} 的 provider。
 *       不碰 DSH profile、不碰角色记忆/聊天/附件/密钥；写前备份（data/capabilities/backups + 可选镜像备份目录）并校验 sha256；原子写；幂等；可回滚。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { rewriteLegacyAssignments } from '../../../../src/capabilities/text-providers.js';

const MIGRATION_VERSION = 1;
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:.TZ]/g, '');

export function providerMigrationPaths(programRoot, dataHome) {
  const root = path.resolve(String(dataHome || path.join(String(programRoot || ''), 'data')));
  return {
    dataHome: root,
    configFile: path.join(path.resolve(String(programRoot)), 'config.json'),
    preferencesFile: path.join(root, 'capabilities', 'preferences.json'),
    backupsDir: path.join(root, 'capabilities', 'backups'),
    markerFile: path.join(root, 'capabilities', 'migrations', 'text-providers-v1.json'),
  };
}

function detectIndent(raw) {
  const m = /^[{[]\r?\n(\s+)\S/.exec(raw);
  if (!m) return 0;
  return m[1].includes('\t') ? '\t' : m[1].length;
}
function stringifyLike(value, raw) {
  const indent = detectIndent(raw);
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  let text = JSON.stringify(value, null, indent || undefined);
  if (eol === '\r\n') text = text.replace(/\n/g, '\r\n');
  return /\r?\n\s*$/.test(raw) ? `${text}${eol}` : text;
}

/** 纯函数：只算计划，不读写磁盘。返回改动字段（旧→新）与迁移后的两份对象。 */
export function planTextProviderMigration({ config = null, preferences = null } = {}) {
  const configChanges = [];
  let nextConfig = config;
  if (config && typeof config === 'object' && config.subsystems && typeof config.subsystems === 'object') {
    let changed = false;
    const subs = {};
    for (const [id, raw] of Object.entries(config.subsystems)) {
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.model === 'string' && raw.model) {
        const slash = raw.model.indexOf('/');
        const provider = slash > 0 ? raw.model.slice(0, slash).trim() : '';
        // 只改 subsystems.<id>.model 的 provider 映射；模型名 / effort / 其它字段原样保留。
        const candidate = { provider, model: slash > 0 ? raw.model.slice(slash + 1).trim() : raw.model };
        const rewritten = rewriteLegacyAssignments({ slot: candidate });
        if (rewritten.changed) {
          const next = `${rewritten.assignments.slot.provider}/${candidate.model}`;
          subs[id] = { ...raw, model: next };
          configChanges.push({ field: `subsystems.${id}.model`, from: raw.model, to: next });
          changed = true;
          continue;
        }
      }
      subs[id] = raw;
    }
    if (changed) nextConfig = { ...config, subsystems: subs };
  }
  let nextPreferences = preferences;
  let preferencesChanged = false;
  let preferencesChanges = [];
  if (preferences && typeof preferences === 'object' && preferences.textAssignments && typeof preferences.textAssignments === 'object') {
    const rewritten = rewriteLegacyAssignments(preferences.textAssignments);
    if (rewritten.changed) {
      nextPreferences = { ...preferences, textAssignments: rewritten.assignments };
      preferencesChanged = true;
      preferencesChanges = collectAssignmentProviderChanges(preferences.textAssignments, rewritten.assignments);
    }
  }
  return { configChanges, preferencesChanges, changed: configChanges.length > 0 || preferencesChanged, nextConfig, nextPreferences };
}

function collectAssignmentProviderChanges(before, after) {
  const out = [];
  for (const key of Object.keys(after || {})) {
    if (key === 'background') {
      for (const task of Object.keys(after.background || {})) {
        const a = before?.background?.[task]; const b = after.background[task];
        if (a && b && a.provider !== b.provider) out.push({ field: `textAssignments.background.${task}.provider`, from: String(a.provider), to: String(b.provider) });
      }
    } else if (before?.[key] && after[key] && before[key].provider !== after[key].provider) {
      out.push({ field: `textAssignments.${key}.provider`, from: String(before[key].provider), to: String(after[key].provider) });
    }
  }
  return out;
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
function readMarker(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

/**
 * 应用迁移：预演→备份(校验 sha256)→原子写→校验回读→写标记。幂等：没有旧 provider 引用时直接 no-changes（不写盘/不备份）。
 * @param {{programRoot:string, dataHome?:string, mirrorBackupDir?:string, now?:Function}} opts
 */
export function applyTextProviderMigration({ programRoot, dataHome = '', mirrorBackupDir = '', now = Date.now } = {}) {
  if (!programRoot) return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_ARGS', error: '缺少 programRoot' };
  try {
    const paths = providerMigrationPaths(programRoot, dataHome);
    const configRaw = readText(paths.configFile);
    const prefsRaw = readText(paths.preferencesFile);
    let config = null; let preferences = null;
    try { config = configRaw === null ? null : JSON.parse(configRaw); } catch { return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_CONFIG_INVALID', error: 'config.json 不是合法 JSON，已中止（未写任何文件）' }; }
    try { preferences = prefsRaw === null ? null : JSON.parse(prefsRaw); } catch { return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_PREFS_INVALID', error: 'preferences.json 不是合法 JSON，已中止（未写任何文件）' }; }
    const plan = planTextProviderMigration({ config, preferences });
    if (!plan.changed) return { ok: true, skipped: 'no-changes', configChanges: [], preferencesChanges: [], note: '没有旧 genzai-* provider 引用，无需迁移（幂等）' };
    const at = now();
    const suffix = `${stamp(at)}-${randomBytes(3).toString('hex')}`;
    const manifestFile = path.join(paths.backupsDir, `text-providers-${suffix}.manifest.json`);
    const files = [];
    const targets = [];
    if (plan.configChanges.length) targets.push({ kind: 'config', file: paths.configFile, raw: configRaw, nextRaw: stringifyLike(plan.nextConfig, configRaw), name: 'config.json' });
    if (plan.preferencesChanges.length) targets.push({ kind: 'preferences', file: paths.preferencesFile, raw: prefsRaw, nextRaw: stringifyLike(plan.nextPreferences, prefsRaw), name: 'preferences.json' });
    // 1) 备份 + 校验
    fs.mkdirSync(paths.backupsDir, { recursive: true });
    for (const t of targets) {
      const backupFile = path.join(paths.backupsDir, `text-providers-${suffix}-${t.name}.before.bak`);
      fs.writeFileSync(backupFile, t.raw, { encoding: 'utf8', mode: 0o600 });
      const copied = fs.readFileSync(backupFile, 'utf8');
      if (sha256(copied) !== sha256(t.raw)) return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_BACKUP_FAILED', error: '备份校验不一致，已中止（未写新配置）' };
      files.push({ kind: t.kind, file: t.file, backupFile, sha256Before: sha256(t.raw), sha256After: sha256(t.nextRaw) });
    }
    const manifest = {
      schemaVersion: 1, migrationVersion: MIGRATION_VERSION, createdAt: new Date(at).toISOString(), programRoot: path.resolve(String(programRoot)),
      dataHome: paths.dataHome, files, configChanges: plan.configChanges, preferencesChanges: plan.preferencesChanges,
    };
    writeAtomic(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    // 2) 原子写 + 回读校验
    for (let i = 0; i < targets.length; i += 1) {
      const t = targets[i];
      writeAtomic(t.file, t.nextRaw);
      const after = fs.readFileSync(t.file, 'utf8');
      if (sha256(after) !== files[i].sha256After) return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_VERIFY_FAILED', error: `${t.name} 写入后校验不一致；备份在 data/capabilities/backups，可用 --rollback 回滚` };
      const parsed = JSON.parse(after);
      const check = planTextProviderMigration({ config: t.kind === 'config' ? parsed : null, preferences: t.kind === 'preferences' ? parsed : null });
      if (check.changed) return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_VERIFY_FAILED', error: `${t.name} 写入后仍有旧 provider 引用；可用 --rollback 回滚` };
    }
    // 3) 可选镜像备份（给 _work/P76/fix/s1/backup 留档）
    let mirror = null;
    if (mirrorBackupDir) {
      try {
        fs.mkdirSync(mirrorBackupDir, { recursive: true });
        for (const f of files) fs.copyFileSync(f.backupFile, path.join(mirrorBackupDir, path.basename(f.backupFile)));
        fs.copyFileSync(manifestFile, path.join(mirrorBackupDir, path.basename(manifestFile)));
        mirror = { dir: path.resolve(String(mirrorBackupDir)), files: [...files.map((f) => path.basename(f.backupFile)), path.basename(manifestFile)] };
      } catch { mirror = null; }
    }
    const marker = {
      schemaVersion: 1, migrationVersion: MIGRATION_VERSION, status: 'applied', migratedAt: new Date(at).toISOString(),
      backupManifest: manifestFile, files: files.map((f) => ({ kind: f.kind, file: f.file, backupFile: f.backupFile, sha256Before: f.sha256Before, sha256After: f.sha256After })),
      configChanges: plan.configChanges, preferencesChanges: plan.preferencesChanges, mirror,
    };
    writeAtomic(paths.markerFile, `${JSON.stringify(marker, null, 2)}\n`);
    return { ok: true, applied: true, changes: { config: plan.configChanges, preferences: plan.preferencesChanges }, marker, backupManifest: manifestFile, files: files.map((f) => ({ kind: f.kind, backupFile: f.backupFile, sha256Before: f.sha256Before })), mirror };
  } catch (error) {
    return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_FAILED', error: `迁移失败（已中止）：${String(error?.code || error?.name || 'error')}` };
  }
}

/** 回滚：按标记把备份原文原子写回（先校验 sha256）；只回滚 GENZAI 侧这两类文字模型文件。 */
export function rollbackTextProviderMigration({ programRoot, dataHome = '', now = Date.now } = {}) {
  if (!programRoot) return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_ARGS', error: '缺少 programRoot' };
  try {
    const paths = providerMigrationPaths(programRoot, dataHome);
    const marker = readMarker(paths.markerFile);
    if (!marker || marker.status !== 'applied') return { ok: true, skipped: 'nothing-to-rollback' };
    const manifest = readMarker(marker.backupManifest);
    if (!manifest || !Array.isArray(manifest.files)) return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_BACKUP_MISSING', error: '找不到迁移备份清单，未改动当前配置' };
    // 先整体校验备份，再写
    const restores = [];
    for (const f of manifest.files) {
      const raw = readText(f.backupFile);
      if (raw === null) return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_BACKUP_MISSING', error: `迁移前备份文件缺失：${path.basename(f.backupFile)}，未改动当前配置` };
      if (sha256(raw) !== f.sha256Before) return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_BACKUP_CORRUPT', error: `迁移前备份校验不一致：${path.basename(f.backupFile)}，未改动当前配置` };
      restores.push({ file: f.file, raw });
    }
    const current = manifest.files.map((f) => ({ file: f.file, raw: readText(f.file) }));
    for (const r of restores) writeAtomic(r.file, r.raw);
    const rolled = { ...marker, status: 'rolledBack', rolledBackAt: new Date(now()).toISOString(), beforeRollbackSha256: current.map((c) => ({ file: c.file, sha256: c.raw === null ? '' : sha256(c.raw) })) };
    writeAtomic(paths.markerFile, `${JSON.stringify(rolled, null, 2)}\n`);
    return { ok: true, rolledBack: true, restored: restores.map((r) => r.file), marker: rolled };
  } catch (error) {
    return { ok: false, code: 'TEXT_PROVIDER_MIGRATION_ROLLBACK_FAILED', error: `回滚失败：${String(error?.code || error?.name || 'error')}` };
  }
}
