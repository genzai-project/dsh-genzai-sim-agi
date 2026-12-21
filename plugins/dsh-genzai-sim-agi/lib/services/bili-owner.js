/**
 * @file lib/services/bili-owner.js
 * @role P59-R13：宿主侧「B站 账号归谁」解析（角色名册 + 角色 profile.json + 名册启用状态）
 * @exports createBiliOwnerService
 * @depends node:fs/node:path、../../../src/bili-account.js
 * @note 只读；不写盘、不发请求、不打印令牌。名册里没有但目录里还有的「幽灵角色」也会被扫到，
 *       这样主人删了角色但 profile 还勾着 B站 归属时，B站 会停并给可读原因（不会静默换人）。
 * @ai 改这里前：① 归属判定只走 `resolveBiliAccountOwner` / `biliOwnerDecision`；
 *     ② 没有 fleet.json/名册时按「启用」处理（单角色行为不变）；③ 不把目录/路径带进页面文案。
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveBiliAccountOwner, biliOwnerDecision } from '../../../../src/bili-account.js';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * @param {{charactersRoot:string, listCharacters:Function, fleetSnapshot?:Function,
 *          readCurrentCharacter:Function, log?:Function}} deps
 */
export function createBiliOwnerService({
  charactersRoot = '',
  listCharacters = () => [],
  fleetSnapshot = null,
  readCurrentCharacter = () => null,
  log = () => {},
} = {}) {
  function fleetRows() {
    try {
      const snap = typeof fleetSnapshot === 'function' ? fleetSnapshot() : null;
      return Array.isArray(snap?.characters) ? snap.characters : [];
    } catch {
      return [];
    }
  }

  function enabledOf(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return false;
    const rows = fleetRows();
    // 没有名册（单角色/旧部署）：按启用处理，行为与 P58 一致。
    if (!rows.length) return true;
    return rows.some((item) => String(item?.id ?? '') === wanted && item?.enabled === true);
  }

  /** 名册 + 目录里的幽灵角色（同名去重，名册优先）。 */
  function characters() {
    const out = [];
    const seen = new Set();
    let rows = [];
    try { rows = listCharacters() || []; } catch { rows = []; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = String(row?.id ?? '').trim();
      const dir = String(row?.dir ?? '').trim();
      if (!id || !dir || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name: String(row?.name || id), dir, enabled: enabledOf(id) });
    }
    if (charactersRoot) {
      let names = [];
      try { names = fs.readdirSync(charactersRoot); } catch { names = []; }
      for (const name of names) {
        if (!ID_RE.test(name) || seen.has(name)) continue;
        const dir = path.join(charactersRoot, name);
        if (!isDirectory(dir)) continue;
        const manifest = readJsonSafe(path.join(dir, 'character.json'));
        out.push({
          id: name,
          name: String(manifest?.name || name),
          dir,
          enabled: false,
          ghost: true,
        });
      }
    }
    return out;
  }

  function readProfile(character) {
    const dir = String(character?.dir ?? '').trim();
    if (!dir) return null;
    return readJsonSafe(path.join(dir, 'profile.json'));
  }

  function resolve() {
    const list = characters();
    const info = resolveBiliAccountOwner({ characters: list, readProfile });
    let current = null;
    try { current = readCurrentCharacter() || null; } catch { current = null; }
    return biliOwnerDecision({
      ownerInfo: info,
      current,
      isEnabled: (id) => enabledOf(id),
    });
  }

  /** 页面/开关页用的摘要（不含路径；调度器状态由调用方注入）。 */
  function summary(schedulerStatus = null) {
    const run = resolve();
    const status = schedulerStatus && typeof schedulerStatus === 'object' ? schedulerStatus : {};
    return {
      ok: run.ok === true,
      source: String(run.source || ''),
      owner: run.owner ? { id: run.owner.id, name: run.owner.name } : null,
      character: run.character ? { id: run.character.id, name: run.character.name } : null,
      owners: Array.isArray(run.owners) ? run.owners.map((item) => ({ id: item.id, name: item.name })) : [],
      code: String(run.code || ''),
      error: String(run.error || ''),
      hint: String(run.hint || ''),
      schedulerRunning: status.running === true,
      schedulerReason: String(status.reason || ''),
      schedulerError: String(status.lastError || ''),
    };
  }

  function logResolveFailure(run) {
    if (run?.ok !== false) return;
    try { log(`[bili-owner] ${run.code || 'BILI_OWNER'}：${run.error || ''}`); } catch {}
  }

  return { resolve, summary, characters, readProfile, enabledOf, logResolveFailure };
}
