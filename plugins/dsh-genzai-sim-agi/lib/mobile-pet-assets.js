/**
 * @file lib/mobile-pet-assets.js
 * @role P71-S10 R41 手机桌宠素材包读取器（服务端）：读 `<数据根>/mobile/pet-assets/manifest.json`，
 *       结构/内容版本校验 + 逐文件 size/sha256 校验（按 mtime/size 缓存 hash），按 id 解析文件字节；
 *       给手机 `pet.assets` 的公开视图与 `pet.status` 的紧凑摘要。**绝不把路径/文件名发给手机**。
 * @exports createMobilePetAssetReader
 * @depends node:fs/node:path, ../../../src/mobile/pet-assets.js
 * @note 只读；构造时不建目录不读盘（手机网关关闭/未启用时不碰 `data/mobile`）；读不到/坏了一律
 *       fail-closed 带 code/error/hint；`resolve(id)` 只认服务端自己 manifest 里的 id（不信任客户端 manifest）。
 *       P72-S7：同一读取器合并第二份动作图素材清单 `<root>/motion/manifest.json`（独立校验/缓存；
 *       旧帧包清单仍是必需项）。坏/缺动作图素材只影响 `motion` 字段与动作图条目，旧帧包/鲸鱼/旧客户端照常可用。
 * @ai 改这里前：① 下载分支在 mobile-service.js 里只按 id 取，**绝不接受路径**；
 *     ② 校验失败的提示与审计不带绝对路径/文件名；③ 文件 hash 缓存以 `mtimeMs+size` 为键，
 *        替换文件但 mtime/size 不变时靠 resolve 时重新读盘兜底；④ 别在请求热路径上做全量 sha（有缓存）。
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  PET_ASSET_ID_RE,
  PET_ASSET_MAX_FILE_BYTES,
  PET_ASSET_MAX_MANIFEST_BYTES,
  petAssetSha256,
  publicPetAssetManifest,
  petAssetSummary,
  validatePetAssetManifest,
} from '../../../src/mobile/pet-assets.js';
import {
  PET_MOTION_MAX_MANIFEST_BYTES,
  petMotionSummary,
  publicPetMotionManifest,
  validatePetMotionManifest,
} from '../../../src/mobile/pet-motion-assets.js';

const HINT_REBUILD = '在电脑上重新生成手机素材包后再试';
const ALLOWED_MIMES = new Set(['video/webm', 'image/png', 'application/json']);
const REVERIFY_MS = 10_000;

function fail(code, error, hint = HINT_REBUILD) {
  return { ok: false, code, error, hint };
}

function isInside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function input(value, max = 160) {
  return String(value ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, max);
}

/**
 * @param {{root?:string, now?:Function, log?:Function}} [options]
 *   `root` = `<数据根>/mobile/pet-assets`（构造时不要求存在）。
 */
