/**
 * @file mobile/works-view.js
 * @role P65-R11 作品页的纯逻辑：类型/角色/月份/分组组合筛选、计数、空态、排序、
 *       下载文件名清洗与下载方式决策、播放器上一首/下一首与进度。
 * @exports WORKS_TYPES, TYPE_NAMES, UNASSIGNED, UNASSIGNED_KEY, monthOf, monthLabel,
 *          normalizeRoster, characterOf, characterOptions, monthOptions, filterWorks,
 *          countsByType, emptyStateOf, sortWorks, downloadExtension, downloadFileName,
 *          downloadPlan, neighborIndex, formatDuration, progressPercent, artistOf
 * @deps 无（不碰 DOM/网络/IndexedDB；chips 的 DOM 在 pages/works.js）
 * @note ① 角色只按 `work.character` 名字**唯一匹配**名册；重名/无名字/名册里没有 → 归「未归属」，
 *       绝不硬塞给某个角色（与 P59-R5 资料页「最近作品」同一口径）；
 *       ② 月份从 `at` 取本地时区 `YYYY-MM`；坏时间归空，不参与月份筛选；
 *       ③ 下载文件名去掉 Windows/安卓都不允许的 `\\/:*?"<>|` 与控制字符，最长 80 字，
 *       下载方式优先壳桥（GenzaiShell），否则 `<a download>`；
 *       ④ 所有函数不改入参，返回新数组/新对象，便于单测。
 */

export const WORKS_TYPES = Object.freeze(['image', 'video', 'music']);
export const TYPE_NAMES = Object.freeze({ image: '画', video: '视频', music: '音乐' });
export const UNASSIGNED = '未归属';
/** 「未归属」筛选键：正常角色名不可能含 NUL，用来和「全部角色」（空串）区分。 */
export const UNASSIGNED_KEY = '\u0000none';

const NAME_MAX = 80;
const FILE_NAME_MAX = 80;

function oneLine(value, max = NAME_MAX) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join('') : points.join('');
}

function timeOf(value) {
  if (value === undefined || value === null || value === '') return 0;
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? at : 0;
}

