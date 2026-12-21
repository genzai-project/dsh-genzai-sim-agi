/**
 * @file plugins/dsh-genzai-sim-agi/lib/role-runtime/life-store.js
 * @role 生命状态持久化读写（宿主侧）：<charDir>/subsystems/life.json；读经 R6 normalizeLife 容错，
 *       写前备份到 <charDir>/backups/life/ + 原子写 + 子系统审计。唯一写服务见 life-service.js。
 * @exports lifePathOf, lifeBackupDirOf, readLifeFile, backupLifeFile, writeLifeFile
 * @depends node:fs/path, src/role-runtime/life.js, src/subsystems/state.js(appendSubsystemAudit)
 * @note 桥接/其它进程只读（import readLifeFile）或经 state.lifeIntent 请求宿主写；不得直接写 life.json。
 * @ai 写前必须备份（含损坏文件）；写用同目录临时文件 + rename；不删正文/不删旧备份以外的任何东西。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeLife, LIFE_FILE_REL, birthLife } from '../../../../src/role-runtime/life.js';
import { appendSubsystemAudit } from '../../../../src/subsystems/state.js';

export function lifePathOf(charDir) {
  return path.join(String(charDir || ''), ...LIFE_FILE_REL.split('/'));
}

export function lifeBackupDirOf(charDir) {
  return path.join(String(charDir || ''), 'backups', 'life');
}

/**
 * 只读生命状态：缺失/损坏一律按 R6 保守语义 → awake（不抛错、不写盘）。
 * @returns {{ok:boolean, life:object, exists:boolean, corrupt:boolean}}
 */
export function readLifeFile(charDir, { now = 0, timeZone = '' } = {}) {
  const file = lifePathOf(charDir);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { ok: true, life: normalizeLife(null, { now, timeZone }), exists: false, corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    return { ok: true, life: normalizeLife(parsed, { now, timeZone }), exists: true, corrupt: false };
  } catch {
    // 损坏文件保留原样（写前备份会把它复制到 backups/life/），读按 awake。
    return { ok: true, life: normalizeLife(null, { now, timeZone }), exists: true, corrupt: true };
  }
}

function stampOf(now) {
  const d = new Date(Number(now) || Date.now());
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}

/** 写前备份当前 life.json（存在才备份，损坏原文件也原样复制）；保留最近 20 份。 */
export function backupLifeFile(charDir, { now = Date.now() } = {}) {
  const file = lifePathOf(charDir);
  if (!fs.existsSync(file)) return '';
  try {
    const dir = lifeBackupDirOf(charDir);
    fs.mkdirSync(dir, { recursive: true });
    let dest = path.join(dir, `${stampOf(now)}-life.json`);
    let n = 1;
    while (fs.existsSync(dest)) { dest = path.join(dir, `${stampOf(now)}-${n}-life.json`); n += 1; }
    fs.copyFileSync(file, dest);
    try {
      const old = fs.readdirSync(dir).filter((name) => name.endsWith('-life.json')).sort();
      for (const name of old.slice(0, Math.max(0, old.length - 20))) {
        try { fs.unlinkSync(path.join(dir, name)); } catch {}
      }
    } catch {}
    return dest;
  } catch {
    return '';
  }
}

/**
 * 写入生命状态：先备份旧文件（存在时）→ 临时文件 + rename 原子替换 → 审计（只记动作/状态/计数，不记令牌）。
 * @throws 写失败（调用方转结构化错误；不会出现半截 life.json）
 */
