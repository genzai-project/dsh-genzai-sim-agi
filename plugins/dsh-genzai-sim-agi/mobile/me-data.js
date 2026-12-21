/**
 * @file mobile/me-data.js
 * @role P65-R6 「我的」三入口的本机数据纯逻辑：收藏（去重/上限/排序）、相册分组、下载记录、
 *       作品媒体归一。全部纯函数，可离线单测。
 * @exports FAVORITES_MAX, DOWNLOADS_MAX, favoriteKeyOf, normalizeFavorite, normalizeFavorites,
 *          addFavorite, removeFavorite, albumGroups, normalizeDownloads, filesOfWorks
 * @deps 无（不碰 DOM/网络/IndexedDB）
 * @note ① 收藏只存本机 `settings.favorites`（{kind:'message'|'work', id, characterId, at, text|title}）；
 *       ② 上限 500、按 kind+id 去重、按时间倒序；取消收藏只移本机记录，不删消息/作品；
 *       ③ 相册只吃「带 image 的记录 + 本机缩略图」，没有缩略图也保留位置（不裂图）。
 */

export const FAVORITES_MAX = 500;
export const DOWNLOADS_MAX = 200;
const TEXT_MAX = 200;
const ID_MAX = 128;

function safeText(value, max = TEXT_MAX) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join('') : points.join('');
}

function timeOf(value) {
  if (value === undefined || value === null || value === '') return 0;
  const at = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(at) && at > 0 ? at : 0;
}

/** 收藏唯一键：kind + id（同一条消息/作品只收藏一次）。 */
export function favoriteKeyOf(item) {
  const kind = item?.kind === 'work' ? 'work' : item?.kind === 'message' ? 'message' : '';
  const id = safeText(item?.id, ID_MAX);
  return kind && id ? `${kind}:${id}` : '';
}

/** 单条收藏归一；不合法返回 null。 */
export function normalizeFavorite(item) {
  const key = favoriteKeyOf(item);
  if (!key) return null;
  const kind = item.kind === 'work' ? 'work' : 'message';
  const text = safeText(item.text);
  const title = safeText(item.title);
  return {
    kind,
    id: safeText(item.id, ID_MAX),
    characterId: safeText(item.characterId, 80),
    at: timeOf(item.at),
    ...(kind === 'message' ? { text } : { title }),
  };
}

/** 收藏列表：去重（同 key 以先出现的为准）、按时间倒序、上限 500。 */
export function normalizeFavorites(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const item = normalizeFavorite(raw);
    if (!item) continue;
    const key = favoriteKeyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= FAVORITES_MAX) break;
  }
  out.sort((a, b) => (b.at - a.at) || favoriteKeyOf(a).localeCompare(favoriteKeyOf(b)));
  return out;
}

/** 加一条收藏：同 key 覆盖位置（最新在前），去重、上限。 */
export function addFavorite(list, item) {
  const next = normalizeFavorite(item);
  if (!next) return normalizeFavorites(list);
  const key = favoriteKeyOf(next);
  const rest = normalizeFavorites(list).filter((row) => favoriteKeyOf(row) !== key);
  return [next, ...rest].slice(0, FAVORITES_MAX);
}

/** 取消收藏：只移本机记录。 */
export function removeFavorite(list, target) {
  const key = favoriteKeyOf(target);
  if (!key) return normalizeFavorites(list);
  return normalizeFavorites(list).filter((row) => favoriteKeyOf(row) !== key);
}

/**
 * 相册分组：按角色/群分组，组内按时间倒序，组间按最新一张倒序。
 * @param {{characterId:string, characterName?:string, kind?:string, messageId?:string, at?:string, url?:string}[]} items
 */
export function albumGroups(items) {
  const byId = new Map();
  for (const raw of Array.isArray(items) ? items : []) {
    const characterId = safeText(raw?.characterId, 80);
    const messageId = safeText(raw?.messageId, ID_MAX);
    if (!characterId || !messageId) continue;
    const at = timeOf(raw.at);
    const row = {
      characterId,
      messageId,
      at,
      url: String(raw.url || ''),
      name: safeText(raw.characterName, 40) || (raw.kind === 'group' ? '群聊' : 'ta'),
      kind: raw.kind === 'group' ? 'group' : 'private',
    };
    if (!byId.has(characterId)) byId.set(characterId, { characterId, name: row.name, kind: row.kind, items: [] });
    byId.get(characterId).items.push(row);
  }
  const groups = [...byId.values()];
  for (const group of groups) {
    group.items.sort((a, b) => (b.at - a.at) || a.messageId.localeCompare(b.messageId));
    group.count = group.items.length;
    group.latestAt = group.items.length ? group.items[0].at : 0;
  }
  groups.sort((a, b) => (b.latestAt - a.latestAt) || a.characterId.localeCompare(b.characterId));
  return groups;
}

/** 本机下载记录：合法字段、去重（id）、时间倒序、上限 200。 */
export function normalizeDownloads(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const id = safeText(raw?.id, ID_MAX);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: safeText(raw?.name, 120) || '文件',
      type: safeText(raw?.type, 20),
      bytes: Math.max(0, Math.round(Number(raw?.bytes) || 0)),
      at: timeOf(raw?.at),
    });
    if (out.length >= DOWNLOADS_MAX) break;
  }
  out.sort((a, b) => (b.at - a.at) || a.id.localeCompare(b.id));
  return out;
}

/** P65-R11：加一条本机下载记录（新的在前、按 id 去重、上限 200；不存 blob URL/路径）。 */
export function addDownloadRecord(list, entry) {
  const next = normalizeDownloads([entry, ...normalizeDownloads(list)]);
  return next.slice(0, DOWNLOADS_MAX);
}

/** 作品媒体 → 文件页清单（标题/类型/时间；晚的在前）。 */
export function filesOfWorks(items) {
  const rows = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const id = safeText(raw?.id, ID_MAX);
    if (!id) continue;
    const type = ['image', 'video', 'music'].includes(raw?.type) ? raw.type : 'image';
    rows.push({
      id,
      type,
      title: safeText(raw?.title, 120) || (type === 'video' ? '视频' : type === 'music' ? '音乐' : '画'),
      at: timeOf(raw?.at),
      bytes: Math.max(0, Math.round(Number(raw?.size ?? raw?.bytes) || 0)),
    });
  }
  rows.sort((a, b) => (b.at - a.at) || a.id.localeCompare(b.id));
  return rows;
}
