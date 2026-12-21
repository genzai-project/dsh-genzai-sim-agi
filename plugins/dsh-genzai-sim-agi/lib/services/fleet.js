/**
 * @file plugins/dsh-genzai-sim-agi/lib/services/fleet.js
 * @role P58-R10：角色名册与「启用」——多角色运行时唯一名单（data/state/fleet.json）
 * @exports createFleetService, fleetFilePath, FLEET_DEFAULT_MAX, FLEET_DEFAULT_HEARTBEAT_MS
 * @depends node:fs, node:path
 *
 * 数据形状（version 1）：
 *   { version:1, updatedAt, foregroundId, maxConcurrent:3,
 *     characters:{ '<id>': { enabled, heartbeatMs, lastTickAt, lastError, cost:{cny,tokens} } } }
 *
 * 规则：
 * - 默认最多 3 个（1–9 可改）；**只有当前角色默认启用**（升级后行为不变）。
 * - `foregroundId` 必须是已启用角色；禁用前台角色先拒（FLEET_FOREGROUND）。
 * - 只认已存在的角色；每次写前备份到 `<数据根>/backups/fleet-<时间戳>.json`，原子写先 `.tmp` 再 rename。
 * - 文件坏了/不存在 → 回默认，不崩；不覆盖用户数据，直到下一次显式写。
 * - 本模块不读 `data/characters/` 正文，角色清单由调用方注入（`listCharacters`），便于测试。
 *
 * @ai 改这个文件前：① 写失败不能把旧文件弄丢（先备份、再 tmp+rename）；② 未知角色一律拒；
 *     ③ 前台角色不能被禁用；④ 不要把令牌/路径写进错误信息。
 */
import fs from 'node:fs';
import path from 'node:path';

export const FLEET_VERSION = 1;
export const FLEET_DEFAULT_MAX = 3;
export const FLEET_MIN_MAX = 1;
export const FLEET_MAX_MAX = 9;
export const FLEET_DEFAULT_HEARTBEAT_MS = 300000;
const BACKUP_KEEP = 50;

export function fleetFilePath(stateDir) {
  return path.join(String(stateDir ?? ''), 'fleet.json');
}

/** 备份目录固定为 `<数据根>/backups`（stateDir 是 `<数据根>/state`）。 */
export function fleetBackupDir(stateDir) {
  return path.resolve(String(stateDir ?? ''), '..', 'backups');
}

function nowIso(at) {
  return new Date(at).toISOString();
}

