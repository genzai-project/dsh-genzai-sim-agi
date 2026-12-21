/**
 * @file src/prompt-runtime.js
 * @role 提示词类型 5 的运行时快照（桥接进程内存；不落盘、不写日志）
 * @exports rememberRuntimeSegments, readRuntimeSegment, clearRuntimeSegments, runtimeStats, resetRuntimeStore,
 *          RUNTIME_TTL_MS, RUNTIME_MAX_ENTRIES, RUNTIME_MAX_CHARS
 * @depends 无
 * @note 桥接和插件是两个进程：QQ 在桥接内直接写；主循环/B站/工作由插件 POST
 *       /api/socialV2/prompt-runtime 写进来。home_prompt(read) 只读最近一份。
 * @ai 不要把 text 写日志/落盘；TTL/上限只能收紧不能放宽；key 必须带 characterId 隔离。
 */

export const RUNTIME_TTL_MS = 15 * 60 * 1000;
export const RUNTIME_MAX_ENTRIES = 24;
export const RUNTIME_MAX_CHARS = 16 * 1024;
export const RUNTIME_MAX_TOTAL_CHARS = 256 * 1024;

/** key -> Map<segId, {text, at}> */
const stores = new Map();

function storeKey(characterId, key) {
  return `${String(characterId || '-')}|${String(key || '-')}`;
}

function prune(map, now = Date.now()) {
  for (const [id, entry] of map.entries()) {
    if (!entry || now - Number(entry.at) > RUNTIME_TTL_MS) map.delete(id);
  }
}

function totalChars(map) {
  let total = 0;
  for (const entry of map.values()) total += String(entry?.text ?? '').length;
  return total;
}

function trimToCaps(map) {
  // 先按时间淘汰最旧的；条目数/总字数都收在上限内。
  if (map.size <= RUNTIME_MAX_ENTRIES && totalChars(map) <= RUNTIME_MAX_TOTAL_CHARS) return;
  const sorted = [...map.entries()].sort((a, b) => Number(a[1]?.at ?? 0) - Number(b[1]?.at ?? 0));
  for (const [id] of sorted) {
    if (map.size <= RUNTIME_MAX_ENTRIES && totalChars(map) <= RUNTIME_MAX_TOTAL_CHARS) break;
    map.delete(id);
  }
}

/**
 * 写入本轮运行时快照。entries: [{id, text}]。
 * 空 text/非法 id 跳过；同 id 覆盖；超上限淘汰最旧。
 * @returns {{ok:true, stored:number, skipped:number}}
 */
export function rememberRuntimeSegments(characterId, key, entries, { now = Date.now() } = {}) {
  const mapKey = storeKey(characterId, key);
  let map = stores.get(mapKey);
  if (!map) { map = new Map(); stores.set(mapKey, map); }
  prune(map, now);
  let stored = 0;
  let skipped = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = String(entry?.id ?? '').trim();
    const raw = String(entry?.text ?? '');
    if (!id || !raw.trim()) { skipped += 1; continue; }
    const text = raw.length > RUNTIME_MAX_CHARS ? `${raw.slice(0, RUNTIME_MAX_CHARS)}…` : raw;
    map.set(id, { text, at: now });
    stored += 1;
  }
  trimToCaps(map);
  return { ok: true, stored, skipped };
}

/**
 * 读本轮快照。过期/没有都返回错误码，不编造。
 * @returns {{ok:true, text:string, chars:number, capturedAt:number}|{ok:false, code:string, error:string, hint:string}}
 */
export function readRuntimeSegment(characterId, key, id, { now = Date.now() } = {}) {
  const mapKey = storeKey(characterId, key);
  const map = stores.get(mapKey);
  if (!map) {
    return { ok: false, code: 'PROMPT_RUNTIME_MISSING', error: '这一轮还没有生成这段的运行时快照', hint: '等下一次唤醒后再读，或直接按当前状态判断' };
  }
  const entry = map.get(String(id ?? '').trim());
  if (!entry) {
    prune(map, now);
    return { ok: false, code: 'PROMPT_RUNTIME_MISSING', error: '这一轮还没有生成这段的运行时快照', hint: '等下一次唤醒后再读，或直接按当前状态判断' };
  }
  if (now - Number(entry.at) > RUNTIME_TTL_MS) {
    map.delete(String(id ?? '').trim());
    return { ok: false, code: 'PROMPT_RUNTIME_STALE', error: '这段的运行时快照已过期', hint: '等下一次唤醒后再读' };
  }
  prune(map, now);
  return { ok: true, text: String(entry.text ?? ''), chars: String(entry.text ?? '').length, capturedAt: Number(entry.at) || 0 };
}

/** 清掉某个会话（或某个角色全部）的快照；主循环/B站/工作换任务时用。 */
export function clearRuntimeSegments(characterId, key = '') {
  if (key) {
    stores.delete(storeKey(characterId, key));
    return;
  }
  const prefix = `${String(characterId || '-')}|`;
  for (const mapKey of [...stores.keys()]) {
    if (mapKey.startsWith(prefix)) stores.delete(mapKey);
  }
}

export function runtimeStats() {
  let keys = 0;
  let entries = 0;
  let chars = 0;
  const now = Date.now();
  for (const map of stores.values()) {
    prune(map, now);
    if (!map.size) continue;
    keys += 1;
    entries += map.size;
    chars += totalChars(map);
  }
  return { keys, entries, chars, ttlMs: RUNTIME_TTL_MS };
}

/** 测试用：清空整个内存表。 */
export function resetRuntimeStore() {
  stores.clear();
}
