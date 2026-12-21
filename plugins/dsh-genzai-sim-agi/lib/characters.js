/**
 * @file lib/characters.js
 * @role 角色人格业务层：12 个自动存档槽、创建/更新/切换/回档/归档
 * @exports AUTO_AGE_DAYS, BEFORE_SWITCH_SLOT, autoSnapshot, manualSnapshot, beforeSwitchSnapshot, characterOverview, characterDetail, createCharacterFromPayload, updateCharacterFromPayload, switchToCharacter, markEpoch, restoreCharacterSnapshot …
 * @depends character-persona.js, privacy.js
 * @note 人格卡写入前必过 privacy.scanText，命中严重规则直接拒绝。
 * @ai 改这个文件前：① 先看上面的 @role 判断该不该改在这里；② 改完跑 `npm test`（插件目录）；
 *     ③ 行为变化要同步 docs/ 与对应 test-*.mjs；④ 不许把密钥写进日志/错误信息。
 */
/**
 * 角色人格：设置页/宿主用的业务层（纯函数 + 文件操作；不直接启停平台进程）。
 *
 * 12 个自动存档槽：
 *   · before-switch（每次切换角色前，覆盖旧角色）
 *   · 180 / 90 / 60 / 30 / 15 / 10 / 7 / 5 / 3 / 2 / 1 天各一份（按快照时间就近保留）
 *   快照是完整目录包；全量记忆 JSONL 用硬链接，不复制 10GB。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CHARACTERS_DIR, bumpEpoch, characterPaths, createCharacter, listCharacters, listSnapshots,
  migrateLegacy, readCurrentCharacter, readManifest, removeSnapshot, renameCharacter as renameCharacterCore,
  restoreSnapshot, snapshotCharacter, switchCharacter, updateCharacter, archiveCharacter,
} from '../../../src/character-persona.js';
import { scanText } from './privacy.js';

export const AUTO_AGE_DAYS = [180, 90, 60, 30, 15, 10, 7, 5, 3, 2, 1];
export const BEFORE_SWITCH_SLOT = 'before-switch';
const DAY_MS = 24 * 60 * 60 * 1000;

function daySlot(now = Date.now()) {
  const d = new Date(now);
  return `auto-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function ageOf(snapshot, now) {
  const at = Date.parse(snapshot.createdAt);
  if (!Number.isFinite(at)) return Infinity;
  return Math.max(0, (now - at) / DAY_MS);
}

/** 自动存档：每天一份 + 按 11 个年龄档轮换保留（加 before-switch 共 12 个自动槽）。 */
export function autoSnapshot(id, { now = Date.now(), force = false } = {}) {
  const existing = listSnapshots(id);
  const slot = daySlot(now);
  if (force || !existing.some((item) => item.slot === slot)) {
    snapshotCharacter(id, { slot, reason: 'auto-daily', now });
  }
  const auto = listSnapshots(id).filter((item) => item.slot.startsWith('auto-'));
  if (auto.length <= AUTO_AGE_DAYS.length) return { created: slot, pruned: [] };
  const keep = new Set();
  for (const days of AUTO_AGE_DAYS) {
    let best = null;
    for (const item of auto) {
      const diff = Math.abs(ageOf(item, now) - days);
      if (!best || diff < best.diff) best = { item, diff };
    }
    if (best) keep.add(best.item.slot);
  }
  // 最新一份永远保留（否则刚拍完就被删）。
  if (auto[0]) keep.add(auto[0].slot);
  const pruned = [];
  for (const item of auto) {
    if (keep.has(item.slot)) continue;
    if (removeSnapshot(id, item.slot)) pruned.push(item.slot);
  }
  return { created: slot, pruned };
}

/** 手动存档：保留最近 20 份；槽名以角色名为前缀，排障时一眼知道是谁的。 */
export function manualSnapshot(id, { label = '', now = Date.now() } = {}) {
  const manifest = readManifest(id);
  const who = String(manifest?.name || id || '角色')
    .replace(/[^\w\u4e00-\u9fa5.-]/g, '_')
    .slice(0, 24) || '角色';
  const safeLabel = String(label ?? '').replace(/[^A-Za-z0-9_.\-\u4e00-\u9fa5]/g, '_').slice(0, 24);
  const slot = `${who}-手动-${safeLabel ? `${safeLabel}-` : ''}${new Date(now).toISOString().replace(/[:.]/g, '-')}`;
  const result = snapshotCharacter(id, { slot, reason: 'manual', now });
  const manual = listSnapshots(id).filter((item) => item.slot.startsWith('manual-') || item.slot.includes('-手动-'));
  for (const item of manual.slice(20)) removeSnapshot(id, item.slot);
  return result;
}

/** 删除一份存档（只允许当前角色的 snapshots/ 下；返回剩余列表）。 */
export function deleteSnapshot(id, slot) {
  const clean = String(slot ?? '').trim();
  if (!clean) return { ok: false, code: 'SNAPSHOT_SLOT', error: '缺少存档名', hint: '刷新页面后重试' };
  const removed = removeSnapshot(id, clean);
  if (!removed) return { ok: false, code: 'SNAPSHOT_NOT_FOUND', error: '这份存档不存在或已删除', hint: '刷新后重试' };
  return { ok: true, slot: clean, snapshots: listSnapshots(id) };
}

