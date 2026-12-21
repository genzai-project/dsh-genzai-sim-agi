/**
 * @file src/owner-delivery.js
 * @role QQ 交付 · 纯规则（P41-R2）：类型/大小/路径/敏感/artifacts 归一化/清单格式化/限频
 * @exports DELIVERY_KIND_EXTENSIONS, DEFAULT_DELIVERY, deliveryError, normalizeDeliveryConfig,
 *          extensionOf, kindOfFileName, checkType, sizeLimitFor, checkSize, formatBytes,
 *          isSensitivePath, hasSensitiveName, isInsideRoot, checkPathAllowed,
 *          looksLikeImageHead, checkMagic, collectArtifactPaths, artifactCandidates, itemIdOf,
 *          resolveArtifactPath, derivePending, parseItemRef, rateLimit, pushSendTime,
 *          recentDeliveries, formatPendingList, formatReceipt
 * @depends ./tool-result.js（truncateText）, ./sensitive.js（SENSITIVE_RE/SECRET_TOKEN_RE）
 * @note 纯函数、不读磁盘：存在性/realpath/字节数由 owner-delivery-store.js 补。
 *       规矩见 docs/P41-PLAN.md §3.3/§3.4：只发主人私聊、只发命令产物、四道锁写死在代码里。
 * @ai 改这个文件前先看 P41-PLAN 的四道锁；放宽任何一条都要先问主人。
 */
import path from 'node:path';
import { truncateText } from './tool-result.js';
import { SENSITIVE_RE, SECRET_TOKEN_RE } from './sensitive.js';

// ── 类型白名单（问卷 4A：图片/音频/视频/文档/压缩包；其余一律拒）────────────────
export const DELIVERY_KIND_LABELS = Object.freeze({
  image: '图片',
  audio: '音频',
  video: '视频',
  doc: '文档',
  archive: '压缩包',
});

export const DELIVERY_KIND_EXTENSIONS = Object.freeze({
  image: Object.freeze(['.png', '.jpg', '.jpeg', '.webp', '.gif']),
  audio: Object.freeze(['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac', '.amr', '.silk']),
  video: Object.freeze(['.mp4', '.mov', '.m4v', '.webm', '.mkv']),
  doc: Object.freeze(['.docx', '.doc', '.pdf', '.pptx', '.ppt', '.xlsx', '.xls', '.csv']),
  archive: Object.freeze(['.zip', '.7z', '.rar']),
});

const EXT_TO_KIND = new Map();
for (const [kind, list] of Object.entries(DELIVERY_KIND_EXTENSIONS)) {
  for (const ext of list) EXT_TO_KIND.set(ext, kind);
}

// ── 默认配额（问卷 8A/9A：可改参数；这里是出厂值）───────────────────────────────
export const DEFAULT_DELIVERY = Object.freeze({
  enabled: true,
  maxImageBytes: 10 * 1024 * 1024,
  maxVideoBytes: 100 * 1024 * 1024,
  maxFileBytes: 50 * 1024 * 1024,
  maxPer10Min: 3,
  maxPerHour: 10,
  keepRecent: 20,
  pendingTtlDays: 7,
  webImageEnabled: true,
});

const LIMITS = Object.freeze({
  minBytes: 64 * 1024,
  maxBytes: 512 * 1024 * 1024,
  maxPer10Min: 20,
  maxPerHour: 100,
  keepRecentMin: 5,
  keepRecentMax: 200,
  ttlMinDays: 1,
  ttlMaxDays: 30,
  maxListChars: 2000,
});

