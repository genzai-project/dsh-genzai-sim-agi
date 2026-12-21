/**
 * @file src/memory-digital-life.js
 * @role 数字生命卡：被遗忘/被批准遗忘的记忆归档区（按短时/长时/关键分目录）
 * @exports digitalLifePaths, ensureDigitalLifeDirs, readDigitalLifeIndex, rebuildDigitalLifeIndex,
 *          putDigitalLifeEntry, listDigitalLife, readDigitalLifeEntry, removeDigitalLifeEntry,
 *          digitalLifeStats
 * @depends node:fs, node:path
 * @note 只做“归档区”的存储/索引；什么时候归档、怎么恢复由 memory-write-service / 调用方决定。
 *       0 分不是删除：正文要完整留在数字生命卡里，恢复时能回到原层。
 * @ai 改这里前：① 三层的目录不要合并；② 索引可重建；③ 不写密钥/令牌；
 *     ④ 恢复是“移动”不是“复制”，避免同一段记忆两份。
 */
import fs from 'node:fs';
import path from 'node:path';

export const DIGITAL_LIFE_VERSION = 1;
const LAYERS = Object.freeze({
  short: 'short-term',
  long: 'long-term',
  critical: 'critical',
});

function safeId(value) {
  return String(value ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

function iso(now) {
  return new Date(Number(now) || Date.now()).toISOString();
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

function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function digitalLifePaths(characterDir) {
  const base = path.join(String(characterDir || ''), 'memory-v2', 'digital-life');
  return {
    dir: base,
    index: path.join(base, 'index.json'),
    short: path.join(base, 'short-term'),
    long: path.join(base, 'long-term'),
    critical: path.join(base, 'critical'),
  };
}

export function ensureDigitalLifeDirs(characterDir) {
  const p = digitalLifePaths(characterDir);
  for (const dir of [p.dir, p.short, p.long, p.critical]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }
  return p;
}

function layerDir(paths, layer) {
  return LAYERS[layer] ? paths[layer] : '';
}

function relativeFile(paths, layer, id) {
  return `${LAYERS[layer]}/${safeId(id)}.json`;
}

export function readDigitalLifeIndex(characterDir) {
  const p = digitalLifePaths(characterDir);
  const raw = readJson(p.index, null);
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return {
    version: DIGITAL_LIFE_VERSION,
    updatedAt: String(raw?.updatedAt ?? '').slice(0, 40),
    items: items
      .filter((item) => item && typeof item === 'object' && item.id && LAYERS[item.layer])
      .map((item) => ({
        id: String(item.id).slice(0, 100),
        layer: item.layer,
        title: String(item.title ?? '').slice(0, 80),
        at: String(item.at ?? '').slice(0, 40),
        archivedAt: String(item.archivedAt ?? '').slice(0, 40),
        reason: String(item.reason ?? '').slice(0, 40),
        file: String(item.file ?? relativeFile(p, item.layer, item.id)).replace(/\\/g, '/'),
      })),
  };
}

function writeIndex(characterDir, items, now = Date.now()) {
  const p = ensureDigitalLifeDirs(characterDir);
  const next = {
    version: DIGITAL_LIFE_VERSION,
    updatedAt: iso(now),
    items: (Array.isArray(items) ? items : []).slice(-5000),
  };
  atomicWrite(p.index, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * 复制/更新一条归档。data 是原层完整内容（短时=round，长时=entry，关键=entry）。
 * @param {string} characterDir
 * @param {{layer:'short'|'long'|'critical', id:string, title?:string, at?:string,
 *          archivedAt?:string, reason?:string, data:object, now?:number}} input
 */
export function putDigitalLifeEntry(characterDir, input = {}) {
  const p = ensureDigitalLifeDirs(characterDir);
  const layer = String(input.layer ?? '');
  const id = safeId(input.id);
  if (!LAYERS[layer]) throw new Error('数字生命卡 layer 必须是 short/long/critical');
  if (!id) throw new Error('数字生命卡缺少 id');
  const now = Number(input.now) || Date.now();
  const file = relativeFile(p, layer, id);
  const archivedAt = String(input.archivedAt ?? iso(now)).slice(0, 40);
  const payload = {
    version: DIGITAL_LIFE_VERSION,
    layer,
    id,
    title: String(input.title ?? '').slice(0, 80),
    at: String(input.at ?? '').slice(0, 40),
    archivedAt,
    reason: String(input.reason ?? 'clarity-0').slice(0, 40),
    data: input.data && typeof input.data === 'object' ? input.data : {},
  };
  atomicWrite(path.join(p.dir, file), `${JSON.stringify(payload, null, 2)}\n`);
  const index = readDigitalLifeIndex(characterDir);
  const items = index.items.filter((item) => item.id !== id);
  items.push({
    id, layer, title: payload.title, at: payload.at,
    archivedAt, reason: payload.reason, file,
  });
  writeIndex(characterDir, items, now);
  return payload;
}

export function listDigitalLife(characterDir, { layer = '', q = '', limit = 100 } = {}) {
  const index = readDigitalLifeIndex(characterDir);
  const needle = String(q ?? '').trim().toLowerCase();
  const max = Math.max(1, Math.min(1000, Number(limit) || 100));
  return index.items
    .filter((item) => !layer || item.layer === layer)
    .filter((item) => !needle || `${item.title} ${item.id} ${item.reason}`.toLowerCase().includes(needle))
    .sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt)))
    .slice(0, max);
}

export function readDigitalLifeEntry(characterDir, id) {
  const safe = safeId(id);
  if (!safe) return null;
  const p = digitalLifePaths(characterDir);
  const index = readDigitalLifeIndex(characterDir);
  const item = index.items.find((entry) => entry.id === safe);
  const candidates = item ? [item.file] : Object.values(LAYERS).map((dir) => `${dir}/${safe}.json`);
  for (const rel of candidates) {
    const payload = readJson(path.join(p.dir, rel), null);
    if (payload && payload.id === safe) return payload;
  }
  return null;
}

export function removeDigitalLifeEntry(characterDir, id, { now = Date.now() } = {}) {
  const safe = safeId(id);
  if (!safe) return { ok: false, error: '缺少归档 id' };
  const p = ensureDigitalLifeDirs(characterDir);
  const index = readDigitalLifeIndex(characterDir);
  const item = index.items.find((entry) => entry.id === safe);
  if (item) {
    try { fs.rmSync(path.join(p.dir, item.file), { force: true }); } catch {}
  }
  writeIndex(characterDir, index.items.filter((entry) => entry.id !== safe), now);
  return { ok: true, id: safe };
}

/** 从目录重建索引；索引坏了也能靠正文恢复。 */
export function rebuildDigitalLifeIndex(characterDir, { now = Date.now() } = {}) {
  const p = ensureDigitalLifeDirs(characterDir);
  const items = [];
  for (const [layer, dirName] of Object.entries(LAYERS)) {
    const dir = path.join(p.dir, dirName);
    let names = [];
    try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch {}
    for (const name of names) {
      const payload = readJson(path.join(dir, name), null);
      if (!payload || !payload.id) continue;
      items.push({
        id: String(payload.id).slice(0, 100),
        layer,
        title: String(payload.title ?? '').slice(0, 80),
        at: String(payload.at ?? '').slice(0, 40),
        archivedAt: String(payload.archivedAt ?? '').slice(0, 40),
        reason: String(payload.reason ?? '').slice(0, 40),
        file: `${dirName}/${name}`.replace(/\\/g, '/'),
      });
    }
  }
  items.sort((a, b) => String(a.archivedAt).localeCompare(String(b.archivedAt)));
  writeIndex(characterDir, items, now);
  return { ok: true, items };
}

export function digitalLifeStats(characterDir) {
  const index = readDigitalLifeIndex(characterDir);
  const byLayer = { short: 0, long: 0, critical: 0 };
  for (const item of index.items) byLayer[item.layer] += 1;
  return { total: index.items.length, byLayer, updatedAt: index.updatedAt };
}