/** P58-R13：按本地时区算“今天”，分账按天清零。 */
function localDay(at = Date.now()) {
  const d = new Date(Number(at) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function emptyEntry() {
  return {
    enabled: false,
    heartbeatMs: FLEET_DEFAULT_HEARTBEAT_MS,
    lastTickAt: 0,
    lastError: '',
    cost: { cny: 0, tokens: 0, day: '' },
  };
}

function normalizeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function normalizeEntry(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const heartbeatMs = normalizeNumber(src.heartbeatMs, FLEET_DEFAULT_HEARTBEAT_MS);
  const costSrc = src.cost && typeof src.cost === 'object' && !Array.isArray(src.cost) ? src.cost : {};
  return {
    enabled: src.enabled === true,
    heartbeatMs: Math.round(heartbeatMs) || FLEET_DEFAULT_HEARTBEAT_MS,
    lastTickAt: Math.round(normalizeNumber(src.lastTickAt, 0)),
    lastError: String(src.lastError ?? '').slice(0, 300),
    cost: {
      cny: normalizeNumber(costSrc.cny, 0),
      tokens: Math.round(normalizeNumber(costSrc.tokens, 0)),
      day: String(costSrc.day ?? '').slice(0, 10),
    },
  };
}

function fail(code, error, { hint = '', status = 400 } = {}) {
  return { ok: false, code, error, hint, status };
}

/**
 * @param {object} deps
 * @param {string} deps.stateDir `<数据根>/state`
 * @param {() => {id:string,name?:string}|null} [deps.readCurrentCharacter]
 * @param {() => Array<{id:string,name?:string}>} [deps.listCharacters]
 * @param {() => number} [deps.now]
 * @param {(message:string)=>void} [deps.pluginLog]
 */
export function createFleetService({
  stateDir,
  readCurrentCharacter = null,
  listCharacters = null,
  now = () => Date.now(),
  pluginLog = () => {},
  backupKeep = BACKUP_KEEP,
} = {}) {
  if (!stateDir) throw new Error('createFleetService: 缺少 stateDir');
  const file = fleetFilePath(stateDir);
  const backupDir = fleetBackupDir(stateDir);

  function currentCharacter() {
    try {
      const cur = typeof readCurrentCharacter === 'function' ? readCurrentCharacter() : null;
      if (!cur?.id) return null;
      return { id: String(cur.id), name: String(cur.name ?? cur.id) };
    } catch {
      return null;
    }
  }

  function existingCharacters() {
    const out = [];
    const seen = new Set();
    try {
      const list = typeof listCharacters === 'function' ? listCharacters() : [];
      for (const item of Array.isArray(list) ? list : []) {
        const id = String(item?.id ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, name: String(item?.name ?? id) });
      }
    } catch {}
    return out;
  }

  function defaultDoc(at = now()) {
    const cur = currentCharacter();
    const characters = {};
    if (cur) characters[cur.id] = { ...emptyEntry(), enabled: true };
    return {
      version: FLEET_VERSION,
      updatedAt: nowIso(at),
      foregroundId: cur?.id ?? '',
      maxConcurrent: FLEET_DEFAULT_MAX,
      characters,
    };
  }

  /** 归一化：只留仍存在的角色；坏字段回默认；前台必须已启用。 */
  function normalizeDoc(raw, at = now()) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!src) return defaultDoc(at);
    const existing = existingCharacters();
    const existingIds = new Set(existing.map((item) => item.id));
    const cur = currentCharacter();
    const characters = {};
    const source = src.characters && typeof src.characters === 'object' && !Array.isArray(src.characters)
      ? src.characters : {};
    for (const [rawId, entry] of Object.entries(source)) {
      const id = String(rawId ?? '').trim();
      if (!id) continue;
      // 有角色清单时只认清单里的角色（清理已删除/归档的角色，避免幽灵条目）。
      if (existingIds.size && !existingIds.has(id)) continue;
      characters[id] = normalizeEntry(entry);
    }
    for (const item of existing) {
      if (!characters[item.id]) characters[item.id] = emptyEntry();
    }
    if (cur && !characters[cur.id]) characters[cur.id] = emptyEntry();
    // 首次升级（文件里没有任何角色）→ 只启用当前角色。
    if (cur && Object.keys(source).length === 0) characters[cur.id].enabled = true;

    let maxConcurrent = Math.round(Number(src.maxConcurrent));
    if (!Number.isFinite(maxConcurrent) || maxConcurrent < FLEET_MIN_MAX || maxConcurrent > FLEET_MAX_MAX) {
      maxConcurrent = FLEET_DEFAULT_MAX;
    }
    // 启用数超过上限（手工改坏文件）：保留前台 + 按顺序靠前的，其余降为未启用。
    let enabledIds = Object.keys(characters).filter((id) => characters[id].enabled);
    let foregroundId = String(src.foregroundId ?? '').trim();
    if (foregroundId && !characters[foregroundId]) foregroundId = '';
    if (foregroundId && characters[foregroundId].enabled !== true) {
      // 文件说前台但条目未启用：按“前台必须启用”修复。
      if (enabledIds.length < maxConcurrent) characters[foregroundId].enabled = true;
      else foregroundId = '';
    }
    if (!foregroundId) {
      foregroundId = cur?.id && characters[cur.id] ? cur.id : (enabledIds[0] || '');
      if (foregroundId) {
        if (characters[foregroundId].enabled !== true && enabledIds.length >= maxConcurrent) {
          const drop = enabledIds.find((id) => id !== foregroundId);
          if (drop) characters[drop].enabled = false;
        }
        characters[foregroundId].enabled = true;
      }
    }
    enabledIds = Object.keys(characters).filter((id) => characters[id].enabled);
    if (enabledIds.length > maxConcurrent) {
      for (const id of enabledIds.slice(maxConcurrent)) {
        if (id === foregroundId) continue;
        characters[id].enabled = false;
      }
    }
    return {
      version: FLEET_VERSION,
      updatedAt: nowIso(at),
      foregroundId,
      maxConcurrent,
      characters,
    };
  }

  function readRaw() {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return { ok: true, doc: JSON.parse(text) };
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, missing: true, doc: null };
      return { ok: false, corrupt: true, doc: null };
    }
  }

  function read() {
    const raw = readRaw();
    if (!raw.ok) return defaultDoc();
    try {
      return normalizeDoc(raw.doc);
    } catch (error) {
      pluginLog(`[fleet] 名册归一化失败，回默认：${String(error?.message ?? error)}`);
      return defaultDoc();
    }
  }

  function snapshot() {
    const doc = read();
    const names = new Map(existingCharacters().map((item) => [item.id, item.name]));
    const cur = currentCharacter();
    if (cur) names.set(cur.id, cur.name);
    return {
      version: FLEET_VERSION,
      updatedAt: doc.updatedAt,
      foregroundId: doc.foregroundId,
      maxConcurrent: doc.maxConcurrent,
      characters: Object.keys(doc.characters).map((id) => ({
        id,
        name: String(names.get(id) ?? id),
        ...doc.characters[id],
      })),
    };
  }

  /** 归一化投影：只比较“会影响前台/启用集合”的字段，避免 updatedAt 造成无意义写盘。 */
  function normalizeProjection(doc) {
    const characters = doc?.characters && typeof doc.characters === 'object' && !Array.isArray(doc.characters)
      ? doc.characters : {};
    return {
      foregroundId: String(doc?.foregroundId ?? ''),
      maxConcurrent: Number(doc?.maxConcurrent ?? 0),
      characters: Object.keys(characters).sort().map((id) => [id, characters[id]?.enabled === true]),
    };
  }

  /**
   * P60-R8：把 `read()` 的既有归一化结果落盘（删掉已不存在的角色、修前台约束）。
   * 只供身份迁移/回滚路径用；无变化时不写（不产生备份噪音）。
   * @returns {{ok:boolean, changed:boolean, snapshot?:object, [key:string]:any}}
   */
  function reconcile(at = now()) {
    const raw = readRaw();
    if (!raw.ok) return { ok: true, changed: false, reason: raw.missing ? 'missing' : 'corrupt' };
    let doc;
    try {
      doc = normalizeDoc(raw.doc, at);
    } catch (error) {
      pluginLog(`[fleet] 名册归一化失败，未写盘：${String(error?.message ?? error)}`);
      return fail('FLEET_NORMALIZE', `角色名册归一化失败：${String(error?.message ?? error)}`, { status: 500 });
    }
    if (JSON.stringify(normalizeProjection(raw.doc)) === JSON.stringify(normalizeProjection(doc))) {
      return { ok: true, changed: false, snapshot: snapshot() };
    }
    const written = write(doc, at);
    if (!written.ok) return written;
    return { ok: true, changed: true, snapshot: written.snapshot, doc: written.doc };
  }

  function backupCurrent(at) {
    if (!fs.existsSync(file)) return { ok: true, skipped: true };
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = nowIso(at).replace(/[:.]/g, '-');
      let target = path.join(backupDir, `fleet-${stamp}.json`);
      if (fs.existsSync(target)) target = path.join(backupDir, `fleet-${stamp}-${process.pid}.json`);
      fs.copyFileSync(file, target);
      // 备份只留最近 N 份（按 mtime）。
      const items = fs.readdirSync(backupDir)
        .filter((name) => /^fleet-.*\.json$/.test(name))
        .map((name) => ({ name, at: (() => { try { return fs.statSync(path.join(backupDir, name)).mtimeMs; } catch { return 0; } })() }))
        .sort((a, b) => b.at - a.at);
      for (const item of items.slice(Math.max(1, Number(backupKeep) || BACKUP_KEEP))) {
        try { fs.unlinkSync(path.join(backupDir, item.name)); } catch {}
      }
      return { ok: true, path: target };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  function write(doc, at = now()) {
    const backup = backupCurrent(at);
    if (!backup.ok) {
      return fail('FLEET_BACKUP', `写前备份角色名册失败：${backup.error}`, {
        hint: '检查数据目录/磁盘空间后重试；本次未写入', status: 500,
      });
    }
    const next = { ...doc, updatedAt: nowIso(at) };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${at}.tmp`;
      try {
        fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
        fs.renameSync(tmp, file);
      } catch (error) {
        try { fs.unlinkSync(tmp); } catch {}
        throw error;
      }
      return { ok: true, doc: next, snapshot: snapshot() };
    } catch (error) {
      return fail('FLEET_WRITE', `角色名册写入失败：${String(error?.message ?? error)}`, {
        hint: '检查数据目录是否可写', status: 500,
      });
    }
  }

  function characterExists(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return false;
    const existing = existingCharacters();
    if (!existing.length) return wanted === currentCharacter()?.id; // 没有清单时至少认当前角色
    return existing.some((item) => item.id === wanted);
  }

  function enable(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return fail('FLEET_CHARACTER_ID', '缺少角色 id', { hint: '传 characters[].id' });
    if (!characterExists(wanted)) return fail('FLEET_CHARACTER_NOT_FOUND', `角色不存在：${wanted}`, { hint: '先在角色卡页新建这个角色', status: 404 });
    const doc = read();
    if (doc.characters[wanted]?.enabled === true) return { ok: true, snapshot: snapshot() };
    const enabledCount = Object.values(doc.characters).filter((item) => item.enabled).length;
    if (enabledCount + 1 > doc.maxConcurrent) {
      return fail('FLEET_LIMIT', `最多同时启用 ${doc.maxConcurrent} 个角色（当前已启用 ${enabledCount} 个）`, {
        hint: `先停一个，或把上限调高（1–${FLEET_MAX_MAX}）`,
      });
    }
    doc.characters[wanted] = { ...doc.characters[wanted], enabled: true };
    return write(doc);
  }

  function disable(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return fail('FLEET_CHARACTER_ID', '缺少角色 id', { hint: '传 characters[].id' });
    if (!characterExists(wanted)) return fail('FLEET_CHARACTER_NOT_FOUND', `角色不存在：${wanted}`, { hint: '先在角色卡页新建这个角色', status: 404 });
    const doc = read();
    if (doc.foregroundId === wanted) {
      return fail('FLEET_FOREGROUND', '前台角色不能停用', { hint: '先把前台切到别的已启用角色，再停这个' });
    }
    if (doc.characters[wanted]?.enabled !== true) return { ok: true, snapshot: snapshot() };
    doc.characters[wanted] = { ...doc.characters[wanted], enabled: false };
    return write(doc);
  }

  function setForeground(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return fail('FLEET_CHARACTER_ID', '缺少角色 id', { hint: '传 action=set-foreground 和 id' });
    if (!characterExists(wanted)) return fail('FLEET_CHARACTER_NOT_FOUND', `角色不存在：${wanted}`, { hint: '先在角色卡页新建这个角色', status: 404 });
    const doc = read();
    if (doc.characters[wanted]?.enabled !== true) {
      return fail('FLEET_FOREGROUND', '前台角色必须已启用', { hint: '先启用这个角色，再切前台' });
    }
    doc.foregroundId = wanted;
    return write(doc);
  }

  function setMax(value) {
    const max = Math.round(Number(value));
    if (!Number.isFinite(max) || max < FLEET_MIN_MAX || max > FLEET_MAX_MAX) {
      return fail('FLEET_MAX_RANGE', `同时启用上限必须是 ${FLEET_MIN_MAX}–${FLEET_MAX_MAX} 的数字`, { hint: '例如 max=3' });
    }
    const doc = read();
    const enabledCount = Object.values(doc.characters).filter((item) => item.enabled).length;
    if (max < enabledCount) {
      return fail('FLEET_LIMIT', `当前已启用 ${enabledCount} 个角色，上限不能降到 ${max}`, { hint: '先停掉多出来的角色再调上限' });
    }
    doc.maxConcurrent = max;
    return write(doc);
  }

  /** 主循环每醒一次记一笔（心跳/错误/分账）；不会自己建条目。 */
  function noteTick(id, { at = now(), error = '', cost = null, costDelta = null } = {}) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return { ok: false };
    const doc = read();
    const entry = doc.characters[wanted];
    if (!entry) return { ok: false, code: 'FLEET_CHARACTER_NOT_FOUND' };
    entry.lastTickAt = Math.round(Number(at) || now());
    if (error) entry.lastError = String(error).slice(0, 300);
    else entry.lastError = '';
    const day = localDay(entry.lastTickAt);
    // 新的一天先从 0 记（“今日花费”）；旧 cost.day 为空时也按今天起算。
    if (entry.cost.day !== day) entry.cost = { cny: 0, tokens: 0, day };
    if (cost && typeof cost === 'object') {
      // 兼容旧调用：显式给总数（test-fleet-registry 钉的就是这个语义）。
      entry.cost.cny = normalizeNumber(cost.cny, entry.cost.cny);
      entry.cost.tokens = Math.round(normalizeNumber(cost.tokens, entry.cost.tokens));
    } else if (costDelta && typeof costDelta === 'object') {
      // P58-R13：主循环每轮把增量记到具体角色；额度本身仍共用总额。
      entry.cost.cny = normalizeNumber(entry.cost.cny, 0) + normalizeNumber(costDelta.cny, 0);
      entry.cost.tokens = Math.round(normalizeNumber(entry.cost.tokens, 0) + normalizeNumber(costDelta.tokens, 0));
    }
    // noteTick 不写盘：高频心跳只进内存由下一次显式写带走会丢；这里直接写（低频，且已有备份）。
    return write(doc);
  }

  function isForeground(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return false;
    try { return read().foregroundId === wanted; } catch { return false; }
  }

  /** 首次安装/升级时把默认名册落盘；已存在则不动。 */
  function ensure() {
    if (fs.existsSync(file)) return { ok: true, created: false, snapshot: snapshot() };
    const doc = defaultDoc();
    const written = write(doc);
    if (!written.ok) return written;
    return { ok: true, created: true, snapshot: written.snapshot };
  }

  return {
    file,
    backupDir,
    ensure,
    // P60-R8：身份迁移/回滚只读原始文件 + 用既有归一化落盘，不另写一套。
    raw: readRaw,
    reconcile,
    read,
    snapshot,
    enable,
    disable,
    setForeground,
    setMax,
    noteTick,
    isForeground,
  };
}