const HINTS = Object.freeze({
  DELIVERY_DISABLED: '在控制台 QQ 页「交付」卡打开总闸；改完重启桥接/DSH 后生效。',
  DELIVERY_OWNER_ONLY: '交付只能发给主人私聊（private:<主人QQ>）；群聊和非主人私聊一律不发。',
  DELIVERY_NO_OWNER: '先在设置里填管理员 QQ（ownerQQ），再重试。',
  DELIVERY_NO_CHARACTER: '还没有当前角色；先选一个角色卡再发。',
  DELIVERY_ITEM_REQUIRED: '先 qq_send_file(action="list") 看编号，再传 item="1" 或条目 id。',
  DELIVERY_ITEM_NOT_FOUND: '编号可能过期了：重新 action="list" 取最新编号。',
  DELIVERY_FILE_MISSING: '文件已不在原路径（可能被移动/删除）；这条会从清单里消失，重新做一份再发。',
  DELIVERY_TYPE_DENIED: '只允许图片/音频/视频/文档/压缩包；可执行文件、脚本、配置和数据文件一律不发。',
  DELIVERY_TOO_LARGE: '超过这一类的大小上限；调大控制台「交付」卡里的上限，或先压缩再发。',
  DELIVERY_PATH_DENIED: '文件不在允许目录（画画成片目录 / 工作区 _work）内，或属于配置/凭据；不发。',
  DELIVERY_SENSITIVE: '文件名像令牌/凭据；改个名字再发，别把密钥带出去。',
  DELIVERY_ALREADY_SENT: '这件已经发过了；确实要再发一次用 action="resend"。',
  DELIVERY_RATE_LIMITED: '发得太快了；等一会儿再发，或在控制台调大频率上限。',
  DELIVERY_QQ_OFFLINE: 'QQ 网关没连上；桥接会在上线后自动补发一次，别反复重试。',
  DELIVERY_SEND_FAILED: 'QQ 网关拒绝了这次发送；把报错里的话发给主人大致看看，别循环重试。',
  DELIVERY_URL_DENIED: '网图只接受 https 公网图片地址；内网/本机/非图片地址一律不发。',
  DELIVERY_NOT_IMAGE: '这个地址返回的不是图片；换一张直接指向图片的链接。',
});

/** 统一错误形状（code/error/hint），与 bridge 路由风格一致。 */
export function deliveryError(code, message, hint = '', extra = {}) {
  return {
    ok: false,
    code: String(code || 'DELIVERY_FAILED'),
    error: String(message || '交付失败'),
    hint: hint || HINTS[code] || '',
    ...extra,
  };
}

export function errorHint(code) {
  return HINTS[code] || '';
}

// ── 配置归一化 ────────────────────────────────────────────────────────────────
function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** 把 `socialV2.delivery` 的任意输入收敛成合法配置（越界夹紧，不抛错）。 */
export function normalizeDeliveryConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_DELIVERY;
  return {
    enabled: src.enabled !== false,
    maxImageBytes: clampNumber(src.maxImageBytes, d.maxImageBytes, LIMITS.minBytes, LIMITS.maxBytes),
    maxVideoBytes: clampNumber(src.maxVideoBytes, d.maxVideoBytes, LIMITS.minBytes, LIMITS.maxBytes),
    maxFileBytes: clampNumber(src.maxFileBytes, d.maxFileBytes, LIMITS.minBytes, LIMITS.maxBytes),
    maxPer10Min: clampNumber(src.maxPer10Min, d.maxPer10Min, 0, LIMITS.maxPer10Min),
    maxPerHour: clampNumber(src.maxPerHour, d.maxPerHour, 0, LIMITS.maxPerHour),
    keepRecent: clampNumber(src.keepRecent, d.keepRecent, LIMITS.keepRecentMin, LIMITS.keepRecentMax),
    pendingTtlDays: clampNumber(src.pendingTtlDays, d.pendingTtlDays, LIMITS.ttlMinDays, LIMITS.ttlMaxDays),
    webImageEnabled: src.webImageEnabled !== false,
  };
}

// ── 类型与大小 ────────────────────────────────────────────────────────────────
export function extensionOf(name) {
  const base = String(name ?? '').trim();
  if (!base) return '';
  const ext = path.extname(base).toLowerCase();
  return ext.slice(0, 12);
}

