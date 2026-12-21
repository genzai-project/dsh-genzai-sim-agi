// 用户角色卡模板：把当前角色的六维信息存成一份可复用模板。
//
// 为什么单独一个文件（2026-11-13）：
// - 「填模板」原来只有内置鲸鲸模板，用户没法把自己调好的卡留给新角色；
// - 模板只应是「六维文字 + 自定义项定义 + 隐藏项」，不能把记忆/存档/旧人格一起复制；
// - 放在 GENZAI 数据目录的 character-template.json，换角色不丢。
import fs from 'node:fs';
import path from 'node:path';

export const TEMPLATE_VERSION = 1;

function safeString(value, max = 4000) {
  return String(value ?? '').replace(/\u0000/g, '').slice(0, max);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 归一化模板文件；坏文件按「没有模板」处理，不抛。 */
export function normalizeUserTemplate(raw) {
  if (!isPlainObject(raw)) return null;
  const values = {};
  if (isPlainObject(raw.values)) {
    for (const [key, value] of Object.entries(raw.values)) {
      if (!/^[A-Za-z0-9_.-]{1,160}$/.test(key)) continue;
      const text = safeString(value, 8000);
      if (text) values[key] = text;
    }
  }
  const customFields = {};
  if (isPlainObject(raw.customFields)) {
    for (const [key, list] of Object.entries(raw.customFields)) {
      if (!/^[A-Za-z0-9_-]{1,40}\.[A-Za-z0-9_-]{1,40}$/.test(key) || !Array.isArray(list)) continue;
      customFields[key] = list
        .filter((item) => isPlainObject(item) && item.id && item.label)
        .slice(0, 40)
        .map((item) => ({
          id: safeString(item.id, 40),
          label: safeString(item.label, 40),
          multiline: item.multiline === true,
          visibility: item.visibility === 'private' ? 'private' : 'public',
        }));
    }
  }
  const removedFields = Array.isArray(raw.removedFields)
    ? raw.removedFields.filter((item) => typeof item === 'string' && /^[A-Za-z0-9_.-]{1,160}$/.test(item)).slice(0, 500)
    : [];
  return {
    version: TEMPLATE_VERSION,
    name: safeString(raw.name, 40) || '未命名模板',
    characterId: safeString(raw.characterId, 80),
    savedAt: safeString(raw.savedAt, 40) || new Date().toISOString(),
    values,
    customFields,
    removedFields,
  };
}

/** 读用户模板；不存在/损坏返回 null。 */
export function readUserTemplate(file) {
  try {
    return normalizeUserTemplate(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

/** 写入用户模板（原子写 + 0600）；返回归一化后的模板。 */
export function writeUserTemplate(file, template) {
  const normalized = normalizeUserTemplate(template);
  if (!normalized) throw new Error('模板内容不是对象');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
  return normalized;
}

/** 给界面/接口看的摘要（不返回完整值）。 */
export function templateSummary(template) {
  if (!template) return { exists: false, name: '', savedAt: '', characterId: '', filled: 0 };
  return {
    exists: true,
    name: template.name,
    savedAt: template.savedAt,
    characterId: template.characterId,
    filled: Object.keys(template.values ?? {}).length,
    customFields: Object.values(template.customFields ?? {}).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0),
    removedFields: Array.isArray(template.removedFields) ? template.removedFields.length : 0,
  };
}