export function createMobilePetAssetReader(options = {}) {
  const root = path.resolve(String(options.root ?? '').trim() || '.');
  const manifestFile = path.join(root, 'manifest.json');
  const motionRoot = path.resolve(String(options.motionRoot ?? '').trim() || path.join(root, 'motion'));
  const motionManifestFile = path.join(motionRoot, 'manifest.json');
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};
  /** 已验证缓存：manifest 文件 stat 键 → {manifest, publicView, verifiedAt}。 */
  let cache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
  /** 动作图素材清单缓存（与旧帧包清单独立；缺/坏不拖垮旧清单）。 */
  let motionCache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
  /** 文件 hash 缓存：realpath → {mtimeMs, size, sha256}。 */
  const hashCache = new Map();

  function realRoot() {
    try { return fs.realpathSync(root); } catch { return ''; }
  }

  function entryFile(entry) {
    // manifest 已由 validatePetAssetManifest 校验过 file 是安全相对路径；这里再守一次。
    const full = path.resolve(root, ...String(entry.file).split('/'));
    return isInside(root, full) ? full : '';
  }

  function motionEntryFile(entry) {
    const full = path.resolve(motionRoot, ...String(entry.file).split('/'));
    return isInside(motionRoot, full) ? full : '';
  }

  function hashOf(real, stat) {
    const key = `${real}|${stat.mtimeMs}|${stat.size}`;
    const hit = hashCache.get(real);
    if (hit && hit.key === key) return hit.sha256;
    const data = fs.readFileSync(real);
    const sha256 = petAssetSha256(data);
    hashCache.set(real, { key, sha256 });
    if (hashCache.size > 128) {
      hashCache.delete(hashCache.keys().next().value);
    }
    return sha256;
  }

  function verifyFiles(manifest) {
    const rootReal = realRoot();
    if (!rootReal) return fail('PET_ASSETS_MISSING', '电脑上的手机素材包还没生成');
    for (const entry of manifest.entries) {
      const full = entryFile(entry);
      if (!full) return fail('PET_ASSETS_CORRUPT', '素材包清单不合法');
      let stat;
      try { stat = fs.lstatSync(full); } catch { return fail('PET_ASSETS_MISSING', '电脑上的手机素材包缺文件'); }
      if (!stat.isFile() || stat.isSymbolicLink()) return fail('PET_ASSETS_CORRUPT', '素材包里有不是普通文件的条目');
      let real;
      try { real = fs.realpathSync(full); } catch { return fail('PET_ASSETS_MISSING', '电脑上的手机素材包缺文件'); }
      if (!isInside(rootReal, real)) return fail('PET_ASSETS_CORRUPT', '素材包文件越界');
      if (stat.size !== entry.bytes) return fail('PET_ASSETS_CORRUPT', '素材文件大小和清单不一致');
      let sha;
      try { sha = hashOf(real, stat); } catch { return fail('PET_ASSETS_MISSING', '素材文件读不出来'); }
      if (sha !== entry.sha256) return fail('PET_ASSETS_CORRUPT', '素材文件校验没通过');
    }
    return { ok: true };
  }

  /** 动作图素材：逐条 size/sha256 + realpath 不越界（根目录 = motionRoot）。 */
  function verifyMotionFiles(manifest) {
    let motionReal = '';
    try { motionReal = fs.realpathSync(motionRoot); } catch { return fail('PET_ASSETS_MISSING', '电脑上还没有手机动作图素材包'); }
    for (const entry of manifest.entries) {
      const full = motionEntryFile(entry);
      if (!full) return fail('PET_ASSETS_CORRUPT', '动作图素材清单不合法');
      let stat;
      try { stat = fs.lstatSync(full); } catch { return fail('PET_ASSETS_MISSING', '动作图素材缺文件'); }
      if (!stat.isFile() || stat.isSymbolicLink()) return fail('PET_ASSETS_CORRUPT', '动作图素材里有不是普通文件的条目');
      let real;
      try { real = fs.realpathSync(full); } catch { return fail('PET_ASSETS_MISSING', '动作图素材缺文件'); }
      if (!isInside(motionReal, real)) return fail('PET_ASSETS_CORRUPT', '动作图素材文件越界');
      if (stat.size !== entry.bytes) return fail('PET_ASSETS_CORRUPT', '动作图素材文件大小和清单不一致');
      let sha;
      try { sha = hashOf(real, stat); } catch { return fail('PET_ASSETS_MISSING', '动作图素材文件读不出来'); }
      if (sha !== entry.sha256) return fail('PET_ASSETS_CORRUPT', '动作图素材文件校验没通过');
    }
    return { ok: true };
  }

  /** 读并校验动作图素材清单（独立缓存；缺/坏不影响旧帧包）。 */
  function loadMotion({ refresh = false, skipFiles = false } = {}) {
    let stat;
    try { stat = fs.lstatSync(motionManifestFile); } catch {
      motionCache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
      return fail('PET_ASSETS_MISSING', '电脑上还没有手机动作图素材包');
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > PET_MOTION_MAX_MANIFEST_BYTES) {
      return fail('PET_ASSETS_CORRUPT', '动作图素材清单文件不合法');
    }
    const key = `${Math.round(stat.mtimeMs)}:${stat.size}`;
    const at = Number(now()) || Date.now();
    const same = Boolean(motionCache.manifest && motionCache.key === key);
    if (same && !refresh && at - motionCache.verifiedAt < REVERIFY_MS) {
      return { ok: true, manifest: motionCache.manifest };
    }
    if (!same || refresh || !motionCache.manifest) {
      let raw;
      try { raw = JSON.parse(fs.readFileSync(motionManifestFile, 'utf8')); } catch {
        motionCache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
        return fail('PET_ASSETS_CORRUPT', '动作图素材清单不是合法 JSON');
      }
      const validated = validatePetMotionManifest(raw);
      if (!validated.ok) {
        motionCache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
        return fail(validated.code || 'PET_ASSETS_CORRUPT', input(validated.error || '动作图素材校验失败'), HINT_REBUILD);
      }
      if (!skipFiles) {
        const verified = verifyMotionFiles(validated.manifest);
        if (!verified.ok) {
          motionCache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
          return verified;
        }
      }
      motionCache = {
        key,
        manifest: validated.manifest,
        publicView: publicPetMotionManifest(validated.manifest),
        verifiedAt: at,
      };
      return { ok: true, manifest: motionCache.manifest };
    }
    const verified = verifyMotionFiles(motionCache.manifest);
    if (!verified.ok) {
      motionCache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
      return verified;
    }
    motionCache.verifiedAt = at;
    return { ok: true, manifest: motionCache.manifest };
  }

  /**
   * 读并校验 manifest（带缓存；manifest 变了或超过 10 秒会重新核对全部文件）。
   * @param {{refresh?:boolean, skipFiles?:boolean}} [opts]
   */
  function load({ refresh = false, skipFiles = false } = {}) {
    let stat;
    try { stat = fs.lstatSync(manifestFile); } catch {
      cache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
      return fail('PET_ASSETS_MISSING', '电脑上的手机素材包还没生成');
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > PET_ASSET_MAX_MANIFEST_BYTES) {
      return fail('PET_ASSETS_CORRUPT', '素材包清单文件不合法');
    }
    const key = `${Math.round(stat.mtimeMs)}:${stat.size}`;
    const at = Number(now()) || Date.now();
    const same = cache.manifest && cache.key === key;
    if (same && !refresh && at - cache.verifiedAt < REVERIFY_MS) {
      return { ok: true, manifest: cache.manifest };
    }
    if (!same || refresh || !cache.manifest) {
      let raw;
      try { raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch {
        cache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
        return fail('PET_ASSETS_CORRUPT', '素材包清单不是合法 JSON');
      }
      const validated = validatePetAssetManifest(raw);
      if (!validated.ok) {
        cache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
        return fail(validated.code || 'PET_ASSETS_CORRUPT', input(validated.error || '素材包校验失败'), HINT_REBUILD);
      }
      if (!skipFiles) {
        const verified = verifyFiles(validated.manifest);
        if (!verified.ok) {
          // 清单结构有效但文件坏了：下次请求仍按坏包报，不复用旧缓存。
          cache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
          return verified;
        }
      }
      cache = {
        key,
        manifest: validated.manifest,
        publicView: publicPetAssetManifest(validated.manifest),
        verifiedAt: at,
      };
      return { ok: true, manifest: cache.manifest };
    }
    // 清单没变但缓存过期：只重新核对文件（hash 有缓存，主要是 34 次 stat）。
    const verified = verifyFiles(cache.manifest);
    if (!verified.ok) {
      cache = { key: '', manifest: null, publicView: null, verifiedAt: 0 };
      return verified;
    }
    cache.verifiedAt = at;
    return { ok: true, manifest: cache.manifest };
  }

  /** `pet.status` 用：紧凑摘要（无条目/无路径）；坏了给 available:false + code。 */
  function summary() {
    const loaded = load();
    if (!loaded.ok) return { available: false, code: loaded.code, error: loaded.error };
    const motion = loadMotion();
    return {
      ...petAssetSummary(loaded.manifest),
      motion: motion.ok ? petMotionSummary(motion.manifest) : { available: false, code: motion.code || 'PET_ASSETS_MISSING' },
    };
  }

  /** `pet.assets` 用：公开 manifest（无 file/source/绝对路径）。 */
  function publicManifest() {
    const loaded = load();
    if (!loaded.ok) return loaded;
    const motion = loadMotion();
    return {
      ok: true,
      manifest: {
        ...publicPetAssetManifest(loaded.manifest),
        motion: motion.ok ? motionCache.publicView : null,
        ...(motion.ok ? {} : { motionError: { code: String(motion.code || 'PET_ASSETS_MISSING'), error: input(motion.error || ''), hint: input(motion.hint || '') } }),
      },
    };
  }

  /**
   * 按 id 取素材字节（下载用）。每次重新校验该文件 size/sha256；未知 id/缺文件/坏文件分别给码。
   * @returns {{ok:true, id:string, mime:string, bytes:number, sha256:string, data:Buffer}|{ok:false, code:string, error:string, hint:string}}
   */
  function resolve(id) {
    const wanted = String(id ?? '').trim();
    if (!PET_ASSET_ID_RE.test(wanted)) return fail('PET_ASSET_NOT_FOUND', '素材不存在', '刷新素材包后再试');
    const loaded = load();
    if (!loaded.ok) return loaded;
    let entry = loaded.manifest.entries.find((item) => item.id === wanted) || null;
    let baseRoot = root;
    let fileOf = entryFile;
    if (!entry) {
      // P72-S7：动作图素材条目（旧 pro/flash 帧包与动作图条目优先旧清单；查不到再查动作图目录）。
      const motion = loadMotion();
      if (!motion.ok) {
        if (motion.code === 'PET_ASSETS_MISSING' || motion.code === 'PET_ASSETS_CORRUPT') {
          return fail('PET_ASSET_NOT_FOUND', '素材不存在', '刷新素材包后再试');
        }
        return motion;
      }
      entry = motion.manifest.entries.find((item) => item.id === wanted) || null;
      baseRoot = motionRoot;
      fileOf = motionEntryFile;
      if (!entry) return fail('PET_ASSET_NOT_FOUND', '素材不存在', '刷新素材包后再试');
    }
    if (!ALLOWED_MIMES.has(entry.mime)) return fail('PET_ASSET_CORRUPT', '素材类型不支持');
    const full = fileOf(entry);
    if (!full) return fail('PET_ASSETS_CORRUPT', '素材包清单不合法');
    let stat;
    try { stat = fs.lstatSync(full); } catch { return fail('PET_ASSET_MISSING', '素材文件不在了'); }
    if (!stat.isFile() || stat.isSymbolicLink()) return fail('PET_ASSET_CORRUPT', '素材文件不合法');
    const rootReal = baseRoot === root ? realRoot() : (() => { try { return fs.realpathSync(motionRoot); } catch { return ''; } })();
    let real;
    try { real = fs.realpathSync(full); } catch { return fail('PET_ASSET_MISSING', '素材文件不在了'); }
    if (!rootReal || !isInside(rootReal, real)) return fail('PET_ASSETS_CORRUPT', '素材包文件越界');
    if (stat.size !== entry.bytes || stat.size > PET_ASSET_MAX_FILE_BYTES) {
      return fail('PET_ASSET_CORRUPT', '素材文件大小和清单不一致');
    }
    let data;
    try { data = fs.readFileSync(real); } catch { return fail('PET_ASSET_MISSING', '素材文件读不出来'); }
    if (data.length !== entry.bytes || data.length > PET_ASSET_MAX_FILE_BYTES) {
      return fail('PET_ASSET_CORRUPT', '素材文件大小和清单不一致');
    }
    let sha;
    try { sha = petAssetSha256(data); } catch { return fail('PET_ASSET_CORRUPT', '素材校验没通过'); }
    if (sha !== entry.sha256) return fail('PET_ASSET_CORRUPT', '素材文件校验没通过');
    try { log(`[mobile-pet-assets] 下载素材 ${entry.id}（${data.length} B）`); } catch {}
    return { ok: true, id: entry.id, mime: entry.mime, bytes: data.length, sha256: sha, data };
  }

  return {
    root,
    motionRoot,
    manifestFile,
    motionManifestFile,
    load,
    loadMotion,
    summary,
    publicManifest,
    resolve,
  };
}

export default { createMobilePetAssetReader };