/** 切换前给旧角色拍的存档（固定槽，覆盖上一份）。 */
export function beforeSwitchSnapshot(id, { now = Date.now() } = {}) {
  if (!id) return null;
  return snapshotCharacter(id, { slot: BEFORE_SWITCH_SLOT, reason: 'before-switch', now });
}

export function characterOverview() {
  const current = readCurrentCharacter();
  return {
    ok: true,
    current: current
      ? { id: current.id, name: current.name, epoch: current.epoch, switchedAt: current.switchedAt, dir: current.dir }
      : null,
    characters: listCharacters(),
    snapshots: current ? listSnapshots(current.id) : [],
    snapshotMemoryMode: 'append-only',
    snapshotNote: '回档只恢复人格/角色卡/内心/技巧/短时/B站行为；长时/关键记忆不截断，避免删掉后来发生的事。',
    autoAgeDays: AUTO_AGE_DAYS,
  };
}

export function characterDetail(id) {
  const manifest = readManifest(id);
  if (!manifest) throw new Error(`角色不存在：${id}`);
  const paths = characterPaths(id);
  let persona = '';
  try { persona = fs.readFileSync(paths.persona, 'utf8'); } catch {}
  return {
    ok: true,
    character: manifest,
    persona,
    snapshots: listSnapshots(id),
    snapshotMemoryMode: 'append-only',
    snapshotNote: '回档只恢复人格/角色卡/内心/技巧/短时/B站行为；长时/关键记忆不截断，避免删掉后来发生的事。',
    paths: {
      dir: paths.dir,
      persona: paths.persona,
      memoryDir: paths.memoryDir,
      biliDir: paths.biliDir,
      snapshotsDir: paths.snapshotsDir,
    },
    current: readCurrentCharacter()?.id === id,
  };
}

/** 新建角色：接受字符串或对象；记忆卡至少要有 records 数组。 */
export function createCharacterFromPayload(body = {}) {
  const name = String(body.name ?? '').trim();
  if (!name) throw new Error('角色名不能为空');
  const personaText = String(body.personaText ?? '');
  if (personaText.length > 64 * 1024) throw new Error('人格卡超过 64KB');
  if (personaText.trim()) {
    const scan = scanText(personaText);
    const severe = scan.secrets.length > 0 || scan.pii.some((hit) => hit.severe);
    if (severe) throw new Error('人格卡命中密钥/密码/身份证/住址规则，拒绝保存');
  }
  let memoryCard = body.memoryCard ?? null;
  if (typeof memoryCard === 'string' && memoryCard.trim()) {
    try { memoryCard = JSON.parse(memoryCard); } catch { throw new Error('记忆卡不是合法 JSON'); }
  }
  if (memoryCard && (!Array.isArray(memoryCard.records))) {
    throw new Error('记忆卡缺少 records 数组');
  }
  let fullRecords = body.fullRecords ?? null;
  if (typeof fullRecords === 'string' && fullRecords.trim()) {
    const lines = fullRecords.split('\n').map((line) => line.trim()).filter(Boolean);
    try { fullRecords = lines.map((line) => JSON.parse(line)); } catch { throw new Error('全量记忆必须是每行一个 JSON'); }
  }
  const created = createCharacter({
    name,
    personaText,
    memoryCard,
    fullRecords,
    source: 'manual',
  });
  return { ok: true, ...created };
}

export function updateCharacterFromPayload(id, body = {}) {
  const personaText = body.personaText == null ? undefined : String(body.personaText);
  if (typeof personaText === 'string') {
    if (personaText.length > 64 * 1024) throw new Error('人格卡超过 64KB');
    const scan = scanText(personaText);
    const severe = scan.secrets.length > 0 || scan.pii.some((hit) => hit.severe);
    if (severe) throw new Error('人格卡命中密钥/密码/身份证/住址规则，拒绝保存');
  }
  const updated = updateCharacter(id, {
    name: body.name,
    personaText,
  });
  return { ok: true, character: updated };
}

/** P60-R8：`force` 让镜像在“fleet 已先变、镜像恰好同 id”时也补写并递增 epoch（identity-switch 用）。 */
export function switchToCharacter(id, { now = Date.now(), force = false } = {}) {
  return switchCharacter(id, { now, force });
}

export function markEpoch(id) {
  return bumpEpoch(id);
}

export function restoreCharacterSnapshot(id, slot) {
  const result = restoreSnapshot(id, slot);
  bumpEpoch(id);
  return result;
}

/** 重命名：核心层同步 manifest/index/current/角色卡；宿主再更新 current-role.json。 */
export function renameCharacter(id, name, { now = Date.now() } = {}) {
  return renameCharacterCore(id, name, { now });
}

export function deleteCharacter(id) {
  return archiveCharacter(id);
}

/** 旧数据迁移；没有旧数据时返回 skipped，不创建空角色。 */
export function migrateIfNeeded({ personaFile, memoryDir, biliDir, stateDir, name } = {}) {
  if (readCurrentCharacter()) return { ok: true, skipped: true };
  const hasLegacy = (() => {
    try { return fs.existsSync(memoryDir) || fs.existsSync(biliDir); } catch { return false; }
  })();
  if (!hasLegacy) return { ok: true, skipped: true, reason: 'no-legacy-data' };
  return migrateLegacy({ personaFile, memoryDir, biliDir, stateDir, name });
}

export { CHARACTERS_DIR };
