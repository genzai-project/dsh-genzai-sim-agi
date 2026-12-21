/**
 * @file video/music-materials.mjs
 * @role R10 AI 歌材料组装：B站/本地元数据 + 音乐标签 + 识曲 + 歌词（简介/字幕 → sidecar → Demucs→ASR）。
 * @exports MATERIALS_MAX_CHARS, LYRICS_MAX_CHARS, DESC_MAX_CHARS,
 *          cleanMaterialText, truncateMaterials, isLyricLikeDesc, collectMusicMaterials
 * @note 只消费统一片源 `src` + 已抽好的 wav；B站 API 不在这里（adapter 已把 desc/tags/tname 放进 meta）。
 *       材料总长硬上限 8000 字；去本机路径/token/URL 查询串；不写图片。
 *       识曲未配置/无匹配、CLAP 缺权重、歌词缺失都写成 notes，不当作崩溃。
 */
import fs from 'node:fs';
import path from 'node:path';
import { analyzeMusic, separateVocals } from './music.mjs';
import { identify } from './identify.mjs';
import { transcribe } from './asr.mjs';
import {
  cleanupTempDir, extractWav, makeTempDir, probeDuration,
} from './audio.mjs';
import { videoTmpRoot } from './store.mjs';
import { ffmpegPath } from '../ffmpeg.mjs';

export const MATERIALS_MAX_CHARS = 8000;
export const LYRICS_MAX_CHARS = 4000;
export const DESC_MAX_CHARS = 1500;
export const TAGS_MAX_CHARS = 600;

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clip(text, max) {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * 材料脱敏：去本机路径、URL 查询串、token/密钥样式；压空白，不动正常中文。
 * @param {string} text
 */
export function cleanMaterialText(text) {
  return String(text ?? '')
    .replace(/\u0000/g, '')
    .replace(/https?:\/\/[^\s)】]+/g, (url) => {
      try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '');
      } catch {
        return '（链接已省略）';
      }
    })
    .replace(/[A-Za-z]:\\[^\s，。；、）)】\n]+/g, '（本机路径已省略）')
    .replace(/\\\\[^\s，。；、）)】\n]+/g, '（本机路径已省略）')
    .replace(/(?<![\w.])\/(?:home|mnt|Users|tmp|var)\/[^\s，。；、）)】\n]*/g, '（本机路径已省略）')
    .replace(/\b(Bearer|token|access_token|client_secret|api_key|authorization)\s*[=:：]\s*[^\s，。；、）)】]+/gi, '$1=***')
    .replace(/\b[0-9a-f]{32,64}\b/gi, '***')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 硬上限截断（带可读标记）。 */
export function truncateMaterials(text, { max = MATERIALS_MAX_CHARS } = {}) {
  const limit = Math.max(100, Math.floor(asNumber(max, MATERIALS_MAX_CHARS)));
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  const marker = '…（材料已截断）';
  return `${value.slice(0, Math.max(1, limit - marker.length))}${marker}`;
}

/** B站 简介是否像歌词（有 ♪ / 多行 / 原唱/歌词字样）。 */
export function isLyricLikeDesc(desc) {
  const text = String(desc ?? '').trim();
  if (!text) return false;
  if (/[♪♫]/.test(text)) return true;
  if (/(?:^|\n)\s*(?:原唱|作词|作曲|歌词|翻唱)\s*[:：]/.test(text)) return true;
  if (text.length < 20) return false;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length >= 3 && lines.filter((line) => line.length >= 6).length >= 3;
}

function safeTags(src) {
  const raw = Array.isArray(src?.meta?.tags) ? src.meta.tags : [];
  return [...new Set(raw.map((item) => cleanMaterialText(item)).filter(Boolean))].slice(0, 12);
}

function identifyLine(result) {
  if (result?.ok && result.best) {
    const score = Math.round((Number(result.best.score) || 0) * 100);
    return `《${cleanMaterialText(result.best.title)}》${result.best.artist ? ` — ${cleanMaterialText(result.best.artist)}` : ''}${result.best.releasegroup ? `（发行组：${cleanMaterialText(result.best.releasegroup)}）` : ''}${score ? ` · ${score}%` : ''}`;
  }
  const code = String(result?.code || 'NO_MATCH');
  if (code === 'ACOUSTID_KEY_MISSING') return '未配置 AcoustID key（只出了指纹，不猜歌名/歌手）';
  if (code === 'NO_MATCH') return '没有匹配到正式发行（AI 翻唱/纯音乐认不出是正常的）';
  return `识曲不可用（${code}）`;
}

function isSafeVocalsDir(dir, base) {
  const target = path.resolve(String(dir || ''));
  const root = path.resolve(String(base || ''));
  if (!target || target === root) return false;
  if (!path.basename(target).startsWith('genzai-')) return false;
  return target.startsWith(`${root}${path.sep}`);
}

