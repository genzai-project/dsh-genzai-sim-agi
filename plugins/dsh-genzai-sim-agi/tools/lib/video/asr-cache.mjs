/**
 * @file video/asr-cache.mjs
 * @role 本地耳朵的台词缓存：`<数据根>/video/asr/<sha1>.json`。
 * @exports ASR_CACHE_VERSION, asrCacheKey, asrCacheDir, ensureAsrCacheDir, readAsrCache,
 *          writeAsrCache, asrCacheStats, clearAsrCache
 * @note key = sha1(源 id + mtime/size（或 BV+窗口）+ provider + model + from/to + language)。
 *       只缓存成功且有文本的结果；失败/空文本不落盘（避免把“没听清”固化）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { videoPaths } from './store.mjs';

export const ASR_CACHE_VERSION = 1;

function round3(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(3)) : 0;
}

/**
 * 缓存 key（纯函数）。
 * @param {{sourceId?:string, sourceStamp?:string, provider?:string, model?:string,
 *          from?:number, to?:number, language?:string}} p
 * @returns {string} sha1 hex
 */
export function asrCacheKey({
  sourceId = '', sourceStamp = '', provider = '', model = '', from = 0, to = 0, language = '',
} = {}) {
  const payload = JSON.stringify({
    v: ASR_CACHE_VERSION,
    sourceId: String(sourceId ?? ''),
    sourceStamp: String(sourceStamp ?? ''),
    provider: String(provider ?? ''),
    model: String(model ?? ''),
    from: round3(from),
    to: round3(to),
    language: String(language ?? ''),
  });
  return crypto.createHash('sha1').update(payload).digest('hex');
}

/** 缓存目录（默认 `<数据根>/video/asr`；测试可传 dir）。 */
export function asrCacheDir(dir = '') {
  if (dir) return path.resolve(String(dir));
  return videoPaths().asr;
}

/** 建缓存目录（只建这一层；失败返回 ok:false，不抛）。 */
export function ensureAsrCacheDir(dir = '') {
  const target = asrCacheDir(dir);
  try {
    fs.mkdirSync(target, { recursive: true });
    return { ok: true, dir: target };
  } catch (error) {
    return { ok: false, dir: target, error: String(error?.message ?? error) };
  }
}

/**
 * 读缓存。坏 JSON/字段不全/`text` 不是字符串 → 视为 miss（并返回 corrupt 标记）。
 * @returns {{hit:boolean, entry?:object, file:string, corrupt?:boolean, error?:string}}
 */
export function readAsrCache(key, { dir = '' } = {}) {
  const root = asrCacheDir(dir);
  const file = path.join(root, `${String(key ?? '')}.json`);
  if (!/^[0-9a-f]{40}$/i.test(String(key ?? ''))) {
    return { hit: false, file, error: '缓存 key 不是 sha1' };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { hit: false, file, error: error?.code === 'ENOENT' ? '' : String(error?.message ?? error) };
  }
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return { hit: false, file, corrupt: true, error: '缓存 JSON 损坏' };
  }
  if (!entry || entry.v !== ASR_CACHE_VERSION || typeof entry.text !== 'string' || !Array.isArray(entry.segments)) {
    return { hit: false, file, corrupt: true, error: '缓存形状不对' };
  }
  return { hit: true, file, entry };
}

/**
 * 写缓存（原子替换）。`entry.ok===false` 或空文本**不写**。
 * @returns {{ok:true,file:string,bytes:number}|{ok:false,skipped?:boolean,file:string,error?:string}}
 */
export function writeAsrCache(key, entry, { dir = '' } = {}) {
  const root = asrCacheDir(dir);
  const file = path.join(root, `${String(key ?? '')}.json`);
  if (!/^[0-9a-f]{40}$/i.test(String(key ?? ''))) return { ok: false, file, error: '缓存 key 不是 sha1' };
  if (!entry || entry.ok === false || typeof entry.text !== 'string' || !entry.text.trim()) {
    return { ok: false, skipped: true, file };
  }
  try {
    fs.mkdirSync(root, { recursive: true });
    const body = `${JSON.stringify({ ...entry, v: ASR_CACHE_VERSION })}\n`;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, file, bytes: Buffer.byteLength(body, 'utf8') };
  } catch (error) {
    try { fs.rmSync(`${file}.${process.pid}.tmp`, { force: true }); } catch {}
    return { ok: false, file, error: String(error?.message ?? error) };
  }
}

/** 缓存统计（文件数/字节；只读一层）。 */
export function asrCacheStats({ dir = '' } = {}) {
  const root = asrCacheDir(dir);
  const out = { dir: root, files: 0, bytes: 0, error: '' };
  try {
    for (const name of fs.readdirSync(root)) {
      if (!name.endsWith('.json')) continue;
      try {
        const st = fs.statSync(path.join(root, name));
        if (st.isFile()) { out.files += 1; out.bytes += st.size; }
      } catch {}
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') out.error = String(error?.message ?? error);
  }
  return out;
}

/** 清缓存（只删 `<asr 根>/*.json`；测试/排障用）。 */
export function clearAsrCache({ dir = '' } = {}) {
  const root = asrCacheDir(dir);
  let removed = 0;
  try {
    for (const name of fs.readdirSync(root)) {
      if (!name.endsWith('.json')) continue;
      try { fs.rmSync(path.join(root, name), { force: true }); removed += 1; } catch {}
    }
  } catch {}
  return { ok: true, dir: root, removed };
}
