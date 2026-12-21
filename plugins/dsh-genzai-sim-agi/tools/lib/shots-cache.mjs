/**
 * @file shots-cache.mjs
 * @role B站 视频缓存的统一路径与轮转（九宫格 / 字幕条 / 字幕 txt / 封面 / 原片）。
 * @exports resolveShotsRoot, shotsRoot, shotsPath, legacyShotsRoot, previousShotsRoot, fallbackShotsRoot,
 *          pruneShots, formatShotsStats
 *
 * 为什么默认根从 `~/.dsh/shots` 挪到 `<数据根>/shots`：
 *   2026-11-22 数据迁移后，B站 的 ffmpeg（`data/bili/bin/ffmpeg.exe`）在工程目录里，
 *   而工程目录被标成了 Low 完整性 —— 从那里启动的 ffmpeg 写不了 C 盘用户目录，
 *   抽帧从那天起全部 I/O error。数据根（`data/`）是同级目录，ffmpeg 能写。
 *   同时这也符合 AGENTS 的「用户数据位置只由 src/data-home.js 解析」。
 *
 * 兼容：`bili.config.json` 的 `shots.dir` 仍然生效（绝对路径直接用；相对路径按数据根解析）；
 * 旧缓存 `~/.dsh/shots` 不自动搬、不静默删，`cache --legacy` 才会按保留期清理。
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataHome, dataPaths, dshHome } from '../../../../src/data-home.js';
import { config } from './config.mjs';

const SHOT_DIRS = ['video', 'covers', 'subs'];

/** 当前数据根（每次调用都重算，测试/搬家用环境变量改也生效）。 */
function dataHomeDir() {
  try { return dataPaths(resolveDataHome()).home; } catch { return path.join(dshHome(), 'surfcore'); }
}

function existsDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/** `GENZAI_VIDEO_LEGACY=1` 强制全走旧根；显式参数优先（测试用）。 */
function legacyMode(legacy) {
  if (legacy != null) return legacy === true;
  return String(process.env.GENZAI_VIDEO_LEGACY ?? '').trim() === '1';
}

/**
 * 纯函数：给 config 和 home 就能算出缓存根（测试不碰真实 data/）。
 * P53-R4 优先级：显式 `shots.dir` > `GENZAI_VIDEO_LEGACY=1` 的旧根 > 新根存在用新根 > 旧根。
 * 只判断存在，不创建目录。
 */
export function resolveShotsRoot({ cfg = null, home = '', legacy = null } = {}) {
  const conf = cfg ?? config();
  const base = String(home || dataHomeDir());
  const configured = String(conf?.shots?.dir ?? '').trim();
  if (!configured) {
    const previous = path.join(base, 'shots');
    if (legacyMode(legacy)) return previous;
    const next = path.join(base, 'video', 'shots');
    return existsDir(next) ? next : previous;
  }
  return path.isAbsolute(configured) ? configured : path.resolve(base, configured);
}

/** 当前配置下的 shots 根目录。 */
export function shotsRoot() {
  return resolveShotsRoot();
}

/** 当前配置下某个子目录（video / covers / subs）。 */
export function shotsPath(...parts) {
  return path.join(shotsRoot(), ...parts);
}

/** 迁移前的上一代根（`<数据根>/shots`）；P53-R4 后默认只读，`cache --legacy` 才清。 */
export function previousShotsRoot() {
  return path.join(dataHomeDir(), 'shots');
}

/** 旧缓存根（迁移前的位置）；只用于 `cache --legacy` 与文档说明。 */
export function legacyShotsRoot() {
  return path.join(dshHome(), 'shots');
}

/** 写盘失败时的回退根（和数据根同盘同级，ffmpeg 一定写得进去）。 */
export function fallbackShotsRoot() {
  return path.join(dataHomeDir(), 'runtime', 'bili-shots');
}

function normalizeConfig() {
  let raw = {};
  try { raw = config()?.shots ?? {}; } catch {}
  return {
    retentionDays: Math.max(0, Number(raw.retentionDays ?? 7) || 0),
    maxMB: Math.max(0, Number(raw.maxMB ?? 0) || 0),
  };
}

function formatMB(bytes) {
  return `${(Number(bytes || 0) / 1024 / 1024).toFixed(1)} MB`;
}

function collectFiles(dir) {
  const out = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue; // 不跟符号链接/目录
      const full = path.join(dir, entry.name);
      try {
        const st = fs.lstatSync(full);
        if (!st.isFile()) continue;
        out.push({ full, size: st.size, mtime: st.mtimeMs });
      } catch {}
    }
  } catch {}
  return out;
}

/**
 * 清理 shots 缓存。
 *
 * - retentionDays=0 表示不按天清理；maxMB=0 表示不按总大小清理；
 * - 只删普通文件；`.frames-*` 只删超期临时目录；
 * - `legacyRoot` 给了就一起清（`cache --legacy` 用），不影响全新默认；
 * - 任何单个文件删除失败只记 errors，不中断。
 */
