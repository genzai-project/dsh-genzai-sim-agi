/**
 * @file video/identity.mjs
 * @role 片源/音频的缓存身份：本地文件 = 真实路径 + mtime/size；B站 = id + cid。
 * @exports sourceIdentity, wavIdentity
 * @note ASR（R7）与音乐标签（R9）共用同一份身份，避免同一条片在两套缓存里算两次；
 *       同名不同文件不会串缓存，覆盖同名文件会因 mtime/size 变化自动失效。
 */
import fs from 'node:fs';
import path from 'node:path';

function safeStat(file) {
  try {
    return fs.statSync(String(file));
  } catch {
    return null;
  }
}

/** 统一片源 → `{id, stamp}`（不抛；读不到 stat 时退回 id）。 */
export function sourceIdentity(src) {
  const file = src?.meta?.file || (src?.video?.kind === 'file' ? src.video.file : '');
  if (file) {
    const st = safeStat(file);
    if (st) return { id: path.resolve(String(file)), stamp: `${Math.round(st.mtimeMs)}:${st.size}` };
  }
  return {
    id: String(src?.id || src?.meta?.bvid || ''),
    stamp: String(src?.meta?.cid ?? ''),
  };
}

/** 已抽好的 wav → `{id, stamp}`（音乐标签/识曲直接吃 wav 时用）。 */
export function wavIdentity(wavPath) {
  const file = path.resolve(String(wavPath ?? ''));
  const st = safeStat(file);
  return {
    id: file,
    stamp: st ? `${Math.round(st.mtimeMs)}:${st.size}` : '',
  };
}
