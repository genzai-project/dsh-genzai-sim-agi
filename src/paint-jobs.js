/**
 * @file src/paint-jobs.js
 * @role 画画任务队列的纯逻辑（P43-R5）：任务状态、幂等 key、重启恢复、队列视图
 * @exports PAINT_JOB_STATUSES, PAINT_TERMINAL_STATUSES, PAINT_ACTIVE_STATUSES,
 *          paintJobKey, recoverPaintJobs, normalizeJobEntry, jobPublicView, paintQueueView
 * @depends node:crypto、./paint-media.js
 * @note 纯函数（key 用 sha1）；不读配置、不写文件。任务记录不存 prompt/歌词正文，
 *       只存参数指纹与结果；正文在成片 sidecar 里。
 */
import { createHash } from 'node:crypto';
import { normalizePaintKind, paintMediaTypeOf } from './paint-media.js';

export const PAINT_JOB_STATUSES = Object.freeze([
  'queued', 'running', 'done', 'failed', 'cancelled', 'interrupted',
]);

export const PAINT_ACTIVE_STATUSES = Object.freeze(['queued', 'running']);

export const PAINT_TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'cancelled', 'interrupted']);

const KEY_FIELDS = Object.freeze([
  'kind', 'prompt', 'negative', 'style', 'model', 'mode', 'size', 'count', 'seed', 'scale',
  'seconds', 'instrumental', 'lyrics', 'duration', 'bpm', 'language', 'keyscale', 'gender',
  'precision', 'params', 'outpaint', 'angle', 'autoUpscale', 'images', 'mask',
]);

function shortHash(text) {
  return createHash('sha1').update(String(text)).digest('hex').slice(0, 12);
}

function stableValue(value, seen = new Set()) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return `buf:${value.length}:${shortHash(value)}`;
  if (Array.isArray(value)) return value.map((item) => stableValue(item, seen));
  if (typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const item = stableValue(value[key], seen);
      if (item !== undefined) out[key] = item;
    }
    seen.delete(value);
    return out;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  return String(value);
}

/**
 * 幂等 key：只有带 commandId 才算（页面/工具手点的单不合并）。
 * 同一 commandId + 同一组参数 → 同一个 key；seed 不同 → 不同 key。
 */
export function paintJobKey(input = {}) {
  const commandId = String(input?.commandId ?? '').trim();
  if (!commandId) return '';
  const characterId = String(input?.characterId ?? '').trim();
  const material = { commandId, kind: normalizePaintKind(input?.kind) || String(input?.kind ?? 'image') };
  // P59-R14：命令 id 是每角色目录内自增、跨角色可能重号；带 characterId 才不会把 B 的单
  // 误判成 A 已完成而直接回 A 的产物（旧任务没有 characterId，key 保持不变）。
  if (characterId) material.characterId = characterId;
  for (const key of KEY_FIELDS) {
    if (key === 'kind') continue;
    if (input[key] !== undefined) material[key] = input[key];
  }
  return shortHash(JSON.stringify(stableValue(material)));
}

/** 单条任务记录的规范形状；坏状态一律当 interrupted。 */
export function normalizeJobEntry(raw = {}, now = Date.now()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const kind = normalizePaintKind(src.kind) || 'image';
  const status = PAINT_JOB_STATUSES.includes(src.status) ? src.status : 'interrupted';
  const rawMedia = String(src.mediaType ?? '').trim().toLowerCase();
  const entry = {
    ...src,
    id: String(src.id ?? ''),
    kind,
    mediaType: ['image', 'video', 'music'].includes(rawMedia) ? rawMedia : paintMediaTypeOf(kind),
    status,
    key: String(src.key ?? ''),
    commandId: String(src.commandId ?? ''),
    // P58-R12：这段任务是谁派的。旧任务没有这个字段（空串）= 当时的当前角色。
    characterId: String(src.characterId ?? '').slice(0, 80),
    enqueuedAt: Number(src.enqueuedAt) || 0,
    startedAt: Number(src.startedAt) || 0,
    ms: Math.max(0, Number(src.ms) || 0),
    files: Array.isArray(src.files) ? src.files.filter(Boolean).slice(0, 12).map(String) : [],
  };
  if (src.abandoned === true) entry.abandoned = true;
  else delete entry.abandoned;
  if (src.error) entry.error = String(src.error).slice(0, 300);
  else delete entry.error;
  if (src.code) entry.code = String(src.code).slice(0, 60);
  else delete entry.code;
  if (!Number.isFinite(Number(src.progress))) delete entry.progress;
  if (status === 'interrupted' && !Number(src.interruptedAt)) {
    entry.interruptedAt = now;
    entry.code = entry.code || 'PAINT_INTERRUPTED';
    entry.error = entry.error || '上次任务中断（不会自动重跑）';
  }
  return entry;
}

/**
 * 载入 jobs.json 时调用：上次没跑完的 queued/running 一律标 interrupted，不自动重跑。
 * @returns {{items:object[], interrupted:number}}
 */
export function recoverPaintJobs(items, { now = Date.now() } = {}) {
  const list = Array.isArray(items) ? items.filter((item) => item && item.id) : [];
  let interrupted = 0;
  const next = list.map((raw) => {
    const entry = normalizeJobEntry(raw, now);
    if (PAINT_ACTIVE_STATUSES.includes(entry.status)) {
      interrupted += 1;
      return {
        ...entry,
        status: 'interrupted',
        interruptedAt: now,
        code: 'PAINT_INTERRUPTED',
        error: '上次任务中断（不会自动重跑）',
      };
    }
    return entry;
  });
  return { items: next, interrupted };
}

/** 给状态/队列用的精简视图（不带 prompt/歌词，不带 artifacts 细节）。 */
export function jobPublicView(raw = {}) {
  const entry = normalizeJobEntry(raw);
  const view = {
    id: entry.id,
    kind: entry.kind,
    mediaType: entry.mediaType,
    status: entry.status,
    commandId: entry.commandId,
    enqueuedAt: entry.enqueuedAt,
    startedAt: entry.startedAt,
    ms: entry.ms,
  };
    if (entry.characterId) view.characterId = entry.characterId;
    // P80-S8：视频任务已解析的引擎（auto 最终选了 comfyui/tela）；没有就不写，页面不猜。
    if (entry.engine) view.engine = String(entry.engine).slice(0, 16);
    if (entry.abandoned) view.abandoned = true;
  if (Number(entry.progress) > 0) view.progress = Math.min(1, Number(entry.progress));
  if (entry.files.length) view.files = entry.files.slice(0, 8);
  if (entry.error) view.error = entry.error;
  if (entry.code) view.code = entry.code;
  if (entry.model) view.model = String(entry.model).slice(0, 80);
  if (Number(entry.seed) > 0) view.seed = Number(entry.seed);
  return view;
}

/** 队列快照：running 带已用时/进度，pending 带每条的简要信息。 */
export function paintQueueView({ running = null, pending = [], maxQueue = 3, now = Date.now() } = {}) {
  const pendingItems = (Array.isArray(pending) ? pending : [])
    .map((item) => jobPublicView(item))
    .filter((item) => item.id);
  let run = null;
  if (running) {
    run = jobPublicView(running);
    if (Number(run.startedAt) > 0) run.elapsedMs = Math.max(0, Number(now) - Number(run.startedAt));
  }
  return {
    running: run,
    pending: pendingItems.length,
    pendingItems,
    maxQueue: Math.max(1, Number(maxQueue) || 3),
  };
}