export function pruneShots({
  root = shotsRoot(),
  retentionDays = normalizeConfig().retentionDays,
  maxMB = normalizeConfig().maxMB,
  now = Date.now(),
  legacyRoot = '',
  legacyRoots = [],
} = {}) {
  const removed = [];
  const errors = [];
  const kept = [];
  const cutoff = retentionDays > 0 ? now - retentionDays * 24 * 60 * 60 * 1000 : 0;
  const roots = [];
  const legacyDirs = [];
  const legacyCandidates = [legacyRoot, ...(Array.isArray(legacyRoots) ? legacyRoots : [])]
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
  for (const item of [root, ...legacyCandidates]) {
    const dir = String(item ?? '').trim();
    if (!dir) continue;
    if (roots.some((r) => path.resolve(r) === path.resolve(dir))) continue;
    roots.push(dir);
    if (legacyCandidates.some((c) => path.resolve(c) === path.resolve(dir))) legacyDirs.push(dir);
  }
  const all = [];
  const perRoot = new Map();

  for (const base of roots) {
    const files = [];
    for (const sub of SHOT_DIRS) files.push(...collectFiles(path.join(base, sub)));
    perRoot.set(base, { files, before: files.length });
    for (const file of files) all.push({ ...file, root: base });
  }

  const remove = (file) => {
    try {
      fs.rmSync(file.full, { force: true });
      removed.push(file);
      return true;
    } catch (error) {
      errors.push({ file: file.full, error: String(error?.message ?? error) });
      return false;
    }
  };

  // 1) 按天清理
  const expired = new Set();
  if (cutoff) {
    for (const file of all) {
      if (file.mtime < cutoff && remove(file)) expired.add(file.full);
    }
  }

  // 2) 可选总大小上限：从最旧的开始清到上限以内（跨两个根一起算）
  if (maxMB > 0) {
    const left = all.filter((file) => !expired.has(file.full)).sort((a, b) => a.mtime - b.mtime);
    let total = left.reduce((sum, file) => sum + file.size, 0);
    const limit = maxMB * 1024 * 1024;
    for (const file of left) {
      if (total <= limit) break;
      if (remove(file)) total -= file.size;
    }
  }

  // 3) 临时帧目录：只清超期的 `.frames-*`，避免 ffmpeg 中途被删
  const tempCutoff = retentionDays > 0 ? cutoff : now - 24 * 60 * 60 * 1000;
  for (const base of roots) {
    const videoDir = path.join(base, 'video');
    try {
      for (const entry of fs.readdirSync(videoDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('.frames-')) continue;
        const full = path.join(videoDir, entry.name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < tempCutoff) {
            fs.rmSync(full, { recursive: true, force: true });
            removed.push({ full, size: 0, mtime: st.mtimeMs, root: base });
          }
        } catch (error) {
          errors.push({ file: full, error: String(error?.message ?? error) });
        }
      }
    } catch {}
  }

  // 4) 重新统计（清理后），按根分开给 cache 命令看
  const legacy = { root: legacyDirs[0] || '', roots: legacyDirs, files: 0, bytes: 0, removed: 0 };
  for (const base of roots) {
    for (const sub of SHOT_DIRS) {
      for (const file of collectFiles(path.join(base, sub))) {
        kept.push({ ...file, root: base });
        if (legacyDirs.some((dir) => path.resolve(base) === path.resolve(dir))) {
          legacy.files += 1;
          legacy.bytes += file.size;
        }
      }
    }
    if (legacyDirs.some((dir) => path.resolve(base) === path.resolve(dir))) {
      legacy.removed += removed.filter((file) => file.root && path.resolve(file.root) === path.resolve(base)).length;
    }
  }
  const bytes = kept.reduce((sum, file) => sum + file.size, 0);
  return {
    root,
    roots,
    retentionDays,
    maxMB,
    files: kept.length,
    bytes,
    removed: removed.length,
    freed: removed.reduce((sum, file) => sum + file.size, 0),
    errors,
    legacy,
  };
}

/** 一行给命令输出/设置页看的缓存摘要。 */
export function formatShotsStats(stats) {
  const retention = stats.retentionDays > 0 ? `保留 ${stats.retentionDays} 天` : '不按天清理';
  const cap = stats.maxMB > 0 ? ` · 上限 ${stats.maxMB} MB` : '';
  const cleaned = stats.removed
    ? ` · 本次清理 ${stats.removed} 个 / ${formatMB(stats.freed)}`
    : '';
  const failed = stats.errors?.length ? ` · ${stats.errors.length} 个清理失败` : '';
  return `B站缓存：${stats.files} 个文件 / ${formatMB(stats.bytes)}（${retention}${cap}${cleaned}${failed}）`;
}
