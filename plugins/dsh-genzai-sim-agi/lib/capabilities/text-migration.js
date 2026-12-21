/**
 * @file lib/capabilities/text-migration.js
 * @role P76-S3 旧文字配置 → DSH 文字分配的受控迁移：先备份、幂等、可回滚；不改旧配置/旧数据文件。
 * @exports planTextAssignments, applyTextMigration, rollbackTextMigration, migrationPaths
 * @note 只在主人维护窗口显式调用；插件启动不会自动迁移，测试只用临时 dataHome/legacy 文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { validatePreferencesDoc, defaultPreferences } from '../../../../src/capabilities/budget.js';
import { createCapabilityStore } from './store.js';
import { QWEN4_PROVIDER, QWEN4_MODEL, normalizeAssignments } from './text-dsh.js';

const MIGRATION_VERSION = 1;
function iso(ms) { return new Date(ms).toISOString(); }
function sha256(text) { return createHash('sha256').update(String(text)).digest('hex'); }
function stamp(ms) { return new Date(ms).toISOString().replace(/[-:.TZ]/g, ''); }

export function migrationPaths(dataHome) {
  const root = path.join(path.resolve(String(dataHome)), 'capabilities');
  return { root, marker: path.join(root, 'migrations', 'text-v1.json'), backups: path.join(root, 'backups'), preferences: path.join(root, 'preferences.json') };
}

/**
 * 纯计划：保留已有分配（含主人显式 "default"），只补缺失项。
 * - main/work → 本地 Qwen4（DSH 目录存在时）；
 * - background.title/card/cardExtract/persona: 旧值非空（本地/旧模型）→ Qwen4，旧值空（云端默认）保持跟随 DSH；
 * - background.petChat: 旧值非空 → Qwen4；旧值空 → 不写（保持原来云端默认语义，但运行时 system 来源不允许自动付费云）；
 * - background.consolidation: 旧实现总是走本地，迁移为 Qwen4；
 * - 其他角色不写，保持原样。
 */
export function planTextAssignments({ legacyConfig = {}, currentPreferences = {}, catalog = null } = {}) {
  const legacy = legacyConfig && typeof legacyConfig === 'object' ? legacyConfig : {};
  const legacyText = legacy.localText && typeof legacy.localText === 'object' ? legacy.localText : {};
  const oldTasks = legacyText.tasks && typeof legacyText.tasks === 'object' ? legacyText.tasks : {};
  const current = currentPreferences && typeof currentPreferences === 'object' ? currentPreferences : {};
  const rawCurrent = current.textAssignments && typeof current.textAssignments === 'object' && !Array.isArray(current.textAssignments) ? current.textAssignments : {};
  // 保留主人显式写的 "default"（不能用 normalizeAssignments 清掉，否则迁移会把已选择“跟随 DSH 默认”的槽位重新回填 Qwen4）。
  const next = {};
  for (const [k, v] of Object.entries(rawCurrent)) {
    if (k === 'background') continue;
    if (v === 'default') next[k] = 'default';
    else if (v && typeof v === 'object' && v.provider && v.model) {
      const clean = normalizeAssignments({ [k]: v });
      if (clean[k]) next[k] = clean[k];
    }
  }
  const rawBg = rawCurrent.background && typeof rawCurrent.background === 'object' && !Array.isArray(rawCurrent.background) ? rawCurrent.background : {};
  const existingBg = normalizeAssignments({ background: rawBg }).background || {};
  const currentBg = current.textAssignments?.background && typeof current.textAssignments.background === 'object' ? current.textAssignments.background : {};
  const added = [];
  const warnings = [];
  const catModels = Array.isArray(catalog?.models) ? catalog.models : null;
  const hasQwen = catalog === null || !catModels ? true : catModels.some((m) => m.provider === QWEN4_PROVIDER && m.id === QWEN4_MODEL);
  const target = Object.freeze({ provider: QWEN4_PROVIDER, model: QWEN4_MODEL });
  if (!hasQwen) warnings.push('DSH 当前目录没有 Qwen4；main/work 与旧本地后台任务暂不写 Qwen4 分配，保持跟随 DSH 默认');
  const had = (raw) => raw && typeof raw === 'object' && raw.provider && raw.model;
  const explicit = (raw) => raw !== undefined;
  if (hasQwen) {
    for (const role of ['main', 'work']) {
      if (!explicit(rawCurrent[role])) { next[role] = { ...target }; added.push(`textAssignments.${role}`); }
    }
    next.background = next.background && typeof next.background === 'object' ? next.background : {};
    if (Object.keys(existingBg).length) next.background = { ...existingBg };
    const oldMap = [['title', 'memoryTitle'], ['card', 'characterCard'], ['cardExtract', 'cardExtract'], ['persona', 'personaSplit']];
    for (const [key, oldKey] of oldMap) {
      const old = String(oldTasks[oldKey] ?? '').trim();
      if (old && !explicit(currentBg[key])) {
        next.background[key] = { ...target }; added.push(`textAssignments.background.${key}`);
      }
    }
    if (!explicit(currentBg.petChat)) {
      const oldPet = String(oldTasks.petChat ?? '').trim();
      if (oldPet) { next.background.petChat = { ...target }; added.push('textAssignments.background.petChat'); }
    }
    if (!explicit(currentBg.consolidation)) {
      next.background.consolidation = { ...target }; added.push('textAssignments.background.consolidation');
    }
    if (!Object.keys(next.background).length) delete next.background;
  }
  return { textAssignments: next, added, warnings };
}

function readJsonSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return { exists: true, raw, value: JSON.parse(raw) };
  } catch { return { exists: false, raw: '', value: null }; }
}

/**
 * 应用迁移：备份旧配置与迁移前 preferences → 原子写 preferences → 写迁移标记。
 * 幂等：同一迁移已 applied 时直接跳过，不再写盘/不再产生备份。
 */
export function applyTextMigration({ dataHome, legacyConfigPath = '', now = Date.now, catalog = null } = {}) {
  if (!dataHome) return { ok: false, code: 'TEXT_MIGRATION_ARGS', error: '缺少 dataHome（迁移只接受显式数据根）' };
  const at = now();
  const paths = migrationPaths(dataHome);
  const store = createCapabilityStore({ dataHome, now });
  try {
    const markerBefore = readJsonSafe(paths.marker).value;
    if (markerBefore && markerBefore.status === 'applied' && markerBefore.migrationVersion === MIGRATION_VERSION) {
      return { ok: true, skipped: 'already-migrated', marker: markerBefore };
    }
    const legacyRead = legacyConfigPath ? readJsonSafe(legacyConfigPath) : { exists: false, raw: '', value: null };
    const legacyConfig = legacyRead.value && typeof legacyRead.value === 'object' ? legacyRead.value : {};
    const prefRead = store.readPreferences();
    const beforePrefs = prefRead.preferences || defaultPreferences('');
    const plan = planTextAssignments({ legacyConfig, currentPreferences: beforePrefs, catalog });
    const afterAt = iso(at);
    const nextPrefs = {
      ...beforePrefs, schemaVersion: 1, updatedAt: afterAt, updatedBy: 'owner',
      defaults: beforePrefs.defaults || {}, fallback: beforePrefs.fallback || {},
      textAssignments: plan.textAssignments,
    };
    const check = validatePreferencesDoc(nextPrefs);
    if (!check.ok) {
      return { ok: false, code: 'TEXT_MIGRATION_INVALID', error: `迁移后的偏好不合法：${check.errors[0].path} ${check.errors[0].message}` };
    }
    if (!plan.added.length && prefRead.exists) {
      return { ok: true, skipped: 'no-changes', textAssignments: plan.textAssignments, warnings: plan.warnings };
    }
    // 1) 备份（校验 sha256 后才允许写 preferences）
    fs.mkdirSync(paths.backups, { recursive: true });
    const suffix = `${stamp(at)}.${randomBytes(3).toString('hex')}`;
    const legacyBackup = path.join(paths.backups, `text-migration-${suffix}.legacy.json`);
    const prefsBackup = path.join(paths.backups, `text-migration-${suffix}.preferences.before.json`);
    const manifestFile = path.join(paths.backups, `text-migration-${suffix}.manifest.json`);
    const backupInfo = { legacyConfigPath: legacyConfigPath || '', legacyExisted: legacyRead.exists === true, legacyBackup: '', legacySha256: '', preferencesBackup: '', preferencesExisted: prefRead.exists === true, beforeSha256: '' };
    if (legacyRead.exists) {
      fs.writeFileSync(legacyBackup, legacyRead.raw, { encoding: 'utf8', mode: 0o600 });
      const copied = fs.readFileSync(legacyBackup, 'utf8');
      if (sha256(copied) !== sha256(legacyRead.raw)) return { ok: false, code: 'TEXT_MIGRATION_BACKUP_FAILED', error: '旧配置备份校验不一致，已中止（未写新偏好）' };
      backupInfo.legacyBackup = legacyBackup; backupInfo.legacySha256 = sha256(legacyRead.raw);
    }
    if (prefRead.exists) {
      try {
        const raw = fs.readFileSync(paths.preferences, 'utf8');
        fs.writeFileSync(prefsBackup, raw, { encoding: 'utf8', mode: 0o600 });
        if (sha256(fs.readFileSync(prefsBackup, 'utf8')) !== sha256(raw)) return { ok: false, code: 'TEXT_MIGRATION_BACKUP_FAILED', error: '迁移前偏好备份校验不一致，已中止' };
        backupInfo.preferencesBackup = prefsBackup; backupInfo.beforeSha256 = sha256(raw);
      } catch {
        return { ok: false, code: 'TEXT_MIGRATION_BACKUP_FAILED', error: '迁移前偏好备份失败，已中止（未写新偏好）' };
      }
    }
    const manifest = {
      schemaVersion: 1, migrationVersion: MIGRATION_VERSION, createdAt: afterAt, ...backupInfo,
      afterAssignments: plan.textAssignments,
    };
    store.writeJsonAtomic(manifestFile, manifest);
    // 2) 写 new preferences（store 内部再做一个 prev.bak）→ 3) 成功标记
    store.writePreferences(nextPrefs);
    const marker = {
      schemaVersion: 1, migrationVersion: MIGRATION_VERSION, status: 'applied', migratedAt: afterAt,
      backupManifest: manifestFile, legacyConfigPath: legacyConfigPath || '',
      added: plan.added.slice(), warnings: plan.warnings.slice(),
    };
    store.writeJsonAtomic(paths.marker, marker);
    return { ok: true, applied: true, marker, backup: manifest, preferences: nextPrefs, added: plan.added, warnings: plan.warnings };
  } catch (error) {
    return { ok: false, code: 'TEXT_MIGRATION_FAILED', error: `迁移失败（已中止）：${String(error?.code || error?.name || 'error')}` };
  }
}

