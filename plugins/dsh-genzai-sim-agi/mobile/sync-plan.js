/**
 * @file mobile/sync-plan.js
 * @role P59-R7 离线重连的纯逻辑：同步哪些角色、每个角色各自的游标、去重排序、未读判定。
 * @exports charactersToSync, applyStatusRows, planSync, mergeRecords, shouldMarkUnread, messageOrderKey
 * @deps 无（纯函数；浏览器与 Node 测试共用）
 * @note 手机端离线只读：重连时按**每个角色自己的游标**增量 sync，不拿别人的 lastRecordId 兜底；
 *       同一 id 只保留一条（更新字段不换位置），避免重连/广播重复上屏。
 * @note P63-R1：**游标只能由真正交付的记录推进**。status 行的 `lastMessageId` 只是"最新一条"，
 *       不写游标（`applyStatusRows`）；`planSync` 的 nextCursor 以本次交付的最后一条为准，
 *       记录为空但服务端已更新时由调用方整窗补拉一次（`refetchFull`）。
 */

/** 排序键：优先 at（毫秒），at 坏掉才用 order，最后用 id 兜底稳定。 */
export function messageOrderKey(record) {
  const at = Date.parse(String(record?.at || ''));
  if (Number.isFinite(at) && at > 0) return at;
  const order = Number(record?.order);
  if (Number.isFinite(order) && order > 0) return order;
  return 0;
}

function recordId(record) {
  return String(record?.id || '');
}

function compareRecords(a, b) {
  const diff = messageOrderKey(a) - messageOrderKey(b);
  if (diff !== 0) return diff;
  return recordId(a).localeCompare(recordId(b));
}

/**
 * 重连要同步的角色列表：有名册用名册（保留名册顺序、去重）；没有名册就用当前角色。
 * @param {{characters?:object[], activeCharacterId?:string, fallbackCharacterId?:string}} input
 * @returns {string[]}
 */
export function charactersToSync({ characters = [], activeCharacterId = '', fallbackCharacterId = '' } = {}) {
  const out = [];
  const push = (value) => {
    const id = String(value || '').trim();
    if (!id || out.includes(id)) return;
    out.push(id);
  };
  for (const row of Array.isArray(characters) ? characters : []) push(row?.id);
  if (!out.length) push(activeCharacterId);
  if (!out.length) push(fallbackCharacterId);
  return out;
}

/**
 * P63-R1：status 行 → 名册 + 最后一句预览。
 * **不写游标**：服务端 `lastMessageId` 是"最新一条"，拿它当已同步位置会让随后的 sync 跳过中间那段。
 * 没有本地游标时保持空，让 sync 自己拉最近窗口。
 * @param {{characters?:object[], activeCharacterId?:string, cursors?:object}} input
 * @returns {{characters:object[], previews:object, serverLastIds:object, activeCharacterId:string,
 *   cursors:object}} cursors 原样返回（同一份值），便于调用方/测试断言"status 不动游标"。
 */
export function applyStatusRows({ characters = [], activeCharacterId = '', cursors = {} } = {}) {
  const rows = [];
  const previews = {};
  const serverLastIds = {};
  for (const raw of Array.isArray(characters) ? characters : []) {
    const id = String(raw?.id || '').trim();
    if (!id) continue;
    rows.push({ ...raw, id });
    const preview = raw?.lastMessage && typeof raw.lastMessage === 'object' && raw.lastMessage.id
      ? raw.lastMessage : null;
    if (preview) previews[id] = preview;
    const lastId = String(raw?.lastMessageId || preview?.id || '');
    if (lastId) serverLastIds[id] = lastId;
  }
  return {
    characters: rows,
    previews,
    serverLastIds,
    activeCharacterId: String(activeCharacterId || ''),
    cursors: { ...(cursors && typeof cursors === 'object' ? cursors : {}) },
  };
}

/**
 * 一个角色的 sync 回包 → 要落库/上屏的记录 + 新游标。
 * 记录缺 characterId 时按请求的角色补；同 id 只留最后一条（去重）；按 at + id 稳定排序。
 * P63-R1：`nextCursor` 只认**本次交付的最后一条**，不用服务端 `lastMessageId` 兜底
 * （记录为空但服务端已更新 = 窗口被跳/被截，保留本地游标并让调用方整窗补拉）。
 * @param {{characterId?:string, since?:string, records?:object[], lastMessageId?:string,
 *   cursors?:object}} input
 * @returns {{characterId:string, since:string, records:object[], nextCursor:string,
 *   lastMessage:object|null, serverLastId:string, refetchFull:boolean}}
 */
export function planSync({ characterId = '', since = '', records = [], lastMessageId = '', cursors = {} } = {}) {
  const id = String(characterId || '').trim();
  const seen = new Set();
  const indexById = new Map();
  const clean = [];
  for (const record of Array.isArray(records) ? records : []) {
    const rid = recordId(record);
    if (!rid) continue;
    const shaped = { ...record, characterId: String(record.characterId || id) };
    if (seen.has(rid)) {
      // 同 id 只留一条，后到的覆盖先到的（服务端重发/补发以最新为准）。
      clean[indexById.get(rid)] = shaped;
      continue;
    }
    seen.add(rid);
    indexById.set(rid, clean.length);
    clean.push(shaped);
  }
  clean.sort(compareRecords);
  const previous = String(cursors?.[id] || since || '');
  const delivered = clean.length ? clean[clean.length - 1] : null;
  const deliveredId = delivered ? recordId(delivered) : '';
  const serverLast = String(lastMessageId || '');
  // 只有真正交付了记录才前进；没交付时游标原地不动。
  const nextCursor = deliveredId || previous;
  // 没交付但服务端最新 id 已经和本地游标不同 → 窗口被跳/被截，调用方应整窗补拉一次。
  const refetchFull = !deliveredId && Boolean(serverLast) && serverLast !== previous;
  return {
    characterId: id,
    since: String(since || ''),
    records: clean,
    nextCursor,
    lastMessage: delivered,
    serverLastId: serverLast,
    refetchFull,
  };
}

/**
 * 合并上屏记录：按 id 去重（已有记录原地更新字段），按时间/order 稳定排序。
 * @param {object[]} existing
 * @param {object[]} incoming
 * @returns {object[]}
 */
export function mergeRecords(existing = [], incoming = []) {
  const byId = new Map();
  const order = [];
  const put = (record) => {
    const id = recordId(record);
    if (!id) return;
    const hit = byId.get(id);
    if (hit) { Object.assign(hit, record); return; }
    const copy = { ...record };
    byId.set(id, copy);
    order.push(copy);
  };
  for (const record of Array.isArray(existing) ? existing : []) put(record);
  for (const record of Array.isArray(incoming) ? incoming : []) put(record);
  order.sort(compareRecords);
  return order;
}

/** 只有「不是当前打开的房间」才加未读；自己房间不重复加。 */
export function shouldMarkUnread({ activeRoom = false, recordCharacterId = '', activeCharacterId = '' } = {}) {
  if (activeRoom) return false;
  const target = String(recordCharacterId || activeCharacterId || '');
  return Boolean(target) && target === String(activeCharacterId || '');
}
