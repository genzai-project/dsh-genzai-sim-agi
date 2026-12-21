/**
 * @file src/paint-store.js
 * @role 画画运行态文件位置（P43-R6）：统一到 `<数据根>/paint/`，旧全局 jobs/usage 只读迁移
 * @exports paintStatePaths, readJsonSafe, writeJsonAtomic, migratePaintRuntime, normalizeUsageShape
 * @depends ./paint-media.js
 * @note 只读迁移：读旧 `data/jobs.json`、`data/usage.json`，写到 `data/paint/`，旧文件保留不删。
 *       不碰角色/记忆/配置；不把 prompt 正文写进日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import { paintMediaTypeOf } from './paint-media.js';

const LEGACY_JOBS = 'jobs.json';
const LEGACY_USAGE = 'usage.json';
const MAX_JOBS = 100;

/** `<数据根>/paint/` 下的所有运行态文件；stateDir 就是数据根（插件里的 STATE_DIR）。 */
export function paintStatePaths(stateDir) {
  const dir = path.join(String(stateDir || ''), 'paint');
  return {
    dir,
    jobs: path.join(dir, 'jobs.json'),
    usage: path.join(dir, 'usage.json'),
    library: path.join(dir, 'library.json'),
    meta: path.join(dir, 'library-meta.json'),
    trash: path.join(dir, 'trash.json'),
    migration: path.join(dir, 'migrated.json'),
    thumbs: path.join(dir, 'thumbs'),
    host: path.join(dir, 'host.json'),
  };
}

export function readJsonSafe(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function usageBucket() {
  return { jobs: 0, ok: 0, failed: 0, ms: 0 };
}

/** 旧 usage（只有 byKind）→ v2（total + byMedia + byKind）。 */
export function normalizeUsageShape(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const total = { jobs: 0, ok: 0, failed: 0, ms: 0, ...(src.total && typeof src.total === 'object' ? src.total : {}) };
  const byKind = {};
  for (const [kind, value] of Object.entries(src.byKind && typeof src.byKind === 'object' ? src.byKind : {})) {
    if (!value || typeof value !== 'object') continue;
    byKind[kind] = { ...usageBucket(), ...value };
  }
  const byMedia = {};
  if (src.byMedia && typeof src.byMedia === 'object') {
    for (const [media, value] of Object.entries(src.byMedia)) {
      if (!value || typeof value !== 'object') continue;
      byMedia[media] = { ...usageBucket(), ...value };
    }
  } else {
    // 旧数据只有 byKind：按 kind 推 media，数字原样保留。
    for (const [kind, value] of Object.entries(byKind)) {
      const media = paintMediaTypeOf(kind);
      if (!media) continue;
      const bucket = byMedia[media] || usageBucket();
      bucket.jobs += Number(value.jobs) || 0;
      bucket.ok += Number(value.ok) || 0;
      bucket.failed += Number(value.failed) || 0;
      bucket.ms += Number(value.ms) || 0;
      byMedia[media] = bucket;
    }
  }
  return {
    version: 2,
    date: String(src.date || ''),
    total,
    byMedia,
    byKind,
  };
}

/**
 * 把旧 `data/jobs.json` / `data/usage.json` 只读复制到 `data/paint/`。
 * 新文件已存在就不覆盖；旧文件永远不删。迁移一次后写 `migrated.json` 标记。
 * @returns {{ok:boolean, skipped:boolean, migratedAt:string, jobs:boolean, usage:boolean}}
 */
export function migratePaintRuntime({ stateDir, now = Date.now() } = {}) {
  const paths = paintStatePaths(stateDir);
  const migratedAt = new Date(now).toISOString();
  if (!stateDir) return { ok: false, skipped: true, migratedAt, jobs: false, usage: false };
  if (fs.existsSync(paths.migration)) {
    return { ok: true, skipped: true, migratedAt, jobs: false, usage: false };
  }
  const legacyJobs = path.join(String(stateDir), LEGACY_JOBS);
  const legacyUsage = path.join(String(stateDir), LEGACY_USAGE);
  const hasLegacy = fs.existsSync(legacyJobs) || fs.existsSync(legacyUsage);
  if (!hasLegacy) {
    // 没有旧文件就不写标记：以后真出现旧文件还能迁。
    return { ok: true, skipped: false, migratedAt, jobs: false, usage: false };
  }
  const result = { ok: true, skipped: false, migratedAt, jobs: false, usage: false };
  try {
    if (fs.existsSync(legacyJobs) && !fs.existsSync(paths.jobs)) {
      const raw = readJsonSafe(legacyJobs, null);
      const items = Array.isArray(raw?.items) ? raw.items.filter((item) => item && item.id) : [];
      writeJsonAtomic(paths.jobs, {
        version: 2,
        migratedAt,
        migratedFrom: legacyJobs,
        items: items.slice(-MAX_JOBS),
      });
      result.jobs = true;
    }
    if (fs.existsSync(legacyUsage) && !fs.existsSync(paths.usage)) {
      const raw = readJsonSafe(legacyUsage, null);
      writeJsonAtomic(paths.usage, {
        ...normalizeUsageShape(raw || {}),
        migratedAt,
        migratedFrom: legacyUsage,
      });
      result.usage = true;
    }
    writeJsonAtomic(paths.migration, {
      version: 1,
      migratedAt,
      jobs: result.jobs,
      usage: result.usage,
      keptLegacy: true,
    });
  } catch (error) {
    return {
      ok: false, skipped: false, migratedAt, jobs: result.jobs, usage: result.usage,
      error: String(error?.message ?? error).slice(0, 200),
    };
  }
  return result;
}
