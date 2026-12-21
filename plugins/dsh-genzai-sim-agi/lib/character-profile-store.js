/**
 * @file lib/character-profile-store.js
 * @role P59-R3：角色对外资料的磁盘仓（`data/characters/<id>/profile.json` + `avatar.<png|jpg|webp>`）。
 *       所有校验口径来自 `src/character-profile.js`；这里只做「解析角色 → 读 → 备份 → 原子写 → 清理旧扩展名」。
 * @exports createCharacterProfileStore, PROFILE_FILE, PROFILES_BACKUP_DIR
 * @depends node:fs/node:path/node:crypto, ../../../src/character-profile.js
 * @note 不写其它目录；备份只进 `<角色目录>/backups/`；没有文件 = 默认资料（读的时候**不创建**文件）。
 *       头像只按固定文件名落在角色目录里，绝不接受调用方给路径；越界/符号链接一律当没有。
 * @ai 改这里前：① 写盘必须原子（唯一临时文件 + rename 重试），Windows 上 rename 会被占用；
 *     ② 改前备份 profile.json 与旧头像；③ 覆盖头像时删旧扩展名文件，别同时留 avatar.png/avatar.webp；
 *     ④ 未知角色/坏 JSON 不许抛错成 500，按「没有资料」处理并回可读 code。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  AVATAR_MIMES,
  PROFILE_AVATAR_NOT_FOUND,
  PROFILE_AVATAR_TOO_LARGE,
  PROFILE_AVATAR_TYPE,
  PROFILE_INVALID,
  PROFILE_LIMITS,
  PROFILE_NOT_FOUND,
  BILI_CONTROL_TAKEN,
  avatarApiPath,
  avatarFileMime,
  avatarFileName,
  avatarVersionOf,
  defaultProfile,
  magicMatches,
  mergeProfile,
  normalizeProfile,
  profilePublicSummary,
} from '../../../src/character-profile.js';

export const PROFILE_FILE = 'profile.json';
export const PROFILES_BACKUP_DIR = 'backups';
const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const AVATAR_EXTS = ['png', 'jpg', 'webp'];

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function nowIso(now) {
  return new Date(Number(now()) || Date.now()).toISOString();
}

function fail(code, status, error, hint, extra = {}) {
  return { ok: false, code, status, error, hint, ...extra };
}

function isInside(root, target) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  const rel = path.relative(base, full);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/** 原子写：唯一临时文件 → rename（Windows 上被占用时短暂退避重试），失败清临时文件。 */
export function writeFileAtomic(target, data) {
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, data);
  let lastError;
  try {
    for (let i = 0; i < 5; i += 1) {
      try { fs.renameSync(tmp, target); return; } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
      }
    }
    throw lastError ?? new Error('rename 失败');
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function writeJsonAtomic(target, value) {
  writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** 备份一份文件到 `<dir>/backups/<prefix>-<时间>-<随机>.<ext>`；返回备份名（失败 null）。 */
function backupFileInto(dir, file, prefix) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return null;
    const backupDir = path.join(dir, PROFILES_BACKUP_DIR);
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
    const ext = path.extname(file).toLowerCase();
    const name = `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}${ext}`;
    const target = path.join(backupDir, name);
    if (!isInside(backupDir, target)) return null;
    fs.copyFileSync(file, target);
    return name;
  } catch {
    return null;
  }
}

