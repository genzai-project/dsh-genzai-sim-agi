/**
 * @file video/adapters/bili.mjs
 * @role B站 片源适配器：view/playurl 直链、DASH 高清、官方字幕、元数据、原片下载。
 * @note **整个视频核心只有这个文件可以碰 B站 API**（`video-source.mjs` / `subtitle-source.mjs`）。
 *       pipeline 只消费统一 src 形状，不认 BV/cid/直链。
 */
import {
  resolvePlayInfo, resolvePlayInfoHigh, sourceForPlay, fallbackSourcesForPlay,
  downloadToFile, fetchArchiveTags, UA, REFERER,
} from '../../video-source.mjs';
import { fetchBiliSubtitleLines } from '../../subtitle-source.mjs';

export const kind = 'bili';

/**
 * 解析一条 B站 视频。
 * @param {string} spec BVID
 * @param {{high?:boolean, fetchImpl?:Function, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:true, src:object}|{ok:false, code:string, error:string}>}
 */
export async function resolve(spec, { high = false, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const bvid = String(spec ?? '').trim();
  if (!bvid) return { ok: false, code: 'BILI_BVID_MISSING', error: '缺少 BV 号' };
  const notices = [];
  let play = high
    ? await resolvePlayInfoHigh(bvid, { fetchImpl, timeoutMs })
    : await resolvePlayInfo(bvid, { fetchImpl, timeoutMs });
  // P49-R4：--hd/--at/--cell 先试 DASH；没有就回 720P，输出里说清楚（与旧 bili-watch 同文案）。
  if (high && !play.ok) {
    notices.push(`（高清源不可用：${play.code}；回 720p 继续）`);
    play = await resolvePlayInfo(bvid, { fetchImpl, timeoutMs });
  }
  if (!play.ok) return play;
  const info = play.info;
  const dash = info.dash === true;
  const src = {
    id: bvid,
    kind: 'bili',
    title: info.title,
    owner: info.owner,
    upMid: info.upMid,
    aid: info.aid,
    cid: info.cid,
    duration: info.duration,
    tname: info.tname,
    qualityText: info.qualityText,
    width: info.width,
    height: info.height,
    dash,
    video: sourceForPlay(info),
    fallbacks: fallbackSourcesForPlay(info),
    audio: true,
    meta: {
      bvid,
      aid: info.aid,
      cid: info.cid,
      local: false,
      dash,
      url: info.url,
      headers: info.headers,
      cookie: info.cookie,
      size: info.size ?? null,
      // R10：材料组装要标题/简介/标签/分区；B站 API 只在这里（经 video-source）出现。
      desc: String(info.desc ?? ''),
      tags: Array.isArray(info.tags) ? info.tags : [],
      tname: String(info.tname ?? ''),
      tid: Number(info.tid) || 0,
    },
    notices,
    /** 官方/AI 字幕；失败返回 `{ok:false, lines:[], source:'', error}`，不阻塞画面。 */
    subtitles: async () => fetchBiliSubtitleLines(bvid, { cid: info.cid }),
    /** R10：标签列表（懒加载；只有材料组装会等它，看片不额外请求）。 */
    tags: async () => fetchArchiveTags(bvid, { fetchImpl, timeoutMs: Math.min(Number(timeoutMs) || 5000, 5000) }),
    /** `--keep-mp4` 的原片下载（只在 B站 适配器里出现）。 */
    downloadOriginal: async ({ dest, maxBytes = 200 * 1024 * 1024, timeoutMs = 240000 } = {}) => downloadToFile(info.url, dest, {
      headers: {
        'user-agent': UA,
        referer: info.headers?.referer ?? REFERER,
      },
      maxBytes,
      timeoutMs,
    }),
  };
  return { ok: true, src };
}

export const adapter = Object.freeze({ kind, resolve });