/** 回滚：只恢复 capabilities/preferences.json 到迁移前备份（原本不存在则移除新文件），旧配置从未被改动。 */
export function rollbackTextMigration({ dataHome, now = Date.now } = {}) {
  if (!dataHome) return { ok: false, code: 'TEXT_MIGRATION_ARGS', error: '缺少 dataHome' };
  const paths = migrationPaths(dataHome);
  const store = createCapabilityStore({ dataHome, now });
  try {
    const markerRead = readJsonSafe(paths.marker);
    const marker = markerRead.value;
    if (!marker || marker.status !== 'applied') return { ok: true, skipped: 'nothing-to-rollback' };
    const manifest = readJsonSafe(marker.backupManifest).value;
    if (!manifest) return { ok: false, code: 'TEXT_MIGRATION_BACKUP_MISSING', error: '找不到迁移备份清单，未改动当前偏好' };
    const at = iso(now());
    if (manifest.preferencesExisted === true) {
      if (!manifest.preferencesBackup || !fs.existsSync(manifest.preferencesBackup)) return { ok: false, code: 'TEXT_MIGRATION_BACKUP_MISSING', error: '迁移前偏好备份文件缺失，未改动当前偏好' };
      const raw = fs.readFileSync(manifest.preferencesBackup, 'utf8');
      if (manifest.beforeSha256 && sha256(raw) !== manifest.beforeSha256) return { ok: false, code: 'TEXT_MIGRATION_BACKUP_CORRUPT', error: '迁移前偏好备份校验不一致，未改动当前偏好' };
      store.backupFile(paths.preferences, 'pre-rollback');
      store.writeTextAtomic(paths.preferences, raw);
    } else if (fs.existsSync(paths.preferences)) {
      store.backupFile(paths.preferences, 'pre-rollback');
      fs.rmSync(paths.preferences, { force: true });
    }
    const rolled = { ...marker, status: 'rolledBack', rolledBackAt: at };
    store.writeJsonAtomic(paths.marker, rolled);
    return { ok: true, rolledBack: true, restoredPreferences: manifest.preferencesExisted === true, marker: rolled };
  } catch (error) {
    return { ok: false, code: 'TEXT_MIGRATION_ROLLBACK_FAILED', error: `回滚失败：${String(error?.code || error?.name || 'error')}` };
  }
}
