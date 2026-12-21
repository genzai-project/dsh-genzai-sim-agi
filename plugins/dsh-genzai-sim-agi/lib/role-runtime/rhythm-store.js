/**
 * @file plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-store.js
 * @role 宿主节律状态持久化（P74-R11）：<charDir>/subsystems/rhythm.json 的读取/原子写/损坏原文备份。
 * @exports rhythmPathOf, rhythmBackupDirOf, readRhythmFile, writeRhythmFile, backupCorruptRhythm
 * @depends node:fs/path, src/role-runtime/rhythm.js（纯 normalizeRhythm）
 * @note 文件只含时间戳/计数/角色 id，不含正文/令牌/路径。
 *       读缺失/损坏一律回安全默认（startedAt=now，首拍排满一个间隔）；写用同目录临时文件 + rename。
 *       普通写不重备份（状态轻，仅时间/计数）；覆盖损坏文件前由服务调用 backupCorruptRhythm 留一份原文。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeRhythm, RHYTHM_SCHEMA_VERSION } from '../../../../src/role-runtime/rhythm.js';

export function rhythmPathOf(charDir) {
  return path.join(String(charDir || ''), 'subsystems', 'rhythm.json');
}

export function rhythmBackupDirOf(charDir) {
  return path.join(String(charDir || ''), 'backups', 'rhythm');
}

/**
 * 只读节律状态：缺失/损坏 → normalizeRhythm(null,{now})（startedAt=now 保守排新一轮），不抛错、不写盘。
 * @returns {{ok:boolean, state:object, exists:boolean, corrupt:boolean, path:string}}
 */
export function readRhythmFile(charDir, { now = 0 } = {}) {
  const file = rhythmPathOf(charDir);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { ok: true, state: normalizeRhythm(null, { now }), exists: false, corrupt: false, path: file };
  }
  try {
    const parsed = JSON.parse(raw);
    return { ok: true, state: normalizeRhythm(parsed, { now }), exists: true, corrupt: false, path: file };
  } catch {
    return { ok: true, state: normalizeRhythm(null, { now }), exists: true, corrupt: true, path: file };
  }
}

/** 原子写节律状态：同目录临时文件 + rename；只落 normalizeRhythm 后的公开字段。 */
export function writeRhythmFile(charDir, state, { now = 0 } = {}) {
  const file = rhythmPathOf(charDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeRhythm(state, { now });
  const text = `${JSON.stringify({ version: RHYTHM_SCHEMA_VERSION, ...normalized }, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
  return { ok: true, path: file };
}

function stampOf(now) {
  const d = new Date(Number(now) || Date.now());
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}

/** 覆盖损坏的 rhythm.json 之前留一份原文（<char>/backups/rhythm/corrupt-*.json，保留最近 5 份）；返回备份路径或 ''。 */
export function backupCorruptRhythm(charDir, { now = Date.now() } = {}) {
  const file = rhythmPathOf(charDir);
  if (!fs.existsSync(file)) return '';
  try {
    const dir = rhythmBackupDirOf(charDir);
    fs.mkdirSync(dir, { recursive: true });
    let dest = path.join(dir, `corrupt-${stampOf(now)}.json`);
    let n = 1;
    while (fs.existsSync(dest)) { dest = path.join(dir, `corrupt-${stampOf(now)}-${n}.json`); n += 1; }
    fs.copyFileSync(file, dest);
    try {
      const old = fs.readdirSync(dir).filter((name) => name.startsWith('corrupt-') && name.endsWith('.json')).sort();
      for (const name of old.slice(0, Math.max(0, old.length - 5))) {
        try { fs.unlinkSync(path.join(dir, name)); } catch {}
      }
    } catch {}
    return dest;
  } catch {
    return '';
  }
}