/**
 * 组装一首歌的材料。
 * @param {object} opts
 * @param {object} opts.src 统一片源（`{id,title,owner,duration,tname,meta:{desc,tags},subtitles(),tags?()}`）
 * @param {string} [opts.wav] 已抽好的 wav（不给就自己抽到 data/video/tmp）
 * @param {number} [opts.from=0] 窗口起点
 * @param {number|null} [opts.to=null] 窗口终点
 * @param {boolean} [opts.withClap=false] 是否要 CLAP 标签
 * @param {boolean} [opts.withDemucs=true] 没有歌词时是否 Demucs→ASR
 * @returns {Promise<object>} `{ok,sourceId,title,meta,lyrics,tags,identify,notes,materials,chars,ms}` 或 `{ok:false,code,error,hint}`
 */
export async function collectMusicMaterials({
  src = null, wav = '', from = 0, to = null, withClap = false, withDemucs = true,
  ffmpeg = '', env = process.env, root = '', cache = true, now = Date.now,
  deps = {}, log = () => {},
} = {}) {
  const started = now();
  if (!src && !wav) return { ok: false, code: 'MATERIALS_NO_SOURCE', error: '没有片源/音频', hint: '用 video music --materials <BV|--local 文件>' };
  const ffmpegBin = String(ffmpeg || '') || (() => {
    try { return ffmpegPath() || ''; } catch { return ''; }
  })();
  const analyzeImpl = deps.analyzeMusic || analyzeMusic;
  const identifyImpl = deps.identify || identify;
  const separateImpl = deps.separateVocals || separateVocals;
  const transcribeImpl = deps.transcribe || transcribe;
  const extractImpl = deps.extractWav || extractWav;
  const probeImpl = deps.probeDuration || probeDuration;
  const notes = [];
  let wavPath = wav ? path.resolve(String(wav)) : '';
  let tempDir = '';
  let vocalsDir = '';
  try {
    if (!wavPath) {
      if (!src) return { ok: false, code: 'MATERIALS_NO_SOURCE', error: '没有片源/音频', hint: '' };
      const base = (() => { try { return videoTmpRoot(); } catch { return ''; } })();
      tempDir = (deps.makeTempDir || makeTempDir)({ baseDir: base || undefined, prefix: 'genzai-materials-' });
      const outPath = path.join(tempDir, 'input.wav');
      const extracted = extractImpl({
        src: src.video || src, from, to, outPath, ffmpeg: ffmpegBin,
        timeoutMs: deps.extractTimeoutMs, spawnSyncImpl: deps.spawnSyncImpl,
      });
      if (!extracted?.ok) {
        return { ok: false, code: extracted?.code || 'MATERIALS_AUDIO_FAILED', error: extracted?.error || '抽音频失败', hint: '检查 ffmpeg/片源' };
      }
      wavPath = extracted.outPath;
    }
    let duration = probeImpl(wavPath, { ffmpeg: ffmpegBin, spawnSyncImpl: deps.probeSpawnSync });
    if (!(duration > 0)) duration = asNumber(src?.duration, 0);

    const sourceId = String(src?.id || src?.meta?.bvid || path.basename(wavPath));
    const title = cleanMaterialText(src?.title || src?.meta?.name || path.basename(wavPath));
    const desc = cleanMaterialText(src?.meta?.desc ?? src?.meta?.description ?? '');
    const tags = safeTags(src);
    if (typeof src?.tags === 'function') {
      try {
        const extra = await src.tags();
        if (Array.isArray(extra)) {
          for (const item of extra) {
            const tag = cleanMaterialText(item);
            if (tag && !tags.includes(tag) && tags.length < 12) tags.push(tag);
          }
        }
      } catch {
        notes.push('B站 标签没取到');
      }
    }
    const meta = {
      owner: cleanMaterialText(src?.owner || ''),
      tname: cleanMaterialText(src?.tname || ''),
      duration: Number(duration) || 0,
      desc,
      tags,
    };

    const [music, looked] = await Promise.all([
      analyzeImpl({ source: src, wav: wavPath, from, to, withClap, events: true, cache, ffmpeg: ffmpegBin, env, root: root || undefined, now, deps: deps.musicDeps }),
      identifyImpl({ source: src, wav: wavPath, from, to, cache, ffmpeg: ffmpegBin, env, root: root || undefined, now, deps: deps.identifyDeps }),
    ]);
    const musicOk = music?.ok === true;
    if (!musicOk) notes.push(`音乐标签不可用（${music?.code || 'MUSIC_FAILED'}）`);
    if (withClap && music?.clap && music.clap.ok === false) notes.push(`CLAP ${music.clap.code || '未就绪'}`);
    if (looked?.ok === false) {
      const code = String(looked.code || 'NO_MATCH');
      if (code === 'ACOUSTID_KEY_MISSING') notes.push('AcoustID 未配置：只出了指纹，没有匹配');
      else if (code === 'NO_MATCH') notes.push('AcoustID 没有匹配到正式发行');
      else notes.push(`识曲不可用（${code}）`);
    }

    // ── 歌词链路：B站 字幕/简介 → 本地 sidecar → Demucs→ASR ───────────────
    let lyrics = { source: '', text: '' };
    if (typeof src?.subtitles === 'function') {
      try {
        const sub = await src.subtitles();
        const text = (Array.isArray(sub?.lines) ? sub.lines : [])
          .map((line) => cleanMaterialText(line?.text ?? ''))
          .filter(Boolean)
          .join('\n');
        if (sub?.ok && text.trim()) lyrics = { source: String(sub.source || 'subtitle'), text };
      } catch {
        notes.push('字幕没取到');
      }
    }
    if (!lyrics.text && isLyricLikeDesc(desc)) {
      lyrics = { source: 'bili-desc', text: desc };
    }
    if (!lyrics.text && withDemucs) {
      try {
        const separated = await separateImpl({ wav: wavPath, env, root: root || undefined, now, deps: deps.demucsDeps, log: () => {} });
        if (separated?.ok) {
          vocalsDir = path.dirname(String(separated.vocalsPath || ''));
          const asr = await transcribeImpl({
            src: { id: `demucs-${sourceId}`, duration: Number(duration) || 0, video: { kind: 'file', file: separated.vocalsPath } },
            contentKind: 'music',
            provider: deps.demucsProvider || 'auto',
            language: 'zh',
            ffmpeg: ffmpegBin,
            cache: false,
            now,
            deps: deps.asrDeps,
          });
          const text = cleanMaterialText(asr?.ok ? asr.text : '');
          if (text) lyrics = { source: 'demucs-asr', text };
          else notes.push('Demucs 分离了，但人声没转出歌词');
        } else {
          notes.push(`Demucs 不可用（${separated?.code || 'DEMUCS_FAILED'}）`);
        }
      } catch {
        notes.push('Demucs 失败');
      }
    }
    if (!lyrics.text) notes.push('没有拿到歌词材料（字幕/简介/sidecar/Demucs 都没有）');
    const lyricsText = clip(lyrics.text, LYRICS_MAX_CHARS);

    // ── 组装（≤8k）──────────────────────────────────────────────────────
    const parts = [];
    parts.push(`【标题】${title || '（未知）'}`);
    parts.push(`【来源】${String(src?.kind || 'local')} · UP ${meta.owner || '（未知）'} · 分区 ${meta.tname || '（未知）'} · ${Math.round(meta.duration)}s`);
    if (meta.tags.length) parts.push(`【B站 标签】${clip(meta.tags.join(' / '), TAGS_MAX_CHARS)}`);
    if (desc) parts.push(`【简介】\n${clip(desc, DESC_MAX_CHARS)}`);
    if (musicOk) {
      const eventText = (music.events || []).join('/') || '（没识别到）';
      parts.push(`【音乐标签】BPM ${music.bpm ?? '—'} · 调性 ${music.key || '—'} · 响度 ${music.loudness ?? '—'} dBFS · 人声频带 ${music.voice ?? '—'} · 事件 ${eventText}`);
      if (music.labels?.length) parts.push(`【CLAP 标签】${music.labels.slice(0, 8).map((item) => `${item.label} ${item.score}`).join(' / ')}`);
    }
    parts.push(`【识曲】${identifyLine(looked)}`);
    parts.push(lyricsText ? `【歌词 · 来源：${lyrics.source}】\n${lyricsText}` : '【歌词】没拿到（没有字幕/简介歌词/sidecar，Demucs 也没转出）');
    if (notes.length) parts.push(`【缺项】${notes.join('；')}`);
    const materials = truncateMaterials(cleanMaterialText(parts.join('\n\n')));
    return {
      ok: true,
      sourceId,
      title,
      meta,
      lyrics: { source: lyrics.source, text: lyricsText, chars: lyricsText.length },
      tags: meta.tags,
      identify: {
        ok: looked?.ok === true,
        configured: looked?.configured === true,
        code: looked?.code || '',
        best: looked?.best || null,
        matches: Array.isArray(looked?.matches) ? looked.matches.slice(0, 5) : [],
      },
      music: musicOk ? {
        bpm: music.bpm ?? null,
        key: music.key || '',
        loudness: music.loudness ?? null,
        voice: music.voice ?? null,
        events: music.events || [],
        labels: music.labels || [],
      } : null,
      notes,
      materials,
      chars: materials.length,
      ms: Math.max(0, now() - started),
    };
  } finally {
    if (vocalsDir) {
      let base = '';
      try { base = videoTmpRoot(); } catch {}
      if (base && isSafeVocalsDir(vocalsDir, base)) {
        log(`将删除：${vocalsDir}`);
        try { fs.rmSync(vocalsDir, { recursive: true, force: true }); } catch {}
      }
    }
    if (tempDir) cleanupTempDir(tempDir, { baseDir: path.dirname(tempDir), log: () => {} });
  }
}
