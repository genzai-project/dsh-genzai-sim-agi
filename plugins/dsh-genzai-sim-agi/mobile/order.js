/**
 * @file mobile/order.js
 * @role P65-R4 首页混排顺序：房间 key（私聊 c:<角色id> / 群聊 g:<房间id>）、
 *       本机自定义顺序的收敛与合并（纯函数，可离线单测）。
 * @exports ROOM_ORDER_LIMIT, roomKeyOf, normalizeRoomOrder, activityOf, mergeRoomOrder
 * @deps 无（不碰 DOM/网络/IndexedDB）
 * @note ① 顺序只存这台手机（settings.roomOrder）；失效项自动收敛、重复项只留第一次；
 *       ② 缺省项按最后活动时间倒序补在末尾；时间相同按 key 稳定排序（不随机跳）；
 *       ③ 列表本身仍是「最后活动倒序」，自定义顺序只是覆盖——不会把旧会话永远顶在最上面
 *          （用户拖过之后就是用户说的算）。
 */

/** 本机最多记多少个房间顺序（防止 settings 无限膨胀）。 */
export const ROOM_ORDER_LIMIT = 200;

/** 私聊 → `c:<characterId>`；群聊 → `g:<roomId>`。 */
export function roomKeyOf(room) {
  const value = room && typeof room === 'object' ? room : {};
  const id = String(value.characterId || value.id || '').trim();
  if (!id) return '';
  return value.kind === 'group' ? `g:${id}` : `c:${id}`;
}

/**
 * 收敛顺序：只留合法、非空、够短、不重复的 key；超过上限截断。
 * @param {string[]} order
 * @param {Iterable<string>|Set<string>} validIds
 * @returns {string[]}
 */
export function normalizeRoomOrder(order, validIds) {
  const valid = validIds instanceof Set ? validIds : new Set(Array.isArray(validIds) ? validIds : []);
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(order) ? order : []) {
    const key = String(raw ?? '').trim();
    if (!key || key.length > 160) continue;
    if (!valid.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= ROOM_ORDER_LIMIT) break;
  }
  return out;
}

/** 房间最后活动时间（毫秒）；没有时间返回 0，排到最后。 */
export function activityOf(room) {
  const value = room && typeof room === 'object' ? room : {};
  const candidates = [
    value.lastMessage?.at,
    value.updatedAt,
    value.lastAt,
    value.createdAt,
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const at = typeof raw === 'number' ? raw : Date.parse(String(raw));
    if (Number.isFinite(at) && at > 0) return at;
  }
  return 0;
}

/**
 * 合并：先按本机顺序，缺省项按最后活动时间倒序补在后面。
 * - 输入里同 key 重复 → 只保留第一次出现（避免重复卡片）；
 * - 空 key 的行丢弃；
 * - order 里失效/重复的项自动收敛，不改调用方数组。
 * @param {object[]} rooms
 * @param {string[]} order
 * @returns {object[]}
 */
export function mergeRoomOrder(rooms, order) {
  const list = Array.isArray(rooms) ? rooms : [];
  const byKey = new Map();
  const keys = [];
  for (const room of list) {
    const key = roomKeyOf(room);
    if (!key || byKey.has(key)) continue;
    byKey.set(key, room);
    keys.push(key);
  }
  const ordered = normalizeRoomOrder(order, new Set(keys));
  const rank = new Map(ordered.map((key, index) => [key, index]));
  const missing = keys
    .filter((key) => !rank.has(key))
    .sort((left, right) => {
      const diff = activityOf(byKey.get(right)) - activityOf(byKey.get(left));
      return diff !== 0 ? diff : left.localeCompare(right);
    });
  return [...ordered, ...missing].map((key) => byKey.get(key)).filter(Boolean);
}