export function kindOfFileName(name) {
  return EXT_TO_KIND.get(extensionOf(name)) || '';
}

/** 扩展名白名单检查；返回 {ok:true, kind, ext} 或结构化错误。 */
export function checkType(name) {
  const base = path.basename(String(name ?? '').trim().replace(/[\\/]+$/, ''));
  const ext = extensionOf(base);
  const kind = EXT_TO_KIND.get(ext);
  if (!kind) {
    return deliveryError(
      'DELIVERY_TYPE_DENIED',
      `这个类型不能发：${ext || '没有扩展名'}`,
      HINTS.DELIVERY_TYPE_DENIED,
      { ext, name: base },
    );
  }
  return { ok: true, kind, ext, name: base, label: DELIVERY_KIND_LABELS[kind] };
}

export function sizeLimitFor(kind, config = DEFAULT_DELIVERY) {
  const cfg = normalizeDeliveryConfig(config);
  if (kind === 'image') return cfg.maxImageBytes;
  if (kind === 'video') return cfg.maxVideoBytes;
  return cfg.maxFileBytes;
}

export function checkSize(bytes, kind, config = DEFAULT_DELIVERY) {
  const size = Number(bytes);
  const cfg = normalizeDeliveryConfig(config);
  const limit = sizeLimitFor(kind, cfg);
  if (!Number.isFinite(size) || size <= 0) {
    return deliveryError('DELIVERY_FILE_MISSING', '文件是空的或读不到大小');
  }
  if (size > limit) {
    return deliveryError(
      'DELIVERY_TOO_LARGE',
      `${DELIVERY_KIND_LABELS[kind] || '文件'} ${formatBytes(size)} 超过上限 ${formatBytes(limit)}`,
      HINTS.DELIVERY_TOO_LARGE,
      { bytes: size, limit, kind },
    );
  }
  return { ok: true, bytes: size, limit, kind };
}

export function formatBytes(n) {
  const bytes = Number(n);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}

// ── 路径与敏感 ────────────────────────────────────────────────────────────────
const SENSITIVE_PATH_RULES = Object.freeze([
  /[\\/]data[\\/](config|bridge)\.json$/i,
  /[\\/]data[\\/]state[\\/]/i,
  /[\\/]subsystems[\\/](principals|owner-codes|delivery|handoff|inner-requests)\.json$/i,
  /[\\/]\.dsh[\\/](surfcore|profiles|plugins)[\\/]/i,
  /[\\/]\.git[\\/]/i,
  /\.(key|pem|p12|pfx|env)$/i,
  /[\\/]\.env(\.|$)/i,
  /[\\/]id_(rsa|ed25519)$/i,
]);

/** 配置/凭据/密钥位置：即使落在允许目录里也不发。 */
export function isSensitivePath(target) {
  const abs = path.resolve(String(target ?? ''));
  return SENSITIVE_PATH_RULES.some((re) => re.test(abs));
}

const TOKEN_NAME_RE = new RegExp(SECRET_TOKEN_RE.source, 'i');

/** 文件名（不含目录）像令牌/路径/凭据就拒发。 */
export function hasSensitiveName(name) {
  const base = path.basename(String(name ?? '').trim());
  if (!base) return false;
  return SENSITIVE_RE.test(base) || TOKEN_NAME_RE.test(base);
}

/** 大小写不敏感地判断 target 是否在 root 之内（含 root 本身）。 */
export function isInsideRoot(target, root) {
  const t = path.resolve(String(target ?? ''));
  const r = path.resolve(String(root ?? ''));
  if (!t || !r) return false;
  const tn = t.toLowerCase();
  const rn = r.toLowerCase();
  return tn === rn || tn.startsWith(rn.endsWith(path.sep) ? rn : `${rn}${path.sep}`);
}

