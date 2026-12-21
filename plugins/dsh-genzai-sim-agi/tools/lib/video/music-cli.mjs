/**
 * @file video/music-cli.mjs
 * @role `video music` 的实现：`<BV|--local 文件> [--demucs] [--clap] [--materials] [--note "…"] [--json]`。
 * @exports MUSIC_USAGE, parseMusicArgs, runMusic
 * @note 只做「取源 → 抽一次 wav → 标签（+可选 CLAP/事件）→（--demucs）人声分离→ASR」；
 *       `--materials` 走 R10 材料组装（B站 简介/字幕 → sidecar → Demucs→ASR + 标签 + 识曲），
 *       `--note` 把 ≤500 字“听懂了什么”写 notes.jsonl + B站 短时。临时 wav/人声用完清。
 */
import path from 'node:path';
import { parseClock, parseWindow } from '../frame-plan.mjs';
import { requireFfmpeg } from '../ffmpeg.mjs';
import {
  cleanupTempDir, extractWav, formatTime, makeTempDir,
} from './audio.mjs';
import { resolveSource } from './source.mjs';
import { analyzeMusic, separateVocals } from './music.mjs';
import { collectMusicMaterials } from './music-materials.mjs';
import { appendMusicNote, materialsHash } from './music-notes.mjs';
import { recordBiliMusicNote } from '../memory-record.mjs';
import { transcribe } from './asr.mjs';
import { videoTmpRoot } from './store.mjs';

export const MUSIC_USAGE = '用法: node video.mjs music <BV|--local 文件名> [--from 00:00] [--to 01:10] '
  + '[--demucs] [--clap] [--materials] [--note "听懂了什么"] [--no-demucs] [--no-events] '
  + '[--language zh|en|ja|auto] [--no-cache] [--json]';

/**
 * 解析 music 参数（纯函数）。
 * @param {string[]} argv
 * @returns {{ok:true,bvid:string,local:string,from:string,to:string,demucs:boolean,clap:boolean,
 *            events:boolean,language:string,json:boolean,cache:boolean}|{ok:false,code:string,error:string}}
 */
export function parseMusicArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const out = {
    bvid: '', local: '', from: '', to: '', demucs: false, clap: false, events: true,
    materials: false, note: '', noDemucs: false, language: 'zh', json: false, cache: true,
  };
  const valueFlags = new Set(['from', 'to', 'language', 'local', 'note']);
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (!arg.startsWith('--')) {
      if (out.bvid) return { ok: false, code: 'MUSIC_ARGS', error: `只能给一个 BV（多了：${arg}）` };
      out.bvid = arg;
      continue;
    }
    const name = arg.slice(2);
    if (name === 'demucs') { out.demucs = true; continue; }
    if (name === 'clap') { out.clap = true; continue; }
    if (name === 'json') { out.json = true; continue; }
    if (name === 'no-cache') { out.cache = false; continue; }
    if (name === 'no-events') { out.events = false; continue; }
    if (name === 'materials') { out.materials = true; continue; }
    if (name === 'no-demucs') { out.noDemucs = true; continue; }
    if (!valueFlags.has(name)) return { ok: false, code: 'MUSIC_ARGS', error: `不认识的参数：--${name}` };
    const next = list[i + 1];
    if (next === undefined || next.startsWith('--')) {
      return { ok: false, code: 'MUSIC_ARGS', error: `--${name} 后面要给值` };
    }
    i += 1;
    out[name] = next;
  }
  if (!out.bvid && !out.local) return { ok: false, code: 'MUSIC_ARGS', error: '要给 BV 或 --local 文件名' };
  if (out.bvid && out.local) return { ok: false, code: 'MUSIC_ARGS', error: 'BV 与 --local 只能给一个' };
  if (out.note && !out.materials) return { ok: false, code: 'MUSIC_ARGS', error: '--note 要和 --materials 一起用' };
  if (out.from && parseClock(out.from) == null) return { ok: false, code: 'MUSIC_ARGS', error: `--from 不是合法时间：${out.from}` };
  if (out.to && parseClock(out.to) == null) return { ok: false, code: 'MUSIC_ARGS', error: `--to 不是合法时间：${out.to}` };
  out.language = String(out.language || 'zh').trim().toLowerCase();
  if (!['zh', 'en', 'ja', 'auto'].includes(out.language)) {
    return { ok: false, code: 'MUSIC_ARGS', error: `--language 只能是 zh / en / ja / auto（收到 ${out.language}）` };
  }
  return { ok: true, ...out };
}

