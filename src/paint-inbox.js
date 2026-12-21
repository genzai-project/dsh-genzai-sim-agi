/**
 * @file src/paint-inbox.js
 * @role 画画参考图收件箱：触发词、分类路径、sha256 去重、保存/读取/最近列表
 * @exports PAINT_TRIGGER_PHRASES, isPaintReferenceTrigger, paintInboxConfig,
 *          paintInboxRoot, paintDateKey, sanitizePaintSegment, savePaintReference,
 *          listPaintReferences, paintReferenceRoots, isPathInsidePaintRoot, resolvePaintReference,
 *          removePaintReferenceEntry, restorePaintReferenceEntry
 * @depends ./paint-image.js, ./paint-defaults.js, ./config-lock.js
 * @note 桥接和宿主共用：QQ 私聊触发、画画页上传都走这里；只写参考图/索引/元数据，不删用户图。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withConfigLock } from './config-lock.js';
import { inspectPaintImage } from './paint-image.js';
import { DEFAULT_PAINT_INBOX_DIR, DEFAULT_PAINT_OUTPUT_DIR } from './paint-defaults.js';

export const PAINT_TRIGGER_PHRASES = Object.freeze([
  '存一下', '保存', '存这张', '存这个', '存图', '参考这张', '参考这个',
  '画这个', '画这张', '用这张', '照着这张', '存', '参考',
]);

const MAX_INDEX = 1000;
const MAX_CAPTION = 300;
const DEFAULT_MAX_PER_MESSAGE = 3;

/** 主人私聊带图时说这些词才存；大小写/空白不敏感。 */
export function isPaintReferenceTrigger(text) {
  const normalized = String(text ?? '').replace(/\s+/g, '');
  if (!normalized) return false;
  return PAINT_TRIGGER_PHRASES.some((phrase) => normalized.includes(phrase));
}

function blockOf(config) {
  if (!config || typeof config !== 'object') return {};
  if (config.subsystems?.paint && typeof config.subsystems.paint === 'object') return config.subsystems.paint;
  if (config.paint && typeof config.paint === 'object') return config.paint;
  return config;
}

/** 收件箱根目录/开关/上限；只做归一，不读文件。 */
export function paintInboxConfig(config = {}) {
  const raw = blockOf(config);
  return {
    root: String(raw.inboxDir || DEFAULT_PAINT_INBOX_DIR).trim() || DEFAULT_PAINT_INBOX_DIR,
    outputDir: String(raw.outputDir || DEFAULT_PAINT_OUTPUT_DIR).trim() || DEFAULT_PAINT_OUTPUT_DIR,
    qqAutoSave: raw.qqAutoSave !== false,
    maxPerMessage: Math.min(8, Math.max(1, Math.round(Number(raw.maxPerMessage) || DEFAULT_MAX_PER_MESSAGE))),
    maxBytes: 8 * 1024 * 1024,
    maxPixels: 40_000_000,
  };
}

export function paintInboxRoot(config = {}) {
  return paintInboxConfig(config).root;
}

/** 本地日期目录 YYYY-MM-DD。 */
export function paintDateKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 路径段清洗：去掉 Windows 非法字符/控制字符，保留中文；空则回退。 */
export function sanitizePaintSegment(value, fallback = '未命名') {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 60)
    .trim();
  return text || fallback;
}

function safeName(value, ext) {
  const raw = String(value ?? '').trim();
  const base = raw.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  const clean = sanitizePaintSegment(base, '');
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  return `${clean || `img_${stamp}`}.${ext}`;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function readIndex(indexPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const items = Array.isArray(raw?.items) ? raw.items : [];
    return { version: 1, items: items.filter((item) => item && typeof item === 'object' && item.sha256 && item.path).slice(-MAX_INDEX) };
  } catch {
    return { version: 1, items: [] };
  }
}

function writeIndex(indexPath, value) {
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, indexPath);
}

function nextAvailable(dir, name, fsImpl = fs) {
  const ext = path.extname(name);
  const base = name.slice(0, -ext.length);
  let candidate = path.join(dir, name);
  let n = 2;
  while (fsImpl.existsSync(candidate) && n < 10_000) {
    candidate = path.join(dir, `${base}-${n}${ext}`);
    n += 1;
  }
  return candidate;
}

