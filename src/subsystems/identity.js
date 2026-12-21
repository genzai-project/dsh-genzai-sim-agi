/**
 * @file src/subsystems/identity.js
 * @role P60-R8：**运行身份的唯一解析**——`fleet.json.foregroundId` 是真源，`current.json` 降级为镜像
 * @exports readFleetDocument, readFleetForeground, resolveIdentity, readIdentityCharacter
 * @depends node:fs
 * @note 纯读/纯函数；不写盘、不缓存（缓存由 `character-persona.js` 按文件戳做）。
 *       解析顺序：`fleet.foregroundId` → 角色存在且 `enabled === true` → 用它；否则回退 `current.json`。
 *       `fleet.json` 缺失/坏 JSON → 与旧行为逐字相同（只读 `current.json`）。
 *       `src/` 不 import `plugins/**`；这里只读两个 JSON 文件，不依赖宿主。
 *
 * @ai 改这个文件前：① 只有这一处“前台叠到当前”的解析，别再在 bridge/host 里写第二份；
 *     ② `enabled` 校验只认 fleet.json 里显式的 `characters[id].enabled === true`；
 *        旧格式只写了 foregroundId、没有 characters 映射时按“指针即身份”接受（升级前零差异）；
 *     ③ 解析结果必须带 `epoch`（沿用镜像里的值），QQ 会话失效判定靠它。
 */
import fs from 'node:fs';

/**
 * 读一个 fleet.json（只读；不归一化、不写）。
 * @returns {{ok:boolean, missing:boolean, corrupt:boolean, doc:object|null}}
 */
export function readFleetDocument(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(String(file ?? ''), 'utf8'));
    return { ok: true, missing: false, corrupt: false, doc };
  } catch (error) {
    const missing = error?.code === 'ENOENT';
    return { ok: false, missing, corrupt: !missing, doc: null };
  }
}

/** 读 `<stateDir>/fleet.json` 的 foregroundId；读不到返回空串（旧行为：回退 current）。 */
export function readFleetForeground(file) {
  const raw = readFleetDocument(file);
  return raw.ok ? String(raw.doc?.foregroundId ?? '').trim().slice(0, 80) : '';
}

function plainCharacter(value) {
  if (!value || typeof value !== 'object') return null;
  const id = String(value.id ?? '').trim();
  if (!id) return null;
  return {
    id,
    name: String(value.name ?? id),
    dir: String(value.dir ?? ''),
    ...(Number.isFinite(Number(value.epoch)) ? { epoch: Number(value.epoch) } : {}),
  };
}

/**
 * fleet.json 里这个前台 id 是否被显式启用。
 * - `characters` 缺失/为空 → 视为“旧格式只写了指针”，不拦（升级前手写文件仍可用）；
 * - 有条目但 `enabled !== true` → 无效（停用/坏数据）；
 * - 没有条目 → 无效（角色被删/不在名册）。
 */
function foregroundEnabled(fleet, id) {
  const characters = fleet?.characters;
  if (!characters || typeof characters !== 'object' || Array.isArray(characters)) return true;
  const ids = Object.keys(characters);
  if (!ids.length) return true;
  const entry = characters[id];
  return Boolean(entry) && entry.enabled === true;
}

/**
 * 运行身份解析（纯函数）。
 * @param {{current?:object|null, fleet?:object|null, characters?:object[], characterPaths?:Function,
 *          readManifest?:Function}} input
 * @returns {object|null} 解析出的角色（带 id/name/dir/epoch）
 */
export function resolveIdentity({
  current = null, fleet = null, characters = [], characterPaths = null, readManifest = null,
} = {}) {
  const kept = current && typeof current === 'object' ? current : null;
  const stored = plainCharacter(current);
  const wanted = String(fleet?.foregroundId ?? '').trim();
  if (!wanted) return kept;
  if (stored && stored.id === wanted) return kept;
  if (!foregroundEnabled(fleet, wanted)) return kept;

  const list = Array.isArray(characters) ? characters : [];
  const hit = list.find((item) => String(item?.id ?? '').trim() === wanted) || null;
  let name = String(hit?.name ?? '').trim();
  let dir = String(hit?.dir ?? '').trim();
  let manifest = null;
  if (!dir && typeof characterPaths === 'function') {
    try { dir = String(characterPaths(wanted)?.dir ?? '').trim(); } catch { dir = ''; }
  }
  if (typeof readManifest === 'function') {
    try { manifest = readManifest(wanted); } catch { manifest = null; }
    // 有角色清单读取器时，“存在”以 character.json 为准（目录还在但角色被归档/删掉 → 回退）。
    if (!manifest) return kept;
    if (!name) name = String(manifest?.name ?? '').trim();
  }
  if (!dir) return kept;
  const resolved = plainCharacter({ id: wanted, name: name || wanted, dir });
  if (!resolved) return kept;
  // 前台角色沿用镜像里的 epoch（QQ 会话失效判定仍按角色切换 epoch 走）。
  if (stored?.epoch !== undefined) resolved.epoch = stored.epoch;
  // 保留镜像里的 version/switchedAt 等字段（桥接/脚本按旧契约读 current.json 时零差异）。
  return { ...(kept || {}), ...resolved };
}

/**
 * 读盘版解析：桥接 / 宿主 / 后台脚本共用的唯一入口。
 * `fleetFile` 缺失/坏 JSON 时 `fleet` 传 null → 逐字沿用旧的 current.json 行为。
 */
export function readIdentityCharacter({
  current = null, fleetFile = '', characters = [], characterPaths = null, readManifest = null,
} = {}) {
  const raw = readFleetDocument(fleetFile);
  return resolveIdentity({
    current,
    fleet: raw.ok ? raw.doc : null,
    characters,
    characterPaths,
    readManifest,
  });
}