/**
 * 路径锁：必须落在允许根内、且不是敏感位置。
 * @param {string} target 绝对或相对路径
 * @param {{roots?:string[], base?:string}} opts
 */
export function checkPathAllowed(target, { roots = [], base = process.cwd() } = {}) {
  const abs = path.resolve(String(base || process.cwd()), String(target ?? ''));
  if (!target) return deliveryError('DELIVERY_PATH_DENIED', '没有文件路径');
  if (isSensitivePath(abs)) {
    return deliveryError('DELIVERY_PATH_DENIED', '这个位置属于配置/凭据，不允许发送', HINTS.DELIVERY_PATH_DENIED);
  }
  const list = (Array.isArray(roots) ? roots : []).map((r) => path.resolve(String(r))).filter(Boolean);
  if (!list.length) {
    return deliveryError('DELIVERY_PATH_DENIED', '没有配置允许目录', '检查画画成片目录与工作区目录配置。');
  }
  if (!list.some((root) => isInsideRoot(abs, root))) {
    return deliveryError(
      'DELIVERY_PATH_DENIED',
      '文件不在允许目录里',
      HINTS.DELIVERY_PATH_DENIED,
      { path: abs },
    );
  }
  return { ok: true, path: abs };
}

// ── 内容魔数（挡“改扩展名”）────────────────────────────────────────────────────
export function looksLikeImageHead(head) {
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head ?? []);
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true; // PNG
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true; // JPEG
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return true; // GIF8
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return true; // RIFF…WEBP
  return false;
}

const ZIP_HEAD = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE_HEAD = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const RAR_HEAD = Buffer.from('Rar!', 'latin1');
const SEVEN_Z_HEAD = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);

function startsWith(head, magic) {
  return Buffer.isBuffer(head) && head.length >= magic.length && head.subarray(0, magic.length).equals(magic);
}

/**
 * 魔数与扩展名一致性检查（只读文件头；图片/Office/PDF/压缩包）。
 * 音频/视频/CSV 容器太杂，不做魔数（类型仍受限）。
 */
export function checkMagic(head, kind, ext) {
  const e = String(ext ?? '').toLowerCase();
  if (kind === 'image') {
    if (!looksLikeImageHead(head)) {
      return deliveryError('DELIVERY_TYPE_DENIED', '扩展名是图片，但文件内容不是图片', HINTS.DELIVERY_TYPE_DENIED);
    }
    return { ok: true };
  }
  if (kind === 'doc') {
    if (e === '.pdf') {
      if (!startsWith(head, Buffer.from('%PDF'))) {
        return deliveryError('DELIVERY_TYPE_DENIED', '扩展名是 PDF，但文件头不是 PDF', HINTS.DELIVERY_TYPE_DENIED);
      }
      return { ok: true };
    }
    if (e === '.docx' || e === '.pptx' || e === '.xlsx') {
      if (!startsWith(head, ZIP_HEAD)) {
        return deliveryError('DELIVERY_TYPE_DENIED', 'Office 新格式文件头不对（应为 ZIP）', HINTS.DELIVERY_TYPE_DENIED);
      }
      return { ok: true };
    }
    if (e === '.doc' || e === '.ppt' || e === '.xls') {
      if (!startsWith(head, OLE_HEAD)) {
        return deliveryError('DELIVERY_TYPE_DENIED', 'Office 旧格式文件头不对（应为 OLE）', HINTS.DELIVERY_TYPE_DENIED);
      }
      return { ok: true };
    }
    return { ok: true };
  }
  if (kind === 'archive') {
    if (e === '.zip' && !startsWith(head, ZIP_HEAD)) {
      return deliveryError('DELIVERY_TYPE_DENIED', '扩展名是 ZIP，但文件头不是 ZIP', HINTS.DELIVERY_TYPE_DENIED);
    }
    if (e === '.rar' && !startsWith(head, RAR_HEAD)) {
      return deliveryError('DELIVERY_TYPE_DENIED', '扩展名是 RAR，但文件头不是 RAR', HINTS.DELIVERY_TYPE_DENIED);
    }
    if (e === '.7z' && !startsWith(head, SEVEN_Z_HEAD)) {
      return deliveryError('DELIVERY_TYPE_DENIED', '扩展名是 7Z，但文件头不是 7Z', HINTS.DELIVERY_TYPE_DENIED);
    }
  }
  return { ok: true };
}

