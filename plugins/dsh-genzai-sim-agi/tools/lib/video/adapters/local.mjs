/**
 * @file video/adapters/local.mjs
 * @role 本地视频适配器：包住 `local-video.mjs` 的安全边界（固定 `<数据根>/videos/`、白名单扩展名、
 *       lstat 不跟链接、≤2GB/≤2h），只回答“片源是什么”。
 * @note 不认 B站；不联网；sidecar 字幕路径也来自 local-video 的同目录同名规则。
 */
import {
  resolveLocalVideo, listLocalVideos, findSidecar, localInfo, videosRoot, MAX_VIDEO_BYTES,
} from '../../local-video.mjs';
import { loadSubtitleFile } from '../subtitles.mjs';
import { safeFileId } from '../store.mjs';

export const kind = 'file';

/** 本地视频列表（--list-local / video library 共用；不递归、不跟链接）。 */
export function list({ ffmpeg = '', root = videosRoot(), probe = null } = {}) {
  return listLocalVideos({ root, ffmpeg, probe });
}

/**
 * 解析 `<数据根>/videos/` 里的一个文件。
 * @param {string} spec 相对文件名（可带子目录）
 * @param {{ffmpeg?:string, root?:string, probe?:Function}} [opts]
 * @returns {{ok:true, src:object}|{ok:false, code:string, error:string}}
 */
export async function resolve(spec, { ffmpeg = '', root = '', probe = null } = {}) {
  const resolved = resolveLocalVideo(spec, { ffmpeg, ...(root ? { root } : {}), ...(probe ? { probe } : {}) });
  if (!resolved.ok) return resolved;
  const li = localInfo(resolved.file, { ffmpeg, ...(probe ? { probe } : {}) });
  const title = li.title || resolved.name;
  const src = {
    id: safeFileId(resolved.name),
    kind: 'file',
    title,
    owner: '本地',
    upMid: '',
    aid: '',
    cid: null,
    duration: li.duration || resolved.duration || 0,
    tname: '本地',
    qualityText: '本地文件',
    width: li.width || resolved.width || 0,
    height: li.height || resolved.height || 0,
    dash: false,
    video: { kind: 'file', file: resolved.file },
    fallbacks: [],
    audio: li.hasAudio !== false,
    meta: {
      bvid: '',
      aid: '',
      cid: null,
      local: true,
      name: resolved.name,
      file: resolved.file,
      size: resolved.size,
      maxBytes: MAX_VIDEO_BYTES,
      // R10：本地片没有 B站 简介/标签；材料只用 sidecar 字幕 + 音乐标签。
      desc: '',
      tags: [],
      tname: '本地',
    },
    notices: [],
    /** 同名 sidecar（`.srt → .ass → .vtt`）；pipeline 对本地片也直接用这条规则。 */
    subtitles: async () => {
      const side = findSidecar(resolved.file);
      if (!side.ok) return { ok: false, lines: [], source: '', error: side.error || '本地视频没有字幕' };
      const loaded = loadSubtitleFile(side.path);
      if (loaded.ok) return { ...loaded, source: `sidecar-${side.ext}` };
      return { ok: false, lines: [], source: '', error: loaded.error };
    },
    downloadOriginal: async () => ({ ok: false, code: 'LOCAL_NO_DOWNLOAD', error: '本地视频不需要下载原片' }),
  };
  return { ok: true, src };
}

export const adapter = Object.freeze({ kind, resolve, list });
