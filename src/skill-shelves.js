/**
 * @file src/skill-shelves.js
 * @role 每个系统自己的常用技巧书单（只存书号）
 * @exports SKILL_SHELF_CHANNELS, skillShelvesPath, emptySkillShelves, normalizeSkillShelves,
 *          readSkillShelves, writeSkillShelves, shelfNumbers, addToShelf, removeFromShelf,
 *          moveInShelf, pruneShelves, seedShelves
 * @depends node:fs, node:path, ./skill-permissions.js
 * @note 书单不是白名单：只在提示词/工具里“优先列出”，读取权限仍由 readers 决定。
 *       存 `skills/shelves.json`：`{version,updatedAt,shelves:{main:[],qq:[],bili:[],work:[],pet:[]}}`。
 * @ai 改这个文件前：① 书单只存序号；② 删技巧时要 prune；③ 主循环/主人可改，其他系统只读。
 */
import fs from 'node:fs';
import path from 'node:path';
import { canReadSkill } from './skill-permissions.js';

export const SKILL_SHELF_CHANNELS = Object.freeze(['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'pet']);

export const SKILL_SHELF_LABELS = Object.freeze({
  main: '主循环', qq: 'QQ', wechat: '微信', bili: 'B站', work: '工作', paint: '画画', pet: '桌宠',
});

export const DEFAULT_SHELF_LIMIT = 5;

export function skillShelvesPath(skillsDir) {
  return path.join(String(skillsDir ?? ''), 'shelves.json');
}

export function emptySkillShelves(now = Date.now()) {
  return {
    version: 1,
    updatedAt: new Date(Number(now) || Date.now()).toISOString(),
    shelves: Object.fromEntries(SKILL_SHELF_CHANNELS.map((channel) => [channel, []])),
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function normalizeNoList(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const no = Math.round(Number(item) || 0);
    if (no > 0 && !out.includes(no)) out.push(no);
  }
  return out;
}

export function normalizeSkillShelves(raw) {
  const base = emptySkillShelves();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const source = raw.shelves && typeof raw.shelves === 'object' ? raw.shelves : {};
  const shelves = {};
  for (const channel of SKILL_SHELF_CHANNELS) shelves[channel] = normalizeNoList(source[channel]);
  return {
    version: 1,
    updatedAt: String(raw.updatedAt ?? '') || base.updatedAt,
    shelves,
  };
}

export function readSkillShelves(skillsDir) {
  return normalizeSkillShelves(readJson(skillShelvesPath(skillsDir), null));
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function writeSkillShelves(skillsDir, data) {
  const normalized = normalizeSkillShelves(data);
  normalized.updatedAt = new Date().toISOString();
  atomicWrite(skillShelvesPath(skillsDir), `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

export function shelfNumbers(data, channel) {
  const normalized = normalizeSkillShelves(data);
  return normalized.shelves[String(channel ?? '').trim()] ?? [];
}

/** 读入口（qq-owner/qq-private/qq-group）→ 书单通道（qq）。 */
export function shelfChannelFor(channel) {
  const value = String(channel ?? '').trim();
  if (value.startsWith('qq')) return 'qq';
  if (value.startsWith('wechat')) return 'wechat';
  if (value === 'main' || value === 'work' || value === 'bili' || value === 'paint' || value === 'pet') return value;
  return 'qq';
}

export function addToShelf(data, channel, no) {
  const normalized = normalizeSkillShelves(data);
  const ch = String(channel ?? '').trim();
  const value = Math.round(Number(no) || 0);
  if (!SKILL_SHELF_CHANNELS.includes(ch) || value <= 0) return { ok: false, code: 'SKILL_SHELF_INPUT', error: '书单或书号不合法' };
  if (!normalized.shelves[ch].includes(value)) normalized.shelves[ch].push(value);
  normalized.updatedAt = new Date().toISOString();
  return { ok: true, data: normalized };
}

export function removeFromShelf(data, channel, no) {
  const normalized = normalizeSkillShelves(data);
  const ch = String(channel ?? '').trim();
  const value = Math.round(Number(no) || 0);
  if (!SKILL_SHELF_CHANNELS.includes(ch)) return { ok: false, code: 'SKILL_SHELF_INPUT', error: '书单不合法' };
  normalized.shelves[ch] = normalized.shelves[ch].filter((item) => item !== value);
  normalized.updatedAt = new Date().toISOString();
  return { ok: true, data: normalized };
}

export function moveInShelf(data, channel, no, delta) {
  const normalized = normalizeSkillShelves(data);
  const ch = String(channel ?? '').trim();
  const value = Math.round(Number(no) || 0);
  const step = Math.sign(Number(delta) || 0);
  if (!SKILL_SHELF_CHANNELS.includes(ch) || value <= 0 || !step) return { ok: false, code: 'SKILL_SHELF_INPUT', error: '书单/书号/方向不合法' };
  const list = normalized.shelves[ch];
  const index = list.indexOf(value);
  if (index < 0) return { ok: false, code: 'SKILL_SHELF_MISSING', error: '这条不在书单里' };
  const next = Math.max(0, Math.min(list.length - 1, index + step));
  if (next !== index) {
    list.splice(index, 1);
    list.splice(next, 0, value);
    normalized.updatedAt = new Date().toISOString();
  }
  return { ok: true, data: normalized };
}

/** 书单里指向已不存在/已归档的书号要清掉。 */
export function pruneShelves(data, existingNos) {
  const normalized = normalizeSkillShelves(data);
  const existing = new Set((Array.isArray(existingNos) ? existingNos : []).map((no) => Math.round(Number(no) || 0)));
  let changed = false;
  for (const channel of SKILL_SHELF_CHANNELS) {
    const next = normalized.shelves[channel].filter((no) => existing.has(no));
    if (next.length !== normalized.shelves[channel].length) changed = true;
    normalized.shelves[channel] = next;
  }
  if (changed) normalized.updatedAt = new Date().toISOString();
  return { data: normalized, changed };
}

function readableForShelf(entry, channel) {
  if (channel === 'main' || channel === 'work') return true;
  if (channel === 'qq') {
    return canReadSkill(entry, 'qq-group') || canReadSkill(entry, 'qq-private') || canReadSkill(entry, 'qq-owner');
  }
  if (channel === 'wechat') {
    return canReadSkill(entry, 'wechat-group') || canReadSkill(entry, 'wechat-private');
  }
  return canReadSkill(entry, channel);
}

/**
 * 迁移时播种书单：每个通道按使用次数取前 N 条（只取该通道能读的）。
 * @returns {object} 新的 shelves 数据
 */
export function seedShelves(entries, { limit = DEFAULT_SHELF_LIMIT, now = Date.now() } = {}) {
  const data = emptySkillShelves(now);
  const list = Array.isArray(entries) ? entries : [];
  for (const channel of SKILL_SHELF_CHANNELS) {
    const candidates = list
      .filter((entry) => entry && readableForShelf(entry, channel))
      .sort((a, b) => (Number(b.useCount) || 0) - (Number(a.useCount) || 0) || (Number(a.no) || 0) - (Number(b.no) || 0));
    data.shelves[channel] = candidates.slice(0, Math.max(0, Number(limit) || 0)).map((entry) => Number(entry.no) || 0).filter(Boolean);
  }
  return data;
}