/**
 * 保存一张参考图。
 * @param {{
 *   buffer: Buffer|Uint8Array, filename?: string, source?: string, character?: string,
 *   caption?: string, config?: object, now?: number, meta?: object,
 * }} input
 * @returns {{ok:true, path:string, duplicate:boolean, sha256:string, mime:string, width:number, height:number, bytes:number}
 *   | {ok:false, code:string, error:string, hint?:string}}
 */
export function savePaintReference({
  buffer, filename = '', source = 'QQ', character = '', caption = '', config = {}, now = Date.now(), meta = {},
} = {}) {
  const conf = paintInboxConfig(config);
  const checked = inspectPaintImage(buffer, { maxBytes: conf.maxBytes, maxPixels: conf.maxPixels });
  if (!checked.ok) return checked;

  const sourceSegment = sanitizePaintSegment(source === '页面' ? '页面' : (source || 'QQ'), 'QQ');
  const characterSegment = sanitizePaintSegment(character, '未命名');
  const date = paintDateKey(now);
  const dir = path.join(conf.root, sourceSegment, date, characterSegment);
  const indexPath = path.join(conf.root, 'index.json');
  const hash = sha256(buffer);
  const name = safeName(filename, checked.ext);
  const captionText = String(caption ?? '').trim().slice(0, MAX_CAPTION);

  try {
    return withConfigLock(indexPath, () => {
      const index = readIndex(indexPath);
      const hit = index.items.find((item) => item.sha256 === hash);
      if (hit && fs.existsSync(hit.path)) {
        return {
          ok: true, path: hit.path, duplicate: true, sha256: hash,
          mime: checked.mime, width: checked.width, height: checked.height, bytes: checked.bytes,
        };
      }
      fs.mkdirSync(dir, { recursive: true });
      const filePath = nextAvailable(dir, name, fs);
      fs.writeFileSync(filePath, buffer, { mode: 0o600 });
      const sidecar = {
        source: sourceSegment,
        at: new Date(now).toISOString(),
        character: characterSegment,
        originalName: String(filename ?? '').slice(0, 200),
        caption: captionText,
        sha256: hash,
        mime: checked.mime,
        width: checked.width,
        height: checked.height,
        bytes: checked.bytes,
        ...(meta && typeof meta === 'object' ? meta : {}),
      };
      try {
        fs.writeFileSync(`${filePath}.meta.json`, `${JSON.stringify(sidecar, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch {}
      const entry = {
        sha256: hash,
        path: filePath,
        source: sourceSegment,
        character: characterSegment,
        at: sidecar.at,
        originalName: sidecar.originalName,
        mime: checked.mime,
        width: checked.width,
        height: checked.height,
        bytes: checked.bytes,
        caption: captionText,
      };
      const items = index.items.filter((item) => item.sha256 !== hash);
      items.push(entry);
      writeIndex(indexPath, { version: 1, items: items.slice(-MAX_INDEX), updatedAt: sidecar.at });
      return {
        ok: true, path: filePath, duplicate: false, sha256: hash,
        mime: checked.mime, width: checked.width, height: checked.height, bytes: checked.bytes,
      };
    });
  } catch (error) {
    return { ok: false, code: 'PAINT_INBOX_WRITE', error: `参考图保存失败：${String(error?.message ?? error).slice(0, 200)}` };
  }
}

/** 最近参考图（按索引时间倒序）；只返回仍存在的文件。limit 最大 1000（P43-R6 参考图库）。 */
export function listPaintReferences({ config = {}, limit = 5 } = {}) {
  const conf = paintInboxConfig(config);
  const index = readIndex(path.join(conf.root, 'index.json'));
  return index.items
    .filter((item) => {
      try { return fs.existsSync(item.path); } catch { return false; }
    })
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, Math.max(1, Math.min(MAX_INDEX, Number(limit) || 5)))
    .map((item) => ({
      path: item.path,
      name: path.basename(item.path),
      sha256: item.sha256 || '',
      mime: item.mime || '',
      source: item.source || '',
      character: item.character || '',
      at: item.at || '',
      bytes: Number(item.bytes) || 0,
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      caption: item.caption || '',
    }));
}

/** 允许读取的参考图根：收件箱 + 成片目录。 */
export function paintReferenceRoots(config = {}) {
  const conf = paintInboxConfig(config);
  return [conf.root, conf.outputDir].filter(Boolean);
}

function normPath(value) {
  return path.resolve(String(value ?? '')).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** 文件是否在某个根目录内（Windows 大小写不敏感）。 */
export function isPathInsidePaintRoot(root, file) {
  const r = normPath(root);
  const f = normPath(file);
  return Boolean(r && f && (f === r || f.startsWith(`${r}\\`)));
}

/** 把主循环/工具给的路径限制在收件箱/成片目录内，并校验图片。 */
export function resolvePaintReference({ config = {}, file = '' } = {}) {
  const wanted = String(file ?? '').trim();
  if (!wanted) return { ok: false, code: 'PAINT_REFERENCE_REQUIRED', error: '缺少参考图路径' };
  let real = '';
  try { real = fs.realpathSync(wanted); } catch {
    return { ok: false, code: 'PAINT_REFERENCE_NOT_FOUND', error: `参考图不存在：${wanted}`, hint: '先把图放进收件箱，或从画画页上传' };
  }
  const roots = paintReferenceRoots(config);
  if (!roots.some((root) => isPathInsidePaintRoot(root, real))) {
    return {
      ok: false, code: 'PAINT_REFERENCE_OUTSIDE',
      error: '参考图不在收件箱/成片目录里',
      hint: '先把图放进参考图收件箱，或让主人在画画页上传；画画系统不读任意本地文件',
    };
  }
  let buffer;
  try { buffer = fs.readFileSync(real); } catch (error) {
    return { ok: false, code: 'PAINT_REFERENCE_READ', error: `参考图读不了：${String(error?.message ?? error).slice(0, 160)}` };
  }
  const checked = inspectPaintImage(buffer, { maxBytes: 8 * 1024 * 1024, maxPixels: 40_000_000 });
  if (!checked.ok) return checked;
  return { ok: true, path: real, buffer, ...checked };
}

/** 参考图移入回收站后：从 index.json 摘掉这一条（文件已不在原位）。 */
export function removePaintReferenceEntry({ config = {}, path: file = '' } = {}) {
  const conf = paintInboxConfig(config);
  const indexPath = path.join(conf.root, 'index.json');
  const wanted = normPath(file);
  if (!wanted) return { ok: false, error: '缺少参考图路径' };
  try {
    return withConfigLock(indexPath, () => {
      const index = readIndex(indexPath);
      const before = index.items.length;
      const items = index.items.filter((item) => normPath(item.path) !== wanted);
      if (items.length !== before) {
        writeIndex(indexPath, { version: 1, items, updatedAt: new Date().toISOString() });
      }
      return { ok: true, removed: before - items.length };
    });
  } catch (error) {
    return { ok: false, error: `参考图索引更新失败：${String(error?.message ?? error).slice(0, 160)}` };
  }
}

/** 恢复参考图后：把索引条目写回（同 sha256 覆盖；路径用恢复后的实际路径）。 */
export function restorePaintReferenceEntry({ config = {}, entry = {} } = {}) {
  const conf = paintInboxConfig(config);
  if (!entry || typeof entry !== 'object' || !entry.path) return { ok: false, error: '缺少参考图条目' };
  const indexPath = path.join(conf.root, 'index.json');
  const sha = String(entry.sha256 || '');
  try {
    return withConfigLock(indexPath, () => {
      const index = readIndex(indexPath);
      const item = {
        sha256: sha,
        path: path.resolve(String(entry.path)),
        source: String(entry.source || ''),
        character: String(entry.character || ''),
        at: String(entry.at || new Date().toISOString()),
        originalName: String(entry.originalName || path.basename(String(entry.path))),
        mime: String(entry.mime || 'image/png'),
        width: Number(entry.width) || 0,
        height: Number(entry.height) || 0,
        bytes: Number(entry.bytes) || 0,
        caption: String(entry.caption || ''),
      };
      const items = index.items.filter((row) => (sha ? row.sha256 !== sha : normPath(row.path) !== normPath(item.path)));
      items.push(item);
      writeIndex(indexPath, { version: 1, items: items.slice(-MAX_INDEX), updatedAt: item.at });
      return { ok: true, path: item.path };
    });
  } catch (error) {
    return { ok: false, error: `参考图索引恢复失败：${String(error?.message ?? error).slice(0, 160)}` };
  }
}

