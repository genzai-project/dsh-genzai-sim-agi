/**
 * @file src/skill-app.js
 * @role 小程序预留：技巧目录下的 app/manifest.json 读取与校验（**当前版本不执行**）
 * @exports SKILL_APP_MANIFEST_VERSION, SKILL_APP_MANIFEST_FILE, skillAppManifestPath,
 *          normalizeSkillAppManifest, readSkillAppManifest
 * @depends node:fs, node:path
 * @note 只做声明：title/entry/version/note；entry 必须是技巧目录内相对路径，禁止绝对路径/`..`。
 *       以后接“鼠标”技能或工作子系统兼容时，再由执行侧加载；现在任何入口都不应 require/执行它。
 * @ai 改这个文件前：① 不要在这里执行/加载任何 app 文件；② 校验失败返回 null，不抛；
 *     ③ 不把 manifest 正文写进日志/提示词。
 */
import fs from 'node:fs';
import path from 'node:path';

export const SKILL_APP_MANIFEST_VERSION = 1;
export const SKILL_APP_MANIFEST_FILE = 'app/manifest.json';

export function skillAppManifestPath(characterDir, skillId) {
  return path.join(String(characterDir ?? ''), 'skills', String(skillId ?? ''), 'app', 'manifest.json');
}

function text(value, max) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

export function normalizeSkillAppManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = text(raw.entry, 200);
  if (!entry || entry.includes('..') || path.isAbsolute(entry)) return null;
  return {
    version: SKILL_APP_MANIFEST_VERSION,
    title: text(raw.title, 60),
    entry,
    appVersion: text(raw.version, 20),
    note: text(raw.note, 200),
  };
}

export function readSkillAppManifest(characterDir, skillId) {
  try {
    const raw = JSON.parse(fs.readFileSync(skillAppManifestPath(characterDir, skillId), 'utf8'));
    return normalizeSkillAppManifest(raw);
  } catch {
    return null;
  }
}