export function writeLifeFile(charDir, life, { now = Date.now(), backup = true, audit = null } = {}) {
  const file = lifePathOf(charDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const backupPath = backup ? backupLifeFile(charDir, { now }) : '';
  const text = `${JSON.stringify(life, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
  if (audit && typeof audit === 'object') {
    try {
      appendSubsystemAudit(charDir, {
        at: new Date(Number(now) || Date.now()).toISOString(),
        action: String(audit.action || 'life-write'),
        by: String(audit.by || 'system'),
        state: life.state,
        alarmCount: Array.isArray(life.alarms) ? life.alarms.filter((a) => a.status === 'pending' && a.enabled !== false).length : 0,
        ...(audit.extra && typeof audit.extra === 'object' ? audit.extra : {}),
      });
    } catch {}
  }
  return { ok: true, path: file, backup: backupPath };
}

/**
 * P74-R9：旧 mainEnergyMode 状态一次性安全迁移（不删旧字段/旧审计）。
 *  - 已有 life.json → 绝不覆盖（skip）。
 *  - 无 life.json 且旧 state 有 mainEnergyMode/mainEnergySince 等旧字段 → 先备份原 state.json 到
 *    <char>/backups/life/legacy-state-*.json（原样），再写 life.json 初始为 **awake**（旧 sleep 不隐式带入新睡），
 *    state 记 lifeLegacyMigrated{at,from,backup}（旧字段保留不动），审计 life-migrate-legacy（只记旧 mode）。
 *  - dryRun 只读预览、不写任何文件；重复调用（life 已在/已迁移标记）幂等不重写；写失败不丢旧数据。
 */
export function migrateLegacyLife({ characterDir = '', characterId = '', now = Date.now(), dryRun = true } = {}) {
  const dir = String(characterDir || '').trim();
  if (!dir) return { ok: false, action: 'error', code: 'LEGACY_NO_CHARACTER' };
  const file = lifePathOf(dir);
  const existingLife = fs.existsSync(file);
  if (existingLife) return { ok: true, action: 'skip', reason: 'life-exists' };
  const stateFile = path.join(dir, 'subsystems', 'state.json');
  let state = null;
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { state = null; }
  if (!state || typeof state !== 'object') return { ok: true, action: 'skip', reason: 'no-legacy-state' };
  // state.json 形状：{version, items:{[characterId]:{...}}} 或单角色平铺字段；两种都只读字段。
  let record = null;
  let recordId = String(characterId || '');
  if (state.items && typeof state.items === 'object') {
    if (recordId && state.items[recordId] && typeof state.items[recordId] === 'object') record = state.items[recordId];
    else if (!recordId) { const keys = Object.keys(state.items); if (keys.length === 1) { recordId = keys[0]; record = state.items[keys[0]]; } }
  }
  if (!record && (state.mainEnergyMode !== undefined || state.mainEnergySince !== undefined)) record = state;
  if (!record || typeof record !== 'object') return { ok: true, action: 'skip', reason: 'no-legacy-state' };
  const hasLegacy = record.mainEnergyMode !== undefined || record.mainEnergySince !== undefined || record.mainEnergyUntil !== undefined || record.mainEnergySetAt !== undefined;
  if (!hasLegacy) return { ok: true, action: 'skip', reason: 'no-legacy-fields' };
  const oldMode = String(record.mainEnergyMode ?? '') || 'awake';
  if (record.lifeLegacyMigrated && Number(record.lifeLegacyMigrated.at) > 0) {
    return { ok: true, action: 'skip', reason: 'already-migrated', oldMode };
  }
  if (dryRun) return { ok: true, action: 'would-migrate', oldMode, wouldBackupState: true, wouldInitLife: 'awake' };
  // 1) 备份旧 state.json 原文（失败则不写 life，绝不丢旧数据）
  let backup = '';
  try {
    const bdir = lifeBackupDirOf(dir);
    fs.mkdirSync(bdir, { recursive: true });
    backup = path.join(bdir, `legacy-state-${stampOf(now)}.json`);
    fs.copyFileSync(stateFile, backup);
  } catch {
    return { ok: false, action: 'error', code: 'LEGACY_BACKUP_FAILED', error: '旧 state 备份失败：未迁移、未改 life.json' };
  }
  // 2) 写 life.json 初始 awake（写前无旧 life，写后不可被覆盖）
  try {
    const life = birthLife({ now: Math.round(Number(now) || Date.now()), characterId: recordId || String(characterId || '') });
    writeLifeFile(dir, life, { now, backup: true, audit: { action: 'life-migrate-legacy', by: 'system', extra: { oldMode, to: 'awake' } } });
  } catch {
    return { ok: false, action: 'error', code: 'LEGACY_LIFE_WRITE_FAILED', error: '写 life.json 失败：旧 state 仍在（已备份），未改动旧字段' };
  }
  // 3) 标记已迁移由 life-service.migrateLegacy 经 patchSubsystemState 写入（保留旧字段/原子锁）；这里只写 life。
  return { ok: true, action: 'migrated', oldMode, backup: true, state: 'awake' };
}

/** 迁移后写 state 标记（由 life-service 用 patchSubsystemState 调用，保留旧字段）。 */
export function markLegacyLifeMigrated({ at = 0, oldMode = 'awake' } = {}) {
  return { lifeLegacyMigrated: { at: Math.round(Number(at) || Date.now()), from: String(oldMode || 'awake'), backup: 'backups/life' } };
}