/** 本地时区月份键 `YYYY-MM`；坏时间返回空串。 */
export function monthOf(at) {
  const ms = timeOf(at);
  if (!ms) return '';
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${date.getFullYear()}-${month}`;
}

/** `2026-12` → `2026 年 12 月`；坏键原样返回。 */
export function monthLabel(month) {
  const key = String(month ?? '');
  const m = /^(\d{4})-(\d{2})$/.exec(key);
  if (!m) return key;
  return `${m[1]} 年 ${Number(m[2])} 月`;
}

/** 名册名（**保留重名**；去空、去控制字符），重名判定要靠这个。 */
function rosterNamesOf(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const name = oneLine(typeof raw === 'string' ? raw : raw?.name ?? raw?.displayName, NAME_MAX);
    if (!name) continue;
    out.push(name);
  }
  return out;
}

/** 名册归一（展示用）：去空、去重、保留顺序。 */
export function normalizeRoster(list) {
  const out = [];
  for (const name of rosterNamesOf(list)) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** 作品的角色名：只有名册里**唯一**匹配同一个名字时才认，否则空串（= 未归属）。 */
export function characterOf(item, roster) {
  const name = oneLine(item?.character, NAME_MAX);
  if (!name) return '';
  const names = rosterNamesOf(roster);
  const hits = names.filter((entry) => entry === name).length;
  return hits === 1 ? name : '';
}

/** 作品列表按时间倒序（坏时间排最后；同时间按 id 倒序，稳定）。 */
export function sortWorks(items) {
  return (Array.isArray(items) ? items : []).slice().sort((a, b) => {
    const left = timeOf(a?.at);
    const right = timeOf(b?.at);
    if (right !== left) return right - left;
    return String(b?.id ?? '').localeCompare(String(a?.id ?? ''));
  });
}

/**
 * 角色筛选 chip：名册里唯一的角色名（按作品数从多到少，再按名字），最后是「未归属」。
 * @param {object[]} items
 * @param {string[]} roster
 * @returns {{value:string,label:string,count:number}[]}
 */
export function characterOptions(items, roster) {
  const raw = Array.isArray(roster) ? roster : [];
  const counts = new Map();
  let orphan = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.hidden === true) continue;
    const name = characterOf(item, raw);
    if (!name) { orphan += 1; continue; }
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const rows = [...counts.entries()]
    .map(([value, count]) => ({ value, label: value, count }))
    .sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label));
  if (orphan > 0) rows.push({ value: UNASSIGNED_KEY, label: UNASSIGNED, count: orphan });
  return rows;
}

/** 月份 chip：按时间倒序；只列有作品的月份。 */
export function monthOptions(items) {
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.hidden === true) continue;
    const month = monthOf(item?.at);
    if (month) seen.add(month);
  }
  return [...seen].sort((a, b) => b.localeCompare(a)).map((value) => ({ value, label: monthLabel(value) }));
}

/** 分组 chip（R12 用 item.groups；旧后端没有这个字段时是空数组）。 */
export function groupIdsOf(item) {
  const list = Array.isArray(item?.groups) ? item.groups : [];
  const out = [];
  for (const raw of list) {
    const id = String(raw ?? '').trim();
    if (!id || id.length > 40 || out.includes(id)) continue;
    out.push(id);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * 组合筛选：类型 + 角色 + 月份 + 分组；隐藏（回收站）永远不进主列表。
 * @param {object[]} items
 * @param {{type?:string, character?:string, month?:string, group?:string, roster?:string[]}} [filter]
 */
export function filterWorks(items, filter = {}) {
  const type = WORKS_TYPES.includes(filter?.type) ? filter.type : '';
  const character = String(filter?.character ?? '');
  const month = String(filter?.month ?? '');
  const group = String(filter?.group ?? '');
  const roster = Array.isArray(filter?.roster) ? filter.roster : [];
  return (Array.isArray(items) ? items : []).filter((item) => {
    if (item?.hidden === true) return false;
    if (type && item?.type !== type) return false;
    if (character) {
      const name = characterOf(item, roster);
      if (character === UNASSIGNED_KEY) { if (name) return false; }
      else if (name !== character) return false;
    }
    if (month && monthOf(item?.at) !== month) return false;
    if (group && !groupIdsOf(item).includes(group)) return false;
    return true;
  });
}

/**
 * 三个类型 tab 的计数：在**其它筛选**（角色/月份/分组）的基础上算，类型本身不算，
 * 这样切换类型时数字是「组合过滤后的真实数量」。
 */
export function countsByType(items, filter = {}) {
  const roster = Array.isArray(filter?.roster) ? filter.roster : [];
  const counts = { image: 0, video: 0, music: 0, total: 0 };
  for (const item of filterWorks(items, { ...filter, type: '', roster })) {
    const type = WORKS_TYPES.includes(item?.type) ? item.type : 'image';
    counts[type] += 1;
    counts.total += 1;
  }
  return counts;
}

/**
 * 空态（三种）：一台新手机还没作品 / 当前类型没有 / 当前筛选或分组没有。
 * @param {{allItems:object[], visibleItems:object[], filter?:object}} input
 * @returns {{title:string, note:string, kind:'none'|'type'|'filter'}}
 */
export function emptyStateOf({ allItems = [], visibleItems = [], filter = {} } = {}) {
  const all = (Array.isArray(allItems) ? allItems : []).filter((item) => item?.hidden !== true);
  const visible = Array.isArray(visibleItems) ? visibleItems : [];
  if (visible.length > 0) return { title: '', note: '', kind: 'none' };
  if (all.length === 0) {
    return {
      title: 'ta 还没做过东西',
      note: 'ta 画画、剪视频或写歌之后，会出现在这里。',
      kind: 'none',
    };
  }
  const type = WORKS_TYPES.includes(filter?.type) ? filter.type : '';
  const hasOther = Boolean(filter?.character || filter?.month || filter?.group);
  const inType = all.filter((item) => !type || item?.type === type);
  if (!hasOther) {
    return {
      title: '这一类还没有',
      note: type ? `还没有${TYPE_NAMES[type] || '作品'}；切到别的分类看看。` : '切到别的分类看看。',
      kind: 'type',
    };
  }
  if (filter?.group) {
    const groupName = String(filter?.groupName ?? '').trim();
    return {
      title: '这个分组还没有',
      note: groupName ? `「${groupName}」里还没有作品；从作品里点「放进分组」加进来。` : '这个分组里还没有作品；换个分组或清除筛选。',
      kind: 'filter',
    };
  }
  return {
    title: '这样筛还没有',
    note: inType.length ? '换个角色或月份试试；作品还在，只是这次没筛到。' : '换个筛选试试；作品还在。',
    kind: 'filter',
  };
}

const MIME_EXT = Object.freeze({
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/mp4': 'm4a',
});

const TYPE_EXT = Object.freeze({ image: 'png', video: 'mp4', music: 'mp3' });

/** 下载扩展名：优先真实 mime，其次类型默认。 */
export function downloadExtension({ type = '', mime = '' } = {}) {
  const byMime = MIME_EXT[String(mime).toLowerCase()];
  if (byMime) return byMime;
  return TYPE_EXT[String(type)] || 'bin';
}

/**
 * 下载文件名：`标题.扩展名`，清洗 `\\/:*?"<>|` 与控制字符，最长 80 字；
 * 标题已带同一个扩展名时不重复。
 */
export function downloadFileName({ title = '', type = '', mime = '' } = {}) {
  const ext = downloadExtension({ type, mime });
  let base = String(title ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const suffix = `.${ext}`;
  if (base.toLowerCase().endsWith(suffix)) base = base.slice(0, -suffix.length).trim();
  base = base.replace(/^[.\s]+|[.\s]+$/g, '');
  const points = Array.from(base);
  if (points.length > FILE_NAME_MAX) base = points.slice(0, FILE_NAME_MAX).join('');
  return `${base || 'ta 想给你的作品'}${suffix}`;
}

/** 下载方式：安卓壳桥优先，其次浏览器 blob 的 `<a download>`；都没有就不下。 */
export function downloadPlan({ bridge = false, hasUrl = false, bytes = 0 } = {}) {
  if (!(Number(bytes) > 0) && !hasUrl) return 'none';
  return bridge ? 'shell' : 'anchor';
}

/** 上一首/下一首：到边界返回 -1（不循环、不跳过没有媒体的条目由页面自己决定）。 */
export function neighborIndex(index, length, step) {
  const size = Number(length) || 0;
  const at = Number(index);
  if (!Number.isFinite(at) || at < 0 || at >= size) return -1;
  const next = at + (Number(step) < 0 ? -1 : 1);
  return next >= 0 && next < size ? next : -1;
}

/** 媒体时长 → `mm:ss`（没有/坏值给 `--:--`；秒向下取整，和常见播放器一致）。 */
export function formatDuration(ms) {
  const total = Math.floor((Number(ms) || 0) / 1000);
  if (!Number.isFinite(total) || total <= 0) return '--:--';
  const minutes = Math.floor(total / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

/** 进度百分比 0–100（坏值给 0；超过时长按 100）。 */
export function progressPercent(positionMs, durationMs) {
  const total = Number(durationMs) || 0;
  if (total <= 0) return 0;
  const position = Math.max(0, Number(positionMs) || 0);
  return Math.min(100, Math.round((position / total) * 100));
}

/** 播放条上的角色名：作品只有名字串；没有就写「她」。 */
export function artistOf(item) {
  return oneLine(item?.character, 40) || 'ta';
}