// ── artifacts 归一化（历史脏数据容错）──────────────────────────────────────────
const JUNK_VALUES = new Set(['[object object]', 'object', 'undefined', 'null', 'nan']);

function isJunkArtifact(value) {
  const text = String(value ?? '').trim();
  if (!text) return true;
  if (JUNK_VALUES.has(text.toLowerCase())) return true;
  // normalizeResult 历史上会把对象 String 成 "[object Object]"；带前缀/后缀的变体也一并丢。
  if (/\[object object\]/i.test(text)) return true;
  if (/^(https?|ftp|data|base64):\/\//i.test(text)) return true; // 只收本地文件
  if (text.startsWith('<') && text.endsWith('>')) return true;
  return false;
}

function pushArtifactPath(raw, out, seen, stats, depth = 0) {
  if (depth > 4 || raw == null) return;
  if (Array.isArray(raw)) {
    for (const item of raw) pushArtifactPath(item, out, seen, stats, depth + 1);
    return;
  }
  if (typeof raw === 'object') {
    for (const key of ['path', 'file', 'filePath']) {
      if (typeof raw[key] === 'string') { pushArtifactPath(raw[key], out, seen, stats, depth + 1); return; }
    }
    if (Array.isArray(raw.files)) { pushArtifactPath(raw.files, out, seen, stats, depth + 1); return; }
    return;
  }
  if (typeof raw !== 'string') { if (stats) stats.junk += 1; return; }
  const text = raw.trim();
  if (isJunkArtifact(text) || text.length > 1000) { if (stats) stats.junk += 1; return; }
  const key = text.toLowerCase();
  if (seen.has(key)) { if (stats) stats.duplicate += 1; return; }
  seen.add(key);
  out.push(text);
}

/**
 * 把 result.artifacts 收敛成干净的本地路径字符串数组（保序、去重、丢脏数据）。
 * @param {*} artifacts
 * @param {{junk?:number, duplicate?:number}|null} stats 可选：把“丢掉的脏数据/重复项”计数带出去
 */
export function collectArtifactPaths(artifacts, stats = null) {
  const out = [];
  const seen = new Set();
  pushArtifactPath(artifacts, out, seen, stats);
  return out;
}

/** 相对路径按 baseDir 解析；已绝对的原样返回。 */
export function resolveArtifactPath(file, baseDir = process.cwd()) {
  const text = String(file ?? '').trim();
  if (!text) return '';
  return path.isAbsolute(text) ? path.resolve(text) : path.resolve(String(baseDir || process.cwd()), text);
}

/** 命令 → {commandId, source, at, paths[]}；不满足“完成 + 有产物”就返回 null。 */
export function artifactCandidates(command = {}, stats = null) {
  const target = String(command.target ?? '');
  if (target !== 'paint' && target !== 'work') return null;
  if (String(command.state ?? '') !== 'done') return null;
  const result = command.result && typeof command.result === 'object' ? command.result : {};
  const paths = collectArtifactPaths(result.artifacts, stats);
  if (!paths.length) return null;
  const at = Number(new Date(command.updatedAt || command.createdAt || 0)) || 0;
  return {
    commandId: String(command.id ?? '').trim(),
    source: target,
    at,
    goal: String(command.goal ?? '').slice(0, 120),
    paths,
  };
}

export function itemIdOf(commandId, index) {
  return `${String(commandId ?? '').trim()}#${Math.max(0, Math.floor(Number(index) || 0)) + 1}`;
}

/**
 * 待发清单 = 命令结果的投影（P41-PLAN §3.5）。
 * 不做磁盘检查：存在性/大小/魔数由 store 补；这里只保证“哪些条目候选、编号稳定”。
 */
export function derivePending({
  commands = [], delivered = [], now = Date.now(), ttlDays = 7,
  baseDir = process.cwd(), maxPerCommand = 10, maxItems = 50,
} = {}) {
  const sentIds = new Set(
    (Array.isArray(delivered) ? delivered : [])
      .map((item) => String(item?.itemId ?? item?.id ?? '').trim())
      .filter(Boolean),
  );
  const ttlMs = Math.max(1, Number(ttlDays) || 7) * 24 * 60 * 60 * 1000;
  const seenPaths = new Set();
  const skipped = { junk: 0, expired: 0, sent: 0, duplicate: 0, overCommandLimit: 0, overTotal: 0 };
  const rows = [];
  for (const command of Array.isArray(commands) ? commands : []) {
    const cand = artifactCandidates(command, skipped);
    if (!cand) continue;
    if (cand.at && Number(now) - cand.at > ttlMs) { skipped.expired += 1; continue; }
    let accepted = 0;
    for (const rawPath of cand.paths) {
      if (accepted >= maxPerCommand) { skipped.overCommandLimit += 1; continue; }
      const abs = resolveArtifactPath(rawPath, baseDir);
      if (!abs) { skipped.junk += 1; continue; }
      const pathKey = abs.toLowerCase();
      if (seenPaths.has(pathKey)) { skipped.duplicate += 1; continue; }
      const itemId = itemIdOf(cand.commandId, accepted);
      accepted += 1;
      // 先占路径再判“已发”：同一条路径即使已发过，也不该被后一条命令当成新条目。
      seenPaths.add(pathKey);
      if (sentIds.has(itemId)) { skipped.sent += 1; continue; }
      rows.push({
        itemId,
        path: abs,
        name: path.basename(abs),
        kind: kindOfFileName(abs),
        source: cand.source,
        commandId: cand.commandId,
        goal: cand.goal,
        at: cand.at,
      });
    }
  }
  rows.sort((a, b) => (b.at - a.at) || a.itemId.localeCompare(b.itemId));
  let items = rows;
  if (rows.length > maxItems) {
    skipped.overTotal = rows.length - maxItems;
    items = rows.slice(0, maxItems);
  }
  return { items, skipped, total: rows.length };
}

/** 解析模型给的 item：支持清单编号 "1" 或条目 id "cmd-…-0001#2"。 */
export function parseItemRef(ref, items = []) {
  const text = String(ref ?? '').trim();
  if (!text) return deliveryError('DELIVERY_ITEM_REQUIRED', '缺少 item', HINTS.DELIVERY_ITEM_REQUIRED);
  const list = Array.isArray(items) ? items : [];
  if (/^\d+$/.test(text)) {
    const index = Number(text);
    if (index >= 1 && index <= list.length) return { ok: true, item: list[index - 1], via: 'index' };
    return deliveryError('DELIVERY_ITEM_NOT_FOUND', `没有第 ${text} 件（清单共 ${list.length} 件）`, HINTS.DELIVERY_ITEM_NOT_FOUND);
  }
  const found = list.find((item) => String(item?.itemId ?? '') === text);
  if (found) return { ok: true, item: found, via: 'id' };
  return deliveryError('DELIVERY_ITEM_NOT_FOUND', `找不到条目 ${text.slice(0, 60)}`, HINTS.DELIVERY_ITEM_NOT_FOUND);
}

// ── 限频与历史 ────────────────────────────────────────────────────────────────
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** 滑动窗口限频；返回 {ok:true, sendTimes:<近 1 小时>} 或 DELIVERY_RATE_LIMITED。 */
export function rateLimit(sendTimes = [], now = Date.now(), config = DEFAULT_DELIVERY) {
  const cfg = normalizeDeliveryConfig(config);
  const t = Number(now);
  const times = (Array.isArray(sendTimes) ? sendTimes : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0 && v <= t && t - v < HOUR)
    .sort((a, b) => a - b);
  const in10 = times.filter((v) => t - v < 10 * MINUTE);
  if (cfg.maxPer10Min > 0 && in10.length >= cfg.maxPer10Min) {
    const retryAfterMs = Math.max(1000, in10[0] + 10 * MINUTE - t);
    return deliveryError(
      'DELIVERY_RATE_LIMITED',
      `10 分钟内已发 ${in10.length} 件（上限 ${cfg.maxPer10Min}）`,
      HINTS.DELIVERY_RATE_LIMITED,
      { retryAfterMs },
    );
  }
  if (cfg.maxPerHour > 0 && times.length >= cfg.maxPerHour) {
    const retryAfterMs = Math.max(1000, times[0] + HOUR - t);
    return deliveryError(
      'DELIVERY_RATE_LIMITED',
      `1 小时内已发 ${times.length} 件（上限 ${cfg.maxPerHour}）`,
      HINTS.DELIVERY_RATE_LIMITED,
      { retryAfterMs },
    );
  }
  return { ok: true, sendTimes: times };
}

export function pushSendTime(sendTimes = [], now = Date.now(), keep = 200) {
  const t = Number(now) || Date.now();
  const list = (Array.isArray(sendTimes) ? sendTimes : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0)
    .concat(t)
    .sort((a, b) => a - b);
  const max = Math.max(10, Math.round(Number(keep) || 200));
  return list.slice(-max);
}

/** 最近发送记录（展示用，倒序，最多 keep 条）。 */
export function recentDeliveries(delivered = [], keep = 20) {
  const max = Math.max(1, Math.round(Number(keep) || 20));
  return (Array.isArray(delivered) ? delivered : [])
    .filter((item) => item && item.itemId)
    .slice(-max)
    .reverse();
}

// ── 展示 ──────────────────────────────────────────────────────────────────────
function clockOf(ms) {
  const at = Number(ms) || 0;
  if (!at) return '—';
  try {
    return new Date(at).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return '—'; }
}

/** 给模型看的紧凑清单（≤2000 字）。 */
export function formatPendingList(items = [], config = DEFAULT_DELIVERY) {
  const cfg = normalizeDeliveryConfig(config);
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    return '【交付清单】现在没有可发的成品。画画/工作做完并把文件路径写进 result.artifacts 后，这里会自动出现。';
  }
  const lines = [`【交付清单】共 ${list.length} 件（只能发给主人私聊）`];
  for (const [index, item] of list.entries()) {
    const kind = DELIVERY_KIND_LABELS[item.kind] || '文件';
    const bytes = item.bytes ? ` · ${formatBytes(item.bytes)}` : '';
    lines.push(`${index + 1}. ${kind}${bytes} · ${clockOf(item.at)} · ${item.source === 'paint' ? '画画' : '工作'} · ${item.name}`);
    lines.push(`   ${item.itemId}`);
  }
  lines.push(`用法：qq_send_file(action="send", item="1")；重发用 action="resend", item="条目id"。限额：10 分钟 ${cfg.maxPer10Min || '不限'} 件、1 小时 ${cfg.maxPerHour || '不限'} 件。`);
  return truncateText(lines.join('\n'), LIMITS.maxListChars, { marker: (n) => `\n…[清单过长，省略 ${n} 字；减少成品或分批发]…\n` });
}

export function formatReceipt(record = {}) {
  const kind = DELIVERY_KIND_LABELS[record.kind] || '文件';
  const bytes = record.bytes ? `（${formatBytes(record.bytes)}）` : '';
  const id = record.messageId ? `；messageId=${record.messageId}` : '';
  return `已发给主人：${kind} ${String(record.name || '').slice(0, 80)}${bytes}${id}`;
}
