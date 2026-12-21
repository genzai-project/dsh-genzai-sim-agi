/**
 * @file src/character-card-store.js
 * @role 角色卡的文件读写：character-card.json ↔ persona.md（生成快照）
 * @exports characterCardPaths, readCharacterCard, readCharacterCardText, writeCharacterCard, cardFilled,
 *          ensureLegacyPersonaBackup, characterCardExists
 * @depends node:fs, node:path, character-card.js
 * @note `character-card.json` 是唯一真相；`persona.md` 是给旧读法（B站调度器、旧桥接路径）的
 *       公开字段快照，默认只渲染 public，避免把私密字段带进群聊/B站。
 *       `customFields` / `removedFields` 与 values 一起写在 JSON 里，写 persona.md 时自动生效。
 *       写卡前必须先把原 `persona.md` 备份到 `persona.legacy.md`（只备份一次）。
 * @ai 改这个文件前：① 不要在 bridge 里再拼 persona 路径；② 读卡时 JSON 损坏要回退 persona.md，
 *     不能把用户卡清空；③ 写卡用原子写，先 JSON 后 persona.md。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  emptyCharacterCard, normalizeCharacterCard, renderCharacterCard, cardStats, withLegacyPersona,
} from './character-card.js';

export function characterCardPaths(characterDir) {
  const dir = String(characterDir || '');
  return {
    dir,
    card: path.join(dir, 'character-card.json'),
    persona: path.join(dir, 'persona.md'),
    legacy: path.join(dir, 'persona.legacy.md'),
    backupDir: path.join(dir, 'backups'),
  };
}

export function characterCardExists(characterDir) {
  try { return fs.statSync(characterCardPaths(characterDir).card).isFile(); } catch { return false; }
}

function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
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

function backupOnce(characterDir) {
  const p = characterCardPaths(characterDir);
  if (fs.existsSync(p.legacy)) return p.legacy;
  const text = readText(p.persona);
  if (!text.trim()) return '';
  // 新建角色的默认占位卡不是“旧人格”，不要把它变成 legacy 注入。
  if (/（在这里写这个人格卡/.test(text)) return '';
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.legacy, text, { encoding: 'utf8', mode: 0o600 });
    return p.legacy;
  } catch {
    return '';
  }
}

export function ensureLegacyPersonaBackup(characterDir) {
  return backupOnce(characterDir);
}

/**
 * 读卡：JSON 优先；没有/损坏时用 persona.md 作为 legacy 建一张空六维卡（不写盘）。
 * @param {string} characterDir
 * @param {{name?:string,characterId?:string,now?:number,write?:boolean}} options
 */
export function readCharacterCard(characterDir, { name = '', characterId = '', now = Date.now(), write = false } = {}) {
  const p = characterCardPaths(characterDir);
  const raw = readJson(p.card, null);
  const personaText = readText(p.persona);
  let card;
  if (raw && typeof raw === 'object') {
    card = normalizeCharacterCard(raw, { name, characterId, now });
  } else {
    card = withLegacyPersona(emptyCharacterCard({ name, characterId, now }), personaText, { now });
  }
  if (write && !raw) writeCharacterCard(characterDir, card, { name, now, backup: false });
  return card;
}

/** 读当前角色卡文本（按 audience 过滤），供桥接注入。 */
export function readCharacterCardText(characterDir, { name = '', characterId = '', audience = 'qq-private', maxChars = 0, now = Date.now() } = {}) {
  const card = readCharacterCard(characterDir, { name, characterId, now });
  const text = renderCharacterCard(card, { audience, maxChars });
  return text;
}

/**
 * 写卡：归一化 → 备份原 persona.md（首次）→ 原子写 JSON → 重新生成 persona.md（public）。
 * @returns {{ok:true,card:object,stats:object,paths:object}}
 */
export function writeCharacterCard(characterDir, card, { name = '', now = Date.now(), backup = true } = {}) {
  const p = characterCardPaths(characterDir);
  fs.mkdirSync(p.dir, { recursive: true });
  const normalized = normalizeCharacterCard(card, { name: name || card?.name, characterId: card?.characterId, now });
  if (backup && !normalized.legacy?.personaText) backupOnce(characterDir);
  normalized.updatedAt = new Date(Number(now) || Date.now()).toISOString();
  atomicWrite(p.card, `${JSON.stringify(normalized, null, 2)}\n`);
  // 兼容旧读法：只写 public 字段，私密字段不出现在 persona.md。
  const persona = renderCharacterCard(normalized, { audience: 'qq-group', maxChars: 0 });
  atomicWrite(p.persona, persona || `# 角色卡：${normalized.name || '未命名角色'}\n`);
  return { ok: true, card: normalized, stats: cardStats(normalized), paths: p };
}

export function cardFilled(characterDir) {
  const stats = cardStats(readCharacterCard(characterDir));
  return { filled: stats.filled, total: stats.total, percent: stats.percent };
}