/** 只保留本功能最近 N 份备份（别人的备份不动）。 */
function pruneBackups(dir, prefix, keep) {
  try {
    const backupDir = path.join(dir, PROFILES_BACKUP_DIR);
    const names = fs.readdirSync(backupDir)
      .filter((name) => name.startsWith(`${prefix}-`))
      .map((name) => {
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(path.join(backupDir, name)).mtimeMs; } catch {}
        return { name, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of names.slice(Math.max(1, keep))) {
      try { fs.rmSync(path.join(backupDir, item.name), { force: true }); } catch {}
    }
  } catch {}
}

/**
 * @param {{listCharacters?:Function, characterPaths?:Function, readJson?:Function,
 *   now?:Function, log?:Function}} [deps]
 *   `listCharacters()` → `[{id,name,dir}]`（宿主名册）；`characterPaths(id)` → `{dir}`；
 *   `readJson(file, fallback)` 只用来读 character.json 补名字（缺了也能跑）。
 */
export function createCharacterProfileStore(deps = {}) {
  const listCharacters = typeof deps.listCharacters === 'function' ? deps.listCharacters : () => [];
  const characterPaths = typeof deps.characterPaths === 'function' ? deps.characterPaths : null;
  const readJson = typeof deps.readJson === 'function' ? deps.readJson : null;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  /**
   * 解析角色：先认名册，再认角色目录（目录 + character.json 都在才算）。
   * id 必须过 `[A-Za-z0-9_-]{1,80}`；不给路径、不列举目录、不拼越界。
   */
  function resolveCharacter(rawId) {
    const id = String(rawId ?? '').trim();
    if (!id || !PROFILE_ID_RE.test(id)) {
      return fail(PROFILE_NOT_FOUND, 404, '没有这个角色', '刷新角色列表后再试');
    }
    let rows = [];
    try { rows = listCharacters() || []; } catch { rows = []; }
    const hit = (Array.isArray(rows) ? rows : []).find((row) => String(row?.id ?? '') === id);
    if (hit) {
      let dir = String(hit.dir ?? '').trim();
      if (!dir && characterPaths) {
        try { dir = String(characterPaths(id)?.dir ?? '').trim(); } catch { dir = ''; }
      }
      if (dir && isInside(dir, path.join(dir, PROFILE_FILE))) {
        return { ok: true, id, name: String(hit.name || id), dir };
      }
    }
    if (!characterPaths) return fail(PROFILE_NOT_FOUND, 404, '没有这个角色', '刷新角色列表后再试');
    let dir = '';
    try { dir = String(characterPaths(id)?.dir ?? '').trim(); } catch { dir = ''; }
    if (!dir) return fail(PROFILE_NOT_FOUND, 404, '没有这个角色', '刷新角色列表后再试');
    let stat = null;
    try { stat = fs.statSync(dir); } catch { stat = null; }
    if (!stat || !stat.isDirectory()) return fail(PROFILE_NOT_FOUND, 404, '没有这个角色', '刷新角色列表后再试');
    let manifest = null;
    try { manifest = readJson ? readJson(path.join(dir, 'character.json'), null) : null; } catch { manifest = null; }
    if (!manifest) return fail(PROFILE_NOT_FOUND, 404, '没有这个角色', '刷新角色列表后再试');
    return { ok: true, id, name: String(manifest.name || id), dir };
  }

  function profilePath(dir) {
    return path.join(dir, PROFILE_FILE);
  }

  /** 读盘上的原始资料：不存在/坏 JSON/太大 → `{raw:null, exists, corrupt}`，不抛错、不写盘。 */
  function readRawFile(dir) {
    const file = profilePath(dir);
    let stat;
    try { stat = fs.lstatSync(file); } catch { return { exists: false, corrupt: false, raw: null }; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return { exists: true, corrupt: true, raw: null };
    if (stat.size > PROFILE_LIMITS.profileFileBytes) return { exists: true, corrupt: true, raw: null };
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { exists: true, corrupt: true, raw: null };
      return { exists: true, corrupt: false, raw };
    } catch {
      return { exists: true, corrupt: true, raw: null };
    }
  }

  function present(character, profile, extra = {}) {
    return {
      ok: true,
      id: character.id,
      name: character.name,
      profile,
      hasAvatar: Boolean(profile.avatar),
      avatarUrl: profile.avatar ? avatarApiPath(character.id, profile) : '',
      avatarVersion: avatarVersionOf(profile),
      ...extra,
    };
  }

  /** 读一份资料（没有文件 = 默认资料；坏文件 = 默认资料 + corrupt:true）。 */
  function read(rawId) {
    const character = resolveCharacter(rawId);
    if (character.ok !== true) return character;
    const file = readRawFile(character.dir);
    const normalized = normalizeProfile(file.raw ?? {}, { strict: false });
    const profile = normalized.ok === true ? normalized.profile : defaultProfile();
    return present(character, profile, file.corrupt ? { corrupt: true } : {});
  }

  /** 手机 status 用的小摘要：永远 ok（读不到就给默认值），不含 QQ/B站/目录。 */
  function summary(rawId, fallbackName = '') {
    try {
      const found = read(rawId);
      if (found.ok !== true) return { ...profilePublicSummary(null, fallbackName), ok: false };
      return { ok: true, ...profilePublicSummary(found.profile, found.name || fallbackName) };
    } catch {
      return { ...profilePublicSummary(null, fallbackName), ok: false };
    }
  }

  /**
   * 名册里每个角色的头像/昵称摘要（桌面切换器与角色列表的缩略图用；一次请求拿全）。
   * 没资料的角色也给默认值，不因为一个角色坏文件就整份失败。
   */
  function list() {
    const out = [];
    let rows = [];
    try { rows = listCharacters() || []; } catch { rows = []; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = String(row?.id ?? '').trim();
      if (!id || out.some((item) => item.id === id)) continue;
      let found;
      try { found = read(id); } catch { found = null; }
      if (!found || found.ok !== true) continue;
      out.push({
        id: found.id,
        name: found.name,
        displayName: found.profile.displayName,
        signature: found.profile.signature,
        hasAvatar: found.hasAvatar === true,
        avatarUrl: found.avatarUrl || '',
        avatarVersion: found.avatarVersion || '',
        biliAccountControl: found.profile.bili.accountControl === true,
      });
    }
    return out;
  }

  /** 跨角色扫 B站 归属：返回所有占用者（不含自己）。 */
  function biliOwnersExcept(id) {
    const out = [];
    let rows = [];
    try { rows = listCharacters() || []; } catch { rows = []; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const otherId = String(row?.id ?? '').trim();
      if (!otherId || otherId === id) continue;
      let dir = String(row?.dir ?? '').trim();
      if (!dir && characterPaths) {
        try { dir = String(characterPaths(otherId)?.dir ?? '').trim(); } catch { dir = ''; }
      }
      if (!dir) continue;
      const file = readRawFile(dir);
      if (!file.raw) continue;
      const normalized = normalizeProfile(file.raw, { strict: false });
      if (normalized.ok === true && normalized.profile.bili.accountControl === true) {
        out.push({ id: otherId, name: String(row?.name || otherId), dir, profile: normalized.profile });
      }
    }
    return out;
  }

  /** 跨角色扫 B站 归属：返回第一个占用者（错误提示用；不含自己）。 */
  function biliOwnerExcept(id) {
    return biliOwnersExcept(id)[0] || null;
  }

  /** 只改某个角色 profile 的 B站 归属位（备份 + 原子写）；失败返回可读错误。 */
  function writeAccountControl(other, accountControl) {
    const dir = String(other?.dir ?? '').trim();
    if (!dir) return fail(PROFILE_INVALID, 500, `没能取消「${other?.name || other?.id || '别的角色'}」的 B站 归属`, '检查角色目录是否可写');
    const file = readRawFile(dir);
    const normalized = normalizeProfile(file.raw ?? {}, { strict: false });
    const current = normalized.ok === true ? normalized.profile : defaultProfile();
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (file.exists) backupFileInto(dir, profilePath(dir), 'profile');
      writeJsonAtomic(profilePath(dir), {
        ...current,
        bili: { ...(current.bili || {}), accountControl: accountControl === true },
        updatedAt: nowIso(now),
      });
      pruneBackups(dir, 'profile', PROFILE_LIMITS.backups);
      return { ok: true };
    } catch (error) {
      log(`[profile] B站 归属换手写盘失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail(PROFILE_INVALID, 500, `抢归属失败：没能取消「${other?.name || other?.id || '别的角色'}」的归属`, '检查角色目录是否可写、磁盘空间是否足够；本次两边都没改');
    }
  }

  /**
   * 保存资料（局部更新）。
   * @param {string} rawId
   * @param {object} patch `{displayName?, signature?, qq?:{account}, bili?:{accountControl}}`
   * @param {{takeover?:boolean}} [options] `takeover:true` = 主人已二次确认「抢过来」
   */
  function save(rawId, patch, options = {}) {
    const character = resolveCharacter(rawId);
    if (character.ok !== true) return character;
    const file = readRawFile(character.dir);
    const currentNormalized = normalizeProfile(file.raw ?? {}, { strict: false });
    const current = currentNormalized.ok === true ? currentNormalized.profile : defaultProfile();
    const merged = mergeProfile(current, patch, { strict: true, now: nowIso(now) });
    if (merged.ok !== true) return { ...merged, status: 400 };
    const next = { ...merged.profile, avatar: current.avatar, updatedAt: nowIso(now) };
    const released = [];
    if (next.bili.accountControl === true) {
      const owners = biliOwnersExcept(character.id);
      const owner = owners[0] || null;
      if (owner && options.takeover !== true) {
        return fail(
          BILI_CONTROL_TAKEN,
          409,
          `B站 账号现在归「${owner.name}」管`,
          `如果确实要换给「${character.name}」，再确认一次「抢过来」；换手后「${owner.name}」只能看视频、不能发评论/私信`,
          { owner: { id: owner.id, name: owner.name } },
        );
      }
      if (options.takeover === true) {
        // P59-R13：账号操控权唯一——抢过来时把其它角色的勾取消，避免两个 owner 并存。
        for (const other of owners) {
          const undone = writeAccountControl(other, false);
          if (undone.ok !== true) {
            for (const done of released) writeAccountControl(done, true);
            return undone;
          }
          released.push(other);
        }
      }
    }
    try {
      fs.mkdirSync(character.dir, { recursive: true });
      if (file.exists) backupFileInto(character.dir, profilePath(character.dir), 'profile');
      writeJsonAtomic(profilePath(character.dir), normalizeProfile(next, { strict: false }).profile);
      pruneBackups(character.dir, 'profile', PROFILE_LIMITS.backups);
    } catch (error) {
      for (const done of released) writeAccountControl(done, true);
      log(`[profile] 保存失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail(PROFILE_INVALID, 500, '资料没保存下来', '检查角色目录是否可写、磁盘空间是否足够');
    }
    return read(character.id);
  }

  function avatarPathOf(dir, file) {
    const name = String(file ?? '').trim();
    if (!/^avatar\.(png|jpg|webp)$/.test(name)) return '';
    const target = path.join(dir, name);
    return isInside(dir, target) ? target : '';
  }

  /** 读头像元信息（给 HTTP 字节流用）；`etag` 已带引号。 */
  function readAvatar(rawId) {
    const character = resolveCharacter(rawId);
    if (character.ok !== true) return character;
    const file = readRawFile(character.dir);
    const normalized = normalizeProfile(file.raw ?? {}, { strict: false });
    const avatar = normalized.ok === true ? normalized.profile.avatar : null;
    if (!avatar) return fail(PROFILE_AVATAR_NOT_FOUND, 404, '这个角色还没有头像', '在电脑端「角色卡 → 对外资料」上传一张');
    const filePath = avatarPathOf(character.dir, avatar.file);
    if (!filePath) return fail(PROFILE_AVATAR_NOT_FOUND, 404, '头像文件不在了', '重新上传一张');
    let stat;
    try { stat = fs.lstatSync(filePath); } catch { return fail(PROFILE_AVATAR_NOT_FOUND, 404, '头像文件不在了', '重新上传一张'); }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
      return fail(PROFILE_AVATAR_NOT_FOUND, 404, '头像文件不在了', '重新上传一张');
    }
    let real;
    try { real = fs.realpathSync(filePath); } catch { return fail(PROFILE_AVATAR_NOT_FOUND, 404, '头像文件不在了', '重新上传一张'); }
    if (!isInside(character.dir, real)) return fail(PROFILE_AVATAR_NOT_FOUND, 404, '头像文件不在了', '重新上传一张');
    const mime = avatarFileMime(avatar.file) || avatar.mime;
    // 文件被换过（大小不一致）时以真实字节的 sha 为准，避免手机/浏览器缓存到旧图。
    let digest = avatar.sha256;
    if (stat.size !== avatar.bytes) {
      try { digest = sha256(fs.readFileSync(real)); } catch { digest = avatar.sha256; }
    }
    return {
      ok: true,
      id: character.id,
      name: character.name,
      file: real,
      mime,
      size: stat.size,
      sha256: digest,
      etag: `"${digest}"`,
    };
  }

  /**
   * 写入头像：content-type 已由路由判过，这里再验一次 MIME + 魔数 + 大小（纵深防御）。
   * @param {string} rawId
   * @param {{bytes:Buffer|Uint8Array, mime:string}} input
   */
  function writeAvatar(rawId, input = {}) {
    const character = resolveCharacter(rawId);
    if (character.ok !== true) return character;
    const mime = String(input.mime ?? '').trim().toLowerCase();
    if (!AVATAR_MIMES.includes(mime)) {
      return fail(PROFILE_AVATAR_TYPE, 415, '头像只收 PNG / JPEG / WebP', '换一张这三种格式的图再上传');
    }
    const bytes = input.bytes;
    if (!bytes || typeof bytes.length !== 'number' || bytes.length <= 0) {
      return fail(PROFILE_AVATAR_TYPE, 415, '这个文件是空的', '换一张图再上传');
    }
    if (bytes.length > PROFILE_LIMITS.avatarBytes) {
      return fail(PROFILE_AVATAR_TOO_LARGE, 413, `头像最多 ${Math.round(PROFILE_LIMITS.avatarBytes / 1024 / 1024)} MB`, '把图片压小一点再上传');
    }
    if (!magicMatches(mime, bytes)) {
      return fail(PROFILE_AVATAR_TYPE, 415, '文件内容不是这张图', '确认选的是 PNG/JPEG/WebP 图片，不是改了扩展名的其它文件');
    }
    const fileName = avatarFileName(mime);
    if (!fileName) return fail(PROFILE_AVATAR_TYPE, 415, '头像格式不支持', '换一张 PNG/JPEG/WebP 的图');
    const target = avatarPathOf(character.dir, fileName);
    if (!target) return fail(PROFILE_AVATAR_TYPE, 415, '头像格式不支持', '换一张 PNG/JPEG/WebP 的图');

    const existing = readRawFile(character.dir);
    const currentNormalized = normalizeProfile(existing.raw ?? {}, { strict: false });
    const current = currentNormalized.ok === true ? currentNormalized.profile : defaultProfile();
    const digest = sha256(bytes);
    const avatar = { file: fileName, mime, bytes: bytes.length, sha256: digest, at: nowIso(now) };
    try {
      fs.mkdirSync(character.dir, { recursive: true });
      if (existing.exists) backupFileInto(character.dir, profilePath(character.dir), 'profile');
      if (current.avatar) {
        const oldPath = avatarPathOf(character.dir, current.avatar.file);
        if (oldPath) backupFileInto(character.dir, oldPath, 'avatar');
      }
      writeFileAtomic(target, Buffer.from(bytes));
      // 覆盖时删掉其它扩展名的旧头像，避免目录里同时有 avatar.png / avatar.webp。
      for (const ext of AVATAR_EXTS) {
        const candidate = path.join(character.dir, `avatar.${ext}`);
        if (candidate === target) continue;
        try { fs.rmSync(candidate, { force: true }); } catch {}
      }
      writeJsonAtomic(profilePath(character.dir), {
        ...current,
        avatar,
        updatedAt: nowIso(now),
      });
      pruneBackups(character.dir, 'profile', PROFILE_LIMITS.backups);
      pruneBackups(character.dir, 'avatar', PROFILE_LIMITS.backups);
    } catch (error) {
      log(`[profile] 头像写入失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail(PROFILE_INVALID, 500, '头像没存下来', '检查角色目录是否可写、磁盘空间是否足够');
    }
    return {
      ok: true,
      id: character.id,
      name: character.name,
      avatar: { ...avatar },
      avatarUrl: avatarApiPath(character.id, { ...current, avatar }),
      avatarVersion: digest.slice(0, 12),
    };
  }

  /** 移除头像（幂等）：没有头像也返回 ok，页面不用区分“本来就没有”。 */
  function removeAvatar(rawId) {
    const character = resolveCharacter(rawId);
    if (character.ok !== true) return character;
    const file = readRawFile(character.dir);
    const normalized = normalizeProfile(file.raw ?? {}, { strict: false });
    const current = normalized.ok === true ? normalized.profile : defaultProfile();
    try {
      if (file.exists) backupFileInto(character.dir, profilePath(character.dir), 'profile');
      if (current.avatar) {
        const oldPath = avatarPathOf(character.dir, current.avatar.file);
        if (oldPath) {
          backupFileInto(character.dir, oldPath, 'avatar');
          try { fs.rmSync(oldPath, { force: true }); } catch {}
        }
      }
      for (const ext of AVATAR_EXTS) {
        try { fs.rmSync(path.join(character.dir, `avatar.${ext}`), { force: true }); } catch {}
      }
      if (file.exists) {
        writeJsonAtomic(profilePath(character.dir), { ...current, avatar: null, updatedAt: nowIso(now) });
        pruneBackups(character.dir, 'profile', PROFILE_LIMITS.backups);
        pruneBackups(character.dir, 'avatar', PROFILE_LIMITS.backups);
      }
    } catch (error) {
      log(`[profile] 移除头像失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail(PROFILE_INVALID, 500, '头像没移除掉', '检查角色目录是否可写');
    }
    return read(character.id);
  }

  return { read, summary, list, save, removeAvatar, writeAvatar, readAvatar, resolveCharacter, biliOwnerExcept, biliOwnersExcept };
}