function clapLabel(clap) {
  if (!clap) return '';
  if (clap.ok) return `${(clap.labels || []).length} 个语义标签`;
  return String(clap.code || '不可用');
}

/**
 * 跑一次 `video music`。
 * @param {{argv?:string[], emit?:(line:string)=>void, env?:object, deps?:object}} [opts]
 * @returns {Promise<{ok:boolean, exitCode:number, text:string[], errors:string[], json?:object}>}
 */
export async function runMusic({ argv = [], emit = null, env = process.env, deps = {} } = {}) {
  const text = [];
  const human = [];
  const errors = [];
  const out = (line) => {
    const value = String(line);
    text.push(value);
    if (typeof emit === 'function') {
      try { emit(value); } catch { /* 打印失败不影响流程 */ }
    }
  };
  const note = (line) => { human.push(String(line)); };
  const parsed = parseMusicArgs(argv);
  if (!parsed.ok) {
    errors.push(`${parsed.code}: ${parsed.error}`);
    return { ok: false, exitCode: 2, text, errors, code: parsed.code };
  }
  const resolveImpl = deps.resolveSource || resolveSource;
  const analyzeImpl = deps.analyzeMusic || analyzeMusic;
  const separateImpl = deps.separateVocals || separateVocals;
  const transcribeImpl = deps.transcribe || transcribe;
  const extractImpl = deps.extractWav || extractWav;
  let ffmpeg = '';
  if (deps.ffmpeg !== undefined) {
    ffmpeg = String(deps.ffmpeg || '');
  } else {
    try {
      ffmpeg = (deps.requireFfmpeg || requireFfmpeg)();
    } catch (error) {
      errors.push(String(error?.message || error));
      return { ok: false, exitCode: 2, text, errors };
    }
  }
  const resolved = await resolveImpl({
    kind: parsed.local ? 'file' : 'bili',
    spec: parsed.local || parsed.bvid,
    opts: { ffmpeg, high: false },
  });
  if (!resolved?.ok) {
    errors.push(`${resolved?.code || 'VIDEO_SOURCE_FAILED'}: ${resolved?.error || '取源失败'}`);
    return { ok: false, exitCode: 3, text, errors };
  }
  const src = resolved.src;
  const win = parseWindow({ from: parsed.from, to: parsed.to }, src.duration);
  if (win.error) {
    errors.push(win.error);
    return { ok: false, exitCode: 2, text, errors };
  }
  let tempDir = '';
  let vocals = null;
  try {
    const base = (() => { try { return videoTmpRoot(); } catch { return ''; } })();
    tempDir = (deps.makeTempDir || makeTempDir)({ baseDir: base || undefined, prefix: 'genzai-music-cli-' });
    const inputWav = path.join(tempDir, 'input.wav');
    const extracted = extractImpl({
      src: src.video || src, from: win.start, to: win.end, outPath: inputWav, ffmpeg,
      timeoutMs: deps.extractTimeoutMs, spawnSyncImpl: deps.spawnSyncImpl,
    });
    if (!extracted?.ok) {
      errors.push(`${extracted?.code || 'MUSIC_AUDIO_FAILED'}: ${extracted?.error || '抽音频失败'}`);
      return { ok: false, exitCode: 2, text, errors };
    }
    const started = Date.now();
    // ── R10：材料组装（B站 简介/字幕 → sidecar → Demucs→ASR + 标签 + 识曲）──
    if (parsed.materials) {
      const collectImpl = deps.collectMusicMaterials || collectMusicMaterials;
      const collected = await collectImpl({
        src,
        wav: inputWav,
        from: win.start,
        to: win.end,
        withClap: parsed.clap,
        withDemucs: parsed.noDemucs !== true,
        cache: parsed.cache,
        ffmpeg,
        env,
        deps: deps.materialsDeps,
        log: (line) => note(line),
      });
      if (!collected || collected.ok === false) {
        errors.push(`${collected?.code || 'MATERIALS_FAILED'}: ${collected?.error || '材料组装失败'}`);
        if (collected?.hint) errors.push(String(collected.hint));
        return { ok: false, exitCode: 4, text, errors, code: collected?.code };
      }
      const seconds = (Math.max(0, Number(collected.ms) || (Date.now() - started)) / 1000).toFixed(1);
      note(`标题: ${collected.title || String(src.title ?? '')}`);
      note(`UP: ${collected.meta?.owner || String(src.owner ?? '')}   时长: ${Number(src.duration) || 0}s`);
      note(`窗口: ${formatTime(win.start)}–${formatTime(win.end)}（${(win.end - win.start).toFixed(1)}s）`);
      note(`材料: ${collected.chars} 字 · 歌词来源 ${collected.lyrics?.source || '无'}（${collected.lyrics?.chars || 0} 字） · 识曲 ${collected.identify?.configured ? '已配置' : '未配置'} · ${seconds}s`);
      if (collected.notes?.length) note(`缺项: ${collected.notes.join('；')}`);
      let savedNote = null;
      if (parsed.note) {
        savedNote = appendMusicNote({
          sourceId: collected.sourceId,
          title: collected.title,
          note: parsed.note,
          model: 'cli',
          materialsHash: materialsHash(collected.materials),
        });
        if (!savedNote?.ok) {
          errors.push(`${savedNote?.code || 'MUSIC_NOTE_WRITE_FAILED'}: ${savedNote?.error || '笔记保存失败'}`);
        } else {
          note(`听懂了: ${savedNote.record.note}（${savedNote.record.note.length} 字${savedNote.duplicate ? ' · 已存在，去重' : ''}）`);
        }
        let shortTerm = null;
        try {
          shortTerm = recordBiliMusicNote({ sourceId: collected.sourceId, title: collected.title, note: parsed.note });
        } catch (error) {
          shortTerm = { ok: false, error: String(error?.message ?? error) };
        }
        note(shortTerm?.ok
          ? '短时记忆: 已写（key=bili）'
          : `短时记忆: 跳过（${shortTerm?.skipped || shortTerm?.error || '没有当前角色'}）`);
      }
      note('材料正文:');
      for (const line of String(collected.materials).split('\n')) note(line);
      const json = {
        ok: true,
        materials: collected,
        note: savedNote?.ok ? { ok: true, duplicate: savedNote.duplicate === true, chars: savedNote.record?.note?.length || 0 } : null,
        source: { kind: src.kind, id: String(src.id || ''), bvid: String(src.meta?.bvid || ''), title: String(src.title || ''), duration: Number(src.duration) || 0 },
        window: { from: Number(win.start.toFixed(3)), to: Number(win.end.toFixed(3)) },
      };
      if (parsed.json) out(JSON.stringify(json, null, 2));
      else for (const line of human) out(line);
      return { ok: true, exitCode: 0, text, errors, json };
    }
    const music = await analyzeImpl({
      source: src,
      wav: inputWav,
      from: win.start,
      to: win.end,
      withClap: parsed.clap,
      events: parsed.events,
      cache: parsed.cache,
      ffmpeg,
      env,
      deps: deps.musicDeps,
    });
    if (!music || music.ok === false) {
      errors.push(`${music?.code || 'MUSIC_FAILED'}: ${music?.error || '音乐标签失败'}`);
      if (music?.hint) errors.push(String(music.hint));
      return { ok: false, exitCode: 4, text, errors, code: music?.code };
    }
    const seconds = (Math.max(0, Number(music.ms) || (Date.now() - started)) / 1000).toFixed(1);
    note(`标题: ${String(src.title ?? '')}`);
    note(`UP: ${String(src.owner ?? '')}   时长: ${Number(src.duration) || 0}s`);
    note(`窗口: ${formatTime(win.start)}–${formatTime(win.end)}（${(win.end - win.start).toFixed(1)}s）`);
    note(`标签来源: ${music.source || 'librosa'} · ${seconds}s${music.cached ? ' · 缓存命中' : ''}`);
    note(`标签: BPM ${music.bpm ?? '—'} · 调性 ${music.key || '—'} · 响度 ${music.loudness ?? '—'} dBFS · 人声频带 ${music.voice ?? '—'}`);
    const eventText = (music.events || []).join('/');
    note(`事件: ${eventText || '（没识别到）'}（SenseVoice，辅助，不单独判唱/说）`);
    if (parsed.clap) note(`CLAP: ${clapLabel(music.clap)}`);
    if (music.clap?.ok && music.labels?.length) {
      note(`语义标签: ${music.labels.slice(0, 8).map((item) => `${item.label} ${item.score}`).join(' / ')}`);
    }
    // P54-R10：四组 top3（情绪/乐器/流派/场景）；CLAP 没跑就整行不出，不占空行。
    const groups = [
      ['情绪', music.emotion], ['乐器', music.instruments],
      ['流派', music.genre], ['场景', music.scene],
    ].filter(([, list]) => Array.isArray(list) && list.length);
    if (groups.length) {
      note(`听感: ${groups.map(([name, list]) => `${name} ${list.slice(0, 3).map((item) => item.label).join('/')}`).join(' · ')}`);
    }
    for (const item of music.notes || []) note(`提示: ${item}`);
    let demucs = null;
    if (parsed.demucs) {
      const response = await separateImpl({ wav: inputWav, deps: deps.demucsDeps, env });
      if (!response?.ok) {
        errors.push(`${response?.code || 'DEMUCS_FAILED'}: ${response?.error || '人声分离失败'}`);
        if (response?.hint) errors.push(String(response.hint));
        return { ok: false, exitCode: 4, text, errors, code: response?.code };
      }
      vocals = response;
      note(`人声分离: htdemucs · ${response.ms}ms（边车 ${response.sidecarMs ?? 0}ms）`);
      const asr = await transcribeImpl({
        src: { id: `demucs-${src.id || 'local'}`, duration: Number(src.duration) || 0, video: { kind: 'file', file: response.vocalsPath } },
        contentKind: 'music',
        provider: deps.demucsProvider || 'auto',
        language: parsed.language,
        ffmpeg,
        cache: false,
        now: Date.now,
        deps: deps.asrDeps,
      });
      if (asr?.ok) {
        const plain = String(asr.text || '').trim();
        note(`人声台词: ${plain || '（没识别到歌词）'}`);
        if (Array.isArray(asr.segments) && asr.segments.length) {
          for (const segment of asr.segments) {
            const line = String(segment.text ?? '').trim();
            if (line) note(`  [${formatTime(segment.from)}–${formatTime(segment.to)}] ${line}`);
          }
        }
        demucs = {
          ok: true,
          ms: response.ms,
          sidecarMs: response.sidecarMs ?? 0,
          provider: asr.provider,
          model: asr.model,
          text: plain,
          segments: asr.segments || [],
        };
      } else {
        errors.push(`${asr?.code || 'ASR_LOCAL_FAILED'}: ${asr?.error || '人声转写失败'}`);
        demucs = { ok: false, code: asr?.code || 'ASR_LOCAL_FAILED', error: asr?.error || '人声转写失败', ms: response.ms };
      }
    }
    const json = {
      ok: true,
      music,
      demucs,
      source: {
        kind: src.kind,
        id: String(src.id || ''),
        bvid: String(src.meta?.bvid || ''),
        title: String(src.title || ''),
        duration: Number(src.duration) || 0,
      },
      window: { from: Number(win.start.toFixed(3)), to: Number(win.end.toFixed(3)) },
    };
    if (parsed.json) out(JSON.stringify(json, null, 2));
    else for (const line of human) out(line);
    return { ok: true, exitCode: 0, text, errors, json };
  } finally {
    cleanupTempDir(tempDir, { baseDir: path.dirname(tempDir || ''), log: () => {} });
    if (vocals?.ok) {
      const dir = path.dirname(String(vocals.vocalsPath || ''));
      let base = '';
      try { base = videoTmpRoot(); } catch {}
      if (dir && base) cleanupTempDir(dir, { baseDir: base, log: () => {} });
    }
  }
}
